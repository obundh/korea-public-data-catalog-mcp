import { createHash } from "node:crypto";

import {
  canonicalJson,
  classifyDataGoApiPageAvailability,
  normalizeSwaggerOperations,
  parseDataGoApiContractPage,
  parseDataGoLegacyOperationContract,
  parseDataGoSwaggerDocument,
  type DataGoApiContractMode,
  type DataGoApiContractPage,
  type DataGoAuthenticationVariable,
  type DataGoLegacyOperationContract,
  type DataGoSwaggerOperationContract,
  type DataGoTransportProtocol,
} from "./data-go-api-contracts-lib.js";
import {
  extractDirectSwaggerOperations,
  type DirectSwaggerOperationObservation,
} from "./data-go-direct-swagger-operations.js";
import { isDataGoResourceBudgetExceededError } from "./data-go-api-contract-resource-budget.js";

export const DATA_GO_API_CONTRACT_SOURCE_ID = "data-go-kr-api-contracts";
export const DATA_GO_API_METADATA_SOURCE_ID = "data-go-kr-metadata-list";
export const DATA_GO_API_METADATA_RECORD_TYPE = "DATA_GO_KR_METADATA_API";
export const DATA_GO_API_EXPECTED_TOTAL = 12_061;
export const DATA_GO_API_PAGE_TEMPLATE =
  "https://www.data.go.kr/data/{publicDataPk}/openapi.do";
export const DATA_GO_LEGACY_OPERATION_URL =
  "https://www.data.go.kr/tcs/dss/selectApiDetailFunction.do";

const MAX_METADATA_TITLE_BYTES = 4 * 1024;
const MAX_METADATA_DESCRIPTION_BYTES = 16 * 1024;
const MAX_METADATA_PROVIDER_TEXT_BYTES = 4 * 1024;
const MAX_METADATA_RUN_ID_BYTES = 4 * 1024;
const MAX_PARTIAL_OPERATION_RECORDS = 4_096;
const MAX_PARTIAL_OPERATION_RECORD_BYTES = 32 * 1024 * 1024;

export type DataGoApiTerminalState =
  | Exclude<DataGoApiContractMode, "UNKNOWN">
  | "WITHDRAWN"
  | "UPSTREAM_MISSING";

export type DataGoApiChecklistStatus =
  | "SPEC_READY"
  | "ACCESS_EVIDENCE_READY"
  | "WITHDRAWN_CONFIRMED"
  | "BLOCKED_UPSTREAM";

export interface DataGoApiMetadataRow {
  apiId: string;
  externalId: string;
  title: string;
  description: string;
  providerCode: string;
  providerName: string;
  landingUrl: string;
  payloadSha256: string;
  lastRunId: string;
}

export interface DataGoHttpRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  form: Record<string, string> | null;
}

export interface DataGoHttpResponse {
  url: string;
  status: number;
  contentType: string;
  body: string;
  fetchedAt: string;
}

export type DataGoHttpClient = (
  request: DataGoHttpRequest,
  signal: AbortSignal,
) => Promise<DataGoHttpResponse>;

export type DataGoEvidenceKind =
  | "OPENAPI_PAGE"
  | "LEGACY_OPERATION_FRAGMENT"
  | "EXTERNAL_SWAGGER";

export interface DataGoRawEvidenceRecord {
  evidenceKind: DataGoEvidenceKind;
  apiId: string;
  apiType: string | null;
  operationSequence: string | null;
  request: DataGoHttpRequest;
  attempt: number;
  response: DataGoHttpResponse | null;
  responseSha256: string | null;
  validationError: string | null;
  transportError: string | null;
}

export interface DataGoEvidenceSink {
  write(record: DataGoRawEvidenceRecord): Promise<void>;
}

export interface DataGoApiContractInventoryRecord {
  externalId: string;
  recordType:
    | "DATA_GO_KR_API_CONTRACT"
    | "DATA_GO_KR_API_OPERATION"
    | "DATA_GO_KR_API_LINK"
    | "DATA_GO_KR_API_CONTRACT_BLOCKER";
  title: string;
  description: string;
  classification: string;
  providerCode: string;
  providerName: string;
  landingUrl: string;
  payload: Record<string, unknown>;
  checklistStatus: DataGoApiChecklistStatus;
}

export interface DataGoApiBlocker {
  apiId: string;
  kind: "WITHDRAWN" | "UPSTREAM_MISSING";
  reason: string;
  blockingForComplete: boolean;
  discoveredMode: DataGoApiContractMode | null;
  catalogMetadataUrl?: string;
}

export interface DataGoApiItemSummary {
  apiId: string;
  apiType: string | null;
  state: DataGoApiTerminalState;
  discoveredMode: DataGoApiContractMode | null;
  terminalComplete: boolean;
  pageHttpStatus: number | null;
  pageSha256: string | null;
  publicDataDetailPk: string | null;
  outboundLinkUrl: string | null;
  externalSwaggerSha256: string | null;
  discoveredOperationCount: number;
  parsedOperationCount: number;
  completeOperationCount: number;
  requestFieldCount: number;
  responseFieldCount: number;
  protocols: DataGoTransportProtocol[];
  authenticationVariables: Array<{
    name: string;
    location: string;
    source: string;
  }>;
  blocker: DataGoApiBlocker | null;
  recordCount: number;
}

export interface DataGoApiItemResult {
  summary: DataGoApiItemSummary;
  records: DataGoApiContractInventoryRecord[];
}

export interface DataGoApiCollectorOptions {
  expectedApiCount?: number;
  concurrency: number;
  retries: number;
  timeoutMs: number;
  maxApis: number | null;
}

export interface DataGoApiCollectorDependencies {
  httpClient: DataGoHttpClient;
  evidenceSink: DataGoEvidenceSink;
  now?: () => string;
  sleep?: (milliseconds: number) => Promise<void>;
  onApiResult?: (result: DataGoApiItemResult) => Promise<void> | void;
  retainRecords?: boolean;
}

export interface DataGoApiCollectorAudit {
  status: "COMPLETE" | "PARTIAL";
  expectedApiCount: number;
  metadataApiCount: number;
  metadataIdsUnique: boolean;
  metadataIdsExact: boolean;
  selectedApiCount: number;
  rawOpenapiPageResponseCount: number;
  terminalApiCount: number;
  stateCounts: Record<DataGoApiTerminalState, number>;
  discoveredOperationCount: number;
  parsedOperationCount: number;
  completeOperationCount: number;
  requestFieldCount: number;
  responseFieldCount: number;
  protocolCounts: Record<DataGoTransportProtocol, number>;
  authenticationLocationCounts: Record<string, number>;
  blockers: DataGoApiBlocker[];
  partialReasons: string[];
}

export interface DataGoApiCollectorResult {
  audit: DataGoApiCollectorAudit;
  items: DataGoApiItemSummary[];
  records: DataGoApiContractInventoryRecord[];
}

interface ValidationSuccess<T> {
  ok: true;
  value: T;
}

interface ValidationFailure {
  ok: false;
  error: string;
  retryable: boolean;
}

type ValidationResult<T> = ValidationSuccess<T> | ValidationFailure;

interface ValidatedFetchResult<T> {
  value: T | null;
  response: DataGoHttpResponse | null;
  responseSha256: string | null;
  error: string | null;
}

interface PageValidationValue {
  withdrawnReason: string | null;
  page: DataGoApiContractPage | null;
}

interface ExternalSwaggerValue {
  document: Record<string, unknown>;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class DataGoEvidencePersistenceError extends Error {
  constructor(error: unknown) {
    super(`RAW_EVIDENCE_WRITE_FAILED:${errorMessage(error)}`);
    this.name = "DataGoEvidencePersistenceError";
  }
}

function validateOptions(options: DataGoApiCollectorOptions): void {
  for (const [name, value] of [
    ["concurrency", options.concurrency],
    ["retries", options.retries],
    ["timeoutMs", options.timeoutMs],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive integer`);
    }
  }
  if (options.concurrency > 64) {
    throw new Error("concurrency must not exceed 64");
  }
  if (options.retries > 10) {
    throw new Error("retries must not exceed 10");
  }
  if (options.timeoutMs > 300_000) {
    throw new Error("timeoutMs must not exceed 300000");
  }
  if (
    options.expectedApiCount !== undefined &&
    (!Number.isSafeInteger(options.expectedApiCount) ||
      options.expectedApiCount <= 0)
  ) {
    throw new Error("expectedApiCount must be a positive integer");
  }
  if (
    options.maxApis !== null &&
    (!Number.isSafeInteger(options.maxApis) || options.maxApis <= 0)
  ) {
    throw new Error("maxApis must be null or a positive integer");
  }
}

function assertBoundedMetadataText(
  value: unknown,
  label: string,
  maxBytes: number,
): asserts value is string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const byteLength = Buffer.byteLength(value, "utf8");
  if (byteLength > maxBytes) {
    throw new Error(`${label} exceeds ${maxBytes} UTF-8 bytes: ${byteLength}`);
  }
}

function validateMetadataRows(rows: readonly DataGoApiMetadataRow[]): void {
  const ids = new Set<string>();
  for (const row of rows) {
    assertBoundedMetadataText(
      row.title,
      `metadata title for ${row.apiId}`,
      MAX_METADATA_TITLE_BYTES,
    );
    assertBoundedMetadataText(
      row.description,
      `metadata description for ${row.apiId}`,
      MAX_METADATA_DESCRIPTION_BYTES,
    );
    assertBoundedMetadataText(
      row.providerCode,
      `metadata provider code for ${row.apiId}`,
      MAX_METADATA_PROVIDER_TEXT_BYTES,
    );
    assertBoundedMetadataText(
      row.providerName,
      `metadata provider name for ${row.apiId}`,
      MAX_METADATA_PROVIDER_TEXT_BYTES,
    );
    assertBoundedMetadataText(
      row.lastRunId,
      `metadata last run ID for ${row.apiId}`,
      MAX_METADATA_RUN_ID_BYTES,
    );
    if (!/^\d+$/.test(row.apiId)) {
      throw new Error(`metadata API ID must be numeric: ${row.apiId}`);
    }
    if (row.externalId !== `api:${row.apiId}`) {
      throw new Error(
        `metadata external ID mismatch for ${row.apiId}: ${row.externalId}`,
      );
    }
    const expectedUrl = dataGoApiPageUrl(row.apiId);
    if (row.landingUrl !== expectedUrl) {
      throw new Error(
        `metadata landing URL mismatch for ${row.apiId}: ${row.landingUrl}`,
      );
    }
    if (!/^[a-f0-9]{64}$/.test(row.payloadSha256)) {
      throw new Error(`metadata payload hash is invalid for ${row.apiId}`);
    }
    if (!row.lastRunId) {
      throw new Error(`metadata last_run_id is missing for ${row.apiId}`);
    }
    if (ids.has(row.apiId)) {
      throw new Error(`duplicate metadata API ID: ${row.apiId}`);
    }
    ids.add(row.apiId);
  }
}

export function dataGoApiPageUrl(apiId: string): string {
  if (!/^\d+$/.test(apiId)) throw new Error(`invalid data.go.kr API ID: ${apiId}`);
  return `https://www.data.go.kr/data/${apiId}/openapi.do`;
}

export function buildLegacyOperationRequest(
  row: DataGoApiMetadataRow,
  page: DataGoApiContractPage,
  operationSequence: string,
): DataGoHttpRequest {
  if (!/^\d+$/.test(operationSequence)) {
    throw new Error(`invalid operation sequence: ${operationSequence}`);
  }
  return {
    url: DATA_GO_LEGACY_OPERATION_URL,
    method: "POST",
    headers: {
      accept: "text/html, */*;q=0.1",
      "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
      referer: row.landingUrl,
      "x-requested-with": "XMLHttpRequest",
    },
    form: {
      oprtinSeqNo: operationSequence,
      publicDataDetailPk: page.publicDataDetailPk,
      publicDataPk: page.publicDataPk,
    },
  };
}

function pageRequest(row: DataGoApiMetadataRow): DataGoHttpRequest {
  return {
    url: row.landingUrl,
    method: "GET",
    headers: {
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
    },
    form: null,
  };
}

function externalSwaggerRequest(
  row: DataGoApiMetadataRow,
  page: DataGoApiContractPage,
): DataGoHttpRequest {
  if (!page.externalSwaggerUrl) {
    throw new Error(`external swagger URL is missing for ${row.apiId}`);
  }
  const parsed = new URL(page.externalSwaggerUrl);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`external swagger URL is not HTTP(S): ${page.externalSwaggerUrl}`);
  }
  return {
    url: page.externalSwaggerUrl,
    method: "GET",
    headers: {
      accept: "application/json,application/yaml,text/yaml;q=0.8,*/*;q=0.1",
      referer: row.landingUrl,
    },
    form: null,
  };
}

async function withTimeout<T>(
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchValidated<T>(
  context: {
    evidenceKind: DataGoEvidenceKind;
    apiId: string;
    apiType: string | null;
    operationSequence: string | null;
    request: DataGoHttpRequest;
  },
  options: DataGoApiCollectorOptions,
  dependencies: Required<
    Pick<DataGoApiCollectorDependencies, "httpClient" | "evidenceSink" | "sleep">
  >,
  validator: (response: DataGoHttpResponse) => ValidationResult<T>,
): Promise<ValidatedFetchResult<T>> {
  let lastResponse: DataGoHttpResponse | null = null;
  let lastResponseSha256: string | null = null;
  let lastError: string | null = null;
  for (let attempt = 1; attempt <= options.retries; attempt += 1) {
    try {
      const response = await withTimeout(options.timeoutMs, (signal) =>
        dependencies.httpClient(context.request, signal),
      );
      lastResponse = response;
      lastResponseSha256 = sha256(response.body);
      let validation: ValidationResult<T>;
      try {
        validation = validator(response);
      } catch (error) {
        validation = {
          ok: false,
          error: errorMessage(error),
          retryable: true,
        };
      }
      await dependencies.evidenceSink.write({
        evidenceKind: context.evidenceKind,
        apiId: context.apiId,
        apiType: context.apiType,
        operationSequence: context.operationSequence,
        request: context.request,
        attempt,
        response,
        responseSha256: lastResponseSha256,
        validationError: validation.ok ? null : validation.error,
        transportError: null,
      });
      if (validation.ok) {
        return {
          value: validation.value,
          response,
          responseSha256: lastResponseSha256,
          error: null,
        };
      }
      lastError = validation.error;
      if (!validation.retryable || attempt === options.retries) break;
    } catch (error) {
      if (
        isDataGoResourceBudgetExceededError(error) ||
        error instanceof DataGoEvidencePersistenceError
      ) {
        throw error;
      }
      lastError = errorMessage(error);
      await dependencies.evidenceSink.write({
        evidenceKind: context.evidenceKind,
        apiId: context.apiId,
        apiType: context.apiType,
        operationSequence: context.operationSequence,
        request: context.request,
        attempt,
        response: null,
        responseSha256: null,
        validationError: null,
        transportError: lastError,
      });
      if (attempt === options.retries) break;
    }
    await dependencies.sleep(Math.min(4_000, 250 * 2 ** (attempt - 1)));
  }
  return {
    value: null,
    response: lastResponse,
    responseSha256: lastResponseSha256,
    error: lastError ?? "request failed without a diagnostic",
  };
}

async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  let failure: unknown = null;
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, values.length || 1)) },
    async () => {
      while (true) {
        if (failure !== null) return;
        const index = cursor;
        cursor += 1;
        if (index >= values.length) return;
        try {
          results[index] = await operation(values[index] as T, index);
        } catch (error) {
          failure = error;
          return;
        }
      }
    },
  );
  await Promise.all(workers);
  if (failure !== null) throw failure;
  return results;
}

function parentReference(row: DataGoApiMetadataRow): Record<string, unknown> {
  return {
    parent_source_id: DATA_GO_API_METADATA_SOURCE_ID,
    parent_external_id: row.externalId,
    parent_record_type: DATA_GO_API_METADATA_RECORD_TYPE,
  };
}

function baseRecord(
  row: DataGoApiMetadataRow,
  values: Pick<
    DataGoApiContractInventoryRecord,
    | "externalId"
    | "recordType"
    | "title"
    | "description"
    | "classification"
    | "payload"
    | "checklistStatus"
  >,
): DataGoApiContractInventoryRecord {
  return {
    ...values,
    providerCode: row.providerCode,
    providerName: row.providerName,
    landingUrl: row.landingUrl,
    payload: {
      ...parentReference(row),
      ...values.payload,
    },
  };
}

function blockerResult(
  row: DataGoApiMetadataRow,
  values: {
    kind: "WITHDRAWN" | "UPSTREAM_MISSING";
    reason: string;
    blockingForComplete: boolean;
    discoveredMode: DataGoApiContractMode | null;
    pageHttpStatus: number | null;
    pageSha256: string | null;
    publicDataDetailPk: string | null;
    apiType?: string | null;
    discoveredOperationCount?: number;
    parsedOperationCount?: number;
    completeOperationCount?: number;
    externalSwaggerSha256?: string | null;
    requestFieldCount?: number;
    responseFieldCount?: number;
    protocols?: DataGoTransportProtocol[];
    authenticationVariables?: DataGoApiItemSummary["authenticationVariables"];
    partialOperationRecords?: DataGoApiContractInventoryRecord[];
    catalogMetadataUrl?: string | null;
  },
): DataGoApiItemResult {
  const blocker: DataGoApiBlocker = {
    apiId: row.apiId,
    kind: values.kind,
    reason: values.reason,
    blockingForComplete: values.blockingForComplete,
    discoveredMode: values.discoveredMode,
    ...(values.catalogMetadataUrl
      ? { catalogMetadataUrl: values.catalogMetadataUrl }
      : {}),
  };
  const blockerRecord = baseRecord(row, {
    externalId: `api:${row.apiId}:blocker`,
    recordType: "DATA_GO_KR_API_CONTRACT_BLOCKER",
    title: `${row.title} — ${values.kind}`,
    description: values.reason,
    classification: `공공데이터포털 API 상세 계약 > ${values.kind}`,
    checklistStatus:
      values.kind === "WITHDRAWN" ? "WITHDRAWN_CONFIRMED" : "BLOCKED_UPSTREAM",
    payload: {
      hierarchy_level: "API_CONTRACT_BLOCKER",
      api_id: row.apiId,
      state: values.kind,
      reason: values.reason,
      blocking_for_complete: values.blockingForComplete,
      discovered_mode: values.discoveredMode,
      page_http_status: values.pageHttpStatus,
      public_data_detail_pk: values.publicDataDetailPk,
      api_type: values.apiType ?? null,
      ...(values.catalogMetadataUrl
        ? { catalog_metadata_url: values.catalogMetadataUrl }
        : {}),
      terminal_state: values.kind === "WITHDRAWN",
    },
  });
  const records = [blockerRecord, ...(values.partialOperationRecords ?? [])];
  return {
    records,
    summary: {
      apiId: row.apiId,
      apiType: values.apiType ?? null,
      state: values.kind,
      discoveredMode: values.discoveredMode,
      terminalComplete: values.kind === "WITHDRAWN",
      pageHttpStatus: values.pageHttpStatus,
      pageSha256: values.pageSha256,
      publicDataDetailPk: values.publicDataDetailPk,
      outboundLinkUrl: null,
      externalSwaggerSha256: values.externalSwaggerSha256 ?? null,
      discoveredOperationCount: values.discoveredOperationCount ?? 0,
      parsedOperationCount: values.parsedOperationCount ?? 0,
      completeOperationCount: values.completeOperationCount ?? 0,
      requestFieldCount: values.requestFieldCount ?? 0,
      responseFieldCount: values.responseFieldCount ?? 0,
      protocols: values.protocols ?? [],
      authenticationVariables: values.authenticationVariables ?? [],
      blocker,
      recordCount: records.length,
    },
  };
}

function authenticationSummary(
  variables: readonly DataGoAuthenticationVariable[],
): DataGoApiItemSummary["authenticationVariables"] {
  const values = new Map<string, DataGoApiItemSummary["authenticationVariables"][number]>();
  for (const variable of variables) {
    values.set(`${variable.location}\0${variable.name}\0${variable.source}`, {
      name: variable.name,
      location: variable.location,
      source: variable.source,
    });
  }
  return [...values.values()].sort(
    (left, right) =>
      left.location.localeCompare(right.location) || left.name.localeCompare(right.name),
  );
}

function legacyOperationRecord(
  row: DataGoApiMetadataRow,
  contract: DataGoLegacyOperationContract,
  context: "CANONICAL" | "PARTIAL_API_EVIDENCE" = "CANONICAL",
): DataGoApiContractInventoryRecord {
  const partialApiEvidence = context === "PARTIAL_API_EVIDENCE";
  return baseRecord(row, {
    externalId: partialApiEvidence
      ? `api:${row.apiId}:partial:legacy:${contract.sequence}`
      : `api:${row.apiId}:legacy:${contract.sequence}`,
    recordType: "DATA_GO_KR_API_OPERATION",
    title: `${row.title} — ${contract.title}`,
    description: contract.description,
    classification: "공공데이터포털 API 상세 계약 > LEGACY operation",
    checklistStatus:
      contract.complete && !partialApiEvidence ? "SPEC_READY" : "BLOCKED_UPSTREAM",
    payload: {
      hierarchy_level: "API_OPERATION",
      api_id: row.apiId,
      contract_mode: "LEGACY_OPERATION_FRAGMENTS",
      contract_complete: contract.complete,
      api_contract_terminal: !partialApiEvidence,
      preservation_mode: partialApiEvidence ? "PARTIAL_API_EVIDENCE" : null,
      operation_sequence: contract.sequence,
      operation_title: contract.title,
      http_method: contract.httpMethod,
      endpoint_templates: contract.endpointTemplates,
      request_urls: contract.requestUrls,
      service_urls: contract.serviceUrls,
      protocols: contract.protocols,
      authentication: contract.authentication,
      approval_procedure: contract.approvalProcedure,
      traffic_policy: contract.trafficPolicy,
      request_fields: contract.requestParameters,
      response_fields: contract.responseElements,
      request_field_availability: contract.requestFieldAvailability,
      response_field_availability: contract.responseFieldAvailability,
      contract_sha256: contract.contractSha256,
    },
  });
}

function swaggerOperationIdentity(
  apiId: string,
  operation: Pick<DataGoSwaggerOperationContract, "method" | "path">,
): string {
  const pathHash = sha256(`${operation.method}\0${operation.path}`).slice(0, 20);
  return `api:${apiId}:swagger:${operation.method.toLowerCase()}:${pathHash}`;
}

function directSwaggerOperationRecord(
  row: DataGoApiMetadataRow,
  mode: "INLINE_SWAGGER" | "EXTERNAL_SWAGGER",
  operation: DirectSwaggerOperationObservation,
): DataGoApiContractInventoryRecord {
  const normalIdentity = swaggerOperationIdentity(row.apiId, operation);
  return baseRecord(row, {
    externalId: normalIdentity.replace(
      `api:${row.apiId}:swagger:`,
      `api:${row.apiId}:partial:swagger:`,
    ),
    recordType: "DATA_GO_KR_API_OPERATION",
    title: `${row.title} — ${operation.summary ?? operation.operation_id ?? `${operation.method} ${operation.path}`}`,
    description: operation.description ?? "",
    classification: `공공데이터포털 API 상세 계약 > ${mode} direct partial operation`,
    checklistStatus: "BLOCKED_UPSTREAM",
    payload: {
      hierarchy_level: "API_OPERATION",
      api_id: row.apiId,
      contract_mode: mode,
      contract_complete: false,
      api_contract_terminal: false,
      preservation_mode: "DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION",
      spec_version: operation.spec_version,
      method: operation.method,
      path: operation.path,
      operation_id: operation.operation_id,
      summary: operation.summary,
      path_item_parameters_raw: operation.path_item_parameters_raw,
      parameters_raw: operation.parameters_raw,
      request_body_raw: operation.request_body_raw,
      responses_raw: operation.responses_raw,
      response_status_codes: operation.response_status_codes,
      swagger_document_sha256: operation.document_sha256,
      swagger_document_hash_basis: operation.document_hash_basis,
      strict_normalization_error: operation.normalization_error,
      preservation_diagnostics: operation.diagnostics,
      preserved_references: operation.preserved_references,
    },
  });
}

function preserveDirectSwaggerFailure(
  row: DataGoApiMetadataRow,
  pageFetch: ValidatedFetchResult<PageValidationValue>,
  page: DataGoApiContractPage,
  mode: "INLINE_SWAGGER" | "EXTERNAL_SWAGGER",
  document: Record<string, unknown> | null,
  strictError: string,
  options: {
    documentSource?: string | Uint8Array;
    externalDocumentSha256?: string | null;
  } = {},
): DataGoApiItemResult {
  let partialOperationRecords: DataGoApiContractInventoryRecord[] = [];
  let discoveredOperationCount = 0;
  let preservationFailure: string | null = null;
  if (document !== null) {
    try {
      const partial = extractDirectSwaggerOperations(document, {
        normalizationError: strictError,
        ...(options.documentSource === undefined
          ? {}
          : { documentSource: options.documentSource }),
      });
      discoveredOperationCount = partial.operations.length;
      if (partial.operations.length > MAX_PARTIAL_OPERATION_RECORDS) {
        throw new Error(
          `DIRECT_PARTIAL_OPERATION_RECORD_LIMIT_EXCEEDED:${partial.operations.length}/${MAX_PARTIAL_OPERATION_RECORDS}`,
        );
      }
      let recordBytes = 0;
      const records: DataGoApiContractInventoryRecord[] = [];
      for (const operation of partial.operations) {
        const record = directSwaggerOperationRecord(row, mode, operation);
        recordBytes += Buffer.byteLength(canonicalJson(record), "utf8");
        if (recordBytes > MAX_PARTIAL_OPERATION_RECORD_BYTES) {
          throw new Error(
            `DIRECT_PARTIAL_OPERATION_RECORD_BYTE_LIMIT_EXCEEDED:${recordBytes}/${MAX_PARTIAL_OPERATION_RECORD_BYTES}`,
          );
        }
        records.push(record);
      }
      partialOperationRecords = records;
    } catch (error) {
      preservationFailure = errorMessage(error);
    }
  }
  const reasonPrefix =
    mode === "INLINE_SWAGGER"
      ? "INLINE_SWAGGER_PARSE_FAILED"
      : "EXTERNAL_SWAGGER_PARSE_FAILED";
  const reason = `${reasonPrefix}:${strictError}${
    preservationFailure === null
      ? ""
      : `:DIRECT_OPERATION_PRESERVATION_FAILED:${preservationFailure}`
  }`;
  return blockerResult(row, {
    kind: "UPSTREAM_MISSING",
    reason,
    blockingForComplete: true,
    discoveredMode: mode,
    pageHttpStatus: pageFetch.response?.status ?? null,
    pageSha256: pageFetch.responseSha256,
    publicDataDetailPk: page.publicDataDetailPk,
    apiType: page.apiType,
    externalSwaggerSha256: options.externalDocumentSha256 ?? null,
    discoveredOperationCount,
    parsedOperationCount: 0,
    completeOperationCount: 0,
    partialOperationRecords,
  });
}

function swaggerOperationRecord(
  row: DataGoApiMetadataRow,
  mode: "INLINE_SWAGGER" | "EXTERNAL_SWAGGER",
  operation: DataGoSwaggerOperationContract,
): DataGoApiContractInventoryRecord {
  return baseRecord(row, {
    externalId: swaggerOperationIdentity(row.apiId, operation),
    recordType: "DATA_GO_KR_API_OPERATION",
    title: `${row.title} — ${operation.summary ?? operation.operationId ?? `${operation.method} ${operation.path}`}`,
    description: operation.description ?? "",
    classification: `공공데이터포털 API 상세 계약 > ${mode} operation`,
    checklistStatus: "SPEC_READY",
    payload: {
      hierarchy_level: "API_OPERATION",
      api_id: row.apiId,
      contract_mode: mode,
      contract_complete: true,
      api_contract_terminal: true,
      spec_version: operation.specVersion,
      method: operation.method,
      path: operation.path,
      operation_id: operation.operationId,
      endpoint_templates: operation.endpointTemplates,
      protocols: operation.protocols,
      authentication: operation.authentication,
      parameters_raw: operation.parameters,
      request_body_raw: operation.requestBody,
      request_fields: operation.requestFields,
      responses_raw: operation.responses,
      response_fields: operation.responseFields,
      response_status_codes: operation.responseStatusCodes,
      produces: operation.produces,
      deprecated: operation.deprecated,
      normalized_contract_sha256: sha256(canonicalJson(operation)),
    },
  });
}

function swaggerResult(
  row: DataGoApiMetadataRow,
  pageFetch: ValidatedFetchResult<PageValidationValue>,
  page: DataGoApiContractPage,
  mode: "INLINE_SWAGGER" | "EXTERNAL_SWAGGER",
  document: Record<string, unknown>,
  operations: DataGoSwaggerOperationContract[],
  externalDocumentSha256: string | null,
): DataGoApiItemResult {
  const operationRecords = operations.map((operation) =>
    swaggerOperationRecord(row, mode, operation),
  );
  const protocols = [
    ...new Set(operations.flatMap((operation) => operation.protocols)),
  ].sort();
  const authenticationVariables = authenticationSummary(
    operations.flatMap((operation) => operation.authentication.variables),
  );
  const root = baseRecord(row, {
    externalId: `api:${row.apiId}:contract`,
    recordType: "DATA_GO_KR_API_CONTRACT",
    title: row.title,
    description: row.description,
    classification: `공공데이터포털 API 상세 계약 > ${mode}`,
    checklistStatus: "SPEC_READY",
    payload: {
      hierarchy_level: "API_CONTRACT",
      api_id: row.apiId,
      public_data_detail_pk: page.publicDataDetailPk,
      api_type: page.apiType,
      contract_mode: mode,
      external_swagger_url: page.externalSwaggerUrl,
      swagger_document_sha256: sha256(canonicalJson(document)),
      operation_count: operations.length,
      terminal_state: true,
    },
  });
  const records = [root, ...operationRecords];
  return {
    records,
    summary: {
      apiId: row.apiId,
      apiType: page.apiType,
      state: mode,
      discoveredMode: mode,
      terminalComplete: true,
      pageHttpStatus: pageFetch.response?.status ?? null,
      pageSha256: pageFetch.responseSha256,
      publicDataDetailPk: page.publicDataDetailPk,
      outboundLinkUrl: null,
      externalSwaggerSha256: externalDocumentSha256,
      discoveredOperationCount: operations.length,
      parsedOperationCount: operations.length,
      completeOperationCount: operations.length,
      requestFieldCount: operations.reduce(
        (sum, operation) => sum + operation.requestFields.length,
        0,
      ),
      responseFieldCount: operations.reduce(
        (sum, operation) => sum + operation.responseFields.length,
        0,
      ),
      protocols,
      authenticationVariables,
      blocker: null,
      recordCount: records.length,
    },
  };
}

async function collectOneApi(
  row: DataGoApiMetadataRow,
  options: DataGoApiCollectorOptions,
  dependencies: Required<
    Pick<DataGoApiCollectorDependencies, "httpClient" | "evidenceSink" | "sleep">
  >,
): Promise<DataGoApiItemResult> {
  const pageFetch = await fetchValidated(
    {
      evidenceKind: "OPENAPI_PAGE",
      apiId: row.apiId,
      apiType: null,
      operationSequence: null,
      request: pageRequest(row),
    },
    options,
    dependencies,
    (response): ValidationResult<PageValidationValue> => {
      const availability = classifyDataGoApiPageAvailability(
        response.status,
        response.body,
      );
      if (availability.state === "WITHDRAWN") {
        return {
          ok: false,
          error: `ACTIVE_PARENT_WITHDRAWN_DETAIL:${availability.reason}`,
          // The exact metadata parent still declares this API active. Treat a
          // tombstone detail page as a retryable source contradiction, never
          // as proof that an old canonical contract may be deactivated.
          retryable: true,
        };
      }
      if (availability.state === "UPSTREAM_MISSING") {
        return {
          ok: false,
          error: availability.reason,
          retryable: availability.retryable,
        };
      }
      return {
        ok: true,
        value: {
          withdrawnReason: null,
          page: parseDataGoApiContractPage(response.body, row.apiId),
        },
      };
    },
  );
  if (!pageFetch.value) {
    return blockerResult(row, {
      kind: "UPSTREAM_MISSING",
      reason: pageFetch.error ?? "OPENAPI_PAGE_UNAVAILABLE",
      blockingForComplete: true,
      discoveredMode: null,
      pageHttpStatus: pageFetch.response?.status ?? null,
      pageSha256: pageFetch.responseSha256,
      publicDataDetailPk: null,
      apiType: null,
    });
  }
  if (pageFetch.value.withdrawnReason) {
    return blockerResult(row, {
      kind: "WITHDRAWN",
      reason: pageFetch.value.withdrawnReason,
      blockingForComplete: false,
      discoveredMode: null,
      pageHttpStatus: pageFetch.response?.status ?? null,
      pageSha256: pageFetch.responseSha256,
      publicDataDetailPk: null,
      apiType: null,
    });
  }
  const page = pageFetch.value.page;
  if (!page) {
    throw new Error(`available page parser returned no page for ${row.apiId}`);
  }

  if (page.contractMode === "LINK") {
    const outbound = page.outboundLinkUrl;
    if (!outbound) {
      return blockerResult(row, {
        kind: "UPSTREAM_MISSING",
        reason: "LINK_OUTBOUND_URL_MISSING",
        blockingForComplete: true,
        discoveredMode: "LINK",
        pageHttpStatus: pageFetch.response?.status ?? null,
        pageSha256: pageFetch.responseSha256,
        publicDataDetailPk: page.publicDataDetailPk,
        apiType: page.apiType,
      });
    }
    const protocol = outbound.startsWith("https://") ? "HTTPS" : "HTTP";
    const record = baseRecord(row, {
      externalId: `api:${row.apiId}:link`,
      recordType: "DATA_GO_KR_API_LINK",
      title: row.title,
      description: row.description,
      classification: "공공데이터포털 API 상세 계약 > LINK",
      checklistStatus: "ACCESS_EVIDENCE_READY",
      payload: {
        hierarchy_level: "API_LINK",
        api_id: row.apiId,
        public_data_detail_pk: page.publicDataDetailPk,
        api_type: page.apiType,
        contract_mode: "LINK",
        official_outbound_url: outbound,
        protocols: [protocol],
        terminal_state: true,
      },
    });
    return {
      records: [record],
      summary: {
        apiId: row.apiId,
        apiType: page.apiType,
        state: "LINK",
        discoveredMode: "LINK",
        terminalComplete: true,
        pageHttpStatus: pageFetch.response?.status ?? null,
        pageSha256: pageFetch.responseSha256,
        publicDataDetailPk: page.publicDataDetailPk,
        outboundLinkUrl: outbound,
        externalSwaggerSha256: null,
        discoveredOperationCount: 0,
        parsedOperationCount: 0,
        completeOperationCount: 0,
        requestFieldCount: 0,
        responseFieldCount: 0,
        protocols: [protocol],
        authenticationVariables: [],
        blocker: null,
        recordCount: 1,
      },
    };
  }

  if (page.contractMode === "LEGACY_OPERATION_FRAGMENTS") {
    const contracts: DataGoLegacyOperationContract[] = [];
    const operationRecords: DataGoApiContractInventoryRecord[] = [];
    const errors: string[] = [];
    for (const operation of page.operationIndex) {
      const operationFetch = await fetchValidated(
        {
          evidenceKind: "LEGACY_OPERATION_FRAGMENT",
          apiId: row.apiId,
          apiType: page.apiType,
          operationSequence: operation.sequence,
          request: buildLegacyOperationRequest(row, page, operation.sequence),
        },
        options,
        dependencies,
        (response): ValidationResult<DataGoLegacyOperationContract> => {
          if (response.status < 200 || response.status >= 300) {
            return {
              ok: false,
              error: `HTTP_${response.status}`,
              retryable:
                response.status === 408 ||
                response.status === 425 ||
                response.status === 429 ||
                response.status >= 500,
            };
          }
          const contract = parseDataGoLegacyOperationContract(response.body, {
            apiId: row.apiId,
            sequence: operation.sequence,
            title: operation.title,
          });
          // Parsing and contract completeness are separate invariants. A
          // structurally parsed legacy operation may still lack an absolute
          // endpoint or field table in the portal. Preserve that evidence and
          // let the aggregate blocker describe the incomplete contract instead
          // of retrying an already parsed response and discarding its fields.
          return { ok: true, value: contract };
        },
      );
      if (!operationFetch.value) {
        errors.push(
          `${operation.sequence}:${operationFetch.error ?? "OPERATION_UNAVAILABLE"}`,
        );
        continue;
      }
      contracts.push(operationFetch.value);
      operationRecords.push(legacyOperationRecord(row, operationFetch.value));
      if (!operationFetch.value.complete) {
        errors.push(`${operation.sequence}:LEGACY_OPERATION_CONTRACT_INCOMPLETE`);
      }
    }
    const completeContracts = contracts.filter((contract) => contract.complete);
    const protocols = [
      ...new Set(contracts.flatMap((contract) => contract.protocols)),
    ].sort();
    const authenticationVariables = authenticationSummary(
      contracts.flatMap((contract) => contract.authentication.variables),
    );
    const requestFieldCount = contracts.reduce(
      (sum, contract) => sum + contract.requestParameters.length,
      0,
    );
    const responseFieldCount = contracts.reduce(
      (sum, contract) => sum + contract.responseElements.length,
      0,
    );
    if (errors.length > 0 || contracts.length !== page.operationIndex.length) {
      return blockerResult(row, {
        kind: "UPSTREAM_MISSING",
        reason: `LEGACY_OPERATION_FAILURES:${errors.join("|")}`,
        blockingForComplete: true,
        discoveredMode: "LEGACY_OPERATION_FRAGMENTS",
        pageHttpStatus: pageFetch.response?.status ?? null,
        pageSha256: pageFetch.responseSha256,
        publicDataDetailPk: page.publicDataDetailPk,
        apiType: page.apiType,
        discoveredOperationCount: page.operationIndex.length,
        parsedOperationCount: contracts.length,
        completeOperationCount: completeContracts.length,
        requestFieldCount,
        responseFieldCount,
        protocols,
        authenticationVariables,
        partialOperationRecords: contracts.map((contract) =>
          legacyOperationRecord(row, contract, "PARTIAL_API_EVIDENCE"),
        ),
      });
    }
    const root = baseRecord(row, {
      externalId: `api:${row.apiId}:contract`,
      recordType: "DATA_GO_KR_API_CONTRACT",
      title: row.title,
      description: row.description,
      classification:
        "공공데이터포털 API 상세 계약 > LEGACY_OPERATION_FRAGMENTS",
      checklistStatus: "SPEC_READY",
      payload: {
        hierarchy_level: "API_CONTRACT",
        api_id: row.apiId,
        public_data_detail_pk: page.publicDataDetailPk,
        api_type: page.apiType,
        contract_mode: "LEGACY_OPERATION_FRAGMENTS",
        operation_sequences: page.operationIndex.map((operation) => operation.sequence),
        operation_count: contracts.length,
        operation_contract_sha256: contracts.map(
          (contract) => contract.contractSha256,
        ),
        terminal_state: true,
      },
    });
    const records = [root, ...operationRecords];
    return {
      records,
      summary: {
        apiId: row.apiId,
        apiType: page.apiType,
        state: "LEGACY_OPERATION_FRAGMENTS",
        discoveredMode: "LEGACY_OPERATION_FRAGMENTS",
        terminalComplete: true,
        pageHttpStatus: pageFetch.response?.status ?? null,
        pageSha256: pageFetch.responseSha256,
        publicDataDetailPk: page.publicDataDetailPk,
        outboundLinkUrl: null,
        externalSwaggerSha256: null,
        discoveredOperationCount: contracts.length,
        parsedOperationCount: contracts.length,
        completeOperationCount: completeContracts.length,
        requestFieldCount,
        responseFieldCount,
        protocols,
        authenticationVariables,
        blocker: null,
        recordCount: records.length,
      },
    };
  }

  if (page.contractMode === "INLINE_SWAGGER") {
    const document = page.inlineSwagger;
    try {
      if (!document) throw new Error("INLINE_SWAGGER_DOCUMENT_MISSING");
      if (
        document.paths !== null &&
        typeof document.paths === "object" &&
        !Array.isArray(document.paths) &&
        Object.keys(document.paths).length === 0
      ) {
        throw new Error("INLINE_SWAGGER_HAS_NO_OPERATIONS");
      }
      const operations = normalizeSwaggerOperations(document, {
        documentUrl: pageFetch.response?.url ?? row.landingUrl,
      });
      if (operations.length === 0) {
        throw new Error("INLINE_SWAGGER_HAS_NO_OPERATIONS");
      }
      return swaggerResult(
        row,
        pageFetch,
        page,
        "INLINE_SWAGGER",
        document,
        operations,
        null,
      );
    } catch (error) {
      return preserveDirectSwaggerFailure(
        row,
        pageFetch,
        page,
        "INLINE_SWAGGER",
        document,
        errorMessage(error),
      );
    }
  }

  if (page.contractMode === "EXTERNAL_SWAGGER") {
    const externalFetch = await fetchValidated(
      {
        evidenceKind: "EXTERNAL_SWAGGER",
        apiId: row.apiId,
        apiType: page.apiType,
        operationSequence: null,
        request: externalSwaggerRequest(row, page),
      },
      options,
      dependencies,
      (response): ValidationResult<ExternalSwaggerValue> => {
        if (response.status < 200 || response.status >= 300) {
          return {
            ok: false,
            error: `HTTP_${response.status}`,
            retryable:
              response.status === 408 ||
              response.status === 425 ||
              response.status === 429 ||
              response.status >= 500,
          };
        }
        let document: Record<string, unknown>;
        try {
          document = parseDataGoSwaggerDocument(
            response.body,
            response.contentType,
          );
        } catch (error) {
          return {
            ok: false,
            error: `EXTERNAL_SWAGGER_DOCUMENT_PARSE_FAILED:${errorMessage(error)}`,
            retryable: true,
          };
        }
        // A syntactically decoded document is durable evidence. Strict
        // normalization happens once after this fetch so a deterministic
        // schema/ref failure cannot be paired with a later retry's transport
        // error or trigger four identical downloads.
        return { ok: true, value: { document } };
      },
    );
    if (!externalFetch.value) {
      return preserveDirectSwaggerFailure(
        row,
        pageFetch,
        page,
        "EXTERNAL_SWAGGER",
        null,
        externalFetch.error ?? "EXTERNAL_SWAGGER_UNAVAILABLE",
        {
          externalDocumentSha256: externalFetch.responseSha256,
        },
      );
    }
    try {
      const document = externalFetch.value.document;
      if (
        document.paths !== null &&
        typeof document.paths === "object" &&
        !Array.isArray(document.paths) &&
        Object.keys(document.paths).length === 0
      ) {
        throw new Error("EXTERNAL_SWAGGER_HAS_NO_OPERATIONS");
      }
      const operations = normalizeSwaggerOperations(document, {
        documentUrl: externalFetch.response?.url,
      });
      if (operations.length === 0) {
        throw new Error("EXTERNAL_SWAGGER_HAS_NO_OPERATIONS");
      }
      return swaggerResult(
        row,
        pageFetch,
        page,
        "EXTERNAL_SWAGGER",
        document,
        operations,
        externalFetch.responseSha256,
      );
    } catch (error) {
      return preserveDirectSwaggerFailure(
        row,
        pageFetch,
        page,
        "EXTERNAL_SWAGGER",
        externalFetch.value.document,
        errorMessage(error),
        {
          ...(externalFetch.response === null
            ? {}
            : { documentSource: externalFetch.response.body }),
          externalDocumentSha256: externalFetch.responseSha256,
        },
      );
    }
  }

  const noContractReason = page.temporaryServiceSuspension
    ? "SERVICE_TEMPORARILY_SUSPENDED_NO_OPERATION_CONTRACT"
    : page.catalogMetadataUrl
      ? "CATALOG_METADATA_ONLY_NO_API_CONTRACT"
      : "UNCLASSIFIED_CONTRACT_PAGE";
  return blockerResult(row, {
    kind: "UPSTREAM_MISSING",
    reason: noContractReason,
    blockingForComplete: true,
    discoveredMode: "UNKNOWN",
    pageHttpStatus: pageFetch.response?.status ?? null,
    pageSha256: pageFetch.responseSha256,
    publicDataDetailPk: page.publicDataDetailPk,
    apiType: page.apiType,
    catalogMetadataUrl: page.catalogMetadataUrl,
  });
}

function emptyStateCounts(): Record<DataGoApiTerminalState, number> {
  return {
    LEGACY_OPERATION_FRAGMENTS: 0,
    INLINE_SWAGGER: 0,
    EXTERNAL_SWAGGER: 0,
    LINK: 0,
    WITHDRAWN: 0,
    UPSTREAM_MISSING: 0,
  };
}

export async function collectDataGoApiContracts(
  metadataRows: readonly DataGoApiMetadataRow[],
  options: DataGoApiCollectorOptions,
  dependencies: DataGoApiCollectorDependencies,
): Promise<DataGoApiCollectorResult> {
  validateOptions(options);
  validateMetadataRows(metadataRows);
  const expectedApiCount = options.expectedApiCount ?? DATA_GO_API_EXPECTED_TOTAL;
  const sortedRows = [...metadataRows].sort((left, right) =>
    left.apiId.localeCompare(right.apiId, "en", { numeric: true }),
  );
  const selectedRows =
    options.maxApis === null
      ? sortedRows
      : sortedRows.slice(0, options.maxApis);
  const openapiResponseIds = new Set<string>();
  const retainedRecords: DataGoApiContractInventoryRecord[] = [];
  const sleep = dependencies.sleep ??
    ((milliseconds: number) =>
      new Promise<void>((resolvePromise) => setTimeout(resolvePromise, milliseconds)));
  const wrappedEvidenceSink: DataGoEvidenceSink = {
    write: async (evidence) => {
      if (
        evidence.evidenceKind === "OPENAPI_PAGE" &&
        evidence.response !== null
      ) {
        openapiResponseIds.add(evidence.apiId);
      }
      try {
        await dependencies.evidenceSink.write(evidence);
      } catch (error) {
        if (isDataGoResourceBudgetExceededError(error)) throw error;
        throw new DataGoEvidencePersistenceError(error);
      }
    },
  };
  const runtimeDependencies = {
    httpClient: dependencies.httpClient,
    evidenceSink: wrappedEvidenceSink,
    sleep,
  };
  const summaries = await mapConcurrent(
    selectedRows,
    options.concurrency,
    async (row) => {
      const result = await collectOneApi(row, options, runtimeDependencies);
      await dependencies.onApiResult?.(result);
      if (dependencies.retainRecords !== false) {
        retainedRecords.push(...result.records);
      }
      return result.summary;
    },
  );
  summaries.sort((left, right) =>
    left.apiId.localeCompare(right.apiId, "en", { numeric: true }),
  );

  const stateCounts = emptyStateCounts();
  const protocolCounts: Record<DataGoTransportProtocol, number> = {
    HTTP: 0,
    HTTPS: 0,
  };
  const authenticationLocationCounts: Record<string, number> = {};
  for (const summary of summaries) {
    stateCounts[summary.state] += 1;
    for (const protocol of summary.protocols) protocolCounts[protocol] += 1;
    for (const variable of summary.authenticationVariables) {
      authenticationLocationCounts[variable.location] =
        (authenticationLocationCounts[variable.location] ?? 0) + 1;
    }
  }
  const blockers = summaries
    .map((summary) => summary.blocker)
    .filter((blocker): blocker is DataGoApiBlocker => blocker !== null);
  const terminalApiCount = summaries.filter(
    (summary) => summary.terminalComplete,
  ).length;
  const discoveredOperationCount = summaries.reduce(
    (sum, summary) => sum + summary.discoveredOperationCount,
    0,
  );
  const parsedOperationCount = summaries.reduce(
    (sum, summary) => sum + summary.parsedOperationCount,
    0,
  );
  const completeOperationCount = summaries.reduce(
    (sum, summary) => sum + summary.completeOperationCount,
    0,
  );
  const metadataIdsUnique = new Set(metadataRows.map((row) => row.apiId)).size ===
    metadataRows.length;
  const metadataIdsExact =
    metadataIdsUnique && metadataRows.length === expectedApiCount;
  const partialReasons = [
    !metadataIdsExact
      ? `METADATA_API_ID_RECONCILIATION_FAILED:${metadataRows.length}/${expectedApiCount}`
      : null,
    selectedRows.length !== metadataRows.length
      ? `MAX_APIS_CAP_APPLIED:${selectedRows.length}/${metadataRows.length}`
      : null,
    selectedRows.length !== expectedApiCount
      ? `FULL_PAGE_TARGET_NOT_SELECTED:${selectedRows.length}/${expectedApiCount}`
      : null,
    openapiResponseIds.size !== selectedRows.length
      ? `RAW_OPENAPI_PAGE_RESPONSE_COVERAGE_MISMATCH:${openapiResponseIds.size}/${selectedRows.length}`
      : null,
    terminalApiCount !== selectedRows.length
      ? `TERMINAL_API_STATE_COVERAGE_MISMATCH:${terminalApiCount}/${selectedRows.length}`
      : null,
    parsedOperationCount !== discoveredOperationCount
      ? `OPERATION_PARSE_RECONCILIATION_FAILED:${parsedOperationCount}/${discoveredOperationCount}`
      : null,
    completeOperationCount !== parsedOperationCount
      ? `OPERATION_CONTRACT_COMPLETENESS_FAILED:${completeOperationCount}/${parsedOperationCount}`
      : null,
    blockers.some((blocker) => blocker.blockingForComplete)
      ? `BLOCKING_UPSTREAM_RECORDS:${blockers.filter((blocker) => blocker.blockingForComplete).length}`
      : null,
  ].filter((value): value is string => value !== null);
  return {
    items: summaries,
    records: retainedRecords.sort(
      (left, right) =>
        left.recordType.localeCompare(right.recordType) ||
        left.externalId.localeCompare(right.externalId),
    ),
    audit: {
      status: partialReasons.length === 0 ? "COMPLETE" : "PARTIAL",
      expectedApiCount,
      metadataApiCount: metadataRows.length,
      metadataIdsUnique,
      metadataIdsExact,
      selectedApiCount: selectedRows.length,
      rawOpenapiPageResponseCount: openapiResponseIds.size,
      terminalApiCount,
      stateCounts,
      discoveredOperationCount,
      parsedOperationCount,
      completeOperationCount,
      requestFieldCount: summaries.reduce(
        (sum, summary) => sum + summary.requestFieldCount,
        0,
      ),
      responseFieldCount: summaries.reduce(
        (sum, summary) => sum + summary.responseFieldCount,
        0,
      ),
      protocolCounts,
      authenticationLocationCounts,
      blockers,
      partialReasons,
    },
  };
}
