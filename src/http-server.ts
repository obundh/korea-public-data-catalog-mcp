import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import compression from "compression";
import express, {
  type ErrorRequestHandler,
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";

import type { PublicDataInventoryBackend } from "./public-data-tools.js";
import { createServer, SERVER_NAME, SERVER_VERSION } from "./server.js";

const DEFAULT_BODY_LIMIT_BYTES = 128 * 1024;
const DEFAULT_RATE_LIMIT_PER_MINUTE = 120;
const DEFAULT_GLOBAL_RATE_LIMIT_PER_MINUTE = 10_000;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 4;
const DEFAULT_ALLOWED_ORIGINS = Object.freeze([
  "https://claude.ai",
  "https://www.claude.ai",
  "https://claude.com",
  "https://www.claude.com",
]);

export interface RemoteMcpLogEvent {
  event: string;
  request_id?: string;
  method?: string;
  path?: string;
  status?: number;
  duration_ms?: number;
  error_name?: string;
}

export interface RemoteMcpAppOptions {
  inventory: PublicDataInventoryBackend;
  allowedHosts?: readonly string[];
  allowedOrigins?: readonly string[];
  bodyLimitBytes?: number;
  /** Normal request allowance for one network source. */
  rateLimitPerMinute?: number;
  /** Higher process-wide ceiling that limits aggregate hosting work. */
  globalRateLimitPerMinute?: number;
  maxConcurrentRequests?: number;
  /** Trust Railway or another controlled reverse proxy's X-Real-IP header. */
  trustProxyClientIp?: boolean;
  now?: () => number;
  logger?: (event: RemoteMcpLogEvent) => void;
}

export interface RemoteMcpApplication {
  app: Express;
  beginShutdown(): void;
  activeRequestCount(): number;
  waitForIdle(timeoutMs: number): Promise<boolean>;
}

interface BodyParserError extends Error {
  status?: number;
  type?: string;
}

function positiveInteger(value: number, label: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${label} must be an integer between 1 and ${maximum}`);
  }
  return value;
}

function jsonRpcError(
  response: Response,
  status: number,
  code: number,
  message: string,
): void {
  response.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

function normalizedSet(values: readonly string[]): Set<string> {
  return new Set(values.map((value) => value.trim().toLowerCase()).filter(Boolean));
}

function requestHostname(request: Request): string | null {
  const host = request.headers.host;
  if (!host) return null;
  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function requestClientAddress(
  request: Request,
  trustProxyClientIp: boolean,
): string {
  const normalizeIpAddress = (value: string): string | null => {
    const candidate = value.trim().toLowerCase();
    if (candidate.length === 0 || candidate.length > 64) return null;
    if (candidate.startsWith("::ffff:")) {
      const ipv4 = candidate.slice("::ffff:".length);
      if (isIP(ipv4) === 4) return ipv4;
    }
    const kind = isIP(candidate);
    if (kind === 4) return candidate;
    if (kind === 6) {
      try {
        const hostname = new URL(`http://[${candidate}]/`).hostname;
        return hostname.slice(1, -1);
      } catch {
        return null;
      }
    }
    return null;
  };
  if (trustProxyClientIp) {
    const forwarded = request.headers["x-real-ip"];
    if (typeof forwarded === "string") {
      const normalized = normalizeIpAddress(forwarded);
      if (normalized !== null) return normalized;
    }
  }
  return normalizeIpAddress(request.socket.remoteAddress ?? "") ?? "unknown";
}

function defaultLogger(event: RemoteMcpLogEvent): void {
  const message = JSON.stringify({
    timestamp: new Date().toISOString(),
    service: SERVER_NAME,
    ...event,
  });
  if (event.event.endsWith("_failed")) {
    console.error(message);
  } else {
    console.log(message);
  }
}

/**
 * Build the authless, stateless Streamable HTTP application used by Claude.
 * The injected inventory is process-owned and intentionally survives each
 * request-scoped McpServer.
 */
export function createRemoteMcpApplication(
  options: RemoteMcpAppOptions,
): RemoteMcpApplication {
  const bodyLimitBytes = positiveInteger(
    options.bodyLimitBytes ?? DEFAULT_BODY_LIMIT_BYTES,
    "bodyLimitBytes",
    1024 * 1024,
  );
  const rateLimitPerMinute = positiveInteger(
    options.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MINUTE,
    "rateLimitPerMinute",
    100_000,
  );
  const globalRateLimitPerMinute = positiveInteger(
    options.globalRateLimitPerMinute ?? DEFAULT_GLOBAL_RATE_LIMIT_PER_MINUTE,
    "globalRateLimitPerMinute",
    100_000,
  );
  if (globalRateLimitPerMinute < rateLimitPerMinute) {
    throw new Error(
      "globalRateLimitPerMinute must be greater than or equal to rateLimitPerMinute",
    );
  }
  const maxConcurrentRequests = positiveInteger(
    options.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS,
    "maxConcurrentRequests",
    100,
  );
  const allowedHosts = normalizedSet(options.allowedHosts ?? []);
  const allowedOrigins = new Set(
    (options.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS).map((value) =>
      value.trim().toLowerCase(),
    ),
  );
  const now = options.now ?? Date.now;
  const log = options.logger ?? defaultLogger;
  const clientKeySecret = randomBytes(32);

  let shuttingDown = false;
  let activeRequests = 0;
  let rateWindow = Math.floor(now() / 60_000);
  let globalRateCount = 0;
  const clientRateCounts = new Map<string, number>();
  const idleWaiters = new Set<() => void>();

  const app = express();
  app.disable("x-powered-by");
  app.use(compression({ threshold: 1024 }));

  app.use((request, response, next) => {
    const requestId = randomUUID();
    const startedAt = now();
    response.locals.requestId = requestId;
    response.setHeader("X-Request-Id", requestId);
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Robots-Tag", "noindex, nofollow");

    let logged = false;
    const writeLog = () => {
      if (logged) return;
      logged = true;
      log({
        event: "http_request",
        request_id: requestId,
        method: request.method,
        path: request.path,
        status: response.statusCode,
        duration_ms: Math.max(0, now() - startedAt),
      });
    };
    response.once("finish", writeLog);
    response.once("close", writeLog);
    next();
  });

  app.get("/", (_request, response) => {
    response.json({
      name: SERVER_NAME,
      version: SERVER_VERSION,
      status: "public-beta",
      transport: "streamable-http",
      authentication: "none",
      mcp_endpoint: "/mcp",
      health_endpoint: "/health",
      documentation:
        "https://github.com/obundh/korea-public-data-catalog-mcp#readme",
      privacy_policy:
        "https://github.com/obundh/korea-public-data-catalog-mcp/blob/main/PRIVACY.md",
      safety_notice:
        "https://github.com/obundh/korea-public-data-catalog-mcp/blob/main/LEGAL-SAFETY.md",
      support:
        "https://github.com/obundh/korea-public-data-catalog-mcp/issues",
      security_contact:
        "https://github.com/obundh/korea-public-data-catalog-mcp/security/advisories/new",
      scope:
        "Static public-data catalog metadata routing only; no live API or source-data calls.",
    });
  });

  const healthHandler = (_request: Request, response: Response) => {
    if (shuttingDown) {
      response.status(503).json({ status: "shutting-down" });
      return;
    }
    const coverage = options.inventory.coverage();
    const healthCoverage = coverage as unknown as {
      release_channel?: string;
      snapshot?: { cutoff_at?: string };
      typed_projection_count?: number;
      record_count?: number;
    };
    response.json({
      status: "ok",
      name: SERVER_NAME,
      version: SERVER_VERSION,
      release_channel: healthCoverage.release_channel ?? "UNKNOWN",
      snapshot_date: healthCoverage.snapshot?.cutoff_at ?? null,
      record_count:
        healthCoverage.typed_projection_count ??
        healthCoverage.record_count ??
        null,
      readonly: true,
      network_access: false,
    });
  };
  app.get("/health", healthHandler);
  app.get("/healthz", healthHandler);

  app.use("/mcp", (request, response, next) => {
    if (allowedHosts.size > 0) {
      const hostname = requestHostname(request);
      if (hostname === null || !allowedHosts.has(hostname)) {
        jsonRpcError(response, 403, -32000, "Host is not allowed");
        return;
      }
    }

    const origin = request.headers.origin?.trim().toLowerCase();
    if (origin !== undefined) {
      if (!allowedOrigins.has(origin)) {
        jsonRpcError(response, 403, -32000, "Origin is not allowed");
        return;
      }
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Vary", "Origin");
      response.setHeader(
        "Access-Control-Expose-Headers",
        "Mcp-Protocol-Version, Mcp-Session-Id, X-Request-Id",
      );
    }
    next();
  });

  app.options("/mcp", (request, response) => {
    if (request.headers.origin !== undefined) {
      response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      response.setHeader(
        "Access-Control-Allow-Headers",
        "Accept, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id",
      );
      response.setHeader("Access-Control-Max-Age", "600");
    }
    response.status(204).end();
  });

  app.use("/mcp", (request, response, next) => {
    if (request.method !== "POST") {
      next();
      return;
    }
    const contentLength = Number(request.headers["content-length"] ?? 0);
    if (Number.isFinite(contentLength) && contentLength > bodyLimitBytes) {
      jsonRpcError(response, 413, -32001, "Request body is too large");
      return;
    }
    const contentType = request.headers["content-type"];
    if (
      typeof contentType !== "string" ||
      !/^application\/json(?:\s*;|$)/iu.test(contentType)
    ) {
      jsonRpcError(response, 415, -32000, "Content-Type must be application/json");
      return;
    }
    next();
  });

  app.use(
    "/mcp",
    express.json({
      limit: bodyLimitBytes,
      strict: true,
      type: ["application/json", "application/*+json"],
    }),
  );

  // Only syntactically valid JSON POSTs consume request quotas.
  // Health checks, preflights, unsupported methods, bad origins/content types,
  // malformed JSON, oversized payloads and disabled batches do not consume them.
  app.use("/mcp", (request, response, next) => {
    if (request.method !== "POST" || shuttingDown) {
      next();
      return;
    }
    if (Array.isArray(request.body)) {
      jsonRpcError(response, 400, -32600, "JSON-RPC batch requests are disabled");
      return;
    }

    const requestTime = now();
    const currentWindow = Math.floor(requestTime / 60_000);
    if (currentWindow !== rateWindow) {
      rateWindow = currentWindow;
      globalRateCount = 0;
      clientRateCounts.clear();
    }
    const secondsUntilReset = Math.max(
      1,
      Math.ceil(((rateWindow + 1) * 60_000 - requestTime) / 1000),
    );
    response.setHeader(
      "RateLimit-Policy",
      `\"client\";q=${rateLimitPerMinute};w=60, \"replica\";q=${globalRateLimitPerMinute};w=60`,
    );
    if (globalRateCount >= globalRateLimitPerMinute) {
      response.setHeader(
        "RateLimit",
        `\"replica\";r=0;t=${secondsUntilReset}`,
      );
      response.setHeader("Retry-After", String(secondsUntilReset));
      jsonRpcError(response, 429, -32000, "Aggregate request limit reached");
      return;
    }
    const clientAddress = requestClientAddress(
      request,
      options.trustProxyClientIp ?? false,
    );
    const clientKey = createHmac("sha256", clientKeySecret)
      .update(clientAddress)
      .digest("base64url");
    const clientRateCount = clientRateCounts.get(clientKey) ?? 0;
    if (clientRateCount >= rateLimitPerMinute) {
      response.setHeader(
        "RateLimit",
        `\"client\";r=0;t=${secondsUntilReset}`,
      );
      response.setHeader("Retry-After", String(secondsUntilReset));
      jsonRpcError(response, 429, -32000, "Caller request limit exceeded");
      return;
    }
    clientRateCounts.set(clientKey, clientRateCount + 1);
    globalRateCount += 1;
    response.setHeader(
      "RateLimit",
      `\"client\";r=${Math.max(0, rateLimitPerMinute - clientRateCount - 1)};t=${secondsUntilReset}`,
    );
    next();
  });

  app.post("/mcp", async (request, response) => {
    if (shuttingDown) {
      jsonRpcError(response, 503, -32000, "Server is shutting down");
      return;
    }
    if (activeRequests >= maxConcurrentRequests) {
      response.setHeader("Retry-After", "1");
      jsonRpcError(response, 503, -32000, "Server is busy; retry shortly");
      return;
    }

    response.setTimeout(30_000, () => {
      if (!response.headersSent) {
        jsonRpcError(response, 504, -32000, "Request timed out");
      } else {
        response.destroy();
      }
    });

    activeRequests += 1;
    const mcpServer = createServer({
      mode: "catalog",
      inventory: options.inventory,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(request, response, request.body);
    } catch (error) {
      log({
        event: "mcp_request_failed",
        request_id: String(response.locals.requestId ?? ""),
        error_name: error instanceof Error ? error.name : "UnknownError",
      });
      if (!response.headersSent) {
        jsonRpcError(response, 500, -32603, "Internal server error");
      } else {
        response.destroy();
      }
    } finally {
      await mcpServer.close().catch(() => undefined);
      activeRequests -= 1;
      if (activeRequests === 0) {
        for (const resolveIdle of idleWaiters) resolveIdle();
        idleWaiters.clear();
      }
    }
  });

  app.all("/mcp", (_request, response) => {
    response.setHeader("Allow", "POST, OPTIONS");
    jsonRpcError(response, 405, -32000, "Method not allowed");
  });

  const bodyErrorHandler: ErrorRequestHandler = (
    error: unknown,
    _request: Request,
    response: Response,
    _next: NextFunction,
  ) => {
    const parsed = error as BodyParserError;
    if (parsed.type === "entity.too.large" || parsed.status === 413) {
      jsonRpcError(response, 413, -32001, "Request body is too large");
      return;
    }
    if (parsed.status === 415) {
      jsonRpcError(response, 415, -32000, "Unsupported request encoding");
      return;
    }
    if (parsed instanceof SyntaxError || parsed.status === 400) {
      jsonRpcError(response, 400, -32700, "Invalid JSON request body");
      return;
    }
    log({
      event: "http_middleware_failed",
      request_id: String(response.locals.requestId ?? ""),
      error_name: parsed instanceof Error ? parsed.name : "UnknownError",
    });
    jsonRpcError(response, 500, -32603, "Internal server error");
  };
  app.use(bodyErrorHandler);

  app.use((_request, response) => {
    response.status(404).json({ error: "Not found" });
  });

  return {
    app,
    beginShutdown() {
      shuttingDown = true;
    },
    activeRequestCount() {
      return activeRequests;
    },
    async waitForIdle(timeoutMs: number) {
      if (activeRequests === 0) return true;
      return await new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (idle: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          idleWaiters.delete(onIdle);
          resolve(idle);
        };
        const onIdle = () => finish(true);
        const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
        timer.unref();
        idleWaiters.add(onIdle);
      });
    },
  };
}
