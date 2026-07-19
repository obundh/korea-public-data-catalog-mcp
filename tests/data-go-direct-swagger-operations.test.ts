import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import readline from "node:readline";
import test from "node:test";
import { createGunzip } from "node:zlib";

import {
  extractDirectSwaggerOperations,
} from "../scripts/inventory/data-go-direct-swagger-operations.js";
import {
  normalizeSwaggerOperations,
  parseDataGoApiContractPage,
} from "../scripts/inventory/data-go-api-contracts-lib.js";

test("direct Swagger 2 operations preserve raw contracts after strict normalization fails", () => {
  const document = {
    paths: {
      "/items": {
        parameters: [{ name: "tenant", in: "query", type: "string" }],
        get: {
          operationId: "listItems",
          summary: "List items",
          description: "Official direct operation",
          parameters: [{ name: "page", in: "query", type: "integer" }],
          responses: {
            default: { description: "error" },
            "200": {
              description: "ok",
              schema: { $ref: "#/definitions/MissingItems" },
            },
          },
        },
      },
    },
    swagger: "2.0",
  };
  const error =
    "UNRESOLVED_LOCAL_REF:#/definitions/MissingItems:at=#/paths/~1items/get/responses/200/schema";
  const result = extractDirectSwaggerOperations(document, {
    normalizationError: error,
  });

  assert.equal(result.spec_version, "SWAGGER_2");
  assert.equal(result.operations.length, 1);
  assert.equal(result.partial_complete, false);
  assert.match(result.document_sha256, /^[a-f0-9]{64}$/u);
  assert.equal(result.document_hash_basis, "CANONICAL_JSON");
  assert.deepEqual(result.operations[0], {
    spec_version: "SWAGGER_2",
    method: "GET",
    path: "/items",
    operation_id: "listItems",
    summary: "List items",
    description: "Official direct operation",
    path_item_parameters_raw: [
      { name: "tenant", in: "query", type: "string" },
    ],
    parameters_raw: [
      { name: "page", in: "query", type: "integer" },
    ],
    request_body_raw: null,
    responses_raw: {
      default: { description: "error" },
      "200": {
        description: "ok",
        schema: { $ref: "#/definitions/MissingItems" },
      },
    },
    response_status_codes: ["200", "default"],
    document_sha256: result.document_sha256,
    document_hash_basis: "CANONICAL_JSON",
    partial_complete: false,
    normalization_error: error,
    diagnostics: [],
    preserved_references: [
      {
        location: "#/paths/~1items/get/responses/200/schema/$ref",
        reference: "#/definitions/MissingItems",
        kind: "LOCAL",
      },
    ],
  });

  const reordered = {
    swagger: "2.0",
    paths: document.paths,
  };
  assert.equal(
    extractDirectSwaggerOperations(reordered).document_sha256,
    result.document_sha256,
  );
});

test("OpenAPI 3 direct extraction records path-item and operation refs without resolving them", () => {
  const source = JSON.stringify({
    openapi: "3.1.0",
    paths: {
      "/pets": {
        $ref: "./paths.json#/pets",
        post: {
          $ref: "#/components/x-operations/createPet",
          operationId: "createPet",
          requestBody: {
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/NewPet" },
              },
            },
          },
          responses: {
            "201": {
              description: "created",
              content: {
                "application/json": {
                  schema: { $ref: "https://schemas.example/pet.json" },
                },
              },
            },
          },
        },
      },
    },
  });
  const document = JSON.parse(source) as Record<string, unknown>;
  const result = extractDirectSwaggerOperations(document, {
    documentSource: source,
    normalizationError: "EXTERNAL_REF_UNSUPPORTED:https://schemas.example/pet.json",
  });
  const operation = result.operations[0]!;

  assert.equal(result.document_hash_basis, "DECODED_TEXT_UTF8");
  assert.equal(
    result.document_sha256,
    createHash("sha256").update(source).digest("hex"),
  );
  assert.equal(operation.method, "POST");
  assert.deepEqual(operation.response_status_codes, ["201"]);
  assert.equal(operation.partial_complete, false);
  assert.deepEqual(
    operation.diagnostics.map((item) => item.code),
    ["PATH_ITEM_REF_NOT_RESOLVED", "OPERATION_REF_NOT_RESOLVED"],
  );
  assert.deepEqual(
    operation.preserved_references.map((item) => [item.reference, item.kind]),
    [
      ["#/components/schemas/NewPet", "LOCAL"],
      ["https://schemas.example/pet.json", "EXTERNAL"],
      ["./paths.json#/pets", "EXTERNAL"],
      ["#/components/x-operations/createPet", "LOCAL"],
    ],
  );
});

test("direct extraction fails closed on malformed structure and resource budget exhaustion", () => {
  assert.equal(
    extractDirectSwaggerOperations(
      { swagger: "2.0", paths: {} },
      { documentSource: new TextEncoder().encode('{"swagger":"2.0","paths":{}}') },
    ).document_hash_basis,
    "SOURCE_BYTES",
  );
  assert.throws(
    () =>
      extractDirectSwaggerOperations({
        swagger: "2.0",
        paths: { "/bad": { get: "#/definitions/not-an-operation" } },
      }),
    /operation #\/paths\/~1bad\/get must be an object/u,
  );
  assert.throws(
    () =>
      extractDirectSwaggerOperations(
        {
          swagger: "2.0",
          paths: {
            "/one": { get: { responses: {} } },
            "/two": { get: { responses: {} } },
          },
        },
        { maxOperations: 1 },
      ),
    /DIRECT_SWAGGER_OPERATION_BUDGET_EXCEEDED:1/u,
  );
  assert.throws(
    () =>
      extractDirectSwaggerOperations(
        { swagger: "2.0", paths: { "/one": { get: { responses: {} } } } },
        { maxDocumentNodes: 3 },
      ),
    /DIRECT_SWAGGER_DOCUMENT_NODE_BUDGET_EXCEEDED:3/u,
  );

  const cyclic: Record<string, unknown> = { swagger: "2.0" };
  cyclic.paths = { "/cycle": { get: { responses: cyclic } } };
  assert.throws(
    () => extractDirectSwaggerOperations(cyclic),
    /DIRECT_SWAGGER_CYCLIC_OBJECT_GRAPH/u,
  );
});

test("reference, diagnostic, and serialized output budgets are aggregate across operations", () => {
  const repeatedReferences = {
    swagger: "2.0",
    paths: {
      "/one": {
        get: {
          responses: {
            "200": { schema: { $ref: "#/definitions/One" } },
          },
        },
      },
      "/two": {
        get: {
          responses: {
            "200": { schema: { $ref: "#/definitions/Two" } },
          },
        },
      },
    },
  };
  assert.throws(
    () =>
      extractDirectSwaggerOperations(repeatedReferences, {
        maxPreservedReferences: 1,
      }),
    /DIRECT_SWAGGER_REFERENCE_BUDGET_EXCEEDED:1/u,
  );

  assert.throws(
    () =>
      extractDirectSwaggerOperations(
        {
          openapi: "3.0.3",
          paths: {
            "/ref": {
              $ref: "#/components/pathItems/Ref",
              get: { responses: {} },
            },
          },
        },
        { maxDiagnostics: 1 },
      ),
    /DIRECT_SWAGGER_DIAGNOSTIC_BUDGET_EXCEEDED:1/u,
  );

  const repeatedPathLevelRaw = {
    swagger: "2.0",
    paths: {
      "/large": {
        parameters: [
          { name: "shared", in: "query", description: "x".repeat(2_000) },
        ],
        get: { responses: {} },
        post: { responses: {} },
      },
    },
  };
  assert.throws(
    () =>
      extractDirectSwaggerOperations(repeatedPathLevelRaw, {
        maxOutputBytes: 3_000,
      }),
    /DIRECT_SWAGGER_OUTPUT_BYTE_BUDGET_EXCEEDED:3000/u,
  );
  assert.throws(
    () =>
      extractDirectSwaggerOperations(repeatedPathLevelRaw, {
        maxOutputNodes: 10,
      }),
    /DIRECT_SWAGGER_OUTPUT_NODE_BUDGET_EXCEEDED:10/u,
  );
});

const RAW_REPLAY_PATH =
  "inventory/raw/data-go-kr-api-contracts/" +
  "data-go-kr-api-contracts-full-20260718190000113/openapi-pages.jsonl.gz";

const DANGLING_REF_OPERATION_COUNTS = new Map<string, number>([
  ["15073913", 1],
  ["15107867", 5],
  ["15109441", 1],
  ["15109448", 1],
  ["15109450", 1],
  ["15109458", 1],
  ["15109490", 1],
  ["15109821", 4],
  ["15109846", 13],
  ["15110948", 1],
  ["15111873", 1],
  ["15112069", 1],
  ["15112078", 3],
  ["15112080", 1],
  ["15112089", 1],
]);

interface OpenApiPageEvidence {
  api_id?: unknown;
  response?: {
    body?: unknown;
    url?: unknown;
  } | null;
}

test("full-run raw replay preserves exactly 36 direct operations from all 15 dangling-ref documents", async (context) => {
  if (!existsSync(RAW_REPLAY_PATH)) {
    context.skip(`raw evidence is not present: ${RAW_REPLAY_PATH}`);
    return;
  }

  const evidenceByApiId = new Map<string, OpenApiPageEvidence>();
  const lines = readline.createInterface({
    input: createReadStream(RAW_REPLAY_PATH).pipe(createGunzip()),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    const evidence = JSON.parse(line) as OpenApiPageEvidence;
    const apiId = typeof evidence.api_id === "string" ? evidence.api_id : null;
    if (
      apiId &&
      DANGLING_REF_OPERATION_COUNTS.has(apiId) &&
      typeof evidence.response?.body === "string"
    ) {
      evidenceByApiId.set(apiId, evidence);
      if (evidenceByApiId.size === DANGLING_REF_OPERATION_COUNTS.size) break;
    }
  }
  lines.close();
  assert.equal(evidenceByApiId.size, 15);

  let operationCount = 0;
  for (const [apiId, expectedOperationCount] of DANGLING_REF_OPERATION_COUNTS) {
    const evidence = evidenceByApiId.get(apiId)!;
    const body = evidence.response!.body as string;
    const page = parseDataGoApiContractPage(body, apiId);
    assert.equal(page.contractMode, "INLINE_SWAGGER", apiId);
    assert.ok(page.inlineSwagger, apiId);

    let strictNormalizationError: string | null = null;
    try {
      normalizeSwaggerOperations(page.inlineSwagger, {
        documentUrl:
          typeof evidence.response?.url === "string"
            ? evidence.response.url
            : undefined,
      });
    } catch (error) {
      strictNormalizationError =
        error instanceof Error ? error.message : String(error);
    }
    assert.match(
      strictNormalizationError ?? "",
      /UNRESOLVED_LOCAL_REF:/u,
      apiId,
    );

    const partial = extractDirectSwaggerOperations(page.inlineSwagger, {
      normalizationError: strictNormalizationError,
    });
    assert.equal(partial.operations.length, expectedOperationCount, apiId);
    assert.equal(partial.partial_complete, false, apiId);
    assert.ok(
      partial.operations.every(
        (operation) =>
          operation.partial_complete === false &&
          operation.normalization_error === strictNormalizationError &&
          operation.responses_raw !== null,
      ),
      apiId,
    );
    operationCount += partial.operations.length;
  }
  assert.equal(operationCount, 36);
});
