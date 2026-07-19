import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { canonicalJson } from "../scripts/inventory/canonical-metadata-snapshot-lib.js";
import {
  createLegalRightsApprovalEnvelope,
  type TrustedLegalRightsApprovalKey,
} from "../scripts/inventory/legal-rights-approval-lib.js";
import {
  createLegalRightsApprovalTrustConfiguration,
  parseLegalRightsApprovalKeyring,
  type LegalRightsApprovalTrustConfiguration,
} from "../scripts/inventory/legal-rights-keyring-lib.js";

import {
  observationRightsDecisionSha256,
  rawLicenseSha256,
  resolveObservationRights as resolveObservationRightsUnchecked,
  sourceRightsPolicyDecisionSha256,
  type JsonValue,
  type LegalRightsBlocker,
  type LicenseCode,
  type PersonalDataStatus,
  type RedistributionScope,
  type RightsStatus,
  type ResolveObservationRightsInput,
} from "../scripts/inventory/legal-rights-lib.js";

const NOW = "2026-07-19T00:00:00.000Z";
const REVIEWED_AT = "2026-07-01T00:00:00.000Z";
const NEXT_REVIEW_AT = "2027-01-01T00:00:00.000Z";
const PAYLOAD_A = "a".repeat(64);
const PAYLOAD_B = "b".repeat(64);
const RAW_LICENSE = "공공저작물 : 출처표시 (제 1유형)";
const RAW_LICENSE_SHA256 = rawLicenseSha256(RAW_LICENSE);
const TERMS_ARTIFACT_ID = "terms-artifact";
const TERMS_ARTIFACT_BYTES = Buffer.from(
  "Official public metadata redistribution terms.",
  "utf8",
);
const TERMS_ARTIFACT_SHA256 = createHash("sha256")
  .update(TERMS_ARTIFACT_BYTES)
  .digest("hex");
const SELECTED_TEXT_SHA256 = TERMS_ARTIFACT_SHA256;
const APPROVAL_POLICY_VERSION = "kr-public-data-legal-policy-v1";
const TERMS_EVIDENCE = [
  {
    evidence_type: "OFFICIAL_RECORD_FIELD",
    official_url: "https://example.go.kr/terms",
    captured_at: REVIEWED_AT,
    artifact_id: TERMS_ARTIFACT_ID,
    artifact_sha256: TERMS_ARTIFACT_SHA256,
    selected_text_sha256: SELECTED_TEXT_SHA256,
    selection_byte_start: 0,
    selection_byte_end: TERMS_ARTIFACT_BYTES.byteLength,
  },
];

interface ReviewerKey {
  keyId: string;
  reviewerRef: string;
  reviewerRole: string;
  publicKey: KeyObject;
  privateKey: KeyObject;
}

function reviewerKey(
  suffix: string,
  reviewerRef: string,
  reviewerRole: string,
): ReviewerKey {
  const pair = generateKeyPairSync("ed25519");
  return {
    keyId: `resolution-key-${suffix}`,
    reviewerRef,
    reviewerRole,
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
  };
}

const REVIEWER_A = reviewerKey(
  "a",
  "reviewer:resolution-legal",
  "LEGAL_REVIEWER",
);
const REVIEWER_B = reviewerKey(
  "b",
  "reviewer:resolution-steward",
  "DATA_STEWARD",
);

function trustedReviewer(
  reviewer: ReviewerKey,
  overrides: Partial<TrustedLegalRightsApprovalKey> = {},
): TrustedLegalRightsApprovalKey {
  return {
    algorithm: "Ed25519",
    public_key: reviewer.publicKey,
    reviewer_ref: reviewer.reviewerRef,
    allowed_reviewer_roles: [reviewer.reviewerRole],
    status: "ACTIVE",
    valid_from: "2026-01-01T00:00:00.000Z",
    expires_at: "2027-01-01T00:00:00.000Z",
    revoked_at: null,
    ...overrides,
  };
}

function approvalTrust(
  overrides: Partial<Record<"a" | "b", TrustedLegalRightsApprovalKey>> = {},
): LegalRightsApprovalTrustConfiguration {
  return createLegalRightsApprovalTrustConfiguration({
    policyVersion: APPROVAL_POLICY_VERSION,
    requiredApprovals: 2,
    trustedKeys: {
      [REVIEWER_A.keyId]: overrides.a ?? trustedReviewer(REVIEWER_A),
      [REVIEWER_B.keyId]: overrides.b ?? trustedReviewer(REVIEWER_B),
    },
  });
}

const APPROVAL_TRUST = approvalTrust();

function approvalEnvelopes(decisionSha256: string) {
  return [
    createLegalRightsApprovalEnvelope({
      decisionSha256,
      reviewerRef: REVIEWER_A.reviewerRef,
      reviewerRole: REVIEWER_A.reviewerRole,
      approvedAt: "2026-07-02T00:00:00.000Z",
      keyId: REVIEWER_A.keyId,
      policyVersion: APPROVAL_POLICY_VERSION,
      privateKey: REVIEWER_A.privateKey,
    }),
    createLegalRightsApprovalEnvelope({
      decisionSha256,
      reviewerRef: REVIEWER_B.reviewerRef,
      reviewerRole: REVIEWER_B.reviewerRole,
      approvedAt: "2026-07-03T00:00:00.000Z",
      keyId: REVIEWER_B.keyId,
      policyVersion: APPROVAL_POLICY_VERSION,
      privateKey: REVIEWER_B.privateKey,
    }),
  ];
}

function insertDecisionApprovals(
  database: DatabaseSync,
  decisionSha256: string,
  count = 2,
): void {
  for (const envelope of approvalEnvelopes(decisionSha256).slice(0, count)) {
    const envelopeJson = canonicalJson(envelope);
    const envelopeSha256 = createHash("sha256")
      .update(envelopeJson, "utf8")
      .digest("hex");
    database.prepare(
      `INSERT OR IGNORE INTO legal_rights_approval (
        approval_id, decision_sha256, envelope_sha256, envelope_json, recorded_at
      ) VALUES (?, ?, ?, ?, ?)`,
    ).run(
      `approval:${envelopeSha256}`,
      decisionSha256,
      envelopeSha256,
      envelopeJson,
      NOW,
    );
  }
}

function resolveObservationRights(
  database: DatabaseSync,
  input: ResolveObservationRightsInput,
) {
  return resolveObservationRightsUnchecked(database, {
    ...input,
    approvalTrust: input.approvalTrust ?? APPROVAL_TRUST,
  });
}

interface Fixture {
  database: DatabaseSync;
  root: string;
}

interface PolicyOptions {
  policyId?: string;
  recordType?: string;
  rawLicenseHash?: string;
  rightsStatus?: RightsStatus;
  licenseCode?: LicenseCode;
  redistributionScope?: RedistributionScope;
  personalDataStatus?: PersonalDataStatus;
  obligations?: string[];
  termsEvidence?: unknown[];
  nextReviewAt?: string;
  aiTrainingOnly?: boolean;
  thirdPartyRightsStatus?: "UNKNOWN" | "NONE_EVIDENCED" | "PRESENT";
}

interface AssessmentOptions {
  payloadSha256?: string;
  rightsStatus?: RightsStatus;
  licenseCode?: LicenseCode;
  redistributionScope?: RedistributionScope;
  personalDataStatus?: PersonalDataStatus;
  thirdPartyRightsStatus?: "UNKNOWN" | "NONE_EVIDENCED" | "PRESENT";
  obligations?: string[];
  termsEvidence?: unknown[];
  nextReviewAt?: string;
  recommendationEligible?: boolean;
}

function fixture(t: TestContext): Fixture {
  const root = mkdtempSync(resolve(tmpdir(), "legal-rights-resolution-"));
  const database = new DatabaseSync(resolve(root, "fixture.sqlite3"));
  t.after(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  database.exec(readFileSync(resolve("inventory/schema.sql"), "utf8"));
  const termsArtifactPath = resolve(root, "terms-artifact.html");
  writeFileSync(termsArtifactPath, TERMS_ARTIFACT_BYTES);
  database.exec(`
    INSERT INTO census_epoch (
      epoch_id, cutoff_at, scope_policy_version, state, created_at
    ) VALUES (
      'epoch-1', '${NOW}', 'fixture-policy', 'OPEN', '${NOW}'
    );

    INSERT INTO source_registry (
      source_id, name, official_owner, base_url, authority_level,
      collector_type, review_state, enabled, discovered_from, notes
    ) VALUES (
      'source-1', '시험 공공데이터', '시험기관', 'https://example.go.kr/',
      'OWNER', 'PAGE', 'ENUMERATION_VERIFIED', 1, 'fixture', ''
    );

    INSERT INTO crawl_run (
      run_id, epoch_id, source_id, mode, collector_version, parser_version,
      started_at, finished_at, status
    ) VALUES (
      'run-1', 'epoch-1', 'source-1', 'FULL', 'fixture', 'fixture',
      '${NOW}', '${NOW}', 'COMPLETE'
    );
  `);
  database.prepare(`
    INSERT INTO raw_artifact (
      artifact_id, run_id, source_id, official_url, local_path, fetched_at,
      mime_type, byte_length, sha256
    ) VALUES (
      ?, 'run-1', 'source-1', 'https://example.go.kr/terms',
      ?, '${REVIEWED_AT}', 'text/html', ?, ?
    )
  `).run(
    TERMS_ARTIFACT_ID,
    termsArtifactPath,
    TERMS_ARTIFACT_BYTES.byteLength,
    TERMS_ARTIFACT_SHA256,
  );
  database.prepare(`
    UPDATE raw_artifact_governance
    SET artifact_class = 'LEGAL_ONLY', retention_class = 'EVIDENCE',
        access_scope = 'LEGAL_ONLY', pii_scan_status = 'PASS',
        secret_scan_status = 'PASS', redaction_status = 'NOT_REQUIRED',
        takedown_status = 'NONE', updated_at = '${NOW}'
    WHERE artifact_id = ?
  `).run(TERMS_ARTIFACT_ID);
  insertObservation(database, "observation-1", "DATASET", PAYLOAD_A);
  return { database, root };
}

function insertObservation(
  database: DatabaseSync,
  observationId: string,
  recordType: string,
  payloadSha256: string,
): void {
  database.prepare(`
    INSERT INTO source_observation (
      observation_id, source_id, external_id, record_type, title, description,
      classification, provider_code, provider_name, landing_url, payload_json,
      payload_sha256, active_in_source, first_seen_at, last_seen_at,
      first_run_id, last_run_id
    ) VALUES (
      ?, 'source-1', ?, ?, '시험 데이터', '', '', '', '시험기관',
      'https://example.go.kr/data', '{}', ?, 1, '${NOW}', '${NOW}',
      'run-1', 'run-1'
    )
  `).run(observationId, observationId, recordType, payloadSha256);
}

function rehashSourcePolicy(database: DatabaseSync, policyId: string): void {
  const row = database.prepare(
    `SELECT policy_id, source_id, record_type, raw_license_sha256,
            rights_status, license_code, redistribution_scope,
            personal_data_status, commercial_use_allowed,
            modification_allowed, attribution_required, ai_training_only,
            third_party_rights_status, obligations_json, terms_evidence_json,
            assessment_basis, reviewed_at, next_review_at, enabled
     FROM source_rights_policy WHERE policy_id = ?`,
  ).get(policyId) as Record<string, unknown>;
  const digest = sourceRightsPolicyDecisionSha256({
    policy_id: String(row.policy_id),
    source_id: String(row.source_id),
    record_type: String(row.record_type),
    raw_license_sha256: String(row.raw_license_sha256),
    rights_status: row.rights_status as RightsStatus,
    license_code: row.license_code as LicenseCode,
    redistribution_scope: row.redistribution_scope as RedistributionScope,
    personal_data_status: row.personal_data_status as PersonalDataStatus,
    commercial_use_allowed: row.commercial_use_allowed as number | null,
    modification_allowed: row.modification_allowed as number | null,
    attribution_required: Number(row.attribution_required),
    ai_training_only: Number(row.ai_training_only),
    third_party_rights_status: row.third_party_rights_status as
      | "UNKNOWN"
      | "NONE_EVIDENCED"
      | "PRESENT",
    obligations: JSON.parse(String(row.obligations_json)) as string[],
    terms_evidence: JSON.parse(String(row.terms_evidence_json)) as JsonValue[],
    assessment_basis: String(row.assessment_basis),
    reviewed_at: String(row.reviewed_at),
    next_review_at: String(row.next_review_at),
    enabled: Number(row.enabled),
  });
  database.prepare(
    "UPDATE source_rights_policy SET decision_sha256 = ? WHERE policy_id = ?",
  ).run(digest, policyId);
}

function rehashObservationAssessment(
  database: DatabaseSync,
  payloadSha256: string,
): void {
  const row = database.prepare(
    `SELECT observation_id, assessed_payload_sha256, policy_id,
            rights_status, license_code, redistribution_scope,
            personal_data_status, third_party_rights_status,
            obligations_json, terms_evidence_json, assessment_basis,
            reviewed_at, next_review_at, recommendation_eligible
     FROM observation_rights_assessment
     WHERE observation_id = 'observation-1' AND assessed_payload_sha256 = ?`,
  ).get(payloadSha256) as Record<string, unknown>;
  const digest = observationRightsDecisionSha256({
    observation_id: String(row.observation_id),
    assessed_payload_sha256: String(row.assessed_payload_sha256),
    policy_id: row.policy_id === null ? null : String(row.policy_id),
    rights_status: row.rights_status as RightsStatus,
    license_code: row.license_code as LicenseCode,
    redistribution_scope: row.redistribution_scope as RedistributionScope,
    personal_data_status: row.personal_data_status as PersonalDataStatus,
    third_party_rights_status: row.third_party_rights_status as
      | "UNKNOWN"
      | "NONE_EVIDENCED"
      | "PRESENT",
    obligations: JSON.parse(String(row.obligations_json)) as string[],
    terms_evidence: JSON.parse(String(row.terms_evidence_json)) as JsonValue[],
    assessment_basis: String(row.assessment_basis),
    reviewed_at: String(row.reviewed_at),
    next_review_at: String(row.next_review_at),
    recommendation_eligible: Number(row.recommendation_eligible) === 1,
  });
  database.prepare(
    `UPDATE observation_rights_assessment SET decision_sha256 = ?
     WHERE observation_id = 'observation-1' AND assessed_payload_sha256 = ?`,
  ).run(digest, payloadSha256);
}

function insertPolicy(database: DatabaseSync, options: PolicyOptions = {}): void {
  const policyId = options.policyId ?? "policy-1";
  database.prepare(`
    INSERT INTO source_rights_policy (
      policy_id, source_id, record_type, raw_license_sha256, rights_status,
      license_code, redistribution_scope, personal_data_status,
      commercial_use_allowed, modification_allowed, attribution_required,
      ai_training_only, third_party_rights_status, obligations_json,
      terms_evidence_json, assessment_basis, reviewed_at, next_review_at,
      decision_sha256, enabled
    ) VALUES (?, 'source-1', ?, ?, ?, ?, ?, ?, 1, 1, 1, ?, ?, ?, ?,
              'FIXTURE_SOURCE_POLICY', '${REVIEWED_AT}', ?, ?, 1)
  `).run(
    policyId,
    options.recordType ?? "DATASET",
    options.rawLicenseHash ?? RAW_LICENSE_SHA256,
    options.rightsStatus ?? "VERIFIED_OPEN",
    options.licenseCode ?? "KOGL_1",
    options.redistributionScope ?? "METADATA_AND_SCHEMA",
    options.personalDataStatus ?? "NONE_EVIDENCED",
    options.aiTrainingOnly ? 1 : 0,
    options.thirdPartyRightsStatus ?? "NONE_EVIDENCED",
    JSON.stringify(options.obligations ?? ["출처 표시"]),
    JSON.stringify(options.termsEvidence ?? TERMS_EVIDENCE),
    options.nextReviewAt ?? NEXT_REVIEW_AT,
    rawLicenseSha256(`decision:${policyId}`),
  );
  rehashSourcePolicy(database, policyId);
  const decision = database.prepare(
    "SELECT decision_sha256 FROM source_rights_policy WHERE policy_id = ?",
  ).get(policyId) as { decision_sha256: string };
  insertDecisionApprovals(database, decision.decision_sha256);
}

function insertAssessment(
  database: DatabaseSync,
  options: AssessmentOptions = {},
): void {
  const payloadSha256 = options.payloadSha256 ?? PAYLOAD_A;
  database.prepare(`
    INSERT INTO observation_rights_assessment (
      observation_id, assessed_payload_sha256, policy_id, rights_status,
      license_code, redistribution_scope, personal_data_status,
      third_party_rights_status, obligations_json, terms_evidence_json,
      assessment_basis, reviewed_at,
      next_review_at, decision_sha256, recommendation_eligible
    ) VALUES (
      'observation-1', ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'FIXTURE_OVERRIDE',
      '${REVIEWED_AT}', ?, ?, ?
    )
  `).run(
    payloadSha256,
    options.rightsStatus ?? "VERIFIED_OPEN",
    options.licenseCode ?? "KOGL_1",
    options.redistributionScope ?? "METADATA_AND_SCHEMA",
    options.personalDataStatus ?? "NONE_EVIDENCED",
    options.thirdPartyRightsStatus ?? "NONE_EVIDENCED",
    JSON.stringify(options.obligations ?? ["출처 표시"]),
    JSON.stringify(options.termsEvidence ?? TERMS_EVIDENCE),
    options.nextReviewAt ?? NEXT_REVIEW_AT,
    rawLicenseSha256(`assessment:${payloadSha256}:${options.personalDataStatus ?? "NONE"}`),
    options.recommendationEligible === false ? 0 : 1,
  );
  rehashObservationAssessment(database, payloadSha256);
  const decision = database.prepare(
    `SELECT decision_sha256 FROM observation_rights_assessment
     WHERE observation_id = 'observation-1' AND assessed_payload_sha256 = ?`,
  ).get(payloadSha256) as { decision_sha256: string };
  insertDecisionApprovals(database, decision.decision_sha256);
}

test("권리 근거가 없으면 UNKNOWN/NOT_STATED로 fail closed한다", (t) => {
  const { database } = fixture(t);
  const result = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(result.resolution_source, "NOT_STATED");
  assert.equal(result.assessment_basis, "NOT_STATED");
  assert.equal(result.rights_status, "UNKNOWN");
  assert.equal(result.license_code, "UNKNOWN");
  assert.equal(result.recommendation_eligible, false);
  assert.deepEqual(result.blockers, ["RIGHTS_NOT_STATED", "RAW_LICENSE_NOT_STATED"]);
});

test("source policy는 source, record type, raw license hash가 모두 정확할 때만 적용된다", (t) => {
  const { database } = fixture(t);
  insertPolicy(database, {
    rightsStatus: "VERIFIED_CONDITIONAL",
    licenseCode: "KOGL_2",
    redistributionScope: "METADATA_ONLY",
    obligations: ["출처 표시", "비상업적 이용"],
  });

  const matched = resolveObservationRights(database, {
    observationId: "observation-1",
    rawLicenseSha256: RAW_LICENSE_SHA256,
    now: NOW,
  });
  assert.equal(matched.resolution_source, "SOURCE_POLICY");
  assert.equal(matched.rights_status, "VERIFIED_CONDITIONAL");
  assert.deepEqual(matched.obligations, ["출처 표시", "비상업적 이용"]);
  assert.equal(matched.recommendation_eligible, true);
  assert.deepEqual(matched.blockers, []);

  const wrongLicense = resolveObservationRights(database, {
    observationId: "observation-1",
    rawLicenseSha256: rawLicenseSha256("다른 이용조건"),
    now: NOW,
  });
  assert.equal(wrongLicense.rights_status, "UNKNOWN");
  assert.deepEqual(wrongLicense.blockers, ["SOURCE_POLICY_NOT_STATED"]);

  insertObservation(database, "observation-2", "ACCESS_UNIT", PAYLOAD_A);
  const wrongType = resolveObservationRights(database, {
    observationId: "observation-2",
    rawLicenseSha256: RAW_LICENSE_SHA256,
    now: NOW,
  });
  assert.equal(wrongType.rights_status, "UNKNOWN");
  assert.deepEqual(wrongType.blockers, ["SOURCE_POLICY_NOT_STATED"]);
});

test("현재 payload의 observation override가 source policy보다 우선한다", (t) => {
  const { database } = fixture(t);
  insertPolicy(database);
  insertAssessment(database, {
    rightsStatus: "RESTRICTED",
    licenseCode: "CUSTOM",
    redistributionScope: "NONE",
    personalDataStatus: "NONE_EVIDENCED",
    obligations: ["제공기관 사전 승인"],
  });

  const result = resolveObservationRights(database, {
    observationId: "observation-1",
    rawLicenseSha256: RAW_LICENSE_SHA256,
    now: NOW,
  });
  assert.equal(result.resolution_source, "OBSERVATION_OVERRIDE");
  assert.equal(result.rights_status, "RESTRICTED");
  assert.deepEqual(result.obligations, ["제공기관 사전 승인"]);
  assert.equal(result.recommendation_eligible, false);
  assert.ok(result.blockers.includes("RIGHTS_STATUS_NOT_ELIGIBLE"));
});

test("payload가 변경되면 이전 override를 무효화하고 source policy로 재승격하지 않는다", (t) => {
  const { database } = fixture(t);
  insertPolicy(database);
  insertAssessment(database, { payloadSha256: PAYLOAD_A });
  database.prepare(
    "UPDATE source_observation SET payload_sha256 = ? WHERE observation_id = 'observation-1'",
  ).run(PAYLOAD_B);

  const result = resolveObservationRights(database, {
    observationId: "observation-1",
    rawLicenseSha256: RAW_LICENSE_SHA256,
    now: NOW,
  });
  assert.equal(result.resolution_source, "NOT_STATED");
  assert.equal(result.rights_status, "UNKNOWN");
  assert.equal(result.recommendation_eligible, false);
  assert.deepEqual(result.blockers, ["OBSERVATION_ASSESSMENT_PAYLOAD_MISMATCH"]);
});

test("next_review_at이 지난 observation 평가와 source policy는 모두 무효다", (t) => {
  const observationFixture = fixture(t);
  insertAssessment(observationFixture.database, {
    nextReviewAt: "2026-07-18T23:59:59.000Z",
  });
  const staleAssessment = resolveObservationRights(observationFixture.database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(staleAssessment.rights_status, "UNKNOWN");
  assert.deepEqual(staleAssessment.blockers, ["OBSERVATION_ASSESSMENT_STALE"]);

  const policyFixture = fixture(t);
  insertPolicy(policyFixture.database, {
    nextReviewAt: "2026-07-18T23:59:59.000Z",
  });
  const stalePolicy = resolveObservationRights(policyFixture.database, {
    observationId: "observation-1",
    rawLicenseSha256: RAW_LICENSE_SHA256,
    now: NOW,
  });
  assert.equal(stalePolicy.rights_status, "UNKNOWN");
  assert.deepEqual(stalePolicy.blockers, ["SOURCE_POLICY_STALE"]);
});

test("활성 suppression과 raw artifact takedown은 유효한 override보다 우선한다", (t) => {
  const { database } = fixture(t);
  insertAssessment(database);
  database.exec(`
    INSERT INTO legal_suppression (
      suppression_id, target_type, source_id, action, reason, effective_at,
      active, created_at, updated_at
    ) VALUES (
      'suppress-source', 'SOURCE', 'source-1', 'SUPPRESS_PUBLIC',
      'fixture takedown', '2026-07-18T00:00:00.000Z', 1, '${NOW}', '${NOW}'
    );
  `);
  const suppressed = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(suppressed.resolution_source, "SUPPRESSION");
  assert.equal(suppressed.rights_status, "WITHDRAWN");
  assert.equal(suppressed.redistribution_scope, "NONE");
  assert.deepEqual(suppressed.suppression_ids, ["suppress-source"]);

  database.exec(`
    UPDATE legal_suppression SET active = 0 WHERE suppression_id = 'suppress-source';
    INSERT INTO raw_artifact (
      artifact_id, run_id, source_id, official_url, local_path, fetched_at,
      mime_type, byte_length, sha256
    ) VALUES (
      'artifact-1', 'run-1', 'source-1', 'https://example.go.kr/terms',
      'inventory/raw/terms.html', '${NOW}', 'text/html', 1, '${"f".repeat(64)}'
    );
    UPDATE raw_artifact_governance
    SET takedown_status = 'REQUESTED', updated_at = '${NOW}'
    WHERE artifact_id = 'artifact-1';
  `);
  const takedown = resolveObservationRights(database, {
    observationId: "observation-1",
    artifactIds: ["artifact-1"],
    now: NOW,
  });
  assert.equal(takedown.resolution_source, "SUPPRESSION");
  assert.equal(takedown.recommendation_eligible, false);
  assert.deepEqual(takedown.blockers, ["RAW_ARTIFACT_TAKEDOWN_ACTIVE"]);
  assert.deepEqual(takedown.suppression_ids, ["artifact:artifact-1"]);

  const sourceWideFallback = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(sourceWideFallback.resolution_source, "SUPPRESSION");
  assert.deepEqual(sourceWideFallback.blockers, ["RAW_ARTIFACT_TAKEDOWN_ACTIVE"]);
  assert.deepEqual(sourceWideFallback.suppression_ids, ["artifact:artifact-1"]);
});

test("PII UNKNOWN, POTENTIAL, PRESENT는 recommendation eligibility를 차단한다", (t) => {
  const { database } = fixture(t);
  for (const status of ["UNKNOWN", "POTENTIAL", "PRESENT"] as const) {
    database.prepare(
      "DELETE FROM observation_rights_assessment WHERE observation_id = 'observation-1'",
    ).run();
    insertAssessment(database, { personalDataStatus: status });
    const result = resolveObservationRights(database, {
      observationId: "observation-1",
      now: NOW,
    });
    assert.equal(result.resolution_source, "OBSERVATION_OVERRIDE", status);
    assert.equal(result.personal_data_status, status);
    assert.equal(result.recommendation_eligible, false, status);
    assert.ok(result.blockers.includes("PERSONAL_DATA_STATUS_BLOCKED"), status);
  }
});

test("observation override도 제3자 권리 없음이 명시되지 않으면 추천하지 않는다", (t) => {
  for (const status of ["UNKNOWN", "PRESENT"] as const) {
    const { database } = fixture(t);
    insertAssessment(database, { thirdPartyRightsStatus: status });
    const result = resolveObservationRights(database, {
      observationId: "observation-1",
      now: NOW,
    });
    assert.equal(result.third_party_rights_status, status);
    assert.equal(result.recommendation_eligible, false);
    assert.ok(result.blockers.includes("SOURCE_POLICY_THIRD_PARTY_RIGHTS_BLOCKED"));
  }
});

test("recommendable evidence는 HTTPS·수집시각·artifact·선택문 해시를 모두 요구한다", (t) => {
  const { database } = fixture(t);
  const valid = TERMS_EVIDENCE[0]!;
  const cases: Array<[unknown, LegalRightsBlocker]> = [
    [
      { ...valid, official_url: "http://example.go.kr/terms" },
      "TERMS_EVIDENCE_OFFICIAL_URL_INVALID",
    ],
    [
      { ...valid, captured_at: "not-a-date" },
      "TERMS_EVIDENCE_CAPTURED_AT_INVALID",
    ],
    [
      { ...valid, captured_at: "2026-07-20T00:00:00.000Z" },
      "TERMS_EVIDENCE_CAPTURED_AT_FUTURE",
    ],
    [
      { ...valid, artifact_id: undefined },
      "TERMS_EVIDENCE_ARTIFACT_ID_MISSING",
    ],
    [
      { ...valid, artifact_sha256: "ABC" },
      "TERMS_EVIDENCE_ARTIFACT_SHA256_INVALID",
    ],
    [
      { ...valid, selected_text_sha256: "ABC" },
      "TERMS_EVIDENCE_SELECTED_TEXT_SHA256_INVALID",
    ],
    [
      { ...valid, selected_text_sha256: "e".repeat(64) },
      "TERMS_EVIDENCE_SELECTED_TEXT_SHA256_MISMATCH",
    ],
    [
      { ...valid, selection_byte_end: TERMS_ARTIFACT_BYTES.byteLength + 1 },
      "TERMS_EVIDENCE_SELECTION_RANGE_INVALID",
    ],
    [
      { ...valid, official_url: "https://other.example.go.kr/terms" },
      "TERMS_EVIDENCE_OFFICIAL_URL_MISMATCH",
    ],
    [
      { ...valid, captured_at: "2026-06-30T00:00:00.000Z" },
      "TERMS_EVIDENCE_CAPTURED_AT_MISMATCH",
    ],
  ];
  for (const [evidence, blocker] of cases) {
    database.prepare(
      "DELETE FROM observation_rights_assessment WHERE observation_id = 'observation-1'",
    ).run();
    insertAssessment(database, { termsEvidence: [evidence] });
    const result = resolveObservationRights(database, {
      observationId: "observation-1",
      now: NOW,
    });
    assert.equal(result.recommendation_eligible, false, blocker);
    assert.ok(result.blockers.includes(blocker), blocker);
  }
});

test("evidence artifact 해시는 raw_artifact.sha256와 정확히 일치해야 한다", (t) => {
  const { database } = fixture(t);
  insertAssessment(database, {
    termsEvidence: [
      { ...TERMS_EVIDENCE[0]!, artifact_sha256: "e".repeat(64) },
    ],
  });
  const result = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(result.recommendation_eligible, false);
  assert.ok(result.blockers.includes("TERMS_EVIDENCE_ARTIFACT_SHA256_MISMATCH"));
});

test("evidence artifact governance scan·redaction이 준비되지 않으면 추천하지 않는다", (t) => {
  const { database } = fixture(t);
  insertAssessment(database);
  database.prepare(`
    UPDATE raw_artifact_governance
    SET pii_scan_status = 'PENDING'
    WHERE artifact_id = ?
  `).run(TERMS_ARTIFACT_ID);
  const pendingScan = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(pendingScan.recommendation_eligible, false);
  assert.ok(pendingScan.blockers.includes("TERMS_EVIDENCE_ARTIFACT_SCAN_NOT_READY"));

  database.prepare(`
    UPDATE raw_artifact_governance
    SET pii_scan_status = 'REDACTED', secret_scan_status = 'PASS',
        redaction_status = 'PENDING'
    WHERE artifact_id = ?
  `).run(TERMS_ARTIFACT_ID);
  const pendingRedaction = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(pendingRedaction.recommendation_eligible, false);
  assert.ok(
    pendingRedaction.blockers.includes("TERMS_EVIDENCE_ARTIFACT_REDACTION_NOT_READY"),
  );

  database.prepare(
    "DELETE FROM raw_artifact_governance WHERE artifact_id = ?",
  ).run(TERMS_ARTIFACT_ID);
  const missingGovernance = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(missingGovernance.recommendation_eligible, false);
  assert.ok(
    missingGovernance.blockers.includes("TERMS_EVIDENCE_ARTIFACT_GOVERNANCE_MISSING"),
  );
});

test("decision digest와 결합되지 않은 권리 필드 변경은 fail closed한다", (t) => {
  const { database } = fixture(t);
  insertAssessment(database);
  database.prepare(
    `UPDATE observation_rights_assessment
     SET redistribution_scope = 'DATA_AND_DERIVATIVES'
     WHERE observation_id = 'observation-1'`,
  ).run();

  const result = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(result.rights_status, "UNKNOWN");
  assert.equal(result.recommendation_eligible, false);
  assert.deepEqual(result.blockers, ["OBSERVATION_ASSESSMENT_INVALID"]);
});

test("evidence 파일 bytes가 원장과 달라지면 선택문과 artifact 검증이 실패한다", (t) => {
  const { database, root } = fixture(t);
  insertAssessment(database);
  writeFileSync(
    resolve(root, "terms-artifact.html"),
    Buffer.alloc(TERMS_ARTIFACT_BYTES.byteLength, 0x58),
  );

  const result = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(result.recommendation_eligible, false);
  assert.ok(
    result.blockers.includes("TERMS_EVIDENCE_ARTIFACT_FILE_SHA256_MISMATCH"),
  );
  assert.ok(
    result.blockers.includes("TERMS_EVIDENCE_SELECTED_TEXT_SHA256_MISMATCH"),
  );
});

test("recommendation requires two stored signatures verified by an external keyring", (t) => {
  const { database } = fixture(t);
  insertAssessment(database);
  const decision = database.prepare(
    `SELECT decision_sha256 FROM observation_rights_assessment
     WHERE observation_id = 'observation-1'`,
  ).get() as { decision_sha256: string };

  const approved = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(approved.recommendation_eligible, true);
  assert.equal(approved.approval_verified, true);
  assert.equal(approved.independent_approval_count, 2);
  assert.equal(approved.required_approval_count, 2);
  assert.equal(approved.approval_keyring_sha256, APPROVAL_TRUST.keyringSha256);
  assert.match(approved.approval_set_sha256 ?? "", /^[a-f0-9]{64}$/u);

  database.prepare(
    "DELETE FROM legal_rights_approval WHERE decision_sha256 = ?",
  ).run(decision.decision_sha256);
  const noExternalTrust = resolveObservationRightsUnchecked(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(noExternalTrust.recommendation_eligible, false);
  assert.deepEqual(noExternalTrust.blockers, [
    "RIGHTS_APPROVAL_CONFIGURATION_MISSING",
  ]);

  const noApprovals = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(noApprovals.recommendation_eligible, false);
  assert.ok(noApprovals.blockers.includes("INSUFFICIENT_INDEPENDENT_APPROVALS"));

  insertDecisionApprovals(database, decision.decision_sha256, 1);
  const oneApproval = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(oneApproval.approval_verified, false);
  assert.equal(oneApproval.independent_approval_count, 1);
  assert.ok(oneApproval.blockers.includes("INSUFFICIENT_INDEPENDENT_APPROVALS"));

  insertDecisionApprovals(database, decision.decision_sha256, 2);
  const afterSecondApproval = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(afterSecondApproval.recommendation_eligible, true);
  assert.equal(afterSecondApproval.approval_verified, true);

  const stored = database.prepare(
    `SELECT approval_id, envelope_json FROM legal_rights_approval
     WHERE decision_sha256 = ? ORDER BY approval_id LIMIT 1`,
  ).get(decision.decision_sha256) as {
    approval_id: string;
    envelope_json: string;
  };
  database.prepare(
    "UPDATE legal_rights_approval SET envelope_sha256 = ? WHERE approval_id = ?",
  ).run("f".repeat(64), stored.approval_id);
  const tamperedStorage = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(tamperedStorage.recommendation_eligible, false);
  assert.ok(tamperedStorage.blockers.includes("RIGHTS_APPROVAL_STORAGE_INVALID"));
  database.prepare(
    "UPDATE legal_rights_approval SET envelope_sha256 = ? WHERE approval_id = ?",
  ).run(
    createHash("sha256").update(stored.envelope_json, "utf8").digest("hex"),
    stored.approval_id,
  );

  database.prepare(
    "UPDATE legal_rights_approval SET recorded_at = ? WHERE approval_id = ?",
  ).run("2026-07-01T12:00:00.000Z", stored.approval_id);
  const impossibleStorageTime = resolveObservationRights(database, {
    observationId: "observation-1",
    now: NOW,
  });
  assert.equal(impossibleStorageTime.recommendation_eligible, false);
  assert.ok(
    impossibleStorageTime.blockers.includes("RIGHTS_APPROVAL_STORAGE_INVALID"),
  );
  database.prepare(
    "UPDATE legal_rights_approval SET recorded_at = ? WHERE approval_id = ?",
  ).run(NOW, stored.approval_id);

  const revokedTrust = approvalTrust({
    b: trustedReviewer(REVIEWER_B, {
      status: "REVOKED",
      revoked_at: "2026-07-10T00:00:00.000Z",
    }),
  });
  const revoked = resolveObservationRightsUnchecked(database, {
    observationId: "observation-1",
    now: NOW,
    approvalTrust: revokedTrust,
  });
  assert.equal(revoked.recommendation_eligible, false);
  assert.ok(revoked.blockers.includes("APPROVAL_TRUSTED_KEY_REVOKED"));
  assert.ok(revoked.blockers.includes("INSUFFICIENT_INDEPENDENT_APPROVALS"));

  const beforeSecondSignature = resolveObservationRights(database, {
    observationId: "observation-1",
    now: "2026-07-02T12:00:00.000Z",
  });
  assert.equal(beforeSecondSignature.recommendation_eligible, false);
  assert.ok(beforeSecondSignature.blockers.includes("APPROVAL_AFTER_EVALUATION"));
});

test("external approval keyring accepts public Ed25519 material only", () => {
  const keyEntry = (reviewer: ReviewerKey) => ({
    key_id: reviewer.keyId,
    algorithm: "Ed25519",
    public_key_spki_base64: Buffer.from(
      reviewer.publicKey.export({ format: "der", type: "spki" }),
    ).toString("base64"),
    reviewer_ref: reviewer.reviewerRef,
    allowed_reviewer_roles: [reviewer.reviewerRole],
    status: "ACTIVE",
    valid_from: "2026-01-01T00:00:00.000Z",
    expires_at: "2027-01-01T00:00:00.000Z",
    revoked_at: null,
  });
  const document = {
    version: "legal-rights-approval-keyring-v1",
    policy_version: APPROVAL_POLICY_VERSION,
    required_independent_approvals: 2,
    keys: [keyEntry(REVIEWER_A), keyEntry(REVIEWER_B)],
  };
  const parsed = parseLegalRightsApprovalKeyring(document);
  assert.equal(parsed.keyringSha256, APPROVAL_TRUST.keyringSha256);
  assert.deepEqual(Object.keys(parsed.trustedKeys), [
    REVIEWER_A.keyId,
    REVIEWER_B.keyId,
  ]);
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed.trustedKeys), true);

  const withPrivateMaterial = structuredClone(document) as Record<string, unknown>;
  const keys = withPrivateMaterial.keys as Array<Record<string, unknown>>;
  keys[0]!.private_key_pem = "DO_NOT_ACCEPT";
  assert.throws(
    () => parseLegalRightsApprovalKeyring(withPrivateMaterial),
    /entry is invalid/u,
  );
  assert.throws(
    () => parseLegalRightsApprovalKeyring({
      ...document,
      required_independent_approvals: 1,
    }),
    /at least two independent approvals/u,
  );
  const duplicateKeyMaterial = structuredClone(document);
  duplicateKeyMaterial.keys[1]!.public_key_spki_base64 =
    duplicateKeyMaterial.keys[0]!.public_key_spki_base64;
  assert.throws(
    () => parseLegalRightsApprovalKeyring(duplicateKeyMaterial),
    /public key material must be unique/u,
  );
});
