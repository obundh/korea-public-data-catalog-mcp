import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  buildSeoulOpenDataCatalog,
  buildSeoulOpenDataRuntimeAssets,
  generateSeoulOpenDataCatalog,
  type GeneratedSeoulOpenDataCatalog,
  type SeoulOpenDataAccessType,
} from "../scripts/inventory/export-seoul-open-data-catalog.js";
import {
  defaultDatabasePath,
  repositoryRoot,
} from "../scripts/inventory/db.js";

const artifactPath = resolve(
  repositoryRoot,
  "src/source-mcp/generated/seoul-open-data-catalog.json",
);
const runtimeSealPath = resolve(
  repositoryRoot,
  "src/source-mcp/generated/seoul-open-data-runtime-seal.json",
);
const runtimeProjectionPath = resolve(
  repositoryRoot,
  "src/source-mcp/assets/catalogs/seoul-open-data.jsonl",
);

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function readArtifact(): GeneratedSeoulOpenDataCatalog {
  return JSON.parse(
    readFileSync(artifactPath, "utf8"),
  ) as GeneratedSeoulOpenDataCatalog;
}

test("Seoul evidence seals the reconciled local catalog while refusing API callability", () => {
  const artifact = readArtifact();
  const { generated_payload_sha256: generatedHash, ...payload } = artifact;
  assert.equal(generatedHash, sha256(JSON.stringify(payload)));
  assert.equal(artifact.contract_version, "seoul-open-data-local-catalog-v1");
  assert.equal(artifact.official_source_id, "seoul-open-data");
  assert.equal(artifact.official_portal_origin, "https://data.seoul.go.kr");
  assert.deepEqual(artifact.provenance, {
    ...artifact.provenance,
    run_id: "seoul-open-data-full-20260718140857108",
    run_status: "PARTIAL",
    run_report_sha256:
      "7e74dd33fe58c16e418cbb5e75e79c12ef3496672b5d7d85f559105e2025b16e",
    raw_artifact_aggregate_sha256:
      "4695c2c838a76889465999c1ebbab2bd4d39c5843a9377f6bd01b99f22c3334c",
    raw_artifact_identity_sha256:
      "1e5985d3892c9906df4afbd8dc4132d06902c8e78891ecdddcaa28adac385676",
    source_observation_aggregate_sha256:
      "f39cc294db9524f01e39101795929e0bc05dbc0a94c8c92560cf40c8a6ec11c1",
    raw_artifact_count: 851,
    raw_artifact_row_count_sum: 33_065,
    authenticated_catalog_api_full: false,
    credential_persisted: false,
  });
  assert.deepEqual(artifact.coverage, {
    ...artifact.coverage,
    overall_run_status: "PARTIAL",
    local_catalog_status: "RECONCILED_LOCAL_CATALOG",
    local_catalog_complete_for_observed_run: true,
    dataset_count: 8_257,
    access_unit_count: 16_554,
    access_type_counts: {
      SHEET: 7_323,
      OPEN_API: 5_622,
      FILE: 1_177,
      LOD: 91,
      CHART: 1_883,
      MAP: 124,
      LINK: 334,
    },
    catalog_ui_full: true,
    catalog_sheet_full: true,
    catalog_api_full: false,
    catalog_api_sample_rows: 5,
    monthly_manifest_rows: 8_249,
    ui_sheet_symmetric_difference_zero: true,
    api_ui_symmetric_difference_evaluated: false,
  });
  assert.deepEqual(artifact.runtime_policy, {
    ...artifact.runtime_policy,
    catalog_only: true,
    operations: [],
    credentials: [],
    all_access_units_callable: false,
    data_value_access_supported: false,
    network_used_for_local_catalog_tools: false,
    unknown_operation_rejected_before_network: true,
    unsafe_transport_origin: "http://openapi.seoul.go.kr:8088",
    unsafe_transport_allowlisted: false,
    blocker_codes: [
      "UNSAFE_HTTP_8088_TRANSPORT",
      "MISSING_EXACT_SERVICE_CONTRACTS",
      "NO_DATA_VALUE_SUCCESS_FIXTURES",
      "AUTHENTICATED_CATALOG_API_NOT_FULL",
    ],
  });
});

test("Seoul evidence contains every unique parent and non-callable access unit", () => {
  const artifact = readArtifact();
  assert.equal(artifact.datasets.length, 8_257);
  assert.deepEqual(
    artifact.datasets.map((dataset) => dataset.dataset_id),
    [...artifact.datasets.map((dataset) => dataset.dataset_id)].sort(),
  );
  const datasetIds = new Set<string>();
  const accessIds = new Set<string>();
  const counts: Record<SeoulOpenDataAccessType, number> = {
    CHART: 0,
    FILE: 0,
    LINK: 0,
    LOD: 0,
    MAP: 0,
    OPEN_API: 0,
    SHEET: 0,
  };
  for (const dataset of artifact.datasets) {
    assert.equal(datasetIds.has(dataset.dataset_id), false);
    datasetIds.add(dataset.dataset_id);
    assert.ok(dataset.access_units.length >= 1);
    const landing = new URL(dataset.landing_url);
    assert.equal(landing.origin, "https://data.seoul.go.kr");
    assert.ok(landing.pathname.startsWith(`/dataList/${dataset.dataset_id}/`));
    for (const access of dataset.access_units) {
      assert.equal(access.parent_dataset_id, dataset.dataset_id);
      assert.equal(
        access.access_id,
        `${dataset.dataset_id}:${access.access_type}`,
      );
      assert.equal(accessIds.has(access.access_id), false);
      accessIds.add(access.access_id);
      counts[access.access_type] += 1;
      assert.equal(access.callable, false);
      assert.equal(access.operation_id, null);
      assert.equal(access.runtime_policy_ref, "runtime_policy");
      assert.equal(
        access.upstream_authentication_required,
        access.access_type === "OPEN_API",
      );
      const accessLanding = new URL(access.landing_url);
      assert.equal(accessLanding.origin, "https://data.seoul.go.kr");
      assert.ok(
        accessLanding.pathname.startsWith(`/dataList/${dataset.dataset_id}/`),
      );
    }
  }
  assert.equal(datasetIds.size, 8_257);
  assert.equal(accessIds.size, 16_554);
  assert.deepEqual(counts, {
    CHART: 1_883,
    FILE: 1_177,
    LINK: 334,
    LOD: 91,
    MAP: 124,
    OPEN_API: 5_622,
    SHEET: 7_323,
  });
  const serialized = JSON.stringify(artifact);
  assert.equal(serialized.includes("SEOUL_OPEN_DATA_API_KEY"), false);
  assert.equal(
    serialized.match(/http:\/\/openapi\.seoul\.go\.kr:8088/gu)?.length,
    1,
  );
});

test("Seoul exporter deterministically rebuilds all report, raw-file, and DB evidence", () => {
  const database = new DatabaseSync(defaultDatabasePath, { readOnly: true });
  database.exec("PRAGMA busy_timeout = 30000; PRAGMA query_only = ON");
  try {
    const rebuilt = buildSeoulOpenDataCatalog({
      database,
      root: repositoryRoot,
    });
    assert.equal(
      `${JSON.stringify(rebuilt)}\n`,
      readFileSync(artifactPath, "utf8"),
    );
    const runtime = buildSeoulOpenDataRuntimeAssets(rebuilt);
    assert.equal(
      runtime.projection_bytes.equals(readFileSync(runtimeProjectionPath)),
      true,
    );
    assert.deepEqual(
      runtime.seal,
      JSON.parse(readFileSync(runtimeSealPath, "utf8")),
    );
  } finally {
    database.close();
  }
});

test("Seoul exporter writes atomically and fails closed when the latest run drifts", () => {
  const temporaryDirectory = mkdtempSync(
    resolve(tmpdir(), "seoul-open-data-catalog-test-"),
  );
  try {
    const outputPath = resolve(temporaryDirectory, "seoul-catalog.json");
    const result = generateSeoulOpenDataCatalog({ outputPath });
    assert.deepEqual(result, {
      output_path: result.output_path,
      runtime_seal_path: result.runtime_seal_path,
      runtime_projection_path: result.runtime_projection_path,
      generated_payload_sha256:
        "67ec66490acf8d24e714f0ad6e0994a722589f6ced697c2c533561ea911ca917",
      runtime_seal_payload_sha256:
        "783073e5ac389604d1a1dab294d931fc3abb7c32121568b67eb821ae17c3e775",
      runtime_projection_sha256:
        "3d6f043725a7bdb7a26e1b4cabad7a60c2bca3007b870be2674bb8073266776a",
      runtime_projection_byte_length: 23_627_450,
      runtime_projection_max_line_bytes: 4_978,
      source_observation_aggregate_sha256:
        "f39cc294db9524f01e39101795929e0bc05dbc0a94c8c92560cf40c8a6ec11c1",
      dataset_count: 8_257,
      access_unit_count: 16_554,
      all_access_units_callable: false,
    });
    assert.equal(
      readFileSync(outputPath, "utf8"),
      readFileSync(artifactPath, "utf8"),
    );
    assert.equal(
      readFileSync(resolve(temporaryDirectory, "seoul-open-data.jsonl")).equals(
        readFileSync(runtimeProjectionPath),
      ),
      true,
    );
    assert.deepEqual(
      JSON.parse(
        readFileSync(
          resolve(temporaryDirectory, "seoul-open-data-runtime-seal.json"),
          "utf8",
        ),
      ),
      JSON.parse(readFileSync(runtimeSealPath, "utf8")),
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
            'seoul-open-data-full-drift', 'kr-public-data-2026-07-18',
            'seoul-open-data', 'FULL', 'seoul-catalog-v1',
            'seoul-parser-v1', 'PARTIAL', 24811, 41370, 24811,
            0, 7559, 0, 0, NULL, '', '2026-07-19T00:00:00Z'
          )`,
        )
        .run();
      assert.throws(
        () => buildSeoulOpenDataCatalog({ database: drifted }),
        /latest full run_id changed/u,
      );
    } finally {
      drifted.close();
    }
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("legacy source MCP asset copier places the sealed JSONL outside public dist", () => {
  const output = execFileSync(
    process.execPath,
    [
      resolve(repositoryRoot, "scripts/copy-source-mcp-assets.mjs"),
      "--output-root=dist-legacy",
    ],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  assert.deepEqual(JSON.parse(output), {
    copied_from: "src/source-mcp/assets",
    copied_to: "dist-legacy/source-mcp/assets",
  });
  const copied = readFileSync(
    resolve(
      repositoryRoot,
      "dist-legacy/source-mcp/assets/catalogs/seoul-open-data.jsonl",
    ),
  );
  assert.equal(copied.equals(readFileSync(runtimeProjectionPath)), true);
  assert.equal(
    createHash("sha256").update(copied).digest("hex"),
    "3d6f043725a7bdb7a26e1b4cabad7a60c2bca3007b870be2674bb8073266776a",
  );
});
