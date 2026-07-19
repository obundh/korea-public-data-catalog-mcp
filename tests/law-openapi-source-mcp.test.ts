import assert from "node:assert/strict";
import test from "node:test";

import { lawOpenApiAdapter } from "../src/source-mcp/adapters/law-openapi.js";
import { SourceMcpError } from "../src/source-mcp/error.js";
import { validateSourceManifest } from "../src/source-mcp/manifest.js";
import {
  lawOpenApiEvidence,
  lawOpenApiManifest,
} from "../src/source-mcp/manifests/law-openapi.js";
import {
  buildOperationUrl,
  SafeOperationClient,
} from "../src/source-mcp/security.js";
import type {
  OperationArguments,
  SourceOperationManifest,
  SourceRuntimeContext,
} from "../src/source-mcp/types.js";

const PUBLIC_DNS = async () => ["93.184.216.34"];

function operation(id = "search_current_laws_by_name"): SourceOperationManifest {
  const found = lawOpenApiManifest.operations.find((item) => item.id === id);
  assert.ok(found, `missing LAW OPEN API operation ${id}`);
  return found;
}

function context(
  env: Readonly<Record<string, string | undefined>> = {},
): SourceRuntimeContext {
  return {
    manifest: lawOpenApiManifest,
    env,
    async callOperation() {
      throw new Error("local LAW OPEN API guide methods must not use the network");
    },
  };
}

function sourceError(code: SourceMcpError["code"]): (error: unknown) => boolean {
  return (error) => error instanceof SourceMcpError && error.code === code;
}

function completeArguments(
  overrides: OperationArguments = {},
): OperationArguments {
  return {
    target: "law",
    type: "JSON",
    search: 1,
    query: "자동차관리법",
    display: 20,
    page: 1,
    ...overrides,
  };
}

test("LAW OPEN API manifest exposes one exact current-law name search operation", () => {
  assert.equal(validateSourceManifest(lawOpenApiManifest), lawOpenApiManifest);
  assert.equal(lawOpenApiManifest.sourceId, "law-openapi");
  assert.equal(lawOpenApiManifest.owner, "법제처");
  assert.equal(
    lawOpenApiManifest.officialGuideUrl,
    "https://open.law.go.kr/LSO/openApi/guideResult.do?htmlName=lsNwListGuide",
  );
  assert.deepEqual(lawOpenApiManifest.allowedHosts, ["www.law.go.kr"]);
  assert.deepEqual(lawOpenApiManifest.credentials, [
    {
      ...lawOpenApiManifest.credentials[0],
      id: "law-open-api-oc",
      envVar: "LAW_OPEN_API_OC",
      injection: { location: "query", wireName: "OC" },
      requiredFor: ["search_current_laws_by_name"],
      approvalRequired: false,
      officialGuideUrl:
        "https://open.law.go.kr/LSO/usr/usrOcInfoMod.do",
    },
  ]);
  assert.deepEqual(
    lawOpenApiManifest.operations.map((item) => ({
      id: item.id,
      host: item.hostname,
      path: item.pathTemplate,
      method: item.method,
      risk: item.risk,
      credential: item.credentialId,
      contentTypes: item.acceptedContentTypes,
    })),
    [
      {
        id: "search_current_laws_by_name",
        host: "www.law.go.kr",
        path: "/DRF/lawSearch.do",
        method: "GET",
        risk: "read",
        credential: "law-open-api-oc",
        contentTypes: ["application/json"],
      },
    ],
  );
  assert.deepEqual(lawOpenApiEvidence.runtime_readiness, {
    search_current_laws_by_name:
      "READY_OFFICIAL_SAMPLE_SUCCESS_RAW_JSON",
  });
});

test("LAW OPEN API generated evidence preserves the 191/195 mismatch and refuses normalized response claims", () => {
  assert.equal(
    lawOpenApiEvidence.generated_payload_sha256,
    "392f636400ed90a20c22c10f2a0a2684509b9db3d7ce026c4a12fd2b9ae527a8",
  );
  assert.equal(lawOpenApiEvidence.coverage.status, "PARTIAL");
  assert.equal(lawOpenApiEvidence.coverage.embedded_guide_entry_count, 1);
  assert.equal(
    lawOpenApiEvidence.coverage.observed_catalog_reported_count,
    191,
  );
  assert.equal(
    lawOpenApiEvidence.coverage.observed_catalog_dom_guide_document_count,
    195,
  );
  assert.equal(
    lawOpenApiEvidence.coverage.all_guide_documents_or_schema_variants_claimed,
    false,
  );
  assert.equal(
    lawOpenApiEvidence.coverage.normalized_response_schema_claimed,
    false,
  );
  const guide = lawOpenApiEvidence.guide_entries[0];
  assert.ok(guide);
  assert.equal(guide.dataset_id, "guide:lsNwListGuide");
  assert.equal(
    guide.official_response_fields_verbatim.filter(
      (field) => field.name === "공포번호",
    ).length,
    2,
  );
  assert.ok(guide.observed_json_row_fields.includes("공동부령정보"));
  assert.equal(guide.observed_json_row_fields.includes("공동부령구분"), false);
  assert.equal(
    guide.response_field_normalization_status,
    "RAW_ONLY_GUIDE_AND_FIXTURE_DIFFER",
  );
});

test("LAW OPEN API URL construction fixes exact host, target, JSON type, name scope, and OC query", () => {
  const secret = "law-user-oc@example.test";
  const url = buildOperationUrl(
    lawOpenApiManifest,
    operation(),
    completeArguments(),
    secret,
  );
  assert.equal(url.origin, "https://www.law.go.kr");
  assert.equal(url.pathname, "/DRF/lawSearch.do");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    target: "law",
    type: "JSON",
    search: "1",
    query: "자동차관리법",
    display: "20",
    page: "1",
    OC: secret,
  });

  for (const callback of [
    () =>
      buildOperationUrl(
        lawOpenApiManifest,
        operation(),
        completeArguments({ display: 101 }),
      ),
    () =>
      buildOperationUrl(
        lawOpenApiManifest,
        operation(),
        completeArguments({ page: 0 }),
      ),
    () =>
      buildOperationUrl(
        lawOpenApiManifest,
        operation(),
        completeArguments({ query: "bad\nquery" }),
      ),
    () =>
      buildOperationUrl(
        lawOpenApiManifest,
        operation(),
        completeArguments({ url: "http://169.254.169.254/" }),
      ),
  ]) {
    assert.throws(callback, sourceError("INVALID_ARGUMENT"));
  }
});

test("embedded guide search and details are keyless, network-free, and explicitly partial", async () => {
  const secret = "must-not-appear-in-law-guide-output";
  const localContext = context({ LAW_OPEN_API_OC: secret });
  const all = (await lawOpenApiAdapter.searchDatasets(
    { cursor: 0, limit: 20, includePackages: true },
    localContext,
  )) as Record<string, any>;
  assert.equal(all.matched_total, 1);
  assert.equal(all.items.length, 1);
  assert.equal(all.items[0].dataset_id, "guide:lsNwListGuide");
  assert.equal(all.items[0].operation_id, "search_current_laws_by_name");
  assert.equal(all.coverage_scope.status, "PARTIAL");
  assert.equal(all.coverage_scope.embedded_guide_entry_count, 1);
  assert.equal(
    all.coverage_scope.all_guide_documents_or_schema_variants_claimed,
    false,
  );
  assert.equal(
    all.coverage_scope.absence_from_embedded_catalog_is_evidence_of_absence,
    false,
  );
  assert.equal(all.coverage_scope.network_used_for_embedded_search, false);
  assert.equal(
    all.coverage_scope.credential_required_for_embedded_search,
    false,
  );
  assert.equal(JSON.stringify(all).includes(secret), false);

  const selected = (await lawOpenApiAdapter.searchDatasets(
    {
      query: "현행법령 공포일",
      cursor: 0,
      limit: 20,
      includePackages: false,
    },
    localContext,
  )) as Record<string, any>;
  assert.equal(selected.matched_total, 1);

  const absent = (await lawOpenApiAdapter.searchDatasets(
    { query: "판례", cursor: 0, limit: 20, includePackages: false },
    localContext,
  )) as Record<string, any>;
  assert.equal(absent.matched_total, 0);
  assert.equal(
    absent.coverage_scope.absence_from_embedded_catalog_is_evidence_of_absence,
    false,
  );

  const details = (await lawOpenApiAdapter.getDatasetDetails(
    {
      datasetId: "guide:lsNwListGuide",
      kind: "dataset",
      cursor: 0,
      limit: 50,
    },
    localContext,
  )) as Record<string, any>;
  assert.equal(details.target, "law");
  assert.equal(details.raw_json_passthrough_only, true);
  assert.equal(details.normalized_law_row_schema, false);
  assert.equal(details.credential_value_returned, false);
  assert.match(details.caveat, /공포번호/);
  assert.match(details.caveat, /공동부령정보/);
  assert.equal(JSON.stringify(details).includes(secret), false);

  await assert.rejects(
    () =>
      lawOpenApiAdapter.getDatasetDetails(
        {
          datasetId: "guide:precListGuide",
          kind: "dataset",
          cursor: 0,
          limit: 50,
        },
        localContext,
      ),
    sourceError("DATASET_NOT_FOUND"),
  );
});

test("adapter requires a user OC and seals all fixed query values", async () => {
  const args: OperationArguments = { query: "자동차관리법" };
  await lawOpenApiAdapter.beforeCallApi!(
    operation(),
    args,
    {},
    context({ LAW_OPEN_API_OC: "user-owned-law-oc" }),
  );
  assert.deepEqual(args, {
    query: "자동차관리법",
    target: "law",
    type: "JSON",
    search: 1,
    display: 20,
    page: 1,
  });

  await assert.rejects(
    () =>
      lawOpenApiAdapter.beforeCallApi!(
        operation(),
        { query: "자동차관리법" },
        {},
        context(),
      ),
    sourceError("CREDENTIAL_MISSING"),
  );
  await assert.rejects(
    () =>
      lawOpenApiAdapter.beforeCallApi!(
        operation(),
        { query: "   " },
        {},
        context({ LAW_OPEN_API_OC: "user-owned-law-oc" }),
      ),
    sourceError("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    () =>
      lawOpenApiAdapter.beforeCallApi!(
        operation(),
        { query: "자동차관리법", target: "eflaw" },
        {},
        context({ LAW_OPEN_API_OC: "user-owned-law-oc" }),
      ),
    sourceError("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    () =>
      lawOpenApiAdapter.beforeCallApi!(
        { ...operation(), id: "search_precedents" },
        { query: "자동차" },
        {},
        context({ LAW_OPEN_API_OC: "user-owned-law-oc" }),
      ),
    sourceError("UNKNOWN_OPERATION"),
  );
});

test("safe client injects LAW_OPEN_API_OC only into OC query and redacts reflected values", async () => {
  const secret = "law-super-secret@example.test";
  const requested: URL[] = [];
  const client = new SafeOperationClient(lawOpenApiManifest, {
    env: { LAW_OPEN_API_OC: secret },
    resolveHost: PUBLIC_DNS,
    fetchImpl: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requested.push(url);
      const headers = new Headers(init?.headers);
      assert.equal(url.searchParams.get("OC"), secret);
      assert.equal(headers.has("authorization"), false);
      assert.equal(headers.has("cookie"), false);
      return new Response(
        JSON.stringify({
          LawSearch: {
            resultCode: "00",
            target: "law",
            law: {
              법령상세링크: `/DRF/lawService.do?OC=${secret}&target=law`,
              echoed: secret,
            },
          },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json;charset=UTF-8" },
        },
      );
    },
  });
  const response = await client.call(
    "search_current_laws_by_name",
    completeArguments({ display: 1 }),
  );
  assert.equal(requested.length, 1);
  assert.equal(response.encoding, "json");
  assert.equal(JSON.stringify(response).includes(secret), false);
  assert.match(JSON.stringify(response), /\[REDACTED\]/);

  const missing = new SafeOperationClient(lawOpenApiManifest, {
    env: {},
    resolveHost: async () => {
      throw new Error("missing credential must fail before DNS");
    },
    fetchImpl: async () => {
      throw new Error("missing credential must fail before fetch");
    },
  });
  await assert.rejects(
    () =>
      missing.call(
        "search_current_laws_by_name",
        completeArguments(),
      ),
    sourceError("CREDENTIAL_MISSING"),
  );
});
