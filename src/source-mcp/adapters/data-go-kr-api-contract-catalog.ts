import { createHash, type Hash } from "node:crypto";

import { SourceMcpError } from "../error.js";
import {
  dataGoApiContractCatalogBlockerCodes,
  dataGoApiContractCatalogManifest,
  dataGoApiContractCatalogRuntimeSeal,
  dataGoApiContractModes,
  dataGoApiContractParentKinds,
  type DataGoApiContractCatalogDataset,
  type DataGoApiContractMode,
  type DataGoApiContractOperationSummary,
  type DataGoApiContractParentKind,
} from "../manifests/data-go-kr-api-contract-catalog.js";
import { scanSealedJsonl } from "../streaming-jsonl.js";
import type {
  GetDatasetDetailsInput,
  JsonValue,
  SearchDatasetsInput,
  SourceAdapter,
  SourceRuntimeContext,
} from "../types.js";

const DEFAULT_CATALOG_ASSET_URL = new URL(
  "../assets/catalogs/data-go-kr-api-contract-catalog.jsonl",
  import.meta.url,
);
const HEX_SHA256 = /^[0-9a-f]{64}$/u;
const API_ID = /^\d+$/u;
const DATASET_ID = /^api:\d+$/u;

interface CatalogScanState {
  previous_api_id: string;
  dataset_count: number;
  parent_kind_counts: Record<DataGoApiContractParentKind, number>;
  terminal_api_count: number;
  declared_contract_operation_count: number;
  blockers_with_attached_operations: number;
  blocker_attached_operation_count: number;
  operation_count: number;
  complete_operation_count: number;
  operation_terminal_count: number;
  operation_mode_counts: Record<DataGoApiContractMode, number>;
  contract_mode_counts: Record<DataGoApiContractMode, number>;
  operation_preservation_mode_counts: {
    NONE: number;
    PARTIAL_API_EVIDENCE: number;
    DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION: number;
  };
  strict_normalization_error_operation_count: number;
  parent_identity: Hash;
  operation_identity: Hash;
}

function asJsonValue(value: unknown): JsonValue {
  return value as JsonValue;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalize(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .replaceAll(/\s+/gu, " ")
    .trim();
}

function compareApiIds(left: string, right: string): number {
  return left.length - right.length ||
    (left < right ? -1 : left > right ? 1 : 0);
}

function compareExternalIds(left: string, right: string): number {
  return left.localeCompare(right, "en", { numeric: true });
}

function invalidRecord(line: number, message: string): never {
  throw new SourceMcpError(
    "UPSTREAM_RESPONSE_INVALID",
    `data.go.kr API contract catalog line ${line + 1} is invalid: ${message}`,
  );
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isSafeNonnegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) &&
    value.every((item) => typeof item === "string");
}

function isSortedUniqueStrings(value: unknown): value is string[] {
  if (!isStringArray(value)) return false;
  for (let index = 1; index < value.length; index += 1) {
    if (value[index - 1]! >= value[index]!) return false;
  }
  return true;
}

function exactPortalLanding(value: unknown, apiId: string): boolean {
  if (typeof value !== "string") return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" &&
    url.hostname === "www.data.go.kr" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === `/data/${apiId}/openapi.do` &&
    url.search === "" &&
    url.hash === "";
}

function validOutboundUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

function freshCounts<T extends readonly string[]>(
  values: T,
): Record<T[number], number> {
  return Object.fromEntries(values.map((value) => [value, 0])) as Record<
    T[number],
    number
  >;
}

function freshScanState(): CatalogScanState {
  return {
    previous_api_id: "",
    dataset_count: 0,
    parent_kind_counts: freshCounts(dataGoApiContractParentKinds),
    terminal_api_count: 0,
    declared_contract_operation_count: 0,
    blockers_with_attached_operations: 0,
    blocker_attached_operation_count: 0,
    operation_count: 0,
    complete_operation_count: 0,
    operation_terminal_count: 0,
    operation_mode_counts: freshCounts(dataGoApiContractModes),
    contract_mode_counts: freshCounts(dataGoApiContractModes),
    operation_preservation_mode_counts: {
      NONE: 0,
      PARTIAL_API_EVIDENCE: 0,
      DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION: 0,
    },
    strict_normalization_error_operation_count: 0,
    parent_identity: createHash("sha256"),
    operation_identity: createHash("sha256"),
  };
}

function validAuthenticationVariables(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  let previous = "";
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item.name !== "string" ||
      item.name === "" ||
      !isNullableString(item.location) ||
      typeof item.required !== "boolean" ||
      !isNullableString(item.scheme_type)
    ) {
      return false;
    }
    const identity = `${item.name}\0${item.location ?? ""}`;
    if (previous !== "" && previous.localeCompare(identity) > 0) {
      return false;
    }
    previous = identity;
  }
  return true;
}

function validatedOperation(
  value: unknown,
  dataset: Record<string, unknown>,
  previousExternalId: string,
  line: number,
  state: CatalogScanState,
): DataGoApiContractOperationSummary {
  if (!isRecord(value)) invalidRecord(line, "operation summary is not an object");
  const apiId = dataset.api_id as string;
  const parentKind = dataset.parent_kind as DataGoApiContractParentKind;
  const externalId = value.source_operation_external_id;
  const contractMode = value.contract_mode;
  const preservationMode = value.preservation_mode;
  if (
    typeof externalId !== "string" ||
    !externalId.startsWith(`api:${apiId}:`) ||
    externalId.includes("\n") ||
    (previousExternalId !== "" &&
      compareExternalIds(previousExternalId, externalId) >= 0) ||
    !isNullableString(value.source_operation_id) ||
    !isNullableString(value.source_operation_sequence) ||
    typeof value.title !== "string" ||
    typeof value.description !== "string" ||
    typeof contractMode !== "string" ||
    !dataGoApiContractModes.includes(contractMode as DataGoApiContractMode) ||
    !isNullableString(value.method) ||
    !isNullableString(value.path) ||
    !isNullableString(value.spec_version) ||
    !isSortedUniqueStrings(value.protocols) ||
    !isSortedUniqueStrings(value.produces) ||
    !isSortedUniqueStrings(value.response_status_codes) ||
    typeof value.authentication_required !== "boolean" ||
    !validAuthenticationVariables(value.authentication_variables) ||
    !isNullableString(value.request_field_availability) ||
    !isSafeNonnegativeInteger(value.request_field_count) ||
    !isSortedUniqueStrings(value.request_field_names) ||
    value.request_field_count < value.request_field_names.length ||
    !isSortedUniqueStrings(value.required_request_field_names) ||
    value.required_request_field_names.some(
      (name) => !(value.request_field_names as string[]).includes(name),
    ) ||
    !isNullableString(value.response_field_availability) ||
    !isSafeNonnegativeInteger(value.response_field_count) ||
    !isSortedUniqueStrings(value.response_field_names) ||
    value.response_field_count < value.response_field_names.length ||
    typeof value.contract_complete !== "boolean" ||
    typeof value.api_contract_terminal !== "boolean" ||
    typeof value.deprecated !== "boolean" ||
    !(
      preservationMode === null ||
      preservationMode === "PARTIAL_API_EVIDENCE" ||
      preservationMode ===
        "DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION"
    ) ||
    typeof value.strict_normalization_error_present !== "boolean" ||
    !(
      value.source_contract_sha256 === null ||
      (typeof value.source_contract_sha256 === "string" &&
        HEX_SHA256.test(value.source_contract_sha256))
    ) ||
    typeof value.payload_sha256 !== "string" ||
    !HEX_SHA256.test(value.payload_sha256) ||
    typeof value.observation_sha256 !== "string" ||
    !HEX_SHA256.test(value.observation_sha256) ||
    value.callable !== false ||
    value.runtime_operation_id !== null ||
    value.api_contract_terminal !== (parentKind === "CONTRACT") ||
    (parentKind === "CONTRACT" && preservationMode !== null) ||
    (parentKind === "BLOCKER" && preservationMode === null) ||
    parentKind === "LINK"
  ) {
    invalidRecord(line, `operation invariant failed for ${String(externalId)}`);
  }
  const operation = value as unknown as DataGoApiContractOperationSummary;
  if (
    parentKind === "CONTRACT" &&
    contractMode !== dataset.contract_mode
  ) {
    invalidRecord(line, `${externalId} contract mode differs from its parent`);
  }
  if (
    parentKind === "BLOCKER" &&
    dataset.discovered_mode !== null &&
    dataset.discovered_mode !== "UNKNOWN" &&
    contractMode !== dataset.discovered_mode
  ) {
    invalidRecord(line, `${externalId} discovered mode differs from its blocker`);
  }
  state.operation_count += 1;
  state.operation_mode_counts[operation.contract_mode] += 1;
  if (operation.contract_complete) state.complete_operation_count += 1;
  if (operation.api_contract_terminal) state.operation_terminal_count += 1;
  const preservationKey = operation.preservation_mode ?? "NONE";
  state.operation_preservation_mode_counts[preservationKey] += 1;
  if (operation.strict_normalization_error_present) {
    state.strict_normalization_error_operation_count += 1;
  }
  state.operation_identity.update(
    `${operation.source_operation_external_id}\0${operation.payload_sha256}\0${operation.observation_sha256}\n`,
  );
  return operation;
}

function validatedDataset(
  value: unknown,
  line: number,
  state: CatalogScanState,
): DataGoApiContractCatalogDataset {
  if (!isRecord(value)) invalidRecord(line, "dataset is not an object");
  const datasetId = value.dataset_id;
  const apiId = value.api_id;
  const parentKind = value.parent_kind;
  const contractMode = value.contract_mode;
  if (
    value.schema_version !==
      "data-go-kr-api-contract-catalog-dataset-v1" ||
    typeof datasetId !== "string" ||
    !DATASET_ID.test(datasetId) ||
    typeof apiId !== "string" ||
    !API_ID.test(apiId) ||
    datasetId !== `api:${apiId}` ||
    (state.previous_api_id !== "" &&
      compareApiIds(state.previous_api_id, apiId) >= 0) ||
    typeof parentKind !== "string" ||
    !dataGoApiContractParentKinds.includes(
      parentKind as DataGoApiContractParentKind,
    ) ||
    typeof value.title !== "string" ||
    value.title === "" ||
    typeof value.description !== "string" ||
    typeof value.classification !== "string" ||
    typeof value.provider_code !== "string" ||
    typeof value.provider_name !== "string" ||
    !exactPortalLanding(value.landing_url, apiId) ||
    !isNullableString(value.api_type) ||
    !(
      contractMode === null ||
      contractMode === "LINK" ||
      (typeof contractMode === "string" &&
        dataGoApiContractModes.includes(contractMode as DataGoApiContractMode))
    ) ||
    !(
      value.discovered_mode === null ||
      value.discovered_mode === "UNKNOWN" ||
      (typeof value.discovered_mode === "string" &&
        dataGoApiContractModes.includes(
          value.discovered_mode as DataGoApiContractMode,
        ))
    ) ||
    typeof value.terminal_state !== "boolean" ||
    !isNullableString(value.public_data_detail_pk) ||
    typeof value.source_parent_external_id !== "string" ||
    typeof value.parent_payload_sha256 !== "string" ||
    !HEX_SHA256.test(value.parent_payload_sha256) ||
    typeof value.parent_observation_sha256 !== "string" ||
    !HEX_SHA256.test(value.parent_observation_sha256) ||
    !isSafeNonnegativeInteger(value.declared_operation_count) ||
    !isSafeNonnegativeInteger(value.attached_operation_count) ||
    !Array.isArray(value.operation_schema_summaries) ||
    value.attached_operation_count !== value.operation_schema_summaries.length ||
    value.callable !== false ||
    value.operation_id !== null ||
    value.runtime_policy_ref !== "runtime_policy"
  ) {
    invalidRecord(line, `dataset invariant failed for ${String(datasetId)}`);
  }
  if (parentKind === "CONTRACT") {
    if (
      typeof contractMode !== "string" ||
      !dataGoApiContractModes.includes(contractMode as DataGoApiContractMode) ||
      value.discovered_mode !== null ||
      value.terminal_state !== true ||
      value.source_parent_external_id !== `api:${apiId}:contract` ||
      value.declared_operation_count < 1 ||
      value.declared_operation_count !== value.attached_operation_count ||
      value.blocker !== null ||
      value.link !== null
    ) {
      invalidRecord(line, `${datasetId} contract parent semantics changed`);
    }
  } else if (parentKind === "LINK") {
    if (
      contractMode !== "LINK" ||
      value.discovered_mode !== null ||
      value.terminal_state !== true ||
      value.source_parent_external_id !== `api:${apiId}:link` ||
      value.declared_operation_count !== 0 ||
      value.attached_operation_count !== 0 ||
      value.blocker !== null ||
      !isRecord(value.link) ||
      !validOutboundUrl(value.link.official_outbound_url) ||
      !isSortedUniqueStrings(value.link.protocols)
    ) {
      invalidRecord(line, `${datasetId} link parent semantics changed`);
    }
  } else {
    if (
      contractMode !== null ||
      value.terminal_state !== false ||
      value.source_parent_external_id !== `api:${apiId}:blocker` ||
      value.declared_operation_count !== 0 ||
      !isRecord(value.blocker) ||
      value.blocker.state !== "UPSTREAM_MISSING" ||
      typeof value.blocker.reason !== "string" ||
      value.blocker.reason === "" ||
      value.blocker.blocking_for_complete !== true ||
      !(
        value.blocker.page_http_status === null ||
        isSafeNonnegativeInteger(value.blocker.page_http_status)
      ) ||
      value.link !== null
    ) {
      invalidRecord(line, `${datasetId} blocker parent semantics changed`);
    }
  }

  let previousOperationExternalId = "";
  for (const rawOperation of value.operation_schema_summaries) {
    const operation = validatedOperation(
      rawOperation,
      value,
      previousOperationExternalId,
      line,
      state,
    );
    previousOperationExternalId = operation.source_operation_external_id;
  }

  const dataset = value as unknown as DataGoApiContractCatalogDataset;
  state.dataset_count += 1;
  state.parent_kind_counts[dataset.parent_kind] += 1;
  if (dataset.terminal_state) state.terminal_api_count += 1;
  if (dataset.parent_kind === "CONTRACT") {
    state.contract_mode_counts[
      dataset.contract_mode as DataGoApiContractMode
    ] += 1;
    state.declared_contract_operation_count += dataset.declared_operation_count;
  } else if (
    dataset.parent_kind === "BLOCKER" &&
    dataset.attached_operation_count > 0
  ) {
    state.blockers_with_attached_operations += 1;
    state.blocker_attached_operation_count += dataset.attached_operation_count;
  }
  state.parent_identity.update(
    `${dataset.api_id}\0${dataset.parent_kind}\0${dataset.parent_payload_sha256}\0${dataset.parent_observation_sha256}\0${dataset.attached_operation_count}\n`,
  );
  state.previous_api_id = dataset.api_id;
  return dataset;
}

function validateScanTotals(state: CatalogScanState): void {
  const coverage = dataGoApiContractCatalogRuntimeSeal.coverage;
  const projection = dataGoApiContractCatalogRuntimeSeal.projection;
  const parentIdentity = state.parent_identity.digest("hex");
  const operationIdentity = state.operation_identity.digest("hex");
  if (
    state.dataset_count !== projection.dataset_count ||
    dataGoApiContractParentKinds.some(
      (kind) =>
        state.parent_kind_counts[kind] !== projection.parent_kind_counts[kind],
    ) ||
    state.terminal_api_count !== coverage.terminal_api_count ||
    state.declared_contract_operation_count !==
      coverage.declared_contract_operation_count ||
    state.blockers_with_attached_operations !==
      coverage.blockers_with_attached_operations ||
    state.blocker_attached_operation_count !==
      coverage.blocker_attached_operation_count ||
    state.operation_count !== projection.operation_count ||
    state.complete_operation_count !== coverage.complete_operation_count ||
    state.operation_terminal_count !== coverage.operation_terminal_count ||
    dataGoApiContractModes.some(
      (mode) =>
        state.contract_mode_counts[mode] !==
          projection.contract_mode_counts[mode] ||
        state.operation_mode_counts[mode] !==
          projection.operation_mode_counts[mode],
    ) ||
    state.operation_preservation_mode_counts.NONE !==
      coverage.operation_preservation_mode_counts.NONE ||
    state.operation_preservation_mode_counts.PARTIAL_API_EVIDENCE !==
      coverage.operation_preservation_mode_counts.PARTIAL_API_EVIDENCE ||
    state.operation_preservation_mode_counts
      .DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION !==
      coverage.operation_preservation_mode_counts
        .DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION ||
    state.strict_normalization_error_operation_count !==
      coverage.strict_normalization_error_operation_count ||
    parentIdentity !== projection.parent_identity_aggregate_sha256 ||
    operationIdentity !== projection.operation_identity_aggregate_sha256
  ) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      "data.go.kr API contract catalog identity, order, parent, operation, mode, terminal, blocker, or preservation totals do not match the runtime seal.",
    );
  }
}

function datasetSearchText(dataset: DataGoApiContractCatalogDataset): string {
  const mode = (dataset.contract_mode ?? dataset.discovered_mode ?? "")
    .replaceAll("_", " ");
  const state = dataset.terminal_state
    ? "terminal terminal true 종결"
    : "nonterminal terminal false blocker 차단 미종결";
  return normalize(`${JSON.stringify(dataset)} ${mode} ${state}`);
}

function operationSearchText(
  operation: DataGoApiContractOperationSummary,
): string {
  return normalize(
    `${JSON.stringify(operation)} ${operation.contract_mode.replaceAll("_", " ")}`,
  );
}

function operationModeCounts(
  dataset: DataGoApiContractCatalogDataset,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const operation of dataset.operation_schema_summaries) {
    counts[operation.contract_mode] =
      (counts[operation.contract_mode] ?? 0) + 1;
  }
  return counts;
}

function publicDatasetSummary(
  dataset: DataGoApiContractCatalogDataset,
): Record<string, JsonValue> {
  const completeOperationCount = dataset.operation_schema_summaries.filter(
    (operation) => operation.contract_complete,
  ).length;
  return {
    dataset_id: dataset.dataset_id,
    kind: "dataset",
    api_id: dataset.api_id,
    parent_kind: dataset.parent_kind,
    title: dataset.title,
    description: dataset.description,
    classification: dataset.classification,
    provider_code: dataset.provider_code,
    provider_name: dataset.provider_name,
    landing_url: dataset.landing_url,
    api_type: dataset.api_type,
    contract_mode: dataset.contract_mode,
    discovered_mode: dataset.discovered_mode,
    terminal_state: dataset.terminal_state,
    declared_operation_count: dataset.declared_operation_count,
    attached_operation_count: dataset.attached_operation_count,
    complete_operation_count: completeOperationCount,
    incomplete_operation_count:
      dataset.attached_operation_count - completeOperationCount,
    operation_mode_counts: operationModeCounts(dataset),
    blocker_state: dataset.blocker?.state ?? null,
    blocker_reason: dataset.blocker?.reason ?? null,
    official_outbound_url: dataset.link?.official_outbound_url ?? null,
    callable: false,
    operation_id: null,
    operation_ids: [],
  };
}

function publicOperation(
  operation: DataGoApiContractOperationSummary,
): Record<string, JsonValue> {
  return {
    ...operation,
    blocker_codes: [...dataGoApiContractCatalogBlockerCodes],
    blocker_policy_ref: "runtime_policy",
  } as unknown as Record<string, JsonValue>;
}

function convergenceScope(): Record<string, JsonValue> {
  const convergence = dataGoApiContractCatalogRuntimeSeal.convergence;
  return {
    verdict: convergence.verdict,
    convergence_scope: convergence.convergence_scope,
    nationwide_complete: false,
    immutable_run_artifacts_only: true,
    mutable_database_read: false,
    selected_run_statuses: convergence.selected_runs.map((run) => run.status),
    selected_run_ids: convergence.selected_runs.map((run) => run.run_id),
    retained_observation_count:
      convergence.selected_runs[0]!.retained_observation_count,
    retained_payload_aggregate_sha256:
      convergence.selected_runs[0]!.retained_payload_aggregate_sha256,
    retained_observation_aggregate_sha256:
      convergence.selected_runs[0]!.retained_observation_aggregate_sha256,
    partial_reasons: convergence.partial_reasons,
    scope_statement: convergence.scope_statement,
  };
}

function coverageScope(): Record<string, JsonValue> {
  const coverage = dataGoApiContractCatalogRuntimeSeal.coverage;
  return {
    api_count: coverage.api_count,
    parent_kind_counts: coverage.parent_kind_counts,
    terminal_api_count: coverage.terminal_api_count,
    blocker_count: coverage.blocker_count,
    blockers_with_attached_operations:
      coverage.blockers_with_attached_operations,
    operation_count: coverage.operation_count,
    declared_contract_operation_count:
      coverage.declared_contract_operation_count,
    blocker_attached_operation_count:
      coverage.blocker_attached_operation_count,
    discovered_operation_count: coverage.discovered_operation_count,
    parsed_operation_count: coverage.parsed_operation_count,
    complete_operation_count: coverage.complete_operation_count,
    incomplete_operation_count: coverage.incomplete_operation_count,
    operation_terminal_count: coverage.operation_terminal_count,
    operation_nonterminal_count: coverage.operation_nonterminal_count,
    operation_preservation_mode_counts:
      coverage.operation_preservation_mode_counts,
    strict_normalization_error_operation_count:
      coverage.strict_normalization_error_operation_count,
    contract_mode_counts: coverage.contract_mode_counts,
    operation_mode_counts: coverage.operation_mode_counts,
  };
}

function runtimePolicy(): Record<string, JsonValue> {
  const policy = dataGoApiContractCatalogRuntimeSeal.runtime_policy;
  return {
    catalog_only: true,
    operations: [],
    credentials: [],
    all_api_datasets_callable: false,
    all_operation_summaries_callable: false,
    network_used_for_local_catalog_tools: false,
    unknown_operation_rejected_before_network: true,
    blocker_codes: [...dataGoApiContractCatalogBlockerCodes],
    blocker_statement: policy.blocker_statement,
  };
}

export function createDataGoApiContractCatalogAdapter(
  options: { assetUrl?: URL } = {},
): SourceAdapter {
  const assetUrl = options.assetUrl ?? DEFAULT_CATALOG_ASSET_URL;

  async function scanCatalog(
    visit: (dataset: DataGoApiContractCatalogDataset) => void,
  ): Promise<void> {
    const state = freshScanState();
    await scanSealedJsonl<unknown>(
      assetUrl,
      dataGoApiContractCatalogRuntimeSeal.projection,
      (raw, line) => visit(validatedDataset(raw, line, state)),
    );
    validateScanTotals(state);
  }

  return {
    manifest: dataGoApiContractCatalogManifest,

    async searchDatasets(
      input: SearchDatasetsInput,
      _context: SourceRuntimeContext,
    ): Promise<JsonValue> {
      const query = normalize(input.query ?? "");
      if (query.length > 500) {
        throw new SourceMcpError(
          "INVALID_ARGUMENT",
          "data.go.kr API contract catalog query exceeds 500 normalized characters.",
        );
      }
      const items: Array<Record<string, JsonValue>> = [];
      let matchedTotal = 0;
      await scanCatalog((dataset) => {
        if (query !== "" && !datasetSearchText(dataset).includes(query)) return;
        if (matchedTotal >= input.cursor && items.length < input.limit) {
          items.push(publicDatasetSummary(dataset));
        }
        matchedTotal += 1;
      });
      const nextCursor = input.cursor + items.length;
      return asJsonValue({
        source_id: dataGoApiContractCatalogManifest.sourceId,
        contract_version:
          dataGoApiContractCatalogRuntimeSeal.source_contract_version,
        runtime_seal_payload_sha256:
          dataGoApiContractCatalogRuntimeSeal.generated_payload_sha256,
        catalog_projection_sha256:
          dataGoApiContractCatalogRuntimeSeal.projection.sha256,
        query: input.query ?? null,
        cursor: input.cursor,
        limit: input.limit,
        matched_total: matchedTotal,
        next_cursor: nextCursor < matchedTotal ? nextCursor : null,
        packages_supported: false,
        convergence_scope: convergenceScope(),
        coverage_scope: coverageScope(),
        runtime_policy: runtimePolicy(),
        items,
      });
    },

    async getDatasetDetails(
      input: GetDatasetDetailsInput,
      _context: SourceRuntimeContext,
    ): Promise<JsonValue> {
      if (input.kind !== "dataset") {
        throw new SourceMcpError(
          "INVALID_ARGUMENT",
          "The data.go.kr API contract catalog has no package kind; use kind=dataset.",
        );
      }
      if (!DATASET_ID.test(input.datasetId)) {
        throw new SourceMcpError(
          "INVALID_ARGUMENT",
          "dataset_id must be an exact api:<numeric-id> identifier returned by search_datasets.",
        );
      }
      let found: DataGoApiContractCatalogDataset | null = null;
      await scanCatalog((dataset) => {
        if (dataset.dataset_id === input.datasetId) found = dataset;
      });
      if (found === null) {
        throw new SourceMcpError(
          "DATASET_NOT_FOUND",
          `The sealed data.go.kr API contract snapshot does not contain dataset_id '${input.datasetId}'.`,
        );
      }
      const dataset: DataGoApiContractCatalogDataset = found;
      const operationQuery = normalize(input.fileQuery ?? "");
      if (operationQuery.length > 500) {
        throw new SourceMcpError(
          "INVALID_ARGUMENT",
          "data.go.kr operation schema query exceeds 500 normalized characters.",
        );
      }
      const matchedOperations = dataset.operation_schema_summaries.filter(
        (operation) =>
          operationQuery === "" ||
          operationSearchText(operation).includes(operationQuery),
      );
      const page = matchedOperations.slice(
        input.cursor,
        input.cursor + input.limit,
      );
      const nextCursor = input.cursor + page.length;
      return asJsonValue({
        source_id: dataGoApiContractCatalogManifest.sourceId,
        contract_version:
          dataGoApiContractCatalogRuntimeSeal.source_contract_version,
        runtime_seal_payload_sha256:
          dataGoApiContractCatalogRuntimeSeal.generated_payload_sha256,
        catalog_projection_sha256:
          dataGoApiContractCatalogRuntimeSeal.projection.sha256,
        ...publicDatasetSummary(dataset),
        public_data_detail_pk: dataset.public_data_detail_pk,
        source_parent_external_id: dataset.source_parent_external_id,
        parent_payload_sha256: dataset.parent_payload_sha256,
        parent_observation_sha256: dataset.parent_observation_sha256,
        blocker: dataset.blocker,
        link: dataset.link,
        operation_query: input.fileQuery ?? null,
        operation_cursor: input.cursor,
        operation_limit: input.limit,
        operation_matched_total: matchedOperations.length,
        operation_next_cursor:
          nextCursor < matchedOperations.length ? nextCursor : null,
        operation_schema_summaries: page.map(publicOperation),
        convergence_scope: convergenceScope(),
        coverage_scope: coverageScope(),
        runtime_policy: runtimePolicy(),
        credential_required_for_local_catalog: false,
        credential_values_returned: false,
        caveat:
          "CONVERGED records repeated FULL-run PARTIAL stability, not nationwide completeness. This local catalog never calls a remote API; all parent records and operation schema summaries are non-callable.",
      });
    },
  };
}

export const dataGoApiContractCatalogAdapter =
  createDataGoApiContractCatalogAdapter();
