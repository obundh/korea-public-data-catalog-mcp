import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  buildKosisSourceEvidence,
  generateKosisSourceEvidence,
  type GeneratedKosisSourceEvidence,
} from "../scripts/inventory/export-kosis-source-evidence.js";
import {
  defaultDatabasePath,
  repositoryRoot,
} from "../scripts/inventory/db.js";

const artifactPath = resolve(
  repositoryRoot,
  "src/source-mcp/generated/kosis-source-evidence.json",
);

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function readArtifact(): GeneratedKosisSourceEvidence {
  return JSON.parse(readFileSync(artifactPath, "utf8")) as GeneratedKosisSourceEvidence;
}

test("KOSIS evidence is content-addressed and explicitly refuses nationwide coverage", () => {
  const artifact = readArtifact();
  const { generated_payload_sha256: generatedHash, ...payload } = artifact;
  assert.equal(generatedHash, sha256(JSON.stringify(payload)));
  assert.equal(artifact.contract_version, "kosis-source-evidence-v1");
  assert.equal(artifact.official_source_id, "kosis");
  assert.equal(artifact.credential_environment_variable, "KOSIS_API_KEY");
  assert.deepEqual(artifact.runtime_readiness, {
    list_statistics_tree: "READY_AUTHENTICATED_PARTIAL_FIXTURE",
    search_statistics_tables: "READY_OFFICIAL_CONTRACT_AUTH_SMOKE",
    query_statistics_parameterized:
      "BLOCKED_NO_SUCCESS_FIXTURE_OR_SEALED_DIMENSION_METADATA",
  });
  assert.deepEqual(
    {
      status: artifact.coverage.status,
      embedded_table_results_complete:
        artifact.coverage.embedded_table_results_complete,
      nationwide_table_coverage: artifact.coverage.nationwide_table_coverage,
      official_view_count: artifact.coverage.official_view_count,
      requested_view_count: artifact.coverage.requested_view_count,
      requested_view_codes: artifact.coverage.requested_view_codes,
      start_parent_id: artifact.coverage.start_parent_id,
      root_parent_id_for_full_traversal:
        artifact.coverage.root_parent_id_for_full_traversal,
      configured_max_branches: artifact.coverage.configured_max_branches,
      visited_branches: artifact.coverage.visited_branches,
      pending_branches: artifact.coverage.pending_branches,
      table_observation_count: artifact.coverage.table_observation_count,
      partial_reasons: artifact.coverage.partial_reasons,
    },
    {
      status: "PARTIAL",
      embedded_table_results_complete: false,
      nationwide_table_coverage: false,
      official_view_count: 12,
      requested_view_count: 1,
      requested_view_codes: ["MT_ZTITLE"],
      start_parent_id: "A111",
      root_parent_id_for_full_traversal: "",
      configured_max_branches: 1,
      visited_branches: 1,
      pending_branches: 0,
      table_observation_count: 19,
      partial_reasons: [
        "PARTIAL_VIEW_SCOPE",
        "CUSTOM_START_PARENT_ID",
        "BRANCH_CAP_CONFIGURED",
      ],
    },
  );
  assert.match(artifact.coverage.scope_statement, /not a KOSIS-wide table census/u);
});

test("KOSIS callable operations are only the documented list and search contracts", () => {
  const artifact = readArtifact();
  assert.deepEqual(
    artifact.operations.map((operation) => ({
      operation_id: operation.operation_id,
      callable: operation.callable,
      readiness: operation.readiness,
      path: operation.path,
      fixed_query: operation.fixed_query,
      required: operation.required_query_parameters,
      optional: operation.optional_query_parameters,
    })),
    [
      {
        operation_id: "list_statistics_tree",
        callable: true,
        readiness: "READY_AUTHENTICATED_PARTIAL_FIXTURE",
        path: "/openapi/statisticsList.do",
        fixed_query: { method: "getList", format: "json", jsonVD: "Y" },
        required: ["apiKey", "vwCd", "parentListId"],
        optional: ["content"],
      },
      {
        operation_id: "search_statistics_tables",
        callable: true,
        readiness: "READY_OFFICIAL_CONTRACT_AUTH_SMOKE",
        path: "/openapi/statisticsSearch.do",
        fixed_query: { method: "getList", format: "json" },
        required: ["apiKey", "searchNm"],
        optional: [
          "orgId",
          "sort",
          "startCount",
          "resultCount",
          "content",
        ],
      },
      {
        operation_id: "query_statistics_parameterized",
        callable: false,
        readiness:
          "BLOCKED_NO_SUCCESS_FIXTURE_OR_SEALED_DIMENSION_METADATA",
        path: "/openapi/Param/statisticsParameterData.do",
        fixed_query: { method: "getList", format: "json" },
        required: ["apiKey", "orgId", "tblId", "objL1", "itmId", "prdSe"],
        optional: [
          "objL2",
          "objL3",
          "objL4",
          "objL5",
          "objL6",
          "objL7",
          "objL8",
          "startPrdDe",
          "endPrdDe",
          "newEstPrdCnt",
          "prdInterval",
          "outputFields",
          "smblChk",
        ],
      },
    ],
  );
  assert.deepEqual(
    artifact.operations.filter((operation) => operation.callable).map(
      (operation) => operation.operation_id,
    ),
    ["list_statistics_tree", "search_statistics_tables"],
  );
  assert.deepEqual(artifact.operations[1]?.constraints?.sort_values, [
    "RANK",
    "DATE",
  ]);
  assert.deepEqual(artifact.operations[2]?.blockers, [
    "NO_AUTHENTICATED_SUCCESS_RESPONSE_FIXTURE",
    "CURRENT_19_TABLE_OBSERVATIONS_DO_NOT_CONTAIN_OBJL_OR_ITMID_DIMENSION_CODES",
    "OFFICIAL_TABLE_METADATA_OPERATIONS_HAVE_NOT_BEEN_EXTRACTED_AND_SEALED",
  ]);
});

test("KOSIS observed tables are an ordered unique 19-row branch fixture with no credential", () => {
  const artifact = readArtifact();
  const tables = artifact.observed_tables;
  assert.equal(tables.length, 19);
  assert.deepEqual(
    tables.map((table) => table.external_id),
    [...tables.map((table) => table.external_id)].sort(),
  );
  assert.equal(new Set(tables.map((table) => table.external_id)).size, 19);
  for (const table of tables) {
    assert.equal(table.external_id, `${table.org_id}/${table.table_id}`);
    assert.equal(table.view_code, "MT_ZTITLE");
    assert.equal(table.parent_list_id, "A111");
    assert.match(table.payload_sha256, /^[0-9a-f]{64}$/u);
    const landing = new URL(table.landing_url);
    assert.equal(landing.origin, "https://kosis.kr");
    assert.equal(landing.pathname, "/statHtml/statHtml.do");
    assert.equal(landing.searchParams.get("orgId"), table.org_id);
    assert.equal(landing.searchParams.get("tblId"), table.table_id);
  }
  const serialized = JSON.stringify(artifact);
  assert.doesNotMatch(serialized, /apiKey=[^&"\s]+/u);
  assert.equal(artifact.provenance.credential_persisted, false);
});

test("KOSIS exporter deterministically rebuilds the checked-in evidence from read-only census data", () => {
  const database = new DatabaseSync(defaultDatabasePath, { readOnly: true });
  database.exec("PRAGMA busy_timeout = 30000; PRAGMA query_only = ON");
  try {
    assert.deepEqual(
      buildKosisSourceEvidence({ database, root: repositoryRoot }),
      readArtifact(),
    );
  } finally {
    database.close();
  }
});

test("KOSIS exporter atomically writes the same artifact and rejects run drift", () => {
  const temporaryDirectory = mkdtempSync(
    resolve(tmpdir(), "kosis-source-evidence-test-"),
  );
  try {
    const outputPath = resolve(temporaryDirectory, "kosis-source-evidence.json");
    const result = generateKosisSourceEvidence({ outputPath });
    assert.equal(result.generated_payload_sha256, readArtifact().generated_payload_sha256);
    assert.deepEqual(
      JSON.parse(readFileSync(outputPath, "utf8")),
      readArtifact(),
    );

    const drifted = new DatabaseSync(":memory:");
    try {
      drifted.exec(`
        CREATE TABLE crawl_run (
          run_id TEXT, epoch_id TEXT, source_id TEXT, mode TEXT,
          collector_version TEXT, parser_version TEXT, status TEXT,
          reported_total INTEGER, fetched_count INTEGER, unique_count INTEGER,
          new_count INTEGER, changed_count INTEGER, missing_count INTEGER,
          fatal_error_count INTEGER, artifact_sha256 TEXT, notes TEXT,
          finished_at TEXT
        );
      `);
      drifted
        .prepare(
          `INSERT INTO crawl_run VALUES (
            'kosis-statistics-list-full-drift',
            'kr-public-data-2026-07-18', 'kosis', 'FULL',
            'kosis-statistics-list-tree-crawler-v1',
            'kosis-statistics-list-json-parser-v1', 'PARTIAL', NULL,
            19, 19, 0, 0, 0, 0, NULL, '{}', '2026-07-19T00:00:00Z'
          )`,
        )
        .run();
      assert.throws(
        () => buildKosisSourceEvidence({ database: drifted }),
        /latest full run_id changed/u,
      );
    } finally {
      drifted.close();
    }
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});
