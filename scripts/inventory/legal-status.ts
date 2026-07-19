import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { LEGAL_POLICY_VERSION } from "../../src/legal-compliance.js";
import { resolveVerifiedRuntimeLegalRelease } from "../../src/legal-release-runtime.js";
import { defaultDatabasePath, repositoryRoot } from "./db.js";
import { auditPublicRepositoryBoundary } from "./public-repository-boundary-lib.js";

function hasTable(database: DatabaseSync, table: string): boolean {
  return database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table) !== undefined;
}

function count(database: DatabaseSync, sql: string): number {
  return (database.prepare(sql).get() as { count: number }).count;
}

function optionalCount(database: DatabaseSync, table: string, where = ""): number {
  return hasTable(database, table)
    ? count(database, `SELECT COUNT(*) AS count FROM ${table} ${where}`)
    : 0;
}

function configuredUri(value: string | undefined): boolean {
  if (value === undefined || value.trim() === "") return false;
  try {
    const parsed = new URL(value);
    return ["https:", "mailto:"].includes(parsed.protocol) &&
      parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

const database = new DatabaseSync(defaultDatabasePath, { readOnly: true });
try {
  const rawArtifactCount = optionalCount(database, "raw_artifact");
  const governedArtifactCount = optionalCount(database, "raw_artifact_governance");
  const evidenceReadyArtifactCount = hasTable(database, "raw_artifact_governance")
    ? count(
      database,
      `SELECT COUNT(*) AS count
       FROM raw_artifact_governance
       WHERE pii_scan_status IN ('PASS', 'REDACTED')
         AND secret_scan_status IN ('PASS', 'REDACTED')
         AND redaction_status IN ('NOT_REQUIRED', 'COMPLETE')
         AND takedown_status = 'NONE'`,
    )
    : 0;
  const sourcePolicyCount = optionalCount(
    database,
    "source_rights_policy",
    "WHERE enabled = 1",
  );
  const observationAssessmentCount = optionalCount(
    database,
    "observation_rights_assessment",
  );
  const rightsApprovalCount = optionalCount(database, "legal_rights_approval");
  const collectionAuthorizationCount = optionalCount(
    database,
    "source_collection_authorization",
    "WHERE enabled = 1",
  );
  const collectionApprovalCount = optionalCount(
    database,
    "source_collection_authorization_approval",
  );
  const activeSuppressionCount = optionalCount(
    database,
    "legal_suppression",
    "WHERE active = 1",
  );
  const migrationRunCount = optionalCount(database, "rights_migration_run");

  let signedRelease: {
    release_id: string;
    release_sequence: number;
    published_at: string;
    legal_contact_uri: string;
    legal_valid_until: string | null;
    record_count: number;
    legal_state_sha256: string;
    takedown_release_binding_sha256: string;
    denylist_cutoff_at: string;
  } | null = null;
  let signedReleaseError: string | null = null;
  try {
    const release = resolveVerifiedRuntimeLegalRelease(process.env);
    try {
      signedRelease = {
        release_id: release.release_id,
        release_sequence: release.release_sequence,
        published_at: release.published_at,
        legal_contact_uri: release.legal_contact_uri,
        legal_valid_until: release.legal_valid_until,
        record_count: release.record_count,
        legal_state_sha256: release.legal_state_sha256,
        takedown_release_binding_sha256: release.takedown_release_binding_sha256,
        denylist_cutoff_at: release.denylist_cutoff_at,
      };
    } finally {
      release.dispose();
    }
  } catch (error) {
    signedReleaseError = error instanceof Error ? error.message : String(error);
  }

  const repositoryAudit = auditPublicRepositoryBoundary(repositoryRoot);
  const packageManifest = JSON.parse(
    readFileSync(`${repositoryRoot}/package.json`, "utf8"),
  ) as { private?: unknown; license?: unknown };
  const blockers = new Set<string>();
  if (signedRelease === null) blockers.add("SIGNED_LEGAL_RELEASE_NOT_VERIFIED");
  if (signedRelease !== null && signedRelease.record_count === 0) {
    blockers.add("NO_APPROVED_PUBLIC_RECORDS");
  }
  if (sourcePolicyCount + observationAssessmentCount === 0) {
    blockers.add("NO_HASH_BOUND_RIGHTS_DECISIONS");
  }
  if (rightsApprovalCount === 0) blockers.add("NO_INDEPENDENT_RIGHTS_APPROVALS");
  if (collectionAuthorizationCount === 0) {
    blockers.add("NO_SOURCE_COLLECTION_AUTHORIZATIONS");
  }
  if (collectionApprovalCount === 0) {
    blockers.add("NO_INDEPENDENT_COLLECTION_APPROVALS");
  }
  if (evidenceReadyArtifactCount === 0) {
    blockers.add("NO_GOVERNED_TERMS_EVIDENCE_READY");
  }
  if (governedArtifactCount !== rawArtifactCount) {
    blockers.add("RAW_ARTIFACT_GOVERNANCE_COVERAGE_INCOMPLETE");
  }
  for (const blocker of repositoryAudit.blockers) blockers.add(blocker);
  if (packageManifest.private !== true) blockers.add("PACKAGE_NOT_PRIVATE_DURING_REVIEW");
  if (packageManifest.license === "UNLICENSED" || packageManifest.license == null) {
    blockers.add("PROJECT_CODE_LICENSE_NOT_SELECTED");
  }
  if (!process.env.KOREA_PUBLIC_DATA_OPERATOR_NAME?.trim()) {
    blockers.add("OPERATOR_IDENTITY_NOT_CONFIGURED");
  }
  if (!configuredUri(process.env.KOREA_PUBLIC_DATA_LEGAL_CONTACT_URI)) {
    blockers.add("LEGAL_CONTACT_URI_NOT_CONFIGURED");
  }
  if (!configuredUri(process.env.KOREA_PUBLIC_DATA_PRIVACY_POLICY_URI)) {
    blockers.add("PRIVACY_POLICY_URI_NOT_CONFIGURED");
  }
  if (!configuredUri(process.env.KOREA_PUBLIC_DATA_SERVICE_TERMS_URI)) {
    blockers.add("SERVICE_TERMS_URI_NOT_CONFIGURED");
  }

  const releaseBlockers = [...blockers].sort();
  process.stdout.write(`${JSON.stringify({
    status_version: "legal-status-v2",
    legal_policy_version: LEGAL_POLICY_VERSION,
    release_ready: releaseBlockers.length === 0,
    release_blockers: releaseBlockers,
    signed_release: signedRelease,
    signed_release_error: signedReleaseError,
    rights_ledger: {
      enabled_source_policy_count: sourcePolicyCount,
      observation_assessment_count: observationAssessmentCount,
      independent_approval_envelope_count: rightsApprovalCount,
      active_suppression_count: activeSuppressionCount,
      migration_run_count: migrationRunCount,
    },
    collection_authorization: {
      enabled_decision_count: collectionAuthorizationCount,
      independent_approval_envelope_count: collectionApprovalCount,
    },
    raw_artifacts: {
      artifact_count: rawArtifactCount,
      governed_count: governedArtifactCount,
      governance_missing_count: rawArtifactCount - governedArtifactCount,
      evidence_ready_count: evidenceReadyArtifactCount,
      default_state: "INTERNAL_QUARANTINED_UNLESS_EXPLICITLY_APPROVED",
    },
    repository_boundary: repositoryAudit,
    operator_configuration: {
      operator_identity_configured: Boolean(process.env.KOREA_PUBLIC_DATA_OPERATOR_NAME?.trim()),
      legal_contact_uri_configured: configuredUri(process.env.KOREA_PUBLIC_DATA_LEGAL_CONTACT_URI),
      privacy_policy_uri_configured: configuredUri(process.env.KOREA_PUBLIC_DATA_PRIVACY_POLICY_URI),
      service_terms_uri_configured: configuredUri(process.env.KOREA_PUBLIC_DATA_SERVICE_TERMS_URI),
    },
    package_boundary: {
      private: packageManifest.private,
      license: packageManifest.license,
    },
  }, null, 2)}\n`);
  if (releaseBlockers.length > 0) process.exitCode = 2;
} finally {
  database.close();
}
