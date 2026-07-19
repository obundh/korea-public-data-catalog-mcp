import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import test from "node:test";

import {
  createLegalRightsApprovalEnvelope,
  verifyLegalRightsApprovals,
  type LegalRightsApprovalEnvelope,
  type TrustedLegalRightsApprovalKey,
  type TrustedLegalRightsApprovalKeys,
} from "../scripts/inventory/legal-rights-approval-lib.js";
import {
  LEGAL_RIGHTS_DECISION_VERSION,
  observationRightsDecisionSha256,
} from "../scripts/inventory/legal-rights-lib.js";

const POLICY_VERSION = "kr-public-data-legal-policy-v1";
const REVIEWED_AT = "2026-07-01T00:00:00.000Z";
const EVALUATED_AT = "2026-07-04T00:00:00.000Z";
const DECISION_SHA256 = observationRightsDecisionSha256({
  observation_id: "observation-1",
  assessed_payload_sha256: "a".repeat(64),
  policy_id: null,
  rights_status: "VERIFIED_OPEN",
  license_code: "KOGL_1",
  redistribution_scope: "METADATA_AND_SCHEMA",
  personal_data_status: "NONE_EVIDENCED",
  third_party_rights_status: "NONE_EVIDENCED",
  obligations: ["ATTRIBUTION_REQUIRED"],
  terms_evidence: [{ artifact_id: "evidence-1" }],
  assessment_basis: "EXACT_MANUAL_REVIEW",
  reviewed_at: REVIEWED_AT,
  next_review_at: "2027-01-01T00:00:00.000Z",
  recommendation_eligible: true,
});

interface ReviewerKey {
  keyId: string;
  reviewerRef: string;
  reviewerRole: string;
  publicKey: KeyObject;
  privateKey: KeyObject;
}

function reviewerKey(
  suffix: string,
  reviewerRef = `reviewer:legal-${suffix}`,
  reviewerRole = "LEGAL_REVIEWER",
): ReviewerKey {
  const pair = generateKeyPairSync("ed25519");
  return {
    keyId: `legal-key-${suffix}`,
    reviewerRef,
    reviewerRole,
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
  };
}

function trusted(
  key: ReviewerKey,
  overrides: Partial<TrustedLegalRightsApprovalKey> = {},
): TrustedLegalRightsApprovalKey {
  return {
    algorithm: "Ed25519",
    public_key: key.publicKey,
    reviewer_ref: key.reviewerRef,
    allowed_reviewer_roles: [key.reviewerRole],
    status: "ACTIVE",
    valid_from: "2026-01-01T00:00:00.000Z",
    expires_at: "2027-01-01T00:00:00.000Z",
    revoked_at: null,
    ...overrides,
  };
}

function approval(
  key: ReviewerKey,
  approvedAt: string,
  overrides: Partial<{
    decisionSha256: string;
    reviewerRef: string;
    reviewerRole: string;
    keyId: string;
    policyVersion: string;
  }> = {},
): LegalRightsApprovalEnvelope {
  return createLegalRightsApprovalEnvelope({
    decisionSha256: overrides.decisionSha256 ?? DECISION_SHA256,
    reviewerRef: overrides.reviewerRef ?? key.reviewerRef,
    reviewerRole: overrides.reviewerRole ?? key.reviewerRole,
    approvedAt,
    keyId: overrides.keyId ?? key.keyId,
    policyVersion: overrides.policyVersion ?? POLICY_VERSION,
    privateKey: key.privateKey,
  });
}

function verify(input: {
  approvals: readonly unknown[];
  trustedKeys: TrustedLegalRightsApprovalKeys;
  requiredApprovals?: number;
  decisionSha256?: string;
  reviewedAt?: string;
  evaluatedAt?: string;
  policyVersion?: string;
}) {
  return verifyLegalRightsApprovals({
    decisionSha256: input.decisionSha256 ?? DECISION_SHA256,
    reviewedAt: input.reviewedAt ?? REVIEWED_AT,
    evaluatedAt: input.evaluatedAt ?? EVALUATED_AT,
    policyVersion: input.policyVersion ?? POLICY_VERSION,
    approvals: input.approvals,
    trustedKeys: input.trustedKeys,
    requiredApprovals: input.requiredApprovals,
  });
}

function blockersFor(
  envelope: LegalRightsApprovalEnvelope,
  trustedKeys: TrustedLegalRightsApprovalKeys,
) {
  return verify({
    approvals: [envelope],
    trustedKeys,
    requiredApprovals: 1,
  }).blockers;
}

test("two independent Ed25519 reviewers approve the exact canonical rights decision", () => {
  const keyA = reviewerKey("a");
  const keyB = reviewerKey("b", "reviewer:data-b", "DATA_STEWARD");
  const envelopeA = approval(keyA, "2026-07-02T00:00:00+09:00");
  const envelopeB = approval(keyB, "2026-07-03T00:00:00.000Z");
  const trustedKeys = new Map([
    [keyA.keyId, trusted(keyA)],
    [keyB.keyId, trusted(keyB)],
  ]);

  assert.equal(envelopeA.approved_at, "2026-07-01T15:00:00.000Z");
  assert.deepEqual(Object.keys(envelopeA).sort(), [
    "approved_at",
    "decision_sha256",
    "key_id",
    "policy_version",
    "reviewer_ref",
    "reviewer_role",
    "signature_base64",
    "version",
  ]);
  assert.equal("privateKey" in envelopeA, false);
  assert.equal("private_key" in envelopeA, false);

  const result = verify({ approvals: [envelopeA, envelopeB], trustedKeys });
  assert.equal(result.approved, true);
  assert.equal(result.decision_sha256, DECISION_SHA256);
  assert.equal(result.decision_version, LEGAL_RIGHTS_DECISION_VERSION);
  assert.equal(result.required_approvals, 2);
  assert.equal(result.verified_signature_count, 2);
  assert.equal(result.independent_approval_count, 2);
  assert.equal(result.not_counted_non_independent_count, 0);
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.rejections, []);
  assert.match(result.accepted_approval_set_sha256, /^[a-f0-9]{64}$/u);

  const reordered = verify({
    approvals: [envelopeB, envelopeA],
    trustedKeys,
  });
  assert.equal(reordered.approved, true);
  assert.deepEqual(reordered.accepted_approvals, result.accepted_approvals);
  assert.equal(
    reordered.accepted_approval_set_sha256,
    result.accepted_approval_set_sha256,
  );
});

test("the same reviewer or key never supplies a second independent approval", () => {
  const keyA1 = reviewerKey("a1", "reviewer:legal-a");
  const keyA2 = reviewerKey("a2", "reviewer:legal-a");
  const keyB = reviewerKey("b", "reviewer:legal-b");
  const envelopeA1 = approval(keyA1, "2026-07-02T00:00:00.000Z");
  const envelopeA2 = approval(keyA2, "2026-07-02T01:00:00.000Z");
  const envelopeB = approval(keyB, "2026-07-02T02:00:00.000Z");
  const trustedKeys = {
    [keyA1.keyId]: trusted(keyA1),
    [keyA2.keyId]: trusted(keyA2),
    [keyB.keyId]: trusted(keyB),
  };

  const duplicatesOnly = verify({
    approvals: [envelopeA1, envelopeA1, envelopeA2],
    trustedKeys,
  });
  assert.equal(duplicatesOnly.approved, false);
  assert.equal(duplicatesOnly.verified_signature_count, 3);
  assert.equal(duplicatesOnly.independent_approval_count, 1);
  assert.equal(duplicatesOnly.not_counted_non_independent_count, 2);
  assert.ok(
    duplicatesOnly.blockers.includes("INSUFFICIENT_INDEPENDENT_APPROVALS"),
  );

  const withSecondPerson = verify({
    approvals: [envelopeA1, envelopeA1, envelopeA2, envelopeB],
    trustedKeys,
  });
  assert.equal(withSecondPerson.approved, true);
  assert.equal(withSecondPerson.independent_approval_count, 2);
  assert.equal(withSecondPerson.not_counted_non_independent_count, 2);

  const forgedReviewer = {
    ...envelopeA1,
    reviewer_ref: "reviewer:legal-b",
  };
  const forged = verify({
    approvals: [forgedReviewer, envelopeB],
    trustedKeys,
  });
  assert.equal(forged.approved, false);
  assert.ok(
    forged.blockers.includes("APPROVAL_TRUSTED_KEY_REVIEWER_MISMATCH"),
  );
});

test("unknown, non-Ed25519, not-yet-valid, expired, and revoked keys fail closed", () => {
  const key = reviewerKey("state");
  const envelope = approval(key, "2026-07-02T00:00:00.000Z");
  assert.ok(
    blockersFor(envelope, {}).includes("APPROVAL_TRUSTED_KEY_UNKNOWN"),
  );

  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  assert.ok(
    blockersFor(envelope, {
      [key.keyId]: trusted(key, { public_key: rsa.publicKey }),
    }).includes("APPROVAL_TRUSTED_KEY_ALGORITHM_INVALID"),
  );
  assert.throws(
    () => createLegalRightsApprovalEnvelope({
      decisionSha256: DECISION_SHA256,
      reviewerRef: key.reviewerRef,
      reviewerRole: key.reviewerRole,
      approvedAt: "2026-07-02T00:00:00.000Z",
      keyId: key.keyId,
      policyVersion: POLICY_VERSION,
      privateKey: rsa.privateKey,
    }),
    /Ed25519 private/u,
  );

  assert.ok(
    blockersFor(envelope, {
      [key.keyId]: trusted(key, {
        valid_from: "2026-07-03T00:00:00.000Z",
      }),
    }).includes("APPROVAL_TRUSTED_KEY_NOT_YET_VALID"),
  );
  assert.ok(
    blockersFor(envelope, {
      [key.keyId]: trusted(key, {
        expires_at: "2026-07-03T00:00:00.000Z",
      }),
    }).includes("APPROVAL_TRUSTED_KEY_EXPIRED"),
  );
  assert.ok(
    blockersFor(envelope, {
      [key.keyId]: trusted(key, { status: "REVOKED" }),
    }).includes("APPROVAL_TRUSTED_KEY_REVOKED"),
  );
  assert.ok(
    blockersFor(envelope, {
      [key.keyId]: trusted(key, {
        revoked_at: "2026-07-03T00:00:00.000Z",
      }),
    }).includes("APPROVAL_TRUSTED_KEY_REVOKED"),
  );
});

test("approval time must be between rights review and evaluation, inclusively", () => {
  const key = reviewerKey("time");
  const trustedKeys = { [key.keyId]: trusted(key) };
  const before = approval(key, "2026-06-30T23:59:59.999Z");
  const after = approval(key, "2026-07-04T00:00:00.001Z");
  assert.ok(
    blockersFor(before, trustedKeys).includes("APPROVAL_BEFORE_RIGHTS_REVIEW"),
  );
  assert.ok(
    blockersFor(after, trustedKeys).includes("APPROVAL_AFTER_EVALUATION"),
  );

  const atReview = approval(key, REVIEWED_AT);
  assert.equal(
    verify({ approvals: [atReview], trustedKeys, requiredApprovals: 1 }).approved,
    true,
  );
  const atEvaluation = approval(key, EVALUATED_AT);
  assert.equal(
    verify({
      approvals: [atEvaluation],
      trustedKeys,
      requiredApprovals: 1,
    }).approved,
    true,
  );
  assert.throws(
    () => approval(key, "2026-07-02T00:00:00"),
    /timezone/u,
  );
  assert.throws(
    () => verify({
      approvals: [],
      trustedKeys,
      reviewedAt: EVALUATED_AT,
      evaluatedAt: REVIEWED_AT,
    }),
    /cannot be earlier/u,
  );
});

test("exact-envelope, decision, policy, role, signature, and reviewer tampering are rejected", () => {
  const keyA = reviewerKey("tamper-a");
  const keyB = reviewerKey("tamper-b");
  const envelopeA = approval(keyA, "2026-07-02T00:00:00.000Z");
  const envelopeB = approval(keyB, "2026-07-03T00:00:00.000Z");
  const trustedKeys = {
    [keyA.keyId]: trusted(keyA, {
      allowed_reviewer_roles: ["LEGAL_REVIEWER", "DATA_STEWARD"],
    }),
    [keyB.keyId]: trusted(keyB),
  };
  const withOneTampered = (tampered: unknown) =>
    verify({ approvals: [tampered, envelopeB], trustedKeys });

  assert.ok(
    withOneTampered({ ...envelopeA, extra: "not allowed" }).blockers
      .includes("APPROVAL_ENVELOPE_INVALID"),
  );
  assert.ok(
    withOneTampered({
      ...envelopeA,
      decision_sha256: "f".repeat(64),
    }).blockers.includes("APPROVAL_DECISION_MISMATCH"),
  );
  assert.ok(
    withOneTampered({
      ...envelopeA,
      policy_version: "kr-public-data-legal-policy-v2",
    }).blockers.includes("APPROVAL_POLICY_VERSION_MISMATCH"),
  );
  assert.ok(
    withOneTampered({
      ...envelopeA,
      reviewer_role: "DATA_STEWARD",
    }).blockers.includes("APPROVAL_SIGNATURE_INVALID"),
  );

  const corruptedSignature = Buffer.from(envelopeA.signature_base64, "base64");
  corruptedSignature[0] = corruptedSignature[0]! ^ 1;
  assert.ok(
    withOneTampered({
      ...envelopeA,
      signature_base64: corruptedSignature.toString("base64"),
    }).blockers.includes("APPROVAL_SIGNATURE_INVALID"),
  );
  assert.ok(
    withOneTampered({
      ...envelopeA,
      approved_at: "2026-07-02T01:00:00.000Z",
    }).blockers.includes("APPROVAL_SIGNATURE_INVALID"),
  );
  assert.ok(
    withOneTampered({
      ...envelopeA,
      reviewer_ref: "private.person@example.test",
    }).blockers.includes("APPROVAL_ENVELOPE_INVALID"),
  );
});

test("invalid trust binding and policy configuration cannot be treated as approval", () => {
  const key = reviewerKey("binding");
  const envelope = approval(key, "2026-07-02T00:00:00.000Z");
  assert.ok(
    blockersFor(envelope, {
      [key.keyId]: trusted(key, {
        reviewer_ref: "reviewer:someone-else",
      }),
    }).includes("APPROVAL_TRUSTED_KEY_REVIEWER_MISMATCH"),
  );
  assert.ok(
    blockersFor(envelope, {
      [key.keyId]: trusted(key, {
        allowed_reviewer_roles: ["DATA_STEWARD"],
      }),
    }).includes("APPROVAL_TRUSTED_KEY_ROLE_NOT_ALLOWED"),
  );
  assert.ok(
    blockersFor(envelope, {
      [key.keyId]: trusted(key, {
        expires_at: "2025-01-01T00:00:00.000Z",
      }),
    }).includes("APPROVAL_TRUSTED_KEY_CONFIGURATION_INVALID"),
  );
  assert.throws(
    () => verify({
      approvals: [envelope],
      trustedKeys: { [key.keyId]: trusted(key) },
      policyVersion: "INVALID POLICY VERSION",
    }),
    /policyVersion is invalid/u,
  );
  assert.throws(
    () => verify({
      approvals: [envelope],
      trustedKeys: { [key.keyId]: trusted(key) },
      requiredApprovals: 0,
    }),
    /positive safe integer/u,
  );
});
