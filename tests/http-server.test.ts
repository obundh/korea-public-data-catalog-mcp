import assert from "node:assert/strict";
import {
  createServer as createHttpServer,
  request as httpRequest,
  type OutgoingHttpHeaders,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { BetaPreviewInventory } from "../src/beta-preview-inventory.js";
import {
  createRemoteMcpApplication,
  type RemoteMcpAppOptions,
} from "../src/http-server.js";

const expectedTools = [
  "check_combination_feasibility",
  "design_public_data_product",
  "get_inventory_coverage_status",
  "get_public_dataset_details",
  "list_public_data_sources",
  "recommend_data_combination",
  "search_public_datasets",
];

interface RunningRemote {
  baseUrl: string;
  inventory: BetaPreviewInventory;
  runtime: ReturnType<typeof createRemoteMcpApplication>;
  httpServer: Server;
}

async function startRemote(
  t: TestContext,
  overrides: Partial<RemoteMcpAppOptions> = {},
): Promise<RunningRemote> {
  const inventory = new BetaPreviewInventory();
  const runtime = createRemoteMcpApplication({
    inventory,
    logger: () => undefined,
    ...overrides,
  });
  const httpServer = createHttpServer(runtime.app);
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const address = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  t.after(async () => {
    runtime.beginShutdown();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    inventory.close();
  });

  return { baseUrl, inventory, runtime, httpServer };
}

function initializeRequest(
  baseUrl: string,
  id: number,
  caller = "rate-test",
  clientAddress?: string,
): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(clientAddress === undefined
        ? {}
        : { "x-real-ip": clientAddress }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: caller, version: "1.0.0" },
      },
    }),
  });
}

function rawRequest(
  url: string,
  options: {
    method?: string;
    headers?: OutgoingHttpHeaders;
    chunks?: Array<string | Buffer>;
  } = {},
): Promise<{
  status: number;
  headers: import("node:http").IncomingHttpHeaders;
  body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      new URL(url),
      { method: options.method ?? "GET", headers: options.headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        response.once("error", reject);
        response.once("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    request.once("error", reject);
    for (const chunk of options.chunks ?? []) request.write(chunk);
    request.end();
  });
}

test("remote health advertises a ready, read-only metadata service", async (t) => {
  const remote = await startRemote(t);
  const root = await fetch(`${remote.baseUrl}/`);
  assert.equal(root.status, 200);
  assert.equal(root.headers.get("x-content-type-options"), "nosniff");
  assert.equal(root.headers.get("cache-control"), "no-store");
  assert.deepEqual(await root.json(), {
    name: "korea-public-data-catalog-mcp",
    version: "0.4.0-beta.1",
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
    support: "https://github.com/obundh/korea-public-data-catalog-mcp/issues",
    security_contact:
      "https://github.com/obundh/korea-public-data-catalog-mcp/security/advisories/new",
    scope:
      "Static public-data catalog metadata routing only; no live API or source-data calls.",
  });

  const health = await fetch(`${remote.baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    status: "ok",
    name: "korea-public-data-catalog-mcp",
    version: "0.4.0-beta.1",
    release_channel: "BETA_PREVIEW",
    snapshot_date: "2026-07-19",
    record_count: 14,
    readonly: true,
    network_access: false,
  });

  remote.runtime.beginShutdown();
  const draining = await fetch(`${remote.baseUrl}/healthz`);
  assert.equal(draining.status, 503);
  assert.deepEqual(await draining.json(), { status: "shutting-down" });
});

test("stateless Streamable HTTP initializes, lists, and calls tools without closing the shared inventory", async (t) => {
  const remote = await startRemote(t);
  const transport = new StreamableHTTPClientTransport(
    new URL(`${remote.baseUrl}/mcp`),
  );
  const client = new Client({
    name: "remote-http-integration-test",
    version: "1.0.0",
  });

  await client.connect(transport);
  try {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      expectedTools,
    );
    for (const tool of tools.tools) {
      assert.equal(tool.annotations?.readOnlyHint, true);
      assert.equal(tool.annotations?.destructiveHint, false);
    }

    const coverage = await client.callTool({
      name: "get_inventory_coverage_status",
      arguments: {},
    });
    assert.equal(coverage.isError, undefined);
    const coverageValue = coverage.structuredContent as Record<string, unknown>;
    assert.equal(coverageValue.release_channel, "BETA_PREVIEW");
    assert.equal(coverageValue.record_count, 14);
    assert.equal(coverageValue.network_access, false);

    const search = await client.callTool({
      name: "search_public_datasets",
      arguments: { query: "서울 공원", limit: 3 },
    });
    assert.equal(search.isError, undefined);
    const searchValue = search.structuredContent as {
      items: Array<{ official_url: string }>;
    };
    assert.ok(searchValue.items.length > 0);
    assert.ok(
      searchValue.items.every((item) =>
        item.official_url.startsWith("https://www.data.go.kr/"),
      ),
    );
  } finally {
    await client.close();
  }

  // Each HTTP message used a fresh McpServer which has already closed. The
  // externally-owned inventory must still be usable for the next request.
  assert.equal(remote.inventory.coverage().record_count, 14);
  assert.equal(remote.runtime.activeRequestCount(), 0);
});

test("remote boundary rejects unsupported methods, origins, bodies, and batches", async (t) => {
  const remote = await startRemote(t, {
    allowedHosts: ["127.0.0.1"],
    allowedOrigins: ["https://claude.ai"],
    bodyLimitBytes: 4096,
  });

  const getResponse = await fetch(`${remote.baseUrl}/mcp`);
  assert.equal(getResponse.status, 405);
  assert.equal(getResponse.headers.get("allow"), "POST, OPTIONS");

  const badOrigin = await fetch(`${remote.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://claude.ai.evil.example",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    }),
  });
  assert.equal(badOrigin.status, 403);

  const badHost = await rawRequest(`${remote.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      host: "attacker.example",
    },
    chunks: ["{}"],
  });
  assert.equal(badHost.status, 403);

  const badType = await fetch(`${remote.baseUrl}/mcp`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: "{}",
  });
  assert.equal(badType.status, 415);

  const vendorJson = await fetch(`${remote.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/vnd.example+json",
    },
    body: "{}",
  });
  assert.equal(vendorJson.status, 415);

  const unsupportedCharset = await fetch(`${remote.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json; charset=iso-8859-1",
    },
    body: "{}",
  });
  assert.equal(unsupportedCharset.status, 415);

  const missingAccept = await fetch(`${remote.baseUrl}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 9,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "boundary-test", version: "1.0.0" },
      },
    }),
  });
  assert.equal(missingAccept.status, 406);

  const invalidJson = await fetch(`${remote.baseUrl}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });
  assert.equal(invalidJson.status, 400);
  assert.equal((await invalidJson.json() as any).error.code, -32700);

  const oversized = await fetch(`${remote.baseUrl}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ payload: "x".repeat(5000) }),
  });
  assert.equal(oversized.status, 413);

  const chunkedOversized = await rawRequest(`${remote.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    chunks: ["{\"payload\":\"", "x".repeat(5000), "\"}"],
  });
  assert.equal(chunkedOversized.status, 413);

  const batch = await fetch(`${remote.baseUrl}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    ]),
  });
  assert.equal(batch.status, 400);
  assert.equal((await batch.json() as any).error.code, -32600);

  const compressedBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 77,
    method: "tools/call",
    params: {
      name: "search_public_datasets",
      arguments: { query: "서울", limit: 10 },
    },
  });
  const compressed = await rawRequest(`${remote.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "accept-encoding": "gzip",
      "content-type": "application/json",
      "content-length": Buffer.byteLength(compressedBody),
      "mcp-protocol-version": "2025-11-25",
    },
    chunks: [compressedBody],
  });
  assert.equal(compressed.status, 200);
  assert.equal(compressed.headers["content-encoding"], "gzip");
  const compressedValue = JSON.parse(gunzipSync(compressed.body).toString("utf8"));
  assert.equal(compressedValue.jsonrpc, "2.0");
  assert.equal(compressedValue.id, 77);
  assert.ok(compressedValue.result.structuredContent.items.length > 0);
});

test("public beta request limits separate callers and exclude health checks", async (t) => {
  let currentTime = 1_230_000;
  const remote = await startRemote(t, {
    rateLimitPerMinute: 2,
    globalRateLimitPerMinute: 10,
    trustProxyClientIp: true,
    now: () => currentTime,
  });
  assert.equal((await fetch(`${remote.baseUrl}/health`)).status, 200);
  assert.equal((await fetch(`${remote.baseUrl}/mcp`)).status, 405);
  assert.equal(
    (await initializeRequest(remote.baseUrl, 1, "caller-a", "198.51.100.10"))
      .status,
    200,
  );
  assert.equal(
    (await initializeRequest(remote.baseUrl, 2, "caller-a", "198.51.100.10"))
      .status,
    200,
  );
  const limited = await initializeRequest(
    remote.baseUrl,
    3,
    "caller-a",
    "198.51.100.10",
  );
  assert.equal(limited.status, 429);
  const retryAfter = Number(limited.headers.get("retry-after"));
  assert.equal(retryAfter, 30);
  assert.equal(
    (await initializeRequest(remote.baseUrl, 4, "caller-b", "203.0.113.20"))
      .status,
    200,
  );
  assert.equal((await fetch(`${remote.baseUrl}/health`)).status, 200);
  currentTime = 1_260_000;
  assert.equal(
    (await initializeRequest(remote.baseUrl, 5, "caller-a", "198.51.100.10"))
      .status,
    200,
  );
});

test("public beta keeps a higher aggregate request ceiling", async (t) => {
  const remote = await startRemote(t, {
    rateLimitPerMinute: 1,
    globalRateLimitPerMinute: 3,
    trustProxyClientIp: true,
    now: () => 1_230_000,
  });
  assert.equal(
    (await initializeRequest(remote.baseUrl, 1, "caller-a", "198.51.100.10"))
      .status,
    200,
  );
  assert.equal(
    (await initializeRequest(remote.baseUrl, 2, "caller-a", "198.51.100.10"))
      .status,
    429,
  );
  assert.equal(
    (await initializeRequest(remote.baseUrl, 3, "caller-b", "203.0.113.20"))
      .status,
    200,
  );
  assert.equal(
    (await initializeRequest(remote.baseUrl, 4, "caller-c", "192.0.2.30"))
      .status,
    200,
  );
  const limited = await initializeRequest(
    remote.baseUrl,
    5,
    "caller-d",
    "192.0.2.40",
  );
  assert.equal(limited.status, 429);
  assert.match(await limited.text(), /Aggregate request limit reached/u);
});

test("public beta normalizes trusted IP values and rejects invalid header rotation", async (t) => {
  const remote = await startRemote(t, {
    rateLimitPerMinute: 1,
    globalRateLimitPerMinute: 10,
    trustProxyClientIp: true,
    now: () => 1_230_000,
  });
  assert.equal(
    (await initializeRequest(remote.baseUrl, 1, "mapped", "::ffff:198.51.100.10"))
      .status,
    200,
  );
  assert.equal(
    (await initializeRequest(remote.baseUrl, 2, "plain", "198.51.100.10"))
      .status,
    429,
  );
  assert.equal(
    (await initializeRequest(remote.baseUrl, 3, "invalid-a", "not-an-ip"))
      .status,
    200,
  );
  assert.equal(
    (await initializeRequest(remote.baseUrl, 4, "invalid-b", "also-not-an-ip"))
      .status,
    429,
  );
});
