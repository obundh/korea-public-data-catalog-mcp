import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { canonicalJson } from "../scripts/inventory/canonical-metadata-snapshot-lib.js";
import { createLegalRightsApprovalTrustConfiguration } from "../scripts/inventory/legal-rights-keyring-lib.js";
import {
  REQUIRED_SOURCE_AUTHORIZATION_SCOPES,
  createSourceCollectionAuthorizationApprovalEnvelope,
  resolveSourceCollectionAuthorization,
  sourceCollectionAuthorizationDecisionSha256,
  sourceRegistryAuthorizationBindingSha256,
  type AutomationAccessMode,
  type RobotsAccessStatus,
  type SourceAuthorizationEvidence,
  type SourceAuthorizationStatus,
} from "../scripts/inventory/source-collection-authorization-lib.js";
import { LEGAL_POLICY_VERSION } from "../src/legal-compliance.js";

const REVIEWED_AT = "2026-07-01T00:00:00.000Z";
const APPROVED_AT = "2026-07-02T00:00:00.000Z";
const NOW = "2026-07-20T00:00:00.000Z";
const NEXT_REVIEW_AT = "2027-01-01T00:00:00.000Z";
const SOURCE_ID = "official-fixture-source";
const BASE_URL = "https://example.go.kr/";
const ENUMERATION_URL = "https://example.go.kr/catalog";

function hash(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function trustFixture() {
  const first = generateKeyPairSync("ed25519");
  const second = generateKeyPairSync("ed25519");
  return {
    privateKeys: [first.privateKey, second.privateKey] as const,
    trust: createLegalRightsApprovalTrustConfiguration({
      policyVersion: LEGAL_POLICY_VERSION,
      requiredApprovals: 2,
      trustedKeys: {
        "source-review-key-1": {
          algorithm: "Ed25519",
          public_key: first.publicKey,
          reviewer_ref: "reviewer:source_legal_one",
          allowed_reviewer_roles: ["SOURCE_LEGAL_REVIEWER"],
          status: "ACTIVE",
          valid_from: "2026-01-01T00:00:00.000Z",
          expires_at: "2028-01-01T00:00:00.000Z",
          revoked_at: null,
        },
        "source-review-key-2": {
          algorithm: "Ed25519",
          public_key: second.publicKey,
          reviewer_ref: "reviewer:source_legal_two",
          allowed_reviewer_roles: ["SOURCE_LEGAL_REVIEWER"],
          status: "ACTIVE",
          valid_from: "2026-01-01T00:00:00.000Z",
          expires_at: "2028-01-01T00:00:00.000Z",
          revoked_at: null,
        },
      },
    }),
  };
}

interface FixtureOptions {
  insertAuthorization?: boolean;
  insertApprovals?: boolean;
  authorizationStatus?: SourceAuthorizationStatus;
  automatedAccessAllowed?: boolean;
  metadataPublicationAllowed?: boolean;
  automationAccessMode?: AutomationAccessMode;
  robotsAccessStatus?: RobotsAccessStatus;
  nextReviewAt?: string;
  robotsOfficialUrl?: string;
}

interface Fixture {
  root: string;
  databasePath: string;
  termsPath: string;
  robotsPath: string;
  decisionSha256: string | null;
  trust: ReturnType<typeof trustFixture>["trust"];
}

function addEvidenceArtifact(input: {
  database: DatabaseSync;
  root: string;
  artifactId: string;
  officialUrl: string;
  content: string;
}): { path: string; evidence: SourceAuthorizationEvidence } {
  const bytes = Buffer.from(input.content, "utf8");
  const digest = hash(bytes);
  const path = resolve(input.root, `${input.artifactId}.txt`);
  writeFileSync(path, bytes);
  input.database.prepare(
    `INSERT INTO raw_artifact (
      artifact_id, run_id, source_id, official_url, local_path, fetched_at,
      mime_type, byte_length, sha256, row_count
    ) VALUES (?, 'run-1', ?, ?, ?, ?, 'text/plain', ?, ?, NULL)`,
  ).run(
    input.artifactId,
    SOURCE_ID,
    input.officialUrl,
    path,
    REVIEWED_AT,
    bytes.byteLength,
    digest,
  );
  input.database.prepare(
    `UPDATE raw_artifact_governance
     SET artifact_class = 'INTERNAL_EVIDENCE', retention_class = 'EVIDENCE',
         access_scope = 'LEGAL_ONLY', pii_scan_status = 'PASS',
         secret_scan_status = 'PASS', redaction_status = 'NOT_REQUIRED',
         takedown_status = 'NONE', updated_at = ?
     WHERE artifact_id = ?`,
  ).run(REVIEWED_AT, input.artifactId);
  return {
    path,
    evidence: {
      official_url: input.officialUrl,
      artifact_id: input.artifactId,
      artifact_sha256: digest,
      selected_text_sha256: digest,
      captured_at: REVIEWED_AT,
      selection_byte_start: 0,
      selection_byte_end: bytes.byteLength,
    },
  };
}

function fixture(t: TestContext, options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(resolve(tmpdir(), "source-authorization-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const databasePath = resolve(root, "inventory.sqlite3");
  const database = new DatabaseSync(databasePath);
  database.exec(readFileSync(resolve("inventory/schema.sql"), "utf8"));
  database.exec(`
    INSERT INTO census_epoch (
      epoch_id, cutoff_at, scope_policy_version, state, created_at
    ) VALUES ('epoch-1', '${REVIEWED_AT}', 'fixture-v1', 'OPEN', '${REVIEWED_AT}');
    INSERT INTO source_registry (
      source_id, name, official_owner, base_url, authority_level,
      collector_type, enumeration_url, review_state, enabled,
      discovered_from, notes
    ) VALUES (
      '${SOURCE_ID}', 'Official fixture', 'Fixture authority', '${BASE_URL}',
      'OWNER', 'PAGE', '${ENUMERATION_URL}', 'ENUMERATION_VERIFIED', 1,
      'fixture', ''
    );
    INSERT INTO crawl_run (
      run_id, epoch_id, source_id, mode, collector_version, parser_version,
      started_at, finished_at, status
    ) VALUES (
      'run-1', 'epoch-1', '${SOURCE_ID}', 'FULL', 'fixture', 'fixture',
      '${REVIEWED_AT}', '${REVIEWED_AT}', 'COMPLETE'
    );
  `);
  const terms = addEvidenceArtifact({
    database,
    root,
    artifactId: "terms-artifact",
    officialUrl: "https://example.go.kr/terms/metadata",
    content: "The reviewed terms expressly permit public metadata enumeration and reconstructed metadata publication.",
  });
  const robots = addEvidenceArtifact({
    database,
    root,
    artifactId: "robots-artifact",
    officialUrl: options.robotsOfficialUrl ?? "https://example.go.kr/robots.txt",
    content: "User-agent: *\nAllow: /catalog\n",
  });
  const trustData = trustFixture();
  let decisionSha256: string | null = null;
  if (options.insertAuthorization !== false) {
    const decision = {
      authorization_id: "source-auth-1",
      source_id: SOURCE_ID,
      source_registry_sha256: sourceRegistryAuthorizationBindingSha256({
        source_id: SOURCE_ID,
        base_url: BASE_URL,
        enumeration_url: ENUMERATION_URL,
      }),
      authorization_status: options.authorizationStatus ?? "AUTHORIZED",
      authorized_scopes: [...REQUIRED_SOURCE_AUTHORIZATION_SCOPES],
      automated_access_allowed: options.automatedAccessAllowed ?? true,
      metadata_publication_allowed: options.metadataPublicationAllowed ?? true,
      automation_access_mode: options.automationAccessMode ?? "WEB_PAGE_CRAWL",
      robots_access_status: options.robotsAccessStatus ?? "ALLOWED",
      terms_evidence: [terms.evidence],
      robots_evidence: [robots.evidence],
      assessment_basis: "HUMAN_REVIEW_OF_EXACT_OFFICIAL_TERMS_AND_ROBOTS_EVIDENCE",
      reviewed_at: REVIEWED_AT,
      next_review_at: options.nextReviewAt ?? NEXT_REVIEW_AT,
      enabled: true,
    } as const;
    decisionSha256 = sourceCollectionAuthorizationDecisionSha256(decision);
    database.prepare(
      `INSERT INTO source_collection_authorization (
        authorization_id, source_id, source_registry_sha256,
        authorization_status, authorized_scopes_json,
        automated_access_allowed, metadata_publication_allowed,
        automation_access_mode, robots_access_status,
        terms_evidence_json, robots_evidence_json,
        assessment_basis, reviewed_at, next_review_at, decision_sha256, enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    ).run(
      decision.authorization_id,
      decision.source_id,
      decision.source_registry_sha256,
      decision.authorization_status,
      canonicalJson(decision.authorized_scopes),
      decision.automated_access_allowed ? 1 : 0,
      decision.metadata_publication_allowed ? 1 : 0,
      decision.automation_access_mode,
      decision.robots_access_status,
      canonicalJson(decision.terms_evidence),
      canonicalJson(decision.robots_evidence),
      decision.assessment_basis,
      decision.reviewed_at,
      decision.next_review_at,
      decisionSha256,
    );
    if (options.insertApprovals !== false) {
      for (const [index, reviewer] of [
        { reviewerRef: "reviewer:source_legal_one", keyId: "source-review-key-1" },
        { reviewerRef: "reviewer:source_legal_two", keyId: "source-review-key-2" },
      ].entries()) {
        const envelope = createSourceCollectionAuthorizationApprovalEnvelope({
          decisionSha256,
          reviewerRef: reviewer.reviewerRef,
          reviewerRole: "SOURCE_LEGAL_REVIEWER",
          approvedAt: APPROVED_AT,
          keyId: reviewer.keyId,
          policyVersion: LEGAL_POLICY_VERSION,
          privateKey: trustData.privateKeys[index]!,
        });
        database.prepare(
          `INSERT INTO source_collection_authorization_approval (
            approval_id, decision_sha256, envelope_sha256, envelope_json, recorded_at
          ) VALUES (?, ?, ?, ?, ?)`,
        ).run(
          `source-approval-${index + 1}`,
          decisionSha256,
          hash(canonicalJson(envelope)),
          canonicalJson(envelope),
          APPROVED_AT,
        );
      }
    }
  }
  database.close();
  return {
    root,
    databasePath,
    termsPath: terms.path,
    robotsPath: robots.path,
    decisionSha256,
    trust: trustData.trust,
  };
}

function resolveFixture(input: Fixture, withTrust = true) {
  const database = new DatabaseSync(input.databasePath, { readOnly: true });
  try {
    return resolveSourceCollectionAuthorization(database, {
      sourceId: SOURCE_ID,
      now: NOW,
      artifactBasePath: input.root,
      approvalTrust: withTrust ? input.trust : undefined,
    });
  } finally {
    database.close();
  }
}

test("authorizes only an exact source/scopes decision with governed byte evidence and two signatures", (t) => {
  const input = fixture(t);
  const result = resolveFixture(input);
  assert.equal(result.authorized, true);
  assert.equal(result.approval_verified, true);
  assert.equal(result.independent_approval_count, 2);
  assert.deepEqual(result.authorized_scopes, REQUIRED_SOURCE_AUTHORIZATION_SCOPES);
  assert.equal(result.robots_is_legal_permission, false);
  assert.deepEqual(result.blockers, []);
});

test("official API or bulk access may use signed NOT_APPLICABLE_EVIDENCED automation evidence", (t) => {
  const api = fixture(t, {
    automationAccessMode: "OFFICIAL_API",
    robotsAccessStatus: "NOT_APPLICABLE_EVIDENCED",
    robotsOfficialUrl: "https://example.go.kr/api/usage-policy",
  });
  const apiResult = resolveFixture(api);
  assert.equal(apiResult.authorized, true);
  assert.equal(apiResult.automation_access_mode, "OFFICIAL_API");
  assert.equal(apiResult.robots_access_status, "NOT_APPLICABLE_EVIDENCED");
  assert.equal(apiResult.robots_is_legal_permission, false);

  const notExplicitlyApi = fixture(t, {
    automationAccessMode: "WEB_PAGE_CRAWL",
    robotsAccessStatus: "NOT_APPLICABLE_EVIDENCED",
    robotsOfficialUrl: "https://example.go.kr/api/usage-policy",
  });
  const blocked = resolveFixture(notExplicitlyApi);
  assert.equal(blocked.authorized, false);
  assert.ok(blocked.blockers.includes("SOURCE_AUTOMATION_ACCESS_MODE_INVALID"));
});

test("a public .go.kr source never implies collection or publication authorization", (t) => {
  const input = fixture(t, { insertAuthorization: false });
  const result = resolveFixture(input);
  assert.equal(result.authorized, false);
  assert.ok(result.blockers.includes("SOURCE_COLLECTION_AUTHORIZATION_NOT_STATED"));
});

test("stale authorization and changed source registry target fail closed", (t) => {
  const stale = fixture(t, { nextReviewAt: "2026-07-10T00:00:00.000Z" });
  assert.ok(resolveFixture(stale).blockers.includes("SOURCE_COLLECTION_AUTHORIZATION_STALE"));

  const changed = fixture(t);
  const database = new DatabaseSync(changed.databasePath);
  database.prepare(
    `UPDATE source_registry SET enumeration_url = ? WHERE source_id = ?`,
  ).run("https://example.go.kr/a-different-catalog", SOURCE_ID);
  database.close();
  const changedResult = resolveFixture(changed);
  assert.equal(changedResult.authorized, false);
  assert.ok(changedResult.blockers.includes("SOURCE_COLLECTION_AUTHORIZATION_INVALID"));
});

test("tampered evidence bytes and non-robots evidence URLs fail closed", (t) => {
  const tampered = fixture(t);
  writeFileSync(tampered.termsPath, "tampered evidence bytes", "utf8");
  const tamperedResult = resolveFixture(tampered);
  assert.equal(tamperedResult.authorized, false);
  assert.ok(
    tamperedResult.blockers.includes("SOURCE_AUTHORIZATION_EVIDENCE_FILE_SHA256_MISMATCH") ||
    tamperedResult.blockers.includes("SOURCE_AUTHORIZATION_EVIDENCE_FILE_SIZE_MISMATCH"),
  );

  const wrongRobots = fixture(t, {
    robotsOfficialUrl: "https://example.go.kr/automation-policy",
  });
  const wrongRobotsResult = resolveFixture(wrongRobots);
  assert.equal(wrongRobotsResult.authorized, false);
  assert.ok(wrongRobotsResult.blockers.includes("SOURCE_AUTHORIZATION_ROBOTS_URL_INVALID"));
});

test("signed conditional, prohibited, disallowed-robots, and no-publication decisions remain blocked", (t) => {
  const conditional = resolveFixture(fixture(t, { authorizationStatus: "CONDITIONAL" }));
  assert.equal(conditional.authorized, false);
  assert.ok(conditional.blockers.includes("SOURCE_COLLECTION_AUTHORIZATION_STATUS_NOT_AUTHORIZED"));

  const prohibited = resolveFixture(fixture(t, { authorizationStatus: "PROHIBITED" }));
  assert.equal(prohibited.authorized, false);
  assert.ok(prohibited.blockers.includes("SOURCE_COLLECTION_AUTHORIZATION_STATUS_NOT_AUTHORIZED"));

  const robotsDenied = resolveFixture(fixture(t, {
    automatedAccessAllowed: false,
    robotsAccessStatus: "DISALLOWED",
  }));
  assert.equal(robotsDenied.authorized, false);
  assert.ok(robotsDenied.blockers.includes("SOURCE_AUTOMATED_ACCESS_NOT_ALLOWED"));
  assert.ok(robotsDenied.blockers.includes("SOURCE_ROBOTS_ACCESS_NOT_ALLOWED"));

  const publicationDenied = resolveFixture(fixture(t, { metadataPublicationAllowed: false }));
  assert.equal(publicationDenied.authorized, false);
  assert.ok(publicationDenied.blockers.includes("SOURCE_METADATA_PUBLICATION_NOT_ALLOWED"));
});

test("missing keyring or missing/tampered approvals fail closed", (t) => {
  const noKeyring = fixture(t);
  const noKeyringResult = resolveFixture(noKeyring, false);
  assert.equal(noKeyringResult.authorized, false);
  assert.ok(noKeyringResult.blockers.includes("SOURCE_AUTHORIZATION_APPROVAL_CONFIGURATION_MISSING"));

  const noApprovals = fixture(t, { insertApprovals: false });
  const noApprovalsResult = resolveFixture(noApprovals);
  assert.equal(noApprovalsResult.authorized, false);
  assert.ok(noApprovalsResult.blockers.includes("SOURCE_AUTHORIZATION_INSUFFICIENT_INDEPENDENT_APPROVALS"));

  const tamperedApproval = fixture(t);
  const database = new DatabaseSync(tamperedApproval.databasePath);
  const stored = database.prepare(
    `SELECT envelope_json FROM source_collection_authorization_approval
     WHERE approval_id = 'source-approval-2'`,
  ).get() as { envelope_json: string };
  const envelope = JSON.parse(stored.envelope_json) as { signature_base64: string };
  envelope.signature_base64 = `${envelope.signature_base64[0] === "A" ? "B" : "A"}${envelope.signature_base64.slice(1)}`;
  database.prepare(
    `UPDATE source_collection_authorization_approval
     SET envelope_json = ?, envelope_sha256 = ? WHERE approval_id = 'source-approval-2'`,
  ).run(canonicalJson(envelope), hash(canonicalJson(envelope)));
  database.close();
  const tamperedApprovalResult = resolveFixture(tamperedApproval);
  assert.equal(tamperedApprovalResult.authorized, false);
  assert.ok(tamperedApprovalResult.blockers.includes("SOURCE_AUTHORIZATION_APPROVAL_SIGNATURE_INVALID"));
});

test("evidence with pending governance or an active takedown cannot authorize publication", (t) => {
  const input = fixture(t);
  const database = new DatabaseSync(input.databasePath);
  database.prepare(
    `UPDATE raw_artifact_governance
     SET secret_scan_status = 'PENDING', takedown_status = 'SUPPRESSED'
     WHERE artifact_id = 'terms-artifact'`,
  ).run();
  database.close();
  const result = resolveFixture(input);
  assert.equal(result.authorized, false);
  assert.ok(result.blockers.includes("SOURCE_AUTHORIZATION_EVIDENCE_GOVERNANCE_NOT_READY"));
  assert.ok(result.blockers.includes("SOURCE_AUTHORIZATION_EVIDENCE_TAKEDOWN_ACTIVE"));
});
