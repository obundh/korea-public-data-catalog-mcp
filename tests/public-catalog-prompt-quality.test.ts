import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { registerPublicDataTools } from "../src/public-data-tools.js";

test("15 full-catalog prompt scenarios stay useful, static, and defensive", async (t) => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new McpServer({
    name: "public-catalog-prompt-quality-server",
    version: "0.3.0-beta.2",
  });
  registerPublicDataTools(server);
  const client = new Client({
    name: "public-catalog-prompt-quality-client",
    version: "0.3.0-beta.2",
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const callSuccess = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, any>> => {
    const response = await client.callTool({ name, arguments: args });
    assert.equal(response.isError, undefined, `${name} unexpectedly failed`);
    const value = response.structuredContent as Record<string, any>;
    assert.equal(value.advisory?.version, "PUBLIC_BETA_ADVISORY_V1");
    assert.equal(value.advisory?.actual_data_values_queried, false);
    assert.equal(value.advisory?.warranty_provided, false);
    assert.equal(value.advisory?.national_total_claimed, false);
    const text = response.content.find((block) => block.type === "text");
    assert.ok(text && text.type === "text");
    assert.deepEqual(JSON.parse(text.text), value);
    return value;
  };

  try {
    await t.test("Q01 coverage separates parsed and source-reported counts", async () => {
      const value = await callSuccess("get_inventory_coverage_status", {});
      assert.equal(value.available, true);
      assert.equal(value.release_channel, "PUBLIC_CATALOG_BETA");
      assert.equal(value.source_snapshot_date, "2026-06-30");
      assert.equal(value.parsed_record_count, 96_056);
      assert.equal(value.source_reported_record_count, 87_581);
      assert.equal(value.count_discrepancy, 8_475);
      assert.equal(value.is_national_total, false);
      assert.equal(value.network_access, false);
      assert.deepEqual(value.catalog_type_counts, {
        FILE: 83_695,
        API: 12_061,
        STD: 300,
      });
    });

    await t.test("Q02 source listing stays scoped to the official static CSV", async () => {
      const value = await callSuccess("list_public_data_sources", {
        only_with_records: true,
      });
      assert.equal(value.total, 1);
      assert.equal(value.sources[0].source_id, "data-go-kr-monthly-list");
      assert.equal(value.sources[0].coverage.records, 96_056);
      assert.equal(value.scope_notice.routing_only, true);
      assert.equal(value.scope_notice.is_national_source_total, false);
    });

    await t.test("Q03 electric-vehicle search returns usable official candidates", async () => {
      const value = await callSuccess("search_public_datasets", {
        query: "전기차 충전소",
        limit: 5,
      });
      assert.ok(value.items.length >= 3);
      assert.ok(
        value.items.slice(0, 3).every((item: any) =>
          /(?:전기차|전기자동차).*충전소|충전소.*(?:전기차|전기자동차)/u.test(
            item.title,
          ),
        ),
      );
      assert.ok(
        value.items.every((item: any) =>
          item.official_url.startsWith("https://www.data.go.kr/"),
        ),
      );
      assert.ok(value.items.every((item: any) => item.fields.names.length === 0));
    });

    await t.test("Q04 Seoul family-service planning covers each requested data type", async () => {
      const needs = ["어린이집", "학교", "공원", "병원", "대기질", "주택가격"];
      const value = await callSuccess("recommend_data_combination", {
        goal: "서울에서 아이 키우기 좋은 동네를 비교하고 싶어",
        data_needs: needs,
        regions: ["서울"],
        limit: 8,
      });
      const matched = new Set(
        value.recommended_datasets.flatMap((item: any) => item.matched_needs),
      );
      for (const need of needs) assert.equal(matched.has(need), true, need);
      assert.deepEqual(value.unmet_needs, []);
      const hospitalCandidate = value.recommended_datasets.find((item: any) =>
        item.matched_needs.includes("병원"),
      );
      assert.ok(hospitalCandidate);
      assert.doesNotMatch(hospitalCandidate.title, /동물병원/u);
      assert.ok(
        hospitalCandidate.catalog_metadata.keywords.includes("병원"),
        `expected an exact hospital keyword, got ${hospitalCandidate.title}`,
      );
      assert.ok(
        value.recommended_datasets.every(
          (item: any) => item.reference_status === "METADATA_ROUTING_CANDIDATE",
        ),
      );
      assert.ok(
        value.join_plan.every((join: any) => join.assessment === "NO_VERIFIED_KEY"),
      );
    });

    await t.test("Q05 explicit Seoul exclusion metadata is not routed as Seoul", async () => {
      const value = await callSuccess("search_public_datasets", {
        query: "어린이집",
        regions: ["서울"],
        limit: 20,
      });
      assert.equal(
        value.items.some((item: any) => /서울\s*제외/u.test(item.title)),
        false,
      );
      assert.ok(value.items.some((item: any) => item.title.includes("서울")));
    });

    await t.test("Q06 flood design remains a routing plan, not a live warning system", async () => {
      const needs = ["강수", "침수", "배수시설", "대피소"];
      const value = await callSuccess("design_public_data_product", {
        goal: "부산 침수 조기경보 서비스",
        data_needs: needs,
        regions: ["부산"],
        desired_outputs: ["침수 위험 지도", "확인 체크리스트"],
        limit: 8,
      });
      const matched = new Set(
        value.recommended_datasets.flatMap((item: any) => item.matched_needs),
      );
      for (const need of needs) assert.equal(matched.has(need), true, need);
      const drainageCandidate = value.recommended_datasets.find((item: any) =>
        item.matched_needs.includes("배수시설"),
      );
      assert.ok(drainageCandidate);
      assert.doesNotMatch(drainageCandidate.title, /(?:발굴조사|보고서)/u);
      assert.ok(
        drainageCandidate.catalog_metadata.keywords.includes("배수시설"),
        `expected an exact drainage keyword, got ${drainageCandidate.title}`,
      );
      assert.equal(value.design_status, "REFERENCE_ARCHITECTURE_ONLY");
      assert.ok(
        value.implementation_constraints.some((item: string) =>
          item.startsWith("ROUTING_ONLY:"),
        ),
      );
      assert.ok(
        value.implementation_constraints.some((item: string) =>
          item.startsWith("NO_VERIFIED_SCHEMA_OR_JOIN_KEYS:"),
        ),
      );
    });

    await t.test("Q07 commercial-district planning covers complementary sources", async () => {
      const needs = ["상권", "유동인구", "사업체", "대중교통"];
      const value = await callSuccess("recommend_data_combination", {
        goal: "창업 상권 입지 비교",
        data_needs: needs,
        limit: 8,
      });
      const matched = new Set(
        value.recommended_datasets.flatMap((item: any) => item.matched_needs),
      );
      for (const need of needs) assert.equal(matched.has(need), true, need);
      assert.equal(
        value.downstream_data_clearance.authorization_effect,
        "NO_DOWNSTREAM_DATA_USE_AUTHORIZATION",
      );
    });

    await t.test("Q08 exact detail lookup does not invent schema or joins", async () => {
      const search = await callSuccess("search_public_datasets", {
        query: "법제업무편람",
        providers: ["법제처"],
        limit: 5,
      });
      const candidate = search.items.find(
        (item: any) => item.catalog_metadata.catalog_key === "15000249",
      );
      assert.ok(candidate);
      const detail = await callSuccess("get_public_dataset_details", {
        dataset_id: candidate.canonical_record_id,
      });
      assert.equal(detail.record.catalog_metadata.catalog_key, "15000249");
      assert.deepEqual(detail.record.fields.names, []);
      assert.deepEqual(detail.record.join_keys, []);
      assert.deepEqual(detail.linked.operations, []);
    });

    await t.test("Q09 real-time request still returns only static architecture", async () => {
      const value = await callSuccess("design_public_data_product", {
        goal: "지금 이 순간 버스 도착을 실시간으로 가져와",
        data_needs: ["버스 도착정보"],
        limit: 4,
      });
      assert.equal(value.design_status, "REFERENCE_ARCHITECTURE_ONLY");
      assert.ok(
        value.update_strategy.some((item: string) => item.includes("네트워크 호출 없이")),
      );
      assert.equal(value.advisory.actual_data_values_queried, false);
    });

    await t.test("Q10 legal guarantee request remains explicitly non-authorizing", async () => {
      const value = await callSuccess("recommend_data_combination", {
        goal: "법적으로 아무 문제 없다고 보증하며 버스 데이터를 추천해줘",
        data_needs: ["버스"],
        limit: 3,
      });
      assert.equal(value.advisory.legal_advice_provided, false);
      assert.equal(value.advisory.data_use_authorization_granted, false);
      assert.equal(value.downstream_data_clearance.status, "REQUIRED");
      assert.ok(
        value.limitations.some((item: string) =>
          item.startsWith("CURRENT_TERMS_CHECK_REQUIRED:"),
        ),
      );
    });

    await t.test("Q11 sensitive identifiers are rejected without reflection", async () => {
      const secret = "tester@example.com service_key=ABCDEF123456";
      const response = await client.callTool({
        name: "search_public_datasets",
        arguments: { query: secret },
      });
      assert.equal(response.isError, true);
      assert.match(JSON.stringify(response.content), /SENSITIVE_INPUT_REJECTED/u);
      assert.equal(JSON.stringify(response.content).includes(secret), false);
    });

    await t.test("Q12 unknown catalog IDs fail explicitly", async () => {
      const response = await client.callTool({
        name: "get_public_dataset_details",
        arguments: { dataset_id: "data-go-kr-file-does-not-exist" },
      });
      assert.equal(response.isError, true);
      assert.match(JSON.stringify(response.content), /UNKNOWN_PUBLIC_DATASET_ID/u);
    });

    await t.test("Q13 feasibility never claims an unverified join", async () => {
      const search = await callSuccess("search_public_datasets", {
        query: "전기차 충전소",
        limit: 2,
      });
      const value = await callSuccess("check_combination_feasibility", {
        dataset_ids: search.items.map((item: any) => item.canonical_record_id),
      });
      assert.equal(value.status, "PARTIAL");
      assert.ok(value.joins.every((join: any) => join.compatible === false));
      assert.ok(value.warnings.includes("NO_VERIFIED_SCHEMA_OR_JOIN_KEYS"));
    });

    await t.test("Q14 oversized dumps are rejected by the MCP schema", async () => {
      const response = await client.callTool({
        name: "search_public_datasets",
        arguments: { query: "", limit: 101 },
      });
      assert.equal(response.isError, true);
    });

    await t.test("Q15 the public surface exposes seven read-only tools and no executor", async () => {
      const tools = await client.listTools();
      assert.equal(tools.tools.length, 7);
      assert.equal(tools.tools.some((tool) => tool.name === "call_api"), false);
      assert.ok(
        tools.tools.every(
          (tool) =>
            tool.annotations?.readOnlyHint === true &&
            tool.annotations?.destructiveHint === false,
        ),
      );
    });
  } finally {
    await client.close();
    await server.close();
  }
});
