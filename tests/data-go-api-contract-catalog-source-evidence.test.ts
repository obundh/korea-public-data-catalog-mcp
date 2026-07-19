import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import {
  createDataGoApiContractCatalogAdapter,
} from "../src/source-mcp/adapters/data-go-kr-api-contract-catalog.js";
import { SourceMcpError } from "../src/source-mcp/error.js";
import {
  dataGoApiContractCatalogRuntimeSeal,
} from "../src/source-mcp/manifests/data-go-kr-api-contract-catalog.js";

const repositoryRoot = resolve(import.meta.dirname, "..");
const exporterPath = resolve(
  repositoryRoot,
  "scripts/inventory/export-data-go-api-contract-catalog.ts",
);
const runtimeSealPath = resolve(
  repositoryRoot,
  "src/source-mcp/generated/data-go-kr-api-contract-catalog-runtime-seal.json",
);
const runtimeAssetPath = resolve(
  repositoryRoot,
  "src/source-mcp/assets/catalogs/data-go-kr-api-contract-catalog.jsonl",
);

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fileSha256(path: string): string {
  return sha256(readFileSync(path));
}

function sourceError(code: SourceMcpError["code"]): (error: unknown) => boolean {
  return (error) => error instanceof SourceMcpError && error.code === code;
}

test("runtime seal pins final convergence, both PARTIAL receipts, and portable evidence", () => {
  const seal = dataGoApiContractCatalogRuntimeSeal;
  assert.equal(seal.generated_payload_sha256,
    "198e2c0807531093cb6749314a859eb415dd2a6ccfbfaf3c84b932bfee9d761f");
  assert.equal(seal.convergence.verdict, "CONVERGED");
  assert.equal(
    seal.convergence.convergence_scope,
    "REPEATED_FULL_PARTIAL_ARTIFACT_STABILITY",
  );
  assert.equal(seal.convergence.nationwide_complete, false);
  assert.equal(seal.convergence.immutable_run_artifacts_only, true);
  assert.equal(seal.convergence.mutable_database_read, false);
  assert.deepEqual(
    seal.convergence.selected_runs.map((run) => ({
      run_id: run.run_id,
      status: run.status,
      receipt_file_sha256: run.receipt_file_sha256,
      receipt_canonical_body_sha256: run.receipt_canonical_body_sha256,
      artifact_set_sha256: run.artifact_set_sha256,
      report_sha256: run.report_sha256,
    })),
    [
      {
        run_id: "data-go-kr-api-contracts-full-20260718220003000",
        status: "PARTIAL",
        receipt_file_sha256:
          "cb776ea06acbb77422e48d5412285b5b5bb4bb53ea8223ac42f62e2e40232790",
        receipt_canonical_body_sha256:
          "820f3baf2ca45381153381137da41ecdbbed9b81abb4a866faca9ad972e9636a",
        artifact_set_sha256:
          "5029c418d4d1dc923143a1716c1423a445f9a1ccdf412f78d7a0a484c219f6c9",
        report_sha256:
          "d41efd06df0802da185221279f772b6a1db4490271ec972a1b50e8dd7f276895",
      },
      {
        run_id: "data-go-kr-api-contracts-full-20260718222159708",
        status: "PARTIAL",
        receipt_file_sha256:
          "18790140e4a77a1ed0ab85510b045183e6270b80c023ecc50d681ba6ea2ffb26",
        receipt_canonical_body_sha256:
          "c6c0c5bbb42924017d20e837bc9916e69b8e25123447d46a3e1670e248294276",
        artifact_set_sha256:
          "2a66ee2ba7f13484c99e5582fa112a5edf51e62591c3a7b8f292b53625154929",
        report_sha256:
          "5a2a19c998a9f6b60079b614f0b77a8eb77d0896b428f55670a82f254ea85b59",
      },
    ],
  );
  assert.deepEqual(seal.convergence.partial_reasons, [
    "BLOCKING_UPSTREAM_RECORDS:151",
    "OPERATION_CONTRACT_COMPLETENESS_FAILED:12087/12148",
    "OPERATION_PARSE_RECONCILIATION_FAILED:12148/12185",
    "TERMINAL_API_STATE_COVERAGE_MISMATCH:11910/12061",
  ]);
  assert.match(seal.convergence.scope_statement, /does not mean nationwide/u);
  assert.equal(seal.audit_portable.sha256,
    "6bb794cd063000010b8fe5c2a9ef61c8f1a6fb49f0b4d6af491e4f54d8c59057");
  assert.equal(seal.audit_portable.byte_length, 172_172_927);
  assert.equal(seal.audit_portable.observation_count, 24_245);
  assert.deepEqual(seal.audit_portable.record_type_counts, {
    DATA_GO_KR_API_CONTRACT: 7_134,
    DATA_GO_KR_API_OPERATION: 12_184,
    DATA_GO_KR_API_LINK: 4_776,
    DATA_GO_KR_API_CONTRACT_BLOCKER: 151,
  });

  const reportPath = resolve(repositoryRoot, seal.convergence.report_path);
  assert.equal(fileSha256(reportPath), seal.convergence.report_file_sha256);
  for (const run of seal.convergence.selected_runs) {
    assert.equal(
      fileSha256(resolve(repositoryRoot, run.receipt_path)),
      run.receipt_file_sha256,
    );
    assert.equal(run.retained_observation_count, 32);
    assert.equal(run.retained_payload_aggregate_sha256,
      "185f0b5aadc2d48227813aee4bb7a11b00c6415d3a3a885c9b30c5e328320717");
    assert.equal(run.retained_observation_aggregate_sha256,
      "2196bb96603960cc8796adf67c0c8bcd95d7effc863a8af90c7f2e45b112a0a7");
  }
});

test("runtime projection pins all API, blocker, operation, and preservation totals", () => {
  const seal = dataGoApiContractCatalogRuntimeSeal;
  assert.deepEqual(seal.coverage.parent_kind_counts, {
    CONTRACT: 7_134,
    LINK: 4_776,
    BLOCKER: 151,
  });
  assert.equal(seal.coverage.api_count, 12_061);
  assert.equal(seal.coverage.terminal_api_count, 11_910);
  assert.equal(seal.coverage.blockers_with_attached_operations, 37);
  assert.equal(seal.coverage.operation_count, 12_184);
  assert.equal(seal.coverage.declared_contract_operation_count, 12_061);
  assert.equal(seal.coverage.blocker_attached_operation_count, 123);
  assert.equal(seal.coverage.complete_operation_count, 12_087);
  assert.equal(seal.coverage.incomplete_operation_count, 97);
  assert.equal(seal.coverage.operation_terminal_count, 12_061);
  assert.equal(seal.coverage.operation_nonterminal_count, 123);
  assert.deepEqual(seal.coverage.operation_preservation_mode_counts, {
    NONE: 12_061,
    PARTIAL_API_EVIDENCE: 87,
    DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION: 36,
  });
  assert.equal(seal.coverage.strict_normalization_error_operation_count, 36);
  assert.deepEqual(seal.coverage.contract_mode_counts, {
    LEGACY_OPERATION_FRAGMENTS: 2_818,
    INLINE_SWAGGER: 4_291,
    EXTERNAL_SWAGGER: 25,
  });
  assert.deepEqual(seal.coverage.operation_mode_counts, {
    LEGACY_OPERATION_FRAGMENTS: 4_773,
    INLINE_SWAGGER: 7_348,
    EXTERNAL_SWAGGER: 63,
  });
  assert.equal(seal.projection.sha256,
    "08c6a5ffdc54e5c0abda00b4175c75ebcf9710d91b1aa0537afcdb7e2ea7f27f");
  assert.equal(seal.projection.byte_length, 35_466_463);
  assert.equal(seal.projection.line_count, 12_061);
  assert.equal(seal.projection.max_line_bytes, 81_817);
  assert.equal(statSync(runtimeAssetPath).size, seal.projection.byte_length);
  assert.equal(fileSha256(runtimeAssetPath), seal.projection.sha256);
});

test("exporter rebuilds the immutable evidence twice with identical output", () => {
  const temporaryDirectory = mkdtempSync(
    resolve(tmpdir(), "data-go-contract-catalog-determinism-"),
  );
  try {
    const results: Array<Record<string, any>> = [];
    const seals: unknown[] = [];
    const assetHashes: string[] = [];
    for (const iteration of [1, 2]) {
      const sealPath = resolve(temporaryDirectory, `seal-${iteration}.json`);
      const assetPath = resolve(temporaryDirectory, `catalog-${iteration}.jsonl`);
      const output = execFileSync(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          "--import",
          "tsx",
          exporterPath,
        ],
        {
          cwd: repositoryRoot,
          encoding: "utf8",
          timeout: 120_000,
          maxBuffer: 1024 * 1024,
          env: {
            ...process.env,
            DATA_GO_API_CONTRACT_CATALOG_RUNTIME_SEAL_OUTPUT: sealPath,
            DATA_GO_API_CONTRACT_CATALOG_RUNTIME_ASSET_OUTPUT: assetPath,
          },
        },
      );
      results.push(JSON.parse(output) as Record<string, any>);
      seals.push(JSON.parse(readFileSync(sealPath, "utf8")));
      assetHashes.push(fileSha256(assetPath));
      assert.equal(statSync(assetPath).size, 35_466_463);
    }
    assert.deepEqual(results.map((result) => ({
      runtime_seal_payload_sha256: result.runtime_seal_payload_sha256,
      runtime_asset_sha256: result.runtime_asset_sha256,
      runtime_asset_byte_length: result.runtime_asset_byte_length,
      runtime_max_line_bytes: result.runtime_max_line_bytes,
      api_count: result.api_count,
      operation_count: result.operation_count,
      blocker_count: result.blocker_count,
      nationwide_complete: result.nationwide_complete,
    })), [
      {
        runtime_seal_payload_sha256:
          "198e2c0807531093cb6749314a859eb415dd2a6ccfbfaf3c84b932bfee9d761f",
        runtime_asset_sha256:
          "08c6a5ffdc54e5c0abda00b4175c75ebcf9710d91b1aa0537afcdb7e2ea7f27f",
        runtime_asset_byte_length: 35_466_463,
        runtime_max_line_bytes: 81_817,
        api_count: 12_061,
        operation_count: 12_184,
        blocker_count: 151,
        nationwide_complete: false,
      },
      {
        runtime_seal_payload_sha256:
          "198e2c0807531093cb6749314a859eb415dd2a6ccfbfaf3c84b932bfee9d761f",
        runtime_asset_sha256:
          "08c6a5ffdc54e5c0abda00b4175c75ebcf9710d91b1aa0537afcdb7e2ea7f27f",
        runtime_asset_byte_length: 35_466_463,
        runtime_max_line_bytes: 81_817,
        api_count: 12_061,
        operation_count: 12_184,
        blocker_count: 151,
        nationwide_complete: false,
      },
    ]);
    assert.deepEqual(seals[0], seals[1]);
    assert.deepEqual(
      seals[0],
      JSON.parse(readFileSync(runtimeSealPath, "utf8")),
    );
    assert.deepEqual(assetHashes, [
      dataGoApiContractCatalogRuntimeSeal.projection.sha256,
      dataGoApiContractCatalogRuntimeSeal.projection.sha256,
    ]);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("same-length runtime asset corruption fails closed", async () => {
  const temporaryDirectory = mkdtempSync(
    resolve(tmpdir(), "data-go-contract-catalog-corruption-"),
  );
  try {
    const corruptPath = resolve(temporaryDirectory, "catalog.jsonl");
    copyFileSync(runtimeAssetPath, corruptPath);
    const bytes = readFileSync(corruptPath);
    const marker = Buffer.from('"provider_code":"B551542"', "utf8");
    const markerOffset = bytes.indexOf(marker);
    assert.ok(markerOffset >= 0);
    const valueOffset = markerOffset + marker.indexOf(Buffer.from("B551542"));
    bytes[valueOffset] = "C".charCodeAt(0);
    writeFileSync(corruptPath, bytes);
    assert.equal(statSync(corruptPath).size, statSync(runtimeAssetPath).size);
    assert.notEqual(fileSha256(corruptPath), fileSha256(runtimeAssetPath));

    const adapter = createDataGoApiContractCatalogAdapter({
      assetUrl: pathToFileURL(corruptPath),
    });
    await assert.rejects(
      () => adapter.searchDatasets(
        { cursor: 0, limit: 1, includePackages: false },
        {} as any,
      ),
      sourceError("UPSTREAM_RESPONSE_INVALID"),
    );
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("legacy source MCP asset copier places the sealed catalog outside public dist", () => {
  const output = execFileSync(
    process.execPath,
    [
      resolve(repositoryRoot, "scripts/copy-source-mcp-assets.mjs"),
      "--output-root=dist-legacy",
    ],
    { cwd: repositoryRoot, encoding: "utf8", timeout: 120_000 },
  );
  assert.deepEqual(JSON.parse(output), {
    copied_from: "src/source-mcp/assets",
    copied_to: "dist-legacy/source-mcp/assets",
  });
  const copiedPath = resolve(
    repositoryRoot,
    "dist-legacy/source-mcp/assets/catalogs/data-go-kr-api-contract-catalog.jsonl",
  );
  assert.equal(statSync(copiedPath).size, 35_466_463);
  assert.equal(
    fileSha256(copiedPath),
    dataGoApiContractCatalogRuntimeSeal.projection.sha256,
  );
});
