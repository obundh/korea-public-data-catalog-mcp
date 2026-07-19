import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import {
  PUBLIC_CATALOG_PARSED_RECORD_COUNT,
  PUBLIC_CATALOG_SOURCE_REPORTED_RECORD_COUNT,
  PublicCatalogInventory,
} from "../src/public-catalog-inventory.js";
import { registerPublicDataTools } from "../src/public-data-tools.js";

const root = resolve(import.meta.dirname, "..");
const catalogPath = resolve(
  root,
  "catalog/data-go-kr-public-catalog-2026-06-30.json.gz",
);
const manifestPath = resolve(
  root,
  "catalog/data-go-kr-public-catalog-2026-06-30.manifest.json",
);

test("bundled public catalog preserves all parsed rows and the source count discrepancy", () => {
  const inventory = new PublicCatalogInventory();
  try {
    const coverage = inventory.coverage();
    assert.equal(coverage.release_channel, "PUBLIC_CATALOG_BETA");
    assert.equal(coverage.record_count, PUBLIC_CATALOG_PARSED_RECORD_COUNT);
    assert.equal(coverage.parsed_record_count, 96_056);
    assert.equal(
      coverage.source_reported_record_count,
      PUBLIC_CATALOG_SOURCE_REPORTED_RECORD_COUNT,
    );
    assert.equal(coverage.source_reported_record_count, 87_581);
    assert.equal(coverage.count_discrepancy, 8_475);
    assert.deepEqual(coverage.catalog_type_counts, {
      FILE: 83_695,
      API: 12_061,
      STD: 300,
    });
    assert.equal(coverage.count_scope, "OFFICIAL_CSV_PARSED_ROWS");
    assert.equal(coverage.is_national_total, false);
    assert.equal(coverage.completeness_claimed, false);
    assert.equal(coverage.network_access, false);
    assert.equal(coverage.actual_data_values_included, false);
    assert.equal(coverage.source_descriptions_included, false);
    assert.equal(coverage.contact_details_included, false);
    assert.equal(coverage.source_snapshot_date, "2026-06-30");
  } finally {
    inventory.close();
  }
});

test("catalog artifact allowlist contains routing metadata but no descriptions or contacts", () => {
  const compressed = readFileSync(catalogPath);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    compressed_sha256: string;
    parsed_record_count: number;
    fields: string[];
    global_fields: string[];
    contains_actual_data_values: boolean;
    contains_source_descriptions: boolean;
    contains_contact_details: boolean;
  };
  assert.equal(
    createHash("sha256").update(compressed).digest("hex"),
    manifest.compressed_sha256,
  );
  assert.deepEqual(manifest.fields, [
    "catalog_key",
    "catalog_type",
    "title",
    "provider",
    "classification",
    "format",
    "update_cycle",
    "official_url",
    "source_license_label",
    "keywords",
  ]);
  assert.deepEqual(manifest.global_fields, ["source_snapshot_date"]);
  assert.equal(manifest.contains_actual_data_values, false);
  assert.equal(manifest.contains_source_descriptions, false);
  assert.equal(manifest.contains_contact_details, false);

  const payload = JSON.parse(gunzipSync(compressed).toString("utf8")) as {
    records: string[][];
    fields: string[];
  };
  assert.equal(payload.records.length, manifest.parsed_record_count);
  assert.equal(payload.records.every((row) => row.length === 10), true);
  assert.equal(payload.fields.includes("설명"), false);
  assert.equal(payload.fields.includes("관리부서 전화번호"), false);
  assert.equal(payload.fields.includes("관리 부서명"), false);
  assert.equal(payload.fields.includes("파일데이터명"), false);
});

test("full catalog searches titles, providers, classifications, formats, and keywords", () => {
  const inventory = new PublicCatalogInventory();
  try {
    const byTitle = inventory.searchDatasets({ query: "법제업무편람", limit: 5 });
    const handbook = byTitle.items.find(
      (item) => item.catalog_metadata.catalog_key === "15000249",
    );
    assert.ok(handbook);
    assert.equal(handbook.canonical_record_id, "data-go-kr-file-15000249");
    assert.equal(handbook.provider.name, "법제처");
    assert.equal(handbook.access_type, "FILE");
    assert.deepEqual(handbook.formats, ["PDF"]);
    assert.equal(
      handbook.official_url,
      "https://www.data.go.kr/data/15000249/fileData.do",
    );
    assert.equal(handbook.catalog_metadata.source_snapshot_date, "2026-06-30");
    assert.ok(handbook.catalog_metadata.keywords.includes("입법절차"));
    assert.equal(handbook.catalog_metadata.actual_data_values_included, false);
    assert.equal(handbook.fields.authoritative, false);
    assert.deepEqual(handbook.fields.names, []);
    assert.deepEqual(handbook.join_keys, []);

    const keywordResult = inventory.searchDatasets({
      query: "입법절차",
      providers: ["법제처"],
      formats: ["PDF"],
      limit: 5,
    });
    assert.ok(
      keywordResult.items.some(
        (item) => item.catalog_metadata.catalog_key === "15000249",
      ),
    );
    assert.equal(keywordResult.catalog_scope.parsed_record_count, 96_056);
    assert.equal(keywordResult.catalog_scope.source_reported_record_count, 87_581);

    const details = inventory.getDatasetDetails(handbook.canonical_record_id);
    assert.ok(details);
    assert.equal(details.record.title, handbook.title);
    assert.equal(details.linked.operations.length, 0);

    const impossible = inventory.searchDatasets({
      query: "텔레포트 사고",
      limit: 10,
    });
    assert.equal(impossible.total, 0);

    const sources = inventory.listSources({ only_with_records: true });
    assert.equal(sources.total, 1);
    assert.equal(sources.sources[0]?.coverage.records, 96_056);

    const recommendation = inventory.recommendCombination({
      goal: "기상과 법제 정보 탐색",
      data_needs: ["ASOS", "법제업무편람"],
      limit: 6,
    });
    assert.deepEqual(recommendation.unmet_needs, []);
    assert.ok(
      recommendation.recommended_datasets.some((item) =>
        item.title.includes("ASOS"),
      ),
    );
    assert.ok(
      recommendation.recommended_datasets.some(
        (item) => item.catalog_metadata.catalog_key === "15000249",
      ),
    );

    const design = inventory.designProduct({
      goal: "기상 관측 안내 서비스",
      data_needs: ["ASOS"],
    });
    assert.equal(design.release_channel, "PUBLIC_CATALOG_BETA");
    assert.ok(design.recommended_datasets.length > 0);

    const feasibility = inventory.checkFeasibility({
      dataset_ids: [handbook.canonical_record_id],
    });
    assert.equal(feasibility.status, "PARTIAL");
    assert.equal(feasibility.resolved_records.length, 1);
    assert.ok(feasibility.warnings.includes("NO_VERIFIED_SCHEMA_OR_JOIN_KEYS"));
  } finally {
    inventory.close();
  }
});

test("default MCP runtime routes against the full static catalog without live data calls", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new McpServer({
    name: "public-catalog-runtime-test",
    version: "0.3.0-beta.1",
  });
  registerPublicDataTools(server);
  const client = new Client({
    name: "public-catalog-runtime-client",
    version: "0.3.0-beta.1",
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const coverage = await client.callTool({
      name: "get_inventory_coverage_status",
      arguments: {},
    });
    assert.equal(coverage.isError, undefined);
    const value = coverage.structuredContent as Record<string, any>;
    assert.equal(value.release_channel, "PUBLIC_CATALOG_BETA");
    assert.equal(value.record_count, 96_056);
    assert.equal(value.source_reported_record_count, 87_581);
    assert.equal(value.count_discrepancy, 8_475);
    assert.equal(value.network_access, false);
    assert.equal(value.advisory.actual_data_values_queried, false);

    const search = await client.callTool({
      name: "search_public_datasets",
      arguments: { query: "ASOS", limit: 5 },
    });
    assert.equal(search.isError, undefined);
    const searchValue = search.structuredContent as Record<string, any>;
    assert.ok(searchValue.items.length > 0);
    assert.ok(
      searchValue.items.every((item: any) =>
        item.official_url.startsWith("https://www.data.go.kr/"),
      ),
    );

    const tools = await client.listTools();
    assert.equal(tools.tools.length, 7);
    assert.equal(tools.tools.some((tool) => tool.name === "call_api"), false);
  } finally {
    await client.close();
    await server.close();
  }
});
