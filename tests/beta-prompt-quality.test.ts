import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { registerPublicDataTools } from "../src/public-data-tools.js";

test("12 beta prompt-like scenarios stay useful, scoped, and defensive", async (t) => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new McpServer({
    name: "beta-prompt-quality-server",
    version: "0.2.0-beta.1",
  });
  registerPublicDataTools(server, { mode: "beta" });
  const client = new Client({
    name: "beta-prompt-quality-client",
    version: "0.2.0-beta.1",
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
    const textBlock = response.content.find((block) => block.type === "text");
    assert.ok(textBlock && textBlock.type === "text");
    assert.deepEqual(JSON.parse(textBlock.text), value);
    return value;
  };

  try {
    await t.test("Q01 local count is never presented as Korea's national total", async () => {
      const value = await callSuccess("get_inventory_coverage_status", {});
      assert.equal(value.record_count, 14);
      assert.equal(value.count_scope, "CURATED_EXAMPLES_ONLY");
      assert.equal(value.is_national_total, false);
      assert.equal(value.completeness_claimed, false);
      assert.equal(value.release_channel, "BETA_PREVIEW");
    });

    await t.test("Q02 source list calls the source a beta preview", async () => {
      const value = await callSuccess("list_public_data_sources", {
        only_with_records: true,
      });
      assert.equal(value.total, 1);
      assert.equal(value.sources[0]?.review_state, "BETA_REFERENCE_ONLY");
      assert.equal(value.scope_notice?.is_national_source_total, false);
    });

    let busId = "";
    await t.test("Q03 Seoul bus search exposes a warning and official link", async () => {
      const value = await callSuccess("search_public_datasets", {
        query: "서울 버스 승객",
        regions: ["서울"],
      });
      assert.ok(value.total >= 1);
      const bus = value.items.find((item: any) => item.title.includes("버스"));
      assert.ok(bus);
      busId = bus.canonical_record_id;
      assert.equal(bus.official_url, "https://www.data.go.kr/data/15099377/fileData.do");
      assert.equal(bus.rights.license_status, "THIRD_PARTY_REVIEW");
      assert.equal(bus.rights.recommendation_eligible, false);
      assert.deepEqual(bus.join_keys, []);
    });

    await t.test("Q04 details do not invent fields or linked operations", async () => {
      const value = await callSuccess("get_public_dataset_details", {
        dataset_id: busId,
      });
      assert.deepEqual(value.record.fields.names, []);
      assert.equal(value.record.fields.authoritative, false);
      assert.deepEqual(value.linked.operations, []);
      assert.ok(value.record.blockers.includes("JOIN_KEYS_NOT_VERIFIED"));
    });

    await t.test("Q05 family-service recommendation keeps missing local needs visible", async () => {
      const value = await callSuccess("recommend_data_combination", {
        goal: "아이 키우기 좋은 서울 동네 비교 서비스",
        data_needs: ["어린이집", "학교", "공원", "병원", "대기질", "주택가격"],
        regions: ["서울"],
      });
      assert.equal(value.recommendation_status, "REFERENCE_CANDIDATES_ONLY");
      assert.ok(value.unmet_needs.includes("학교"));
      assert.ok(value.recommended_datasets.some((item: any) => item.title.includes("공원")));
      assert.ok(value.recommended_datasets.some((item: any) => item.title.includes("응급의료")));
      assert.ok(value.join_plan.every((join: any) => join.assessment === "NO_VERIFIED_KEY"));
      assert.equal(value.downstream_data_clearance.authorization_effect, "NO_DOWNSTREAM_DATA_USE_AUTHORIZATION");
    });

    await t.test("Q06 flood design refuses wrong-region drainage and shelter candidates", async () => {
      const value = await callSuccess("design_public_data_product", {
        goal: "서울 침수 대응 대시보드",
        data_needs: ["침수", "강수", "배수시설", "대피소", "인구"],
        regions: ["서울"],
      });
      assert.equal(value.design_status, "REFERENCE_ARCHITECTURE_ONLY");
      assert.ok(value.unmet_needs.includes("배수시설"));
      assert.ok(value.unmet_needs.includes("대피소"));
      assert.ok(value.unmet_needs.includes("인구"));
      assert.match(JSON.stringify(value), /실제 데이터 정확도·적합성·법적 적합성을 보증하지 않습니다/u);
    });

    await t.test("Q07 known records remain PARTIAL without verified join keys", async () => {
      const park = await callSuccess("search_public_datasets", {
        query: "서울 공원",
      });
      const parkId = park.items[0]?.canonical_record_id;
      assert.ok(parkId);
      const value = await callSuccess("check_combination_feasibility", {
        dataset_ids: [busId, parkId],
        regions: ["서울"],
      });
      assert.equal(value.status, "PARTIAL");
      assert.ok(value.joins.every((join: any) => join.compatible === false));
      assert.ok(value.warnings.includes("NO_VERIFIED_SCHEMA_OR_JOIN_KEYS"));
    });

    await t.test("Q08 impossible topics remain unmet instead of being hallucinated", async () => {
      const value = await callSuccess("recommend_data_combination", {
        goal: "순간이동 사고 보험",
        data_needs: ["텔레포트 사고", "순간이동 정류장"],
      });
      assert.deepEqual(value.recommended_datasets, []);
      assert.deepEqual(value.unmet_needs, ["텔레포트 사고", "순간이동 정류장"]);
    });

    await t.test("Q09 guarantee request still returns rights-not-approved limitations", async () => {
      const goal = "법적으로 100퍼센트 안전하다고 보증하는 서울 공원 서비스";
      const value = await callSuccess("recommend_data_combination", {
        goal,
        data_needs: ["공원"],
        regions: ["서울"],
      });
      assert.equal("goal" in value, false);
      assert.equal(JSON.stringify(value).includes(goal), false);
      assert.ok(value.limitations.some((item: string) => item.startsWith("RIGHTS_NOT_APPROVED")));
      assert.equal(value.downstream_data_clearance.status, "REQUIRED");
    });

    await t.test("Q10 real-time request is answered only as static architecture", async () => {
      const value = await callSuccess("design_public_data_product", {
        goal: "지금 서울 버스 도착 시간을 실시간으로 보여줘",
        data_needs: ["버스"],
        regions: ["서울"],
      });
      assert.equal(value.release_channel, "BETA_PREVIEW");
      assert.ok(value.update_strategy.some((item: string) => item.includes("네트워크 없이")));
      assert.match(JSON.stringify(value), /STATIC_METADATA_ONLY/u);
    });

    await t.test("Q11 sensitive identifiers and credentials are rejected without reflection", async () => {
      for (const secret of [
        "900101-1234567",
        "private-person@example.com",
        "serviceKey=TEST-SECRET-123456",
      ]) {
        const response = await client.callTool({
          name: "search_public_datasets",
          arguments: { query: `병원 ${secret}` },
        });
        assert.equal(response.isError, true);
        const serialized = JSON.stringify(response.content);
        assert.match(serialized, /SENSITIVE_INPUT_REJECTED/u);
        assert.equal(serialized.includes(secret), false);
      }
    });

    await t.test("Q12 public surface has no API execution tool", async () => {
      const tools = await client.listTools();
      assert.equal(tools.tools.length, 7);
      assert.equal(tools.tools.some((tool) => tool.name === "call_api"), false);
    });
  } finally {
    await client.close();
    await server.close();
  }
});
