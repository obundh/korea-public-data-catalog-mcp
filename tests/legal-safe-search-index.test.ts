import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { LEGAL_POLICY_VERSION } from "../src/legal-compliance.js";
import {
  SNAPSHOT_VERSION,
  canonicalJson,
} from "../scripts/inventory/canonical-metadata-snapshot-lib.js";
import {
  buildLegalSafeSearchIndex,
  LEGAL_SAFE_RUNTIME_INDEX_VERSION,
  LEGAL_SAFE_SEARCH_INDEX_VERSION,
  type BuildLegalSafeSearchIndexOptions,
} from "../scripts/inventory/legal-safe-search-index-lib.js";
import {
  LEGAL_SAFE_ATTESTATION_VERSION,
  LEGAL_SAFE_SNAPSHOT_VERSION,
  type LegalSafeSnapshotAttestation,
  type LegalSafeSnapshotManifest,
  type LegalSafeSnapshotRecord,
} from "../scripts/inventory/legal-safe-snapshot-lib.js";
import { LEGAL_RIGHTS_APPROVAL_VERSION } from "../scripts/inventory/legal-rights-approval-lib.js";
import { LEGAL_RIGHTS_DECISION_VERSION } from "../scripts/inventory/legal-rights-decision-version.js";
import { SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION } from "../scripts/inventory/source-collection-authorization-lib.js";

const CUTOFF_AT = "2026-07-18T14:59:59.000Z";
const EVALUATED_AT = "2026-07-19T00:00:00.000Z";
const REVIEWED_AT = "2026-07-18T00:00:00.000Z";
const NEXT_REVIEW_AT = "2099-01-01T00:00:00.000Z";
const DENYLIST_BINDING = "d".repeat(64);
const ORIGINAL_DESCRIPTION_SENTINEL = "original free-form source description sentinel";
const ORIGINAL_EMAIL_SENTINEL = "owner@example.test";
const RAW_LICENSE_SENTINEL = "raw-license-clause-sentinel";

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function description(record: {
  provider: { name: string | null };
  classification: string | null;
  metadata: { formats: string[]; update_cycle: string | null };
  record_kind: LegalSafeSnapshotRecord["record_kind"];
}): string {
  const facts: string[] = [];
  if (record.provider.name) facts.push(`\uC81C\uACF5\uAE30\uAD00: ${record.provider.name}`);
  if (record.classification) facts.push(`\uBD84\uB958: ${record.classification}`);
  if (record.metadata.formats.length > 0) {
    facts.push(`\uD615\uC2DD: ${record.metadata.formats.join(", ")}`);
  }
  if (record.metadata.update_cycle) {
    facts.push(`\uAC31\uC2E0\uC8FC\uAE30: ${record.metadata.update_cycle}`);
  }
  if (facts.length === 0) facts.push(`\uB808\uCF54\uB4DC \uC720\uD615: ${record.record_kind}`);
  return `${facts.join(" \u00B7 ")}.`;
}

function safeRecord(input: {
  id: string;
  kind: "access_unit" | "dataset";
  title: string;
  externalId: string;
  field: string;
}): LegalSafeSnapshotRecord {
  const partial = {
    provider: { code: "FIXTURE", name: "Fixture Agency" },
    classification: "transport",
    metadata: { formats: ["JSON"], update_cycle: "daily" },
    record_kind: input.kind,
  };
  return {
    schema_version: LEGAL_SAFE_SNAPSHOT_VERSION,
    canonical_record_id: input.id,
    record_kind: input.kind,
    source: {
      source_id: "fixture-source",
      external_id: input.externalId,
      record_type: input.kind.toUpperCase(),
    },
    title: input.title,
    description: description(partial),
    provider: partial.provider,
    official_landing_url: `https://fixture.example/data/${input.externalId}`,
    classification: partial.classification,
    access_type: input.kind === "access_unit" ? "API" : null,
    metadata: partial.metadata,
    fields: { names: [input.field], authoritative: true },
    join_keys: [
      {
        key: "station_code",
        basis: "EXPLICIT_FIELD_NAME_CANDIDATE",
        confidence: "CANDIDATE",
      },
    ],
    rights: {
      rights_status: "VERIFIED_OPEN",
      license_code: "KOGL_1",
      scope: "METADATA_AND_SCHEMA",
      personal_data_status: "NONE_EVIDENCED",
      third_party_rights_status: "NONE_EVIDENCED",
      obligations: ["ATTRIBUTION_REQUIRED"],
      evidence: [
        {
          official_url: "https://fixture.example/terms",
          artifact_id: `terms-${input.externalId}`,
          artifact_sha256: hash(`artifact:${input.id}`),
          selected_text_sha256: hash(`selection:${input.id}`),
          captured_at: REVIEWED_AT,
        },
      ],
      reviewed_at: REVIEWED_AT,
      next_review_at: NEXT_REVIEW_AT,
      decision_sha256: hash(`decision:${input.id}`),
      recommendation_eligible: true,
    },
    provenance: {
      observation_id: `observation:${input.id}`,
      payload_sha256: hash(`payload:${input.id}`),
      source_projection_rule_version: SNAPSHOT_VERSION,
    },
  };
}

function records(): LegalSafeSnapshotRecord[] {
  return [
    safeRecord({
      id: "access_unit:fixture-source:api:arrivals",
      kind: "access_unit",
      title: "Transit arrival API",
      externalId: "arrivals",
      field: "arrival_time",
    }),
    safeRecord({
      id: "dataset:fixture-source:dataset:stops",
      kind: "dataset",
      title: "Transit stops",
      externalId: "stops",
      field: "station_code",
    }),
  ].sort((left, right) =>
    left.canonical_record_id < right.canonical_record_id ? -1 : 1,
  );
}

interface SafeFixture {
  root: string;
  jsonlPath: string;
  manifestPath: string;
  attestationPath: string;
  manifest: LegalSafeSnapshotManifest;
  attestation: LegalSafeSnapshotAttestation;
  rows: unknown[];
}

function writeSafeFixture(
  root: string,
  rows: unknown[] = records(),
  mutateCommon?: (common: Record<string, unknown>) => void,
): SafeFixture {
  mkdirSync(root, { recursive: true });
  const jsonl = rows.length === 0
    ? ""
    : `${rows.map((row) => canonicalJson(row)).join("\n")}\n`;
  const jsonlPath = resolve(root, "safe.jsonl");
  const manifestPath = resolve(root, "safe.manifest.json");
  const attestationPath = resolve(root, "safe.attestation.json");
  const common: Record<string, unknown> = {
    source_snapshot_version: SNAPSHOT_VERSION,
    source_epoch_id: "fixture-epoch",
    cutoff_at: CUTOFF_AT,
    evaluated_at: EVALUATED_AT,
    legal_valid_until: rows.length > 0 ? NEXT_REVIEW_AT : null,
    source_content_sha256: hash("source content"),
    source_manifest_sha256: hash("source manifest"),
    legal_policy_version: LEGAL_POLICY_VERSION,
    legal_contact_uri: "https://fixture.example/legal",
    legal_rights_decision_version: LEGAL_RIGHTS_DECISION_VERSION,
    legal_rights_approval_version: LEGAL_RIGHTS_APPROVAL_VERSION,
    legal_rights_approval_policy_version: LEGAL_POLICY_VERSION,
    legal_rights_approval_keyring_sha256: hash("fixture approval keyring"),
    legal_rights_required_independent_approvals: 2,
    legal_rights_approved_emitted_record_count: rows.length,
    source_collection_authorization_decision_version:
      SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION,
    source_collection_authorization_approval_policy_version:
      LEGAL_POLICY_VERSION,
    source_collection_authorization_approval_keyring_sha256:
      hash("fixture approval keyring"),
    source_collection_authorization_required_independent_approvals: 2,
    source_collection_authorization_evaluated_source_count: 1,
    source_collection_authorization_verified_source_count: 1,
    source_collection_authorization_emitted_source_count:
      rows.length > 0 ? 1 : 0,
    source_collection_authorization_emitted_record_count: rows.length,
    legal_state_sha256: hash("legal state"),
    input_count: rows.length + 2,
    emitted: rows.length,
    suppressed_unknown: 1,
    suppressed_restricted: 1,
    suppressed_personal: 0,
    suppressed_stale_or_invalid: 0,
    suppressed_other: 0,
    output_sha256: hash(jsonl),
    output_bytes: Buffer.byteLength(jsonl),
    output_count: rows.length,
    reconciliation_valid: true,
  };
  mutateCommon?.(common);
  const unsignedAttestation = {
    attestation_version: LEGAL_SAFE_ATTESTATION_VERSION,
    status: "PASS" as const,
    assessment_mode: "PER_OBSERVATION_PAYLOAD_HASH_EXACT_V1" as const,
    projection_mode: "RIGHTS_FILTERED_RECONSTRUCTED_METADATA_V1" as const,
    guarantees: [
      "NO_SOURCE_DESCRIPTION_COPIED",
      "NO_RAW_LICENSE_COPIED",
      "NO_RAW_TERMS_COPIED",
      "CONTROLLED_OBLIGATION_CODES_ONLY",
      "POTENTIAL_PII_FIELDS_SUPPRESS_WHOLE_RECORD",
    ] as LegalSafeSnapshotAttestation["guarantees"],
    ...common,
  };
  const attestation = {
    ...unsignedAttestation,
    attestation_sha256: hash(canonicalJson(unsignedAttestation)),
  } as LegalSafeSnapshotAttestation;
  const manifestSummary = {
    snapshot_version: LEGAL_SAFE_SNAPSHOT_VERSION,
    ...common,
    attestation_sha256: attestation.attestation_sha256,
  };
  const manifest = {
    ...manifestSummary,
    summary_sha256: hash(canonicalJson(manifestSummary)),
  } as LegalSafeSnapshotManifest;
  writeFileSync(jsonlPath, jsonl, "utf8");
  writeFileSync(manifestPath, `${canonicalJson(manifest)}\n`, "utf8");
  writeFileSync(attestationPath, `${canonicalJson(attestation)}\n`, "utf8");
  return {
    root,
    jsonlPath,
    manifestPath,
    attestationPath,
    manifest,
    attestation,
    rows,
  };
}

function outputOptions(
  fixture: SafeFixture,
  prefix: string,
): BuildLegalSafeSearchIndexOptions {
  return {
    safeJsonlPath: fixture.jsonlPath,
    safeManifestPath: fixture.manifestPath,
    safeAttestationPath: fixture.attestationPath,
    takedownDenylistBindingSha256: DENYLIST_BINDING,
    outputDatabasePath: resolve(fixture.root, `${prefix}.sqlite3`),
    outputManifestPath: resolve(fixture.root, `${prefix}.manifest.json`),
  };
}

function temporaryRoot(t: TestContext, name: string): string {
  const root = mkdtempSync(resolve(tmpdir(), `${name}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("legal-safe search index is queryable, exact, leak-free, and byte deterministic", async (t) => {
  const root = temporaryRoot(t, "legal-safe-index");
  const fixture = writeSafeFixture(root);
  const firstOptions = outputOptions(fixture, "first");
  const secondOptions = outputOptions(fixture, "second");
  const first = await buildLegalSafeSearchIndex(firstOptions);
  const second = await buildLegalSafeSearchIndex(secondOptions);

  assert.equal(first.index_version, LEGAL_SAFE_SEARCH_INDEX_VERSION);
  assert.equal(first.runtime_index_version, LEGAL_SAFE_RUNTIME_INDEX_VERSION);
  assert.equal(first.record_count, 2);
  assert.equal(first.dataset_count, 1);
  assert.equal(first.access_unit_count, 1);
  assert.equal(first.source_count, 1);
  assert.equal(first.join_key_count, 2);
  assert.equal(first.assessment_count, 2);
  assert.equal(first.alias_count, 0);
  assert.equal(first.takedown_denylist_binding_sha256, DENYLIST_BINDING);
  assert.equal(first.sqlite_sha256, second.sqlite_sha256);
  assert.deepEqual(
    readFileSync(firstOptions.outputManifestPath),
    readFileSync(secondOptions.outputManifestPath),
  );

  const database = new DatabaseSync(firstOptions.outputDatabasePath, { readOnly: true });
  try {
    assert.equal(
      (database.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version,
      1,
    );
    const search = database
      .prepare(
        `SELECT records.canonical_record_id, records.title
         FROM record_search JOIN records USING (canonical_record_id)
         WHERE record_search MATCH ?
         ORDER BY records.canonical_record_id`,
      )
      .all("Transit") as unknown as Array<{
      canonical_record_id: string;
      title: string;
    }>;
    assert.equal(search.length, 2);
    assert.ok(search.some((row) => row.title === "Transit stops"));

    const gateRow = database
      .prepare("SELECT value_json FROM metadata WHERE key = 'legal_gate'")
      .get() as { value_json: string };
    const gate = JSON.parse(gateRow.value_json) as Record<string, unknown>;
    assert.equal(gate.status, "PASS");
    assert.equal(gate.snapshot_content_sha256, fixture.manifest.output_sha256);
    assert.equal(
      gate.assessment_mode,
      "PER_OBSERVATION_PAYLOAD_HASH_EXACT_V1",
    );
    assert.equal(
      gate.artifact_projection_mode,
      "RIGHTS_FILTERED_RECONSTRUCTED_METADATA_V1",
    );
    assert.equal(gate.legal_attestation_sha256, fixture.attestation.attestation_sha256);
    assert.equal(gate.legal_state_sha256, fixture.manifest.legal_state_sha256);
    assert.equal(gate.takedown_denylist_binding_sha256, DENYLIST_BINDING);
    assert.match(String(gate.binding_sha256), /^[a-f0-9]{64}$/u);
    const runtimeManifestRow = database
      .prepare("SELECT value_json FROM metadata WHERE key = 'canonical_manifest'")
      .get() as { value_json: string };
    const runtimeManifest = JSON.parse(runtimeManifestRow.value_json) as Record<
      string,
      unknown
    >;
    const { summary_sha256: runtimeSummarySha256, ...unsignedRuntimeManifest } =
      runtimeManifest;
    assert.equal(runtimeManifest.content_sha256, fixture.manifest.output_sha256);
    assert.equal(runtimeSummarySha256, hash(canonicalJson(unsignedRuntimeManifest)));

    const source = database.prepare(
      `SELECT source_id, name, official_owner, base_url, enumeration_url,
              auth_env_var, notes, record_count
       FROM sources`,
    ).get() as Record<string, unknown>;
    assert.deepEqual({ ...source }, {
      source_id: "fixture-source",
      name: "Fixture Agency",
      official_owner: "Fixture Agency",
      base_url: "https://fixture.example/",
      enumeration_url: null,
      auth_env_var: null,
      notes: "",
      record_count: 2,
    });

    const assessments = database
      .prepare(
        `SELECT r.canonical_record_id, r.license, r.record_json,
                a.assessed_payload_sha256, a.license_code,
                a.standard_license_sha256, a.rights_status,
                a.redistribution_scope, a.personal_data_status,
                a.third_party_rights_status, a.obligations_json,
                a.terms_evidence_json, a.reviewed_at, a.next_review_at,
                a.decision_sha256, a.recommendation_eligible
         FROM records r JOIN record_rights_assessment a USING (canonical_record_id)
         ORDER BY r.canonical_record_id`,
      )
      .all() as unknown as Array<Record<string, unknown>>;
    assert.equal(assessments.length, 2);
    for (const [index, assessment] of assessments.entries()) {
      const row = fixture.rows[index] as LegalSafeSnapshotRecord;
      assert.equal(assessment.canonical_record_id, row.canonical_record_id);
      assert.equal(assessment.license, "KOGL_1");
      assert.equal(assessment.license_code, "KOGL_1");
      assert.equal(assessment.standard_license_sha256, hash("KOGL_1"));
      assert.equal(assessment.assessed_payload_sha256, row.provenance.payload_sha256);
      assert.equal(assessment.rights_status, row.rights.rights_status);
      assert.equal(assessment.redistribution_scope, row.rights.scope);
      assert.equal(assessment.personal_data_status, row.rights.personal_data_status);
      assert.equal(
        assessment.third_party_rights_status,
        row.rights.third_party_rights_status,
      );
      assert.equal(assessment.obligations_json, canonicalJson(row.rights.obligations));
      assert.equal(assessment.terms_evidence_json, canonicalJson(row.rights.evidence));
      assert.equal(assessment.reviewed_at, row.rights.reviewed_at);
      assert.equal(assessment.next_review_at, row.rights.next_review_at);
      assert.equal(assessment.decision_sha256, row.rights.decision_sha256);
      assert.equal(assessment.recommendation_eligible, 1);
      assert.equal(assessment.record_json, canonicalJson(row));
      assert.equal(Object.hasOwn(JSON.parse(String(assessment.record_json)), "raw_license"), false);
    }
    assert.equal(
      (database.prepare("SELECT COUNT(*) AS count FROM aliases").get() as { count: number })
        .count,
      0,
    );
  } finally {
    database.close();
  }

  const databaseText = readFileSync(firstOptions.outputDatabasePath).toString("utf8");
  for (const forbidden of [
    ORIGINAL_DESCRIPTION_SENTINEL,
    ORIGINAL_EMAIL_SENTINEL,
    RAW_LICENSE_SENTINEL,
  ]) {
    assert.equal(databaseText.includes(forbidden), false, forbidden);
  }
});

test("unsafe text, raw fields, credentials, and filesystem paths are rejected before publication", async (t) => {
  const root = temporaryRoot(t, "legal-safe-index-unsafe");
  const cases: Array<{ name: string; mutate: (row: Record<string, unknown>) => void }> = [
    {
      name: "email",
      mutate: (row) => {
        row.title = `Contact ${ORIGINAL_EMAIL_SENTINEL}`;
      },
    },
    {
      name: "raw-description",
      mutate: (row) => {
        row.description = ORIGINAL_DESCRIPTION_SENTINEL;
      },
    },
    {
      name: "raw-license-field",
      mutate: (row) => {
        row.raw_license = RAW_LICENSE_SENTINEL;
      },
    },
    {
      name: "credential",
      mutate: (row) => {
        row.title = "api_key=super-secret-fixture-value";
      },
    },
    {
      name: "raw-terms-obligation",
      mutate: (row) => {
        const rights = row.rights as { obligations: string[] };
        rights.obligations = ["ATTRIBUTION_REQUIRED", "copy this raw terms paragraph"];
      },
    },
    {
      name: "path",
      mutate: (row) => {
        const rights = row.rights as { evidence: Array<Record<string, unknown>> };
        rights.evidence[0]!.artifact_id = "inventory/raw/legal/terms.html";
      },
    },
  ];
  for (const [index, item] of cases.entries()) {
    const caseRoot = resolve(root, `${index}-${item.name}`);
    const baseline = records().map((row) => structuredClone(row)) as unknown as Array<
      Record<string, unknown>
    >;
    item.mutate(baseline[0]!);
    const fixture = writeSafeFixture(caseRoot, baseline);
    const options = outputOptions(fixture, "unsafe");
    await assert.rejects(() => buildLegalSafeSearchIndex(options), /safe record|forbidden|personal|credential|path|description/iu);
    assert.equal(existsSync(options.outputDatabasePath), false, item.name);
    assert.equal(existsSync(options.outputManifestPath), false, item.name);
  }
});

test("attestation, count, content hash, legacy PASS, and denylist binding tampering fail closed", async (t) => {
  const root = temporaryRoot(t, "legal-safe-index-tamper");

  const attestationFixture = writeSafeFixture(resolve(root, "attestation"));
  const attestation = JSON.parse(
    readFileSync(attestationFixture.attestationPath, "utf8"),
  ) as Record<string, unknown>;
  attestation.legal_state_sha256 = "a".repeat(64);
  writeFileSync(
    attestationFixture.attestationPath,
    `${canonicalJson(attestation)}\n`,
    "utf8",
  );
  await assert.rejects(
    () => buildLegalSafeSearchIndex(outputOptions(attestationFixture, "out")),
    /self hash|common summaries/u,
  );

  const countFixture = writeSafeFixture(
    resolve(root, "count"),
    records(),
    (common) => {
      common.output_count = Number(common.output_count) + 1;
    },
  );
  await assert.rejects(
    () => buildLegalSafeSearchIndex(outputOptions(countFixture, "out")),
    /reconciliation|count/u,
  );

  const missingValidityFixture = writeSafeFixture(
    resolve(root, "missing-validity"),
    records(),
    (common) => {
      common.legal_valid_until = null;
    },
  );
  await assert.rejects(
    () => buildLegalSafeSearchIndex(
      outputOptions(missingValidityFixture, "out"),
    ),
    /reconciliation/u,
  );

  const rightsApprovalCountFixture = writeSafeFixture(
    resolve(root, "rights-approval-count"),
    records(),
    (common) => {
      common.legal_rights_approved_emitted_record_count = 1;
    },
  );
  await assert.rejects(
    () => buildLegalSafeSearchIndex(
      outputOptions(rightsApprovalCountFixture, "out"),
    ),
    /reconciliation/u,
  );

  const sourceAuthorizationCountFixture = writeSafeFixture(
    resolve(root, "source-authorization-count"),
    records(),
    (common) => {
      common.source_collection_authorization_verified_source_count = 0;
    },
  );
  await assert.rejects(
    () => buildLegalSafeSearchIndex(
      outputOptions(sourceAuthorizationCountFixture, "out"),
    ),
    /reconciliation/u,
  );

  const hashFixture = writeSafeFixture(resolve(root, "hash"));
  writeFileSync(
    hashFixture.jsonlPath,
    readFileSync(hashFixture.jsonlPath, "utf8").replace("Transit stops", "Transit stopz"),
    "utf8",
  );
  await assert.rejects(
    () => buildLegalSafeSearchIndex(outputOptions(hashFixture, "out")),
    /bytes or content hash/u,
  );

  const legacyFixture = writeSafeFixture(resolve(root, "legacy"));
  writeFileSync(
    legacyFixture.attestationPath,
    `${canonicalJson({ status: "PASS" })}\n`,
    "utf8",
  );
  await assert.rejects(
    () => buildLegalSafeSearchIndex(outputOptions(legacyFixture, "out")),
    /unexpected or missing fields/u,
  );

  const denylistFixture = writeSafeFixture(resolve(root, "denylist"));
  await assert.rejects(
    () =>
      buildLegalSafeSearchIndex({
        ...outputOptions(denylistFixture, "out"),
        takedownDenylistBindingSha256: "not-a-sha256",
      }),
    /takedownDenylistBindingSha256/u,
  );

  const expiredRows = records().map((row) => structuredClone(row));
  expiredRows[0]!.rights.next_review_at = "2026-07-18T12:00:00.000Z";
  const expiredFixture = writeSafeFixture(resolve(root, "expired"), expiredRows);
  await assert.rejects(
    () => buildLegalSafeSearchIndex(outputOptions(expiredFixture, "out")),
    /review window/u,
  );
});

test("failed rebuild leaves the previously installed database and manifest unchanged", async (t) => {
  const root = temporaryRoot(t, "legal-safe-index-atomic");
  const fixture = writeSafeFixture(root);
  const options = outputOptions(fixture, "published");
  await buildLegalSafeSearchIndex(options);
  const databaseBefore = readFileSync(options.outputDatabasePath);
  const manifestBefore = readFileSync(options.outputManifestPath);

  const unsafe = records().map((row) => structuredClone(row)) as unknown as Array<
    Record<string, unknown>
  >;
  unsafe[0]!.description = ORIGINAL_DESCRIPTION_SENTINEL;
  writeSafeFixture(root, unsafe);
  await assert.rejects(() => buildLegalSafeSearchIndex(options), /description/u);
  assert.deepEqual(readFileSync(options.outputDatabasePath), databaseBefore);
  assert.deepEqual(readFileSync(options.outputManifestPath), manifestBefore);
});
