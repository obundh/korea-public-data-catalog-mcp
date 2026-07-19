import { SourceMcpError } from "../error.js";
import {
  kosisEvidence,
  kosisManifest,
  type KosisCallableOperationId,
  type KosisObservedTable,
} from "../manifests/kosis.js";
import type {
  GetDatasetDetailsInput,
  JsonValue,
  OperationArguments,
  OperationCallOptions,
  SearchDatasetsInput,
  SourceAdapter,
  SourceOperationManifest,
  SourceRuntimeContext,
} from "../types.js";

const tablesById = new Map(
  kosisEvidence.observed_tables.map((table) => [table.external_id, table]),
);
const callableOperationIds = new Set<KosisCallableOperationId>(
  kosisEvidence.operations
    .filter((operation) => operation.callable)
    .map((operation) => operation.operation_id as KosisCallableOperationId),
);
const recentCallsByContext = new WeakMap<SourceRuntimeContext, number[]>();

function asJsonValue(value: unknown): JsonValue {
  return value as JsonValue;
}

function normalize(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .replaceAll(/\s+/g, " ")
    .trim();
}

function tableSearchText(table: KosisObservedTable): string {
  return normalize(
    [
      table.external_id,
      table.org_id,
      table.table_id,
      table.table_name,
      ...table.stat_ids,
      table.provider_code,
      table.provider_name,
      table.source_modified_at,
      table.view_code,
      table.parent_list_id,
    ].join(" "),
  );
}

function publicTable(table: KosisObservedTable): Record<string, JsonValue> {
  return {
    dataset_id: table.external_id,
    kind: "dataset",
    org_id: table.org_id,
    table_id: table.table_id,
    title: table.table_name,
    stat_ids: table.stat_ids,
    provider_code: table.provider_code,
    provider_name: table.provider_name,
    source_modified_at: table.source_modified_at,
    landing_url: table.landing_url,
    view_code: table.view_code,
    observed_parent_list_id: table.parent_list_id,
    payload_sha256: table.payload_sha256,
    embedded_catalog_metadata: true,
    embedded_statistical_values: false,
    catalog_metadata_callable: true,
    statistical_values_callable: false,
    source_tree_operation: {
      operation_id: "list_statistics_tree",
      arguments: {
        vw_cd: table.view_code,
        parent_list_id: table.parent_list_id,
      },
    },
    live_search_operation: {
      operation_id: "search_statistics_tables",
      arguments: { search_nm: table.table_name },
    },
    data_query_operation_id: null,
  };
}

function coverageScope(): Record<string, JsonValue> {
  const coverage = kosisEvidence.coverage;
  return {
    status: coverage.status,
    scope_statement: coverage.scope_statement,
    embedded_snapshot_only: true,
    embedded_table_results_complete: coverage.embedded_table_results_complete,
    nationwide_table_coverage: coverage.nationwide_table_coverage,
    absence_from_snapshot_is_evidence_of_absence: false,
    official_view_count: coverage.official_view_count,
    requested_view_count: coverage.requested_view_count,
    official_view_codes: coverage.official_view_codes,
    requested_view_codes: coverage.requested_view_codes,
    start_parent_id: coverage.start_parent_id,
    root_parent_id_for_full_traversal:
      coverage.root_parent_id_for_full_traversal,
    configured_max_branches: coverage.configured_max_branches,
    visited_branches: coverage.visited_branches,
    pending_branches: coverage.pending_branches,
    embedded_table_observation_count: coverage.table_observation_count,
    partial_reasons: coverage.partial_reasons,
    network_used_for_embedded_search: false,
    credential_required_for_embedded_search: false,
    remote_catalog_operation_ids: [
      "list_statistics_tree",
      "search_statistics_tables",
    ],
    blocked_data_operation_id: "query_statistics_parameterized",
    parameterized_statistical_data_supported: false,
    packages_supported: false,
    files_supported: false,
  };
}

function tableForId(datasetId: string): KosisObservedTable {
  if (!/^[A-Za-z0-9._-]{1,40}\/[A-Za-z0-9._-]{1,64}$/.test(datasetId)) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      "dataset_id must be an exact <org_id>/<table_id> returned by the embedded KOSIS search.",
    );
  }
  const table = tablesById.get(datasetId);
  if (!table) {
    throw new SourceMcpError(
      "DATASET_NOT_FOUND",
      `The partial KOSIS snapshot does not contain dataset_id '${datasetId}'. This does not prove the table is absent from KOSIS; use search_statistics_tables for live discovery.`,
    );
  }
  return table;
}

function assertCredentialIsSafe(context: SourceRuntimeContext): void {
  const secret = context.env.KOSIS_API_KEY?.trim() ?? "";
  if (!secret) {
    throw new SourceMcpError(
      "CREDENTIAL_MISSING",
      "KOSIS remote catalog calls require the KOSIS_API_KEY environment variable.",
    );
  }
  if (secret.length > 1_024 || /[\u0000-\u001F\u007F]/.test(secret)) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      "KOSIS_API_KEY contains control characters or exceeds the local safety limit.",
    );
  }
}

function setFixedArgument(
  args: OperationArguments,
  name: string,
  expected: string,
  operationId: string,
): void {
  const supplied = args[name];
  if (supplied !== undefined && supplied !== expected) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      `${operationId}.${name} is fixed to '${expected}'.`,
    );
  }
  args[name] = expected;
}

function reserveOfficialCall(context: SourceRuntimeContext): void {
  const now = Date.now();
  const windowStart = now - 60_000;
  const history = recentCallsByContext.get(context) ?? [];
  let firstRecent = 0;
  while (firstRecent < history.length && history[firstRecent]! <= windowStart) {
    firstRecent += 1;
  }
  if (firstRecent > 0) history.splice(0, firstRecent);
  if (history.length >= kosisEvidence.official_limits.calls_per_minute) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      `KOSIS official call limit is ${kosisEvidence.official_limits.calls_per_minute} requests per minute; retry after the current local window expires.`,
    );
  }
  history.push(now);
  recentCallsByContext.set(context, history);
}

export const kosisAdapter: SourceAdapter = {
  manifest: kosisManifest,

  async searchDatasets(
    input: SearchDatasetsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    const query = normalize(input.query ?? "");
    const matched = kosisEvidence.observed_tables.filter(
      (table) => !query || tableSearchText(table).includes(query),
    );
    const page = matched.slice(input.cursor, input.cursor + input.limit);
    const nextCursor = input.cursor + page.length;
    return asJsonValue({
      source_id: kosisManifest.sourceId,
      contract_version: kosisEvidence.contract_version,
      generated_payload_sha256: kosisEvidence.generated_payload_sha256,
      source_run_id: kosisEvidence.provenance.run_id,
      query: input.query ?? null,
      cursor: input.cursor,
      limit: input.limit,
      matched_total: matched.length,
      next_cursor: nextCursor < matched.length ? nextCursor : null,
      coverage_scope: coverageScope(),
      items: page.map(publicTable),
    });
  },

  async getDatasetDetails(
    input: GetDatasetDetailsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    if (input.kind !== "dataset") {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "The KOSIS partial snapshot has no package kind; use kind=dataset.",
      );
    }
    if (normalize(input.fileQuery ?? "") !== "") {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "The KOSIS partial snapshot contains catalog metadata only and has no embedded files or statistical value rows.",
      );
    }
    const table = tableForId(input.datasetId);
    return asJsonValue({
      source_id: kosisManifest.sourceId,
      contract_version: kosisEvidence.contract_version,
      generated_payload_sha256: kosisEvidence.generated_payload_sha256,
      ...publicTable(table),
      coverage_scope: coverageScope(),
      credential_env_var_for_remote_operations: "KOSIS_API_KEY",
      credential_value_returned: false,
      caveat:
        "This table was observed only in the reconciled MT_ZTITLE/A111 fixture. No classification/item/time dimension codes or statistical values are embedded, so query_statistics_parameterized remains intentionally unavailable.",
    });
  },

  async beforeCallApi(
    operation: SourceOperationManifest,
    args: OperationArguments,
    _options: OperationCallOptions,
    context: SourceRuntimeContext,
  ): Promise<void> {
    if (!callableOperationIds.has(operation.id as KosisCallableOperationId)) {
      throw new SourceMcpError(
        "UNKNOWN_OPERATION",
        `KOSIS v1 does not expose operation '${operation.id}'. Parameterized statistical data remains blocked by missing success evidence and sealed dimension metadata.`,
      );
    }
    assertCredentialIsSafe(context);
    setFixedArgument(args, "method", "getList", operation.id);
    setFixedArgument(args, "format", "json", operation.id);

    if (operation.id === "list_statistics_tree") {
      setFixedArgument(args, "json_vd", "Y", operation.id);
    } else {
      const searchName = args.search_nm;
      if (typeof searchName !== "string" || searchName.trim() === "") {
        throw new SourceMcpError(
          "INVALID_ARGUMENT",
          "search_statistics_tables.search_nm must contain a non-blank search term.",
        );
      }
    }
    reserveOfficialCall(context);
  },
};
