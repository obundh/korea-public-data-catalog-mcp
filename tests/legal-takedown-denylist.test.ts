import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { canonicalJson } from "../scripts/inventory/canonical-metadata-snapshot-lib.js";
import {
  bindLegalSafeAttestationToTakedownDenylist,
  exportLegalTakedownDenylist,
  legalSuppressionMatchHmacSha256,
  verifyLegalTakedownDenylist,
} from "../scripts/inventory/legal-takedown-denylist-lib.js";

const CUTOFF = "2026-07-19T00:00:00.000Z";
const KEY_A = "a".repeat(32);
const KEY_B = "b".repeat(32);
const PRIVATE_TARGET =
  "https://private.example.test/person/private.person@example.test?id=991122-1234567";
const PRIVATE_REASON = "Delete private.person@example.test immediately";
const PRIVATE_CONTACT = "https://private.example.test/takedown?phone=010-1234-5678";

interface Fixture {
  root: string;
  databasePath: string;
}

interface InsertSuppressionInput {
  id: string;
  target: string;
  action?: "SUPPRESS_PUBLIC" | "QUARANTINE_RAW" | "PURGE_REQUESTED";
  effectiveAt?: string;
  expiresAt?: string | null;
  active?: 0 | 1;
}

function fixture(t: TestContext): Fixture {
  const root = mkdtempSync(resolve(tmpdir(), "legal-denylist-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const databasePath = resolve(root, "inventory.sqlite3");
  const database = new DatabaseSync(databasePath);
  database.exec(readFileSync(resolve("inventory/schema.sql"), "utf8"));
  database.close();
  return { root, databasePath };
}

function insertSource(database: DatabaseSync, sourceId: string): void {
  database.prepare(
    `INSERT OR IGNORE INTO source_registry (
       source_id, name, official_owner, base_url, authority_level,
       collector_type, review_state, discovered_from
     ) VALUES (?, 'Fixture', 'Fixture owner', 'https://example.go.kr/',
               'OWNER', 'MANUAL_REVIEW', 'OFFICIAL_URL_VERIFIED', 'fixture')`,
  ).run(sourceId);
}

function insertSuppression(
  database: DatabaseSync,
  input: InsertSuppressionInput,
): void {
  insertSource(database, input.target);
  database.prepare(
    `INSERT INTO legal_suppression (
       suppression_id, target_type, source_id, action, reason, contact_ref,
       effective_at, expires_at, active, created_at, updated_at
     ) VALUES (?, 'SOURCE', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.target,
    input.action ?? "SUPPRESS_PUBLIC",
    PRIVATE_REASON,
    PRIVATE_CONTACT,
    input.effectiveAt ?? "2026-07-18T00:00:00.000Z",
    input.expiresAt ?? null,
    input.active ?? 1,
    "2026-07-18T00:00:00.000Z",
    "2026-07-18T00:00:00.000Z",
  );
}

function populateMixedState(databasePath: string): void {
  const database = new DatabaseSync(databasePath);
  insertSuppression(database, {
    id: "private-active-1",
    target: PRIVATE_TARGET,
  });
  insertSuppression(database, {
    id: "private-active-2",
    target: PRIVATE_TARGET,
    action: "PURGE_REQUESTED",
  });
  insertSuppression(database, {
    id: "private-active-duplicate-action",
    target: PRIVATE_TARGET,
  });
  insertSuppression(database, {
    id: "private-revoked",
    target: "revoked-private.person@example.test",
    active: 0,
  });
  insertSuppression(database, {
    id: "private-expired",
    target: "expired-private.person@example.test",
    expiresAt: CUTOFF,
  });
  insertSuppression(database, {
    id: "private-future",
    target: "future-private.person@example.test",
    effectiveAt: "2026-07-20T00:00:00.000Z",
  });
  database.close();
}

function paths(root: string, prefix: string) {
  return {
    artifactPath: resolve(root, `${prefix}.denylist.json`),
    manifestPath: resolve(root, `${prefix}.denylist.manifest.json`),
  };
}

function exportFixture(
  input: Fixture,
  prefix: string,
  hmacKey: string = KEY_A,
) {
  return exportLegalTakedownDenylist({
    databasePath: input.databasePath,
    ...paths(input.root, prefix),
    cutoffAt: CUTOFF,
    hmacKey,
  });
}

test("active cutoff state is deterministic, private values stay hidden, and duplicate/conflicting deny actions merge fail-closed", (t) => {
  const input = fixture(t);
  populateMixedState(input.databasePath);
  const first = exportFixture(input, "first");
  const second = exportFixture(input, "second");
  const firstPaths = paths(input.root, "first");
  const secondPaths = paths(input.root, "second");

  assert.deepEqual(second, first);
  assert.deepEqual(
    readFileSync(secondPaths.artifactPath),
    readFileSync(firstPaths.artifactPath),
  );
  assert.deepEqual(
    readFileSync(secondPaths.manifestPath),
    readFileSync(firstPaths.manifestPath),
  );
  assert.equal(first.manifest.entry_count, 1);
  assert.equal(first.artifact.entries.length, 1);
  assert.deepEqual(first.artifact.entries[0]?.actions, [
    "PURGE_REQUESTED",
    "SUPPRESS_PUBLIC",
  ]);
  assert.equal(
    first.artifact.entries[0]?.suppression_id_hmac_sha256.length,
    3,
  );
  assert.equal(
    first.artifact.entries[0]?.match_hmac_sha256,
    legalSuppressionMatchHmacSha256(KEY_A, "SOURCE", PRIVATE_TARGET),
  );

  const publicBytes = Buffer.concat([
    readFileSync(firstPaths.artifactPath),
    readFileSync(firstPaths.manifestPath),
  ]).toString("utf8");
  for (const forbidden of [
    PRIVATE_TARGET,
    PRIVATE_REASON,
    PRIVATE_CONTACT,
    "private.person@example.test",
    "010-1234-5678",
    "991122-1234567",
    "private-active-1",
    "private-revoked",
    "revoked-private.person@example.test",
    "expired-private.person@example.test",
    "future-private.person@example.test",
    createHash("sha256").update(PRIVATE_TARGET).digest("hex"),
  ]) {
    assert.equal(publicBytes.includes(forbidden), false, forbidden);
  }
  assert.deepEqual(
    verifyLegalTakedownDenylist(firstPaths),
    first,
  );

  const legalStateSha256 = "c".repeat(64);
  const binding = bindLegalSafeAttestationToTakedownDenylist(
    {
      cutoff_at: CUTOFF,
      evaluated_at: CUTOFF,
      legal_state_sha256: legalStateSha256,
    },
    first.manifest,
  );
  assert.equal(binding.legal_state_sha256, legalStateSha256);
  assert.equal(
    binding.denylist_state_binding_sha256,
    first.manifest.denylist_state_binding_sha256,
  );
  assert.match(binding.release_binding_sha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(
    bindLegalSafeAttestationToTakedownDenylist(
      {
        cutoff_at: CUTOFF,
        evaluated_at: CUTOFF,
        legal_state_sha256: legalStateSha256,
      },
      first.manifest,
    ),
    binding,
  );
  assert.notEqual(
    bindLegalSafeAttestationToTakedownDenylist(
      {
        cutoff_at: CUTOFF,
        evaluated_at: CUTOFF,
        legal_state_sha256: "d".repeat(64),
      },
      first.manifest,
    ).release_binding_sha256,
    binding.release_binding_sha256,
  );
  assert.throws(
    () => bindLegalSafeAttestationToTakedownDenylist(
      {
        cutoff_at: CUTOFF,
        evaluated_at: "2026-07-20T00:00:00.000Z",
        legal_state_sha256: legalStateSha256,
      },
      first.manifest,
    ),
    /denylist evaluation predates/u,
  );

  const laterDenylist = exportLegalTakedownDenylist({
    databasePath: input.databasePath,
    ...paths(input.root, "later-denylist"),
    cutoffAt: "2026-07-20T00:00:00.000Z",
    hmacKey: KEY_A,
  });
  const laterBinding = bindLegalSafeAttestationToTakedownDenylist(
    {
      cutoff_at: CUTOFF,
      evaluated_at: CUTOFF,
      legal_state_sha256: legalStateSha256,
    },
    laterDenylist.manifest,
  );
  assert.equal(laterBinding.source_cutoff_at, CUTOFF);
  assert.equal(laterBinding.legal_evaluated_at, CUTOFF);
  assert.equal(
    laterBinding.denylist_evaluated_at,
    "2026-07-20T00:00:00.000Z",
  );

  // Replacing an existing pair exercises the two-file atomic replacement path.
  assert.deepEqual(exportFixture(input, "first"), first);
  assert.deepEqual(verifyLegalTakedownDenylist(firstPaths), first);
});

test("rotating the mandatory HMAC key rotates target, state, content, and manifest digests", (t) => {
  const input = fixture(t);
  populateMixedState(input.databasePath);
  const keyA = exportFixture(input, "key-a", KEY_A);
  const keyB = exportFixture(input, "key-b", KEY_B);
  assert.notEqual(
    keyA.artifact.entries[0]?.match_hmac_sha256,
    keyB.artifact.entries[0]?.match_hmac_sha256,
  );
  assert.notEqual(
    keyA.manifest.source_database_state_hmac_sha256,
    keyB.manifest.source_database_state_hmac_sha256,
  );
  assert.notEqual(
    keyA.manifest.key_verification_hmac_sha256,
    keyB.manifest.key_verification_hmac_sha256,
  );
  assert.notEqual(keyA.manifest.content_sha256, keyB.manifest.content_sha256);
  assert.notEqual(keyA.manifest.manifest_sha256, keyB.manifest.manifest_sha256);
});

test("missing or undersized keys fail before any output is created", (t) => {
  const input = fixture(t);
  populateMixedState(input.databasePath);
  const missing = paths(resolve(input.root, "missing-parent"), "missing");
  assert.throws(
    () => exportLegalTakedownDenylist({
      databasePath: input.databasePath,
      ...missing,
      cutoffAt: CUTOFF,
      hmacKey: undefined as unknown as string,
    }),
    /hmacKey is required/u,
  );
  assert.equal(existsSync(missing.artifactPath), false);
  assert.equal(existsSync(missing.manifestPath), false);

  const short = paths(resolve(input.root, "short-parent"), "short");
  assert.throws(
    () => exportLegalTakedownDenylist({
      databasePath: input.databasePath,
      ...short,
      cutoffAt: CUTOFF,
      hmacKey: "too-short",
    }),
    /at least 32 bytes/u,
  );
  assert.equal(existsSync(short.artifactPath), false);
  assert.equal(existsSync(short.manifestPath), false);
});

test("artifact and manifest tampering are rejected", (t) => {
  const input = fixture(t);
  populateMixedState(input.databasePath);
  const result = exportFixture(input, "tamper");
  const output = paths(input.root, "tamper");
  const originalArtifact = readFileSync(output.artifactPath);
  const originalManifest = readFileSync(output.manifestPath);

  const artifact = JSON.parse(originalArtifact.toString("utf8")) as {
    entries: Array<{ match_hmac_sha256: string }>;
  };
  artifact.entries[0]!.match_hmac_sha256 = "e".repeat(64);
  writeFileSync(output.artifactPath, `${canonicalJson(artifact)}\n`);
  assert.throws(
    () => verifyLegalTakedownDenylist(output),
    /does not match its manifest/u,
  );

  writeFileSync(output.artifactPath, originalArtifact);
  const manifest = JSON.parse(originalManifest.toString("utf8")) as {
    entry_count: number;
  };
  manifest.entry_count = result.manifest.entry_count + 1;
  writeFileSync(output.manifestPath, `${canonicalJson(manifest)}\n`);
  assert.throws(
    () => verifyLegalTakedownDenylist(output),
    /(state binding hash mismatch|self-hash mismatch)/u,
  );
});

test("malformed active timing fails closed instead of silently omitting a suppression", (t) => {
  const input = fixture(t);
  const database = new DatabaseSync(input.databasePath);
  insertSuppression(database, {
    id: "invalid-active-time",
    target: PRIVATE_TARGET,
    effectiveAt: "not-a-time",
  });
  database.close();
  const output = paths(input.root, "invalid-time");
  assert.throws(
    () => exportLegalTakedownDenylist({
      databasePath: input.databasePath,
      ...output,
      cutoffAt: CUTOFF,
      hmacKey: KEY_A,
    }),
    /effective_at/u,
  );
  assert.equal(existsSync(output.artifactPath), false);
  assert.equal(existsSync(output.manifestPath), false);
});
