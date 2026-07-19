import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import {
  BETA_PREVIEW_RECORD_COUNT,
  BetaPreviewInventory,
} from "../src/beta-preview-inventory.js";
import { registerPublicDataTools } from "../src/public-data-tools.js";

test("bundled beta coverage is explicitly a small non-national static preview", () => {
  const inventory = new BetaPreviewInventory();
  try {
    const coverage = inventory.coverage();
    assert.equal(coverage.release_channel, "BETA_PREVIEW");
    assert.equal(coverage.record_count, BETA_PREVIEW_RECORD_COUNT);
    assert.equal(coverage.record_count, 14);
    assert.equal(coverage.count_scope, "CURATED_EXAMPLES_ONLY");
    assert.equal(coverage.is_national_total, false);
    assert.equal(coverage.national_total_known, false);
    assert.equal(coverage.completeness_claimed, false);
    assert.equal(coverage.network_access, false);
    assert.equal(coverage.actual_data_values_included, false);
    assert.equal(coverage.hard_blocker_count, 14);
    assert.equal(coverage.blocker_record_count, 14);
    assert.equal(coverage.snapshot.cutoff_at, "2026-07-19");
    assert.deepEqual(
      inventory
        .searchDatasets({ limit: 100 })
        .items.map((item) => item.canonical_record_id)
        .sort(),
      [
        "15000563",
        "15047085",
        "15057151",
        "15057210",
        "15096534",
        "15099377",
        "15110767",
        "15124003",
        "15128034",
        "15130537",
        "15139580",
        "15142599",
        "15151674",
        "3043726",
      ].map((id) => `beta-data-go-kr-${id}`),
    );
  } finally {
    inventory.close();
  }
});

test("beta search returns official links while withholding schema and rights approval claims", () => {
  const inventory = new BetaPreviewInventory();
  try {
    const result = inventory.searchDatasets({ query: "버스 정류장" });
    assert.ok(result.total >= 1);
    const bus = result.items.find((item) => item.title.includes("버스"));
    assert.ok(bus);
    assert.equal(bus.official_url, "https://www.data.go.kr/data/15099377/fileData.do");
    assert.equal(bus.status, "REFERENCE_ONLY");
    assert.equal(bus.fields.authoritative, false);
    assert.deepEqual(bus.fields.names, []);
    assert.deepEqual(bus.join_keys, []);
    assert.equal(bus.rights.rights_status, "SOURCE_LABEL_UNVERIFIED");
    assert.equal(bus.rights.license_status, "THIRD_PARTY_REVIEW");
    assert.equal(bus.rights.third_party_rights_status, "PRESENT");
    assert.equal(bus.rights.third_party_rights_review_required, true);
    assert.equal(bus.rights.recommendation_eligible, false);
    assert.equal(bus.rights.source_label_is_legal_approval, false);
    assert.equal(bus.rights.current_terms_check_required, true);
    assert.equal(bus.beta_preview.actual_data_values_included, false);
    assert.equal(bus.beta_preview.source_description_copied, false);

    const asos = inventory.searchDatasets({ query: "ASOS" }).items[0];
    assert.ok(asos);
    assert.equal(asos.official_url, "https://www.data.go.kr/data/15057210/openapi.do");
    assert.equal(asos.rights.license_status, "THIRD_PARTY_REVIEW");
    assert.equal(asos.rights.third_party_rights_status, "PRESENT");
    assert.equal(asos.rights.third_party_rights_review_required, true);
  } finally {
    inventory.close();
  }
});

test("beta recommendations remain reference candidates and never assert a join key", () => {
  const inventory = new BetaPreviewInventory();
  try {
    const recommendation = inventory.recommendCombination({
      goal: "공원과 버스 접근성 아이디어",
      data_needs: ["공원", "버스"],
      regions: ["서울"],
    });
    assert.equal(recommendation.recommendation_status, "REFERENCE_CANDIDATES_ONLY");
    assert.ok(recommendation.recommended_datasets.some((item) => item.title.includes("공원")));
    assert.ok(recommendation.recommended_datasets.some((item) => item.title.includes("버스")));
    assert.ok(
      recommendation.join_plan.every(
        (join) =>
          join.assessment === "NO_VERIFIED_KEY" && join.shared_keys.length === 0,
      ),
    );
    assert.equal(
      recommendation.downstream_data_clearance.authorization_effect,
      "NO_DOWNSTREAM_DATA_USE_AUTHORIZATION",
    );
    assert.ok(
      recommendation.limitations.some((item) => item.startsWith("BETA_PREVIEW_ONLY")),
    );
    assert.ok(
      recommendation.limitations.some((item) => item.startsWith("RIGHTS_NOT_APPROVED")),
    );

    const conflictingLocal = inventory.recommendCombination({
      goal: "서울 주차장 찾기",
      data_needs: ["주차장"],
      regions: ["서울"],
    });
    assert.deepEqual(conflictingLocal.recommended_datasets, []);
    assert.deepEqual(conflictingLocal.unmet_needs, ["주차장"]);

    const nationwide = inventory.recommendCombination({
      goal: "서울 응급의료기관 탐색",
      data_needs: ["응급의료"],
      regions: ["서울"],
    });
    assert.ok(
      nationwide.recommended_datasets.some(
        (item) => item.official_url === "https://www.data.go.kr/data/15000563/openapi.do",
      ),
    );
  } finally {
    inventory.close();
  }
});

test("beta feasibility is partial even for known ids and closed inventories fail closed", () => {
  const inventory = new BetaPreviewInventory();
  const search = inventory.searchDatasets({ query: "병원" });
  const id = search.items[0]?.canonical_record_id;
  assert.ok(id);
  const result = inventory.checkFeasibility({ dataset_ids: [id] });
  assert.equal(result.status, "PARTIAL");
  assert.ok(result.blockers.includes("BETA_PREVIEW_ONLY"));
  assert.ok(result.warnings.includes("NO_VERIFIED_SCHEMA_OR_JOIN_KEYS"));
  assert.equal(result.license_requirements[0]?.source_label_is_legal_approval, false);

  const missing = inventory.checkCombinationFeasibility({
    dataset_ids: ["not-in-beta"],
  });
  assert.equal(missing.status, "NOT_FEASIBLE");
  assert.deepEqual(missing.missing_ids, ["not-in-beta"]);

  inventory.close();
  assert.throws(() => inventory.coverage(), /closed/u);
});

test("beta MCP runtime is usable by default while preserving advisory and input defenses", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new McpServer({
    name: "beta-runtime-integration-test",
    version: "0.2.0-beta.1",
  });
  registerPublicDataTools(server, { mode: "beta" });
  const client = new Client({
    name: "beta-runtime-integration-client",
    version: "0.2.0-beta.1",
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    const coverage = await client.callTool({
      name: "get_inventory_coverage_status",
      arguments: {},
    });
    assert.equal(coverage.isError, undefined);
    const coverageValue = coverage.structuredContent as {
      available: boolean;
      network_access: boolean;
      release_channel: string;
      record_count: number;
      is_national_total: boolean;
      completeness_claimed: boolean;
      snapshot: { legal_gate_passed: boolean };
      advisory: { version: string; actual_data_values_queried: boolean };
    };
    assert.equal(coverageValue.available, true);
    assert.equal(coverageValue.network_access, false);
    assert.equal(coverageValue.release_channel, "BETA_PREVIEW");
    assert.equal(coverageValue.record_count, 14);
    assert.equal(coverageValue.is_national_total, false);
    assert.equal(coverageValue.completeness_claimed, false);
    assert.equal(coverageValue.snapshot.legal_gate_passed, false);
    assert.equal(coverageValue.advisory.version, "PUBLIC_BETA_ADVISORY_V1");
    assert.equal(coverageValue.advisory.actual_data_values_queried, false);

    const goal = "서울 생활환경 비교 서비스를 만들고 싶어";
    const design = await client.callTool({
      name: "design_public_data_product",
      arguments: {
        goal,
        data_needs: ["버스", "공원", "병원", "대기질", "주택가격"],
        regions: ["서울"],
      },
    });
    assert.equal(design.isError, undefined);
    const serializedDesign = JSON.stringify(design.structuredContent);
    assert.equal(serializedDesign.includes(goal), false);
    assert.match(serializedDesign, /REFERENCE_ARCHITECTURE_ONLY/u);
    assert.match(serializedDesign, /NO_VERIFIED_SCHEMA_OR_JOIN_KEYS/u);
    assert.match(serializedDesign, /PUBLIC_BETA_ADVISORY_V1/u);

    const syntheticEmail = "private-person@example.com";
    const rejected = await client.callTool({
      name: "search_public_datasets",
      arguments: { query: `병원 담당자 ${syntheticEmail}` },
    });
    assert.equal(rejected.isError, true);
    const rejectedText = JSON.stringify(rejected.content);
    assert.match(rejectedText, /SENSITIVE_INPUT_REJECTED/u);
    assert.equal(rejectedText.includes(syntheticEmail), false);
  } finally {
    await client.close();
    await server.close();
  }
});
