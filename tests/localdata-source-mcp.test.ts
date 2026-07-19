import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import {
  buildLocaldataSourceContracts,
  generateLocaldataSourceContracts,
} from "../scripts/inventory/export-localdata-source-contracts.js";
import {
  localdataContracts,
  localdataManifest,
} from "../src/source-mcp/manifests/localdata.js";
import { createSourceServer } from "../src/source-mcp/runtime.js";
import type { SourceRuntimeDependencies } from "../src/source-mcp/types.js";

const PUBLIC_DNS = async () => ["93.184.216.34"];
const SOURCE_EXPORT = resolve(
  "inventory/exports/localdata-access-units.json",
);

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function requestUrl(input: string | URL | Request): URL {
  return new URL(input instanceof Request ? input.url : String(input));
}

function htmlResponse(body = "<!doctype html><html><body>official landing</body></html>") {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/html;charset=UTF-8" },
  });
}

async function withClient(
  dependencies: SourceRuntimeDependencies,
  callback: (client: Client) => Promise<void>,
): Promise<void> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const { server } = createSourceServer("localdata", dependencies);
  const client = new Client({
    name: "localdata-source-test",
    version: "0.1.0",
  });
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

test("generated LOCALDATA 계약은 209 logical·418 API/FILE 접근 단위와 pair/중복 불변식을 정확히 만족한다", () => {
  assert.equal(localdataContracts.source_export_sha256.length, 64);
  assert.equal(localdataContracts.generated_payload_sha256.length, 64);
  assert.equal(localdataContracts.logical_dataset_count, 209);
  assert.equal(localdataContracts.logical_datasets.length, 209);
  assert.equal(localdataContracts.access_unit_count, 418);
  assert.deepEqual(localdataContracts.access_type_counts, {
    API: 209,
    FILE: 209,
  });
  assert.deepEqual(localdataContracts.universe_kind_counts, {
    PERMIT: 195,
    CONVENIENCE: 14,
  });

  const logicalIds = new Set<string>();
  const logicalNames = new Set<string>();
  const accessIds = new Set<string>();
  for (const [index, dataset] of localdataContracts.logical_datasets.entries()) {
    assert.equal(
      dataset.dataset_id,
      `LOGICAL:${String(index + 1).padStart(4, "0")}`,
    );
    assert.equal(dataset.universe_sequence, index + 1);
    assert.equal(dataset.access_units.length, 2);
    assert.deepEqual(
      dataset.access_units.map((access) => access.access_type),
      ["API", "FILE"],
    );
    logicalIds.add(dataset.dataset_id);
    logicalNames.add(dataset.logical_service_name);
    for (const access of dataset.access_units) {
      assert.equal(
        access.dataset_id,
        `${access.access_type}:${access.public_data_id}`,
      );
      assert.equal(
        access.landing_url,
        `https://www.data.go.kr/data/${access.public_data_id}/${
          access.access_type === "API" ? "openapi.do" : "fileData.do"
        }`,
      );
      accessIds.add(access.dataset_id);
    }
  }
  assert.equal(logicalIds.size, 209);
  assert.equal(logicalNames.size, 209);
  assert.equal(accessIds.size, 418);
});

test("generator는 같은 exact export를 두 번 생성해 byte/hash까지 결정적으로 일치시킨다", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "localdata-contracts-"));
  const firstPath = join(tempRoot, "first.json");
  const secondPath = join(tempRoot, "second.json");
  const sourceBefore = readFileSync(SOURCE_EXPORT);
  try {
    const first = generateLocaldataSourceContracts({
      inputPath: SOURCE_EXPORT,
      outputPath: firstPath,
    });
    const second = generateLocaldataSourceContracts({
      inputPath: SOURCE_EXPORT,
      outputPath: secondPath,
    });
    const firstBytes = readFileSync(firstPath);
    const secondBytes = readFileSync(secondPath);
    assert.deepEqual(firstBytes, secondBytes);
    assert.equal(sha256(firstBytes), sha256(secondBytes));
    assert.equal(
      first.generated_payload_sha256,
      second.generated_payload_sha256,
    );
    assert.equal(
      first.generated_payload_sha256,
      localdataContracts.generated_payload_sha256,
    );
    assert.equal(first.source_export_sha256, sha256(sourceBefore));
    assert.deepEqual(readFileSync(SOURCE_EXPORT), sourceBefore);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("generator는 count·중복 TYPE:id·API/FILE pair 손상을 각각 거부한다", async (t) => {
  const source = JSON.parse(readFileSync(SOURCE_EXPORT, "utf8")) as {
    access_unit_count: number;
    items: Array<Record<string, unknown>>;
  };
  const sourceHash = sha256(readFileSync(SOURCE_EXPORT));

  await t.test("count mismatch", () => {
    const broken = structuredClone(source);
    broken.items.pop();
    assert.throws(
      () => buildLocaldataSourceContracts(broken, sourceHash),
      /header\/count invariant changed/,
    );
  });

  await t.test("duplicate TYPE:id", () => {
    const broken = structuredClone(source);
    const firstApi = broken.items[0]!;
    const secondApi = broken.items[2]!;
    secondApi.public_data_id = firstApi.public_data_id;
    secondApi.landing_url = firstApi.landing_url;
    assert.throws(
      () => buildLocaldataSourceContracts(broken, sourceHash),
      /duplicate LOCALDATA access unit/,
    );
  });

  await t.test("missing API/FILE pair", () => {
    const broken = structuredClone(source);
    const file = broken.items[1]!;
    file.access_type = "API";
    file.public_data_id = "19999999";
    file.landing_url = "https://www.data.go.kr/data/19999999/openapi.do";
    file.api_type = "REST";
    file.reported_file_rows = null;
    assert.throws(
      () => buildLocaldataSourceContracts(broken, sourceHash),
      /must contain one API and one FILE/,
    );
  });
});

test("manifest는 generated ID의 두 공식 landing GET만 허용하고 credential/download operation이 없다", () => {
  assert.deepEqual(localdataManifest.allowedHosts, ["www.data.go.kr"]);
  assert.deepEqual(localdataManifest.credentials, []);
  assert.equal(localdataManifest.operations.length, 2);
  assert.deepEqual(
    localdataManifest.operations.map((operation) => ({
      id: operation.id,
      method: operation.method,
      host: operation.hostname,
      path: operation.pathTemplate,
      risk: operation.risk,
      credential: operation.credentialId,
    })),
    [
      {
        id: "get_api_landing",
        method: "GET",
        host: "www.data.go.kr",
        path: "/data/{public_data_id}/openapi.do",
        risk: "read",
        credential: null,
      },
      {
        id: "get_file_landing",
        method: "GET",
        host: "www.data.go.kr",
        path: "/data/{public_data_id}/fileData.do",
        risk: "read",
        credential: null,
      },
    ],
  );
});

test("embedded 검색은 209개 logical dataset을 cursor 순회하고 항상 API/FILE pair를 보존한다", async () => {
  let fetchCount = 0;
  const ignoredSecret = `localdata-${randomUUID()}`;
  await withClient(
    {
      env: {
        DATA_GO_KR_SERVICE_KEY: ignoredSecret,
        LOCALDATA_API_KEY: ignoredSecret,
      },
      resolveHost: PUBLIC_DNS,
      fetchImpl: async () => {
        fetchCount += 1;
        throw new Error("embedded catalog search/details must not use network");
      },
    },
    async (client) => {
      const tail = structured<{
        matched_total: number;
        next_cursor: null;
        coverage_scope: {
          logical_dataset_total: number;
          access_unit_total: number;
          every_logical_dataset_has_exact_api_file_pair: boolean;
          network_used_for_search: boolean;
          credentials_required: boolean;
        };
        items: Array<{
          dataset_id: string;
          logical_service_name: string;
          access_units: Array<{ dataset_id: string }>;
        }>;
      }>(
        await client.callTool({
          name: "search_datasets",
          arguments: { cursor: 208, limit: 1 },
        }),
      );
      assert.equal(tail.matched_total, 209);
      assert.equal(tail.next_cursor, null);
      assert.equal(tail.items[0]?.dataset_id, "LOGICAL:0209");
      assert.equal(tail.items[0]?.logical_service_name, "행정안전부_CCTV정보");
      assert.deepEqual(
        tail.items[0]?.access_units.map((access) => access.dataset_id),
        ["API:15155042", "FILE:15075538"],
      );
      assert.equal(tail.coverage_scope.logical_dataset_total, 209);
      assert.equal(tail.coverage_scope.access_unit_total, 418);
      assert.equal(
        tail.coverage_scope.every_logical_dataset_has_exact_api_file_pair,
        true,
      );
      assert.equal(tail.coverage_scope.network_used_for_search, false);
      assert.equal(tail.coverage_scope.credentials_required, false);

      const search = structured<{
        matched_total: number;
        items: Array<{ dataset_id: string; access_units: unknown[] }>;
      }>(
        await client.callTool({
          name: "search_datasets",
          arguments: { query: "병원", cursor: 0, limit: 10 },
        }),
      );
      assert.ok(search.matched_total >= 1);
      assert.ok(search.items.every((item) => item.access_units.length === 2));

      const logical = structured<{
        logical_dataset: { dataset_id: string };
        pair_complete: boolean;
        access_units: Array<{ dataset_id: string }>;
      }>(
        await client.callTool({
          name: "get_dataset_details",
          arguments: { dataset_id: "LOGICAL:0001" },
        }),
      );
      assert.equal(logical.logical_dataset.dataset_id, "LOGICAL:0001");
      assert.equal(logical.pair_complete, true);
      assert.deepEqual(
        logical.access_units.map((access) => access.dataset_id),
        ["API:15154458", "FILE:15045025"],
      );

      const access = structured<{
        selected_access_unit_id: string;
        logical_dataset: { dataset_id: string };
        access_units: Array<{ dataset_id: string }>;
      }>(
        await client.callTool({
          name: "get_dataset_details",
          arguments: {
            dataset_id: "FILE:15045025",
            file_query: "API",
          },
        }),
      );
      assert.equal(access.selected_access_unit_id, "FILE:15045025");
      assert.equal(access.logical_dataset.dataset_id, "LOGICAL:0001");
      assert.deepEqual(
        access.access_units.map((unit) => unit.dataset_id),
        ["API:15154458"],
      );

      const missing = await client.callTool({
        name: "get_dataset_details",
        arguments: { dataset_id: "API:19999999" },
      });
      assert.equal(missing.isError, true);
      assert.equal(errorCode(missing), "DATASET_NOT_FOUND");

      const requirements = structured<{
        credentials: unknown[];
        download_policy: unknown;
        secret_values_returned: boolean;
      }>(
        await client.callTool({
          name: "get_credential_requirements",
          arguments: {},
        }),
      );
      assert.deepEqual(requirements.credentials, []);
      assert.equal(requirements.download_policy, null);
      assert.equal(requirements.secret_values_returned, false);
      assert.equal(JSON.stringify(requirements).includes(ignoredSecret), false);
      assert.equal(fetchCount, 0);
    },
  );
});

test("call_api는 generated pair의 정확한 landing만 읽고 다른 ID·URL·원천 API는 네트워크 전에 막는다", async () => {
  const requested: URL[] = [];
  await withClient(
    {
      env: {},
      resolveHost: PUBLIC_DNS,
      fetchImpl: async (input, init) => {
        const url = requestUrl(input);
        requested.push(url);
        assert.equal(url.origin, "https://www.data.go.kr");
        assert.equal(url.search, "");
        const headers = new Headers(init?.headers);
        assert.equal(headers.has("authorization"), false);
        assert.equal(headers.has("apikey"), false);
        assert.equal(headers.has("servicekey"), false);
        return htmlResponse();
      },
    },
    async (client) => {
      const allowed = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "get_api_landing",
          arguments: { public_data_id: "15154458" },
        },
      });
      assert.equal(allowed.isError, undefined);
      assert.equal(
        requested[0]?.pathname,
        "/data/15154458/openapi.do",
      );

      const wrongPairType = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "get_api_landing",
          arguments: { public_data_id: "15045025" },
        },
      });
      assert.equal(wrongPairType.isError, true);
      assert.equal(errorCode(wrongPairType), "INVALID_ARGUMENT");

      const outsideGenerated = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "get_file_landing",
          arguments: { public_data_id: "19999999" },
        },
      });
      assert.equal(outsideGenerated.isError, true);
      assert.equal(errorCode(outsideGenerated), "INVALID_ARGUMENT");

      const arbitraryUrl = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "get_file_landing",
          arguments: {
            public_data_id: "15045025",
            url: "http://169.254.169.254/latest/meta-data",
          },
        },
      });
      assert.equal(arbitraryUrl.isError, true);
      assert.equal(errorCode(arbitraryUrl), "INVALID_ARGUMENT");

      const actualSourceApi = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "call_localdata_api",
          arguments: { public_data_id: "15154458" },
        },
      });
      assert.equal(actualSourceApi.isError, true);
      assert.equal(errorCode(actualSourceApi), "UNKNOWN_OPERATION");
      assert.equal(requested.length, 1);
    },
  );
});
