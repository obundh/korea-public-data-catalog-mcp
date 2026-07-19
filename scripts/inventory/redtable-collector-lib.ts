import { createHash } from "node:crypto";

import { load } from "cheerio";
import {
  fetch as undiciFetch,
  Headers,
  type Dispatcher,
  type Response,
} from "undici";

import {
  assertPublicDataGoContractTarget,
  createPinnedDataGoDispatcher,
  defaultDataGoHostResolver,
  type DataGoHostResolver,
} from "./data-go-http-security.js";
import {
  REDTABLE_EXPECTED_TOTAL_OPERATIONS,
  REDTABLE_PORTAL_CONTRACTS,
  REDTABLE_REQUEST_FIELDS,
  type RedtableExpectedOperation,
  type RedtablePortalContract,
  type RedtableSourceId,
} from "./redtable-static-contracts.js";

const COLLECTOR_VERSION = "redtable-static-metadata-v1" as const;
const PARSER_VERSION = "redtable-landing-strict-v1" as const;
const MAX_LANDING_BYTES = 512 * 1024;
const MAX_DOCUMENTATION_BYTES = 8 * 1024 * 1024;
const MAX_RUN_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SECRET_QUERY_NAMES = new Set([
  "apikey",
  "api_key",
  "authorization",
  "key",
  "servicekey",
  "token",
]);
const SECRET_HEADER_NAMES = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-api-key",
]);

export type RedtableArtifactKind = "LANDING_HTML" | "DOCUMENTATION_PDF";

export interface RedtableFetchedArtifact {
  requested_url: string;
  final_url: string;
  kind: RedtableArtifactKind;
  content_type: string;
  body: Uint8Array;
  sha256: string;
}

export interface RedtablePortalArtifacts {
  landing_html: string;
  documentation_pdf: Uint8Array;
  landing_artifact?: Pick<
    RedtableFetchedArtifact,
    "final_url" | "content_type" | "sha256"
  >;
  documentation_artifact?: Pick<
    RedtableFetchedArtifact,
    "final_url" | "content_type" | "sha256"
  >;
}

export interface RedtableDocumentedField {
  name: string;
  required?: boolean;
  evidence: {
    documentation_url: string;
    documentation_sha256: string;
    section: "REQUEST_MESSAGE_SPECIFICATION" | "RESPONSE_MESSAGE_SPECIFICATION";
  };
}

export interface RedtableOperation {
  operation_id: string;
  official_operation_id: string;
  source_id: RedtableSourceId;
  ordinal: number;
  title: string;
  description: string;
  method: "GET";
  path: `/api/${string}`;
  format: "JSON";
  callable: false;
  documentation_operation_number: string;
  documentation_callback_url: string;
  documentation_callback_matches_catalog: boolean;
  request_fields: RedtableDocumentedField[];
  response_fields: RedtableDocumentedField[];
  blocker_reasons: [
    "USER_SPECIFIC_SERVICE_KEY_REQUIRED",
    "STATIC_METADATA_ONLY_NO_DATA_API_CALLS",
  ];
}

export interface RedtableJoinKeyCandidate {
  field_name: string;
  operation_ids: string[];
  evidence_url: string;
  basis: "SAME_DOCUMENTED_RESPONSE_FIELD_IN_MULTIPLE_OPERATIONS";
  semantic_uniqueness_asserted: false;
}

export interface RedtableDocumentationAnomaly {
  kind: "CALLBACK_URL_MISMATCH" | "DUPLICATE_DOCUMENTATION_OPERATION_NUMBER";
  message: string;
  affected_operation_ids: string[];
  evidence_url: string;
}

export interface RedtablePortalBundle {
  source_id: RedtableSourceId;
  provider: string;
  service_title: string;
  service_description: string;
  landing_url: string;
  documentation_url: string;
  catalog_only: true;
  callable: false;
  authentication: {
    scheme: "QUERY_PARAMETER_SERVICE_KEY";
    parameter_name: "serviceKey";
    token_issuance_url: string;
    centrally_managed_key_allowed: false;
    runtime_policy: "USER_SUPPLIED_TOKEN_ONLY";
    evidence_url: string;
  };
  license: {
    status: "NOT_STATED_IN_PORTAL_OR_DEFINITION_PDF";
    statement: null;
    manual_review_required: true;
    evidence_urls: string[];
  };
  blocker_reasons: [
    "USER_SPECIFIC_SERVICE_KEY_REQUIRED",
    "LICENSE_NOT_STATED",
    "CATALOG_ONLY_NO_RUNTIME_CALLS",
  ];
  alias_evidence: {
    relationship: "DATA_GO_KR_CATALOG_ALIAS";
    public_data_id: string;
    landing_url: string;
    evidence_status: "OFFICIAL_DATA_GO_KR_URL_VERIFIED";
  };
  artifacts: {
    landing_sha256: string;
    documentation_sha256: string;
    landing_bytes: number;
    documentation_bytes: number;
  };
  operation_count: number;
  operations: RedtableOperation[];
  join_key_candidates: RedtableJoinKeyCandidate[];
  documentation_anomalies: RedtableDocumentationAnomaly[];
}

export interface RedtableSourceAudit {
  source_id: RedtableSourceId;
  status: "COMPLETE" | "FAILED_CLOSED";
  expected_operation_count: number;
  validated_operation_count: number;
  landing_url: string;
  documentation_url: string;
  error: string | null;
}

export interface RedtableRunReport {
  schema_version: "redtable-static-metadata-run-v1";
  collector_version: typeof COLLECTOR_VERSION;
  parser_version: typeof PARSER_VERSION;
  run_id: string;
  started_at: string;
  finished_at: string;
  status: "COMPLETE" | "PARTIAL";
  publishable: boolean;
  expected_source_count: 8;
  validated_source_count: number;
  expected_operation_count: typeof REDTABLE_EXPECTED_TOTAL_OPERATIONS;
  validated_operation_count: number;
  published_operation_count: number;
  unique_operation_count: number;
  artifact_total_bytes: number;
  source_audits: RedtableSourceAudit[];
  failures: Array<{ source_id: RedtableSourceId; error: string }>;
  portals: RedtablePortalBundle[];
  operations: RedtableOperation[];
  payload_sha256: string | null;
}

export interface RedtableSecureFetchOptions {
  resolveHost?: DataGoHostResolver;
  request?: typeof undiciFetch;
  timeoutMs?: number;
}

export interface RedtableLiveCollectorOptions extends RedtableSecureFetchOptions {
  now?: () => Date;
}

export interface RedtableSourceCapture {
  landing: RedtableFetchedArtifact;
  documentation: RedtableFetchedArtifact;
}

export interface RedtableCollectionCapture {
  report: RedtableRunReport;
  artifacts_by_source: Partial<
    Record<RedtableSourceId, RedtableSourceCapture>
  >;
}

interface ParsedLandingOperation {
  ordinal: number;
  title: string;
  path: `/api/${string}`;
  description: string;
}

interface ParsedRedtableLanding {
  service_title: string;
  service_description: string;
  operations: ParsedLandingOperation[];
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item === null || typeof item !== "object") return item;
    const record = item as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort(compareStrings)
        .map((key) => [key, normalize(record[key])]),
    );
  };
  return JSON.stringify(normalize(value));
}

export function redtableSha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizedText(value: string): string {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim();
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[\r\n]+/gu, " ").slice(0, 2_000);
}

function contractBySourceId(
  sourceId: RedtableSourceId,
  contracts: readonly RedtablePortalContract[],
): RedtablePortalContract {
  const matches = contracts.filter((contract) => contract.source_id === sourceId);
  if (matches.length !== 1) {
    throw new Error(`expected exactly one contract for ${sourceId}`);
  }
  return matches[0]!;
}

export function assertRedtableStaticTarget(
  target: URL,
  contract: RedtablePortalContract,
  kind: RedtableArtifactKind,
): void {
  if (
    target.protocol !== "https:" ||
    target.username !== "" ||
    target.password !== "" ||
    target.port !== "" ||
    target.hash !== ""
  ) {
    throw new Error(`unsafe Redtable static URL: ${target.toString()}`);
  }
  for (const key of target.searchParams.keys()) {
    if (SECRET_QUERY_NAMES.has(key.toLowerCase())) {
      throw new Error(`secret-bearing Redtable URL is forbidden: ${key}`);
    }
  }
  if (target.search !== "") {
    throw new Error("Redtable static metadata URLs must not have a query string");
  }
  const expected =
    kind === "LANDING_HTML"
      ? new URL(contract.landing_url)
      : new URL(contract.documentation_url);
  if (target.toString() !== expected.toString()) {
    throw new Error(
      `target is outside the exact ${kind} allowlist for ${contract.source_id}`,
    );
  }
  if (
    !target.hostname.endsWith(".openapi.redtable.global") ||
    target.pathname.startsWith("/api/") ||
    target.pathname === "/api"
  ) {
    throw new Error("Redtable data-value API targets are forbidden");
  }
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maxBytes) {
      throw new Error(`Redtable response Content-Length exceeds ${maxBytes}`);
    }
  }
  if (response.body === null) throw new Error("Redtable response body is empty");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("bounded Redtable response exceeded limit");
        throw new Error(`Redtable response body exceeds ${maxBytes}`);
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function expectedContentType(kind: RedtableArtifactKind, value: string): boolean {
  const mediaType = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return kind === "LANDING_HTML"
    ? mediaType === "text/html"
    : mediaType === "application/pdf";
}

export async function secureFetchRedtableArtifact(
  contract: RedtablePortalContract,
  kind: RedtableArtifactKind,
  options: RedtableSecureFetchOptions = {},
): Promise<RedtableFetchedArtifact> {
  const requestedUrl =
    kind === "LANDING_HTML"
      ? contract.landing_url
      : contract.documentation_url;
  let current = new URL(requestedUrl);
  const resolveHost = options.resolveHost ?? defaultDataGoHostResolver;
  const request = options.request ?? undiciFetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120_000) {
    throw new Error("Redtable timeout must be an integer from 1 to 120000 ms");
  }
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("Redtable static request timed out")),
    timeoutMs,
  );
  const headers = new Headers({
    accept:
      kind === "LANDING_HTML"
        ? "text/html,application/xhtml+xml"
        : "application/pdf",
    "user-agent": `${COLLECTOR_VERSION} (+static-docs-only)`,
  });
  for (const name of headers.keys()) {
    if (SECRET_HEADER_NAMES.has(name.toLowerCase())) {
      throw new Error(`secret header ${name} is forbidden`);
    }
  }
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      assertRedtableStaticTarget(current, contract, kind);
      const validated = await assertPublicDataGoContractTarget(
        current,
        controller.signal,
        resolveHost,
      );
      const dispatcher = createPinnedDataGoDispatcher(validated);
      let response: Response | undefined;
      try {
        response = await request(current, {
          method: "GET",
          headers,
          redirect: "manual",
          signal: controller.signal,
          dispatcher: dispatcher as Dispatcher,
        });
        if (REDIRECT_STATUSES.has(response.status)) {
          if (hop === MAX_REDIRECTS) {
            throw new Error(`Redtable redirect limit ${MAX_REDIRECTS} exceeded`);
          }
          const location = response.headers.get("location");
          if (location === null) {
            throw new Error("Redtable redirect lacks Location");
          }
          const next = new URL(location, current);
          assertRedtableStaticTarget(next, contract, kind);
          await response.body?.cancel();
          current = next;
          continue;
        }
        if (response.status !== 200) {
          throw new Error(
            `Redtable static request returned HTTP ${response.status}`,
          );
        }
        const contentType = response.headers.get("content-type") ?? "";
        if (!expectedContentType(kind, contentType)) {
          throw new Error(
            `Redtable ${kind} response has unexpected Content-Type ${contentType || "(missing)"}`,
          );
        }
        const body = await readBoundedBody(
          response,
          kind === "LANDING_HTML"
            ? MAX_LANDING_BYTES
            : MAX_DOCUMENTATION_BYTES,
        );
        if (
          kind === "DOCUMENTATION_PDF" &&
          new TextDecoder("ascii").decode(body.subarray(0, 5)) !== "%PDF-"
        ) {
          throw new Error("Redtable documentation response lacks a PDF signature");
        }
        return {
          requested_url: requestedUrl,
          final_url: current.toString(),
          kind,
          content_type: contentType,
          body,
          sha256: redtableSha256(body),
        };
      } finally {
        try {
          await response?.body?.cancel();
        } catch {
          // The body may already be consumed, cancelled, or aborted. Closing the
          // pinned dispatcher remains mandatory in every case.
        }
        await dispatcher.close();
      }
    }
    throw new Error("unreachable Redtable redirect state");
  } finally {
    clearTimeout(timer);
  }
}

function rowCells(
  $: ReturnType<typeof load>,
  row: unknown,
): string[] {
  return $(row as never)
    .find("th,td")
    .toArray()
    .map((cell) => normalizedText($(cell).text()));
}

function exactRowValue(
  $: ReturnType<typeof load>,
  table: unknown,
  label: string,
): string {
  const matches: string[] = [];
  $(table as never)
    .find("tr")
    .each((_index, row) => {
      const cells = rowCells($, row);
      const labelIndex = cells.indexOf(label);
      if (labelIndex >= 0 && cells[labelIndex + 1] !== undefined) {
        matches.push(cells[labelIndex + 1]!);
      }
    });
  if (matches.length !== 1) {
    throw new Error(`landing page expected one ${label} row, found ${matches.length}`);
  }
  return matches[0]!;
}

function validateExpectedOperation(
  actual: ParsedLandingOperation,
  expected: RedtableExpectedOperation,
  index: number,
): void {
  if (
    actual.ordinal !== index + 1 ||
    actual.title !== normalizedText(expected.title) ||
    actual.path !== expected.path ||
    actual.description !== normalizedText(expected.description)
  ) {
    throw new Error(
      `landing operation row ${index + 1} drifted from the frozen contract`,
    );
  }
}

export function parseAndValidateRedtableLanding(
  html: string,
  contract: RedtablePortalContract,
): ParsedRedtableLanding {
  if (Buffer.byteLength(html, "utf8") > MAX_LANDING_BYTES) {
    throw new Error(`landing HTML exceeds ${MAX_LANDING_BYTES} bytes`);
  }
  const $ = load(html);
  const operationTables = $("table")
    .toArray()
    .filter((table) => {
      const firstRow = $(table).find("tr").first().get(0);
      return (
        firstRow !== undefined &&
        canonicalJson(rowCells($, firstRow)) ===
          canonicalJson(["No.", "API명(국문)", "API URL", "상세기능명"])
      );
    });
  if (operationTables.length !== 1) {
    throw new Error(
      `landing page expected one operation table, found ${operationTables.length}`,
    );
  }
  const operationRows = $(operationTables[0]!)
    .find("tr")
    .toArray()
    .slice(1);
  const operations: ParsedLandingOperation[] = operationRows.map((row, index) => {
    const cells = rowCells($, row);
    if (cells.length !== 4) {
      throw new Error(`landing operation row ${index + 1} must have four cells`);
    }
    const ordinal = Number(cells[0]);
    const path = cells[2] ?? "";
    if (
      !Number.isSafeInteger(ordinal) ||
      ordinal < 1 ||
      !/^\/api\/[A-Za-z0-9/_-]+$/u.test(path)
    ) {
      throw new Error(`landing operation row ${index + 1} has an unsafe identity`);
    }
    return {
      ordinal,
      title: cells[1]!,
      path: path as `/api/${string}`,
      description: cells[3]!,
    };
  });
  if (operations.length !== contract.expected_operation_count) {
    throw new Error(
      `landing count drift: expected ${contract.expected_operation_count}, got ${operations.length}`,
    );
  }
  if (new Set(operations.map((operation) => operation.path)).size !== operations.length) {
    throw new Error("landing operation paths are not unique");
  }
  operations.forEach((operation, index) =>
    validateExpectedOperation(operation, contract.operations[index]!, index),
  );

  const overviewTables = $("table")
    .toArray()
    .filter((table) =>
      $(table)
        .find("tr")
        .toArray()
        .some((row) => {
          const cells = rowCells($, row);
          return (
            cells[0] === "API 서비스 정보" && cells[1] === "API명(국문)"
          );
        }),
    );
  if (overviewTables.length !== 1) {
    throw new Error(
      `landing page expected one overview table, found ${overviewTables.length}`,
    );
  }
  const overview = overviewTables[0]!;
  const title = exactRowValue($, overview, "API명(국문)");
  const description = exactRowValue($, overview, "API설명");
  const exactValues: Array<[string, string]> = [
    ["서비스 인증/권한", "서비스 Key (전용Token발급) 토큰발급"],
    ["메시지 레벨 암호화", "해당없음"],
    ["전송 레벨 암호화", "SSL"],
    ["인터페이스 표준", "REST(GET)"],
    ["교환데이터 표준", "JSON"],
    ["서비스 URL", contract.landing_url.slice(0, -1)],
    ["서비스버전", "1.0"],
    ["메세지교환유형", "Request-Response"],
  ];
  for (const [label, expected] of exactValues) {
    const actual = exactRowValue($, overview, label);
    if (actual !== expected) {
      throw new Error(`${label} drift: expected ${expected}, got ${actual}`);
    }
  }
  if (title !== normalizedText(contract.service_title)) {
    throw new Error("landing service title drifted");
  }
  if (description !== normalizedText(contract.service_description)) {
    throw new Error("landing service description drifted");
  }
  const pageText = normalizedText($.root().text());
  if (!pageText.includes(`본 서비스는 ${contract.provider}에서 제공하는`)) {
    throw new Error("landing provider evidence drifted");
  }
  const documentationLinks = $("a")
    .toArray()
    .filter(
      (anchor) =>
        normalizedText($(anchor).text()) === "OPEN API 정의서 다운로드" &&
        new URL($(anchor).attr("href") ?? "", contract.landing_url).toString() ===
          contract.documentation_url,
    );
  if (documentationLinks.length !== 1) {
    throw new Error("landing documentation link drifted");
  }
  const registrationUrl = new URL("/register", contract.landing_url).toString();
  const registrationLinks = $("a")
    .toArray()
    .filter(
      (anchor) =>
        new URL($(anchor).attr("href") ?? "", contract.landing_url).toString() ===
        registrationUrl,
    );
  if (registrationLinks.length === 0) {
    throw new Error("landing token registration evidence is absent");
  }
  return {
    service_title: title,
    service_description: description,
    operations,
  };
}

function documentedFields(
  names: readonly string[],
  contract: RedtablePortalContract,
  section: RedtableDocumentedField["evidence"]["section"],
): RedtableDocumentedField[] {
  return names.map((name) => ({
    name,
    evidence: {
      documentation_url: contract.documentation_url,
      documentation_sha256: contract.documentation_sha256,
      section,
    },
  }));
}

function expectedCallbackUrl(
  contract: RedtablePortalContract,
  expected: RedtableExpectedOperation,
): string {
  return (
    expected.documentation_callback_url_override ??
    new URL(expected.path, contract.landing_url).toString()
  );
}

function operationId(contract: RedtablePortalContract, path: string): string {
  return `${contract.source_id}:GET:${path}`;
}

function buildOperations(
  contract: RedtablePortalContract,
  landing: ParsedRedtableLanding,
): RedtableOperation[] {
  return landing.operations.map((actual, index) => {
    const expected = contract.operations[index]!;
    const callback = expectedCallbackUrl(contract, expected);
    return {
      operation_id: operationId(contract, actual.path),
      official_operation_id: actual.path,
      source_id: contract.source_id,
      ordinal: actual.ordinal,
      title: actual.title,
      description: actual.description,
      method: "GET",
      path: actual.path,
      format: "JSON",
      callable: false,
      documentation_operation_number:
        expected.documentation_operation_number,
      documentation_callback_url: callback,
      documentation_callback_matches_catalog:
        callback === new URL(actual.path, contract.landing_url).toString(),
      request_fields: REDTABLE_REQUEST_FIELDS.map((field) => ({
        name: field.name,
        required: field.required,
        evidence: {
          documentation_url: contract.documentation_url,
          documentation_sha256: contract.documentation_sha256,
          section: "REQUEST_MESSAGE_SPECIFICATION",
        },
      })),
      response_fields: documentedFields(
        expected.response_field_names,
        contract,
        "RESPONSE_MESSAGE_SPECIFICATION",
      ),
      blocker_reasons: [
        "USER_SPECIFIC_SERVICE_KEY_REQUIRED",
        "STATIC_METADATA_ONLY_NO_DATA_API_CALLS",
      ],
    };
  });
}

function joinKeyCandidates(
  contract: RedtablePortalContract,
  operations: RedtableOperation[],
): RedtableJoinKeyCandidate[] {
  const byField = new Map<string, string[]>();
  for (const operation of operations) {
    for (const field of operation.response_fields) {
      if (!/^[A-Z][A-Z0-9_]*_ID$/u.test(field.name)) continue;
      const operationIds = byField.get(field.name) ?? [];
      operationIds.push(operation.operation_id);
      byField.set(field.name, operationIds);
    }
  }
  return [...byField.entries()]
    .filter((entry) => new Set(entry[1]).size >= 2)
    .sort((left, right) => compareStrings(left[0], right[0]))
    .map(([fieldName, ids]) => ({
      field_name: fieldName,
      operation_ids: [...new Set(ids)].sort(compareStrings),
      evidence_url: contract.documentation_url,
      basis: "SAME_DOCUMENTED_RESPONSE_FIELD_IN_MULTIPLE_OPERATIONS",
      semantic_uniqueness_asserted: false,
    }));
}

function documentationAnomalies(
  contract: RedtablePortalContract,
  operations: RedtableOperation[],
): RedtableDocumentationAnomaly[] {
  const anomalies: RedtableDocumentationAnomaly[] = [];
  for (const operation of operations) {
    if (!operation.documentation_callback_matches_catalog) {
      anomalies.push({
        kind: "CALLBACK_URL_MISMATCH",
        message: `definition PDF callback ${operation.documentation_callback_url} does not match landing catalog ${new URL(operation.path, contract.landing_url).toString()}`,
        affected_operation_ids: [operation.operation_id],
        evidence_url: contract.documentation_url,
      });
    }
  }
  const byNumber = new Map<string, string[]>();
  for (const operation of operations) {
    const ids = byNumber.get(operation.documentation_operation_number) ?? [];
    ids.push(operation.operation_id);
    byNumber.set(operation.documentation_operation_number, ids);
  }
  for (const [number, ids] of byNumber) {
    if (ids.length < 2) continue;
    anomalies.push({
      kind: "DUPLICATE_DOCUMENTATION_OPERATION_NUMBER",
      message: `definition PDF repeats 상세기능 번호 ${number}`,
      affected_operation_ids: [...ids].sort(compareStrings),
      evidence_url: contract.documentation_url,
    });
  }
  return anomalies.sort((left, right) =>
    compareStrings(
      `${left.kind}:${left.affected_operation_ids.join(",")}`,
      `${right.kind}:${right.affected_operation_ids.join(",")}`,
    ),
  );
}

export function validateRedtablePortalArtifacts(
  contract: RedtablePortalContract,
  artifacts: RedtablePortalArtifacts,
): RedtablePortalBundle {
  const landingBytes = Buffer.byteLength(artifacts.landing_html, "utf8");
  const documentationBytes = artifacts.documentation_pdf.byteLength;
  if (landingBytes > MAX_LANDING_BYTES) {
    throw new Error(`landing artifact exceeds ${MAX_LANDING_BYTES} bytes`);
  }
  if (documentationBytes > MAX_DOCUMENTATION_BYTES) {
    throw new Error(
      `documentation artifact exceeds ${MAX_DOCUMENTATION_BYTES} bytes`,
    );
  }
  if (
    new TextDecoder("ascii").decode(
      artifacts.documentation_pdf.subarray(0, 5),
    ) !== "%PDF-"
  ) {
    throw new Error("documentation artifact lacks a PDF signature");
  }
  const documentationSha = redtableSha256(artifacts.documentation_pdf);
  if (documentationSha !== contract.documentation_sha256) {
    throw new Error(
      `documentation hash drift: expected ${contract.documentation_sha256}, got ${documentationSha}`,
    );
  }
  if (
    artifacts.landing_artifact !== undefined &&
    (artifacts.landing_artifact.final_url !== contract.landing_url ||
      !expectedContentType(
        "LANDING_HTML",
        artifacts.landing_artifact.content_type,
      ))
  ) {
    throw new Error("landing artifact provenance drifted");
  }
  if (
    artifacts.documentation_artifact !== undefined &&
    (artifacts.documentation_artifact.final_url !== contract.documentation_url ||
      !expectedContentType(
        "DOCUMENTATION_PDF",
        artifacts.documentation_artifact.content_type,
      ) ||
      artifacts.documentation_artifact.sha256 !== documentationSha)
  ) {
    throw new Error("documentation artifact provenance drifted");
  }
  const parsed = parseAndValidateRedtableLanding(
    artifacts.landing_html,
    contract,
  );
  const operations = buildOperations(contract, parsed);
  if (
    operations.length !== contract.expected_operation_count ||
    new Set(operations.map((operation) => operation.operation_id)).size !==
      operations.length
  ) {
    throw new Error("validated operation identity audit failed");
  }
  return {
    source_id: contract.source_id,
    provider: contract.provider,
    service_title: parsed.service_title,
    service_description: parsed.service_description,
    landing_url: contract.landing_url,
    documentation_url: contract.documentation_url,
    catalog_only: true,
    callable: false,
    authentication: {
      scheme: "QUERY_PARAMETER_SERVICE_KEY",
      parameter_name: "serviceKey",
      token_issuance_url: new URL("/register", contract.landing_url).toString(),
      centrally_managed_key_allowed: false,
      runtime_policy: "USER_SUPPLIED_TOKEN_ONLY",
      evidence_url: contract.landing_url,
    },
    license: {
      status: "NOT_STATED_IN_PORTAL_OR_DEFINITION_PDF",
      statement: null,
      manual_review_required: true,
      evidence_urls: [contract.landing_url, contract.documentation_url],
    },
    blocker_reasons: [
      "USER_SPECIFIC_SERVICE_KEY_REQUIRED",
      "LICENSE_NOT_STATED",
      "CATALOG_ONLY_NO_RUNTIME_CALLS",
    ],
    alias_evidence: {
      relationship: "DATA_GO_KR_CATALOG_ALIAS",
      public_data_id: contract.data_go_alias.public_data_id,
      landing_url: contract.data_go_alias.landing_url,
      evidence_status: "OFFICIAL_DATA_GO_KR_URL_VERIFIED",
    },
    artifacts: {
      landing_sha256: redtableSha256(artifacts.landing_html),
      documentation_sha256: documentationSha,
      landing_bytes: landingBytes,
      documentation_bytes: documentationBytes,
    },
    operation_count: operations.length,
    operations,
    join_key_candidates: joinKeyCandidates(contract, operations),
    documentation_anomalies: documentationAnomalies(contract, operations),
  };
}

function runId(date: Date): string {
  return `redtable-static-${date.toISOString().replace(/[-:.TZ]/gu, "")}`;
}

export function auditRedtableStaticMetadataFromArtifacts(
  artifactsBySource: Partial<Record<RedtableSourceId, RedtablePortalArtifacts>>,
  options: {
    contracts?: readonly RedtablePortalContract[];
    now?: () => Date;
    preflightFailures?: Partial<Record<RedtableSourceId, string>>;
  } = {},
): RedtableRunReport {
  const contracts = options.contracts ?? REDTABLE_PORTAL_CONTRACTS;
  const now = options.now ?? (() => new Date());
  const started = now();
  if (contracts.length !== 8) {
    throw new Error(`Redtable universe must contain 8 contracts, got ${contracts.length}`);
  }
  if (new Set(contracts.map((contract) => contract.source_id)).size !== 8) {
    throw new Error("Redtable contract source IDs are not unique");
  }
  const expectedTotal = contracts.reduce(
    (sum, contract) => sum + contract.expected_operation_count,
    0,
  );
  if (expectedTotal !== REDTABLE_EXPECTED_TOTAL_OPERATIONS) {
    throw new Error(
      `Redtable contract total must be ${REDTABLE_EXPECTED_TOTAL_OPERATIONS}, got ${expectedTotal}`,
    );
  }
  const validated: RedtablePortalBundle[] = [];
  const sourceAudits: RedtableSourceAudit[] = [];
  const failures: Array<{ source_id: RedtableSourceId; error: string }> = [];
  for (const contract of contracts) {
    try {
      const preflight = options.preflightFailures?.[contract.source_id];
      if (preflight !== undefined) throw new Error(preflight);
      const artifacts = artifactsBySource[contract.source_id];
      if (artifacts === undefined) throw new Error("source artifacts are missing");
      const bundle = validateRedtablePortalArtifacts(contract, artifacts);
      validated.push(bundle);
      sourceAudits.push({
        source_id: contract.source_id,
        status: "COMPLETE",
        expected_operation_count: contract.expected_operation_count,
        validated_operation_count: bundle.operation_count,
        landing_url: contract.landing_url,
        documentation_url: contract.documentation_url,
        error: null,
      });
    } catch (error) {
      const message = errorMessage(error);
      failures.push({ source_id: contract.source_id, error: message });
      sourceAudits.push({
        source_id: contract.source_id,
        status: "FAILED_CLOSED",
        expected_operation_count: contract.expected_operation_count,
        validated_operation_count: 0,
        landing_url: contract.landing_url,
        documentation_url: contract.documentation_url,
        error: message,
      });
    }
  }
  const validatedOperations = validated.flatMap((portal) => portal.operations);
  const uniqueValidated = new Set(
    validatedOperations.map((operation) => operation.operation_id),
  ).size;
  if (uniqueValidated !== validatedOperations.length) {
    failures.push({
      source_id: contracts[0]!.source_id,
      error: "global operation IDs are not unique",
    });
  }
  const artifactTotalBytes = validated.reduce(
    (sum, portal) =>
      sum + portal.artifacts.landing_bytes + portal.artifacts.documentation_bytes,
    0,
  );
  if (artifactTotalBytes > MAX_RUN_BYTES) {
    failures.push({
      source_id: contracts[0]!.source_id,
      error: `artifact run budget ${MAX_RUN_BYTES} exceeded`,
    });
  }
  const complete =
    failures.length === 0 &&
    validated.length === 8 &&
    validatedOperations.length === REDTABLE_EXPECTED_TOTAL_OPERATIONS &&
    uniqueValidated === REDTABLE_EXPECTED_TOTAL_OPERATIONS;
  const publishedPortals = complete ? validated : [];
  const publishedOperations = complete ? validatedOperations : [];
  const payloadSha = complete
    ? redtableSha256(
        canonicalJson({
          schema_version: "redtable-static-metadata-bundle-v1",
          portals: publishedPortals.map((portal) => {
            const { artifacts, ...semanticPortal } = portal;
            return {
              ...semanticPortal,
              artifact_evidence: {
                documentation_sha256: artifacts.documentation_sha256,
              },
            };
          }),
        }),
      )
    : null;
  const finished = now();
  return {
    schema_version: "redtable-static-metadata-run-v1",
    collector_version: COLLECTOR_VERSION,
    parser_version: PARSER_VERSION,
    run_id: runId(started),
    started_at: started.toISOString(),
    finished_at: finished.toISOString(),
    status: complete ? "COMPLETE" : "PARTIAL",
    publishable: complete,
    expected_source_count: 8,
    validated_source_count: validated.length,
    expected_operation_count: REDTABLE_EXPECTED_TOTAL_OPERATIONS,
    validated_operation_count: validatedOperations.length,
    published_operation_count: publishedOperations.length,
    unique_operation_count: uniqueValidated,
    artifact_total_bytes: artifactTotalBytes,
    source_audits: sourceAudits,
    failures,
    portals: publishedPortals,
    operations: publishedOperations,
    payload_sha256: payloadSha,
  };
}

export async function collectRedtableStaticMetadataCapture(
  options: RedtableLiveCollectorOptions = {},
): Promise<RedtableCollectionCapture> {
  const artifacts: Partial<
    Record<RedtableSourceId, RedtablePortalArtifacts>
  > = {};
  const captured: Partial<Record<RedtableSourceId, RedtableSourceCapture>> = {};
  const preflightFailures: Partial<Record<RedtableSourceId, string>> = {};
  let networkBytes = 0;
  for (const contract of REDTABLE_PORTAL_CONTRACTS) {
    try {
      const landing = await secureFetchRedtableArtifact(
        contract,
        "LANDING_HTML",
        options,
      );
      networkBytes += landing.body.byteLength;
      if (networkBytes > MAX_RUN_BYTES) {
        throw new Error(`network run budget ${MAX_RUN_BYTES} exceeded`);
      }
      const documentation = await secureFetchRedtableArtifact(
        contract,
        "DOCUMENTATION_PDF",
        options,
      );
      networkBytes += documentation.body.byteLength;
      if (networkBytes > MAX_RUN_BYTES) {
        throw new Error(`network run budget ${MAX_RUN_BYTES} exceeded`);
      }
      const landingHtml = new TextDecoder("utf-8", { fatal: true }).decode(
        landing.body,
      );
      artifacts[contract.source_id] = {
        landing_html: landingHtml,
        documentation_pdf: documentation.body,
        landing_artifact: landing,
        documentation_artifact: documentation,
      };
      captured[contract.source_id] = { landing, documentation };
    } catch (error) {
      preflightFailures[contract.source_id] = errorMessage(error);
    }
  }
  return {
    report: auditRedtableStaticMetadataFromArtifacts(artifacts, {
      now: options.now,
      preflightFailures,
    }),
    artifacts_by_source: captured,
  };
}

export async function collectRedtableStaticMetadata(
  options: RedtableLiveCollectorOptions = {},
): Promise<RedtableRunReport> {
  return (await collectRedtableStaticMetadataCapture(options)).report;
}

export function redtableContractForSource(
  sourceId: RedtableSourceId,
): RedtablePortalContract {
  return contractBySourceId(sourceId, REDTABLE_PORTAL_CONTRACTS);
}
