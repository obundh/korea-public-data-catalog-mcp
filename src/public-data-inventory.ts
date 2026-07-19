import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  LEGAL_POLICY_VERSION,
  assessPublicMetadataPrivacy,
  sanitizePublicText,
  type PublicDataRightsAssessment,
  type PublicLicenseType,
  type PublicMetadataPrivacyAssessment,
} from "./legal-compliance.js";

export const PUBLIC_DATA_SEARCH_INDEX_VERSION = "canonical-search-index-v1";
const LEGAL_SAFE_SNAPSHOT_VERSION = "legal-safe-canonical-snapshot-v1";
const LEGAL_SAFE_ATTESTATION_VERSION = "legal-safe-snapshot-attestation-v1";
const LEGAL_SAFE_ASSESSMENT_MODE = "PER_OBSERVATION_PAYLOAD_HASH_EXACT_V1";
const LEGAL_SAFE_PROJECTION_MODE = "RIGHTS_FILTERED_RECONSTRUCTED_METADATA_V1";
const LEGAL_RIGHTS_DECISION_VERSION = "legal-rights-decision-v1";
const LEGAL_RIGHTS_APPROVAL_VERSION = "legal-rights-approval-v1";
const SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION =
  "source-collection-authorization-decision-v2";

const LEGAL_SAFE_GUARANTEES = [
  "NO_SOURCE_DESCRIPTION_COPIED",
  "NO_RAW_LICENSE_COPIED",
  "NO_RAW_TERMS_COPIED",
  "CONTROLLED_OBLIGATION_CODES_ONLY",
  "POTENTIAL_PII_FIELDS_SUPPRESS_WHOLE_RECORD",
] as const;

const LEGAL_SAFE_LICENSE_CODES = [
  "KOGL_0",
  "KOGL_1",
  "KOGL_2",
  "KOGL_3",
  "KOGL_4",
  "CUSTOM",
  "NOT_APPLICABLE",
] as const;

type LegalSafeLicenseCode = (typeof LEGAL_SAFE_LICENSE_CODES)[number];
type LegalSafeRightsStatus = "VERIFIED_OPEN" | "VERIFIED_CONDITIONAL";
type LegalSafeRedistributionScope =
  | "METADATA_ONLY"
  | "METADATA_AND_SCHEMA"
  | "DATA_AND_DERIVATIVES";

const LEGAL_SAFE_OBLIGATION_CODES = [
  "ATTRIBUTION_REQUIRED",
  "LINK_ONLY",
  "NON_COMMERCIAL_USE_ONLY",
  "NOTICE_RETENTION_REQUIRED",
  "NO_DERIVATIVE_WORKS",
  "PROVIDER_APPROVAL_REQUIRED",
  "SHARE_ALIKE_REQUIRED",
] as const;

type LegalSafeObligationCode = (typeof LEGAL_SAFE_OBLIGATION_CODES)[number];

export type PublicDataRecordKind =
  | "dataset"
  | "access_unit"
  | "operation"
  | "relation"
  | "non_data";

export interface InventorySnapshotIdentity {
  index_version: string;
  snapshot_version: string;
  epoch_id: string;
  cutoff_at: string;
  content_sha256: string;
  summary_sha256: string;
  legal_policy_version: string | null;
  legal_gate_passed: boolean;
  legal_contact_uri: string | null;
}

export interface PublicDataDenylistTarget {
  target_type: "SOURCE" | "OBSERVATION";
  target_id: string;
}

export interface PublicDataInventoryRuntimeContext {
  expected_legal_gate_binding_sha256?: string;
  denylist_matcher?: (target: PublicDataDenylistTarget) => boolean;
}

export interface InventoryJoinKey {
  key: string;
  basis: string;
  evidence_path: string;
  confidence: "EXACT" | "CANDIDATE" | string;
}

export interface InventoryExactAlias {
  identity_key: string;
  source_id: string;
  external_id: string;
  record_type: string;
  match_basis: string;
  exact: true;
  dedup_evidence: true;
}

export interface AttestedPublicDataRightsAssessment
  extends PublicDataRightsAssessment {
  assessment_mode: typeof LEGAL_SAFE_ASSESSMENT_MODE;
  projection_mode: typeof LEGAL_SAFE_PROJECTION_MODE;
  rights_status: LegalSafeRightsStatus;
  redistribution_scope: LegalSafeRedistributionScope;
  license_code: LegalSafeLicenseCode;
  standard_license_sha256: string;
  obligations: LegalSafeObligationCode[];
  personal_data_status: "NONE_EVIDENCED" | "REDACTED" | "NOT_APPLICABLE";
  third_party_rights_evidence_status: "NONE_EVIDENCED";
  reviewed_at: string;
  next_review_at: string;
  decision_sha256: string;
  safe_record_sha256: string;
  legal_attestation_sha256: string;
}

export interface InventoryRecordSummary {
  canonical_record_id: string;
  identity_key: string;
  logical_dataset_identity_key: string | null;
  record_kind: PublicDataRecordKind;
  title: string;
  description: string;
  classification: string | null;
  access_type: string | null;
  status: string;
  exclusion_reason: string | null;
  provider: {
    code: string | null;
    name: string | null;
    official_owner: string;
  };
  source: {
    source_id: string;
    source_name: string;
    authority_level: string;
    base_url: string;
    enumeration_url: string | null;
    review_state: string;
  };
  official_url: string | null;
  formats: string[];
  update_cycle: string | null;
  temporal_coverage: string | null;
  geographic_coverage: string | null;
  license: string | null;
  rights: AttestedPublicDataRightsAssessment;
  privacy: PublicMetadataPrivacyAssessment;
  authentication: {
    required: boolean | null;
    environment_variable: string | null;
  };
  fields: {
    names: string[];
    authoritative: boolean;
  };
  join_keys: InventoryJoinKey[];
  exact_aliases: InventoryExactAlias[];
  blockers: string[];
  uncertainties: string[];
}

export interface SearchDatasetsInput {
  query?: string;
  regions?: string[];
  classifications?: string[];
  providers?: string[];
  source_ids?: string[];
  access_types?: string[];
  formats?: string[];
  licenses?: string[];
  authentication_required?: boolean;
  statuses?: string[];
  record_kinds?: PublicDataRecordKind[];
  include_non_data?: boolean;
  limit?: number;
  offset?: number;
}

export interface SearchDatasetHit extends InventoryRecordSummary {
  score: number;
}

export interface SearchDatasetsResult {
  snapshot: InventorySnapshotIdentity;
  query: string;
  result_basis: "DATASET" | "ACCESS_FALLBACK" | "EXPLICIT_RECORD_KINDS";
  total: number;
  limit: number;
  offset: number;
  items: SearchDatasetHit[];
  non_data_excluded: boolean;
}

export interface DatasetDetailsResult {
  snapshot: InventorySnapshotIdentity;
  requested_id: string;
  match_basis: "CANONICAL_RECORD_ID" | "IDENTITY_KEY" | "EXACT_ALIAS";
  identity_match_count: number;
  record: InventoryRecordSummary;
  linked: {
    datasets: InventoryRecordSummary[];
    access_units: InventoryRecordSummary[];
    operations: InventoryRecordSummary[];
    relations: InventoryRecordSummary[];
    truncated: boolean;
  };
  deduplication_basis: "EXACT_ALIAS_ONLY";
}

export interface RecommendCombinationInput {
  goal: string;
  data_needs?: string[];
  regions?: string[];
  limit?: number;
}

export interface DownstreamDataClearanceRequirement {
  status: "REQUIRED";
  reason_code: "DOWNSTREAM_DATA_CLEARANCE_REQUIRED";
  assessment_scope: "METADATA_DISCOVERY_AND_PLANNING_ONLY";
  authorization_effect: "NO_DOWNSTREAM_DATA_USE_AUTHORIZATION";
  separate_review_required: {
    actual_data_acquisition: true;
    commercial_use: true;
    modification_or_processing: true;
    dataset_combination: true;
    personal_data_processing_lawfulness: true;
  };
  required_review_sources: ["CURRENT_PROVIDER_TERMS", "LEGAL_REVIEW"];
}

export interface CombinationRecommendation {
  snapshot: InventorySnapshotIdentity;
  goal: string;
  data_needs: string[];
  regions: string[];
  recommended_datasets: Array<
    SearchDatasetHit & {
      matched_needs: string[];
      recommendation_reason: string;
    }
  >;
  unmet_needs: string[];
  join_plan: Array<{
    left_id: string;
    right_id: string;
    shared_keys: Array<{ key: string; confidence: string }>;
    assessment: "DIRECT" | "CANDIDATE" | "NO_VERIFIED_KEY";
  }>;
  combination_steps: string[];
  limitations: string[];
  downstream_data_clearance: DownstreamDataClearanceRequirement;
  deduplication_basis: "EXACT_ALIAS_ONLY";
}

export interface DesignProductInput extends RecommendCombinationInput {
  desired_outputs?: string[];
}

export interface ProductDesignResult {
  snapshot: InventorySnapshotIdentity;
  goal: string;
  product_concept: string;
  recommended_datasets: CombinationRecommendation["recommended_datasets"];
  components: Array<{ name: string; responsibility: string }>;
  data_flow: string[];
  expected_outputs: string[];
  update_strategy: string[];
  implementation_constraints: string[];
  downstream_data_clearance: DownstreamDataClearanceRequirement;
  unmet_needs: string[];
}

export interface FeasibilityInput {
  dataset_ids: string[];
  regions?: string[];
}

export interface FeasibilityResult {
  snapshot: InventorySnapshotIdentity;
  status: "METADATA_DISCOVERY_FEASIBLE" | "PARTIAL" | "NOT_FEASIBLE";
  requested_ids: string[];
  resolved_records: InventoryRecordSummary[];
  missing_ids: string[];
  duplicate_inputs: Array<{
    canonical_record_id: string;
    requested_ids: string[];
    basis: "SAME_CANONICAL_RECORD_OR_EXACT_ALIAS";
  }>;
  joins: Array<{
    left_id: string;
    right_id: string;
    shared_keys: Array<{ key: string; confidence: string }>;
    compatible: boolean;
  }>;
  blockers: string[];
  warnings: string[];
  authentication_requirements: Array<{
    canonical_record_id: string;
    required: boolean | null;
    environment_variable: string | null;
  }>;
  license_requirements: Array<{
    canonical_record_id: string;
    license: string | null;
    license_status: PublicDataRightsAssessment["license_status"];
    license_type: PublicDataRightsAssessment["license_type"];
    commercial_use_allowed: boolean | null;
    modification_allowed: boolean | null;
    third_party_rights_status: PublicDataRightsAssessment["third_party_rights_status"];
    provider_confirmation_required: boolean;
  }>;
  downstream_data_clearance: DownstreamDataClearanceRequirement;
  deduplication_basis: "EXACT_ALIAS_ONLY";
}

interface CanonicalManifestMetadata {
  snapshot_version: string;
  epoch_id: string;
  cutoff_at: string;
  content_sha256: string;
  summary_sha256: string;
  raw_observation_count: number;
  emitted_record_count: number;
  record_kind_counts: Record<PublicDataRecordKind, number>;
  data_access_unit_count_before_dedup: number;
  data_access_unit_count_after_dedup: number;
  logical_dataset_count_before_dedup: number;
  logical_dataset_count_after_dedup: number;
  alias_collapsed_count: number;
  blocker_count: number;
  metadata_gap_record_count: number;
}

interface LegalSafeCommonMetadata {
  source_snapshot_version: string;
  source_epoch_id: string;
  cutoff_at: string;
  evaluated_at: string;
  legal_valid_until: string | null;
  source_content_sha256: string;
  source_manifest_sha256: string;
  legal_policy_version: string;
  legal_contact_uri: string;
  legal_rights_decision_version: string;
  legal_rights_approval_version: string;
  legal_rights_approval_policy_version: string;
  legal_rights_approval_keyring_sha256: string;
  legal_rights_required_independent_approvals: number;
  legal_rights_approved_emitted_record_count: number;
  source_collection_authorization_decision_version: string;
  source_collection_authorization_approval_policy_version: string;
  source_collection_authorization_approval_keyring_sha256: string;
  source_collection_authorization_required_independent_approvals: number;
  source_collection_authorization_evaluated_source_count: number;
  source_collection_authorization_verified_source_count: number;
  source_collection_authorization_emitted_source_count: number;
  source_collection_authorization_emitted_record_count: number;
  legal_state_sha256: string;
  input_count: number;
  emitted: number;
  suppressed_unknown: number;
  suppressed_restricted: number;
  suppressed_personal: number;
  suppressed_stale_or_invalid: number;
  suppressed_other: number;
  output_sha256: string;
  output_bytes: number;
  output_count: number;
  reconciliation_valid: boolean;
}

interface LegalSafeManifestMetadata extends LegalSafeCommonMetadata {
  snapshot_version: string;
  attestation_sha256: string;
  summary_sha256: string;
}

interface LegalSafeAttestationMetadata extends LegalSafeCommonMetadata {
  attestation_version: string;
  status: string;
  assessment_mode: string;
  projection_mode: string;
  guarantees: unknown[];
  attestation_sha256: string;
}

interface LegalSafeGateMetadata {
  policy_version: string;
  status: string;
  snapshot_content_sha256: string;
  output_content_sha256: string;
  assessment_mode: string;
  artifact_projection_mode: string;
  public_record_count: number;
  assessed_record_count: number;
  legal_attestation_sha256: string;
  legal_attestation_file_sha256: string;
  safe_manifest_sha256: string;
  safe_manifest_summary_sha256: string;
  legal_state_sha256: string;
  legal_valid_until: string | null;
  takedown_denylist_binding_sha256: string;
  legal_contact_uri: string;
  binding_sha256: string;
}

interface ValidatedLegalPublication {
  gate: LegalSafeGateMetadata;
  manifest: LegalSafeManifestMetadata;
  attestation: LegalSafeAttestationMetadata;
}

interface EmbeddedLegalSafeRecord {
  schema_version: string;
  canonical_record_id: string;
  record_kind: PublicDataRecordKind;
  source: {
    source_id: string;
    external_id: string;
    record_type: string;
  };
  title: string;
  description: string;
  provider: { code: string | null; name: string | null };
  official_landing_url: string | null;
  classification: string | null;
  access_type: string | null;
  metadata: { formats: string[]; update_cycle: string | null };
  fields: { names: string[]; authoritative: boolean };
  join_keys: Array<{
    key: string;
    basis: "EXPLICIT_PARENT_REFERENCE" | "EXPLICIT_FIELD_NAME_CANDIDATE";
    confidence: "EXACT" | "CANDIDATE";
  }>;
  rights: {
    rights_status: LegalSafeRightsStatus;
    license_code: LegalSafeLicenseCode;
    scope: LegalSafeRedistributionScope;
    personal_data_status: "NONE_EVIDENCED" | "REDACTED" | "NOT_APPLICABLE";
    third_party_rights_status: "NONE_EVIDENCED";
    obligations: LegalSafeObligationCode[];
    evidence: Array<{
      official_url: string;
      artifact_id: string;
      artifact_sha256: string;
      selected_text_sha256: string;
      captured_at: string;
    }>;
    reviewed_at: string;
    next_review_at: string;
    decision_sha256: string;
    recommendation_eligible: true;
  };
  provenance: {
    observation_id: string;
    payload_sha256: string;
    source_projection_rule_version: string;
  };
}

export interface InventoryCoverageStatus {
  snapshot: InventorySnapshotIdentity;
  count_source: "CANONICAL_MANIFEST" | "SIGNED_RELEASE_TAKEDOWN_OVERLAY";
  count_scope: "VERIFIED_RUNTIME_SNAPSHOT_RECORDS_ONLY";
  is_national_total: false;
  completeness_claimed: false;
  source_count: number;
  sources_with_records: number;
  raw_observation_count: number;
  typed_projection_count: number;
  emitted_record_count: number;
  record_count: number;
  record_kind_counts: Record<PublicDataRecordKind, number>;
  status_counts: Record<string, number>;
  join_key_count: number;
  exact_alias_count: number;
  exact_alias_evidence_count: number;
  alias_collapsed_count: number;
  hard_blocker_count: number;
  blocker_record_count: number;
  metadata_gap_record_count: number;
  data_access_unit_count_before_dedup: number;
  data_access_unit_count_after_dedup: number;
  access_unit_count: number;
  logical_dataset_count_before_dedup: number;
  logical_dataset_count_after_dedup: number;
  logical_dataset_count: number;
}

interface RecordRow {
  canonical_record_id: string;
  record_kind: PublicDataRecordKind;
  identity_key: string;
  logical_dataset_identity_key: string | null;
  source_id: string;
  external_id: string;
  source_record_type: string;
  title: string;
  description: string;
  provider_code: string | null;
  provider_name: string | null;
  official_landing_url: string | null;
  classification: string | null;
  access_type: string | null;
  status: string;
  exclusion_reason: string | null;
  formats_json: string;
  update_cycle: string | null;
  temporal_coverage: string | null;
  geographic_coverage: string | null;
  license: string | null;
  authentication_required: number | null;
  authentication_environment_variable: string | null;
  field_names_json: string;
  field_authoritative: number;
  blockers_json: string;
  record_json: string;
  payload_sha256: string | null;
  source_name: string;
  source_official_owner: string;
  source_authority_level: string;
  source_base_url: string;
  source_enumeration_url: string | null;
  source_review_state: string;
  fts_rank?: number;
}

interface RecordRightsAssessmentRow {
  canonical_record_id: string;
  assessed_payload_sha256: string;
  license_code: string;
  standard_license_sha256: string;
  rights_status: LegalSafeRightsStatus;
  redistribution_scope: LegalSafeRedistributionScope;
  personal_data_status: "NONE_EVIDENCED" | "REDACTED" | "NOT_APPLICABLE";
  third_party_rights_status: "NONE_EVIDENCED";
  obligations_json: string;
  terms_evidence_json: string;
  reviewed_at: string;
  next_review_at: string;
  decision_sha256: string;
  recommendation_eligible: number;
  safe_record_sha256: string;
  legal_attestation_sha256: string;
}

interface SourceRow {
  source_id: string;
  name: string;
  official_owner: string;
  base_url: string;
  authority_level: string;
  collector_type: string;
  enumeration_url: string | null;
  auth_env_var: string | null;
  review_state: string;
  enabled: number;
  discovered_from: string;
  notes: string;
  record_count: number;
  dataset_count: number;
  access_unit_count: number;
  operation_count: number;
  relation_count: number;
  non_data_count: number;
  blocker_record_count: number;
}

const recordSelect = `
  r.canonical_record_id, r.record_kind, r.identity_key,
  r.logical_dataset_identity_key, r.source_id, r.external_id,
  r.source_record_type, r.title, r.description, r.provider_code,
  r.provider_name, r.official_landing_url, r.classification,
  r.access_type, r.status, r.exclusion_reason, r.formats_json,
  r.update_cycle, r.temporal_coverage, r.geographic_coverage,
  r.license, r.authentication_required,
  r.authentication_environment_variable, r.field_names_json,
  r.field_authoritative, r.blockers_json, r.record_json,
  json_extract(r.record_json, '$.provenance.payload_sha256') AS payload_sha256,
  s.name AS source_name, s.official_owner AS source_official_owner,
  s.authority_level AS source_authority_level,
  s.base_url AS source_base_url,
  s.enumeration_url AS source_enumeration_url,
  s.review_state AS source_review_state`;

const LEGAL_RECORD_ALLOWED_SQL =
  "legal_record_allowed(r.source_id, json_extract(r.record_json, '$.provenance.observation_id')) = 1";

function jsonStringArray(value: string): string[] {
  const parsed = JSON.parse(value) as unknown;
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === "string")
    : [];
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isLegalContactUri(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "mailto:";
  } catch {
    return false;
  }
}

function hasTable(database: DatabaseSync, table: string): boolean {
  return database
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) !== undefined;
}

function parseTermsEvidence(
  value: string,
): EmbeddedLegalSafeRecord["rights"]["evidence"] | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const result: EmbeddedLegalSafeRecord["rights"]["evidence"] = [];
    for (const item of parsed) {
      if (!isObject(item) || !hasExactKeys(item, [
        "official_url",
        "artifact_id",
        "artifact_sha256",
        "selected_text_sha256",
        "captured_at",
      ])) return null;
      const evidence = item as Record<string, unknown>;
      if (typeof evidence.artifact_id !== "string" || evidence.artifact_id.trim() === "") {
        return null;
      }
      if (!isSha256(evidence.artifact_sha256) || !isSha256(evidence.selected_text_sha256)) {
        return null;
      }
      if (!isTimestamp(evidence.captured_at) || typeof evidence.official_url !== "string") {
        return null;
      }
      try {
        if (new URL(evidence.official_url).protocol !== "https:") return null;
      } catch {
        return null;
      }
      result.push(evidence as unknown as EmbeddedLegalSafeRecord["rights"]["evidence"][number]);
    }
    return result;
  } catch {
    return null;
  }
}

function firstTermsEvidenceUrl(value: string): string | null {
  return parseTermsEvidence(value)?.[0]?.official_url ?? null;
}

const LEGAL_COMMON_KEYS = [
  "source_snapshot_version",
  "source_epoch_id",
  "cutoff_at",
  "evaluated_at",
  "legal_valid_until",
  "source_content_sha256",
  "source_manifest_sha256",
  "legal_policy_version",
  "legal_contact_uri",
  "legal_rights_decision_version",
  "legal_rights_approval_version",
  "legal_rights_approval_policy_version",
  "legal_rights_approval_keyring_sha256",
  "legal_rights_required_independent_approvals",
  "legal_rights_approved_emitted_record_count",
  "source_collection_authorization_decision_version",
  "source_collection_authorization_approval_policy_version",
  "source_collection_authorization_approval_keyring_sha256",
  "source_collection_authorization_required_independent_approvals",
  "source_collection_authorization_evaluated_source_count",
  "source_collection_authorization_verified_source_count",
  "source_collection_authorization_emitted_source_count",
  "source_collection_authorization_emitted_record_count",
  "legal_state_sha256",
  "input_count",
  "emitted",
  "suppressed_unknown",
  "suppressed_restricted",
  "suppressed_personal",
  "suppressed_stale_or_invalid",
  "suppressed_other",
  "output_sha256",
  "output_bytes",
  "output_count",
  "reconciliation_valid",
] as const;

function validLegalCommon(value: Record<string, unknown>): boolean {
  for (const key of [
    "source_content_sha256",
    "source_manifest_sha256",
    "legal_rights_approval_keyring_sha256",
    "source_collection_authorization_approval_keyring_sha256",
    "legal_state_sha256",
    "output_sha256",
  ] as const) {
    if (!isSha256(value[key])) return false;
  }
  for (const key of [
    "input_count",
    "emitted",
    "suppressed_unknown",
    "suppressed_restricted",
    "suppressed_personal",
    "suppressed_stale_or_invalid",
    "suppressed_other",
    "output_bytes",
    "output_count",
    "legal_rights_required_independent_approvals",
    "legal_rights_approved_emitted_record_count",
    "source_collection_authorization_required_independent_approvals",
    "source_collection_authorization_evaluated_source_count",
    "source_collection_authorization_verified_source_count",
    "source_collection_authorization_emitted_source_count",
    "source_collection_authorization_emitted_record_count",
  ] as const) {
    if (!isNonNegativeInteger(value[key])) return false;
  }
  if (
    value.source_snapshot_version !== "canonical-metadata-snapshot-v1" ||
    typeof value.source_epoch_id !== "string" ||
    value.source_epoch_id === "" ||
    !isTimestamp(value.cutoff_at) ||
    !isTimestamp(value.evaluated_at) ||
    Date.parse(value.evaluated_at) < Date.parse(value.cutoff_at) ||
    Date.parse(value.evaluated_at) > Date.now() + 5 * 60_000 ||
    value.legal_policy_version !== LEGAL_POLICY_VERSION ||
    value.legal_rights_decision_version !== LEGAL_RIGHTS_DECISION_VERSION ||
    value.legal_rights_approval_version !== LEGAL_RIGHTS_APPROVAL_VERSION ||
    value.legal_rights_approval_policy_version !== LEGAL_POLICY_VERSION ||
    value.source_collection_authorization_decision_version !==
      SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION ||
    value.source_collection_authorization_approval_policy_version !==
      LEGAL_POLICY_VERSION ||
    !isLegalContactUri(value.legal_contact_uri) ||
    value.reconciliation_valid !== true
  ) {
    return false;
  }
  const suppressed =
    (value.suppressed_unknown as number) +
    (value.suppressed_restricted as number) +
    (value.suppressed_personal as number) +
    (value.suppressed_stale_or_invalid as number) +
    (value.suppressed_other as number);
  const emitted = value.emitted as number;
  const legalValidUntil = value.legal_valid_until;
  if (
    (emitted === 0) !== (legalValidUntil === null) ||
    (legalValidUntil !== null &&
      (!isTimestamp(legalValidUntil) ||
        Date.parse(value.evaluated_at as string) >= Date.parse(legalValidUntil) ||
        Date.now() >= Date.parse(legalValidUntil)))
  ) {
    return false;
  }
  const requiredRightsApprovals =
    value.legal_rights_required_independent_approvals as number;
  const requiredSourceApprovals =
    value.source_collection_authorization_required_independent_approvals as number;
  const evaluatedSourceCount =
    value.source_collection_authorization_evaluated_source_count as number;
  const verifiedSourceCount =
    value.source_collection_authorization_verified_source_count as number;
  const emittedSourceCount =
    value.source_collection_authorization_emitted_source_count as number;
  const sourceAuthorizedEmittedRecordCount =
    value.source_collection_authorization_emitted_record_count as number;
  return value.output_count === emitted &&
    value.legal_rights_approved_emitted_record_count === emitted &&
    sourceAuthorizedEmittedRecordCount === emitted &&
    requiredRightsApprovals >= 2 &&
    requiredSourceApprovals === requiredRightsApprovals &&
    value.source_collection_authorization_approval_keyring_sha256 ===
      value.legal_rights_approval_keyring_sha256 &&
    verifiedSourceCount <= evaluatedSourceCount &&
    emittedSourceCount <= verifiedSourceCount &&
    emittedSourceCount <= sourceAuthorizedEmittedRecordCount &&
    (sourceAuthorizedEmittedRecordCount === 0 || emittedSourceCount > 0) &&
    value.input_count === emitted + suppressed;
}

function commonProjection(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(LEGAL_COMMON_KEYS.map((key) => [key, value[key]]));
}

function validGlobalLegalGate(
  database: DatabaseSync,
  gateValue: unknown,
  manifest: CanonicalManifestMetadata,
  safeManifestValue: unknown,
  attestationValue: unknown,
): ValidatedLegalPublication | null {
  try {
    if (!isObject(gateValue) || !isObject(safeManifestValue) || !isObject(attestationValue)) {
      return null;
    }
    if (!hasExactKeys(gateValue, [
      "policy_version",
      "status",
      "snapshot_content_sha256",
      "output_content_sha256",
      "assessment_mode",
      "artifact_projection_mode",
      "public_record_count",
      "assessed_record_count",
      "legal_attestation_sha256",
      "legal_attestation_file_sha256",
      "safe_manifest_sha256",
      "safe_manifest_summary_sha256",
      "legal_state_sha256",
      "legal_valid_until",
      "takedown_denylist_binding_sha256",
      "legal_contact_uri",
      "binding_sha256",
    ])) return null;
    if (!hasExactKeys(safeManifestValue, [
      "snapshot_version",
      ...LEGAL_COMMON_KEYS,
      "attestation_sha256",
      "summary_sha256",
    ])) return null;
    if (!hasExactKeys(attestationValue, [
      "attestation_version",
      "status",
      "assessment_mode",
      "projection_mode",
      "guarantees",
      ...LEGAL_COMMON_KEYS,
      "attestation_sha256",
    ])) return null;
    if (!validLegalCommon(safeManifestValue) || !validLegalCommon(attestationValue)) {
      return null;
    }
    const safeManifest = safeManifestValue as unknown as LegalSafeManifestMetadata;
    const attestation = attestationValue as unknown as LegalSafeAttestationMetadata;
    const gate = gateValue as unknown as LegalSafeGateMetadata;
    if (
      safeManifest.snapshot_version !== LEGAL_SAFE_SNAPSHOT_VERSION ||
      attestation.attestation_version !== LEGAL_SAFE_ATTESTATION_VERSION ||
      attestation.status !== "PASS" ||
      attestation.assessment_mode !== LEGAL_SAFE_ASSESSMENT_MODE ||
      attestation.projection_mode !== LEGAL_SAFE_PROJECTION_MODE ||
      canonicalJson(attestation.guarantees) !== canonicalJson(LEGAL_SAFE_GUARANTEES) ||
      canonicalJson(commonProjection(safeManifestValue)) !==
        canonicalJson(commonProjection(attestationValue)) ||
      !isSha256(attestation.attestation_sha256) ||
      !isSha256(safeManifest.attestation_sha256) ||
      !isSha256(safeManifest.summary_sha256)
    ) return null;
    const { attestation_sha256: _attestationHash, ...unsignedAttestation } =
      attestationValue;
    if (
      sha256(canonicalJson(unsignedAttestation)) !== attestation.attestation_sha256 ||
      safeManifest.attestation_sha256 !== attestation.attestation_sha256
    ) return null;
    const { summary_sha256: _manifestSummary, ...unsignedSafeManifest } =
      safeManifestValue;
    if (sha256(canonicalJson(unsignedSafeManifest)) !== safeManifest.summary_sha256) {
      return null;
    }
    if (
      manifest.snapshot_version !== LEGAL_SAFE_SNAPSHOT_VERSION ||
      manifest.epoch_id !== safeManifest.source_epoch_id ||
      manifest.cutoff_at !== safeManifest.cutoff_at ||
      manifest.content_sha256 !== safeManifest.output_sha256 ||
      manifest.raw_observation_count !== safeManifest.input_count ||
      manifest.emitted_record_count !== safeManifest.output_count ||
      manifest.alias_collapsed_count !== 0 ||
      manifest.blocker_count !== 0 ||
      manifest.metadata_gap_record_count !== 0 ||
      manifest.data_access_unit_count_before_dedup !==
        manifest.data_access_unit_count_after_dedup ||
      manifest.logical_dataset_count_before_dedup !==
        manifest.logical_dataset_count_after_dedup
    ) return null;
    const {
      summary_sha256: _runtimeManifestSummary,
      ...unsignedRuntimeManifest
    } = manifest;
    if (manifest.summary_sha256 !== sha256(canonicalJson(unsignedRuntimeManifest))) {
      return null;
    }

    const attestationFileSha256 = sha256(`${canonicalJson(attestationValue)}\n`);
    const safeManifestFileSha256 = sha256(`${canonicalJson(safeManifestValue)}\n`);
    if (
      gate.policy_version !== LEGAL_POLICY_VERSION ||
      gate.status !== "PASS" ||
      gate.snapshot_content_sha256 !== manifest.content_sha256 ||
      gate.output_content_sha256 !== safeManifest.output_sha256 ||
      gate.assessment_mode !== LEGAL_SAFE_ASSESSMENT_MODE ||
      gate.artifact_projection_mode !== LEGAL_SAFE_PROJECTION_MODE ||
      gate.public_record_count !== manifest.emitted_record_count ||
      gate.assessed_record_count !== manifest.emitted_record_count ||
      gate.legal_attestation_sha256 !== attestation.attestation_sha256 ||
      gate.legal_attestation_file_sha256 !== attestationFileSha256 ||
      gate.safe_manifest_sha256 !== safeManifestFileSha256 ||
      gate.safe_manifest_summary_sha256 !== safeManifest.summary_sha256 ||
      gate.legal_state_sha256 !== safeManifest.legal_state_sha256 ||
      gate.legal_valid_until !== safeManifest.legal_valid_until ||
      !isSha256(gate.takedown_denylist_binding_sha256) ||
      gate.legal_contact_uri !== safeManifest.legal_contact_uri ||
      !isSha256(gate.binding_sha256)
    ) return null;
    const expectedBinding = {
      policy_version: LEGAL_POLICY_VERSION,
      output_content_sha256: safeManifest.output_sha256,
      legal_attestation_sha256: attestation.attestation_sha256,
      legal_attestation_file_sha256: attestationFileSha256,
      safe_manifest_sha256: safeManifestFileSha256,
      safe_manifest_summary_sha256: safeManifest.summary_sha256,
      legal_state_sha256: safeManifest.legal_state_sha256,
      legal_valid_until: safeManifest.legal_valid_until,
      takedown_denylist_binding_sha256: gate.takedown_denylist_binding_sha256,
      assessment_mode: LEGAL_SAFE_ASSESSMENT_MODE,
      projection_mode: LEGAL_SAFE_PROJECTION_MODE,
      public_record_count: manifest.emitted_record_count,
    };
    if (gate.binding_sha256 !== sha256(canonicalJson(expectedBinding))) return null;
    if (!hasTable(database, "record_rights_assessment")) return null;

    const count = (table: string): number =>
      (database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
    if (
      count("records") !== manifest.emitted_record_count ||
      count("record_rights_assessment") !== manifest.emitted_record_count ||
      count("record_search") !== manifest.emitted_record_count ||
      count("aliases") !== 0
    ) return null;
    const kindRows = database
      .prepare("SELECT record_kind, COUNT(*) AS count FROM records GROUP BY record_kind")
      .all() as unknown as Array<{ record_kind: PublicDataRecordKind; count: number }>;
    const actualKinds = new Map(kindRows.map((row) => [row.record_kind, row.count]));
    for (const kind of ["dataset", "access_unit", "operation", "relation", "non_data"] as const) {
      if ((actualKinds.get(kind) ?? 0) !== manifest.record_kind_counts[kind]) return null;
    }
    if (actualKinds.size !== 5 && manifest.emitted_record_count > 0) {
      if ([...actualKinds.keys()].some((kind) => !["dataset", "access_unit", "operation", "relation", "non_data"].includes(kind))) {
        return null;
      }
    }
    const invalidRecord = database.prepare(
      `SELECT 1 AS invalid
       FROM records r
       LEFT JOIN record_rights_assessment a USING (canonical_record_id)
       WHERE a.canonical_record_id IS NULL
          OR r.identity_key <> r.canonical_record_id
          OR r.logical_dataset_identity_key IS NOT NULL
          OR r.temporal_coverage IS NOT NULL
          OR r.geographic_coverage IS NOT NULL
          OR r.authentication_required IS NOT NULL
          OR r.authentication_environment_variable IS NOT NULL
          OR r.blockers_json <> '[]'
          OR json_valid(r.record_json) <> 1
          OR json_extract(r.record_json, '$.schema_version') <> ?
          OR json_extract(r.record_json, '$.canonical_record_id') <> r.canonical_record_id
          OR json_extract(r.record_json, '$.record_kind') <> r.record_kind
          OR json_extract(r.record_json, '$.source.source_id') <> r.source_id
          OR json_extract(r.record_json, '$.source.external_id') <> r.external_id
          OR json_extract(r.record_json, '$.source.record_type') <> r.source_record_type
          OR json_extract(r.record_json, '$.title') <> r.title
          OR json_extract(r.record_json, '$.description') <> r.description
          OR json_extract(r.record_json, '$.rights.license_code') IS NOT r.license
          OR json_extract(r.record_json, '$.provenance.payload_sha256') <> a.assessed_payload_sha256
          OR json_extract(r.record_json, '$.rights.rights_status') <> a.rights_status
          OR json_extract(r.record_json, '$.rights.scope') <> a.redistribution_scope
          OR json_extract(r.record_json, '$.rights.personal_data_status') <> a.personal_data_status
          OR json_extract(r.record_json, '$.rights.third_party_rights_status') <> a.third_party_rights_status
          OR json_extract(r.record_json, '$.rights.decision_sha256') <> a.decision_sha256
          OR a.legal_attestation_sha256 <> ?
          OR a.recommendation_eligible <> 1
          OR a.rights_status NOT IN ('VERIFIED_OPEN', 'VERIFIED_CONDITIONAL')
          OR a.redistribution_scope NOT IN ('METADATA_ONLY', 'METADATA_AND_SCHEMA', 'DATA_AND_DERIVATIVES')
          OR a.personal_data_status NOT IN ('NONE_EVIDENCED', 'REDACTED', 'NOT_APPLICABLE')
          OR a.third_party_rights_status <> 'NONE_EVIDENCED'
          OR length(a.assessed_payload_sha256) <> 64
          OR length(a.standard_license_sha256) <> 64
          OR length(a.decision_sha256) <> 64
          OR length(a.safe_record_sha256) <> 64
          OR json_valid(a.obligations_json) <> 1
          OR json_valid(a.terms_evidence_json) <> 1
          OR json_array_length(a.terms_evidence_json) < 1
          OR julianday(a.reviewed_at) IS NULL
          OR julianday(a.next_review_at) IS NULL
          OR julianday(a.reviewed_at) > julianday(?)
          OR julianday(a.next_review_at) <= julianday(?)
       LIMIT 1`,
    ).get(
      LEGAL_SAFE_SNAPSHOT_VERSION,
      attestation.attestation_sha256,
      attestation.evaluated_at,
      new Date().toISOString(),
    );
    if (invalidRecord !== undefined) return null;
    const invalidSource = database.prepare(
      `SELECT 1 AS invalid FROM sources
       WHERE authority_level <> 'OWNER'
          OR collector_type <> 'LEGAL_SAFE_SNAPSHOT'
          OR auth_env_var IS NOT NULL
          OR review_state <> 'LEGAL_SAFE_ATTESTED'
          OR enabled <> 1
          OR discovered_from <> 'LEGAL_SAFE_SNAPSHOT'
          OR notes <> ''
       LIMIT 1`,
    ).get();
    if (invalidSource !== undefined) return null;
    return { gate, manifest: safeManifest, attestation };
  } catch {
    return null;
  }
}

function assessmentVerifiesRecord(
  row: RecordRow,
  assessment: RecordRightsAssessmentRow | undefined,
  legalAttestationSha256: string,
): EmbeddedLegalSafeRecord | null {
  if (assessment === undefined || row.payload_sha256 === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.record_json) as unknown;
  } catch {
    return null;
  }
  if (!isObject(parsed) || canonicalJson(parsed) !== row.record_json) return null;
  if (!hasExactKeys(parsed, [
    "schema_version",
    "canonical_record_id",
    "record_kind",
    "source",
    "title",
    "description",
    "provider",
    "official_landing_url",
    "classification",
    "access_type",
    "metadata",
    "fields",
    "join_keys",
    "rights",
    "provenance",
  ])) return null;
  const record = parsed as unknown as EmbeddedLegalSafeRecord;
  if (
    !isObject(record.source) ||
    !hasExactKeys(record.source as unknown as Record<string, unknown>, ["source_id", "external_id", "record_type"]) ||
    !isObject(record.provider) ||
    !hasExactKeys(record.provider as unknown as Record<string, unknown>, ["code", "name"]) ||
    !isObject(record.metadata) ||
    !hasExactKeys(record.metadata as unknown as Record<string, unknown>, ["formats", "update_cycle"]) ||
    !isObject(record.fields) ||
    !hasExactKeys(record.fields as unknown as Record<string, unknown>, ["names", "authoritative"]) ||
    !isObject(record.rights) ||
    !hasExactKeys(record.rights as unknown as Record<string, unknown>, [
      "rights_status",
      "license_code",
      "scope",
      "personal_data_status",
      "third_party_rights_status",
      "obligations",
      "evidence",
      "reviewed_at",
      "next_review_at",
      "decision_sha256",
      "recommendation_eligible",
    ]) ||
    !isObject(record.provenance) ||
    !hasExactKeys(record.provenance as unknown as Record<string, unknown>, [
      "observation_id",
      "payload_sha256",
      "source_projection_rule_version",
    ])
  ) return null;
  const obligations = Array.isArray(record.rights.obligations) &&
      record.rights.obligations.every((item) =>
        typeof item === "string" &&
        LEGAL_SAFE_OBLIGATION_CODES.includes(item as LegalSafeObligationCode))
    ? record.rights.obligations
    : null;
  const evidence = parseTermsEvidence(assessment.terms_evidence_json);
  if (
    record.schema_version !== LEGAL_SAFE_SNAPSHOT_VERSION ||
    record.canonical_record_id !== row.canonical_record_id ||
    record.record_kind !== row.record_kind ||
    record.source.source_id !== row.source_id ||
    record.source.external_id !== row.external_id ||
    record.source.record_type !== row.source_record_type ||
    record.title !== row.title ||
    record.description !== row.description ||
    record.provider.code !== row.provider_code ||
    record.provider.name !== row.provider_name ||
    record.official_landing_url !== row.official_landing_url ||
    record.classification !== row.classification ||
    record.access_type !== row.access_type ||
    canonicalJson(record.metadata.formats) !== row.formats_json ||
    record.metadata.update_cycle !== row.update_cycle ||
    canonicalJson(record.fields.names) !== row.field_names_json ||
    (record.fields.authoritative ? 1 : 0) !== row.field_authoritative ||
    !Array.isArray(record.join_keys) ||
    record.provenance.payload_sha256 !== row.payload_sha256 ||
    record.provenance.source_projection_rule_version !== "canonical-metadata-snapshot-v1" ||
    assessment.canonical_record_id !== row.canonical_record_id ||
    assessment.assessed_payload_sha256 !== record.provenance.payload_sha256 ||
    assessment.license_code !== record.rights.license_code ||
    row.license !== record.rights.license_code ||
    assessment.standard_license_sha256 !==
      sha256(record.rights.license_code.normalize("NFKC").trim()) ||
    assessment.rights_status !== record.rights.rights_status ||
    assessment.redistribution_scope !== record.rights.scope ||
    assessment.personal_data_status !== record.rights.personal_data_status ||
    assessment.third_party_rights_status !== record.rights.third_party_rights_status ||
    obligations === null ||
    new Set(obligations).size !== obligations.length ||
    canonicalJson(obligations) !== assessment.obligations_json ||
    evidence === null ||
    canonicalJson(record.rights.evidence) !== assessment.terms_evidence_json ||
    canonicalJson(evidence) !== assessment.terms_evidence_json ||
    assessment.reviewed_at !== record.rights.reviewed_at ||
    assessment.next_review_at !== record.rights.next_review_at ||
    assessment.decision_sha256 !== record.rights.decision_sha256 ||
    assessment.recommendation_eligible !== 1 ||
    record.rights.recommendation_eligible !== true ||
    assessment.safe_record_sha256 !== sha256(row.record_json) ||
    assessment.legal_attestation_sha256 !== legalAttestationSha256 ||
    !LEGAL_SAFE_LICENSE_CODES.includes(record.rights.license_code) ||
    !["VERIFIED_OPEN", "VERIFIED_CONDITIONAL"].includes(record.rights.rights_status) ||
    !["METADATA_ONLY", "METADATA_AND_SCHEMA", "DATA_AND_DERIVATIVES"].includes(record.rights.scope) ||
    !["NONE_EVIDENCED", "REDACTED", "NOT_APPLICABLE"].includes(record.rights.personal_data_status) ||
    record.rights.third_party_rights_status !== "NONE_EVIDENCED" ||
    !isTimestamp(record.rights.reviewed_at) ||
    !isTimestamp(record.rights.next_review_at) ||
    Date.parse(record.rights.next_review_at) <= Date.now() ||
    !isSha256(record.rights.decision_sha256)
  ) return null;
  const requiredObligations: Partial<Record<LegalSafeLicenseCode, LegalSafeObligationCode[]>> = {
    KOGL_1: ["ATTRIBUTION_REQUIRED"],
    KOGL_2: ["ATTRIBUTION_REQUIRED", "NON_COMMERCIAL_USE_ONLY"],
    KOGL_3: ["ATTRIBUTION_REQUIRED", "NO_DERIVATIVE_WORKS"],
    KOGL_4: ["ATTRIBUTION_REQUIRED", "NON_COMMERCIAL_USE_ONLY", "NO_DERIVATIVE_WORKS"],
  };
  if ((requiredObligations[record.rights.license_code] ?? []).some(
    (obligation) => !obligations.includes(obligation),
  )) return null;
  for (const join of record.join_keys) {
    if (
      !isObject(join) ||
      !hasExactKeys(join as unknown as Record<string, unknown>, ["key", "basis", "confidence"]) ||
      typeof join.key !== "string" ||
      !["EXPLICIT_PARENT_REFERENCE", "EXPLICIT_FIELD_NAME_CANDIDATE"].includes(join.basis) ||
      !["EXACT", "CANDIDATE"].includes(join.confidence)
    ) return null;
  }
  return record;
}

function publicLicenseTypeForCode(code: LegalSafeLicenseCode): PublicLicenseType {
  switch (code) {
    case "KOGL_0": return "KOGL_TYPE_0";
    case "KOGL_1": return "KOGL_TYPE_1";
    case "KOGL_2": return "KOGL_TYPE_2";
    case "KOGL_3": return "KOGL_TYPE_3";
    case "KOGL_4": return "KOGL_TYPE_4";
    case "CUSTOM": return "SOURCE_SPECIFIC_UNREVIEWED";
    case "NOT_APPLICABLE": return "NOT_STATED";
  }
}

function attestedUseConditions(
  code: LegalSafeLicenseCode,
  obligations: readonly LegalSafeObligationCode[],
): { commercial: boolean | null; modification: boolean | null } {
  let commercial: boolean | null;
  let modification: boolean | null;
  switch (code) {
    case "KOGL_0":
    case "KOGL_1":
      commercial = true;
      modification = true;
      break;
    case "KOGL_2":
      commercial = false;
      modification = true;
      break;
    case "KOGL_3":
      commercial = true;
      modification = false;
      break;
    case "KOGL_4":
      commercial = false;
      modification = false;
      break;
    case "CUSTOM":
    case "NOT_APPLICABLE":
      commercial = null;
      modification = null;
      break;
  }
  if (obligations.includes("NON_COMMERCIAL_USE_ONLY")) commercial = false;
  if (obligations.includes("NO_DERIVATIVE_WORKS")) modification = false;
  return { commercial, modification };
}

function attestedRightsAssessment(
  row: RecordRow,
  assessment: RecordRightsAssessmentRow,
  record: EmbeddedLegalSafeRecord,
): AttestedPublicDataRightsAssessment {
  const obligations = [...record.rights.obligations];
  const conditions = attestedUseConditions(record.rights.license_code, obligations);
  const providerConfirmationRequired =
    record.rights.rights_status !== "VERIFIED_OPEN" ||
    ["CUSTOM", "NOT_APPLICABLE"].includes(record.rights.license_code) ||
    obligations.includes("PROVIDER_APPROVAL_REQUIRED");
  return {
    policy_version: LEGAL_POLICY_VERSION,
    assessment_mode: LEGAL_SAFE_ASSESSMENT_MODE,
    projection_mode: LEGAL_SAFE_PROJECTION_MODE,
    rights_status: record.rights.rights_status,
    redistribution_scope: record.rights.scope,
    license_code: record.rights.license_code,
    standard_license_sha256: assessment.standard_license_sha256,
    obligations,
    personal_data_status: record.rights.personal_data_status,
    third_party_rights_evidence_status: "NONE_EVIDENCED",
    reviewed_at: record.rights.reviewed_at,
    next_review_at: record.rights.next_review_at,
    decision_sha256: record.rights.decision_sha256,
    safe_record_sha256: assessment.safe_record_sha256,
    legal_attestation_sha256: assessment.legal_attestation_sha256,
    license_status:
      record.rights.rights_status === "VERIFIED_OPEN" ? "VERIFIED" : "CONDITIONAL",
    license_type: publicLicenseTypeForCode(record.rights.license_code),
    // The safe index deliberately contains no raw/free-form license text.
    raw_license: null,
    license_evidence_url: firstTermsEvidenceUrl(assessment.terms_evidence_json),
    license_checked_at: record.rights.reviewed_at,
    attribution_required: true,
    attribution_text: `출처: ${row.source_official_owner} (${row.official_landing_url ?? row.source_base_url})`,
    commercial_use_allowed: conditions.commercial,
    modification_allowed: conditions.modification,
    ai_training_addendum: false,
    ai_training_only: false,
    third_party_rights_status: "NOT_STATED",
    public_disclosure_scope:
      record.rights.scope === "METADATA_ONLY"
        ? "FACTUAL_METADATA_AND_OFFICIAL_LINK"
        : "FULL_METADATA",
    provider_confirmation_required: providerConfirmationRequired,
    verified_terms_evidence: true,
    recommendation_eligible:
      record.rights.rights_status === "VERIFIED_OPEN" &&
      assessment.recommendation_eligible === 1,
    actual_data_values_collected: false,
  };
}

function nonEmptyStrings(values: readonly string[] | undefined): string[] {
  return [...new Set((values ?? []).map((item) => item.trim()).filter(Boolean))].sort();
}

function downstreamDataClearanceRequirement(): DownstreamDataClearanceRequirement {
  return {
    status: "REQUIRED",
    reason_code: "DOWNSTREAM_DATA_CLEARANCE_REQUIRED",
    assessment_scope: "METADATA_DISCOVERY_AND_PLANNING_ONLY",
    authorization_effect: "NO_DOWNSTREAM_DATA_USE_AUTHORIZATION",
    separate_review_required: {
      actual_data_acquisition: true,
      commercial_use: true,
      modification_or_processing: true,
      dataset_combination: true,
      personal_data_processing_lawfulness: true,
    },
    required_review_sources: ["CURRENT_PROVIDER_TERMS", "LEGAL_REVIEW"],
  };
}

function pageValue(value: number | undefined, fallback: number, max: number): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 0 || resolved > max) {
    throw new Error(`pagination value must be an integer between 0 and ${max}`);
  }
  return resolved;
}

function ftsExpression(query: string): string | null {
  const tokens = query
    .normalize("NFKC")
    .match(/[\p{L}\p{N}_-]+/gu)
    ?.map((token) => token.replaceAll('"', '""'))
    .filter(Boolean)
    .slice(0, 16);
  if (!tokens || tokens.length === 0) return null;
  return tokens.map((token) => `"${token}"*`).join(" OR ");
}

const KOREAN_REGION_GROUPS = [
  ["서울", "서울특별시", "서울시"],
  ["부산", "부산광역시", "부산시"],
  ["대구", "대구광역시", "대구시"],
  ["인천", "인천광역시", "인천시"],
  ["광주", "광주광역시", "광주시"],
  ["대전", "대전광역시", "대전시"],
  ["울산", "울산광역시", "울산시"],
  ["세종", "세종특별자치시", "세종시"],
  ["경기", "경기도"],
  ["강원", "강원특별자치도", "강원도"],
  ["충북", "충청북도"],
  ["충남", "충청남도"],
  ["전북", "전북특별자치도", "전라북도"],
  ["전남", "전라남도"],
  ["경북", "경상북도"],
  ["경남", "경상남도"],
  ["제주", "제주특별자치도", "제주도"],
] as const;

function normalizedSearchText(value: string | null | undefined): string {
  return (value ?? "").normalize("NFKC").toLocaleLowerCase("ko-KR");
}

function regionKeys(values: readonly string[]): Set<string> {
  const text = normalizedSearchText(values.join(" "));
  return new Set(
    KOREAN_REGION_GROUPS.filter((group) =>
      group.some((alias) => text.includes(normalizedSearchText(alias))),
    ).map((group) => group[0]),
  );
}

function regionalDisposition(
  item: InventoryRecordSummary,
  regions: readonly string[],
): "REQUESTED" | "NATIONAL_OR_UNKNOWN" | "CONFLICT" {
  if (regions.length === 0) return "NATIONAL_OR_UNKNOWN";
  const requested = regionKeys(regions);
  const labelKeys = regionKeys([item.title, item.provider.name ?? ""]);
  const requestedInLabel = [...requested].some((key) => labelKeys.has(key));
  if (requestedInLabel) return "REQUESTED";
  const conflictingLabel = [...labelKeys].some((key) => !requested.has(key));
  const requestedInGeography = regions.some((region) =>
    normalizedSearchText(item.geographic_coverage).includes(normalizedSearchText(region)),
  );
  if (requestedInGeography && conflictingLabel) return "CONFLICT";
  if (requestedInGeography) return "REQUESTED";
  const requestedInDescription = regions.some((region) =>
    normalizedSearchText(item.description).includes(normalizedSearchText(region)),
  );
  if (requestedInDescription && !conflictingLabel) return "REQUESTED";
  return conflictingLabel ? "CONFLICT" : "NATIONAL_OR_UNKNOWN";
}

function relevanceAdjustment(
  item: InventoryRecordSummary,
  query: string,
  regions: readonly string[],
): number {
  const tokens = query
    .normalize("NFKC")
    .match(/[\p{L}\p{N}_-]+/gu)
    ?.map((token) => normalizedSearchText(token))
    .filter(Boolean) ?? [];
  const fields = [
    [normalizedSearchText(item.title), 180],
    [normalizedSearchText(item.provider.name), 70],
    [normalizedSearchText(item.classification), 35],
    [normalizedSearchText(item.description), 20],
    [normalizedSearchText(item.fields.names.join(" ")), 10],
  ] as const;
  let score = 0;
  for (const token of tokens) {
    for (const [text, weight] of fields) {
      if (text.includes(token)) score += weight;
    }
  }
  if (item.fields.names.length > 0) score += 25;
  if (item.fields.authoritative) score += 25;
  if (item.join_keys.length > 0) score += 35;
  if (item.official_url !== null) score += 5;
  if (item.blockers.length === 0) score += 10;
  const regional = regionalDisposition(item, regions);
  if (regional === "REQUESTED") score += 140;
  if (regional === "CONFLICT") score -= 500;
  return score;
}

function recommendationTitleKey(title: string): string {
  return normalizedSearchText(title).replace(/[^\p{L}\p{N}]+/gu, "");
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function combineConfidence(left: string, right: string): string {
  return left === "EXACT" && right === "EXACT" ? "EXACT" : "CANDIDATE";
}

function sharedJoinKeys(
  left: readonly InventoryJoinKey[],
  right: readonly InventoryJoinKey[],
): Array<{ key: string; confidence: string }> {
  const rightByName = new Map(right.map((item) => [item.key, item]));
  return left
    .flatMap((item) => {
      const matching = rightByName.get(item.key);
      return matching
        ? [{ key: item.key, confidence: combineConfidence(item.confidence, matching.confidence) }]
        : [];
    })
    .sort((a, b) => a.key.localeCompare(b.key));
}

function combinations<T>(values: readonly T[]): Array<[T, T]> {
  const result: Array<[T, T]> = [];
  for (let left = 0; left < values.length; left += 1) {
    for (let right = left + 1; right < values.length; right += 1) {
      result.push([values[left]!, values[right]!]);
    }
  }
  return result;
}

const canonicalManifestCountFields = [
  "raw_observation_count",
  "emitted_record_count",
  "data_access_unit_count_before_dedup",
  "data_access_unit_count_after_dedup",
  "logical_dataset_count_before_dedup",
  "logical_dataset_count_after_dedup",
  "alias_collapsed_count",
  "blocker_count",
  "metadata_gap_record_count",
] as const satisfies ReadonlyArray<keyof CanonicalManifestMetadata>;

function assertCanonicalManifestMetadata(
  value: unknown,
): asserts value is CanonicalManifestMetadata {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Canonical search index metadata is incomplete");
  }
  const manifest = value as Partial<CanonicalManifestMetadata>;
  for (const field of [
    "snapshot_version",
    "epoch_id",
    "cutoff_at",
    "content_sha256",
    "summary_sha256",
  ] as const) {
    if (typeof manifest[field] !== "string" || manifest[field].length === 0) {
      throw new Error(`Canonical search index manifest has invalid ${field}`);
    }
  }
  for (const field of canonicalManifestCountFields) {
    const count = manifest[field];
    if (!Number.isSafeInteger(count) || (count as number) < 0) {
      throw new Error(`Canonical search index manifest has invalid ${field}`);
    }
  }
  const complete = manifest as CanonicalManifestMetadata;
  if (
    complete.record_kind_counts === null ||
    typeof complete.record_kind_counts !== "object" ||
    Array.isArray(complete.record_kind_counts)
  ) {
    throw new Error("Canonical search index manifest has invalid record_kind_counts");
  }
  const kinds: PublicDataRecordKind[] = [
    "dataset",
    "access_unit",
    "operation",
    "relation",
    "non_data",
  ];
  for (const kind of kinds) {
    const count = complete.record_kind_counts[kind];
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Canonical search index manifest has invalid record_kind_counts.${kind}`);
    }
  }
  const emittedFromKinds = kinds.reduce(
    (sum, kind) => sum + complete.record_kind_counts[kind],
    0,
  );
  if (emittedFromKinds !== complete.emitted_record_count) {
    throw new Error("Canonical search index manifest record-kind total does not match emitted_record_count");
  }
  if (
    complete.record_kind_counts.access_unit !==
      complete.data_access_unit_count_before_dedup ||
    complete.record_kind_counts.dataset !==
      complete.logical_dataset_count_before_dedup
  ) {
    throw new Error("Canonical search index manifest pre-dedup counts do not match typed projections");
  }
  if (
    complete.data_access_unit_count_after_dedup >
      complete.data_access_unit_count_before_dedup ||
    complete.logical_dataset_count_after_dedup >
      complete.logical_dataset_count_before_dedup
  ) {
    throw new Error("Canonical search index manifest post-dedup count exceeds pre-dedup count");
  }
  const collapsed =
    complete.data_access_unit_count_before_dedup -
      complete.data_access_unit_count_after_dedup +
    (complete.logical_dataset_count_before_dedup -
      complete.logical_dataset_count_after_dedup);
  if (complete.alias_collapsed_count !== collapsed) {
    throw new Error("Canonical search index manifest alias_collapsed_count is inconsistent");
  }
  if (
    complete.blocker_count > complete.emitted_record_count ||
    complete.metadata_gap_record_count > complete.emitted_record_count
  ) {
    throw new Error("Canonical search index manifest blocker or metadata-gap count is inconsistent");
  }
}

export class PublicDataInventory {
  readonly indexPath: string;
  readonly snapshot: InventorySnapshotIdentity;
  private readonly database: DatabaseSync;
  private readonly canonicalManifest: CanonicalManifestMetadata;
  private readonly legalPublication: ValidatedLegalPublication | null;
  private readonly legalGatePassed: boolean;
  private readonly legalContactUri: string | null;
  private readonly runtimeContext: PublicDataInventoryRuntimeContext;
  private closed = false;

  constructor(indexPath: string, runtimeContext: PublicDataInventoryRuntimeContext = {}) {
    this.indexPath = resolve(indexPath);
    this.runtimeContext = runtimeContext;
    if (!existsSync(this.indexPath)) {
      throw new Error(`Canonical search index does not exist: ${this.indexPath}`);
    }
    this.database = new DatabaseSync(this.indexPath, { readOnly: true });
    try {
      this.database.exec("PRAGMA query_only = ON; PRAGMA foreign_keys = ON;");
      this.database.function(
        "legal_record_allowed",
        { deterministic: true, directOnly: true },
        (sourceId, observationId) => {
          if (typeof sourceId !== "string" || typeof observationId !== "string") {
            return 0;
          }
          const matcher = this.runtimeContext.denylist_matcher;
          if (matcher === undefined) return 1;
          try {
            return matcher({ target_type: "SOURCE", target_id: sourceId }) ||
                matcher({ target_type: "OBSERVATION", target_id: observationId })
              ? 0
              : 1;
          } catch {
            return 0;
          }
        },
      );
      const userVersion = this.database.prepare("PRAGMA user_version").get() as
        | { user_version: number }
        | undefined;
      if (userVersion?.user_version !== 1) {
        throw new Error(`Unsupported canonical search index user_version=${userVersion?.user_version}`);
      }
      const metadata = new Map(
        (this.database
          .prepare("SELECT key, value_json FROM metadata ORDER BY key")
          .all() as unknown as Array<{ key: string; value_json: string }>).map(
          (row) => [row.key, JSON.parse(row.value_json) as unknown],
        ),
      );
      const indexVersion = metadata.get("index_version");
      if (indexVersion !== PUBLIC_DATA_SEARCH_INDEX_VERSION) {
        throw new Error(`Unsupported canonical search index version: ${String(indexVersion)}`);
      }
      const manifest = metadata.get("canonical_manifest");
      assertCanonicalManifestMetadata(manifest);
      this.canonicalManifest = manifest;
      const legalGate = metadata.get("legal_gate");
      const legalPublication = validGlobalLegalGate(
        this.database,
        legalGate,
        manifest,
        metadata.get("legal_safe_manifest"),
        metadata.get("legal_safe_attestation"),
      );
      this.legalPublication =
        legalPublication !== null &&
        (runtimeContext.expected_legal_gate_binding_sha256 === undefined ||
          runtimeContext.expected_legal_gate_binding_sha256 ===
            legalPublication.gate.binding_sha256)
          ? legalPublication
          : null;
      this.legalGatePassed = this.legalPublication !== null;
      this.legalContactUri = this.legalGatePassed
        ? this.legalPublication!.gate.legal_contact_uri
        : null;
      this.snapshot = {
        index_version: indexVersion,
        snapshot_version: manifest.snapshot_version,
        epoch_id: manifest.epoch_id,
        cutoff_at: manifest.cutoff_at,
        content_sha256: manifest.content_sha256,
        summary_sha256: manifest.summary_sha256,
        legal_policy_version: this.legalGatePassed ? LEGAL_POLICY_VERSION : null,
        legal_gate_passed: this.legalGatePassed,
        legal_contact_uri: this.legalContactUri,
      };
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.database.close();
    this.closed = true;
  }

  availability(): {
    available: true;
    readonly: true;
    network_access: false;
    snapshot: InventorySnapshotIdentity;
  } {
    this.assertOpen();
    return {
      available: true,
      readonly: true,
      network_access: false,
      snapshot: this.snapshot,
    };
  }

  coverage(): InventoryCoverageStatus {
    this.assertOpen();
    this.assertLegalPublicationGate();
    const source = this.database
      .prepare(
        `SELECT COUNT(DISTINCT r.source_id) AS source_count
         FROM records r WHERE ${LEGAL_RECORD_ALLOWED_SQL}`,
      )
      .get() as { source_count: number };
    const statusRows = this.database
      .prepare(
        `SELECT r.status AS key, COUNT(*) AS count FROM records r
         WHERE ${LEGAL_RECORD_ALLOWED_SQL}
         GROUP BY r.status ORDER BY r.status`,
      )
      .all() as unknown as Array<{ key: string; count: number }>;
    const kindRows = this.database
      .prepare(
        `SELECT r.record_kind AS key, COUNT(*) AS count FROM records r
         WHERE ${LEGAL_RECORD_ALLOWED_SQL}
         GROUP BY r.record_kind ORDER BY r.record_kind`,
      )
      .all() as unknown as Array<{ key: PublicDataRecordKind; count: number }>;
    const recordKindCounts: Record<PublicDataRecordKind, number> = {
      dataset: 0,
      access_unit: 0,
      operation: 0,
      relation: 0,
      non_data: 0,
    };
    for (const row of kindRows) recordKindCounts[row.key] = row.count;
    const recordCount = Object.values(recordKindCounts)
      .reduce((sum, value) => sum + value, 0);
    const joinKeyCount = (
      this.database.prepare(
        `SELECT COUNT(*) AS count FROM join_keys j
         JOIN records r USING (canonical_record_id)
         WHERE ${LEGAL_RECORD_ALLOWED_SQL}`,
      ).get() as {
        count: number;
      }
    ).count;
    const exactAliasEvidenceCount = (
      this.database
        .prepare(
          `SELECT COUNT(*) AS count FROM aliases a
           JOIN records r USING (canonical_record_id)
           WHERE a.exact = 1 AND ${LEGAL_RECORD_ALLOWED_SQL}`,
        )
        .get() as { count: number }
    ).count;
    const manifest = this.canonicalManifest;
    const overlayActive = this.runtimeContext.denylist_matcher !== undefined;
    return {
      snapshot: this.snapshot,
      count_source: overlayActive
        ? "SIGNED_RELEASE_TAKEDOWN_OVERLAY"
        : "CANONICAL_MANIFEST",
      count_scope: "VERIFIED_RUNTIME_SNAPSHOT_RECORDS_ONLY",
      is_national_total: false,
      completeness_claimed: false,
      source_count: source.source_count,
      sources_with_records: source.source_count,
      raw_observation_count: overlayActive ? recordCount : manifest.raw_observation_count,
      typed_projection_count: recordCount,
      emitted_record_count: recordCount,
      record_count: recordCount,
      record_kind_counts: recordKindCounts,
      status_counts: Object.fromEntries(statusRows.map((row) => [row.key, row.count])),
      join_key_count: joinKeyCount,
      exact_alias_count: exactAliasEvidenceCount,
      exact_alias_evidence_count: exactAliasEvidenceCount,
      alias_collapsed_count: 0,
      hard_blocker_count: 0,
      blocker_record_count: 0,
      metadata_gap_record_count: 0,
      data_access_unit_count_before_dedup: recordKindCounts.access_unit,
      data_access_unit_count_after_dedup: recordKindCounts.access_unit,
      access_unit_count: recordKindCounts.access_unit,
      logical_dataset_count_before_dedup: recordKindCounts.dataset,
      logical_dataset_count_after_dedup: recordKindCounts.dataset,
      logical_dataset_count: recordKindCounts.dataset,
    };
  }

  listSources(options: {
    query?: string;
    authority_levels?: string[];
    review_states?: string[];
    enabled?: boolean;
    only_with_records?: boolean;
    limit?: number;
    offset?: number;
  } = {}): {
    snapshot: InventorySnapshotIdentity;
    total: number;
    limit: number;
    offset: number;
    sources: Array<{
      source_id: string;
      name: string;
      official_owner: string;
      official_urls: { base: string; enumeration: string | null };
      authority_level: string;
      collector_type: string;
      review_state: string;
      enabled: boolean;
      coverage: {
        records: number;
        datasets: number;
        access_units: number;
        operations: number;
        relations: number;
        non_data: number;
        blockers: number;
      };
    }>;
  } {
    this.assertOpen();
    this.assertLegalPublicationGate();
    const limit = pageValue(options.limit, 50, 200);
    const offset = pageValue(options.offset, 0, 1_000_000_000);
    const where: string[] = [];
    const params: Array<string | number | null> = [];
    if (options.query?.trim()) {
      where.push("(s.name LIKE ? OR s.official_owner LIKE ?)");
      const pattern = `%${options.query.trim()}%`;
      params.push(pattern, pattern);
    }
    for (const [column, values] of [
      ["s.authority_level", nonEmptyStrings(options.authority_levels)],
      ["s.review_state", nonEmptyStrings(options.review_states)],
    ] as const) {
      if (values.length > 0) {
        where.push(`${column} IN (${placeholders(values.length)})`);
        params.push(...values);
      }
    }
    if (options.enabled !== undefined) {
      where.push("s.enabled = ?");
      params.push(options.enabled ? 1 : 0);
    }
    if (options.only_with_records) where.push("a.record_count > 0");
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const allowedSourceCte = `
      WITH allowed_source_counts AS (
        SELECT r.source_id,
               COUNT(*) AS record_count,
               SUM(CASE WHEN r.record_kind = 'dataset' THEN 1 ELSE 0 END) AS dataset_count,
               SUM(CASE WHEN r.record_kind = 'access_unit' THEN 1 ELSE 0 END) AS access_unit_count,
               SUM(CASE WHEN r.record_kind = 'operation' THEN 1 ELSE 0 END) AS operation_count,
               SUM(CASE WHEN r.record_kind = 'relation' THEN 1 ELSE 0 END) AS relation_count,
               SUM(CASE WHEN r.record_kind = 'non_data' THEN 1 ELSE 0 END) AS non_data_count
        FROM records r
        WHERE ${LEGAL_RECORD_ALLOWED_SQL}
        GROUP BY r.source_id
      )`;
    const total = (
      this.database.prepare(
        `${allowedSourceCte}
         SELECT COUNT(*) AS count FROM sources s
         JOIN allowed_source_counts a ON a.source_id = s.source_id ${clause}`,
      ).get(...params) as {
        count: number;
      }
    ).count;
    const rows = this.database
      .prepare(
        `${allowedSourceCte}
         SELECT s.source_id, s.name, s.official_owner, s.base_url,
                s.authority_level, s.collector_type, s.enumeration_url,
                s.auth_env_var, s.review_state, s.enabled, s.discovered_from,
                s.notes, a.record_count, a.dataset_count, a.access_unit_count,
                a.operation_count, a.relation_count, a.non_data_count,
                0 AS blocker_record_count
         FROM sources s
         JOIN allowed_source_counts a ON a.source_id = s.source_id ${clause}
         ORDER BY s.source_id LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as SourceRow[];
    return {
      snapshot: this.snapshot,
      total,
      limit,
      offset,
      sources: rows.map((row) => ({
        source_id: row.source_id,
        name: row.name,
        official_owner: row.official_owner,
        official_urls: { base: row.base_url, enumeration: row.enumeration_url },
        authority_level: row.authority_level,
        collector_type: row.collector_type,
        review_state: row.review_state,
        enabled: row.enabled === 1,
        coverage: {
          records: row.record_count,
          datasets: row.dataset_count,
          access_units: row.access_unit_count,
          operations: row.operation_count,
          relations: row.relation_count,
          non_data: row.non_data_count,
          blockers: row.blocker_record_count,
        },
      })),
    };
  }

  searchDatasets(input: SearchDatasetsInput = {}): SearchDatasetsResult {
    this.assertOpen();
    this.assertLegalPublicationGate();
    const limit = pageValue(input.limit, 20, 100);
    const offset = pageValue(input.offset, 0, 1_000_000_000);
    const query = input.query?.trim() ?? "";
    const databaseLimit =
      query && offset === 0 && limit > 0
        ? Math.min(100, Math.max(limit * 5, 40))
        : limit;
    const explicitKinds = nonEmptyStrings(input.record_kinds) as PublicDataRecordKind[];
    let kinds: PublicDataRecordKind[];
    let basis: SearchDatasetsResult["result_basis"];
    let search: { total: number; rows: RecordRow[] };
    if (explicitKinds.length > 0) {
      kinds = input.include_non_data
        ? explicitKinds
        : explicitKinds.filter((kind) => kind !== "non_data");
      if (kinds.length === 0) {
        return {
          snapshot: this.snapshot,
          query: input.query?.trim() ?? "",
          result_basis: "EXPLICIT_RECORD_KINDS",
          total: 0,
          limit,
          offset,
          items: [],
          non_data_excluded: !input.include_non_data,
        };
      }
      basis = "EXPLICIT_RECORD_KINDS";
      search = this.searchRows(input, kinds, databaseLimit, offset);
    } else {
      kinds = ["dataset"];
      basis = "DATASET";
      search = this.searchRows(input, kinds, databaseLimit, offset);
      if (search.total === 0) {
        kinds = ["access_unit"];
        basis = "ACCESS_FALLBACK";
        search = this.searchRows(input, kinds, databaseLimit, offset);
      }
    }
    const { total, rows } = search;
    const summaries = this.hydrateRows(rows);
    const rowById = new Map(rows.map((row) => [row.canonical_record_id, row]));
    const rankedItems = summaries.map((item) => {
      const rank = rowById.get(item.canonical_record_id)?.fts_rank ?? 0;
      const kindScore = item.record_kind === "dataset" ? 1_000 : 900;
      const statusScore = item.status === "ACTIVE" ? 50 : item.status === "BLOCKED" ? -50 : -100;
      return {
        ...item,
        score: Number(
          (
            kindScore +
            statusScore -
            rank +
            relevanceAdjustment(item, query, nonEmptyStrings(input.regions))
          ).toFixed(6),
        ),
      };
    });
    const items =
      query && offset === 0
        ? rankedItems
            .sort(
              (left, right) =>
                right.score - left.score ||
                left.canonical_record_id.localeCompare(right.canonical_record_id),
            )
            .slice(0, limit)
        : rankedItems;
    return {
      snapshot: this.snapshot,
      query,
      result_basis: basis,
      total,
      limit,
      offset,
      items,
      non_data_excluded: !input.include_non_data,
    };
  }

  getDatasetDetails(idOrIdentityKey: string): DatasetDetailsResult | null {
    this.assertOpen();
    this.assertLegalPublicationGate();
    const requestedId = idOrIdentityKey.trim();
    if (!requestedId) throw new Error("dataset id or identity key is required");
    const matches = this.database
      .prepare(
        `SELECT ${recordSelect},
                CASE
                  WHEN r.canonical_record_id = ? THEN 0
                  WHEN r.identity_key = ? THEN 1
                  ELSE 2
                END AS match_order
         FROM records r JOIN sources s ON s.source_id = r.source_id
         WHERE ${LEGAL_RECORD_ALLOWED_SQL} AND (
               r.canonical_record_id = ? OR r.identity_key = ? OR
               r.canonical_record_id IN (
                 SELECT canonical_record_id FROM aliases
                 WHERE identity_key = ? AND exact = 1
               ))
         ORDER BY match_order,
                  CASE r.record_kind WHEN 'dataset' THEN 0 WHEN 'access_unit' THEN 1 ELSE 2 END,
                  r.canonical_record_id
         LIMIT 101`,
      )
      .all(requestedId, requestedId, requestedId, requestedId, requestedId) as unknown as Array<
      RecordRow & { match_order: number }
    >;
    if (matches.length === 0) return null;
    const selected = matches[0]!;
    const matchBasis =
      selected.match_order === 0
        ? "CANONICAL_RECORD_ID"
        : selected.match_order === 1
          ? "IDENTITY_KEY"
          : "EXACT_ALIAS";
    const logicalKey =
      selected.logical_dataset_identity_key ??
      (selected.record_kind === "dataset" ? selected.identity_key : null);
    // Every projected dataset/access/operation with an authoritative parent is
    // assigned the parent's logical identity by the snapshot exporter.  Use
    // those indexed columns for the normal path.  The previous OR also parsed
    // $.parent from every 1.2M record, defeating both records_logical_idx and
    // records_identity_idx and making a single detail lookup take ~16 seconds.
    // JSON parent inspection is retained only for legacy rows that genuinely
    // lack a logical identity, scoped to their source before parsing JSON.
    const linkedRows =
      logicalKey !== null
        ? (this.database
            .prepare(
              `SELECT ${recordSelect}
               FROM records r JOIN sources s ON s.source_id = r.source_id
               WHERE ${LEGAL_RECORD_ALLOWED_SQL} AND
                     r.canonical_record_id <> ? AND
                     (r.logical_dataset_identity_key = ? OR r.identity_key = ?)
               ORDER BY CASE r.record_kind
                          WHEN 'dataset' THEN 0 WHEN 'access_unit' THEN 1
                          WHEN 'operation' THEN 2 WHEN 'relation' THEN 3 ELSE 4 END,
                        r.canonical_record_id
               LIMIT 251`,
            )
            .all(
              selected.canonical_record_id,
              logicalKey,
              logicalKey,
            ) as unknown as RecordRow[])
        : (this.database
            .prepare(
              `SELECT ${recordSelect}
               FROM records r JOIN sources s ON s.source_id = r.source_id
               WHERE ${LEGAL_RECORD_ALLOWED_SQL} AND
                     r.canonical_record_id <> ? AND r.source_id = ? AND
                     json_extract(r.record_json, '$.parent.source_id') = ? AND
                     json_extract(r.record_json, '$.parent.external_id') = ?
               ORDER BY CASE r.record_kind
                          WHEN 'dataset' THEN 0 WHEN 'access_unit' THEN 1
                          WHEN 'operation' THEN 2 WHEN 'relation' THEN 3 ELSE 4 END,
                        r.canonical_record_id
               LIMIT 251`,
            )
            .all(
              selected.canonical_record_id,
              selected.source_id,
              selected.source_id,
              selected.external_id,
            ) as unknown as RecordRow[]);
    const record = this.hydrateRows([selected])[0];
    if (record === undefined) return null;
    const linked = this.hydrateRows(linkedRows.slice(0, 250));
    return {
      snapshot: this.snapshot,
      requested_id: requestedId,
      match_basis: matchBasis,
      identity_match_count: matches.length,
      record,
      linked: {
        datasets: linked.filter((item) => item.record_kind === "dataset"),
        access_units: linked.filter((item) => item.record_kind === "access_unit"),
        operations: linked.filter((item) => item.record_kind === "operation"),
        relations: linked.filter((item) => item.record_kind === "relation"),
        truncated: linkedRows.length > 250,
      },
      deduplication_basis: "EXACT_ALIAS_ONLY",
    };
  }

  recommendCombination(input: RecommendCombinationInput): CombinationRecommendation {
    this.assertOpen();
    const goal = input.goal.trim();
    if (!goal) throw new Error("goal is required");
    const dataNeeds = nonEmptyStrings(input.data_needs);
    const effectiveNeeds = dataNeeds.length > 0 ? dataNeeds : [goal];
    const regions = nonEmptyStrings(input.regions);
    const limit = pageValue(input.limit, 8, 20);
    const byId = new Map<
      string,
      SearchDatasetHit & { matched_needs: string[]; recommendation_reason: string }
    >();
    const unmetNeeds: string[] = [];
    for (const need of effectiveNeeds) {
      const result = this.searchDatasets({
        query: need,
        statuses: ["ACTIVE"],
        limit: regions.length > 0 ? 100 : 24,
      });
      const verifiedOpenIds = this.runtimeVerifiedOpenRecommendationIds(
        result.items.map((item) => item.canonical_record_id),
      );
      const candidates = result.items
        .filter(
          (hit) =>
            verifiedOpenIds.has(hit.canonical_record_id) &&
            hit.rights.recommendation_eligible &&
            hit.privacy.potential_personal_data_fields.length === 0,
        )
        .map((hit) => ({ hit, region: regionalDisposition(hit, regions) }))
        .filter((item) => item.region !== "CONFLICT")
        .sort(
          (left, right) =>
            (left.region === "REQUESTED" ? 0 : 1) -
              (right.region === "REQUESTED" ? 0 : 1) ||
            right.hit.score - left.hit.score ||
            left.hit.canonical_record_id.localeCompare(right.hit.canonical_record_id),
        );
      if (candidates.length === 0) {
        unmetNeeds.push(need);
        continue;
      }
      const seenTitles = new Set<string>();
      let acceptedForNeed = 0;
      for (const candidate of candidates) {
        const titleKey = recommendationTitleKey(candidate.hit.title);
        if (seenTitles.has(titleKey)) continue;
        seenTitles.add(titleKey);
        const hit =
          candidate.region === "REQUESTED"
            ? candidate.hit
            : {
                ...candidate.hit,
                uncertainties: nonEmptyStrings([
                  ...candidate.hit.uncertainties,
                  "REGIONAL_APPLICABILITY_NOT_VERIFIED",
                ]),
              };
        const existing = byId.get(hit.canonical_record_id);
        if (existing) {
          existing.matched_needs = nonEmptyStrings([...existing.matched_needs, need]);
          acceptedForNeed += 1;
          if (acceptedForNeed >= 3) break;
          continue;
        }
        byId.set(hit.canonical_record_id, {
          ...hit,
          matched_needs: [need],
          recommendation_reason: `${need} 요구와 ${hit.rights.public_disclosure_scope === "FULL_METADATA" ? "제목·설명·분류·필드 메타데이터" : "공개 가능한 제목·분류·기초 메타데이터"}가 일치하며 ${result.result_basis === "DATASET" ? "논리 dataset" : "접근 가능한 distribution"}으로 확인됨${candidate.region === "REQUESTED" ? "; 요청 지역이 제목·제공기관·공간범위 중 하나 이상에서 교차 확인됨" : "; 전국 적용 가능성 또는 지역 범위는 구현 전에 확인 필요"}`,
        });
        acceptedForNeed += 1;
        if (acceptedForNeed >= 3) break;
      }
    }
    const recommendationPool = [...byId.values()];
    const selected: typeof recommendationPool = [];
    const selectedIds = new Set<string>();
    const remainingNeeds = new Set(effectiveNeeds);
    while (selected.length < limit && remainingNeeds.size > 0) {
      const next = recommendationPool
        .filter(
          (item) =>
            !selectedIds.has(item.canonical_record_id) &&
            item.matched_needs.some((need) => remainingNeeds.has(need)),
        )
        .sort(
          (left, right) =>
            right.matched_needs.filter((need) => remainingNeeds.has(need)).length -
              left.matched_needs.filter((need) => remainingNeeds.has(need)).length ||
            right.score - left.score ||
            left.canonical_record_id.localeCompare(right.canonical_record_id),
        )[0];
      if (!next) break;
      selected.push(next);
      selectedIds.add(next.canonical_record_id);
      for (const need of next.matched_needs) remainingNeeds.delete(need);
    }
    const recommended = [
      ...selected,
      ...recommendationPool
        .filter((item) => !selectedIds.has(item.canonical_record_id))
        .sort(
          (a, b) =>
            b.matched_needs.length - a.matched_needs.length ||
            b.score - a.score ||
            a.canonical_record_id.localeCompare(b.canonical_record_id),
        ),
    ].slice(0, limit);
    const joinPlan = combinations(recommended).map(([left, right]) => {
      const shared = sharedJoinKeys(left.join_keys, right.join_keys);
      return {
        left_id: left.canonical_record_id,
        right_id: right.canonical_record_id,
        shared_keys: shared,
        assessment: shared.some((item) => item.confidence === "EXACT")
          ? ("DIRECT" as const)
          : shared.length > 0
            ? ("CANDIDATE" as const)
            : ("NO_VERIFIED_KEY" as const),
      };
    });
    const limitations = nonEmptyStrings([
      "DOWNSTREAM_DATA_CLEARANCE_REQUIRED: 이 결과는 메타데이터 후보 탐색·기획만 지원하며 원자료 이용 허가가 아님",
      ...(!this.legalGatePassed
        ? ["LEGAL_COMPLIANCE_GATE_NOT_PASSED: 현재 snapshot은 검색 참고용이며 자동 추천에 사용할 수 없음"]
        : []),
      ...unmetNeeds.map((need) => `${need}: 일치하는 dataset/access unit을 찾지 못함`),
      ...recommended.flatMap((item) => item.uncertainties),
      ...joinPlan
        .filter((item) => item.assessment === "NO_VERIFIED_KEY")
        .map((item) => `${item.left_id} ↔ ${item.right_id}: 검증된 공통 join key 없음`),
    ]);
    return {
      snapshot: this.snapshot,
      goal,
      data_needs: effectiveNeeds,
      regions,
      recommended_datasets: recommended,
      unmet_needs: unmetNeeds,
      join_plan: joinPlan,
      combination_steps: [
        "각 공식 landing URL에서 구현 시점의 배포 형식·이용조건을 재확인한다.",
        "공통 행정구역 코드·좌표·기관 ID 등 검증된 join key를 동일 타입과 기준시점으로 정규화한다.",
        "갱신주기와 시간·지역 범위가 다른 데이터는 기준일을 명시해 결합한다.",
        "결합 결과의 미충족 요구와 blocker를 제품 화면·문서에 함께 표시한다.",
      ],
      limitations,
      downstream_data_clearance: downstreamDataClearanceRequirement(),
      deduplication_basis: "EXACT_ALIAS_ONLY",
    };
  }

  designProduct(input: DesignProductInput): ProductDesignResult {
    const recommendation = this.recommendCombination(input);
    const expectedOutputs = nonEmptyStrings(input.desired_outputs);
    const constraints = nonEmptyStrings([
      ...recommendation.limitations,
      ...recommendation.recommended_datasets.flatMap((item) =>
        item.authentication.required
          ? [`${item.title}: 인증 필요 (${item.authentication.environment_variable ?? "키 이름 미확인"})`]
          : [],
      ),
      ...recommendation.recommended_datasets.flatMap((item) =>
        item.rights.provider_confirmation_required
          ? [`${item.title}: 이용조건 또는 제3자 권리를 제공기관에서 재확인해야 함`]
          : [],
      ),
      "생성형 AI가 이 설계안을 재서술해 사용자에게 제공하면 AI 생성 결과임을 사전에 고지하고 결과에도 표시한다.",
      "이 서비스가 제공기관·정부의 공식 서비스나 후원을 받는 것으로 오인되지 않도록 비공식 서비스임을 표시한다.",
    ]);
    return {
      snapshot: this.snapshot,
      goal: recommendation.goal,
      product_concept: `${recommendation.goal}을 위해 ${recommendation.recommended_datasets.length}개 공식 메타데이터 소스를 조합하는 정적 기획안`,
      recommended_datasets: recommendation.recommended_datasets,
      components: [
        { name: "metadata discovery", responsibility: "봉인된 canonical SQLite에서 후보 데이터와 공식 URL 검색" },
        { name: "source adapters", responsibility: "구현 단계에서 각 제공기관 파일/API를 별도 취득" },
        { name: "normalization", responsibility: "행정코드·좌표·시간·기관 식별자를 공통 스키마로 변환" },
        { name: "combination engine", responsibility: "검증된 join key와 기준일로 데이터 결합" },
        { name: "rights and privacy gate", responsibility: "라이선스·제3자 권리·개인정보 조건을 출시 전에 차단 또는 최소 공개로 전환" },
        { name: "product layer", responsibility: "지도·점수·비교·리포트 등 사용자 결과 제공" },
      ],
      data_flow: [
        ...recommendation.combination_steps,
        "원자료 값은 이 MCP가 실시간 호출하지 않으며 제품 구현자가 공식 배포처에서 취득한다.",
      ],
      expected_outputs:
        expectedOutputs.length > 0
          ? expectedOutputs
          : ["데이터 조합 지도", "지역·기간별 비교 지표", "근거·한계가 포함된 분석 리포트"],
      update_strategy: [
        `MCP 요청은 ${this.snapshot.cutoff_at} 기준 snapshot만 읽고 외부 네트워크를 사용하지 않는다.`,
        "새 canonical index는 오프라인 검증·원자 게시가 완료된 뒤에만 런타임 경로를 교체한다.",
        "제품 원자료 갱신주기는 각 추천 데이터의 update_cycle에 맞춰 별도 설계한다.",
      ],
      implementation_constraints: constraints,
      downstream_data_clearance: downstreamDataClearanceRequirement(),
      unmet_needs: recommendation.unmet_needs,
    };
  }

  checkFeasibility(input: FeasibilityInput): FeasibilityResult {
    this.assertOpen();
    const requestedIds = input.dataset_ids.map((item) => item.trim()).filter(Boolean);
    if (requestedIds.length === 0) throw new Error("at least one dataset id is required");
    const resolvedByCanonical = new Map<
      string,
      { record: InventoryRecordSummary; requested: string[] }
    >();
    const missingIds: string[] = [];
    for (const requested of requestedIds) {
      const detail = this.getDatasetDetails(requested);
      if (!detail) {
        missingIds.push(requested);
        continue;
      }
      const existing = resolvedByCanonical.get(detail.record.canonical_record_id);
      if (existing) existing.requested.push(requested);
      else {
        resolvedByCanonical.set(detail.record.canonical_record_id, {
          record: detail.record,
          requested: [requested],
        });
      }
    }
    const records = [...resolvedByCanonical.values()]
      .map((item) => item.record)
      .sort((a, b) => a.canonical_record_id.localeCompare(b.canonical_record_id));
    const joins = combinations(records).map(([left, right]) => {
      const shared = sharedJoinKeys(left.join_keys, right.join_keys);
      return {
        left_id: left.canonical_record_id,
        right_id: right.canonical_record_id,
        shared_keys: shared,
        compatible: shared.length > 0,
      };
    });
    const requestedRegions = nonEmptyStrings(input.regions);
    const blockers = nonEmptyStrings(records.flatMap((record) => record.blockers));
    const discoveryWarnings = nonEmptyStrings([
      ...records.flatMap((record) => record.uncertainties),
      ...joins.filter((join) => !join.compatible).map(
        (join) => `${join.left_id} ↔ ${join.right_id}: 공통 join key 미확인`,
      ),
      ...joins
        .filter(
          (join) =>
            join.compatible &&
            join.shared_keys.every((key) => key.confidence !== "EXACT"),
        )
        .map((join) => `${join.left_id} ↔ ${join.right_id}: join key가 후보 수준`),
      ...records.flatMap((record) =>
        requestedRegions.length > 0 &&
        (!record.geographic_coverage ||
          !requestedRegions.some((region) => record.geographic_coverage!.includes(region)))
          ? [`${record.canonical_record_id}: 요청 지역 범위가 메타데이터에서 확인되지 않음`]
          : [],
      ),
    ]);
    const warnings = nonEmptyStrings([
      "DOWNSTREAM_DATA_CLEARANCE_REQUIRED",
      ...discoveryWarnings,
    ]);
    const materialDiscoveryWarnings = discoveryWarnings.filter(
      (warning) => warning !== "AUTHENTICATION_REQUIREMENT_UNKNOWN",
    );
    const verifiedOpenIds = this.runtimeVerifiedOpenRecommendationIds(
      records.map((record) => record.canonical_record_id),
    );
    const status: FeasibilityResult["status"] =
      missingIds.length > 0 || records.length === 0
        ? "NOT_FEASIBLE"
        : records.some(
              (record) =>
                record.status !== "ACTIVE" ||
                !verifiedOpenIds.has(record.canonical_record_id) ||
                !record.rights.recommendation_eligible ||
                record.privacy.potential_personal_data_fields.length > 0,
            )
          ? "NOT_FEASIBLE"
        : blockers.length > 0 || materialDiscoveryWarnings.length > 0
          ? "PARTIAL"
          : "METADATA_DISCOVERY_FEASIBLE";
    return {
      snapshot: this.snapshot,
      status,
      requested_ids: requestedIds,
      resolved_records: records,
      missing_ids: missingIds,
      duplicate_inputs: [...resolvedByCanonical.entries()]
        .filter(([, item]) => item.requested.length > 1)
        .map(([canonicalRecordId, item]) => ({
          canonical_record_id: canonicalRecordId,
          requested_ids: item.requested,
          basis: "SAME_CANONICAL_RECORD_OR_EXACT_ALIAS" as const,
        })),
      joins,
      blockers,
      warnings,
      authentication_requirements: records.map((record) => ({
        canonical_record_id: record.canonical_record_id,
        required: record.authentication.required,
        environment_variable: record.authentication.environment_variable,
      })),
      license_requirements: records.map((record) => ({
        canonical_record_id: record.canonical_record_id,
        license: record.license,
        license_status: record.rights.license_status,
        license_type: record.rights.license_type,
        commercial_use_allowed: record.rights.commercial_use_allowed,
        modification_allowed: record.rights.modification_allowed,
        third_party_rights_status: record.rights.third_party_rights_status,
        provider_confirmation_required: record.rights.provider_confirmation_required,
      })),
      downstream_data_clearance: downstreamDataClearanceRequirement(),
      deduplication_basis: "EXACT_ALIAS_ONLY",
    };
  }

  private runtimeVerifiedOpenRecommendationIds(ids: readonly string[]): Set<string> {
    if (!this.legalGatePassed || ids.length === 0) return new Set();
    const uniqueIds = [...new Set(ids)];
    const rows = this.database
      .prepare(
        `SELECT a.canonical_record_id
         FROM record_rights_assessment a
         JOIN records r USING (canonical_record_id)
         WHERE ${LEGAL_RECORD_ALLOWED_SQL}
           AND a.rights_status = 'VERIFIED_OPEN'
           AND a.recommendation_eligible = 1
           AND a.canonical_record_id IN (${placeholders(uniqueIds.length)})`,
      )
      .all(...uniqueIds) as unknown as Array<{ canonical_record_id: string }>;
    return new Set(rows.map((row) => row.canonical_record_id));
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("PublicDataInventory is closed");
  }

  private assertLegalPublicationGate(): void {
    if (this.legalGatePassed) return;
    throw new Error(
      "LEGAL_COMPLIANCE_GATE_NOT_PASSED: 현재 snapshot은 개발·권리 마이그레이션 자료이며 검색·상세·추천·결합에 사용할 수 없습니다",
    );
  }

  private searchRows(
    input: SearchDatasetsInput,
    kinds: PublicDataRecordKind[],
    limit: number,
    offset: number,
    countOnly = false,
  ): { total: number; rows: RecordRow[] } {
    const query = input.query?.trim() ?? "";
    const fts = ftsExpression(query);
    const from = fts
      ? "FROM record_search JOIN records r USING (canonical_record_id) JOIN sources s ON s.source_id = r.source_id"
      : "FROM records r JOIN sources s ON s.source_id = r.source_id";
    const where: string[] = [
      LEGAL_RECORD_ALLOWED_SQL,
      `r.record_kind IN (${placeholders(kinds.length)})`,
    ];
    const params: Array<string | number | null> = [...kinds];
    if (fts) {
      where.push("record_search MATCH ?");
      params.push(fts);
    }
    const statuses = nonEmptyStrings(input.statuses);
    if (statuses.length > 0) {
      where.push(`r.status IN (${placeholders(statuses.length)})`);
      params.push(...statuses);
    } else {
      where.push(
        input.include_non_data && kinds.includes("non_data")
          ? "(r.status <> 'EXCLUDED' OR r.record_kind = 'non_data')"
          : "r.status <> 'EXCLUDED'",
      );
    }
    const exactFilters: Array<[string, string[]]> = [
      ["r.classification", nonEmptyStrings(input.classifications)],
      ["r.provider_name", nonEmptyStrings(input.providers)],
      ["r.source_id", nonEmptyStrings(input.source_ids)],
      ["r.access_type", nonEmptyStrings(input.access_types)],
    ];
    for (const [column, values] of exactFilters) {
      if (values.length > 0) {
        where.push(`${column} IN (${placeholders(values.length)})`);
        params.push(...values);
      }
    }
    const regions = nonEmptyStrings(input.regions);
    if (regions.length > 0) {
      where.push(
        `(${regions
          .map(
            () =>
              "(COALESCE(r.geographic_coverage, '') LIKE ? OR r.title LIKE ? OR COALESCE(r.provider_name, '') LIKE ?)",
          )
          .join(" OR ")})`,
      );
      for (const region of regions) {
        const pattern = `%${region}%`;
        params.push(pattern, pattern, pattern);
      }
    }
    const licenses = nonEmptyStrings(input.licenses);
    if (licenses.length > 0) {
      where.push(`(${licenses.map(() => "COALESCE(r.license, '') LIKE ?").join(" OR ")})`);
      params.push(...licenses.map((license) => `%${license}%`));
    }
    const formats = nonEmptyStrings(input.formats);
    if (formats.length > 0) {
      where.push(
        `EXISTS (SELECT 1 FROM json_each(r.formats_json) format
                 WHERE format.value IN (${placeholders(formats.length)}))`,
      );
      params.push(...formats);
    }
    if (input.authentication_required !== undefined) {
      where.push("r.authentication_required = ?");
      params.push(input.authentication_required ? 1 : 0);
    }
    const clause = `WHERE ${where.join(" AND ")}`;

    // FTS5 ranking and an exact total both have to visit the complete match
    // set.  Running a separate COUNT followed by a ranked SELECT doubled that
    // work, and the dataset-first fallback used to count the same set a third
    // time.  For the overwhelmingly common first page, materialize the FTS
    // matches once and derive both the total and the page from that relation.
    // Offset pages retain the simpler two-query path so an empty page can still
    // report the exact total without introducing a nullable sentinel row.
    if (fts && !countOnly && limit > 0 && offset === 0) {
      const filtersWithoutFts = where.filter(
        (condition) => condition !== "record_search MATCH ?",
      );
      const paramsWithoutFts = params.filter((_, index) => index !== kinds.length);
      const materializedRows = this.database
        .prepare(
          `WITH ranked AS MATERIALIZED (
             SELECT canonical_record_id, bm25(record_search) AS fts_rank
             FROM record_search WHERE record_search MATCH ?
           ), filtered AS MATERIALIZED (
             SELECT ${recordSelect}, ranked.fts_rank
             FROM ranked
             JOIN records r USING (canonical_record_id)
             JOIN sources s ON s.source_id = r.source_id
             WHERE ${filtersWithoutFts.join(" AND ")}
           )
           SELECT filtered.*,
                  (SELECT COUNT(*) FROM filtered) AS total_count
           FROM filtered
           ORDER BY fts_rank,
                    CASE status WHEN 'ACTIVE' THEN 0 WHEN 'BLOCKED' THEN 1 ELSE 2 END,
                    canonical_record_id
           LIMIT ?`,
        )
        .all(fts, ...paramsWithoutFts, limit) as unknown as Array<
        RecordRow & { total_count: number }
      >;
      return {
        total: materializedRows[0]?.total_count ?? 0,
        rows: materializedRows,
      };
    }

    const total = (
      this.database.prepare(`SELECT COUNT(*) AS count ${from} ${clause}`).get(...params) as {
        count: number;
      }
    ).count;
    if (countOnly || limit === 0 || total === 0) return { total, rows: [] };
    const rankSelect = fts ? ", bm25(record_search) AS fts_rank" : ", 0.0 AS fts_rank";
    const order = fts
      ? "ORDER BY bm25(record_search), CASE r.status WHEN 'ACTIVE' THEN 0 WHEN 'BLOCKED' THEN 1 ELSE 2 END, r.canonical_record_id"
      : "ORDER BY CASE r.status WHEN 'ACTIVE' THEN 0 WHEN 'BLOCKED' THEN 1 ELSE 2 END, r.canonical_record_id";
    const rows = this.database
      .prepare(
        `SELECT ${recordSelect}${rankSelect} ${from} ${clause}
         ${order} LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as RecordRow[];
    return { total, rows };
  }

  private hydrateRows(rows: readonly RecordRow[]): InventoryRecordSummary[] {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.canonical_record_id);
    const rightsAssessments = this.legalGatePassed
      ? (this.database
          .prepare(
            `SELECT canonical_record_id, assessed_payload_sha256,
                    license_code, standard_license_sha256, rights_status,
                    redistribution_scope, personal_data_status,
                    third_party_rights_status, obligations_json,
                    terms_evidence_json, reviewed_at, next_review_at,
                    decision_sha256, recommendation_eligible,
                    safe_record_sha256, legal_attestation_sha256
             FROM record_rights_assessment
             WHERE canonical_record_id IN (${placeholders(ids.length)})`,
          )
          .all(...ids) as unknown as RecordRightsAssessmentRow[])
      : [];
    const rightsAssessmentById = new Map(
      rightsAssessments.map((assessment) => [assessment.canonical_record_id, assessment]),
    );
    const joins = this.database
      .prepare(
        `SELECT canonical_record_id, key_name, basis, evidence_path, confidence
         FROM join_keys WHERE canonical_record_id IN (${placeholders(ids.length)})
         ORDER BY canonical_record_id, key_name, confidence, evidence_path`,
      )
      .all(...ids) as unknown as Array<{
      canonical_record_id: string;
      key_name: string;
      basis: string;
      evidence_path: string;
      confidence: string;
    }>;
    const aliases = this.database
      .prepare(
        `SELECT canonical_record_id, identity_key, source_id, external_id,
                source_record_type, match_basis
         FROM aliases WHERE exact = 1 AND canonical_record_id IN (${placeholders(ids.length)})
         ORDER BY canonical_record_id, identity_key, source_id, external_id`,
      )
      .all(...ids) as unknown as Array<{
      canonical_record_id: string;
      identity_key: string;
      source_id: string;
      external_id: string;
      source_record_type: string;
      match_basis: string;
    }>;
    const joinsById = new Map<string, InventoryJoinKey[]>();
    for (const item of joins) {
      const list = joinsById.get(item.canonical_record_id) ?? [];
      list.push({
        key: item.key_name,
        basis: item.basis,
        evidence_path: item.evidence_path,
        confidence: item.confidence,
      });
      joinsById.set(item.canonical_record_id, list);
    }
    const aliasesById = new Map<string, InventoryExactAlias[]>();
    for (const item of aliases) {
      const list = aliasesById.get(item.canonical_record_id) ?? [];
      list.push({
        identity_key: item.identity_key,
        source_id: item.source_id,
        external_id: item.external_id,
        record_type: item.source_record_type,
        match_basis: item.match_basis,
        exact: true,
        dedup_evidence: true,
      });
      aliasesById.set(item.canonical_record_id, list);
    }
    return rows.flatMap((row): InventoryRecordSummary[] => {
      const rawFields = jsonStringArray(row.field_names_json);
      const rawBlockers = jsonStringArray(row.blockers_json);
      const rawJoinKeys = joinsById.get(row.canonical_record_id) ?? [];
      const recordRightsAssessment = rightsAssessmentById.get(row.canonical_record_id);
      const embeddedRecord = assessmentVerifiesRecord(
        row,
        recordRightsAssessment,
        this.legalPublication!.attestation.attestation_sha256,
      );
      if (embeddedRecord === null || recordRightsAssessment === undefined) {
        throw new Error(
          `LEGAL_SAFE_RECORD_ATTESTATION_MISMATCH: ${row.canonical_record_id}`,
        );
      }
      if (this.isDenylisted(embeddedRecord)) return [];
      const embeddedJoins = [...embeddedRecord.join_keys]
        .sort((left, right) =>
          left.key.localeCompare(right.key) ||
          left.confidence.localeCompare(right.confidence) ||
          left.basis.localeCompare(right.basis),
        );
      const indexedJoins = rawJoinKeys.map((join) => ({
        key: join.key,
        basis: join.basis,
        confidence: join.confidence,
      }));
      if (
        rawJoinKeys.some((join) => join.evidence_path !== "LEGAL_SAFE_SNAPSHOT") ||
        canonicalJson(indexedJoins) !== canonicalJson(embeddedJoins)
      ) {
        throw new Error(
          `LEGAL_SAFE_JOIN_ATTESTATION_MISMATCH: ${row.canonical_record_id}`,
        );
      }
      const rights = attestedRightsAssessment(
        row,
        recordRightsAssessment,
        embeddedRecord,
      );
      const sanitizedTitle = sanitizePublicText(row.title);
      const sanitizedDescription = sanitizePublicText(row.description);
      const privacy = assessPublicMetadataPrivacy({
        sanitizedTexts: [sanitizedTitle, sanitizedDescription],
        fieldNames: rawFields,
      });
      if (
        sanitizedTitle.findings.length > 0 ||
        sanitizedDescription.findings.length > 0 ||
        privacy.potential_personal_data_fields.length > 0
      ) {
        throw new Error(`LEGAL_SAFE_RECORD_PRIVACY_MISMATCH: ${row.canonical_record_id}`);
      }
      const blockers = nonEmptyStrings([
        ...rawBlockers,
        ...(rights.rights_status === "VERIFIED_CONDITIONAL"
          ? ["LICENSE_CONDITION_REVIEW_REQUIRED"]
          : []),
      ]);
      const authRequired =
        row.authentication_required === null
          ? null
          : row.authentication_required === 1;
      const uncertainties = nonEmptyStrings([
        ...blockers,
        ...(rawFields.length === 0
          ? ["FIELD_SCHEMA_NOT_ENUMERATED"]
          : []),
        ...(rawFields.length > 0 && row.field_authoritative !== 1
          ? ["FIELD_SCHEMA_NOT_AUTHORITATIVE"]
          : []),
        ...(rawJoinKeys.length === 0
          ? ["JOIN_KEY_NOT_VERIFIED"]
          : []),
        ...(rights.provider_confirmation_required
          ? ["CURRENT_PROVIDER_TERMS_CONFIRMATION_REQUIRED"]
          : []),
        ...(privacy.public_text_status === "REDACTED" ? ["PUBLIC_TEXT_REDACTED"] : []),
        ...(authRequired === null ? ["AUTHENTICATION_REQUIREMENT_UNKNOWN"] : []),
        ...(row.status !== "ACTIVE" ? [`RECORD_STATUS_${row.status}`] : []),
        ...(row.exclusion_reason ? [`EXCLUSION: ${row.exclusion_reason}`] : []),
      ]);
      return [{
        canonical_record_id: row.canonical_record_id,
        identity_key: row.identity_key,
        logical_dataset_identity_key: row.logical_dataset_identity_key,
        record_kind: row.record_kind,
        title: sanitizedTitle.value,
        description: sanitizedDescription.value,
        classification: row.classification,
        access_type: row.access_type,
        status: row.status,
        exclusion_reason: row.exclusion_reason,
        provider: {
          code: row.provider_code,
          name: row.provider_name,
          official_owner: row.source_official_owner,
        },
        source: {
          source_id: row.source_id,
          source_name: row.source_name,
          authority_level: row.source_authority_level,
          base_url: row.source_base_url,
          enumeration_url: row.source_enumeration_url,
          review_state: row.source_review_state,
        },
        official_url: row.official_landing_url,
        formats: jsonStringArray(row.formats_json),
        update_cycle: row.update_cycle,
        temporal_coverage: row.temporal_coverage,
        geographic_coverage: row.geographic_coverage,
        license: recordRightsAssessment.license_code,
        rights,
        privacy,
        authentication: {
          required: authRequired,
          environment_variable: row.authentication_environment_variable,
        },
        fields: {
          names: rawFields,
          authoritative: row.field_authoritative === 1,
        },
        join_keys: rawJoinKeys,
        exact_aliases: aliasesById.get(row.canonical_record_id) ?? [],
        blockers,
        uncertainties,
      }];
    });
  }

  private isDenylisted(record: EmbeddedLegalSafeRecord): boolean {
    const matcher = this.runtimeContext.denylist_matcher;
    if (matcher === undefined) return false;
    try {
      return matcher({
        target_type: "SOURCE",
        target_id: record.source.source_id,
      }) || matcher({
        target_type: "OBSERVATION",
        target_id: record.provenance.observation_id,
      });
    } catch {
      // A broken emergency suppression verifier must never expose the record.
      return true;
    }
  }
}

export function inspectPublicDataInventoryAvailability(indexPath: string):
  | {
      available: true;
      readonly: true;
      network_access: false;
      snapshot: InventorySnapshotIdentity;
    }
  | { available: false; error: string } {
  try {
    const inventory = new PublicDataInventory(indexPath);
    try {
      return inventory.availability();
    } finally {
      inventory.close();
    }
  } catch (error) {
    return {
      available: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
