import {
  KeyObject,
  createHash,
  sign as signMessage,
  verify as verifyMessage,
} from "node:crypto";

import { canonicalJson } from "./canonical-metadata-snapshot-lib.js";
import { LEGAL_RIGHTS_DECISION_VERSION } from "./legal-rights-decision-version.js";

export const LEGAL_RIGHTS_APPROVAL_VERSION =
  "legal-rights-approval-v1" as const;
export const LEGAL_RIGHTS_APPROVAL_SIGNATURE_DOMAIN =
  "korea-public-data/legal-rights-approval/v1" as const;

const SHA256 = /^[a-f0-9]{64}$/u;
const REVIEWER_REF = /^reviewer:[a-z0-9][a-z0-9_-]{2,63}$/u;
const REVIEWER_ROLE = /^[A-Z][A-Z0-9_]{2,63}$/u;
const KEY_ID = /^[a-z0-9][a-z0-9._:-]{2,127}$/u;
const POLICY_VERSION = /^[a-z0-9][a-z0-9._/-]{2,127}$/u;
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/u;

export interface LegalRightsApprovalEnvelope {
  version: typeof LEGAL_RIGHTS_APPROVAL_VERSION;
  decision_sha256: string;
  reviewer_ref: string;
  reviewer_role: string;
  approved_at: string;
  key_id: string;
  policy_version: string;
  signature_base64: string;
}

interface UnsignedLegalRightsApprovalEnvelope {
  version: typeof LEGAL_RIGHTS_APPROVAL_VERSION;
  decision_sha256: string;
  reviewer_ref: string;
  reviewer_role: string;
  approved_at: string;
  key_id: string;
  policy_version: string;
}

export interface TrustedLegalRightsApprovalKey {
  algorithm: "Ed25519";
  public_key: KeyObject;
  reviewer_ref: string;
  allowed_reviewer_roles: readonly string[];
  status: "ACTIVE" | "REVOKED";
  valid_from: string;
  expires_at: string | null;
  revoked_at: string | null;
}

export type TrustedLegalRightsApprovalKeys =
  | ReadonlyMap<string, TrustedLegalRightsApprovalKey>
  | Readonly<Record<string, TrustedLegalRightsApprovalKey>>;

export interface CreateLegalRightsApprovalEnvelopeInput {
  decisionSha256: string;
  reviewerRef: string;
  reviewerRole: string;
  approvedAt: string;
  keyId: string;
  policyVersion: string;
  privateKey: KeyObject;
}

export interface VerifyLegalRightsApprovalsInput {
  decisionSha256: string;
  reviewedAt: string;
  evaluatedAt: string;
  policyVersion: string;
  approvals: readonly unknown[];
  trustedKeys: TrustedLegalRightsApprovalKeys;
  requiredApprovals?: number;
}

export type LegalRightsApprovalBlocker =
  | "APPROVAL_ENVELOPE_INVALID"
  | "APPROVAL_DECISION_MISMATCH"
  | "APPROVAL_POLICY_VERSION_MISMATCH"
  | "APPROVAL_BEFORE_RIGHTS_REVIEW"
  | "APPROVAL_AFTER_EVALUATION"
  | "APPROVAL_TRUSTED_KEY_UNKNOWN"
  | "APPROVAL_TRUSTED_KEY_CONFIGURATION_INVALID"
  | "APPROVAL_TRUSTED_KEY_ALGORITHM_INVALID"
  | "APPROVAL_TRUSTED_KEY_REVIEWER_MISMATCH"
  | "APPROVAL_TRUSTED_KEY_ROLE_NOT_ALLOWED"
  | "APPROVAL_TRUSTED_KEY_NOT_YET_VALID"
  | "APPROVAL_TRUSTED_KEY_EXPIRED"
  | "APPROVAL_TRUSTED_KEY_REVOKED"
  | "APPROVAL_SIGNATURE_INVALID"
  | "INSUFFICIENT_INDEPENDENT_APPROVALS";

export interface LegalRightsApprovalRejection {
  approval_index: number;
  blocker: Exclude<
    LegalRightsApprovalBlocker,
    "INSUFFICIENT_INDEPENDENT_APPROVALS"
  >;
  reviewer_ref: string | null;
  key_id: string | null;
}

export interface AcceptedLegalRightsApproval {
  reviewer_ref: string;
  reviewer_role: string;
  approved_at: string;
  key_id: string;
}

export interface LegalRightsApprovalVerification {
  approved: boolean;
  decision_sha256: string;
  decision_version: typeof LEGAL_RIGHTS_DECISION_VERSION;
  policy_version: string;
  required_approvals: number;
  supplied_approval_count: number;
  verified_signature_count: number;
  independent_approval_count: number;
  not_counted_non_independent_count: number;
  accepted_approvals: AcceptedLegalRightsApproval[];
  accepted_approval_set_sha256: string;
  blockers: LegalRightsApprovalBlocker[];
  rejections: LegalRightsApprovalRejection[];
}

type JsonObject = Record<string, unknown>;

interface VerifiedApproval {
  index: number;
  envelope: LegalRightsApprovalEnvelope;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalTimestamp(value: string, name: string): string {
  const match = ISO_TIMESTAMP.exec(value);
  if (match === null) {
    throw new Error(`${name} must be a valid ISO timestamp with a timezone`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[8] === "Z" ? 0 : Number(match[10]);
  const offsetMinute = match[8] === "Z" ? 0 : Number(match[11]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth[month - 1]! ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    throw new Error(`${name} must be a valid ISO timestamp with a timezone`);
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.valueOf())) {
    throw new Error(`${name} must be a valid ISO timestamp with a timezone`);
  }
  return parsed.toISOString();
}

function exactKeys(value: JsonObject, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort(compareText);
  const wanted = [...expected].sort(compareText);
  return actual.length === wanted.length &&
    actual.every((key, index) => key === wanted[index]);
}

function validReviewerRef(value: unknown): value is string {
  return typeof value === "string" && REVIEWER_REF.test(value);
}

function validReviewerRole(value: unknown): value is string {
  return typeof value === "string" && REVIEWER_ROLE.test(value);
}

function validKeyId(value: unknown): value is string {
  return typeof value === "string" && KEY_ID.test(value);
}

function validPolicyVersion(value: unknown): value is string {
  return typeof value === "string" && POLICY_VERSION.test(value);
}

function signatureBytes(value: string): Buffer | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) return null;
  const decoded = Buffer.from(value, "base64");
  if (
    decoded.byteLength !== 64 ||
    decoded.toString("base64") !== value
  ) {
    return null;
  }
  return decoded;
}

function unsignedEnvelope(
  envelope: LegalRightsApprovalEnvelope,
): UnsignedLegalRightsApprovalEnvelope {
  return {
    version: envelope.version,
    decision_sha256: envelope.decision_sha256,
    reviewer_ref: envelope.reviewer_ref,
    reviewer_role: envelope.reviewer_role,
    approved_at: envelope.approved_at,
    key_id: envelope.key_id,
    policy_version: envelope.policy_version,
  };
}

function signingBytes(input: UnsignedLegalRightsApprovalEnvelope): Buffer {
  return Buffer.from(
    canonicalJson({
      signature_domain: LEGAL_RIGHTS_APPROVAL_SIGNATURE_DOMAIN,
      decision_version: LEGAL_RIGHTS_DECISION_VERSION,
      approval: input,
    }),
    "utf8",
  );
}

function parseEnvelope(value: unknown): LegalRightsApprovalEnvelope | null {
  if (!isObject(value)) return null;
  if (
    !exactKeys(value, [
      "version",
      "decision_sha256",
      "reviewer_ref",
      "reviewer_role",
      "approved_at",
      "key_id",
      "policy_version",
      "signature_base64",
    ]) ||
    value.version !== LEGAL_RIGHTS_APPROVAL_VERSION ||
    typeof value.decision_sha256 !== "string" ||
    !SHA256.test(value.decision_sha256) ||
    !validReviewerRef(value.reviewer_ref) ||
    !validReviewerRole(value.reviewer_role) ||
    typeof value.approved_at !== "string" ||
    !validKeyId(value.key_id) ||
    !validPolicyVersion(value.policy_version) ||
    typeof value.signature_base64 !== "string" ||
    signatureBytes(value.signature_base64) === null
  ) {
    return null;
  }
  try {
    canonicalTimestamp(value.approved_at, "approval approved_at");
  } catch {
    return null;
  }
  return value as unknown as LegalRightsApprovalEnvelope;
}

function trustedKey(
  keys: TrustedLegalRightsApprovalKeys,
  keyId: string,
): TrustedLegalRightsApprovalKey | undefined {
  if (keys instanceof Map) {
    return (keys as ReadonlyMap<string, TrustedLegalRightsApprovalKey>).get(keyId);
  }
  const record = keys as Readonly<Record<string, TrustedLegalRightsApprovalKey>>;
  return Object.prototype.hasOwnProperty.call(record, keyId)
    ? record[keyId]
    : undefined;
}

function trustedKeyConfigurationBlocker(
  key: TrustedLegalRightsApprovalKey,
):
  | "APPROVAL_TRUSTED_KEY_CONFIGURATION_INVALID"
  | "APPROVAL_TRUSTED_KEY_ALGORITHM_INVALID"
  | null {
  if (
    key.algorithm !== "Ed25519" ||
    !(key.public_key instanceof KeyObject) ||
    key.public_key.type !== "public" ||
    key.public_key.asymmetricKeyType !== "ed25519"
  ) {
    return "APPROVAL_TRUSTED_KEY_ALGORITHM_INVALID";
  }
  if (
    !validReviewerRef(key.reviewer_ref) ||
    !Array.isArray(key.allowed_reviewer_roles) ||
    key.allowed_reviewer_roles.length === 0 ||
    !key.allowed_reviewer_roles.every(validReviewerRole) ||
    new Set(key.allowed_reviewer_roles).size !== key.allowed_reviewer_roles.length ||
    !["ACTIVE", "REVOKED"].includes(key.status) ||
    typeof key.valid_from !== "string" ||
    (key.expires_at !== null && typeof key.expires_at !== "string") ||
    (key.revoked_at !== null && typeof key.revoked_at !== "string")
  ) {
    return "APPROVAL_TRUSTED_KEY_CONFIGURATION_INVALID";
  }
  try {
    const validFrom = canonicalTimestamp(key.valid_from, "trusted key valid_from");
    const expiresAt = key.expires_at === null
      ? null
      : canonicalTimestamp(key.expires_at, "trusted key expires_at");
    if (expiresAt !== null && Date.parse(expiresAt) <= Date.parse(validFrom)) {
      return "APPROVAL_TRUSTED_KEY_CONFIGURATION_INVALID";
    }
    if (key.revoked_at !== null) {
      canonicalTimestamp(key.revoked_at, "trusted key revoked_at");
    }
  } catch {
    return "APPROVAL_TRUSTED_KEY_CONFIGURATION_INVALID";
  }
  return null;
}

function rejection(
  index: number,
  blocker: LegalRightsApprovalRejection["blocker"],
  envelope: LegalRightsApprovalEnvelope | null,
): LegalRightsApprovalRejection {
  return {
    approval_index: index,
    blocker,
    reviewer_ref: envelope?.reviewer_ref ?? null,
    key_id: envelope?.key_id ?? null,
  };
}

function verifyOneApproval(input: {
  value: unknown;
  index: number;
  decisionSha256: string;
  policyVersion: string;
  reviewedMillis: number;
  evaluatedMillis: number;
  trustedKeys: TrustedLegalRightsApprovalKeys;
}): VerifiedApproval | LegalRightsApprovalRejection {
  const envelope = parseEnvelope(input.value);
  if (envelope === null) {
    return rejection(input.index, "APPROVAL_ENVELOPE_INVALID", null);
  }
  if (envelope.decision_sha256 !== input.decisionSha256) {
    return rejection(input.index, "APPROVAL_DECISION_MISMATCH", envelope);
  }
  if (envelope.policy_version !== input.policyVersion) {
    return rejection(
      input.index,
      "APPROVAL_POLICY_VERSION_MISMATCH",
      envelope,
    );
  }
  const approvedMillis = Date.parse(envelope.approved_at);
  if (approvedMillis < input.reviewedMillis) {
    return rejection(input.index, "APPROVAL_BEFORE_RIGHTS_REVIEW", envelope);
  }
  if (approvedMillis > input.evaluatedMillis) {
    return rejection(input.index, "APPROVAL_AFTER_EVALUATION", envelope);
  }
  const key = trustedKey(input.trustedKeys, envelope.key_id);
  if (key === undefined) {
    return rejection(input.index, "APPROVAL_TRUSTED_KEY_UNKNOWN", envelope);
  }
  const configurationBlocker = trustedKeyConfigurationBlocker(key);
  if (configurationBlocker !== null) {
    return rejection(input.index, configurationBlocker, envelope);
  }
  if (key.reviewer_ref !== envelope.reviewer_ref) {
    return rejection(
      input.index,
      "APPROVAL_TRUSTED_KEY_REVIEWER_MISMATCH",
      envelope,
    );
  }
  if (!key.allowed_reviewer_roles.includes(envelope.reviewer_role)) {
    return rejection(
      input.index,
      "APPROVAL_TRUSTED_KEY_ROLE_NOT_ALLOWED",
      envelope,
    );
  }
  const validFromMillis = Date.parse(key.valid_from);
  if (
    approvedMillis < validFromMillis ||
    input.evaluatedMillis < validFromMillis
  ) {
    return rejection(
      input.index,
      "APPROVAL_TRUSTED_KEY_NOT_YET_VALID",
      envelope,
    );
  }
  if (key.status === "REVOKED") {
    return rejection(input.index, "APPROVAL_TRUSTED_KEY_REVOKED", envelope);
  }
  if (
    key.revoked_at !== null &&
    Date.parse(key.revoked_at) <= input.evaluatedMillis
  ) {
    return rejection(input.index, "APPROVAL_TRUSTED_KEY_REVOKED", envelope);
  }
  if (
    key.expires_at !== null &&
    (approvedMillis >= Date.parse(key.expires_at) ||
      input.evaluatedMillis >= Date.parse(key.expires_at))
  ) {
    return rejection(input.index, "APPROVAL_TRUSTED_KEY_EXPIRED", envelope);
  }
  const signature = signatureBytes(envelope.signature_base64)!;
  let validSignature = false;
  try {
    validSignature = verifyMessage(
      null,
      signingBytes(unsignedEnvelope(envelope)),
      key.public_key,
      signature,
    );
  } catch {
    validSignature = false;
  }
  if (!validSignature) {
    return rejection(input.index, "APPROVAL_SIGNATURE_INVALID", envelope);
  }
  return { index: input.index, envelope };
}

function maximumIndependentApprovals(
  approvals: readonly VerifiedApproval[],
): VerifiedApproval[] {
  const edgeByReviewerAndKey = new Map<string, VerifiedApproval>();
  for (const approval of [...approvals].sort((left, right) =>
    compareText(canonicalJson(left.envelope), canonicalJson(right.envelope))
  )) {
    const edge = `${approval.envelope.reviewer_ref}\0${approval.envelope.key_id}`;
    if (!edgeByReviewerAndKey.has(edge)) edgeByReviewerAndKey.set(edge, approval);
  }

  const byReviewer = new Map<string, VerifiedApproval[]>();
  for (const approval of edgeByReviewerAndKey.values()) {
    const current = byReviewer.get(approval.envelope.reviewer_ref) ?? [];
    current.push(approval);
    byReviewer.set(approval.envelope.reviewer_ref, current);
  }
  for (const current of byReviewer.values()) {
    current.sort((left, right) =>
      compareText(left.envelope.key_id, right.envelope.key_id)
    );
  }

  const keyAssignments = new Map<string, VerifiedApproval>();
  const assign = (reviewerRef: string, seenKeys: Set<string>): boolean => {
    for (const candidate of byReviewer.get(reviewerRef) ?? []) {
      const keyId = candidate.envelope.key_id;
      if (seenKeys.has(keyId)) continue;
      seenKeys.add(keyId);
      const incumbent = keyAssignments.get(keyId);
      if (
        incumbent === undefined ||
        assign(incumbent.envelope.reviewer_ref, seenKeys)
      ) {
        keyAssignments.set(keyId, candidate);
        return true;
      }
    }
    return false;
  };
  for (const reviewerRef of [...byReviewer.keys()].sort(compareText)) {
    assign(reviewerRef, new Set<string>());
  }
  return [...keyAssignments.values()].sort((left, right) =>
    compareText(
      `${left.envelope.reviewer_ref}\0${left.envelope.key_id}`,
      `${right.envelope.reviewer_ref}\0${right.envelope.key_id}`,
    )
  );
}

function validateVerificationConfiguration(
  input: VerifyLegalRightsApprovalsInput,
): {
  reviewedAt: string;
  evaluatedAt: string;
  requiredApprovals: number;
} {
  if (!SHA256.test(input.decisionSha256)) {
    throw new Error("decisionSha256 must be a lowercase SHA-256 digest");
  }
  if (!validPolicyVersion(input.policyVersion)) {
    throw new Error("policyVersion is invalid");
  }
  const reviewedAt = canonicalTimestamp(input.reviewedAt, "reviewedAt");
  const evaluatedAt = canonicalTimestamp(input.evaluatedAt, "evaluatedAt");
  if (Date.parse(evaluatedAt) < Date.parse(reviewedAt)) {
    throw new Error("evaluatedAt cannot be earlier than reviewedAt");
  }
  const requiredApprovals = input.requiredApprovals ?? 2;
  if (!Number.isSafeInteger(requiredApprovals) || requiredApprovals < 1) {
    throw new Error("requiredApprovals must be a positive safe integer");
  }
  if (!Array.isArray(input.approvals)) {
    throw new Error("approvals must be an array");
  }
  return { reviewedAt, evaluatedAt, requiredApprovals };
}

/**
 * Internal/test signing helper. It returns only the public approval envelope;
 * the supplied private KeyObject is never serialized, returned, or logged.
 */
export function createLegalRightsApprovalEnvelope(
  input: CreateLegalRightsApprovalEnvelopeInput,
): LegalRightsApprovalEnvelope {
  if (!SHA256.test(input.decisionSha256)) {
    throw new Error("decisionSha256 must be a lowercase SHA-256 digest");
  }
  if (!validReviewerRef(input.reviewerRef)) {
    throw new Error("reviewerRef must be an opaque non-personal reviewer identifier");
  }
  if (!validReviewerRole(input.reviewerRole)) {
    throw new Error("reviewerRole is invalid");
  }
  if (!validKeyId(input.keyId)) throw new Error("keyId is invalid");
  if (!validPolicyVersion(input.policyVersion)) {
    throw new Error("policyVersion is invalid");
  }
  if (
    !(input.privateKey instanceof KeyObject) ||
    input.privateKey.type !== "private" ||
    input.privateKey.asymmetricKeyType !== "ed25519"
  ) {
    throw new Error("privateKey must be an Ed25519 private KeyObject");
  }
  const unsigned: UnsignedLegalRightsApprovalEnvelope = {
    version: LEGAL_RIGHTS_APPROVAL_VERSION,
    decision_sha256: input.decisionSha256,
    reviewer_ref: input.reviewerRef,
    reviewer_role: input.reviewerRole,
    approved_at: canonicalTimestamp(input.approvedAt, "approvedAt"),
    key_id: input.keyId,
    policy_version: input.policyVersion,
  };
  const signature = signMessage(null, signingBytes(unsigned), input.privateKey);
  if (signature.byteLength !== 64) {
    throw new Error("Ed25519 produced an unexpected signature length");
  }
  return { ...unsigned, signature_base64: signature.toString("base64") };
}

export function verifyLegalRightsApprovals(
  input: VerifyLegalRightsApprovalsInput,
): LegalRightsApprovalVerification {
  const configuration = validateVerificationConfiguration(input);
  const verified: VerifiedApproval[] = [];
  const rejections: LegalRightsApprovalRejection[] = [];
  for (const [index, value] of input.approvals.entries()) {
    const result = verifyOneApproval({
      value,
      index,
      decisionSha256: input.decisionSha256,
      policyVersion: input.policyVersion,
      reviewedMillis: Date.parse(configuration.reviewedAt),
      evaluatedMillis: Date.parse(configuration.evaluatedAt),
      trustedKeys: input.trustedKeys,
    });
    if ("envelope" in result) verified.push(result);
    else rejections.push(result);
  }

  const accepted = maximumIndependentApprovals(verified);
  const blockers = new Set<LegalRightsApprovalBlocker>(
    rejections.map((item) => item.blocker),
  );
  if (accepted.length < configuration.requiredApprovals) {
    blockers.add("INSUFFICIENT_INDEPENDENT_APPROVALS");
  }
  const acceptedEnvelopes = accepted
    .map((item) => item.envelope)
    .sort((left, right) =>
      compareText(
        `${left.reviewer_ref}\0${left.key_id}`,
        `${right.reviewer_ref}\0${right.key_id}`,
      )
    );
  return {
    approved: blockers.size === 0,
    decision_sha256: input.decisionSha256,
    decision_version: LEGAL_RIGHTS_DECISION_VERSION,
    policy_version: input.policyVersion,
    required_approvals: configuration.requiredApprovals,
    supplied_approval_count: input.approvals.length,
    verified_signature_count: verified.length,
    independent_approval_count: accepted.length,
    not_counted_non_independent_count: verified.length - accepted.length,
    accepted_approvals: acceptedEnvelopes.map((envelope) => ({
      reviewer_ref: envelope.reviewer_ref,
      reviewer_role: envelope.reviewer_role,
      approved_at: envelope.approved_at,
      key_id: envelope.key_id,
    })),
    accepted_approval_set_sha256: sha256(canonicalJson(acceptedEnvelopes)),
    blockers: [...blockers].sort(compareText),
    rejections: rejections.sort((left, right) =>
      left.approval_index - right.approval_index ||
      compareText(left.blocker, right.blocker)
    ),
  };
}
