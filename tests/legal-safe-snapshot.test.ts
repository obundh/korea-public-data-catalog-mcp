import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
} from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  SNAPSHOT_VERSION,
  canonicalMetadataRecordsForObservation,
  canonicalJson,
  type CanonicalSnapshotManifest,
} from "../scripts/inventory/canonical-metadata-snapshot-lib.js";
import {
  LEGAL_SAFE_ATTESTATION_VERSION,
  LEGAL_SAFE_SNAPSHOT_VERSION,
  projectLegalSafeSnapshot,
  type LegalSafeSnapshotAttestation,
  type LegalSafeSnapshotManifest,
  type LegalSafeSnapshotRecord,
} from "../scripts/inventory/legal-safe-snapshot-lib.js";
import { LEGAL_POLICY_VERSION } from "../src/legal-compliance.js";
import {
  LEGAL_RIGHTS_DECISION_VERSION,
  observationRightsDecisionSha256,
  type JsonValue,
  type LicenseCode,
  type PersonalDataStatus,
  type RedistributionScope,
  type RightsStatus,
} from "../scripts/inventory/legal-rights-lib.js";
import {
  LEGAL_RIGHTS_APPROVAL_VERSION,
  createLegalRightsApprovalEnvelope,
  type LegalRightsApprovalEnvelope,
  type TrustedLegalRightsApprovalKey,
} from "../scripts/inventory/legal-rights-approval-lib.js";
import {
  createLegalRightsApprovalTrustConfiguration,
  type LegalRightsApprovalTrustConfiguration,
} from "../scripts/inventory/legal-rights-keyring-lib.js";
import { buildLegalSafeSearchIndex } from "../scripts/inventory/legal-safe-search-index-lib.js";
import {
  bindLegalSafeAttestationToTakedownDenylist,
  exportLegalTakedownDenylist,
} from "../scripts/inventory/legal-takedown-denylist-lib.js";
import { publishLegalSafeSignedRelease } from "../scripts/inventory/legal-safe-signed-release-lib.js";
import { resolveVerifiedRuntimeLegalRelease } from "../src/legal-release-runtime.js";
import {
  REQUIRED_SOURCE_AUTHORIZATION_SCOPES,
  SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION,
  createSourceCollectionAuthorizationApprovalEnvelope,
  sourceCollectionAuthorizationDecisionSha256,
  sourceRegistryAuthorizationBindingSha256,
  type SourceAuthorizationEvidence,
} from "../scripts/inventory/source-collection-authorization-lib.js";

const CUTOFF = "2026-07-19T00:00:00.000Z";
const NOW = "2026-07-20T00:00:00.000Z";
const REVIEWED_AT = "2026-07-01T00:00:00.000Z";
const NEXT_REVIEW_AT = "2027-01-01T00:00:00.000Z";
const LEGAL_CONTACT_URI = "mailto:legal@example.test";
const DESCRIPTION_SENTINEL = "ORIGINAL_DESCRIPTION_DO_NOT_COPY";
const RAW_LICENSE_SENTINEL = "RAW_LICENSE_DO_NOT_COPY";
const RAW_TERMS_SENTINEL = "RAW_TERMS_DO_NOT_COPY";
const RECORD_JSON_SENTINEL = "RECORD_JSON_DO_NOT_COPY";
const EMAIL_SENTINEL = "private.person@example.test";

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
    keyId: `snapshot-key-${suffix}`,
    reviewerRef,
    reviewerRole,
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
  };
}

const REVIEWER_A = reviewerKey(
  "a",
  "reviewer:snapshot-legal",
  "LEGAL_REVIEWER",
);
const REVIEWER_B = reviewerKey(
  "b",
  "reviewer:snapshot-steward",
  "DATA_STEWARD",
);

function trustedReviewer(reviewer: ReviewerKey): TrustedLegalRightsApprovalKey {
  return {
    algorithm: "Ed25519",
    public_key: reviewer.publicKey,
    reviewer_ref: reviewer.reviewerRef,
    allowed_reviewer_roles: [reviewer.reviewerRole],
    status: "ACTIVE",
    valid_from: "2026-01-01T00:00:00.000Z",
    expires_at: "2027-01-01T00:00:00.000Z",
    revoked_at: null,
  };
}

const APPROVAL_TRUST = createLegalRightsApprovalTrustConfiguration({
  policyVersion: LEGAL_POLICY_VERSION,
  requiredApprovals: 2,
  trustedKeys: {
    [REVIEWER_A.keyId]: trustedReviewer(REVIEWER_A),
    [REVIEWER_B.keyId]: trustedReviewer(REVIEWER_B),
  },
});

function hash(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function approvalEnvelopes(decisionSha256: string): LegalRightsApprovalEnvelope[] {
  return [
    createLegalRightsApprovalEnvelope({
      decisionSha256,
      reviewerRef: REVIEWER_A.reviewerRef,
      reviewerRole: REVIEWER_A.reviewerRole,
      approvedAt: "2026-07-02T00:00:00.000Z",
      keyId: REVIEWER_A.keyId,
      policyVersion: LEGAL_POLICY_VERSION,
      privateKey: REVIEWER_A.privateKey,
    }),
    createLegalRightsApprovalEnvelope({
      decisionSha256,
      reviewerRef: REVIEWER_B.reviewerRef,
      reviewerRole: REVIEWER_B.reviewerRole,
      approvedAt: "2026-07-03T00:00:00.000Z",
      keyId: REVIEWER_B.keyId,
      policyVersion: LEGAL_POLICY_VERSION,
      privateKey: REVIEWER_B.privateKey,
    }),
  ];
}

function approvalSetSha256(decisionSha256: string): string {
  const accepted = approvalEnvelopes(decisionSha256).sort((left, right) =>
    `${left.reviewer_ref}\0${left.key_id}`.localeCompare(
      `${right.reviewer_ref}\0${right.key_id}`,
    )
  );
  return hash(canonicalJson(accepted));
}

function insertDecisionApprovals(
  database: DatabaseSync,
  decisionSha256: string,
  count = 2,
): void {
  for (const envelope of approvalEnvelopes(decisionSha256).slice(0, count)) {
    const envelopeJson = canonicalJson(envelope);
    const envelopeSha256 = hash(envelopeJson);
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

function sourceApprovalEnvelopes(decisionSha256: string) {
  return [
    createSourceCollectionAuthorizationApprovalEnvelope({
      decisionSha256,
      reviewerRef: REVIEWER_A.reviewerRef,
      reviewerRole: REVIEWER_A.reviewerRole,
      approvedAt: "2026-07-02T00:00:00.000Z",
      keyId: REVIEWER_A.keyId,
      policyVersion: LEGAL_POLICY_VERSION,
      privateKey: REVIEWER_A.privateKey,
    }),
    createSourceCollectionAuthorizationApprovalEnvelope({
      decisionSha256,
      reviewerRef: REVIEWER_B.reviewerRef,
      reviewerRole: REVIEWER_B.reviewerRole,
      approvedAt: "2026-07-03T00:00:00.000Z",
      keyId: REVIEWER_B.keyId,
      policyVersion: LEGAL_POLICY_VERSION,
      privateKey: REVIEWER_B.privateKey,
    }),
  ];
}

function insertSourceAuthorizationEvidence(
  database: DatabaseSync,
  root: string,
  input: { artifactId: string; officialUrl: string; content: string },
): SourceAuthorizationEvidence {
  const bytes = Buffer.from(input.content, "utf8");
  const digest = hash(bytes);
  const path = resolve(root, `${input.artifactId}.txt`);
  writeFileSync(path, bytes);
  database.prepare(
    `INSERT INTO raw_artifact (
      artifact_id, run_id, source_id, official_url, local_path, fetched_at,
      mime_type, byte_length, sha256, row_count
    ) VALUES (?, 'run-1', 'busan-data', ?, ?, ?, 'text/plain', ?, ?, NULL)`,
  ).run(
    input.artifactId,
    input.officialUrl,
    path,
    REVIEWED_AT,
    bytes.byteLength,
    digest,
  );
  database.prepare(
    `UPDATE raw_artifact_governance
     SET artifact_class = 'LEGAL_ONLY', retention_class = 'EVIDENCE',
         access_scope = 'LEGAL_ONLY', pii_scan_status = 'PASS',
         secret_scan_status = 'PASS', redaction_status = 'NOT_REQUIRED',
         takedown_status = 'NONE', updated_at = ?
     WHERE artifact_id = ?`,
  ).run(REVIEWED_AT, input.artifactId);
  return {
    official_url: input.officialUrl,
    artifact_id: input.artifactId,
    artifact_sha256: digest,
    selected_text_sha256: digest,
    captured_at: REVIEWED_AT,
    selection_byte_start: 0,
    selection_byte_end: bytes.byteLength,
  };
}

function insertSourceAuthorization(
  database: DatabaseSync,
  root: string,
): { decisionSha256: string; approvalSetSha256: string } {
  const termsEvidence = insertSourceAuthorizationEvidence(database, root, {
    artifactId: "source-authorization-terms",
    officialUrl: "https://example.go.kr/terms/metadata",
    content: "Reviewed official terms permit enumeration and reconstructed metadata publication.",
  });
  const robotsEvidence = insertSourceAuthorizationEvidence(database, root, {
    artifactId: "source-authorization-robots",
    officialUrl: "https://example.go.kr/robots.txt",
    content: "User-agent: *\nAllow: /\n",
  });
  const decision = {
    authorization_id: "source-authorization-busan-data",
    source_id: "busan-data",
    source_registry_sha256: sourceRegistryAuthorizationBindingSha256({
      source_id: "busan-data",
      base_url: "https://example.go.kr/",
      enumeration_url: null,
    }),
    authorization_status: "AUTHORIZED" as const,
    authorized_scopes: [...REQUIRED_SOURCE_AUTHORIZATION_SCOPES],
    automated_access_allowed: true,
    metadata_publication_allowed: true,
    automation_access_mode: "WEB_PAGE_CRAWL" as const,
    robots_access_status: "ALLOWED" as const,
    terms_evidence: [termsEvidence],
    robots_evidence: [robotsEvidence],
    assessment_basis: "HUMAN_REVIEW_OF_EXACT_SOURCE_TERMS_AND_ROBOTS",
    reviewed_at: REVIEWED_AT,
    next_review_at: NEXT_REVIEW_AT,
    enabled: true,
  };
  const decisionSha256 = sourceCollectionAuthorizationDecisionSha256(decision);
  database.prepare(
    `INSERT INTO source_collection_authorization (
      authorization_id, source_id, source_registry_sha256,
      authorization_status, authorized_scopes_json,
      automated_access_allowed, metadata_publication_allowed,
      automation_access_mode, robots_access_status,
      terms_evidence_json, robots_evidence_json,
      assessment_basis, reviewed_at, next_review_at, decision_sha256, enabled
    ) VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  ).run(
    decision.authorization_id,
    decision.source_id,
    decision.source_registry_sha256,
    decision.authorization_status,
    canonicalJson(decision.authorized_scopes),
    decision.automation_access_mode,
    decision.robots_access_status,
    canonicalJson(decision.terms_evidence),
    canonicalJson(decision.robots_evidence),
    decision.assessment_basis,
    decision.reviewed_at,
    decision.next_review_at,
    decisionSha256,
  );
  const envelopes = sourceApprovalEnvelopes(decisionSha256).sort((left, right) =>
    `${left.reviewer_ref}\0${left.key_id}`.localeCompare(
      `${right.reviewer_ref}\0${right.key_id}`,
    )
  );
  for (const [index, envelope] of envelopes.entries()) {
    const envelopeJson = canonicalJson(envelope);
    database.prepare(
      `INSERT INTO source_collection_authorization_approval (
        approval_id, decision_sha256, envelope_sha256, envelope_json, recorded_at
      ) VALUES (?, ?, ?, ?, ?)`,
    ).run(
      `source-authorization-approval-${index + 1}`,
      decisionSha256,
      hash(envelopeJson),
      envelopeJson,
      NOW,
    );
  }
  return {
    decisionSha256,
    approvalSetSha256: hash(canonicalJson(envelopes)),
  };
}

interface Fixture {
  root: string;
  databasePath: string;
  inputJsonlPath: string;
  inputManifestPath: string;
  payloads: {
    valid: string;
    staleCanonical: string;
    staleCurrent: string;
  };
  recordIds: Record<string, string>;
  decisions: Record<string, string>;
  approvalSets: Record<string, string>;
  sourceAuthorizationDecisionSha256: string;
  sourceAuthorizationApprovalSetSha256: string;
  approvalTrust: LegalRightsApprovalTrustConfiguration;
}

function observationPayload(id: string): string {
  const fields = id === "record-4-pii"
    ? ["email", "region_code"]
    : ["region_code", "value_count"];
  return canonicalJson({
    id,
    safe: true,
    formats: ["JSON"],
    update_cycle: "daily",
    geographic_coverage: "Seoul",
    license: `${RAW_LICENSE_SENTINEL} ${EMAIL_SENTINEL}`,
    response_fields: fields.map((name) => ({ name })),
  });
}

function insertObservation(
  database: DatabaseSync,
  id: string,
  payloadSha256: string,
): void {
  const payloadJson = observationPayload(id);
  database.prepare(
    `INSERT INTO source_observation (
      observation_id, source_id, external_id, record_type, title, description,
      classification, provider_code, provider_name, landing_url, payload_json,
      payload_sha256, active_in_source, first_seen_at, last_seen_at,
      first_run_id, last_run_id
    ) VALUES (?, 'busan-data', ?, 'BUSAN_CATALOG_DATASET', ?, ?, 'transport', 'FIXTURE',
              'Fixture Agency', ?, ?, ?, 1, ?, ?, 'run-1', 'run-1')`,
  ).run(
    id,
    id,
    `Safe structured title ${id}`,
    `${DESCRIPTION_SENTINEL} ${RAW_TERMS_SENTINEL}`,
    `https://example.go.kr/data/${id}`,
    payloadJson,
    payloadSha256,
    CUTOFF,
    CUTOFF,
  );
}

function rehashAssessment(
  database: DatabaseSync,
  observationId: string,
  payloadSha256: string,
): void {
  const row = database.prepare(
    `SELECT observation_id, assessed_payload_sha256, policy_id,
            rights_status, license_code, redistribution_scope,
            personal_data_status, third_party_rights_status,
            obligations_json, terms_evidence_json, assessment_basis,
            reviewed_at, next_review_at, recommendation_eligible
     FROM observation_rights_assessment
     WHERE observation_id = ? AND assessed_payload_sha256 = ?`,
  ).get(observationId, payloadSha256) as Record<string, unknown>;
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
     WHERE observation_id = ? AND assessed_payload_sha256 = ?`,
  ).run(digest, observationId, payloadSha256);
}

function insertAssessment(
  database: DatabaseSync,
  input: {
    id: string;
    payloadSha256: string;
    rightsStatus?: "VERIFIED_OPEN" | "RESTRICTED";
    licenseCode?: "KOGL_1" | "CUSTOM";
    scope?: "METADATA_AND_SCHEMA" | "NONE";
    recommendationEligible?: boolean;
  },
): void {
  const rightsStatus = input.rightsStatus ?? "VERIFIED_OPEN";
  const artifactId = `artifact-${input.id}`;
  const artifactBytes = Buffer.from(
    `Official rights evidence for ${input.id}.`,
    "utf8",
  );
  const artifactSha256 = hash(artifactBytes);
  const databaseFile = (database.prepare("PRAGMA database_list").all() as unknown as Array<{
    name: string;
    file: string;
  }>).find((row) => row.name === "main")?.file;
  assert.ok(databaseFile);
  const artifactPath = resolve(dirname(databaseFile), `${artifactId}.html`);
  writeFileSync(artifactPath, artifactBytes);
  const evidence = [
    {
      official_url: `https://example.go.kr/terms/${input.id}`,
      artifact_id: artifactId,
      artifact_sha256: artifactSha256,
      selected_text_sha256: artifactSha256,
      captured_at: REVIEWED_AT,
      selection_byte_start: 0,
      selection_byte_end: artifactBytes.byteLength,
    },
  ];
  database.prepare(
    `INSERT INTO raw_artifact (
      artifact_id, run_id, source_id, official_url, local_path, fetched_at,
      mime_type, byte_length, sha256, row_count
    ) VALUES (?, 'run-1', 'busan-data', ?, ?, ?, 'text/html', ?, ?, 1)`,
  ).run(
    artifactId,
    `https://example.go.kr/terms/${input.id}`,
    artifactPath,
    REVIEWED_AT,
    artifactBytes.byteLength,
    artifactSha256,
  );
  database.prepare(
    `UPDATE raw_artifact_governance
     SET artifact_class = 'INTERNAL_EVIDENCE', retention_class = 'EVIDENCE',
         access_scope = 'INTERNAL', pii_scan_status = 'PASS',
         secret_scan_status = 'PASS', redaction_status = 'NOT_REQUIRED',
         takedown_status = 'NONE', updated_at = ?
     WHERE artifact_id = ?`,
  ).run(REVIEWED_AT, artifactId);
  database.prepare(
    `INSERT INTO observation_rights_assessment (
      observation_id, assessed_payload_sha256, policy_id, rights_status,
      license_code, redistribution_scope, personal_data_status,
      third_party_rights_status,
      obligations_json, terms_evidence_json, assessment_basis, reviewed_at,
      next_review_at, decision_sha256, recommendation_eligible
    ) VALUES (?, ?, NULL, ?, ?, ?, 'NONE_EVIDENCED', 'NONE_EVIDENCED', ?, ?,
              'FIXTURE_EXACT_REVIEW', ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.payloadSha256,
    rightsStatus,
    input.licenseCode ?? (rightsStatus === "RESTRICTED" ? "CUSTOM" : "KOGL_1"),
    input.scope ?? (rightsStatus === "RESTRICTED" ? "NONE" : "METADATA_AND_SCHEMA"),
    JSON.stringify(["ATTRIBUTION_REQUIRED"]),
    JSON.stringify(evidence),
    REVIEWED_AT,
    NEXT_REVIEW_AT,
    hash(`decision:${input.id}:${input.payloadSha256}`),
    input.recommendationEligible === false || rightsStatus === "RESTRICTED" ? 0 : 1,
  );
  rehashAssessment(database, input.id, input.payloadSha256);
  const decision = database.prepare(
    `SELECT decision_sha256 FROM observation_rights_assessment
     WHERE observation_id = ? AND assessed_payload_sha256 = ?`,
  ).get(input.id, input.payloadSha256) as { decision_sha256: string };
  insertDecisionApprovals(database, decision.decision_sha256);
}

function sourceManifest(
  inputJsonl: Buffer,
  recordCount: number,
): CanonicalSnapshotManifest {
  const summary = {
    snapshot_version: SNAPSHOT_VERSION,
    epoch_id: "legal-safe-fixture-epoch",
    cutoff_at: CUTOFF,
    raw_observation_count: recordCount,
    emitted_record_count: recordCount,
    record_kind_counts: {
      access_unit: 0,
      dataset: recordCount,
      non_data: 0,
      operation: 0,
      relation: 0,
    },
    source_counts: { "busan-data": recordCount },
    source_record_type_counts: { "busan-data:BUSAN_CATALOG_DATASET": recordCount },
    data_access_unit_count_before_dedup: 0,
    data_access_unit_count_after_dedup: 0,
    logical_dataset_count_before_dedup: recordCount,
    logical_dataset_count_after_dedup: recordCount,
    alias_collapsed_count: 0,
    blocker_count: 0,
    metadata_gap_record_count: 0,
    unsupported_record_types: [],
  };
  return {
    ...summary,
    jsonl_byte_length: inputJsonl.byteLength,
    content_sha256: hash(inputJsonl),
    summary_sha256: hash(canonicalJson(summary)),
  };
}

function fixture(t: TestContext): Fixture {
  const root = mkdtempSync(resolve(tmpdir(), "legal-safe-snapshot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const databasePath = resolve(root, "inventory.sqlite3");
  const database = new DatabaseSync(databasePath);
  database.exec(readFileSync(resolve("inventory/schema.sql"), "utf8"));
  database.exec(`
    INSERT INTO census_epoch (
      epoch_id, cutoff_at, scope_policy_version, state, created_at
    ) VALUES (
      'legal-safe-fixture-epoch', '${CUTOFF}', 'fixture-v1', 'OPEN', '${CUTOFF}'
    );
    INSERT INTO source_registry (
      source_id, name, official_owner, base_url, authority_level,
      collector_type, review_state, enabled, discovered_from, notes
    ) VALUES (
      'busan-data', 'Fixture source', 'Fixture Agency',
      'https://example.go.kr/', 'OWNER', 'PAGE', 'ENUMERATION_VERIFIED', 1,
      'fixture', ''
    );
    INSERT INTO crawl_run (
      run_id, epoch_id, source_id, mode, collector_version, parser_version,
      started_at, finished_at, status
    ) VALUES (
      'run-1', 'legal-safe-fixture-epoch', 'busan-data', 'FULL', 'fixture',
      'fixture', '${CUTOFF}', '${CUTOFF}', 'COMPLETE'
    );
  `);
  const sourceAuthorization = insertSourceAuthorization(database, root);

  const validPayload = hash(observationPayload("record-1-valid"));
  const unknownPayload = hash(observationPayload("record-2-unknown"));
  const restrictedPayload = hash(observationPayload("record-3-restricted"));
  const piiPayload = hash(observationPayload("record-4-pii"));
  const staleCanonical = hash("stale-canonical-payload");
  const staleCurrent = hash(observationPayload("record-5-stale"));
  for (const [id, payload] of [
    ["record-1-valid", validPayload],
    ["record-2-unknown", unknownPayload],
    ["record-3-restricted", restrictedPayload],
    ["record-4-pii", piiPayload],
    ["record-5-stale", staleCurrent],
  ] as const) {
    insertObservation(database, id, payload);
  }
  insertAssessment(database, {
    id: "record-1-valid",
    payloadSha256: validPayload,
  });
  insertAssessment(database, {
    id: "record-3-restricted",
    payloadSha256: restrictedPayload,
    rightsStatus: "RESTRICTED",
    licenseCode: "CUSTOM",
    scope: "NONE",
    recommendationEligible: false,
  });
  insertAssessment(database, {
    id: "record-4-pii",
    payloadSha256: piiPayload,
  });
  insertAssessment(database, {
    id: "record-5-stale",
    payloadSha256: staleCurrent,
  });
  const decisions = Object.fromEntries(
    (database.prepare(
      `SELECT observation_id, decision_sha256
       FROM observation_rights_assessment ORDER BY observation_id`,
    ).all() as unknown as Array<{
      observation_id: string;
      decision_sha256: string;
    }>).map((row) => [row.observation_id, row.decision_sha256]),
  );
  const approvalSets = Object.fromEntries(
    Object.entries(decisions).map(([observationId, decisionSha256]) => [
      observationId,
      approvalSetSha256(decisionSha256),
    ]),
  );
  const observationIds = [
    "record-1-valid",
    "record-2-unknown",
    "record-3-restricted",
    "record-4-pii",
    "record-5-stale",
  ];
  const records = observationIds.flatMap((id) =>
    canonicalMetadataRecordsForObservation(database, id)
  );
  assert.equal(records.length, observationIds.length);
  const recordIds = Object.fromEntries(
    records.map((record) => [
      record.provenance.observation_id,
      record.canonical_record_id,
    ]),
  );
  const staleRecord = records.find(
    (record) => record.provenance.observation_id === "record-5-stale",
  );
  assert.ok(staleRecord);
  staleRecord.provenance.payload_sha256 = staleCanonical;
  records.sort((left, right) =>
    left.canonical_record_id.localeCompare(right.canonical_record_id)
  );
  database.close();

  const inputJsonl = Buffer.from(
    records.map((record) => canonicalJson(record)).join("\n") + "\n",
    "utf8",
  );
  const inputJsonlPath = resolve(root, "canonical.jsonl");
  const inputManifestPath = resolve(root, "canonical.manifest.json");
  writeFileSync(inputJsonlPath, inputJsonl);
  writeFileSync(
    inputManifestPath,
    `${canonicalJson(sourceManifest(inputJsonl, records.length))}\n`,
    "utf8",
  );
  return {
    root,
    databasePath,
    inputJsonlPath,
    inputManifestPath,
    payloads: { valid: validPayload, staleCanonical, staleCurrent },
    recordIds,
    decisions,
    approvalSets,
    sourceAuthorizationDecisionSha256: sourceAuthorization.decisionSha256,
    sourceAuthorizationApprovalSetSha256:
      sourceAuthorization.approvalSetSha256,
    approvalTrust: APPROVAL_TRUST,
  };
}

function outputPaths(root: string, prefix: string) {
  return {
    outputJsonlPath: resolve(root, `${prefix}.jsonl`),
    outputManifestPath: resolve(root, `${prefix}.manifest.json`),
    attestationPath: resolve(root, `${prefix}.attestation.json`),
  };
}

test("legal-safe projector emits one reconstructed record and exactly reconciles every suppression", async (t) => {
  const input = fixture(t);
  const firstPaths = outputPaths(input.root, "first");
  const secondPaths = outputPaths(input.root, "second");
  const first = await projectLegalSafeSnapshot({
    inputJsonlPath: input.inputJsonlPath,
    inputManifestPath: input.inputManifestPath,
    databasePath: input.databasePath,
    ...firstPaths,
    legalContactUri: LEGAL_CONTACT_URI,
    cutoffAt: CUTOFF,
    now: NOW,
    approvalTrust: input.approvalTrust,
  });
  const second = await projectLegalSafeSnapshot({
    inputJsonlPath: input.inputJsonlPath,
    inputManifestPath: input.inputManifestPath,
    databasePath: input.databasePath,
    ...secondPaths,
    legalContactUri: LEGAL_CONTACT_URI,
    cutoffAt: CUTOFF,
    now: NOW,
    approvalTrust: input.approvalTrust,
  });
  const replaced = await projectLegalSafeSnapshot({
    inputJsonlPath: input.inputJsonlPath,
    inputManifestPath: input.inputManifestPath,
    databasePath: input.databasePath,
    ...firstPaths,
    legalContactUri: LEGAL_CONTACT_URI,
    cutoffAt: CUTOFF,
    now: NOW,
    approvalTrust: input.approvalTrust,
  });

  assert.deepEqual(second, first);
  assert.deepEqual(replaced, first);
  assert.deepEqual(
    readFileSync(secondPaths.outputJsonlPath),
    readFileSync(firstPaths.outputJsonlPath),
  );
  assert.deepEqual(
    readFileSync(secondPaths.outputManifestPath),
    readFileSync(firstPaths.outputManifestPath),
  );
  assert.deepEqual(
    readFileSync(secondPaths.attestationPath),
    readFileSync(firstPaths.attestationPath),
  );
  assert.deepEqual(
    {
      input_count: first.manifest.input_count,
      emitted: first.manifest.emitted,
      suppressed_unknown: first.manifest.suppressed_unknown,
      suppressed_restricted: first.manifest.suppressed_restricted,
      suppressed_personal: first.manifest.suppressed_personal,
      suppressed_stale_or_invalid: first.manifest.suppressed_stale_or_invalid,
      suppressed_other: first.manifest.suppressed_other,
    },
    {
      input_count: 5,
      emitted: 1,
      suppressed_unknown: 1,
      suppressed_restricted: 1,
      suppressed_personal: 1,
      suppressed_stale_or_invalid: 1,
      suppressed_other: 0,
    },
  );
  assert.equal(
    first.manifest.input_count,
    first.manifest.emitted +
      first.manifest.suppressed_unknown +
      first.manifest.suppressed_restricted +
      first.manifest.suppressed_personal +
      first.manifest.suppressed_stale_or_invalid +
      first.manifest.suppressed_other,
  );
  assert.equal(first.manifest.reconciliation_valid, true);
  assert.equal(first.manifest.output_count, 1);
  assert.equal(first.manifest.output_bytes, statBytes(firstPaths.outputJsonlPath));
  assert.equal(first.manifest.output_sha256, hash(readFileSync(firstPaths.outputJsonlPath)));
  assert.equal(
    first.manifest.source_content_sha256,
    hash(readFileSync(input.inputJsonlPath)),
  );
  assert.equal(first.manifest.legal_policy_version, LEGAL_POLICY_VERSION);
  assert.equal(first.manifest.legal_contact_uri, LEGAL_CONTACT_URI);
  assert.equal(
    first.manifest.legal_rights_decision_version,
    LEGAL_RIGHTS_DECISION_VERSION,
  );
  assert.equal(
    first.manifest.legal_rights_approval_version,
    LEGAL_RIGHTS_APPROVAL_VERSION,
  );
  assert.equal(
    first.manifest.legal_rights_approval_policy_version,
    LEGAL_POLICY_VERSION,
  );
  assert.equal(
    first.manifest.legal_rights_approval_keyring_sha256,
    input.approvalTrust.keyringSha256,
  );
  assert.equal(first.manifest.legal_rights_required_independent_approvals, 2);
  assert.equal(first.manifest.legal_valid_until, NEXT_REVIEW_AT);
  assert.equal(first.attestation.legal_valid_until, NEXT_REVIEW_AT);
  assert.equal(
    first.manifest.legal_rights_approved_emitted_record_count,
    first.manifest.emitted,
  );
  assert.equal(
    first.manifest.source_collection_authorization_decision_version,
    SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION,
  );
  assert.equal(
    first.manifest.source_collection_authorization_approval_policy_version,
    LEGAL_POLICY_VERSION,
  );
  assert.equal(
    first.manifest.source_collection_authorization_approval_keyring_sha256,
    input.approvalTrust.keyringSha256,
  );
  assert.equal(
    first.manifest.source_collection_authorization_required_independent_approvals,
    2,
  );
  assert.equal(
    first.manifest.source_collection_authorization_evaluated_source_count,
    1,
  );
  assert.equal(
    first.manifest.source_collection_authorization_verified_source_count,
    1,
  );
  assert.equal(
    first.manifest.source_collection_authorization_emitted_source_count,
    1,
  );
  assert.equal(
    first.manifest.source_collection_authorization_emitted_record_count,
    first.manifest.emitted,
  );
  assert.match(first.manifest.legal_state_sha256, /^[a-f0-9]{64}$/u);
  const expectedSourceAuthorizationAudit = {
    source_collection_authorization_decision_sha256:
      input.sourceAuthorizationDecisionSha256,
    source_collection_authorization_approved: true,
    source_collection_authorization_approval_keyring_sha256:
      input.approvalTrust.keyringSha256,
    source_collection_authorization_approval_set_sha256:
      input.sourceAuthorizationApprovalSetSha256,
    source_collection_authorization_blockers: [],
  };
  const expectedLegalState = [
    {
      canonical_record_id: input.recordIds["record-1-valid"]!,
      disposition: "EMITTED",
      resolution_source: "OBSERVATION_OVERRIDE",
      decision_sha256: input.decisions["record-1-valid"]!,
      approval_verified: true,
      approval_policy_version: LEGAL_POLICY_VERSION,
      approval_keyring_sha256: input.approvalTrust.keyringSha256,
      approval_set_sha256: input.approvalSets["record-1-valid"]!,
      independent_approval_count: 2,
      required_approval_count: 2,
      ...expectedSourceAuthorizationAudit,
      suppression_ids: [],
    },
    {
      canonical_record_id: input.recordIds["record-2-unknown"]!,
      disposition: "suppressed_unknown",
      resolution_source: "NOT_STATED",
      decision_sha256: null,
      approval_verified: false,
      approval_policy_version: null,
      approval_keyring_sha256: null,
      approval_set_sha256: null,
      independent_approval_count: 0,
      required_approval_count: 2,
      ...expectedSourceAuthorizationAudit,
      suppression_ids: [],
    },
    {
      canonical_record_id: input.recordIds["record-3-restricted"]!,
      disposition: "suppressed_restricted",
      resolution_source: "OBSERVATION_OVERRIDE",
      decision_sha256: input.decisions["record-3-restricted"]!,
      approval_verified: false,
      approval_policy_version: LEGAL_POLICY_VERSION,
      approval_keyring_sha256: input.approvalTrust.keyringSha256,
      approval_set_sha256: null,
      independent_approval_count: 0,
      required_approval_count: 2,
      ...expectedSourceAuthorizationAudit,
      suppression_ids: [],
    },
    {
      canonical_record_id: input.recordIds["record-4-pii"]!,
      disposition: "suppressed_personal",
      resolution_source: "OBSERVATION_OVERRIDE",
      decision_sha256: input.decisions["record-4-pii"]!,
      approval_verified: true,
      approval_policy_version: LEGAL_POLICY_VERSION,
      approval_keyring_sha256: input.approvalTrust.keyringSha256,
      approval_set_sha256: input.approvalSets["record-4-pii"]!,
      independent_approval_count: 2,
      required_approval_count: 2,
      ...expectedSourceAuthorizationAudit,
      suppression_ids: [],
    },
    {
      canonical_record_id: input.recordIds["record-5-stale"]!,
      disposition: "suppressed_stale_or_invalid",
      resolution_source: "NOT_RESOLVED",
      decision_sha256: null,
      approval_verified: false,
      approval_policy_version: null,
      approval_keyring_sha256: null,
      approval_set_sha256: null,
      independent_approval_count: 0,
      required_approval_count: 2,
      ...expectedSourceAuthorizationAudit,
      suppression_ids: [],
    },
  ].sort((left, right) =>
    left.canonical_record_id < right.canonical_record_id
      ? -1
      : left.canonical_record_id > right.canonical_record_id
        ? 1
        : 0
  );
  assert.equal(
    first.manifest.legal_state_sha256,
    hash(
      `${canonicalJson({
        state_kind: "RIGHTS_APPROVAL_TRUST_CONFIGURATION",
        policy_version: LEGAL_POLICY_VERSION,
        keyring_sha256: input.approvalTrust.keyringSha256,
        required_independent_approvals: 2,
      })}\n${canonicalJson({
        state_kind: "SOURCE_COLLECTION_AUTHORIZATION",
        source_id: "busan-data",
        decision_version: SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION,
        decision_sha256: input.sourceAuthorizationDecisionSha256,
        authorized: true,
        approval_policy_version: LEGAL_POLICY_VERSION,
        approval_keyring_sha256: input.approvalTrust.keyringSha256,
        approval_set_sha256: input.sourceAuthorizationApprovalSetSha256,
        independent_approval_count: 2,
        required_approval_count: 2,
        blockers: [],
      })}\n${expectedLegalState.map((item) => `${canonicalJson(item)}\n`).join("")}`,
    ),
  );
  assert.equal(
    first.attestation.legal_state_sha256,
    first.manifest.legal_state_sha256,
  );
  assert.equal(first.manifest.snapshot_version, LEGAL_SAFE_SNAPSHOT_VERSION);
  assert.equal(
    first.attestation.attestation_version,
    LEGAL_SAFE_ATTESTATION_VERSION,
  );
  assert.equal(first.attestation.input_count, first.manifest.input_count);
  assert.equal(first.attestation.output_sha256, first.manifest.output_sha256);

  const outputText = readFileSync(firstPaths.outputJsonlPath, "utf8");
  for (const forbidden of [
    DESCRIPTION_SENTINEL,
    RAW_LICENSE_SENTINEL,
    RAW_TERMS_SENTINEL,
    RECORD_JSON_SENTINEL,
    EMAIL_SENTINEL,
    "record_json",
    "evidence_paths",
    "raw_terms",
  ]) {
    assert.equal(outputText.includes(forbidden), false, forbidden);
  }
  const record = JSON.parse(outputText.trim()) as LegalSafeSnapshotRecord;
  assert.equal(record.canonical_record_id, input.recordIds["record-1-valid"]);
  assert.equal(record.title, "Safe structured title record-1-valid");
  assert.match(record.description, /제공기관: Fixture Agency/u);
  assert.match(record.description, /분류: transport/u);
  assert.match(record.description, /형식: JSON/u);
  assert.match(record.description, /갱신주기: daily/u);
  assert.deepEqual(record.fields.names, ["region_code", "value_count"]);
  assert.deepEqual(record.join_keys, [
    {
      key: "region_code",
      basis: "EXPLICIT_FIELD_NAME_CANDIDATE",
      confidence: "CANDIDATE",
    },
  ]);
  assert.deepEqual(Object.keys(record.rights).sort(), [
    "decision_sha256",
    "evidence",
    "license_code",
    "next_review_at",
    "obligations",
    "personal_data_status",
    "recommendation_eligible",
    "reviewed_at",
    "rights_status",
    "scope",
    "third_party_rights_status",
  ]);
  assert.deepEqual(Object.keys(record.rights.evidence[0]!).sort(), [
    "artifact_id",
    "artifact_sha256",
    "captured_at",
    "official_url",
    "selected_text_sha256",
  ]);
  assert.equal(record.rights.rights_status, "VERIFIED_OPEN");
  assert.equal(record.rights.license_code, "KOGL_1");
  assert.equal(record.rights.scope, "METADATA_AND_SCHEMA");
  assert.equal(record.rights.personal_data_status, "NONE_EVIDENCED");
  assert.equal(record.rights.third_party_rights_status, "NONE_EVIDENCED");
  assert.equal(record.rights.next_review_at, NEXT_REVIEW_AT);
  assert.equal(record.rights.recommendation_eligible, true);
  assert.deepEqual(record.rights.obligations, ["ATTRIBUTION_REQUIRED"]);
  assert.equal(record.provenance.payload_sha256, input.payloads.valid);

  const persistedManifest = JSON.parse(
    readFileSync(firstPaths.outputManifestPath, "utf8"),
  ) as LegalSafeSnapshotManifest;
  assert.deepEqual(persistedManifest, first.manifest);
  const { summary_sha256: manifestHash, ...manifestUnsigned } = persistedManifest;
  assert.equal(manifestHash, hash(canonicalJson(manifestUnsigned)));
  const persistedAttestation = JSON.parse(
    readFileSync(firstPaths.attestationPath, "utf8"),
  ) as LegalSafeSnapshotAttestation;
  assert.deepEqual(persistedAttestation, first.attestation);
  const { attestation_sha256: attestationHash, ...attestationUnsigned } =
    persistedAttestation;
  assert.equal(attestationHash, hash(canonicalJson(attestationUnsigned)));

  const denylistArtifactPath = resolve(input.root, "e2e-denylist.json");
  const denylistManifestPath = resolve(input.root, "e2e-denylist.manifest.json");
  const denylistHmacKey = Buffer.from(
    "legal-safe-snapshot-e2e-denylist-hmac-key-material",
    "utf8",
  );
  const denylist = exportLegalTakedownDenylist({
    databasePath: input.databasePath,
    artifactPath: denylistArtifactPath,
    manifestPath: denylistManifestPath,
    cutoffAt: NOW,
    hmacKey: denylistHmacKey,
  });
  const releaseBinding = bindLegalSafeAttestationToTakedownDenylist(
    first.attestation,
    denylist.manifest,
  );
  const searchIndexPath = resolve(input.root, "e2e-legal-safe-search.sqlite3");
  const searchIndexManifestPath = resolve(
    input.root,
    "e2e-legal-safe-search.manifest.json",
  );
  const searchIndexManifest = await buildLegalSafeSearchIndex({
    safeJsonlPath: firstPaths.outputJsonlPath,
    safeManifestPath: firstPaths.outputManifestPath,
    safeAttestationPath: firstPaths.attestationPath,
    takedownDenylistBindingSha256: releaseBinding.release_binding_sha256,
    outputDatabasePath: searchIndexPath,
    outputManifestPath: searchIndexManifestPath,
  });
  assert.equal(searchIndexManifest.record_count, 1);

  const releaseSigningKeys = generateKeyPairSync("ed25519");
  const releasePrivateKeyPem = releaseSigningKeys.privateKey.export({
    type: "pkcs8",
    format: "pem",
  }).toString();
  const releasePublicKeyPem = releaseSigningKeys.publicKey.export({
    type: "spki",
    format: "pem",
  }).toString();
  const releaseRoot = resolve(input.root, "e2e-legal-releases");
  const published = await publishLegalSafeSignedRelease({
    safeJsonlPath: firstPaths.outputJsonlPath,
    safeManifestPath: firstPaths.outputManifestPath,
    safeAttestationPath: firstPaths.attestationPath,
    searchIndexPath,
    searchIndexManifestPath,
    denylistArtifactPath,
    denylistManifestPath,
    releaseRoot,
    releaseSequence: 1,
    keyId: "snapshot-e2e-release-key",
    privateKeyPem: releasePrivateKeyPem,
    trustedPublicKeys: {
      "snapshot-e2e-release-key": releasePublicKeyPem,
    },
    approvalTrust: input.approvalTrust,
    publishedAt: NOW,
  });
  assert.equal(published.release.record_count, 1);

  const runtime = resolveVerifiedRuntimeLegalRelease(
    {
      KOREA_PUBLIC_DATA_LEGAL_RELEASE_ROOT: releaseRoot,
      KOREA_PUBLIC_DATA_LEGAL_RELEASE_TRUSTED_KEYS_JSON: JSON.stringify({
        "snapshot-e2e-release-key": releasePublicKeyPem,
      }),
      KOREA_PUBLIC_DATA_LEGAL_RELEASE_MIN_SEQUENCE: "1",
      KOREA_PUBLIC_DATA_TAKEDOWN_HMAC_KEY_BASE64:
        denylistHmacKey.toString("base64"),
    },
    () => Date.parse(NOW),
  );
  try {
    runtime.assertUsable();
    assert.equal(runtime.record_count, 1);
    assert.equal(
      runtime.legal_gate_binding_sha256,
      searchIndexManifest.legal_gate_binding_sha256,
    );
    assert.equal(
      runtime.isSuppressed("busan-data", "record-1-valid"),
      false,
    );
  } finally {
    runtime.dispose();
  }
  assert.deepEqual(
    readdirSync(input.root).filter((name) => /\.(?:tmp|bak)$/u.test(name)),
    [],
  );
});

test("legal-safe projection fails closed without an external keyring or two approvals", async (t) => {
  const input = fixture(t);
  await assert.rejects(
    projectLegalSafeSnapshot({
      inputJsonlPath: input.inputJsonlPath,
      inputManifestPath: input.inputManifestPath,
      databasePath: input.databasePath,
      ...outputPaths(input.root, "missing-keyring"),
      legalContactUri: LEGAL_CONTACT_URI,
      cutoffAt: CUTOFF,
      now: NOW,
      approvalTrust: undefined as never,
    }),
    /requires an external approval keyring/u,
  );

  const database = new DatabaseSync(input.databasePath);
  const decision = input.decisions["record-1-valid"]!;
  database.prepare(
    "DELETE FROM legal_rights_approval WHERE decision_sha256 = ?",
  ).run(decision);
  database.close();

  const nonePaths = outputPaths(input.root, "missing-approvals");
  const none = await projectLegalSafeSnapshot({
    inputJsonlPath: input.inputJsonlPath,
    inputManifestPath: input.inputManifestPath,
    databasePath: input.databasePath,
    ...nonePaths,
    legalContactUri: LEGAL_CONTACT_URI,
    cutoffAt: CUTOFF,
    now: NOW,
    approvalTrust: input.approvalTrust,
  });
  assert.equal(none.manifest.emitted, 0);
  assert.equal(none.manifest.suppressed_other, 1);
  assert.equal(readFileSync(nonePaths.outputJsonlPath, "utf8"), "");

  const oneDatabase = new DatabaseSync(input.databasePath);
  insertDecisionApprovals(oneDatabase, decision, 1);
  oneDatabase.close();
  const onePaths = outputPaths(input.root, "one-approval");
  const one = await projectLegalSafeSnapshot({
    inputJsonlPath: input.inputJsonlPath,
    inputManifestPath: input.inputManifestPath,
    databasePath: input.databasePath,
    ...onePaths,
    legalContactUri: LEGAL_CONTACT_URI,
    cutoffAt: CUTOFF,
    now: NOW,
    approvalTrust: input.approvalTrust,
  });
  assert.equal(one.manifest.emitted, 0);
  assert.equal(one.manifest.suppressed_other, 1);
  assert.equal(readFileSync(onePaths.outputJsonlPath, "utf8"), "");
});

test("a source without an exact collection/publication authorization emits zero records", async (t) => {
  const input = fixture(t);
  const database = new DatabaseSync(input.databasePath);
  database.prepare(
    "DELETE FROM source_collection_authorization WHERE source_id = 'busan-data'",
  ).run();
  database.close();

  const paths = outputPaths(input.root, "missing-source-authorization");
  const result = await projectLegalSafeSnapshot({
    inputJsonlPath: input.inputJsonlPath,
    inputManifestPath: input.inputManifestPath,
    databasePath: input.databasePath,
    ...paths,
    legalContactUri: LEGAL_CONTACT_URI,
    cutoffAt: CUTOFF,
    now: NOW,
    approvalTrust: input.approvalTrust,
  });

  assert.equal(result.manifest.emitted, 0);
  assert.equal(result.manifest.output_count, 0);
  assert.equal(result.manifest.legal_valid_until, null);
  assert.equal(
    result.manifest.source_collection_authorization_evaluated_source_count,
    1,
  );
  assert.equal(
    result.manifest.source_collection_authorization_verified_source_count,
    0,
  );
  assert.equal(
    result.manifest.source_collection_authorization_emitted_source_count,
    0,
  );
  assert.equal(
    result.manifest.source_collection_authorization_emitted_record_count,
    0,
  );
  assert.equal(readFileSync(paths.outputJsonlPath, "utf8"), "");
});

test("free-form obligation text is suppressed instead of being copied as public terms", async (t) => {
  const input = fixture(t);
  const database = new DatabaseSync(input.databasePath);
  try {
    database.prepare(
      `UPDATE observation_rights_assessment
       SET obligations_json = ?
       WHERE observation_id = 'record-1-valid'`,
    ).run(JSON.stringify(["Copy this provider terms paragraph verbatim"]));
    rehashAssessment(database, "record-1-valid", input.payloads.valid);
  } finally {
    database.close();
  }

  const paths = outputPaths(input.root, "free-form-obligation");
  const result = await projectLegalSafeSnapshot({
    inputJsonlPath: input.inputJsonlPath,
    inputManifestPath: input.inputManifestPath,
    databasePath: input.databasePath,
    ...paths,
    legalContactUri: LEGAL_CONTACT_URI,
    cutoffAt: CUTOFF,
    now: NOW,
    approvalTrust: input.approvalTrust,
  });

  assert.equal(result.manifest.emitted, 0);
  assert.equal(result.manifest.suppressed_other, 1);
  assert.equal(readFileSync(paths.outputJsonlPath, "utf8"), "");
  assert.equal(
    readFileSync(paths.outputManifestPath, "utf8").includes(
      "Copy this provider terms paragraph verbatim",
    ),
    false,
  );
});

test("a changed observation payload hash suppresses the formerly valid record", async (t) => {
  const input = fixture(t);
  const beforePaths = outputPaths(input.root, "payload-before-change");
  const before = await projectLegalSafeSnapshot({
    inputJsonlPath: input.inputJsonlPath,
    inputManifestPath: input.inputManifestPath,
    databasePath: input.databasePath,
    ...beforePaths,
    legalContactUri: LEGAL_CONTACT_URI,
    cutoffAt: CUTOFF,
    now: NOW,
    approvalTrust: input.approvalTrust,
  });
  assert.equal(before.manifest.emitted, 1);
  const changedPayload = hash("changed-after-rights-review");
  const database = new DatabaseSync(input.databasePath);
  database.prepare(
    "UPDATE source_observation SET payload_sha256 = ? WHERE observation_id = 'record-1-valid'",
  ).run(changedPayload);
  database.close();
  const paths = outputPaths(input.root, "payload-changed");
  const result = await projectLegalSafeSnapshot({
    inputJsonlPath: input.inputJsonlPath,
    inputManifestPath: input.inputManifestPath,
    databasePath: input.databasePath,
    ...paths,
    legalContactUri: LEGAL_CONTACT_URI,
    cutoffAt: CUTOFF,
    now: NOW,
    approvalTrust: input.approvalTrust,
  });
  assert.equal(result.manifest.emitted, 0);
  assert.equal(result.manifest.suppressed_stale_or_invalid, 2);
  assert.equal(result.manifest.input_count, 5);
  assert.equal(result.manifest.output_bytes, 0);
  assert.equal(result.manifest.output_sha256, hash(""));
  assert.equal(readFileSync(paths.outputJsonlPath, "utf8"), "");
  assert.equal(result.manifest.reconciliation_valid, true);
  assert.equal(
    result.manifest.source_content_sha256,
    before.manifest.source_content_sha256,
  );
  assert.notEqual(
    result.manifest.legal_state_sha256,
    before.manifest.legal_state_sha256,
  );
});

test("an active legal suppression changes legal state without changing source content", async (t) => {
  const input = fixture(t);
  const before = await projectLegalSafeSnapshot({
    inputJsonlPath: input.inputJsonlPath,
    inputManifestPath: input.inputManifestPath,
    databasePath: input.databasePath,
    ...outputPaths(input.root, "suppression-before"),
    legalContactUri: LEGAL_CONTACT_URI,
    cutoffAt: CUTOFF,
    now: NOW,
    approvalTrust: input.approvalTrust,
  });
  assert.equal(before.manifest.emitted, 1);

  const database = new DatabaseSync(input.databasePath);
  database.prepare(
    `INSERT INTO legal_suppression (
      suppression_id, target_type, observation_id, action, reason,
      contact_ref, effective_at, active, created_at, updated_at
    ) VALUES (
      'suppression-valid-record', 'OBSERVATION', 'record-1-valid',
      'SUPPRESS_PUBLIC', 'fixture takedown', ?, ?, 1, ?, ?
    )`,
  ).run(LEGAL_CONTACT_URI, CUTOFF, CUTOFF, CUTOFF);
  database.close();

  const afterPaths = outputPaths(input.root, "suppression-after");
  const after = await projectLegalSafeSnapshot({
    inputJsonlPath: input.inputJsonlPath,
    inputManifestPath: input.inputManifestPath,
    databasePath: input.databasePath,
    ...afterPaths,
    legalContactUri: LEGAL_CONTACT_URI,
    cutoffAt: CUTOFF,
    now: NOW,
    approvalTrust: input.approvalTrust,
  });
  assert.equal(after.manifest.emitted, 0);
  assert.equal(after.manifest.suppressed_restricted, 2);
  assert.equal(readFileSync(afterPaths.outputJsonlPath, "utf8"), "");
  assert.equal(
    after.manifest.source_content_sha256,
    before.manifest.source_content_sha256,
  );
  assert.notEqual(
    after.manifest.legal_state_sha256,
    before.manifest.legal_state_sha256,
  );
  assert.equal(after.manifest.reconciliation_valid, true);
});

test("offset ISO timestamps normalize without rewriting hash-bound evidence", async (t) => {
  const input = fixture(t);
  const sourceCutoff = "2026-07-18T23:59:59+09:00";
  const optionCutoff = "2026-07-18T14:59:59Z";
  const rawReviewedAt = "2026-07-01T09:00:00+09:00";
  const rawNextReviewAt = "2027-01-01T09:00:00+09:00";

  const source = JSON.parse(
    readFileSync(input.inputManifestPath, "utf8"),
  ) as CanonicalSnapshotManifest;
  source.cutoff_at = sourceCutoff;
  const {
    jsonl_byte_length: sourceByteLength,
    content_sha256: sourceContentSha256,
    summary_sha256: previousSummarySha256,
    ...sourceSummary
  } = source;
  void previousSummarySha256;
  writeFileSync(
    input.inputManifestPath,
    `${canonicalJson({
      ...sourceSummary,
      jsonl_byte_length: sourceByteLength,
      content_sha256: sourceContentSha256,
      summary_sha256: hash(canonicalJson(sourceSummary)),
    })}\n`,
    "utf8",
  );

  const database = new DatabaseSync(input.databasePath);
  const original = database.prepare(
    `SELECT terms_evidence_json
     FROM observation_rights_assessment
     WHERE observation_id = 'record-1-valid'`,
  ).get() as { terms_evidence_json: string };
  const evidence = JSON.parse(original.terms_evidence_json) as Array<
    Record<string, unknown>
  >;
  evidence[0]!.captured_at = rawReviewedAt;
  const rawEvidenceJson = JSON.stringify(evidence);
  database.prepare(
    `UPDATE observation_rights_assessment
     SET terms_evidence_json = ?, reviewed_at = ?, next_review_at = ?
     WHERE observation_id = 'record-1-valid'`,
  ).run(rawEvidenceJson, rawReviewedAt, rawNextReviewAt);
  rehashAssessment(database, "record-1-valid", input.payloads.valid);
  const approved = database.prepare(
    `SELECT decision_sha256 FROM observation_rights_assessment
     WHERE observation_id = 'record-1-valid'`,
  ).get() as { decision_sha256: string };
  insertDecisionApprovals(database, approved.decision_sha256);
  database.close();

  const paths = outputPaths(input.root, "offset-timestamps");
  const projected = await projectLegalSafeSnapshot({
    inputJsonlPath: input.inputJsonlPath,
    inputManifestPath: input.inputManifestPath,
    databasePath: input.databasePath,
    ...paths,
    legalContactUri: LEGAL_CONTACT_URI,
    cutoffAt: optionCutoff,
    now: "2026-07-20T09:00:00+09:00",
    approvalTrust: input.approvalTrust,
  });
  assert.equal(projected.manifest.cutoff_at, "2026-07-18T14:59:59.000Z");
  assert.equal(projected.manifest.evaluated_at, NOW);
  const record = JSON.parse(
    readFileSync(paths.outputJsonlPath, "utf8").trim(),
  ) as LegalSafeSnapshotRecord;
  assert.equal(record.rights.reviewed_at, REVIEWED_AT);
  assert.equal(record.rights.next_review_at, NEXT_REVIEW_AT);
  assert.equal(record.rights.evidence[0]!.captured_at, REVIEWED_AT);
  assert.equal(record.rights.decision_sha256, approved.decision_sha256);

  const persisted = new DatabaseSync(input.databasePath, { readOnly: true });
  const after = persisted.prepare(
    `SELECT terms_evidence_json, reviewed_at, next_review_at, decision_sha256
     FROM observation_rights_assessment
     WHERE observation_id = 'record-1-valid'`,
  ).get() as {
    terms_evidence_json: string;
    reviewed_at: string;
    next_review_at: string;
    decision_sha256: string;
  };
  persisted.close();
  assert.equal(after.terms_evidence_json, rawEvidenceJson);
  assert.equal(hash(after.terms_evidence_json), hash(rawEvidenceJson));
  assert.equal(after.reviewed_at, rawReviewedAt);
  assert.equal(after.next_review_at, rawNextReviewAt);
  assert.equal(after.decision_sha256, approved.decision_sha256);
  assert.equal(
    (JSON.parse(readFileSync(input.inputManifestPath, "utf8")) as {
      cutoff_at: string;
    }).cutoff_at,
    sourceCutoff,
  );
});

test("source content hash drift fails before replacing an existing published set", async (t) => {
  const input = fixture(t);
  const paths = outputPaths(input.root, "existing-publication");
  const prior = {
    output: "PRIOR_JSONL\n",
    manifest: "PRIOR_MANIFEST\n",
    attestation: "PRIOR_ATTESTATION\n",
  };
  writeFileSync(paths.outputJsonlPath, prior.output, "utf8");
  writeFileSync(paths.outputManifestPath, prior.manifest, "utf8");
  writeFileSync(paths.attestationPath, prior.attestation, "utf8");
  writeFileSync(
    input.inputJsonlPath,
    Buffer.concat([readFileSync(input.inputJsonlPath), Buffer.from(" \n")]),
  );

  await assert.rejects(
    projectLegalSafeSnapshot({
      inputJsonlPath: input.inputJsonlPath,
      inputManifestPath: input.inputManifestPath,
      databasePath: input.databasePath,
      ...paths,
      legalContactUri: LEGAL_CONTACT_URI,
      cutoffAt: CUTOFF,
      now: NOW,
      approvalTrust: input.approvalTrust,
    }),
    /does not match its manifest/u,
  );
  assert.equal(readFileSync(paths.outputJsonlPath, "utf8"), prior.output);
  assert.equal(readFileSync(paths.outputManifestPath, "utf8"), prior.manifest);
  assert.equal(readFileSync(paths.attestationPath, "utf8"), prior.attestation);
  assert.deepEqual(
    readdirSync(input.root).filter((name) => /\.(?:tmp|bak)$/u.test(name)),
    [],
  );
});

function statBytes(path: string): number {
  return readFileSync(path).byteLength;
}
