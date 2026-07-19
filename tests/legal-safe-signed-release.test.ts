import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
} from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { LEGAL_POLICY_VERSION } from "../src/legal-compliance.js";
import { resolveVerifiedRuntimeLegalRelease } from "../src/legal-release-runtime.js";
import {
  SNAPSHOT_VERSION,
  canonicalJson,
} from "../scripts/inventory/canonical-metadata-snapshot-lib.js";
import {
  buildLegalSafeSearchIndex,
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
import { createLegalRightsApprovalTrustConfiguration } from "../scripts/inventory/legal-rights-keyring-lib.js";
import { SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION } from "../scripts/inventory/source-collection-authorization-lib.js";
import {
  publishLegalSafeSignedRelease,
  verifyLegalSafeSignedRelease,
  type PublishLegalSafeSignedReleaseOptions,
} from "../scripts/inventory/legal-safe-signed-release-lib.js";
import {
  bindLegalSafeAttestationToTakedownDenylist,
  exportLegalTakedownDenylist,
} from "../scripts/inventory/legal-takedown-denylist-lib.js";

const SOURCE_CUTOFF = "2026-07-18T14:59:59.000Z";
const LEGAL_EVALUATED = "2026-07-19T00:00:00.000Z";
const DENYLIST_EVALUATED = "2026-07-19T01:00:00.000Z";
const REVIEWED_AT = "2026-07-18T00:00:00.000Z";
const NEXT_REVIEW_AT = "2099-01-01T00:00:00.000Z";

function fixtureApprovalTrust() {
  const legal = generateKeyPairSync("ed25519");
  const privacy = generateKeyPairSync("ed25519");
  return createLegalRightsApprovalTrustConfiguration({
    policyVersion: LEGAL_POLICY_VERSION,
    requiredApprovals: 2,
    trustedKeys: {
      "fixture-approval-legal": {
        algorithm: "Ed25519",
        public_key: legal.publicKey,
        reviewer_ref: "reviewer:fixture_legal",
        allowed_reviewer_roles: ["LEGAL_REVIEWER"],
        status: "ACTIVE",
        valid_from: "2026-01-01T00:00:00.000Z",
        expires_at: null,
        revoked_at: null,
      },
      "fixture-approval-privacy": {
        algorithm: "Ed25519",
        public_key: privacy.publicKey,
        reviewer_ref: "reviewer:fixture_privacy",
        allowed_reviewer_roles: ["PRIVACY_REVIEWER"],
        status: "ACTIVE",
        valid_from: "2026-01-01T00:00:00.000Z",
        expires_at: null,
        revoked_at: null,
      },
    },
  });
}

const APPROVAL_TRUST = fixtureApprovalTrust();

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function temporaryRoot(t: TestContext): string {
  const root = mkdtempSync(resolve(tmpdir(), "signed-legal-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

interface Fixture {
  root: string;
  safeJsonlPath: string;
  safeManifestPath: string;
  safeAttestationPath: string;
  searchIndexPath: string;
  searchIndexManifestPath: string;
  denylistArtifactPath: string;
  denylistManifestPath: string;
}

function safeRecord(): LegalSafeSnapshotRecord {
  return {
    schema_version: LEGAL_SAFE_SNAPSHOT_VERSION,
    canonical_record_id: "dataset:fixture-source:dataset:stations",
    record_kind: "dataset",
    source: {
      source_id: "fixture-source",
      external_id: "stations",
      record_type: "DATASET",
    },
    title: "Transit stations",
    description: "\uC81C\uACF5\uAE30\uAD00: Fixture Agency \u00B7 \uBD84\uB958: transport \u00B7 \uD615\uC2DD: JSON \u00B7 \uAC31\uC2E0\uC8FC\uAE30: daily.",
    provider: { code: "FIXTURE", name: "Fixture Agency" },
    official_landing_url: "https://fixture.example/data/stations",
    classification: "transport",
    access_type: "FILE",
    metadata: { formats: ["JSON"], update_cycle: "daily" },
    fields: { names: ["station_code"], authoritative: true },
    join_keys: [],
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
          artifact_id: "fixture-terms",
          artifact_sha256: hash("fixture terms artifact"),
          selected_text_sha256: hash("fixture selected terms"),
          captured_at: REVIEWED_AT,
        },
      ],
      reviewed_at: REVIEWED_AT,
      next_review_at: NEXT_REVIEW_AT,
      decision_sha256: hash("fixture rights decision"),
      recommendation_eligible: true,
    },
    provenance: {
      observation_id: "fixture-observation",
      payload_sha256: hash("fixture payload"),
      source_projection_rule_version: SNAPSHOT_VERSION,
    },
  };
}

async function buildFixture(root: string, suppressSource = false): Promise<Fixture> {
  mkdirSync(root, { recursive: true });
  const record = safeRecord();
  const jsonl = `${canonicalJson(record)}\n`;
  const safeJsonlPath = resolve(root, "safe.jsonl");
  const safeManifestPath = resolve(root, "safe.manifest.json");
  const safeAttestationPath = resolve(root, "safe.attestation.json");
  writeFileSync(safeJsonlPath, jsonl, "utf8");
  const common = {
    source_snapshot_version: SNAPSHOT_VERSION,
    source_epoch_id: "fixture-epoch",
    cutoff_at: SOURCE_CUTOFF,
    evaluated_at: LEGAL_EVALUATED,
    legal_valid_until: NEXT_REVIEW_AT,
    source_content_sha256: hash("source content"),
    source_manifest_sha256: hash("source manifest"),
    legal_policy_version: LEGAL_POLICY_VERSION,
    legal_contact_uri: "https://fixture.example/legal",
    legal_rights_decision_version: LEGAL_RIGHTS_DECISION_VERSION,
    legal_rights_approval_version: LEGAL_RIGHTS_APPROVAL_VERSION,
    legal_rights_approval_policy_version: APPROVAL_TRUST.policyVersion,
    legal_rights_approval_keyring_sha256: APPROVAL_TRUST.keyringSha256,
    legal_rights_required_independent_approvals: APPROVAL_TRUST.requiredApprovals,
    legal_rights_approved_emitted_record_count: 1,
    source_collection_authorization_decision_version:
      SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION,
    source_collection_authorization_approval_policy_version:
      APPROVAL_TRUST.policyVersion,
    source_collection_authorization_approval_keyring_sha256:
      APPROVAL_TRUST.keyringSha256,
    source_collection_authorization_required_independent_approvals:
      APPROVAL_TRUST.requiredApprovals,
    source_collection_authorization_evaluated_source_count: 1,
    source_collection_authorization_verified_source_count: 1,
    source_collection_authorization_emitted_source_count: 1,
    source_collection_authorization_emitted_record_count: 1,
    legal_state_sha256: hash("fixture legal state"),
    input_count: 1,
    emitted: 1,
    suppressed_unknown: 0,
    suppressed_restricted: 0,
    suppressed_personal: 0,
    suppressed_stale_or_invalid: 0,
    suppressed_other: 0,
    output_sha256: hash(jsonl),
    output_bytes: Buffer.byteLength(jsonl),
    output_count: 1,
    reconciliation_valid: true as const,
  };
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
  const attestation: LegalSafeSnapshotAttestation = {
    ...unsignedAttestation,
    attestation_sha256: hash(canonicalJson(unsignedAttestation)),
  };
  const unsignedManifest = {
    snapshot_version: LEGAL_SAFE_SNAPSHOT_VERSION,
    ...common,
    attestation_sha256: attestation.attestation_sha256,
  };
  const manifest: LegalSafeSnapshotManifest = {
    ...unsignedManifest,
    summary_sha256: hash(canonicalJson(unsignedManifest)),
  };
  writeFileSync(safeManifestPath, `${canonicalJson(manifest)}\n`, "utf8");
  writeFileSync(safeAttestationPath, `${canonicalJson(attestation)}\n`, "utf8");

  const inventoryPath = resolve(root, "inventory.sqlite3");
  const inventory = new DatabaseSync(inventoryPath);
  inventory.exec(readFileSync(resolve("inventory/schema.sql"), "utf8"));
  if (suppressSource) {
    inventory.exec(`
      INSERT INTO source_registry (
        source_id, name, official_owner, base_url, authority_level,
        collector_type, review_state, discovered_from
      ) VALUES (
        'fixture-source', 'Fixture source', 'Fixture Agency',
        'https://fixture.example/', 'OWNER', 'MANUAL_REVIEW',
        'OFFICIAL_URL_VERIFIED', 'runtime-overlay-test'
      );
      INSERT INTO legal_suppression (
        suppression_id, target_type, source_id, action, reason, contact_ref,
        effective_at, active, created_at, updated_at
      ) VALUES (
        'fixture-source-suppression', 'SOURCE', 'fixture-source',
        'SUPPRESS_PUBLIC', 'test suppression', 'case:test',
        '${DENYLIST_EVALUATED}', 1, '${DENYLIST_EVALUATED}', '${DENYLIST_EVALUATED}'
      );
    `);
  }
  inventory.close();
  const denylistArtifactPath = resolve(root, "denylist.json");
  const denylistManifestPath = resolve(root, "denylist.manifest.json");
  const denylist = exportLegalTakedownDenylist({
    databasePath: inventoryPath,
    artifactPath: denylistArtifactPath,
    manifestPath: denylistManifestPath,
    cutoffAt: DENYLIST_EVALUATED,
    hmacKey: "fixture-denylist-hmac-key-material",
  });
  const binding = bindLegalSafeAttestationToTakedownDenylist(
    attestation,
    denylist.manifest,
  );
  const searchIndexPath = resolve(root, "safe-search.sqlite3");
  const searchIndexManifestPath = resolve(root, "safe-search.manifest.json");
  await buildLegalSafeSearchIndex({
    safeJsonlPath,
    safeManifestPath,
    safeAttestationPath,
    takedownDenylistBindingSha256: binding.release_binding_sha256,
    outputDatabasePath: searchIndexPath,
    outputManifestPath: searchIndexManifestPath,
  });
  return {
    root,
    safeJsonlPath,
    safeManifestPath,
    safeAttestationPath,
    searchIndexPath,
    searchIndexManifestPath,
    denylistArtifactPath,
    denylistManifestPath,
  };
}

function keyPair() {
  const pair = generateKeyPairSync("ed25519");
  return {
    privatePem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function publishOptions(
  fixture: Fixture,
  releaseRoot: string,
  releaseSequence: number,
  keys: ReturnType<typeof keyPair>,
): PublishLegalSafeSignedReleaseOptions {
  return {
    ...fixture,
    releaseRoot,
    releaseSequence,
    keyId: "fixture-key-1",
    privateKeyPem: keys.privatePem,
    trustedPublicKeys: { "fixture-key-1": keys.publicPem },
    approvalTrust: APPROVAL_TRUST,
    publishedAt: `2026-07-${19 + releaseSequence}T00:00:00.000Z`,
  };
}

test("signed legal-safe release publisher and verifier are fail-closed", async (t) => {
  const root = temporaryRoot(t);
  const fixture = await buildFixture(resolve(root, "inputs"));
  const keys = keyPair();
  const trusted = { "fixture-key-1": keys.publicPem };

  await t.test("valid release resolves index and denylist only after full verification and leaves legacy pointer untouched", async () => {
    const releaseRoot = resolve(root, "valid-release");
    const options = publishOptions(fixture, releaseRoot, 1, keys);
    // publish creates the root, so install legacy current.json immediately beforehand.
    mkdirSync(releaseRoot, { recursive: true });
    const legacyPointer = resolve(releaseRoot, "current.json");
    writeFileSync(legacyPointer, "LEGACY POINTER MUST NOT CHANGE\n", "utf8");
    const result = await publishLegalSafeSignedRelease(options);
    assert.equal(readFileSync(legacyPointer, "utf8"), "LEGACY POINTER MUST NOT CHANGE\n");
    assert.equal(result.release.release_sequence, 1);
    assert.equal(result.release.signature.algorithm, "Ed25519");
    assert.equal(result.pointer.signature.key_id, "fixture-key-1");
    assert.equal(result.searchIndexPath.endsWith("legal-safe-search.sqlite3"), true);
    assert.equal(result.denylistArtifactPath.endsWith("legal-takedown-denylist.json"), true);
    const verified = await verifyLegalSafeSignedRelease({
      releaseRoot,
      trustedPublicKeys: trusted,
      minimumSequence: 1,
    });
    assert.equal(verified.release.release_id, result.release.release_id);
  });

  await t.test("publisher requires the external approval keyring trust configuration", async () => {
    const releaseRoot = resolve(root, "missing-approval-trust-release");
    const options = publishOptions(fixture, releaseRoot, 1, keys);
    delete (options as Partial<PublishLegalSafeSignedReleaseOptions>).approvalTrust;
    await assert.rejects(
      publishLegalSafeSignedRelease(options),
      /external legal-rights approval keyring is required/u,
    );
    assert.equal(existsSync(resolve(releaseRoot, "current-legal.json")), false);
  });

  await t.test("publisher rejects approval commitments from a different external keyring", async () => {
    const releaseRoot = resolve(root, "mismatched-approval-trust-release");
    const options = publishOptions(fixture, releaseRoot, 1, keys);
    options.approvalTrust = fixtureApprovalTrust();
    await assert.rejects(
      publishLegalSafeSignedRelease(options),
      /legal-rights approval commitments do not match the external approval keyring/u,
    );
    assert.equal(existsSync(resolve(releaseRoot, "current-legal.json")), false);
  });

  await t.test("artifact tampering and a wrong trusted key are rejected", async () => {
    const releaseRoot = resolve(root, "tamper-release");
    const result = await publishLegalSafeSignedRelease(
      publishOptions(fixture, releaseRoot, 1, keys),
    );
    appendFileSync(result.searchIndexPath, Buffer.from([0]));
    await assert.rejects(
      verifyLegalSafeSignedRelease({ releaseRoot, trustedPublicKeys: trusted }),
      /bytes or SHA-256 mismatch/u,
    );

    const wrong = keyPair();
    await assert.rejects(
      verifyLegalSafeSignedRelease({
        releaseRoot: resolve(root, "valid-release"),
        trustedPublicKeys: { "fixture-key-1": wrong.publicPem },
      }),
      /signature verification failed/u,
    );
  });

  await t.test("minimumSequence rejects rollback to an older correctly signed pointer", async () => {
    const releaseRoot = resolve(root, "rollback-release");
    await publishLegalSafeSignedRelease(publishOptions(fixture, releaseRoot, 1, keys));
    const pointerPath = resolve(releaseRoot, "current-legal.json");
    const oldPointer = readFileSync(pointerPath);
    await publishLegalSafeSignedRelease(publishOptions(fixture, releaseRoot, 2, keys));
    const current = await verifyLegalSafeSignedRelease({
      releaseRoot,
      trustedPublicKeys: trusted,
      minimumSequence: 2,
    });
    assert.equal(current.release.release_sequence, 2);
    writeFileSync(pointerPath, oldPointer);
    const rolledBack = await verifyLegalSafeSignedRelease({
      releaseRoot,
      trustedPublicKeys: trusted,
    });
    assert.equal(rolledBack.release.release_sequence, 1);
    await assert.rejects(
      verifyLegalSafeSignedRelease({
        releaseRoot,
        trustedPublicKeys: trusted,
        minimumSequence: 2,
      }),
      /rollback detected/u,
    );
  });

  await t.test("traversal in current-legal is rejected before path resolution", async () => {
    const releaseRoot = resolve(root, "traversal-release");
    await publishLegalSafeSignedRelease(publishOptions(fixture, releaseRoot, 1, keys));
    const pointerPath = resolve(releaseRoot, "current-legal.json");
    const pointer = JSON.parse(readFileSync(pointerPath, "utf8")) as Record<string, unknown>;
    pointer.release_manifest = "../outside/release.json";
    writeFileSync(pointerPath, `${canonicalJson(pointer)}\n`, "utf8");
    await assert.rejects(
      verifyLegalSafeSignedRelease({ releaseRoot, trustedPublicKeys: trusted }),
      /traversal or is non-canonical/u,
    );
  });

  await t.test("a symlinked immutable release directory is rejected", async () => {
    const releaseRoot = resolve(root, "symlink-release");
    const result = await publishLegalSafeSignedRelease(
      publishOptions(fixture, releaseRoot, 1, keys),
    );
    const releaseDirectory = resolve(
      releaseRoot,
      "versions",
      result.release.release_id,
    );
    const heldDirectory = resolve(releaseRoot, ".held-release-directory");
    renameSync(releaseDirectory, heldDirectory);
    symlinkSync(heldDirectory, releaseDirectory, "junction");
    await assert.rejects(
      verifyLegalSafeSignedRelease({ releaseRoot, trustedPublicKeys: trusted }),
      /symlink/u,
    );
    rmSync(releaseDirectory, { recursive: true, force: true });
    renameSync(heldDirectory, releaseDirectory);
  });

  await t.test("failed candidate verification preserves the atomic current pointer and leaves no staging directory", async () => {
    const releaseRoot = resolve(root, "atomic-failure-release");
    await publishLegalSafeSignedRelease(publishOptions(fixture, releaseRoot, 1, keys));
    const pointerPath = resolve(releaseRoot, "current-legal.json");
    const before = readFileSync(pointerPath);
    const corruptIndex = resolve(root, "corrupt-index.sqlite3");
    copyFileSync(fixture.searchIndexPath, corruptIndex);
    appendFileSync(corruptIndex, Buffer.from([0]));
    const invalid = publishOptions(fixture, releaseRoot, 2, keys);
    invalid.searchIndexPath = corruptIndex;
    await assert.rejects(
      publishLegalSafeSignedRelease(invalid),
      /bytes or SHA-256 mismatch/u,
    );
    assert.deepEqual(readFileSync(pointerPath), before);
    assert.equal(
      readdirSync(resolve(releaseRoot, "versions")).some((name) =>
        name.startsWith(".legal-staging-") || name.startsWith("legal-2-"),
      ),
      false,
    );
  });

  await t.test("pointer commit failure cannot replace or partially rewrite the last verified pointer", async () => {
    const releaseRoot = resolve(root, "pointer-commit-failure-release");
    await publishLegalSafeSignedRelease(publishOptions(fixture, releaseRoot, 1, keys));
    const pointerPath = resolve(releaseRoot, "current-legal.json");
    const heldPointerPath = resolve(releaseRoot, ".held-current-legal.json");
    const before = readFileSync(pointerPath);

    // Publishing an update yields after it has verified the existing pointer. Replacing
    // the destination with a directory forces the final atomic rename to fail.
    const pending = publishLegalSafeSignedRelease(
      publishOptions(fixture, releaseRoot, 2, keys),
    );
    renameSync(pointerPath, heldPointerPath);
    mkdirSync(pointerPath);
    await assert.rejects(pending, /EPERM|EISDIR|EEXIST|rename|directory/iu);
    rmSync(pointerPath, { recursive: true, force: true });
    renameSync(heldPointerPath, pointerPath);

    assert.deepEqual(readFileSync(pointerPath), before);
    assert.equal(
      readdirSync(resolve(releaseRoot, "versions")).some((name) =>
        name.startsWith(".legal-staging-")
      ),
      false,
    );
    const verified = await verifyLegalSafeSignedRelease({
      releaseRoot,
      trustedPublicKeys: trusted,
      minimumSequence: 1,
    });
    assert.equal(verified.release.release_sequence, 1);
  });

  await t.test("non-Ed25519 publisher keys are rejected", async () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const options = publishOptions(fixture, resolve(root, "rsa-release"), 1, keys);
    options.privateKeyPem = rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    await assert.rejects(
      publishLegalSafeSignedRelease(options),
      /only an Ed25519 private PEM key/u,
    );
    assert.equal(existsSync(resolve(root, "rsa-release", "current-legal.json")), false);
  });
});

test("public runtime accepts only a signed release and applies the current denylist overlay", async (t) => {
  const root = temporaryRoot(t);
  const fixture = await buildFixture(resolve(root, "inputs"), true);
  const keys = keyPair();
  const releaseRoot = resolve(root, "runtime-release");
  const published = await publishLegalSafeSignedRelease(
    publishOptions(fixture, releaseRoot, 7, keys),
  );
  const environment = {
    KOREA_PUBLIC_DATA_LEGAL_RELEASE_ROOT: releaseRoot,
    KOREA_PUBLIC_DATA_LEGAL_RELEASE_TRUSTED_KEYS_JSON: JSON.stringify({
      "fixture-key-1": keys.publicPem,
    }),
    KOREA_PUBLIC_DATA_LEGAL_RELEASE_MIN_SEQUENCE: "7",
    KOREA_PUBLIC_DATA_TAKEDOWN_HMAC_KEY_BASE64: Buffer.from(
      "fixture-denylist-hmac-key-material",
      "utf8",
    ).toString("base64"),
  };
  const runtime = resolveVerifiedRuntimeLegalRelease(environment);
  let runtimeNow = Date.parse(DENYLIST_EVALUATED);
  const expiringRuntime = resolveVerifiedRuntimeLegalRelease(
    environment,
    () => runtimeNow,
  );
  try {
    expiringRuntime.assertUsable();
    runtimeNow = Date.parse(NEXT_REVIEW_AT);
    assert.throws(
      () => expiringRuntime.assertUsable(),
      /expired at 2099-01-01T00:00:00.000Z/u,
    );
  } finally {
    expiringRuntime.dispose();
  }
  try {
    assert.equal(runtime.release_id, published.release.release_id);
    assert.equal(runtime.legal_valid_until, NEXT_REVIEW_AT);
    assert.equal(runtime.search_index_path, published.searchIndexPath);
    assert.equal(runtime.isSuppressed("fixture-source", "fixture-observation"), true);
    assert.equal(runtime.isSuppressed("another-source", "another-observation"), false);
    runtime.assertUsable();
    const verifiedStats = statSync(runtime.search_index_path);
    utimesSync(
      runtime.search_index_path,
      verifiedStats.atime,
      new Date(verifiedStats.mtimeMs + 1_000),
    );
    assert.throws(
      () => runtime.assertUsable(),
      /changed after signature verification/u,
    );
  } finally {
    runtime.dispose();
  }
  assert.throws(
    () => runtime.isSuppressed("fixture-source", "fixture-observation"),
    /disposed/u,
  );
  assert.throws(
    () => resolveVerifiedRuntimeLegalRelease({
      ...environment,
      KOREA_PUBLIC_DATA_LEGAL_RELEASE_MIN_SEQUENCE: "8",
    }),
    /rollback/u,
  );
  assert.throws(
    () => resolveVerifiedRuntimeLegalRelease({
      ...environment,
      KOREA_PUBLIC_DATA_INDEX_PATH: fixture.searchIndexPath,
    }),
    /forbidden/u,
  );
  assert.throws(
    () => resolveVerifiedRuntimeLegalRelease({
      ...environment,
      KOREA_PUBLIC_DATA_TAKEDOWN_HMAC_KEY_BASE64: Buffer.alloc(32, 9).toString("base64"),
    }),
    /content binding|key|denylist/u,
  );
});
