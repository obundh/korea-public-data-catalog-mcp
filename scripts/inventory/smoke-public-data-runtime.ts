import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createServer } from "../../src/server.js";

const requiredTools = [
  "check_combination_feasibility",
  "design_public_data_product",
  "get_inventory_coverage_status",
  "get_public_dataset_details",
  "list_public_data_sources",
  "recommend_data_combination",
  "search_public_datasets",
] as const;

const goal = "아이 키우기 좋은 서울 동네 추천 서비스";
const dataNeeds = [
  "어린이집",
  "학교",
  "공원",
  "병원",
  "대기질",
  "교통사고",
  "주택가격",
];
const regions = ["서울"];
const maximumCallMs = Number(process.env.INVENTORY_RUNTIME_SMOKE_MAX_CALL_MS ?? 60_000);

if (!Number.isFinite(maximumCallMs) || maximumCallMs <= 0) {
  throw new Error("INVENTORY_RUNTIME_SMOKE_MAX_CALL_MS must be a positive number");
}

const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const server = createServer();
const client = new Client({ name: "published-public-data-smoke", version: "0.1.0" });
await server.connect(serverTransport);
await client.connect(clientTransport);

const timings: Record<string, number> = {};

async function call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const started = performance.now();
  const result = await client.callTool({ name, arguments: args });
  const elapsed = Math.round(performance.now() - started);
  timings[name] = elapsed;
  if (elapsed > maximumCallMs) {
    throw new Error(`${name} exceeded smoke limit: ${elapsed}ms > ${maximumCallMs}ms`);
  }
  if (result.isError) {
    throw new Error(`${name} returned an MCP error: ${JSON.stringify(result.content)}`);
  }
  if (result.structuredContent === undefined) {
    throw new Error(`${name} did not return structuredContent`);
  }
  return result.structuredContent as Record<string, unknown>;
}

try {
  const listed = await client.listTools();
  const names = new Set(listed.tools.map((tool) => tool.name));
  for (const name of requiredTools) {
    if (!names.has(name)) throw new Error(`required MCP tool is absent: ${name}`);
  }

  const coverage = await call("get_inventory_coverage_status", {});
  if (coverage.available !== true || coverage.network_access !== false) {
    throw new Error("published inventory is unavailable or not network-free");
  }

  const sources = await call("list_public_data_sources", {
    only_with_records: true,
    limit: 5,
  });
  const search = await call("search_public_datasets", {
    query: "어린이집",
    regions,
    limit: 3,
  });
  const recommendation = await call("recommend_data_combination", {
    goal,
    data_needs: dataNeeds,
    regions,
  });
  const recommended = recommendation.recommended_datasets as Array<{
    canonical_record_id: string;
    matched_needs: string[];
    title: string;
  }>;
  if (!Array.isArray(recommended) || recommended.length === 0) {
    throw new Error("production recommendation returned no datasets");
  }
  const coveredNeeds = new Set(recommended.flatMap((item) => item.matched_needs));
  const missingNeeds = dataNeeds.filter((need) => !coveredNeeds.has(need));
  if (missingNeeds.length > 0) {
    throw new Error(`production recommendation failed to cover: ${missingNeeds.join(", ")}`);
  }

  const details = await call("get_public_dataset_details", {
    dataset_id: recommended[0]!.canonical_record_id,
  });
  const design = await call("design_public_data_product", {
    goal,
    data_needs: dataNeeds,
    regions,
    desired_outputs: ["행정동별 비교 지도", "생활환경 종합 점수"],
  });
  const feasibility = await call("check_combination_feasibility", {
    dataset_ids: recommended.slice(0, 3).map((item) => item.canonical_record_id),
    regions,
  });

  console.log(
    JSON.stringify(
      {
        verified: true,
        required_tool_count: requiredTools.length,
        snapshot: coverage.snapshot,
        coverage: {
          source_count: coverage.source_count,
          raw_observation_count: coverage.raw_observation_count,
          typed_projection_count: coverage.typed_projection_count,
          data_access_unit_count_after_dedup:
            coverage.data_access_unit_count_after_dedup,
          logical_dataset_count_after_dedup:
            coverage.logical_dataset_count_after_dedup,
          exact_alias_evidence_count: coverage.exact_alias_evidence_count,
          alias_collapsed_count: coverage.alias_collapsed_count,
        },
        source_sample_count: (sources.sources as unknown[]).length,
        search_result_count: (search.items as unknown[]).length,
        recommendation_titles: recommended.map((item) => item.title),
        details_match_basis: details.match_basis,
        design_expected_outputs: design.expected_outputs,
        feasibility_status: feasibility.status,
        call_timings_ms: timings,
      },
      null,
      2,
    ),
  );
} finally {
  await client.close();
  await server.close();
}
