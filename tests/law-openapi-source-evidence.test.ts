import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";

import {
  buildLawOpenApiSourceEvidence,
  generateLawOpenApiSourceEvidence,
  type GeneratedLawOpenApiSourceEvidence,
} from "../scripts/inventory/export-law-openapi-source-evidence.js";
import { repositoryRoot } from "../scripts/inventory/db.js";

const artifactPath = resolve(
  repositoryRoot,
  "src/source-mcp/generated/law-openapi-source-evidence.json",
);

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function readArtifact(): GeneratedLawOpenApiSourceEvidence {
  return JSON.parse(
    readFileSync(artifactPath, "utf8"),
  ) as GeneratedLawOpenApiSourceEvidence;
}

test("LAW OPEN API evidence is content-addressed and embeds exactly one guide without count reconciliation", () => {
  const artifact = readArtifact();
  const { generated_payload_sha256: generatedHash, ...payload } = artifact;
  assert.equal(generatedHash, sha256(JSON.stringify(payload)));
  assert.equal(artifact.contract_version, "law-openapi-source-evidence-v1");
  assert.equal(artifact.official_source_id, "law-openapi");
  assert.equal(
    artifact.credential_environment_variable,
    "LAW_OPEN_API_OC",
  );
  assert.deepEqual(artifact.runtime_readiness, {
    search_current_laws_by_name:
      "READY_OFFICIAL_SAMPLE_SUCCESS_RAW_JSON",
  });
  assert.deepEqual(
    {
      status: artifact.coverage.status,
      embedded: artifact.coverage.embedded_guide_entry_count,
      reported: artifact.coverage.observed_catalog_reported_count,
      dom: artifact.coverage.observed_catalog_dom_guide_document_count,
      unique: artifact.coverage.observed_catalog_unique_html_name_count,
      allClaimed:
        artifact.coverage.all_guide_documents_or_schema_variants_claimed,
      normalized: artifact.coverage.normalized_response_schema_claimed,
    },
    {
      status: "PARTIAL",
      embedded: 1,
      reported: 191,
      dom: 195,
      unique: 195,
      allClaimed: false,
      normalized: false,
    },
  );
  assert.match(artifact.coverage.scope_statement, /only the hash-sealed/u);
  assert.match(artifact.coverage.scope_statement, /does not claim all 191/u);
  assert.equal(artifact.provenance.credential_mode, "OFFICIAL_SAMPLE");
  assert.equal(artifact.provenance.user_credential_success_fixture, false);
  assert.equal(artifact.provenance.credential_persisted, false);
});

test("only current-law name search is callable and its raw response conflict remains explicit", () => {
  const artifact = readArtifact();
  assert.equal(artifact.operations.length, 1);
  const operation = artifact.operations[0];
  assert.ok(operation);
  assert.deepEqual(
    {
      id: operation.operation_id,
      callable: operation.callable,
      method: operation.method,
      origin: operation.origin,
      path: operation.path,
      credential: operation.credential_query_parameter,
      fixed: operation.fixed_query,
      required: operation.required_query_parameters,
      optional: operation.optional_query_parameters,
    },
    {
      id: "search_current_laws_by_name",
      callable: true,
      method: "GET",
      origin: "https://www.law.go.kr",
      path: "/DRF/lawSearch.do",
      credential: "OC",
      fixed: { target: "law", type: "JSON", search: "1" },
      required: ["OC", "query"],
      optional: ["display", "page"],
    },
  );
  assert.equal(operation.constraints.raw_json_passthrough_only, true);
  assert.equal(operation.constraints.normalized_law_row_schema, false);
  assert.equal(operation.evidence.official_sample_success_fixture, true);
  assert.equal(operation.evidence.user_credential_success_fixture, false);
  assert.deepEqual(operation.evidence.sample, {
    http_status: 200,
    content_type: "application/json;charset=UTF-8",
    result_code: "00",
    result_message: "success",
    target: "law",
    page: 1,
    returned_rows: 3,
    reported_total: 5596,
    observed_envelope_fields: [
      "law",
      "numOfRows",
      "page",
      "resultCode",
      "resultMsg",
      "section",
      "target",
      "totalCnt",
      "키워드",
    ],
    observed_row_fields: [
      "id",
      "공동부령정보",
      "공포번호",
      "공포일자",
      "법령ID",
      "법령구분명",
      "법령명한글",
      "법령상세링크",
      "법령약칭명",
      "법령일련번호",
      "소관부처명",
      "소관부처코드",
      "시행일자",
      "자법타법여부",
      "제개정구분명",
      "현행연혁코드",
    ],
  });

  const guide = artifact.guide_entries[0];
  assert.ok(guide);
  assert.equal(guide.dataset_id, "guide:lsNwListGuide");
  assert.equal(guide.target, "law");
  assert.equal(
    guide.response_field_normalization_status,
    "RAW_ONLY_GUIDE_AND_FIXTURE_DIFFER",
  );
  assert.equal(
    guide.official_response_fields_verbatim.filter(
      (field) => field.name === "공포번호",
    ).length,
    2,
  );
  assert.ok(
    guide.official_response_fields_verbatim.some(
      (field) => field.name === "공동부령구분",
    ),
  );
  assert.ok(guide.observed_json_row_fields.includes("공동부령정보"));
  assert.equal(guide.observed_json_row_fields.includes("공동부령구분"), false);
});

test("LAW OPEN API exporter deterministically rebuilds the checked-in narrow artifact", () => {
  assert.deepEqual(
    buildLawOpenApiSourceEvidence({ root: repositoryRoot }),
    readArtifact(),
  );
});

test("LAW OPEN API exporter atomically writes the same artifact", () => {
  const temporaryDirectory = mkdtempSync(
    resolve(tmpdir(), "law-openapi-source-evidence-test-"),
  );
  try {
    const outputPath = resolve(
      temporaryDirectory,
      "law-openapi-source-evidence.json",
    );
    const result = generateLawOpenApiSourceEvidence({ outputPath });
    assert.equal(
      result.generated_payload_sha256,
      readArtifact().generated_payload_sha256,
    );
    assert.equal(result.embedded_guide_entry_count, 1);
    assert.equal(result.callable_operation_count, 1);
    assert.deepEqual(
      JSON.parse(readFileSync(outputPath, "utf8")),
      readArtifact(),
    );
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});
