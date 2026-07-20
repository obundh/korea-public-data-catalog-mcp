import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export async function smokeRemoteEndpoint(endpointValue) {
  const endpoint = new URL(endpointValue);
  if (!new Set(["http:", "https:"]).has(endpoint.protocol)) {
    throw new Error("remote MCP endpoint must use HTTP or HTTPS");
  }

  const client = new Client({
    name: "korea-public-data-catalog-remote-smoke",
    version: "0.4.0-beta.1",
  });
  const transport = new StreamableHTTPClientTransport(endpoint);

  await client.connect(transport);
  try {
    const tools = await client.listTools();
    assert.equal(
      tools.tools.length,
      7,
      "remote MCP must expose exactly seven tools",
    );
    assert.ok(
      tools.tools.every(
        (tool) =>
          tool.annotations?.readOnlyHint === true &&
          tool.annotations?.destructiveHint === false,
      ),
      "every remote tool must be explicitly read-only and non-destructive",
    );

    const coverage = await client.callTool({
      name: "get_inventory_coverage_status",
      arguments: {},
    });
    assert.equal(coverage.isError, undefined);
    const coverageValue = coverage.structuredContent;
    assert.equal(coverageValue?.release_channel, "PUBLIC_CATALOG_BETA");
    assert.equal(coverageValue?.record_count, 96_056);
    assert.equal(coverageValue?.network_access, false);

    const search = await client.callTool({
      name: "search_public_datasets",
      arguments: { query: "서울 공원", limit: 3 },
    });
    assert.equal(search.isError, undefined);
    const searchValue = search.structuredContent;
    assert.ok(Array.isArray(searchValue?.items));
    assert.ok(searchValue.items.length > 0);
    assert.ok(
      searchValue.items.every(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          typeof item.official_url === "string" &&
          item.official_url.startsWith("https://www.data.go.kr/"),
      ),
    );

    const summary = {
      ok: true,
      endpoint: endpoint.href,
      tool_count: tools.tools.length,
      record_count: coverageValue.record_count,
      search_result_count: searchValue.items.length,
      readonly: true,
      network_access: false,
    };
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    return summary;
  } finally {
    await client.close();
  }
}

const invokedPath = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href
  : null;
if (invokedPath === import.meta.url) {
  await smokeRemoteEndpoint(
    process.argv[2] ?? "http://127.0.0.1:3000/mcp",
  );
}
