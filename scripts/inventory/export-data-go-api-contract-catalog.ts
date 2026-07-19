import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  readDataGoApiContractFinalizationReceipt,
  type DataGoApiContractFinalizationReceipt,
} from "./data-go-api-contract-finalization-receipt.js";
import {
  visitDataGoApiContractsPortable,
  type DataGoPortableContractObservation,
} from "./export-data-go-api-contracts-portable-lib.js";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const SOURCE_ID = "data-go-kr-api-contracts" as const;
const AUDIT_SOURCE_ID = "data-go-kr-api-contracts" as const;
const PORTAL_ORIGIN = "https://www.data.go.kr" as const;
const GUIDE_URL = "https://www.data.go.kr/ugs/selectPublicDataUseGuideView.do" as const;
const CONVERGENCE_REPORT_PATH =
  "inventory/reports/data-go-kr-api-contract-convergence-20260718224302614.json" as const;
const CONVERGENCE_REPORT_SHA256 =
  "76866e184e30c60a987352ff51b7ec308f824394748eba294ad8fb1e0fb04962" as const;
const PORTABLE_PATH =
  "inventory/exports/data-go-kr-api-contracts-6bb794cd063000010b8fe5c2a9ef61c8f1a6fb49f0b4d6af491e4f54d8c59057.jsonl" as const;
const PORTABLE_SHA256 =
  "6bb794cd063000010b8fe5c2a9ef61c8f1a6fb49f0b4d6af491e4f54d8c59057" as const;
const RUNTIME_ASSET_RELATIVE_PATH =
  "assets/catalogs/data-go-kr-api-contract-catalog.jsonl" as const;
const RUNTIME_ASSET_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/assets/catalogs/data-go-kr-api-contract-catalog.jsonl",
);
const RUNTIME_SEAL_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/generated/data-go-kr-api-contract-catalog-runtime-seal.json",
);

const SELECTED_RECEIPTS = [
  {
    run_id: "data-go-kr-api-contracts-full-20260718220003000",
    path: "inventory/reports/data-go-kr-api-contracts-full-20260718220003000.finalization-receipt.json",
    file_sha256:
      "cb776ea06acbb77422e48d5412285b5b5bb4bb53ea8223ac42f62e2e40232790",
    canonical_body_sha256:
      "820f3baf2ca45381153381137da41ecdbbed9b81abb4a866faca9ad972e9636a",
    artifact_set_sha256:
      "5029c418d4d1dc923143a1716c1423a445f9a1ccdf412f78d7a0a484c219f6c9",
    report_sha256:
      "d41efd06df0802da185221279f772b6a1db4490271ec972a1b50e8dd7f276895",
  },
  {
    run_id: "data-go-kr-api-contracts-full-20260718222159708",
    path: "inventory/reports/data-go-kr-api-contracts-full-20260718222159708.finalization-receipt.json",
    file_sha256:
      "18790140e4a77a1ed0ab85510b045183e6270b80c023ecc50d681ba6ea2ffb26",
    canonical_body_sha256:
      "c6c0c5bbb42924017d20e837bc9916e69b8e25123447d46a3e1670e248294276",
    artifact_set_sha256:
      "2a66ee2ba7f13484c99e5582fa112a5edf51e62591c3a7b8f292b53625154929",
    report_sha256:
      "5a2a19c998a9f6b60079b614f0b77a8eb77d0896b428f55670a82f254ea85b59",
  },
] as const;

const EXPECTED = {
  api_count: 12_061,
  contract_count: 7_134,
  link_count: 4_776,
  blocker_count: 151,
  terminal_api_count: 11_910,
  operation_count: 12_184,
  declared_contract_operation_count: 12_061,
  blocker_attached_operation_count: 123,
  blockers_with_operations: 37,
  discovered_operation_count: 12_185,
  parsed_operation_count: 12_148,
  complete_operation_count: 12_087,
  incomplete_operation_count: 97,
  operation_terminal_count: 12_061,
  operation_nonterminal_count: 123,
  retained_observation_count: 32,
  portable_observation_count: 24_245,
  portable_byte_length: 172_172_927,
  portable_max_record_byte_length: 485_149,
  portable_payload_aggregate_sha256:
    "ee9e8c6a383d9e757b061f1ef3ba2056a2b8a99c8e50d59d3199ef27b0b379bd",
  portable_observation_aggregate_sha256:
    "598cc9550610fe2b533e52471aafa9483949d7ccd9b078f96c0f0c10f4c5d1f5",
  retained_payload_aggregate_sha256:
    "185f0b5aadc2d48227813aee4bb7a11b00c6415d3a3a885c9b30c5e328320717",
  retained_observation_aggregate_sha256:
    "2196bb96603960cc8796adf67c0c8bcd95d7effc863a8af90c7f2e45b112a0a7",
  snapshot_sha256:
    "12a3ff9bbeab9ece7939e940c21ad7d07a1ba4f9494cef00adcbea92b7d8fffd",
  metadata_parent_aggregate_sha256:
    "28bafdbf94bcae9ba2f89683a2de5a11116a6207be956bef9c761abaca80db4c",
  parent_kind_counts: { CONTRACT: 7_134, LINK: 4_776, BLOCKER: 151 },
  contract_mode_counts: {
    LEGACY_OPERATION_FRAGMENTS: 2_818,
    INLINE_SWAGGER: 4_291,
    EXTERNAL_SWAGGER: 25,
  },
  operation_mode_counts: {
    LEGACY_OPERATION_FRAGMENTS: 4_773,
    INLINE_SWAGGER: 7_348,
    EXTERNAL_SWAGGER: 63,
  },
  portable_record_type_counts: {
    DATA_GO_KR_API_CONTRACT: 7_134,
    DATA_GO_KR_API_OPERATION: 12_184,
    DATA_GO_KR_API_LINK: 4_776,
    DATA_GO_KR_API_CONTRACT_BLOCKER: 151,
  },
  partial_reasons: [
    "BLOCKING_UPSTREAM_RECORDS:151",
    "OPERATION_CONTRACT_COMPLETENESS_FAILED:12087/12148",
    "OPERATION_PARSE_RECONCILIATION_FAILED:12148/12185",
    "TERMINAL_API_STATE_COVERAGE_MISMATCH:11910/12061",
  ],
} as const;

type ParentKind = "CONTRACT" | "LINK" | "BLOCKER";
type ContractMode =
  | "LEGACY_OPERATION_FRAGMENTS"
  | "INLINE_SWAGGER"
  | "EXTERNAL_SWAGGER";
type DiscoveredMode = ContractMode | "UNKNOWN";

export interface DataGoContractCatalogOperationSummary {
  source_operation_external_id: string;
  source_operation_id: string | null;
  source_operation_sequence: string | null;
  title: string;
  description: string;
  contract_mode: ContractMode;
  method: string | null;
  path: string | null;
  spec_version: string | null;
  protocols: string[];
  produces: string[];
  response_status_codes: string[];
  authentication_required: boolean;
  authentication_variables: Array<{
    name: string;
    location: string | null;
    required: boolean;
    scheme_type: string | null;
  }>;
  request_field_availability: string | null;
  request_field_count: number;
  request_field_names: string[];
  required_request_field_names: string[];
  response_field_availability: string | null;
  response_field_count: number;
  response_field_names: string[];
  contract_complete: boolean;
  api_contract_terminal: boolean;
  deprecated: boolean;
  preservation_mode: string | null;
  strict_normalization_error_present: boolean;
  source_contract_sha256: string | null;
  payload_sha256: string;
  observation_sha256: string;
  callable: false;
  runtime_operation_id: null;
}

export interface DataGoApiContractCatalogDataset {
  schema_version: "data-go-kr-api-contract-catalog-dataset-v1";
  dataset_id: string;
  api_id: string;
  parent_kind: ParentKind;
  title: string;
  description: string;
  classification: string;
  provider_code: string;
  provider_name: string;
  landing_url: string;
  api_type: string | null;
  contract_mode: ContractMode | "LINK" | null;
  discovered_mode: DiscoveredMode | null;
  terminal_state: boolean;
  public_data_detail_pk: string | null;
  source_parent_external_id: string;
  parent_payload_sha256: string;
  parent_observation_sha256: string;
  declared_operation_count: number;
  attached_operation_count: number;
  blocker: {
    state: string;
    reason: string;
    blocking_for_complete: boolean;
    page_http_status: number | null;
  } | null;
  link: {
    official_outbound_url: string;
    protocols: string[];
  } | null;
  operation_schema_summaries: DataGoContractCatalogOperationSummary[];
  callable: false;
  operation_id: null;
  runtime_policy_ref: "runtime_policy";
}

export interface DataGoApiContractCatalogRuntimeSeal {
  contract_version: "streamable-static-catalog-seal-v1";
  source_contract_version: "data-go-kr-api-contract-catalog-v1";
  official_source_id: typeof SOURCE_ID;
  audit_source_id: typeof AUDIT_SOURCE_ID;
  official_portal_origin: typeof PORTAL_ORIGIN;
  official_guide_url: typeof GUIDE_URL;
  convergence: {
    verdict: "CONVERGED";
    convergence_scope: "REPEATED_FULL_PARTIAL_ARTIFACT_STABILITY";
    nationwide_complete: false;
    immutable_run_artifacts_only: true;
    mutable_database_read: false;
    report_path: typeof CONVERGENCE_REPORT_PATH;
    report_file_sha256: typeof CONVERGENCE_REPORT_SHA256;
    report_schema_version: "data-go-kr-api-contract-convergence-verdict-v3";
    generated_at: "2026-07-18T22:43:02.614Z";
    selected_runs: Array<{
      run_id: string;
      status: "PARTIAL";
      receipt_path: string;
      receipt_file_sha256: string;
      receipt_canonical_body_sha256: string;
      artifact_set_sha256: string;
      report_sha256: string;
      retained_observation_count: number;
      retained_payload_aggregate_sha256: string;
      retained_observation_aggregate_sha256: string;
    }>;
    partial_reasons: string[];
    scope_statement: string;
  };
  audit_portable: {
    path: typeof PORTABLE_PATH;
    schema_version: "data-go-kr-portable-api-contract-observation-v1";
    sha256: typeof PORTABLE_SHA256;
    byte_length: number;
    observation_count: number;
    payload_aggregate_sha256: string;
    observation_aggregate_sha256: string;
    max_record_byte_length: number;
    record_type_counts: Record<string, number>;
  };
  coverage: {
    api_count: number;
    parent_kind_counts: Record<ParentKind, number>;
    terminal_api_count: number;
    blocker_count: number;
    blockers_with_attached_operations: number;
    operation_count: number;
    declared_contract_operation_count: number;
    blocker_attached_operation_count: number;
    discovered_operation_count: number;
    parsed_operation_count: number;
    complete_operation_count: number;
    incomplete_operation_count: number;
    operation_terminal_count: number;
    operation_nonterminal_count: number;
    operation_preservation_mode_counts: {
      NONE: number;
      PARTIAL_API_EVIDENCE: number;
      DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION: number;
    };
    strict_normalization_error_operation_count: number;
    contract_mode_counts: Record<ContractMode, number>;
    operation_mode_counts: Record<ContractMode, number>;
  };
  runtime_policy: {
    catalog_only: true;
    operations: [];
    credentials: [];
    all_api_datasets_callable: false;
    all_operation_summaries_callable: false;
    network_used_for_local_catalog_tools: false;
    unknown_operation_rejected_before_network: true;
    blocker_codes: string[];
    blocker_statement: string;
  };
  projection: {
    format: "JSONL";
    schema_version: "data-go-kr-api-contract-catalog-dataset-v1";
    relative_asset_path: typeof RUNTIME_ASSET_RELATIVE_PATH;
    sha256: string;
    byte_length: number;
    line_count: number;
    max_line_bytes: number;
    dataset_count: number;
    operation_count: number;
    parent_kind_counts: Record<ParentKind, number>;
    contract_mode_counts: Record<ContractMode, number>;
    operation_mode_counts: Record<ContractMode, number>;
    parent_identity_aggregate_sha256: string;
    operation_identity_aggregate_sha256: string;
  };
  generated_payload_sha256: string;
}

interface ParentAccumulator extends DataGoApiContractCatalogDataset {
  expected_operation_hashes: string[] | null;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function exact(actual: unknown, expected: unknown, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${label} changed: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  return value;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  return value;
}

function nonEmptyString(value: unknown, label: string): string {
  const result = string(value, label);
  if (!result) throw new Error(`${label} must not be empty`);
  return result;
}

function nullableString(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  return string(value, label);
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be boolean`);
  return value;
}

function nullableInteger(value: unknown, label: string): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value)) throw new Error(`${label} must be integer`);
  return Number(value);
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be a string array`);
  }
  return [...new Set(value)].sort();
}

function compareApiIds(left: string, right: string): number {
  return left.length - right.length || (left < right ? -1 : left > right ? 1 : 0);
}

function compareExternalIds(left: string, right: string): number {
  return left.localeCompare(right, "en", { numeric: true });
}

function exactPortalLanding(value: string, apiId: string): void {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "www.data.go.kr" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== `/data/${apiId}/openapi.do` ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(`API ${apiId} landing URL changed`);
  }
}

function hashFile(path: string): { sha256: string; byte_length: number } {
  const bytes = readFileSync(path);
  return { sha256: sha256(bytes), byte_length: bytes.byteLength };
}

function validateSelectedAudit(value: Record<string, unknown>, label: string): void {
  exact(value.expected_api_count, EXPECTED.api_count, `${label}.expected`);
  exact(value.metadata_api_count, EXPECTED.api_count, `${label}.metadata`);
  exact(value.selected_api_count, EXPECTED.api_count, `${label}.selected`);
  exact(value.raw_openapi_page_response_count, EXPECTED.api_count, `${label}.raw pages`);
  exact(value.terminal_api_count, EXPECTED.terminal_api_count, `${label}.terminal`);
  exact(value.discovered_operation_count, EXPECTED.discovered_operation_count, `${label}.discovered operations`);
  exact(value.parsed_operation_count, EXPECTED.parsed_operation_count, `${label}.parsed operations`);
  exact(value.complete_operation_count, EXPECTED.complete_operation_count, `${label}.complete operations`);
  exact(value.state_counts, {
    EXTERNAL_SWAGGER: 25,
    INLINE_SWAGGER: 4_291,
    LEGACY_OPERATION_FRAGMENTS: 2_818,
    LINK: 4_776,
    UPSTREAM_MISSING: 151,
    WITHDRAWN: 0,
  }, `${label}.state counts`);
  exact(value.blocker_counts, {
    total: 151,
    blocking_for_complete: 151,
    by_kind: { UPSTREAM_MISSING: 151 },
    by_kind_and_blocking: { "UPSTREAM_MISSING:BLOCKING": 151 },
  }, `${label}.blockers`);
  exact(value.partial_reasons, EXPECTED.partial_reasons, `${label}.partial reasons`);
}

interface LoadedEvidence {
  convergence: Record<string, unknown>;
  receipts: DataGoApiContractFinalizationReceipt[];
  selectedRuns: Array<Record<string, unknown>>;
  portableAbsolutePath: string;
}

function loadEvidence(root: string): LoadedEvidence {
  const convergenceBytes = readFileSync(resolve(root, CONVERGENCE_REPORT_PATH));
  exact(sha256(convergenceBytes), CONVERGENCE_REPORT_SHA256, "convergence report SHA-256");
  const convergence = object(
    JSON.parse(convergenceBytes.toString("utf8")),
    "convergence report",
  );
  exact(convergence.schema_version, "data-go-kr-api-contract-convergence-verdict-v3", "convergence schema");
  exact(convergence.generated_at, "2026-07-18T22:43:02.614Z", "convergence generated_at");
  exact(convergence.source_id, AUDIT_SOURCE_ID, "convergence source");
  exact(convergence.immutable_run_artifacts_only, true, "immutable evidence flag");
  exact(convergence.mutable_database_read, false, "mutable DB flag");
  exact(convergence.verdict, "CONVERGED", "convergence verdict");
  exact(convergence.exit_code, 0, "convergence exit code");
  const selection = object(convergence.selection_policy, "selection policy");
  exact(selection, {
    required_statuses: ["COMPLETE", "PARTIAL"],
    required_mode: "FULL",
    required_max_apis: null,
    expected_api_count: 12_061,
    selected_run_count: 2,
  }, "convergence selection policy");
  if (!Array.isArray(convergence.selected_runs) || convergence.selected_runs.length !== 2) {
    throw new Error("convergence selected_runs must contain exactly two runs");
  }
  const selectedRuns = convergence.selected_runs.map((value, index) =>
    object(value, `selected run ${index}`),
  );
  const receipts: DataGoApiContractFinalizationReceipt[] = [];
  for (const [index, expected] of SELECTED_RECEIPTS.entries()) {
    const selected = selectedRuns[index]!;
    exact(selected.run_id, expected.run_id, `selected run ${index} ID`);
    exact(selected.status, "PARTIAL", `selected run ${index} status`);
    exact(selected.epoch_id, "kr-public-data-2026-07-18", `selected run ${index} epoch`);
    exact(selected.finalization_receipt_path, expected.path, `selected run ${index} receipt path`);
    exact(selected.finalization_receipt_sha256, expected.canonical_body_sha256, `selected run ${index} receipt hash`);
    exact(selected.artifact_set_sha256, expected.artifact_set_sha256, `selected run ${index} artifact set`);
    exact(selected.snapshot_sha256, EXPECTED.snapshot_sha256, `selected run ${index} snapshot`);
    exact(selected.metadata_parent_aggregate_sha256, EXPECTED.metadata_parent_aggregate_sha256, `selected run ${index} parent aggregate`);
    exact(selected.observation_count, EXPECTED.portable_observation_count, `selected run ${index} observations`);
    exact(selected.payload_aggregate_sha256, EXPECTED.portable_payload_aggregate_sha256, `selected run ${index} payload aggregate`);
    exact(selected.observation_aggregate_sha256, EXPECTED.portable_observation_aggregate_sha256, `selected run ${index} observation aggregate`);
    exact(selected.retained_observation_count, EXPECTED.retained_observation_count, `selected run ${index} retained count`);
    exact(selected.retained_payload_aggregate_sha256, EXPECTED.retained_payload_aggregate_sha256, `selected run ${index} retained payload aggregate`);
    exact(selected.retained_observation_aggregate_sha256, EXPECTED.retained_observation_aggregate_sha256, `selected run ${index} retained observation aggregate`);
    validateSelectedAudit(object(selected.audit, `selected run ${index}.audit`), `selected run ${index}.audit`);

    const receiptAbsolutePath = resolve(root, expected.path);
    const receiptDigest = hashFile(receiptAbsolutePath);
    exact(receiptDigest.sha256, expected.file_sha256, `selected run ${index} receipt file hash`);
    const receipt = readDataGoApiContractFinalizationReceipt(root, expected.path);
    exact(receipt.integrity.canonical_body_sha256, expected.canonical_body_sha256, `selected run ${index} canonical receipt hash`);
    exact(receipt.artifact_set_sha256, expected.artifact_set_sha256, `selected run ${index} receipt artifact set`);
    exact(receipt.run_status, "PARTIAL", `selected run ${index} receipt status`);
    exact(receipt.publication.kind, "TERMINAL_PARTIAL", `selected run ${index} publication`);
    const reportArtifact = receipt.artifacts.find((artifact) => artifact.artifact_id === "report");
    const portableArtifact = receipt.artifacts.find((artifact) => artifact.artifact_id === "portable-contract-jsonl");
    const snapshotArtifact = receipt.artifacts.find((artifact) => artifact.artifact_id === "normalized-contract-snapshot");
    if (!reportArtifact || !portableArtifact || !snapshotArtifact) {
      throw new Error(`selected run ${index} receipt artifact missing`);
    }
    exact(hashFile(resolve(root, reportArtifact.path)), {
      sha256: expected.report_sha256,
      byte_length: reportArtifact.byte_length,
    }, `selected run ${index} report artifact`);
    exact(portableArtifact, {
      artifact_id: "portable-contract-jsonl",
      role: "PORTABLE_EXPORT",
      path: PORTABLE_PATH,
      byte_length: EXPECTED.portable_byte_length,
      sha256: PORTABLE_SHA256,
    }, `selected run ${index} portable descriptor`);
    exact(snapshotArtifact.sha256, EXPECTED.snapshot_sha256, `selected run ${index} normalized snapshot descriptor`);
    receipts.push(receipt);
  }
  if (!Array.isArray(convergence.checks) || convergence.checks.some((check) => !isRecord(check) || check.passed !== true)) {
    throw new Error("convergence checks are not all passed");
  }
  for (const key of ["entry_differences", "retained_entry_differences"] as const) {
    const difference = object(convergence[key], key);
    for (const countKey of [
      "previous_only_count",
      "later_only_count",
      "payload_changed_count",
      "observation_changed_count",
    ]) {
      exact(difference[countKey], 0, `${key}.${countKey}`);
    }
  }
  exact(convergence.reasons, [], "convergence reasons");
  return {
    convergence,
    receipts,
    selectedRuns,
    portableAbsolutePath: resolve(root, PORTABLE_PATH),
  };
}

function fieldNames(value: unknown): {
  count: number;
  names: string[];
  requiredNames: string[];
} {
  if (!Array.isArray(value)) return { count: 0, names: [], requiredNames: [] };
  const names = new Set<string>();
  const required = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) continue;
    const name =
      typeof item.name === "string"
        ? item.name
        : typeof item.path === "string"
          ? item.path
          : null;
    if (!name) continue;
    names.add(name);
    if (item.required === true) required.add(name);
  }
  return {
    count: value.length,
    names: [...names].sort(),
    requiredNames: [...required].sort(),
  };
}

function authenticationVariables(value: unknown): {
  required: boolean;
  variables: DataGoContractCatalogOperationSummary["authentication_variables"];
} {
  if (!isRecord(value)) return { required: false, variables: [] };
  const variables = Array.isArray(value.variables)
    ? value.variables
        .filter(isRecord)
        .map((variable) => ({
          name: typeof variable.name === "string" ? variable.name : "",
          location:
            typeof variable.location === "string" ? variable.location : null,
          required: variable.required === true,
          scheme_type:
            typeof variable.schemeType === "string"
              ? variable.schemeType
              : null,
        }))
        .filter((variable) => variable.name !== "")
        .sort((left, right) =>
          `${left.name}\0${left.location ?? ""}`.localeCompare(
            `${right.name}\0${right.location ?? ""}`,
          ),
        )
    : [];
  return { required: value.required === true, variables };
}

function contractMode(value: unknown, label: string): ContractMode {
  if (
    value !== "LEGACY_OPERATION_FRAGMENTS" &&
    value !== "INLINE_SWAGGER" &&
    value !== "EXTERNAL_SWAGGER"
  ) {
    throw new Error(`${label} has unsupported contract mode`);
  }
  return value;
}

function discoveredMode(value: unknown, label: string): DiscoveredMode {
  if (value === "UNKNOWN") return value;
  return contractMode(value, label);
}

function operationSummary(
  observation: Readonly<DataGoPortableContractObservation>,
  payload: Record<string, unknown>,
): DataGoContractCatalogOperationSummary {
  const apiId = nonEmptyString(payload.api_id, `${observation.external_id}.api_id`);
  if (!observation.external_id.startsWith(`api:${apiId}:`)) {
    throw new Error(`${observation.external_id} operation parent mismatch`);
  }
  exact(payload.hierarchy_level, "API_OPERATION", `${observation.external_id}.hierarchy`);
  exact(payload.parent_external_id, `api:${apiId}`, `${observation.external_id}.parent`);
  exactPortalLanding(observation.landing_url, apiId);
  const request = fieldNames(payload.request_fields);
  const response = fieldNames(payload.response_fields);
  const authentication = authenticationVariables(payload.authentication);
  return {
    source_operation_external_id: observation.external_id,
    source_operation_id: nullableString(payload.operation_id, `${observation.external_id}.operation_id`),
    source_operation_sequence: nullableString(payload.operation_sequence, `${observation.external_id}.operation_sequence`),
    title: observation.title,
    description: observation.description,
    contract_mode: contractMode(payload.contract_mode, observation.external_id),
    method:
      nullableString(payload.method, `${observation.external_id}.method`) ??
      nullableString(payload.http_method, `${observation.external_id}.http_method`),
    path: nullableString(payload.path, `${observation.external_id}.path`),
    spec_version: nullableString(payload.spec_version, `${observation.external_id}.spec_version`),
    protocols: stringArray(payload.protocols ?? [], `${observation.external_id}.protocols`),
    produces: stringArray(payload.produces ?? [], `${observation.external_id}.produces`),
    response_status_codes: stringArray(payload.response_status_codes ?? [], `${observation.external_id}.statuses`),
    authentication_required: authentication.required,
    authentication_variables: authentication.variables,
    request_field_availability: nullableString(payload.request_field_availability, `${observation.external_id}.request availability`),
    request_field_count: request.count,
    request_field_names: request.names,
    required_request_field_names: request.requiredNames,
    response_field_availability: nullableString(payload.response_field_availability, `${observation.external_id}.response availability`),
    response_field_count: response.count,
    response_field_names: response.names,
    contract_complete: boolean(payload.contract_complete, `${observation.external_id}.complete`),
    api_contract_terminal: boolean(payload.api_contract_terminal, `${observation.external_id}.terminal`),
    deprecated: payload.deprecated === true,
    preservation_mode: nullableString(payload.preservation_mode, `${observation.external_id}.preservation`),
    strict_normalization_error_present:
      payload.strict_normalization_error !== null &&
      payload.strict_normalization_error !== undefined,
    source_contract_sha256: nullableString(
      payload.contract_sha256 ?? payload.normalized_contract_sha256,
      `${observation.external_id}.source contract SHA-256`,
    ),
    payload_sha256: observation.payload_sha256,
    observation_sha256: observation.observation_sha256,
    callable: false,
    runtime_operation_id: null,
  };
}

function parentDataset(
  observation: Readonly<DataGoPortableContractObservation>,
  payload: Record<string, unknown>,
): ParentAccumulator {
  const apiId = nonEmptyString(payload.api_id, `${observation.external_id}.api_id`);
  exact(payload.parent_external_id, `api:${apiId}`, `${observation.external_id}.parent`);
  exactPortalLanding(observation.landing_url, apiId);
  let kind: ParentKind;
  let mode: ContractMode | "LINK" | null;
  let discoveredModeValue: DiscoveredMode | null = null;
  let declaredOperationCount = 0;
  let expectedOperationHashes: string[] | null = null;
  let blocker: DataGoApiContractCatalogDataset["blocker"] = null;
  let link: DataGoApiContractCatalogDataset["link"] = null;
  if (observation.record_type === "DATA_GO_KR_API_CONTRACT") {
    kind = "CONTRACT";
    mode = contractMode(payload.contract_mode, observation.external_id);
    exact(observation.external_id, `api:${apiId}:contract`, `${apiId} contract external ID`);
    exact(payload.hierarchy_level, "API_CONTRACT", `${apiId} contract hierarchy`);
    declaredOperationCount = Number(payload.operation_count);
    if (!Number.isSafeInteger(declaredOperationCount) || declaredOperationCount < 1) {
      throw new Error(`${apiId} declared operation count is invalid`);
    }
    if (payload.operation_contract_sha256 !== undefined) {
      expectedOperationHashes = stringArray(
        payload.operation_contract_sha256,
        `${apiId}.operation hashes`,
      );
    }
  } else if (observation.record_type === "DATA_GO_KR_API_LINK") {
    kind = "LINK";
    mode = "LINK";
    exact(observation.external_id, `api:${apiId}:link`, `${apiId} link external ID`);
    exact(payload.hierarchy_level, "API_LINK", `${apiId} link hierarchy`);
    link = {
      official_outbound_url: nonEmptyString(
        payload.official_outbound_url,
        `${apiId}.official_outbound_url`,
      ),
      protocols: stringArray(payload.protocols ?? [], `${apiId}.protocols`),
    };
  } else if (observation.record_type === "DATA_GO_KR_API_CONTRACT_BLOCKER") {
    kind = "BLOCKER";
    mode = null;
    exact(observation.external_id, `api:${apiId}:blocker`, `${apiId} blocker external ID`);
    exact(payload.hierarchy_level, "API_CONTRACT_BLOCKER", `${apiId} blocker hierarchy`);
    const rawDiscovered = payload.discovered_mode;
    discoveredModeValue =
      rawDiscovered === null
        ? null
        : discoveredMode(rawDiscovered, `${apiId}.discovered_mode`);
    blocker = {
      state: nonEmptyString(payload.state, `${apiId}.blocker state`),
      reason: nonEmptyString(payload.reason, `${apiId}.blocker reason`),
      blocking_for_complete: boolean(payload.blocking_for_complete, `${apiId}.blocking flag`),
      page_http_status: nullableInteger(payload.page_http_status, `${apiId}.page status`),
    };
    exact(blocker.state, "UPSTREAM_MISSING", `${apiId} blocker state`);
    exact(blocker.blocking_for_complete, true, `${apiId} blocker blocking flag`);
  } else {
    throw new Error(`${observation.external_id} is not an API parent`);
  }
  const terminal = boolean(payload.terminal_state, `${apiId}.terminal_state`);
  exact(terminal, kind !== "BLOCKER", `${apiId} terminal semantics`);
  return {
    schema_version: "data-go-kr-api-contract-catalog-dataset-v1",
    dataset_id: `api:${apiId}`,
    api_id: apiId,
    parent_kind: kind,
    title: observation.title,
    description: observation.description,
    classification: observation.classification,
    provider_code: observation.provider_code,
    provider_name: observation.provider_name,
    landing_url: observation.landing_url,
    api_type: nullableString(payload.api_type, `${apiId}.api_type`),
    contract_mode: mode,
    discovered_mode: discoveredModeValue,
    terminal_state: terminal,
    public_data_detail_pk: nullableString(payload.public_data_detail_pk, `${apiId}.public_data_detail_pk`),
    source_parent_external_id: observation.external_id,
    parent_payload_sha256: observation.payload_sha256,
    parent_observation_sha256: observation.observation_sha256,
    declared_operation_count: declaredOperationCount,
    attached_operation_count: 0,
    blocker,
    link,
    operation_schema_summaries: [],
    callable: false,
    operation_id: null,
    runtime_policy_ref: "runtime_policy",
    expected_operation_hashes: expectedOperationHashes,
  };
}

function buildRuntimeAssets(root: string): {
  seal: DataGoApiContractCatalogRuntimeSeal;
  projectionBytes: Buffer;
} {
  const evidence = loadEvidence(root);
  const parents = new Map<string, ParentAccumulator>();
  const verification = visitDataGoApiContractsPortable(
    evidence.portableAbsolutePath,
    (observation) => {
      const payload = observation.payload;
      const apiId = nonEmptyString(payload.api_id, `${observation.external_id}.api_id`);
      if (observation.record_type === "DATA_GO_KR_API_OPERATION") {
        const parent = parents.get(apiId);
        if (!parent) {
          throw new Error(`${observation.external_id} has no API parent`);
        }
        if (
          observation.provider_code !== parent.provider_code ||
          observation.provider_name !== parent.provider_name ||
          observation.landing_url !== parent.landing_url
        ) {
          throw new Error(`${observation.external_id} provider/landing parent mismatch`);
        }
        parent.operation_schema_summaries.push(
          operationSummary(observation, payload),
        );
      } else {
        if (parents.has(apiId)) throw new Error(`duplicate API parent ${apiId}`);
        parents.set(apiId, parentDataset(observation, payload));
      }
    },
  );
  const portable = verification.manifest;
  exact(portable.sha256, PORTABLE_SHA256, "portable SHA-256");
  exact(portable.byte_length, EXPECTED.portable_byte_length, "portable bytes");
  exact(portable.observation_count, EXPECTED.portable_observation_count, "portable observations");
  exact(portable.payload_aggregate_sha256, EXPECTED.portable_payload_aggregate_sha256, "portable payload aggregate");
  exact(portable.observation_aggregate_sha256, EXPECTED.portable_observation_aggregate_sha256, "portable observation aggregate");
  exact(portable.record_type_counts, EXPECTED.portable_record_type_counts, "portable record counts");
  exact(verification.streaming_statistics.max_record_byte_length, EXPECTED.portable_max_record_byte_length, "portable max line bytes");
  exact(parents.size, EXPECTED.api_count, "API parent count");

  const datasets = [...parents.values()].sort((left, right) =>
    compareApiIds(left.api_id, right.api_id),
  );
  const parentKindCounts = { CONTRACT: 0, LINK: 0, BLOCKER: 0 };
  const contractModeCounts = {
    LEGACY_OPERATION_FRAGMENTS: 0,
    INLINE_SWAGGER: 0,
    EXTERNAL_SWAGGER: 0,
  };
  const operationModeCounts = {
    LEGACY_OPERATION_FRAGMENTS: 0,
    INLINE_SWAGGER: 0,
    EXTERNAL_SWAGGER: 0,
  };
  let operationCount = 0;
  let terminalApiCount = 0;
  let declaredContractOperationCount = 0;
  let blockersWithOperations = 0;
  let blockerOperationCount = 0;
  let completeOperationCount = 0;
  let operationTerminalCount = 0;
  const operationPreservationModeCounts = {
    NONE: 0,
    PARTIAL_API_EVIDENCE: 0,
    DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION: 0,
  };
  let strictNormalizationErrorOperationCount = 0;
  const parentIdentity = createHash("sha256");
  const operationIdentity = createHash("sha256");
  const outputDatasets: DataGoApiContractCatalogDataset[] = [];
  for (const dataset of datasets) {
    parentKindCounts[dataset.parent_kind] += 1;
    if (dataset.parent_kind === "CONTRACT") {
      contractModeCounts[dataset.contract_mode as ContractMode] += 1;
      declaredContractOperationCount += dataset.declared_operation_count;
    }
    if (dataset.terminal_state) terminalApiCount += 1;
    dataset.operation_schema_summaries.sort((left, right) =>
      compareExternalIds(
        left.source_operation_external_id,
        right.source_operation_external_id,
      ),
    );
    const operationIds = new Set<string>();
    const observedHashes: string[] = [];
    for (const operation of dataset.operation_schema_summaries) {
      if (operationIds.has(operation.source_operation_external_id)) {
        throw new Error(`duplicate operation ${operation.source_operation_external_id}`);
      }
      operationIds.add(operation.source_operation_external_id);
      operationModeCounts[operation.contract_mode] += 1;
      operationCount += 1;
      if (operation.contract_complete) completeOperationCount += 1;
      if (operation.api_contract_terminal) operationTerminalCount += 1;
      if (operation.preservation_mode === null) {
        operationPreservationModeCounts.NONE += 1;
      } else if (
        operation.preservation_mode === "PARTIAL_API_EVIDENCE" ||
        operation.preservation_mode ===
          "DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION"
      ) {
        operationPreservationModeCounts[operation.preservation_mode] += 1;
      } else {
        throw new Error(
          `${operation.source_operation_external_id} has an unsupported preservation mode`,
        );
      }
      if (operation.strict_normalization_error_present) {
        strictNormalizationErrorOperationCount += 1;
      }
      if (operation.source_contract_sha256 !== null) {
        observedHashes.push(operation.source_contract_sha256);
      }
      operationIdentity.update(
        `${operation.source_operation_external_id}\0${operation.payload_sha256}\0${operation.observation_sha256}\n`,
      );
    }
    if (dataset.parent_kind === "CONTRACT") {
      exact(
        dataset.operation_schema_summaries.length,
        dataset.declared_operation_count,
        `${dataset.api_id} attached/declared operations`,
      );
      if (dataset.expected_operation_hashes !== null) {
        exact(
          observedHashes.sort(),
          dataset.expected_operation_hashes,
          `${dataset.api_id} operation hashes`,
        );
      }
    } else if (dataset.parent_kind === "LINK") {
      exact(dataset.operation_schema_summaries.length, 0, `${dataset.api_id} link operations`);
    } else if (dataset.operation_schema_summaries.length > 0) {
      blockersWithOperations += 1;
      blockerOperationCount += dataset.operation_schema_summaries.length;
    }
    dataset.attached_operation_count = dataset.operation_schema_summaries.length;
    parentIdentity.update(
      `${dataset.api_id}\0${dataset.parent_kind}\0${dataset.parent_payload_sha256}\0${dataset.parent_observation_sha256}\0${dataset.attached_operation_count}\n`,
    );
    const { expected_operation_hashes: _expected, ...output } = dataset;
    outputDatasets.push(output);
  }
  exact(parentKindCounts, EXPECTED.parent_kind_counts, "parent kind counts");
  exact(contractModeCounts, EXPECTED.contract_mode_counts, "contract mode counts");
  exact(operationModeCounts, EXPECTED.operation_mode_counts, "operation mode counts");
  exact(operationCount, EXPECTED.operation_count, "runtime operation count");
  exact(terminalApiCount, EXPECTED.terminal_api_count, "terminal API count");
  exact(declaredContractOperationCount, EXPECTED.declared_contract_operation_count, "declared operation count");
  exact(blockersWithOperations, EXPECTED.blockers_with_operations, "blockers with operations");
  exact(blockerOperationCount, EXPECTED.blocker_attached_operation_count, "blocker operation count");
  exact(completeOperationCount, EXPECTED.complete_operation_count, "complete operation count");
  exact(operationTerminalCount, EXPECTED.operation_terminal_count, "operation terminal count");
  exact(operationPreservationModeCounts, {
    NONE: 12_061,
    PARTIAL_API_EVIDENCE: 87,
    DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION: 36,
  }, "operation preservation mode counts");
  exact(strictNormalizationErrorOperationCount, 36, "strict normalization error operation count");

  const lines = outputDatasets.map((dataset) => JSON.stringify(dataset));
  const projectionBytes = Buffer.from(`${lines.join("\n")}\n`, "utf8");
  const maximumLineBytes = Math.max(
    ...lines.map((line) => Buffer.byteLength(line, "utf8")),
  );
  const sealPayload = {
    contract_version: "streamable-static-catalog-seal-v1" as const,
    source_contract_version: "data-go-kr-api-contract-catalog-v1" as const,
    official_source_id: SOURCE_ID,
    audit_source_id: AUDIT_SOURCE_ID,
    official_portal_origin: PORTAL_ORIGIN,
    official_guide_url: GUIDE_URL,
    convergence: {
      verdict: "CONVERGED" as const,
      convergence_scope: "REPEATED_FULL_PARTIAL_ARTIFACT_STABILITY" as const,
      nationwide_complete: false as const,
      immutable_run_artifacts_only: true as const,
      mutable_database_read: false as const,
      report_path: CONVERGENCE_REPORT_PATH,
      report_file_sha256: CONVERGENCE_REPORT_SHA256,
      report_schema_version:
        "data-go-kr-api-contract-convergence-verdict-v3" as const,
      generated_at: "2026-07-18T22:43:02.614Z" as const,
      selected_runs: SELECTED_RECEIPTS.map((expected, index) => ({
        run_id: expected.run_id,
        status: "PARTIAL" as const,
        receipt_path: expected.path,
        receipt_file_sha256: expected.file_sha256,
        receipt_canonical_body_sha256: expected.canonical_body_sha256,
        artifact_set_sha256: expected.artifact_set_sha256,
        report_sha256: expected.report_sha256,
        retained_observation_count: EXPECTED.retained_observation_count,
        retained_payload_aggregate_sha256:
          EXPECTED.retained_payload_aggregate_sha256,
        retained_observation_aggregate_sha256:
          EXPECTED.retained_observation_aggregate_sha256,
      })),
      partial_reasons: [...EXPECTED.partial_reasons],
      scope_statement:
        "CONVERGED means two uncapped FULL collector runs produced the same immutable PARTIAL artifact and retained-entry semantics. It does not mean nationwide API contract completeness: 151 APIs remain blocking UPSTREAM_MISSING records and 97 operation observations are incomplete.",
    },
    audit_portable: {
      path: PORTABLE_PATH,
      schema_version:
        "data-go-kr-portable-api-contract-observation-v1" as const,
      sha256: PORTABLE_SHA256,
      byte_length: portable.byte_length,
      observation_count: portable.observation_count,
      payload_aggregate_sha256: portable.payload_aggregate_sha256,
      observation_aggregate_sha256: portable.observation_aggregate_sha256,
      max_record_byte_length:
        verification.streaming_statistics.max_record_byte_length,
      record_type_counts: portable.record_type_counts,
    },
    coverage: {
      api_count: EXPECTED.api_count,
      parent_kind_counts: parentKindCounts,
      terminal_api_count: terminalApiCount,
      blocker_count: EXPECTED.blocker_count,
      blockers_with_attached_operations: blockersWithOperations,
      operation_count: operationCount,
      declared_contract_operation_count: declaredContractOperationCount,
      blocker_attached_operation_count: blockerOperationCount,
      discovered_operation_count: EXPECTED.discovered_operation_count,
      parsed_operation_count: EXPECTED.parsed_operation_count,
      complete_operation_count: completeOperationCount,
      incomplete_operation_count: operationCount - completeOperationCount,
      operation_terminal_count: operationTerminalCount,
      operation_nonterminal_count: operationCount - operationTerminalCount,
      operation_preservation_mode_counts: operationPreservationModeCounts,
      strict_normalization_error_operation_count:
        strictNormalizationErrorOperationCount,
      contract_mode_counts: contractModeCounts,
      operation_mode_counts: operationModeCounts,
    },
    runtime_policy: {
      catalog_only: true as const,
      operations: [] as [],
      credentials: [] as [],
      all_api_datasets_callable: false as const,
      all_operation_summaries_callable: false as const,
      network_used_for_local_catalog_tools: false as const,
      unknown_operation_rejected_before_network: true as const,
      blocker_codes: [
        "CATALOG_ONLY_NO_REMOTE_OPERATIONS",
        "CONVERGED_REPEATED_PARTIAL_NOT_NATIONWIDE_COMPLETE",
        "BLOCKING_UPSTREAM_RECORDS_151",
        "OPERATION_CONTRACTS_NOT_ALL_COMPLETE",
      ],
      blocker_statement:
        "This source MCP exposes immutable contract discovery metadata only. It has no credential declarations or remote operations, and every API parent and operation schema summary is non-callable.",
    },
    projection: {
      format: "JSONL" as const,
      schema_version:
        "data-go-kr-api-contract-catalog-dataset-v1" as const,
      relative_asset_path: RUNTIME_ASSET_RELATIVE_PATH,
      sha256: sha256(projectionBytes),
      byte_length: projectionBytes.byteLength,
      line_count: outputDatasets.length,
      max_line_bytes: maximumLineBytes,
      dataset_count: outputDatasets.length,
      operation_count: operationCount,
      parent_kind_counts: parentKindCounts,
      contract_mode_counts: contractModeCounts,
      operation_mode_counts: operationModeCounts,
      parent_identity_aggregate_sha256: parentIdentity.digest("hex"),
      operation_identity_aggregate_sha256: operationIdentity.digest("hex"),
    },
  };
  const seal: DataGoApiContractCatalogRuntimeSeal = {
    ...sealPayload,
    generated_payload_sha256: sha256(JSON.stringify(sealPayload)),
  };
  return { seal, projectionBytes };
}

export function buildDataGoApiContractCatalogRuntimeAssets(options: {
  root?: string;
} = {}): {
  seal: DataGoApiContractCatalogRuntimeSeal;
  projectionBytes: Buffer;
} {
  return buildRuntimeAssets(resolve(options.root ?? repositoryRoot));
}

function writeAtomic(path: string, bytes: Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, bytes, { flag: "wx", mode: 0o600 });
    renameSync(temporaryPath, path);
  } catch (error) {
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  }
}

export function generateDataGoApiContractCatalogRuntimeAssets(
  options: {
    root?: string;
    runtimeSealPath?: string;
    runtimeAssetPath?: string;
  } = {},
): {
  runtime_seal_path: string;
  runtime_asset_path: string;
  runtime_seal_payload_sha256: string;
  runtime_asset_sha256: string;
  runtime_asset_byte_length: number;
  runtime_max_line_bytes: number;
  api_count: number;
  operation_count: number;
  blocker_count: number;
  nationwide_complete: false;
} {
  const root = resolve(options.root ?? repositoryRoot);
  const runtimeSealPath = resolve(options.runtimeSealPath ?? RUNTIME_SEAL_PATH);
  const runtimeAssetPath = resolve(options.runtimeAssetPath ?? RUNTIME_ASSET_PATH);
  const result = buildRuntimeAssets(root);
  writeAtomic(runtimeAssetPath, result.projectionBytes);
  writeAtomic(
    runtimeSealPath,
    Buffer.from(`${JSON.stringify(result.seal, null, 2)}\n`, "utf8"),
  );
  return {
    runtime_seal_path: relative(repositoryRoot, runtimeSealPath).replaceAll("\\", "/"),
    runtime_asset_path: relative(repositoryRoot, runtimeAssetPath).replaceAll("\\", "/"),
    runtime_seal_payload_sha256: result.seal.generated_payload_sha256,
    runtime_asset_sha256: result.seal.projection.sha256,
    runtime_asset_byte_length: result.seal.projection.byte_length,
    runtime_max_line_bytes: result.seal.projection.max_line_bytes,
    api_count: result.seal.coverage.api_count,
    operation_count: result.seal.coverage.operation_count,
    blocker_count: result.seal.coverage.blocker_count,
    nationwide_complete: false,
  };
}

async function main(): Promise<void> {
  const result = generateDataGoApiContractCatalogRuntimeAssets({
    runtimeSealPath:
      process.env.DATA_GO_API_CONTRACT_CATALOG_RUNTIME_SEAL_OUTPUT?.trim() ||
      undefined,
    runtimeAssetPath:
      process.env.DATA_GO_API_CONTRACT_CATALOG_RUNTIME_ASSET_OUTPUT?.trim() ||
      undefined,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  await main();
}
