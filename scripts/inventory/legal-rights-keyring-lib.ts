import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";

import { canonicalJson } from "./canonical-metadata-snapshot-lib.js";
import type {
  TrustedLegalRightsApprovalKey,
  TrustedLegalRightsApprovalKeys,
} from "./legal-rights-approval-lib.js";

export const LEGAL_RIGHTS_APPROVAL_KEYRING_VERSION =
  "legal-rights-approval-keyring-v1" as const;

const REVIEWER_REF = /^reviewer:[a-z0-9][a-z0-9_-]{2,63}$/u;
const REVIEWER_ROLE = /^[A-Z][A-Z0-9_]{2,63}$/u;
const KEY_ID = /^[a-z0-9][a-z0-9._:-]{2,127}$/u;
const POLICY_VERSION = /^[a-z0-9][a-z0-9._/-]{2,127}$/u;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

interface PublicKeyringEntry {
  key_id: string;
  algorithm: "Ed25519";
  public_key_spki_base64: string;
  reviewer_ref: string;
  allowed_reviewer_roles: string[];
  status: "ACTIVE" | "REVOKED";
  valid_from: string;
  expires_at: string | null;
  revoked_at: string | null;
}

interface PublicKeyringDocument {
  version: typeof LEGAL_RIGHTS_APPROVAL_KEYRING_VERSION;
  policy_version: string;
  required_independent_approvals: number;
  keys: PublicKeyringEntry[];
}

export interface LegalRightsApprovalTrustConfiguration {
  policyVersion: string;
  requiredApprovals: number;
  keyringSha256: string;
  trustedKeys: Readonly<Record<string, TrustedLegalRightsApprovalKey>>;
}

type JsonObject = Record<string, unknown>;
const validatedTrustConfigurations = new WeakSet<object>();

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function exactKeys(value: JsonObject, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort(compareText);
  const wanted = [...expected].sort(compareText);
  return actual.length === wanted.length &&
    actual.every((key, index) => key === wanted[index]);
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalTimestamp(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} must be an ISO timestamp with a timezone`);
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.valueOf()) || !/(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) {
    throw new Error(`${name} must be an ISO timestamp with a timezone`);
  }
  return parsed.toISOString();
}

function canonicalOptionalTimestamp(value: unknown, name: string): string | null {
  return value === null ? null : canonicalTimestamp(value, name);
}

function canonicalSpkiBase64(publicKey: KeyObject, name: string): string {
  if (
    publicKey.type !== "public" ||
    publicKey.asymmetricKeyType !== "ed25519"
  ) {
    throw new Error(`${name} must be an Ed25519 public key`);
  }
  const exported = publicKey.export({ format: "der", type: "spki" });
  return Buffer.from(exported).toString("base64");
}

function normalizeTrustedKey(
  keyId: string,
  key: TrustedLegalRightsApprovalKey,
): PublicKeyringEntry {
  if (!KEY_ID.test(keyId)) throw new Error(`invalid approval key id: ${keyId}`);
  if (key.algorithm !== "Ed25519") {
    throw new Error(`approval key ${keyId} must use Ed25519`);
  }
  if (!REVIEWER_REF.test(key.reviewer_ref)) {
    throw new Error(`approval key ${keyId} has an invalid reviewer_ref`);
  }
  if (
    !Array.isArray(key.allowed_reviewer_roles) ||
    key.allowed_reviewer_roles.length === 0 ||
    key.allowed_reviewer_roles.some((role) => !REVIEWER_ROLE.test(role)) ||
    new Set(key.allowed_reviewer_roles).size !== key.allowed_reviewer_roles.length
  ) {
    throw new Error(`approval key ${keyId} has invalid reviewer roles`);
  }
  if (key.status !== "ACTIVE" && key.status !== "REVOKED") {
    throw new Error(`approval key ${keyId} has an invalid status`);
  }
  const validFrom = canonicalTimestamp(key.valid_from, `approval key ${keyId} valid_from`);
  const expiresAt = canonicalOptionalTimestamp(
    key.expires_at,
    `approval key ${keyId} expires_at`,
  );
  const revokedAt = canonicalOptionalTimestamp(
    key.revoked_at,
    `approval key ${keyId} revoked_at`,
  );
  if (expiresAt !== null && Date.parse(expiresAt) <= Date.parse(validFrom)) {
    throw new Error(`approval key ${keyId} expires before it becomes valid`);
  }
  if (revokedAt !== null && Date.parse(revokedAt) < Date.parse(validFrom)) {
    throw new Error(`approval key ${keyId} is revoked before it becomes valid`);
  }
  if (key.status === "REVOKED" && revokedAt === null) {
    throw new Error(`revoked approval key ${keyId} must state revoked_at`);
  }
  return {
    key_id: keyId,
    algorithm: "Ed25519",
    public_key_spki_base64: canonicalSpkiBase64(
      key.public_key,
      `approval key ${keyId}`,
    ),
    reviewer_ref: key.reviewer_ref,
    allowed_reviewer_roles: [...key.allowed_reviewer_roles].sort(compareText),
    status: key.status,
    valid_from: validFrom,
    expires_at: expiresAt,
    revoked_at: revokedAt,
  };
}

function trustedKeyEntries(
  keys: TrustedLegalRightsApprovalKeys,
): Array<[string, TrustedLegalRightsApprovalKey]> {
  if (keys instanceof Map) {
    return [...keys.entries()];
  }
  if (!isObject(keys)) throw new Error("trusted approval keys must be a map or record");
  return Object.entries(keys as Readonly<Record<string, TrustedLegalRightsApprovalKey>>);
}

function publicDocument(input: {
  policyVersion: string;
  requiredApprovals: number;
  trustedKeys: TrustedLegalRightsApprovalKeys;
}): PublicKeyringDocument {
  if (!POLICY_VERSION.test(input.policyVersion)) {
    throw new Error("approval keyring policyVersion is invalid");
  }
  if (!Number.isSafeInteger(input.requiredApprovals) || input.requiredApprovals < 2) {
    throw new Error("approval keyring requires at least two independent approvals");
  }
  const entries = trustedKeyEntries(input.trustedKeys);
  if (entries.length === 0) throw new Error("approval keyring must contain public keys");
  const keyIds = entries.map(([keyId]) => keyId);
  if (new Set(keyIds).size !== keyIds.length) {
    throw new Error("approval keyring key ids must be unique");
  }
  const keys = entries
    .map(([keyId, key]) => normalizeTrustedKey(keyId, key))
    .sort((left, right) => compareText(left.key_id, right.key_id));
  if (
    new Set(keys.map((key) => key.public_key_spki_base64)).size !== keys.length
  ) {
    throw new Error("approval keyring public key material must be unique");
  }
  const distinctReviewers = new Set(keys.map((key) => key.reviewer_ref));
  if (distinctReviewers.size < input.requiredApprovals || keys.length < input.requiredApprovals) {
    throw new Error(
      "approval keyring cannot satisfy its independent reviewer/key threshold",
    );
  }
  return {
    version: LEGAL_RIGHTS_APPROVAL_KEYRING_VERSION,
    policy_version: input.policyVersion,
    required_independent_approvals: input.requiredApprovals,
    keys,
  };
}

export function createLegalRightsApprovalTrustConfiguration(input: {
  policyVersion: string;
  requiredApprovals?: number;
  trustedKeys: TrustedLegalRightsApprovalKeys;
}): LegalRightsApprovalTrustConfiguration {
  const document = publicDocument({
    policyVersion: input.policyVersion,
    requiredApprovals: input.requiredApprovals ?? 2,
    trustedKeys: input.trustedKeys,
  });
  const trustedKeys = Object.freeze(Object.fromEntries(
    trustedKeyEntries(input.trustedKeys).map(([keyId, key]) => [
      keyId,
      Object.freeze({
        ...key,
        allowed_reviewer_roles: Object.freeze([...key.allowed_reviewer_roles]),
      }),
    ]),
  ));
  const result = Object.freeze({
    policyVersion: document.policy_version,
    requiredApprovals: document.required_independent_approvals,
    keyringSha256: sha256(canonicalJson(document)),
    trustedKeys,
  });
  validatedTrustConfigurations.add(result);
  return result;
}

export function assertLegalRightsApprovalTrustConfiguration(
  input: LegalRightsApprovalTrustConfiguration,
): void {
  if (validatedTrustConfigurations.has(input)) return;
  const reconstructed = createLegalRightsApprovalTrustConfiguration({
    policyVersion: input.policyVersion,
    requiredApprovals: input.requiredApprovals,
    trustedKeys: input.trustedKeys,
  });
  if (reconstructed.keyringSha256 !== input.keyringSha256) {
    throw new Error("approval keyring hash does not match its trusted key material");
  }
  if (!Object.isFrozen(input) || !Object.isFrozen(input.trustedKeys)) {
    throw new Error("approval keyring trust configuration must be immutable");
  }
  validatedTrustConfigurations.add(input);
}

function parsePublicKey(value: unknown, keyId: string): KeyObject {
  if (
    typeof value !== "string" ||
    value === "" ||
    !BASE64.test(value) ||
    Buffer.from(value, "base64").toString("base64") !== value
  ) {
    throw new Error(`approval key ${keyId} SPKI must be canonical base64`);
  }
  let key: KeyObject;
  try {
    key = createPublicKey({
      key: Buffer.from(value, "base64"),
      format: "der",
      type: "spki",
    });
  } catch {
    throw new Error(`approval key ${keyId} SPKI is invalid`);
  }
  if (canonicalSpkiBase64(key, `approval key ${keyId}`) !== value) {
    throw new Error(`approval key ${keyId} SPKI is not canonical Ed25519`);
  }
  return key;
}

export function parseLegalRightsApprovalKeyring(
  value: unknown,
): LegalRightsApprovalTrustConfiguration {
  if (
    !isObject(value) ||
    !exactKeys(value, [
      "version",
      "policy_version",
      "required_independent_approvals",
      "keys",
    ]) ||
    value.version !== LEGAL_RIGHTS_APPROVAL_KEYRING_VERSION ||
    typeof value.policy_version !== "string" ||
    !Number.isSafeInteger(value.required_independent_approvals) ||
    !Array.isArray(value.keys)
  ) {
    throw new Error("approval keyring document is invalid");
  }
  const trustedKeys = new Map<string, TrustedLegalRightsApprovalKey>();
  for (const item of value.keys) {
    if (
      !isObject(item) ||
      !exactKeys(item, [
        "key_id",
        "algorithm",
        "public_key_spki_base64",
        "reviewer_ref",
        "allowed_reviewer_roles",
        "status",
        "valid_from",
        "expires_at",
        "revoked_at",
      ]) ||
      typeof item.key_id !== "string" ||
      item.algorithm !== "Ed25519" ||
      typeof item.reviewer_ref !== "string" ||
      !Array.isArray(item.allowed_reviewer_roles) ||
      (item.status !== "ACTIVE" && item.status !== "REVOKED")
    ) {
      throw new Error("approval keyring entry is invalid");
    }
    if (trustedKeys.has(item.key_id)) {
      throw new Error(`duplicate approval key id: ${item.key_id}`);
    }
    trustedKeys.set(item.key_id, {
      algorithm: "Ed25519",
      public_key: parsePublicKey(item.public_key_spki_base64, item.key_id),
      reviewer_ref: item.reviewer_ref,
      allowed_reviewer_roles: item.allowed_reviewer_roles as string[],
      status: item.status,
      valid_from: canonicalTimestamp(
        item.valid_from,
        `approval key ${item.key_id} valid_from`,
      ),
      expires_at: canonicalOptionalTimestamp(
        item.expires_at,
        `approval key ${item.key_id} expires_at`,
      ),
      revoked_at: canonicalOptionalTimestamp(
        item.revoked_at,
        `approval key ${item.key_id} revoked_at`,
      ),
    });
  }
  const trust = createLegalRightsApprovalTrustConfiguration({
    policyVersion: value.policy_version,
    requiredApprovals: value.required_independent_approvals as number,
    trustedKeys,
  });
  const normalized = publicDocument({
    policyVersion: trust.policyVersion,
    requiredApprovals: trust.requiredApprovals,
    trustedKeys: trust.trustedKeys,
  });
  if (canonicalJson(normalized) !== canonicalJson(value)) {
    throw new Error("approval keyring must use canonical values and ordering");
  }
  return trust;
}

export function readLegalRightsApprovalKeyring(
  path: string,
): LegalRightsApprovalTrustConfiguration {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `cannot read approval keyring: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parseLegalRightsApprovalKeyring(parsed);
}
