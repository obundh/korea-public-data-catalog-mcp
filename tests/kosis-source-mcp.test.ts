import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { kosisAdapter } from "../src/source-mcp/adapters/kosis.js";
import { SourceMcpError } from "../src/source-mcp/error.js";
import { validateSourceManifest } from "../src/source-mcp/manifest.js";
import {
  kosisEvidence,
  kosisManifest,
} from "../src/source-mcp/manifests/kosis.js";
import {
  buildOperationUrl,
  SafeOperationClient,
} from "../src/source-mcp/security.js";
import { createSourceServer } from "../src/source-mcp/runtime.js";
import type {
  OperationArguments,
  SourceRuntimeDependencies,
  SourceOperationManifest,
  SourceRuntimeContext,
} from "../src/source-mcp/types.js";

const PUBLIC_DNS = async () => ["93.184.216.34"];

function operation(id: string): SourceOperationManifest {
  const found = kosisManifest.operations.find((item) => item.id === id);
  assert.ok(found, `missing KOSIS operation ${id}`);
  return found;
}

function context(
  env: Readonly<Record<string, string | undefined>> = {},
): SourceRuntimeContext {
  return {
    manifest: kosisManifest,
    env,
    async callOperation() {
      throw new Error("local KOSIS catalog methods must not use the network");
    },
  };
}

async function withClient(
  dependencies: SourceRuntimeDependencies,
  callback: (client: Client) => Promise<void>,
): Promise<void> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const { server } = createSourceServer("kosis", dependencies);
  const client = new Client({ name: "kosis-source-test", version: "0.1.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await callback(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function structured<T>(result: { structuredContent?: unknown }): T {
  assert.ok(result.structuredContent);
  return result.structuredContent as T;
}

function errorCode(result: { structuredContent?: unknown }): string | undefined {
  return structured<{ error?: { code?: string } }>(result).error?.code;
}

function sourceError(code: SourceMcpError["code"]): (error: unknown) => boolean {
  return (error) => error instanceof SourceMcpError && error.code === code;
}

function completeSearchArguments(
  overrides: OperationArguments = {},
): OperationArguments {
  return {
    method: "getList",
    format: "json",
    search_nm: "인구",
    start_count: 1,
    result_count: 20,
    ...overrides,
  };
}

test("KOSIS manifest exposes exactly two evidence-backed catalog operations", () => {
  assert.equal(validateSourceManifest(kosisManifest), kosisManifest);
  assert.equal(kosisManifest.sourceId, "kosis");
  assert.equal(
    kosisManifest.officialGuideUrl,
    "https://kosis.kr/openapi/devGuide/devGuide_0101List.do",
  );
  assert.deepEqual(kosisManifest.allowedHosts, ["kosis.kr"]);
  assert.deepEqual(kosisManifest.credentials, [
    {
      ...kosisManifest.credentials[0],
      id: "kosis-api-key",
      envVar: "KOSIS_API_KEY",
      injection: { location: "query", wireName: "apiKey" },
      requiredFor: ["list_statistics_tree", "search_statistics_tables"],
      approvalRequired: false,
    },
  ]);
  assert.deepEqual(
    kosisManifest.operations.map((item) => ({
      id: item.id,
      host: item.hostname,
      path: item.pathTemplate,
      method: item.method,
      risk: item.risk,
      credential: item.credentialId,
    })),
    [
      {
        id: "list_statistics_tree",
        host: "kosis.kr",
        path: "/openapi/statisticsList.do",
        method: "GET",
        risk: "read",
        credential: "kosis-api-key",
      },
      {
        id: "search_statistics_tables",
        host: "kosis.kr",
        path: "/openapi/statisticsSearch.do",
        method: "GET",
        risk: "read",
        credential: "kosis-api-key",
      },
    ],
  );
  assert.equal(
    kosisManifest.operations.some(
      (item) => item.id === "query_statistics_parameterized",
    ),
    false,
  );
  assert.deepEqual(
    kosisEvidence.runtime_readiness,
    {
      list_statistics_tree: "READY_AUTHENTICATED_PARTIAL_FIXTURE",
      search_statistics_tables: "READY_OFFICIAL_CONTRACT_AUTH_SMOKE",
      query_statistics_parameterized:
        "BLOCKED_NO_SUCCESS_FIXTURE_OR_SEALED_DIMENSION_METADATA",
    },
  );
});

test("generated KOSIS evidence is hash-sealed and cannot be read as nationwide coverage", () => {
  assert.equal(
    kosisEvidence.generated_payload_sha256,
    "5d84106ac5cbdca23d788a702f210022091518c8868cba3af366e11a14dff77d",
  );
  assert.equal(kosisEvidence.coverage.status, "PARTIAL");
  assert.equal(kosisEvidence.coverage.embedded_table_results_complete, false);
  assert.equal(kosisEvidence.coverage.nationwide_table_coverage, false);
  assert.equal(kosisEvidence.coverage.official_view_count, 12);
  assert.equal(kosisEvidence.coverage.requested_view_count, 1);
  assert.deepEqual(kosisEvidence.coverage.requested_view_codes, ["MT_ZTITLE"]);
  assert.equal(kosisEvidence.coverage.start_parent_id, "A111");
  assert.equal(kosisEvidence.coverage.root_parent_id_for_full_traversal, "");
  assert.equal(kosisEvidence.coverage.configured_max_branches, 1);
  assert.equal(kosisEvidence.coverage.table_observation_count, 19);
  assert.deepEqual(kosisEvidence.coverage.partial_reasons, [
    "PARTIAL_VIEW_SCOPE",
    "CUSTOM_START_PARENT_ID",
    "BRANCH_CAP_CONFIGURED",
  ]);
  assert.match(kosisEvidence.coverage.scope_statement, /not a KOSIS-wide/i);
  assert.equal(kosisEvidence.observed_tables.length, 19);
  assert.equal(
    new Set(kosisEvidence.observed_tables.map((row) => row.external_id)).size,
    19,
  );
  assert.ok(
    kosisEvidence.observed_tables.every(
      (row) => row.view_code === "MT_ZTITLE" && row.parent_list_id === "A111",
    ),
  );
});

test("KOSIS URL construction fixes host, evidenced wire names, and credential injection", () => {
  const list = buildOperationUrl(
    kosisManifest,
    operation("list_statistics_tree"),
    {
      method: "getList",
      format: "json",
      json_vd: "Y",
      vw_cd: "MT_ZTITLE",
      parent_list_id: "",
      content: "json",
    },
  );
  assert.equal(list.origin, "https://kosis.kr");
  assert.equal(list.pathname, "/openapi/statisticsList.do");
  assert.deepEqual(Object.fromEntries(list.searchParams), {
    method: "getList",
    format: "json",
    jsonVD: "Y",
    vwCd: "MT_ZTITLE",
    parentListId: "",
    content: "json",
  });
  assert.equal(list.searchParams.has("apiKey"), false);
  assert.equal(list.searchParams.has("parentId"), false);

  const search = buildOperationUrl(
    kosisManifest,
    operation("search_statistics_tables"),
    completeSearchArguments({ org_id: "101", sort: "DATE" }),
    "kosis-test-key+=",
  );
  assert.equal(search.pathname, "/openapi/statisticsSearch.do");
  assert.deepEqual(Object.fromEntries(search.searchParams), {
    method: "getList",
    format: "json",
    searchNm: "인구",
    orgId: "101",
    sort: "DATE",
    startCount: "1",
    resultCount: "20",
    apiKey: "kosis-test-key+=",
  });

  for (const callback of [
    () =>
      buildOperationUrl(kosisManifest, operation("list_statistics_tree"), {
        method: "getList",
        format: "json",
        json_vd: "Y",
        vw_cd: "UNKNOWN_VIEW",
        parent_list_id: "",
      }),
    () =>
      buildOperationUrl(kosisManifest, operation("list_statistics_tree"), {
        method: "getList",
        format: "json",
        json_vd: "Y",
        vw_cd: "MT_ZTITLE",
        parent_list_id: "unsafe\nnode",
      }),
    () =>
      buildOperationUrl(
        kosisManifest,
        operation("search_statistics_tables"),
        completeSearchArguments({ result_count: 101 }),
      ),
    () =>
      buildOperationUrl(
        kosisManifest,
        operation("search_statistics_tables"),
        completeSearchArguments({ sort: "RECENT" }),
      ),
    () =>
      buildOperationUrl(
        kosisManifest,
        operation("search_statistics_tables"),
        completeSearchArguments({ url: "http://169.254.169.254/" }),
      ),
  ]) {
    assert.throws(callback, sourceError("INVALID_ARGUMENT"));
  }
});

test("embedded search and details are network-free, keyless, and explicitly partial", async () => {
  const secret = "must-not-appear-in-local-output";
  const localContext = context({ KOSIS_API_KEY: secret });
  const all = (await kosisAdapter.searchDatasets(
    { cursor: 0, limit: 50, includePackages: true },
    localContext,
  )) as Record<string, any>;
  assert.equal(all.matched_total, 19);
  assert.equal(all.items.length, 19);
  assert.equal(all.coverage_scope.status, "PARTIAL");
  assert.equal(all.coverage_scope.nationwide_table_coverage, false);
  assert.equal(
    all.coverage_scope.absence_from_snapshot_is_evidence_of_absence,
    false,
  );
  assert.equal(all.coverage_scope.network_used_for_embedded_search, false);
  assert.equal(
    all.coverage_scope.credential_required_for_embedded_search,
    false,
  );
  assert.equal(
    all.coverage_scope.parameterized_statistical_data_supported,
    false,
  );
  assert.equal(JSON.stringify(all).includes(secret), false);

  const seoul = (await kosisAdapter.searchDatasets(
    { query: "서울특별시", cursor: 0, limit: 20, includePackages: false },
    localContext,
  )) as Record<string, any>;
  assert.equal(seoul.matched_total, 1);
  assert.equal(seoul.items[0].dataset_id, "101/DT_1IN0001_11");

  const details = (await kosisAdapter.getDatasetDetails(
    {
      datasetId: "101/DT_1IN0001",
      kind: "dataset",
      cursor: 0,
      limit: 50,
    },
    localContext,
  )) as Record<string, any>;
  assert.equal(details.dataset_id, "101/DT_1IN0001");
  assert.equal(details.title, "총조사인구 총괄(읍면동/성/연령별)");
  assert.equal(details.embedded_statistical_values, false);
  assert.equal(details.statistical_values_callable, false);
  assert.equal(details.data_query_operation_id, null);
  assert.deepEqual(details.source_tree_operation, {
    operation_id: "list_statistics_tree",
    arguments: { vw_cd: "MT_ZTITLE", parent_list_id: "A111" },
  });
  assert.deepEqual(details.live_search_operation, {
    operation_id: "search_statistics_tables",
    arguments: { search_nm: "총조사인구 총괄(읍면동/성/연령별)" },
  });
  assert.equal(details.credential_value_returned, false);
  assert.equal(JSON.stringify(details).includes(secret), false);

  await assert.rejects(
    () =>
      kosisAdapter.getDatasetDetails(
        {
          datasetId: "101/DOES_NOT_EXIST",
          kind: "dataset",
          cursor: 0,
          limit: 50,
        },
        localContext,
      ),
    sourceError("DATASET_NOT_FOUND"),
  );
  await assert.rejects(
    () =>
      kosisAdapter.getDatasetDetails(
        {
          datasetId: "101/DT_1IN0001",
          kind: "dataset",
          fileQuery: "csv",
          cursor: 0,
          limit: 50,
        },
        localContext,
      ),
    sourceError("INVALID_ARGUMENT"),
  );
});

test("registered KOSIS MCP exposes local discovery and injects fixed remote query values", async () => {
  let fetchCount = 0;
  await withClient(
    {
      env: {},
      resolveHost: PUBLIC_DNS,
      fetchImpl: async () => {
        fetchCount += 1;
        throw new Error("missing credentials must fail before fetch");
      },
    },
    async (client) => {
      const search = structured<{
        matched_total: number;
        coverage_scope: { status: string; nationwide_table_coverage: boolean };
      }>(
        await client.callTool({
          name: "search_datasets",
          arguments: { cursor: 0, limit: 1 },
        }),
      );
      assert.equal(search.matched_total, 19);
      assert.deepEqual(search.coverage_scope, {
        ...search.coverage_scope,
        status: "PARTIAL",
        nationwide_table_coverage: false,
      });

      const schema = structured<{
        source_id: string;
        operations: Array<{ operation_id: string }>;
      }>(
        await client.callTool({
          name: "get_operation_schema",
          arguments: {},
        }),
      );
      assert.equal(schema.source_id, "kosis");
      assert.deepEqual(
        schema.operations.map((item) => item.operation_id),
        ["list_statistics_tree", "search_statistics_tables"],
      );

      const requirements = structured<{
        credentials: Array<{
          env_var: string;
          present: boolean;
          sent_as: { location: string; wire_name: string };
        }>;
        secret_values_returned: boolean;
      }>(
        await client.callTool({
          name: "get_credential_requirements",
          arguments: {},
        }),
      );
      assert.deepEqual(requirements.credentials, [
        {
          ...requirements.credentials[0],
          env_var: "KOSIS_API_KEY",
          present: false,
          sent_as: { location: "query", wire_name: "apiKey" },
        },
      ]);
      assert.equal(requirements.secret_values_returned, false);

      const missing = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "search_statistics_tables",
          arguments: { search_nm: "인구" },
        },
      });
      assert.equal(missing.isError, true);
      assert.equal(errorCode(missing), "CREDENTIAL_MISSING");
      assert.equal(fetchCount, 0);
    },
  );

  const secret = "registered-runtime-kosis-key";
  const requested: URL[] = [];
  await withClient(
    {
      env: { KOSIS_API_KEY: secret },
      resolveHost: PUBLIC_DNS,
      fetchImpl: async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        requested.push(url);
        return new Response("[]", {
          status: 200,
          headers: { "content-type": "text/html;charset=UTF-8" },
        });
      },
    },
    async (client) => {
      const result = structured<{
        encoding: string;
        data: string;
      }>(
        await client.callTool({
          name: "call_api",
          arguments: {
            operation_id: "search_statistics_tables",
            arguments: { search_nm: "인구", result_count: 1 },
          },
        }),
      );
      assert.equal(result.encoding, "text");
      assert.equal(result.data, "[]");
      assert.equal(JSON.stringify(result).includes(secret), false);
    },
  );
  assert.equal(requested.length, 1);
  assert.deepEqual(Object.fromEntries(requested[0]!.searchParams), {
    method: "getList",
    format: "json",
    searchNm: "인구",
    resultCount: "1",
    apiKey: secret,
  });
});

test("adapter seals fixed query values, blocks data query, and enforces 200 calls per minute", async () => {
  const validContext = context({ KOSIS_API_KEY: "valid-kosis-key" });
  const listArgs: OperationArguments = {
    vw_cd: "MT_ZTITLE",
    parent_list_id: "A111",
  };
  await kosisAdapter.beforeCallApi!(
    operation("list_statistics_tree"),
    listArgs,
    {},
    validContext,
  );
  assert.deepEqual(listArgs, {
    vw_cd: "MT_ZTITLE",
    parent_list_id: "A111",
    method: "getList",
    format: "json",
    json_vd: "Y",
  });

  await assert.rejects(
    () =>
      kosisAdapter.beforeCallApi!(
        operation("search_statistics_tables"),
        { search_nm: "   " },
        {},
        validContext,
      ),
    sourceError("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    () =>
      kosisAdapter.beforeCallApi!(
        {
          ...operation("search_statistics_tables"),
          id: "query_statistics_parameterized",
        },
        {},
        {},
        validContext,
      ),
    sourceError("UNKNOWN_OPERATION"),
  );
  await assert.rejects(
    () =>
      kosisAdapter.beforeCallApi!(
        operation("search_statistics_tables"),
        { search_nm: "인구" },
        {},
        context({ KOSIS_API_KEY: "bad\nkey" }),
      ),
    sourceError("INVALID_ARGUMENT"),
  );

  const rateLimitedContext = context({ KOSIS_API_KEY: "rate-test-key" });
  for (let index = 0; index < 200; index += 1) {
    await kosisAdapter.beforeCallApi!(
      operation("search_statistics_tables"),
      { search_nm: `인구 ${index}` },
      {},
      rateLimitedContext,
    );
  }
  await assert.rejects(
    () =>
      kosisAdapter.beforeCallApi!(
        operation("search_statistics_tables"),
        { search_nm: "201번째" },
        {},
        rateLimitedContext,
      ),
    sourceError("INVALID_ARGUMENT"),
  );
});

test("safe client injects KOSIS_API_KEY only into query and redacts reflected secrets", async () => {
  const secret = "kosis-super-secret+=value";
  const requested: URL[] = [];
  const client = new SafeOperationClient(kosisManifest, {
    env: { KOSIS_API_KEY: secret },
    resolveHost: PUBLIC_DNS,
    fetchImpl: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requested.push(url);
      const headers = new Headers(init?.headers);
      assert.equal(url.origin, "https://kosis.kr");
      assert.equal(url.pathname, "/openapi/statisticsSearch.do");
      assert.equal(url.searchParams.get("apiKey"), secret);
      assert.equal(headers.has("authorization"), false);
      assert.equal(headers.has("apikey"), false);
      assert.equal(headers.has("cookie"), false);
      assert.equal(JSON.stringify([...headers]).includes(secret), false);
      return new Response(JSON.stringify({ apiKey: secret, echoed: secret }), {
        status: 200,
        headers: { "content-type": "application/json;charset=UTF-8" },
      });
    },
  });
  const response = await client.call(
    "search_statistics_tables",
    completeSearchArguments(),
  );
  assert.equal(requested.length, 1);
  assert.equal(response.encoding, "json");
  assert.deepEqual(response.data, {
    apiKey: "[REDACTED]",
    echoed: "[REDACTED]",
  });
  assert.equal(JSON.stringify(response).includes(secret), false);

  const throwingClient = new SafeOperationClient(kosisManifest, {
    env: { KOSIS_API_KEY: secret },
    resolveHost: PUBLIC_DNS,
    fetchImpl: async (input) => {
      throw new Error(`failed request ${String(input)}`);
    },
  });
  await assert.rejects(
    () =>
      throwingClient.call(
        "search_statistics_tables",
        completeSearchArguments(),
      ),
    (error) =>
      error instanceof SourceMcpError &&
      error.code === "UPSTREAM_HTTP_ERROR" &&
      !error.message.includes(secret) &&
      error.message.includes("[REDACTED]"),
  );
});

test("missing key, private DNS, unexpected content, and oversized bodies fail closed", async () => {
  let dnsCount = 0;
  let fetchCount = 0;
  const missing = new SafeOperationClient(kosisManifest, {
    env: {},
    resolveHost: async () => {
      dnsCount += 1;
      return ["93.184.216.34"];
    },
    fetchImpl: async () => {
      fetchCount += 1;
      return new Response("[]", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  await assert.rejects(
    () => missing.call("search_statistics_tables", completeSearchArguments()),
    sourceError("CREDENTIAL_MISSING"),
  );
  assert.equal(dnsCount, 0);
  assert.equal(fetchCount, 0);

  const privateDns = new SafeOperationClient(kosisManifest, {
    env: { KOSIS_API_KEY: "key" },
    resolveHost: async () => ["127.0.0.1"],
    fetchImpl: async () => {
      fetchCount += 1;
      return new Response("[]");
    },
  });
  await assert.rejects(
    () => privateDns.call("search_statistics_tables", completeSearchArguments()),
    sourceError("SSRF_BLOCKED"),
  );
  assert.equal(fetchCount, 0);

  const rejectedContent = new SafeOperationClient(kosisManifest, {
    env: { KOSIS_API_KEY: "key" },
    resolveHost: PUBLIC_DNS,
    fetchImpl: async () =>
      new Response("not an accepted KOSIS response", {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
  });
  await assert.rejects(
    () =>
      rejectedContent.call(
        "search_statistics_tables",
        completeSearchArguments(),
      ),
    sourceError("UPSTREAM_CONTENT_TYPE_REJECTED"),
  );

  const oversized = new SafeOperationClient(kosisManifest, {
    env: { KOSIS_API_KEY: "key" },
    resolveHost: PUBLIC_DNS,
    fetchImpl: async () =>
      new Response("[]", {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-length": String(3 * 1024 * 1024),
        },
      }),
  });
  await assert.rejects(
    () => oversized.call("search_statistics_tables", completeSearchArguments()),
    sourceError("RESPONSE_TOO_LARGE"),
  );
});
