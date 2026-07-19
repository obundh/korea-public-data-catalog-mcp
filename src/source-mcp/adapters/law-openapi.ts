import { SourceMcpError } from "../error.js";
import {
  lawOpenApiEvidence,
  lawOpenApiManifest,
  type LawOpenApiCallableOperationId,
  type LawOpenApiGuideEntry,
} from "../manifests/law-openapi.js";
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

const guide = lawOpenApiEvidence.guide_entries[0] as LawOpenApiGuideEntry;
const callableOperationIds = new Set<LawOpenApiCallableOperationId>([
  "search_current_laws_by_name",
]);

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

function coverageScope(): Record<string, JsonValue> {
  const coverage = lawOpenApiEvidence.coverage;
  return {
    status: coverage.status,
    scope_statement: coverage.scope_statement,
    embedded_guide_entry_count: coverage.embedded_guide_entry_count,
    observed_catalog_reported_count:
      coverage.observed_catalog_reported_count,
    observed_catalog_dom_guide_document_count:
      coverage.observed_catalog_dom_guide_document_count,
    observed_catalog_unique_html_name_count:
      coverage.observed_catalog_unique_html_name_count,
    all_guide_documents_or_schema_variants_claimed:
      coverage.all_guide_documents_or_schema_variants_claimed,
    normalized_response_schema_claimed:
      coverage.normalized_response_schema_claimed,
    absence_from_embedded_catalog_is_evidence_of_absence: false,
    network_used_for_embedded_search: false,
    credential_required_for_embedded_search: false,
    remote_operation_ids: ["search_current_laws_by_name"],
    supported_targets: ["law"],
    supported_search_scope: "current-law name search only",
    body_search_supported: false,
    law_body_service_supported: false,
    files_supported: false,
    partial_reasons: coverage.partial_reasons,
  };
}

function publicGuide(): Record<string, JsonValue> {
  return {
    dataset_id: guide.dataset_id,
    kind: "dataset",
    title: guide.title,
    heading: guide.heading,
    provider_name: "법제처",
    catalog_group: guide.catalog_group,
    catalog_classification: guide.catalog_classification,
    guide_url: guide.guide_url,
    target: guide.target,
    endpoint_kind: guide.endpoint_kind,
    callable: true,
    operation_id: guide.supported_operation_id,
    operation_arguments: {
      query: "<법령명>",
      display: 20,
      page: 1,
    },
    credential_env_var_for_remote_operation: "LAW_OPEN_API_OC",
    embedded_guide_metadata: true,
    embedded_law_records: false,
    raw_json_passthrough_only: true,
    normalized_law_row_schema: false,
    response_field_normalization_status:
      guide.response_field_normalization_status,
  };
}

function assertCredentialIsSafe(context: SourceRuntimeContext): void {
  const secret = context.env.LAW_OPEN_API_OC?.trim() ?? "";
  if (!secret) {
    throw new SourceMcpError(
      "CREDENTIAL_MISSING",
      "Current-law remote search requires the LAW_OPEN_API_OC environment variable.",
    );
  }
  if (secret.length > 512 || /[\u0000-\u001F\u007F]/.test(secret)) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      "LAW_OPEN_API_OC contains control characters or exceeds the local safety limit.",
    );
  }
}

function setFixedArgument(
  args: OperationArguments,
  name: string,
  expected: string | number,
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

function setDefaultArgument(
  args: OperationArguments,
  name: string,
  fallback: number,
): void {
  if (args[name] === undefined) args[name] = fallback;
}

export const lawOpenApiAdapter: SourceAdapter = {
  manifest: lawOpenApiManifest,

  async searchDatasets(
    input: SearchDatasetsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    const query = normalize(input.query ?? "");
    const searchable = normalize(
      [
        guide.dataset_id,
        guide.html_name,
        guide.title,
        guide.heading,
        guide.catalog_group,
        guide.catalog_classification,
        guide.target,
        "국가법령정보센터 법제처 현행법령 공포일 법령명 검색",
      ].join(" "),
    );
    const matched = !query || searchable.includes(query) ? [guide] : [];
    const page = matched.slice(input.cursor, input.cursor + input.limit);
    const nextCursor = input.cursor + page.length;
    return asJsonValue({
      source_id: lawOpenApiManifest.sourceId,
      contract_version: lawOpenApiEvidence.contract_version,
      generated_payload_sha256:
        lawOpenApiEvidence.generated_payload_sha256,
      query: input.query ?? null,
      cursor: input.cursor,
      limit: input.limit,
      matched_total: matched.length,
      next_cursor: nextCursor < matched.length ? nextCursor : null,
      coverage_scope: coverageScope(),
      items: page.map(() => publicGuide()),
    });
  },

  async getDatasetDetails(
    input: GetDatasetDetailsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    if (input.kind !== "dataset") {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "The narrow LAW OPEN API catalog has no package kind; use kind=dataset.",
      );
    }
    if (normalize(input.fileQuery ?? "") !== "") {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "The embedded LAW OPEN API guide catalog contains no files.",
      );
    }
    if (input.datasetId !== guide.dataset_id) {
      throw new SourceMcpError(
        "DATASET_NOT_FOUND",
        `The narrow embedded catalog contains only '${guide.dataset_id}'. Absence here does not prove that another LAW OPEN API guide does not exist.`,
      );
    }
    return asJsonValue({
      source_id: lawOpenApiManifest.sourceId,
      contract_version: lawOpenApiEvidence.contract_version,
      generated_payload_sha256:
        lawOpenApiEvidence.generated_payload_sha256,
      ...publicGuide(),
      catalog_position: guide.catalog_position,
      request_url: guide.request_url,
      request_parameters_verbatim: guide.request_parameters_verbatim,
      official_response_fields_verbatim:
        guide.official_response_fields_verbatim,
      observed_json_envelope_fields:
        guide.observed_json_envelope_fields,
      observed_json_row_fields: guide.observed_json_row_fields,
      coverage_scope: coverageScope(),
      credential_value_returned: false,
      caveat:
        "The official response table repeats 공포번호 and the observed JSON uses 공동부령정보 where the guide lists 공동부령구분. v1 therefore returns upstream JSON without inventing a normalized row schema.",
    });
  },

  async beforeCallApi(
    operation: SourceOperationManifest,
    args: OperationArguments,
    _options: OperationCallOptions,
    context: SourceRuntimeContext,
  ): Promise<void> {
    if (
      !callableOperationIds.has(
        operation.id as LawOpenApiCallableOperationId,
      )
    ) {
      throw new SourceMcpError(
        "UNKNOWN_OPERATION",
        `LAW OPEN API v1 exposes only search_current_laws_by_name; '${operation.id}' is outside the sealed subset.`,
      );
    }
    assertCredentialIsSafe(context);
    setFixedArgument(args, "target", "law", operation.id);
    setFixedArgument(args, "type", "JSON", operation.id);
    setFixedArgument(args, "search", 1, operation.id);
    const query = args.query;
    if (typeof query !== "string" || query.trim() === "") {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "search_current_laws_by_name.query must contain a non-blank law name.",
      );
    }
    setDefaultArgument(args, "display", 20);
    setDefaultArgument(args, "page", 1);
  },
};
