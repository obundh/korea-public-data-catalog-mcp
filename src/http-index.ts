#!/usr/bin/env node

import { createServer as createHttpServer } from "node:http";

import { createRemoteMcpApplication } from "./http-server.js";
import { PublicCatalogInventory } from "./public-catalog-inventory.js";
import { SERVER_NAME, SERVER_VERSION } from "./server.js";

function integerEnvironment(
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function csvEnvironment(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

async function main(): Promise<void> {
  const host = process.env.HOST?.trim() || "0.0.0.0";
  const port = integerEnvironment("PORT", 3000, 1, 65_535);
  const allowedHosts = [
    ...csvEnvironment("MCP_ALLOWED_HOSTS"),
    ...(process.env.RAILWAY_PUBLIC_DOMAIN
      ? [process.env.RAILWAY_PUBLIC_DOMAIN]
      : []),
  ];
  const configuredOrigins = csvEnvironment("MCP_ALLOWED_ORIGINS");

  // Eager loading makes Railway's health check a real readiness gate. No
  // request is accepted until the bundled catalog hashes and index validate.
  const inventory = new PublicCatalogInventory();
  const runtime = createRemoteMcpApplication({
    inventory,
    allowedHosts: allowedHosts.length > 0 ? allowedHosts : undefined,
    allowedOrigins:
      configuredOrigins.length > 0 ? configuredOrigins : undefined,
    bodyLimitBytes: integerEnvironment(
      "MCP_BODY_LIMIT_BYTES",
      128 * 1024,
      1024,
      1024 * 1024,
    ),
    rateLimitPerMinute: integerEnvironment(
      "MCP_RATE_LIMIT_PER_MINUTE",
      120,
      1,
      100_000,
    ),
    globalRateLimitPerMinute: integerEnvironment(
      "MCP_GLOBAL_RATE_LIMIT_PER_MINUTE",
      10_000,
      1,
      100_000,
    ),
    trustProxyClientIp:
      process.env.RAILWAY_ENVIRONMENT_ID !== undefined ||
      process.env.RAILWAY_PUBLIC_DOMAIN !== undefined,
    maxConcurrentRequests: integerEnvironment(
      "MCP_MAX_CONCURRENT_REQUESTS",
      4,
      1,
      100,
    ),
  });

  const httpServer = createHttpServer(runtime.app);
  httpServer.requestTimeout = 30_000;
  httpServer.headersTimeout = 15_000;
  httpServer.keepAliveTimeout = 5_000;
  httpServer.setTimeout(30_000, (socket) => {
    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      httpServer.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      httpServer.off("error", onError);
      resolve();
    };
    httpServer.once("error", onError);
    httpServer.once("listening", onListening);
    httpServer.listen(port, host);
  });

  const coverage = inventory.coverage();
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      event: "server_listening",
      service: SERVER_NAME,
      version: SERVER_VERSION,
      host,
      port,
      record_count: coverage.typed_projection_count,
      snapshot_date: coverage.snapshot.cutoff_at,
    }),
  );

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (signal: string): Promise<void> => {
    if (shutdownPromise !== null) return shutdownPromise;
    shutdownPromise = (async () => {
      runtime.beginShutdown();
      console.log(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          event: "server_shutdown_started",
          service: SERVER_NAME,
          signal,
        }),
      );

      const closed = new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
      const forceTimer = setTimeout(() => {
        httpServer.closeAllConnections();
      }, 10_000);
      forceTimer.unref();

      const idle = await runtime.waitForIdle(10_000);
      await closed;
      clearTimeout(forceTimer);
      inventory.close();

      console.log(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          event: "server_shutdown_complete",
          service: SERVER_NAME,
          drained: idle,
        }),
      );
    })();
    return shutdownPromise;
  };

  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      event: "server_start_failed",
      service: SERVER_NAME,
      message,
    }),
  );
  process.exitCode = 1;
});
