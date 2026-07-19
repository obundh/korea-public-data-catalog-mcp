import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import {
  buildGyeonggiDataDreamSourceEvidence,
  generateGyeonggiDataDreamSourceEvidence,
  loadGyeonggiDataDreamEvidenceInput,
  type GyeonggiEvidenceInput,
  type GyeonggiSnapshotObservation,
} from "../scripts/inventory/export-gyeonggi-data-dream-source-evidence.js";
import { scanGyeonggiDataDreamProjection } from "../src/source-mcp/adapters/gyeonggi-data-dream.js";
import { gyeonggiDataDreamRuntimeSeal } from "../src/source-mcp/manifests/gyeonggi-data-dream.js";
import { scanSealedJsonl } from "../src/source-mcp/streaming-jsonl.js";

const repositoryRoot = resolve(import.meta.dirname, "..");
const runtimeAssetPath = resolve(
  repositoryRoot,
  "src/source-mcp/assets/catalogs/gyeonggi-data-dream.jsonl",
);
const runtimeSealPath = resolve(
  repositoryRoot,
  "src/source-mcp/generated/gyeonggi-data-dream-runtime-seal.json",
);
const fullEvidencePath = resolve(
  repositoryRoot,
  gyeonggiDataDreamRuntimeSeal.full_evidence.relative_path,
);

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function record(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  assert.equal(Array.isArray(value), false);
  return value as Record<string, unknown>;
}

function withRows(
  input: GyeonggiEvidenceInput,
  rows: GyeonggiSnapshotObservation[],
): GyeonggiEvidenceInput {
  return { ...input, observations: rows };
}

function mutatePayload(
  input: GyeonggiEvidenceInput,
  recordType: string,
  mutate: (payload: Record<string, unknown>) => void,
): GyeonggiEvidenceInput {
  let changed = false;
  const rows = input.observations.map((row) => {
    if (changed || row.record_type !== recordType) return row;
    const payload = record(JSON.parse(row.payload_json));
    mutate(payload);
    const payloadJson = JSON.stringify(payload);
    changed = true;
    return {
      ...row,
      payload_json: payloadJson,
      payload_sha256: sha256(payloadJson),
    };
  });
  assert.equal(changed, true, `missing mutation target ${recordType}`);
  return withRows(input, rows);
}

test("Gyeonggi full evidence streams every sealed dataset relationship", async () => {
  assert.equal(existsSync(fullEvidencePath), true);
  assert.equal(existsSync(runtimeAssetPath), true);
  assert.equal(
    existsSync(
      resolve(
        repositoryRoot,
        "src/source-mcp/generated/gyeonggi-data-dream-source-evidence.json",
      ),
    ),
    false,
  );

  let headerCount = 0;
  let datasetCount = 0;
  let distributionCount = 0;
  let cityAssociationCount = 0;
  let providerAssociationCount = 0;
  const datasetIds = new Set<string>();
  const scanResult = await scanSealedJsonl<unknown>(
    pathToFileURL(fullEvidencePath),
    {
      ...gyeonggiDataDreamRuntimeSeal.full_evidence,
      relative_asset_path:
        "assets/catalogs/gyeonggi-data-dream-full-evidence.jsonl",
    },
    (raw, line) => {
      const entry = record(raw);
      if (line === 0) {
        assert.equal(entry.record_type, "GYEONGGI_SOURCE_EVIDENCE_HEADER");
        const evidence = record(entry.evidence);
        assert.equal(
          evidence.generated_payload_sha256,
          gyeonggiDataDreamRuntimeSeal.source_bundle_payload_sha256,
        );
        const coverage = record(evidence.coverage);
        assert.equal(coverage.catalog_dataset_count, 2_287);
        assert.equal(coverage.executable_remote_operation_count, 0);
        assert.equal(
          coverage.catalog_coverage_equals_executable_api_coverage,
          false,
        );
        headerCount += 1;
        return;
      }
      assert.equal(
        entry.record_type,
        "GYEONGGI_DATASET_WITH_RELATIONSHIPS",
      );
      const dataset = record(entry.dataset);
      const datasetId = String(dataset.dataset_id);
      assert.equal(datasetIds.has(datasetId), false);
      datasetIds.add(datasetId);
      assert.equal(dataset.callable, false);
      assert.equal(dataset.operation_id, null);
      const distributions = dataset.distributions;
      const cityAssociations = dataset.city_associations;
      const providerAssociations = dataset.provider_associations;
      assert.ok(Array.isArray(distributions));
      assert.ok(Array.isArray(cityAssociations));
      assert.ok(Array.isArray(providerAssociations));
      distributionCount += distributions.length;
      cityAssociationCount += cityAssociations.length;
      providerAssociationCount += providerAssociations.length;
      for (const rawDistribution of distributions) {
        const distribution = record(rawDistribution);
        assert.equal(distribution.callable, false);
        assert.equal(distribution.operation_id, null);
        assert.match(
          String(distribution.distribution_id),
          new RegExp(
            `^distribution:${String(dataset.gyeonggi_dataset_id)}:`,
            "u",
          ),
        );
      }
      datasetCount += 1;
    },
  );
  assert.deepEqual(scanResult, {
    sha256: gyeonggiDataDreamRuntimeSeal.full_evidence.sha256,
    byte_length: gyeonggiDataDreamRuntimeSeal.full_evidence.byte_length,
    line_count: 2_288,
  });
  assert.equal(headerCount, 1);
  assert.equal(datasetCount, 2_287);
  assert.equal(datasetIds.size, 2_287);
  assert.equal(distributionCount, 5_684);
  assert.equal(cityAssociationCount, 19_045);
  assert.equal(providerAssociationCount, 2_216);
});

test("Gyeonggi runtime projection independently reconciles all parents and counts", async () => {
  let datasetCount = 0;
  let distributionCount = 0;
  let callableCount = 0;
  await scanGyeonggiDataDreamProjection((dataset) => {
    datasetCount += 1;
    distributionCount += dataset.distributions.length;
    if (dataset.callable) callableCount += 1;
    callableCount += dataset.distributions.filter(
      (distribution) => distribution.callable,
    ).length;
  });
  assert.equal(datasetCount, 2_287);
  assert.equal(distributionCount, 5_684);
  assert.equal(callableCount, 0);
});

test("Gyeonggi exporter deterministically rebuilds full evidence, runtime JSONL, and seal twice", () => {
  const temporaryDirectory = mkdtempSync(
    resolve(tmpdir(), "gyeonggi-data-dream-evidence-"),
  );
  try {
    const firstDirectory = resolve(temporaryDirectory, "first");
    const secondDirectory = resolve(temporaryDirectory, "second");
    const first = generateGyeonggiDataDreamSourceEvidence({
      fullEvidenceDirectory: resolve(firstDirectory, "full"),
      runtimeAssetPath: resolve(firstDirectory, "gyeonggi-data-dream.jsonl"),
      runtimeSealPath: resolve(firstDirectory, "seal.json"),
    });
    const second = generateGyeonggiDataDreamSourceEvidence({
      fullEvidenceDirectory: resolve(secondDirectory, "full"),
      runtimeAssetPath: resolve(secondDirectory, "gyeonggi-data-dream.jsonl"),
      runtimeSealPath: resolve(secondDirectory, "seal.json"),
    });
    assert.deepEqual(
      {
        ...first,
        full_evidence_path: undefined,
        runtime_asset_path: undefined,
        runtime_seal_path: undefined,
      },
      {
        ...second,
        full_evidence_path: undefined,
        runtime_asset_path: undefined,
        runtime_seal_path: undefined,
      },
    );
    assert.equal(
      readFileSync(first.full_evidence_path).equals(readFileSync(fullEvidencePath)),
      true,
    );
    assert.equal(
      readFileSync(first.runtime_asset_path).equals(readFileSync(runtimeAssetPath)),
      true,
    );
    assert.equal(
      readFileSync(first.runtime_seal_path).equals(readFileSync(runtimeSealPath)),
      true,
    );
    assert.equal(
      readFileSync(second.full_evidence_path).equals(
        readFileSync(first.full_evidence_path),
      ),
      true,
    );
    assert.equal(
      readFileSync(second.runtime_asset_path).equals(
        readFileSync(first.runtime_asset_path),
      ),
      true,
    );
    assert.equal(
      readFileSync(second.runtime_seal_path).equals(
        readFileSync(first.runtime_seal_path),
      ),
      true,
    );
    assert.equal(dirname(first.full_evidence_path), resolve(firstDirectory, "full"));
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("Gyeonggi source evidence fails closed on counts, hashes, duplicates, and parent drift", () => {
  const input = loadGyeonggiDataDreamEvidenceInput();
  const firstDataset = input.observations.find(
    (row) => row.record_type === "GYEONGGI_DATASET",
  );
  const secondDataset = input.observations.find(
    (row) =>
      row.record_type === "GYEONGGI_DATASET" && row !== firstDataset,
  );
  assert.ok(firstDataset);
  assert.ok(secondDataset);

  assert.throws(
    () =>
      buildGyeonggiDataDreamSourceEvidence(
        withRows(
          input,
          input.observations.filter((row) => row !== firstDataset),
        ),
      ),
    /snapshot row count/u,
  );

  assert.throws(
    () =>
      buildGyeonggiDataDreamSourceEvidence(
        withRows(
          input,
          input.observations.map((row) =>
            row === secondDataset
              ? { ...row, external_id: firstDataset.external_id }
              : row,
          ),
        ),
      ),
    /duplicate snapshot record/u,
  );

  assert.throws(
    () =>
      buildGyeonggiDataDreamSourceEvidence(
        withRows(
          input,
          input.observations.map((row) =>
            row === firstDataset
              ? { ...row, payload_json: `${row.payload_json} ` }
              : row,
          ),
        ),
      ),
    /payload hash mismatch/u,
  );

  assert.throws(
    () =>
      buildGyeonggiDataDreamSourceEvidence(
        mutatePayload(input, "GYEONGGI_DISTRIBUTION_API", (payload) => {
          payload.parent_dataset_external_id =
            "dataset:TPJYNTEISWOJXY855NL019396027";
        }),
      ),
    /\.parent/u,
  );

  assert.throws(
    () =>
      buildGyeonggiDataDreamSourceEvidence(
        mutatePayload(input, "GYEONGGI_CITY_DATASET_ASSOCIATION", (payload) => {
          payload.city_code = "41999";
        }),
      ),
    /\.city_code/u,
  );

  assert.throws(
    () =>
      buildGyeonggiDataDreamSourceEvidence(
        mutatePayload(
          input,
          "GYEONGGI_PROVIDER_DATASET_ASSOCIATION",
          (payload) => {
            payload.parent_provider_external_id = "provider:ZZ99";
          },
        ),
      ),
    /provider_parent/u,
  );

  assert.throws(
    () =>
      buildGyeonggiDataDreamSourceEvidence(
        mutatePayload(input, "GYEONGGI_FILE_ASSET", (payload) => {
          payload.parent_distribution_external_id =
            "distribution:00625Y5Q9LP8R6MK64X886314:SHEET:1";
        }),
      ),
    /missing or wrong distribution parent/u,
  );
});
