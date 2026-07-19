import { createHash } from "node:crypto";

import { load } from "cheerio";
import { parseDocument } from "yaml";

export interface DataGoApiOperationIndexRow {
  sequence: string;
  title: string;
}

export type DataGoApiContractMode =
  | "LEGACY_OPERATION_FRAGMENTS"
  | "INLINE_SWAGGER"
  | "EXTERNAL_SWAGGER"
  | "LINK"
  | "UNKNOWN";

export interface DataGoApiContractPage {
  publicDataPk: string;
  publicDataDetailPk: string;
  apiType: string | null;
  operationIndex: DataGoApiOperationIndexRow[];
  inlineSwagger: Record<string, unknown> | null;
  externalSwaggerUrl: string | null;
  catalogMetadataUrl: string | null;
  temporaryServiceSuspension: boolean;
  outboundLinkUrl: string | null;
  contractMode: DataGoApiContractMode;
}

export type DataGoTransportProtocol = "HTTP" | "HTTPS";

export interface DataGoLegacyField {
  koreanName: string;
  name: string;
  size: string | null;
  required: boolean;
  divisionLabel: string;
  sample: string | null;
  description: string;
}

export interface DataGoAuthenticationVariable {
  name: string;
  location: "query" | "header" | "path" | "cookie" | "body" | "unknown";
  required: boolean | null;
  schemeType: string;
  source: "DECLARED_PARAMETER" | "PORTAL_SAMPLE_CODE" | "SECURITY_SCHEME";
  securitySchemeName: string | null;
  httpScheme: string | null;
  bearerFormat: string | null;
  openIdConnectUrl: string | null;
  scopes: string[];
}

export interface DataGoAuthenticationContract {
  required: boolean | null;
  variables: DataGoAuthenticationVariable[];
  securityRequirements: unknown | null;
}

export interface DataGoLegacyOperationContract {
  apiId: string;
  sequence: string;
  title: string;
  description: string;
  approvalProcedure: string | null;
  trafficPolicy: string | null;
  httpMethod: null;
  requestUrls: string[];
  serviceUrls: string[];
  endpointTemplates: string[];
  protocols: DataGoTransportProtocol[];
  authentication: DataGoAuthenticationContract;
  requestParameters: DataGoLegacyField[];
  responseElements: DataGoLegacyField[];
  requestFieldAvailability: DataGoLegacyFieldAvailability;
  responseFieldAvailability: DataGoLegacyFieldAvailability;
  complete: boolean;
  contractSha256: string;
}

export type DataGoLegacyFieldAvailability =
  | "AVAILABLE"
  | "TABLE_MISSING"
  | "PORTAL_NO_RESULTS";

export interface DataGoSwaggerField {
  name: string;
  path: string;
  location: string;
  required: boolean | null;
  type: string | null;
  format: string | null;
  description: string | null;
  schemaRef: string | null;
  enumValues: unknown[];
  defaultValue: unknown | null;
  example: unknown | null;
  statusCode: string | null;
  mediaType: string | null;
}

export interface DataGoSwaggerOperationContract {
  specVersion: "SWAGGER_2" | "OPENAPI_3";
  method: string;
  path: string;
  operationId: string | null;
  summary: string | null;
  description: string | null;
  endpointTemplates: string[];
  protocols: DataGoTransportProtocol[];
  parameters: unknown[];
  requestBody: unknown | null;
  requestFields: DataGoSwaggerField[];
  responses: Record<string, unknown>;
  responseFields: DataGoSwaggerField[];
  responseStatusCodes: string[];
  produces: string[];
  security: unknown | null;
  authentication: DataGoAuthenticationContract;
  deprecated: boolean;
}

export interface DataGoPageAvailability {
  state: "AVAILABLE" | "WITHDRAWN" | "UPSTREAM_MISSING";
  reason: string;
  retryable: boolean;
}

export interface DataGoSwaggerNormalizationOptions {
  /** Final HTTP(S) URL from which the document was fetched. */
  documentUrl?: string;
  maxDocumentNodes?: number;
  maxReferenceResolutions?: number;
  maxFields?: number;
  maxDepth?: number;
}

interface SwaggerNormalizationContext {
  spec: Record<string, unknown>;
  documentUrl: string | null;
  maxDocumentNodes: number;
  maxReferenceResolutions: number;
  maxFields: number;
  maxDepth: number;
  documentNodes: number;
  referenceResolutions: number;
  fields: number;
}

const DEFAULT_SWAGGER_BUDGETS = {
  maxDocumentNodes: 250_000,
  maxReferenceResolutions: 100_000,
  maxFields: 200_000,
  maxDepth: 64,
} as const;

const YAML_MAX_ALIAS_COUNT = 50;

const HTTP_METHODS = new Set([
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
]);

const AUTH_NAME = /^(?:service[_-]?key|api[_-]?key|apikey|auth[_-]?key|cert[_-]?key|access[_-]?token)$/i;

const WITHDRAWN_MARKERS = [
  /존재하지\s*않는\s*(?:데이터|페이지)/,
  /삭제(?:되었|된)\s*(?:데이터|페이지)/,
  /요청하신\s*페이지를\s*찾을\s*수\s*없/,
  /해당\s*(?:데이터|서비스)는?\s*(?:삭제|폐기|중단)/,
  /data\s+(?:has\s+been\s+)?(?:deleted|withdrawn|removed)/i,
];

function normalizeText(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function optionalRecord(
  value: unknown,
): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseDataGoSwaggerDocument(
  source: string,
  contentType: string | null = null,
): Record<string, unknown> {
  const mediaType = (contentType ?? "")
    .split(";", 1)[0]
    ?.trim()
    .toLowerCase() ?? "";
  const trimmed = source.trim();
  if (!trimmed) throw new Error("SWAGGER_DOCUMENT_EMPTY");

  const jsonDeclared =
    mediaType === "application/json" || mediaType.endsWith("+json");
  const yamlDeclared =
    mediaType === "application/yaml" ||
    mediaType === "application/x-yaml" ||
    mediaType === "text/yaml" ||
    mediaType === "text/x-yaml" ||
    mediaType.endsWith("+yaml");
  if (jsonDeclared || (!yamlDeclared && /^[\[{]/.test(trimmed))) {
    try {
      return record(JSON.parse(trimmed) as unknown, "swagger/openapi JSON document");
    } catch (error) {
      throw new Error(
        `SWAGGER_JSON_PARSE_FAILED:${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const document = parseDocument(trimmed, {
    prettyErrors: false,
    schema: "core",
    strict: true,
    uniqueKeys: true,
    version: "1.2",
  });
  const diagnostics = [...document.errors, ...document.warnings];
  if (diagnostics.length > 0) {
    throw new Error(
      `SWAGGER_YAML_PARSE_FAILED:${diagnostics
        .map((diagnostic) => diagnostic.message)
        .join(" | ")}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = document.toJS({ maxAliasCount: YAML_MAX_ALIAS_COUNT });
  } catch (error) {
    throw new Error(
      `SWAGGER_YAML_ALIAS_BUDGET_EXCEEDED:${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return record(parsed, "swagger/openapi YAML document");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)]),
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function distinctExact<T>(values: readonly T[], label: string): T | null {
  if (values.length === 0) return null;
  const signatures = new Map(values.map((value) => [canonicalJson(value), value]));
  if (signatures.size !== 1) {
    throw new Error(`Conflicting ${label} values were embedded in the page`);
  }
  return signatures.values().next().value as T;
}

function exactHttpUrl(value: string, base?: string): string {
  const parsed = new URL(value, base);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Only HTTP(S) contract URLs are supported: ${value}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Contract URL must not contain user information: ${value}`);
  }
  return parsed.toString();
}

function decodeJavaScriptTemplateLiteralSource(source: string): string {
  let decoded = "";
  for (let index = 0; index < source.length; index += 1) {
    const current = source[index]!;
    if (current !== "\\") {
      if (current === "$" && source[index + 1] === "{") {
        throw new Error("INLINE_SWAGGER_TEMPLATE_INTERPOLATION_UNSUPPORTED");
      }
      decoded += current;
      continue;
    }
    index += 1;
    if (index >= source.length) {
      throw new Error("INLINE_SWAGGER_TEMPLATE_TRAILING_BACKSLASH");
    }
    const escaped = source[index]!;
    if (escaped === "\n") continue;
    if (escaped === "\r") {
      if (source[index + 1] === "\n") index += 1;
      continue;
    }
    const simpleEscapes: Readonly<Record<string, string>> = {
      "0": "\0",
      b: "\b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
      v: "\v",
    };
    if (escaped === "0" && /[0-9]/u.test(source[index + 1] ?? "")) {
      throw new Error("INLINE_SWAGGER_TEMPLATE_LEGACY_OCTAL_UNSUPPORTED");
    }
    if (escaped in simpleEscapes) {
      decoded += simpleEscapes[escaped]!;
      continue;
    }
    if (escaped === "x") {
      const digits = source.slice(index + 1, index + 3);
      if (!/^[0-9a-f]{2}$/iu.test(digits)) {
        throw new Error("INLINE_SWAGGER_TEMPLATE_INVALID_HEX_ESCAPE");
      }
      decoded += String.fromCodePoint(Number.parseInt(digits, 16));
      index += 2;
      continue;
    }
    if (escaped === "u") {
      if (source[index + 1] === "{") {
        const close = source.indexOf("}", index + 2);
        const digits = close < 0 ? "" : source.slice(index + 2, close);
        if (!/^[0-9a-f]{1,6}$/iu.test(digits)) {
          throw new Error("INLINE_SWAGGER_TEMPLATE_INVALID_UNICODE_ESCAPE");
        }
        const codePoint = Number.parseInt(digits, 16);
        if (codePoint > 0x10ffff) {
          throw new Error("INLINE_SWAGGER_TEMPLATE_UNICODE_OUT_OF_RANGE");
        }
        decoded += String.fromCodePoint(codePoint);
        index = close;
        continue;
      }
      const digits = source.slice(index + 1, index + 5);
      if (!/^[0-9a-f]{4}$/iu.test(digits)) {
        throw new Error("INLINE_SWAGGER_TEMPLATE_INVALID_UNICODE_ESCAPE");
      }
      decoded += String.fromCharCode(Number.parseInt(digits, 16));
      index += 4;
      continue;
    }
    if (/[1-9]/u.test(escaped)) {
      throw new Error("INLINE_SWAGGER_TEMPLATE_LEGACY_OCTAL_UNSUPPORTED");
    }
    // ECMAScript template literals allow escaped punctuation (including
    // backslash, backtick, quote, and an escaped interpolation marker).
    decoded += escaped;
  }
  return decoded;
}

function parseEmbeddedSwaggerJson(source: string): Record<string, unknown> {
  try {
    return record(JSON.parse(source) as unknown, "inline swaggerJson");
  } catch (rawError) {
    const cooked = decodeJavaScriptTemplateLiteralSource(source);
    if (cooked === source) throw rawError;
    return record(JSON.parse(cooked) as unknown, "inline swaggerJson");
  }
}

function parseEmbeddedSwagger(html: string): Record<string, unknown> | null {
  const parsed: Record<string, unknown>[] = [];
  for (const match of html.matchAll(
    /var\s+swaggerJson\s*=\s*`((?:\\[\s\S]|[^`])*)`\s*;/g,
  )) {
    const raw = match[1]?.trim() ?? "";
    if (!raw || raw === "undefined" || raw === "null") continue;
    const document = parseEmbeddedSwaggerJson(raw);
    parsed.push(document);
  }
  return distinctExact(parsed, "inline swaggerJson");
}

function isCurrentCatalogDatasetMetadataUrl(
  value: string,
  publicDataPk: string,
): boolean {
  if (
    value.startsWith("//") ||
    (!value.startsWith("/") &&
      !/^https:\/\/www\.data\.go\.kr\//iu.test(value))
  ) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(value, "https://www.data.go.kr");
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    parsed.hostname.toLowerCase() === "www.data.go.kr" &&
    parsed.port === "" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.pathname === `/catalog/${publicDataPk}/openapi.json` &&
    parsed.search === "" &&
    parsed.hash === ""
  );
}

function parseExternalSwaggerUrl(
  html: string,
  publicDataPk: string,
): string | null {
  const urls: string[] = [];
  for (const match of html.matchAll(
    /var\s+swaggerUrl\s*=\s*(["'])(.*?)\1\s*;/g,
  )) {
    const value = match[2]?.trim() ?? "";
    if (!value) continue;
    // data.go.kr names its schema.org Dataset JSON-LD route `openapi.json`.
    // It is catalog metadata, not an executable Swagger/OpenAPI document.
    if (isCurrentCatalogDatasetMetadataUrl(value, publicDataPk)) continue;
    urls.push(exactHttpUrl(value, "https://www.data.go.kr"));
  }
  return distinctExact(urls, "swaggerUrl");
}

function parseCatalogMetadataUrl(
  $: ReturnType<typeof load>,
  html: string,
  publicDataPk: string,
): string | null {
  const urls: string[] = [];
  $("a[href]").each((_index, link) => {
    if (normalizeText($(link).text()).toLowerCase() !== "schema.org") return;
    const href = $(link).attr("href")?.trim() ?? "";
    if (!href || !isCurrentCatalogDatasetMetadataUrl(href, publicDataPk)) return;
    // Canonicalize duplicate desktop/mobile links and an optional HTTP spelling
    // to the one official HTTPS identity. Never follow this URL as a contract.
    urls.push(`https://www.data.go.kr/catalog/${publicDataPk}/openapi.json`);
  });
  for (const match of html.matchAll(
    /var\s+swaggerUrl\s*=\s*(["'])(.*?)\1\s*;/g,
  )) {
    const value = match[2]?.trim() ?? "";
    if (value && isCurrentCatalogDatasetMetadataUrl(value, publicDataPk)) {
      urls.push(`https://www.data.go.kr/catalog/${publicDataPk}/openapi.json`);
    }
  }
  return distinctExact(urls, "current catalog metadata URL");
}

function hasTemporaryApiServiceSuspension(
  $: ReturnType<typeof load>,
): boolean {
  const descriptions = [
    $("meta[property='og:description']").first().attr("content") ?? "",
    $("meta[name='description']").first().attr("content") ?? "",
  ];
  return descriptions.some((description) =>
    /API\s*서비스\s*제공을\s*일시\s*중단/u.test(normalizeText(description)),
  );
}

function isSwaggerMetadataShell(document: Record<string, unknown>): boolean {
  const paths = document.paths;
  return (
    paths !== null &&
    typeof paths === "object" &&
    !Array.isArray(paths) &&
    Object.keys(paths).length === 0
  );
}

function tableLabelValues(
  $: ReturnType<typeof load>,
  label: string,
): string[] {
  const values: string[] = [];
  $("th").each((_index, cell) => {
    if (normalizeText($(cell).text()) !== label) return;
    const value = normalizeText($(cell).next("td").first().text());
    if (value) values.push(value);
  });
  return values;
}

function parseOutboundLinkUrl(
  $: ReturnType<typeof load>,
  apiType: string | null,
  publicDataDetailPk: string,
): string | null {
  if (apiType?.toUpperCase() !== "LINK") return null;
  const tableCandidates: string[] = [];
  $("th").each((_index, cell) => {
    if (normalizeText($(cell).text()).toUpperCase() !== "URL") return;
    $(cell)
      .next("td")
      .find("a[href]")
      .each((_linkIndex, link) => {
        const href = $(link).attr("href")?.trim() ?? "";
        if (href) {
          tableCandidates.push(exactHttpUrl(href, "https://www.data.go.kr"));
        }
      });
  });
  if (tableCandidates.length > 0) {
    return distinctExact(tableCandidates, "current LINK URL table");
  }

  const matchingDetailCandidates: string[] = [];
  const unscopedPrimaryCandidates: string[] = [];
  $("a.link-api-btn[href], a[onclick*='fn_LinkApiRequest'][href]").each(
    (_index, link) => {
      const href = $(link).attr("href")?.trim() ?? "";
      if (!href) return;
      const onclick = $(link).attr("onclick")?.trim() ?? "";
      const detailPks = [...onclick.matchAll(
        /\bfn_LinkApiRequest\s*\(\s*(["'])(.*?)\1\s*\)/g,
      )].map((match) => match[2] ?? "");
      if (detailPks.includes(publicDataDetailPk)) {
        matchingDetailCandidates.push(
          exactHttpUrl(href, "https://www.data.go.kr"),
        );
        return;
      }
      if (
        detailPks.length === 0 &&
        !onclick.includes("fn_LinkApiRequest") &&
        $(link).hasClass("link-api-btn")
      ) {
        unscopedPrimaryCandidates.push(
          exactHttpUrl(href, "https://www.data.go.kr"),
        );
      }
    },
  );
  const fallbackCandidates = matchingDetailCandidates.length > 0
    ? matchingDetailCandidates
    : unscopedPrimaryCandidates;
  const result = distinctExact(
    fallbackCandidates,
    matchingDetailCandidates.length > 0
      ? "current-detail LINK fallback URL"
      : "unscoped primary LINK fallback URL",
  );
  if (!result) {
    throw new Error("LINK API page is missing an official outbound HTTP(S) URL");
  }
  return result;
}

export function parseDataGoApiContractPage(
  html: string,
  expectedPublicDataPk?: string,
): DataGoApiContractPage {
  const $ = load(html);
  const publicDataPk = normalizeText($("#publicDataPk").first().attr("value") ?? "");
  const publicDataDetailPk = normalizeText(
    $("#publicDataDetailPk").first().attr("value") ?? "",
  );
  if (!/^\d+$/.test(publicDataPk)) {
    throw new Error("data.go.kr API page is missing numeric #publicDataPk");
  }
  if (expectedPublicDataPk && publicDataPk !== expectedPublicDataPk) {
    throw new Error(
      `data.go.kr API page ID mismatch: expected ${expectedPublicDataPk}, got ${publicDataPk}`,
    );
  }
  if (!publicDataDetailPk) {
    throw new Error("data.go.kr API page is missing #publicDataDetailPk");
  }

  const apiType = distinctExact(tableLabelValues($, "API 유형"), "API type");
  const operationBySequence = new Map<string, DataGoApiOperationIndexRow>();
  let rawOperationOptionCount = 0;
  let parsedOperationOptionCount = 0;
  $("#open_api_detail_select option").each((_index, option) => {
    rawOperationOptionCount += 1;
    const sequence = normalizeText($(option).attr("value") ?? "");
    const title = normalizeText($(option).text());
    if (!/^\d+$/.test(sequence)) {
      throw new Error(
        `MALFORMED_LEGACY_OPERATION_OPTION: non-numeric sequence ${JSON.stringify(sequence)}`,
      );
    }
    if (!title) {
      throw new Error(
        `MALFORMED_LEGACY_OPERATION_OPTION: empty title for sequence ${sequence}`,
      );
    }
    parsedOperationOptionCount += 1;
    const previous = operationBySequence.get(sequence);
    if (previous && previous.title !== title) {
      throw new Error(`Conflicting data.go.kr operation title for ${sequence}`);
    }
    operationBySequence.set(sequence, { sequence, title });
  });
  const operationIndex = [...operationBySequence.values()].sort((left, right) =>
    left.sequence.localeCompare(right.sequence, "en", { numeric: true }),
  );
  if (parsedOperationOptionCount !== rawOperationOptionCount) {
    throw new Error(
      `LEGACY_OPERATION_INDEX_COUNT_MISMATCH:raw=${rawOperationOptionCount}:parsed=${parsedOperationOptionCount}`,
    );
  }
  const embeddedSwagger = parseEmbeddedSwagger(html);
  const externalSwaggerUrl = parseExternalSwaggerUrl(html, publicDataPk);
  const catalogMetadataUrl = parseCatalogMetadataUrl($, html, publicDataPk);
  const temporaryServiceSuspension = hasTemporaryApiServiceSuspension($);
  const outboundLinkUrl = parseOutboundLinkUrl(
    $,
    apiType,
    publicDataDetailPk,
  );
  // The portal emits metadata-only Swagger shells (info/host but paths={})
  // beside some LINK records. Such a shell cannot describe an operation and
  // must not override or conflict with the explicit official LINK target.
  const inlineSwagger =
    outboundLinkUrl !== null &&
    embeddedSwagger !== null &&
    isSwaggerMetadataShell(embeddedSwagger)
      ? null
      : embeddedSwagger;
  const declaredModes = [inlineSwagger, externalSwaggerUrl, outboundLinkUrl].filter(
    (value) => value !== null,
  ).length;
  if (declaredModes > 1) {
    throw new Error("Conflicting LINK/inline/external contract modes in API page");
  }
  const contractMode: DataGoApiContractMode = outboundLinkUrl
    ? "LINK"
    : inlineSwagger
      ? "INLINE_SWAGGER"
      : externalSwaggerUrl
        ? "EXTERNAL_SWAGGER"
        : operationIndex.length > 0
          ? "LEGACY_OPERATION_FRAGMENTS"
          : "UNKNOWN";
  return {
    publicDataPk,
    publicDataDetailPk,
    apiType,
    operationIndex,
    inlineSwagger,
    externalSwaggerUrl,
    catalogMetadataUrl,
    temporaryServiceSuspension,
    outboundLinkUrl,
    contractMode,
  };
}

export function classifyDataGoApiPageAvailability(
  status: number,
  body: string,
): DataGoPageAvailability {
  const $ = load(body);
  const publicDataPk = normalizeText(
    $("#publicDataPk").first().attr("value") ?? "",
  );
  const publicDataDetailPk = normalizeText(
    $("#publicDataDetailPk").first().attr("value") ?? "",
  );
  const hasValidIdentity =
    /^\d+$/.test(publicDataPk) && publicDataDetailPk.length > 0;
  const hasLegacyOperation = $("#open_api_detail_select option").toArray().some(
    (option) => /^\d+$/.test(normalizeText($(option).attr("value") ?? "")),
  );
  const hasInlineSwagger =
    /var\s+swaggerJson\s*=\s*`\s*\{/m.test(body);
  const hasExternalSwagger =
    /var\s+swaggerUrl\s*=\s*(["'])\s*(?:https?:\/\/|\/)[^"']+\1/m.test(
      body,
    );
  const hasLinkContract = $(
    "a.link-api-btn[href], a[onclick*='fn_LinkApiRequest'][href]",
  )
    .toArray()
    .some((link) => {
      const href = $(link).attr("href")?.trim() ?? "";
      try {
        const parsed = new URL(href, "https://www.data.go.kr");
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    });
  const hasValidIdentityOrContract =
    hasValidIdentity ||
    hasLegacyOperation ||
    hasInlineSwagger ||
    hasExternalSwagger ||
    hasLinkContract;
  const marker = WITHDRAWN_MARKERS.find((pattern) => pattern.test(body));
  if (marker && !hasValidIdentityOrContract) {
    return {
      state: "WITHDRAWN",
      reason: `PORTAL_REMOVAL_SHELL:HTTP_${status}:${marker.source}`,
      retryable: false,
    };
  }
  if (status >= 200 && status < 300) {
    return { state: "AVAILABLE", reason: `HTTP_${status}`, retryable: false };
  }
  const retryable = status === 408 || status === 425 || status === 429 || status >= 500;
  return {
    state: "UPSTREAM_MISSING",
    reason: `HTTP_${status}`,
    retryable,
  };
}

function tableAfterHeading(
  $: ReturnType<typeof load>,
  englishHeading: string,
): ReturnType<ReturnType<typeof load>> {
  const heading = $("h4")
    .filter((_index, element) => $(element).text().includes(englishHeading))
    .first();
  return heading.nextAll(".col-table").first();
}

function parseLegacyFields(
  $: ReturnType<typeof load>,
  englishHeading: string,
): {
  fields: DataGoLegacyField[];
  availability: DataGoLegacyFieldAvailability;
} {
  const table = tableAfterHeading($, englishHeading);
  if (table.length === 0) {
    return { fields: [], availability: "TABLE_MISSING" };
  }
  const fields: DataGoLegacyField[] = [];
  const rows = table.find("tbody tr");
  let meaningfulRowCount = 0;
  let portalNoResults = false;
  rows.each((rowIndex, row) => {
    const cells = $(row)
      .find("td")
      .map((_cellIndex, cell) => normalizeText($(cell).text()))
      .get();
    if (cells.length === 1 && cells[0] === "검색 결과가 없습니다.") {
      if (rows.length !== 1) {
        throw new Error(
          `MALFORMED_LEGACY_FIELD_ROW:${englishHeading}:row=${rowIndex + 1}:PORTAL_NO_RESULTS_MIXED_WITH_OTHER_ROWS`,
        );
      }
      portalNoResults = true;
      return;
    }
    if (cells.length < 6) {
      throw new Error(
        `MALFORMED_LEGACY_FIELD_ROW:${englishHeading}:row=${rowIndex + 1}:expected>=6:actual=${cells.length}`,
      );
    }
    if (cells.slice(0, 6).every((cell) => cell === "")) return;
    meaningfulRowCount += 1;
    const divisionLabel = cells[3] ?? "";
    const name = cells[1] ?? "";
    if (!name) {
      throw new Error(
        `MALFORMED_LEGACY_FIELD_ROW:${englishHeading}:row=${rowIndex + 1}:empty-wire-name`,
      );
    }
    fields.push({
      koreanName: cells[0] ?? "",
      name,
      size: cells[2] || null,
      required:
        normalizeText(divisionLabel) === "1" ||
        /필수|required/i.test(divisionLabel),
      divisionLabel,
      // The portal sometimes renders an issued key example in this cell. The
      // wire variable and its location are part of the contract; the key is not.
      sample: AUTH_NAME.test(name) ? null : cells[4] || null,
      description: cells[5] ?? "",
    });
  });
  if (fields.length !== meaningfulRowCount) {
    throw new Error(
      `LEGACY_FIELD_ROW_COUNT_MISMATCH:${englishHeading}:meaningful=${meaningfulRowCount}:parsed=${fields.length}`,
    );
  }
  return {
    fields,
    availability: portalNoResults ? "PORTAL_NO_RESULTS" : "AVAILABLE",
  };
}

function labeledListValue(
  $: ReturnType<typeof load>,
  label: string,
): string | null {
  let result: string | null = null;
  $(".box-gray li").each((_index, item) => {
    if (result !== null) return;
    const strong = normalizeText($(item).find("strong").first().text());
    if (strong !== label) return;
    const clone = $(item).clone();
    clone.find("strong").first().remove();
    result = normalizeText(clone.text()) || null;
  });
  return result;
}

function protocolFromUrl(value: string): DataGoTransportProtocol | null {
  try {
    const protocol = new URL(value).protocol;
    if (protocol === "http:") return "HTTP";
    if (protocol === "https:") return "HTTPS";
  } catch {
    return null;
  }
  return null;
}

function authVariable(
  name: string,
  location: DataGoAuthenticationVariable["location"],
  required: boolean | null,
  source: DataGoAuthenticationVariable["source"],
): DataGoAuthenticationVariable {
  return {
    name,
    location,
    required,
    schemeType: "apiKey",
    source,
    securitySchemeName: null,
    httpScheme: null,
    bearerFormat: null,
    openIdConnectUrl: null,
    scopes: [],
  };
}

export function parseDataGoLegacyOperationContract(
  html: string,
  identity: { apiId: string; sequence: string; title: string },
): DataGoLegacyOperationContract {
  if (!/^\d+$/.test(identity.apiId) || !/^\d+$/.test(identity.sequence)) {
    throw new Error("Legacy operation identity must use numeric IDs");
  }
  if (!normalizeText(identity.title)) {
    throw new Error("Legacy operation identity must include a non-empty title");
  }
  const $ = load(html);
  const root = $("#open-api-detail-result").first();
  if (root.length === 0) {
    throw new Error("data.go.kr operation fragment is missing #open-api-detail-result");
  }
  const rootHtml = root.toString();
  const scoped = load(rootHtml);
  const description = normalizeText(scoped("h4.tit").first().text());
  const extractHttpUrls = (value: string): string[] =>
    [
      ...new Set(
        (value.match(/https?:\/\/[^\s<>'"]+/gi) ?? [])
          .map((candidate) => candidate.replace(/[),.;]+$/, ""))
          .map((candidate) => exactHttpUrl(candidate)),
      ),
    ].sort();
  const requestUrls = extractHttpUrls(
    labeledListValue(scoped, "요청주소") ?? "",
  );
  const serviceUrls = extractHttpUrls(
    labeledListValue(scoped, "서비스URL") ?? "",
  );
  // 요청주소 is the operation-specific endpoint on the official portal.
  // Older fragments sometimes omit it, so service URL remains the exact
  // fallback evidence; no path is synthesized by joining strings.
  const endpointTemplates =
    requestUrls.length > 0 ? requestUrls : serviceUrls;
  const requestFieldResult = parseLegacyFields(scoped, "Request Parameter");
  const responseFieldResult = parseLegacyFields(scoped, "Response Element");
  const requestParameters = requestFieldResult.fields;
  const responseElements = responseFieldResult.fields;
  const authByName = new Map<string, DataGoAuthenticationVariable>();
  for (const field of requestParameters) {
    if (AUTH_NAME.test(field.name)) {
      authByName.set(
        field.name.toLowerCase(),
        authVariable(field.name, "query", field.required, "DECLARED_PARAMETER"),
      );
    }
  }
  // On the live portal this script is a sibling immediately after
  // #open-api-detail-result, not a child of it. Scan the returned fragment while
  // keeping all descriptive/table parsing scoped to the result root.
  for (const match of html.matchAll(
    /(?:dataObj\.|paramtrNm\s*=\s*["'])(service[_-]?key|api[_-]?key|auth[_-]?key|cert[_-]?key|access[_-]?token)/gi,
  )) {
    const name = match[1] ?? "";
    if (name && !authByName.has(name.toLowerCase())) {
      authByName.set(
        name.toLowerCase(),
        authVariable(name, "query", true, "PORTAL_SAMPLE_CODE"),
      );
    }
  }
  const protocols = [
    ...new Set(
      endpointTemplates
        .map(protocolFromUrl)
        .filter((value): value is DataGoTransportProtocol => value !== null),
    ),
  ].sort();
  const authentication: DataGoAuthenticationContract = {
    required: authByName.size > 0 ? true : null,
    variables: [...authByName.values()].sort((left, right) =>
      left.name.localeCompare(right.name),
    ),
    securityRequirements: null,
  };
  const stable = {
    apiId: identity.apiId,
    sequence: identity.sequence,
    title: normalizeText(identity.title),
    description,
    approvalProcedure: labeledListValue(scoped, "활용승인 절차"),
    trafficPolicy: labeledListValue(scoped, "신청가능 트래픽"),
    httpMethod: null,
    requestUrls,
    serviceUrls,
    endpointTemplates,
    protocols,
    authentication,
    requestParameters,
    responseElements,
    requestFieldAvailability: requestFieldResult.availability,
    responseFieldAvailability: responseFieldResult.availability,
  } as const;
  return {
    ...stable,
    complete:
      stable.title.length > 0 &&
      description.length > 0 &&
      endpointTemplates.length > 0 &&
      (requestParameters.length > 0 || responseElements.length > 0),
    contractSha256: createHash("sha256").update(canonicalJson(stable)).digest("hex"),
  };
}

function stringArray(value: unknown, label = "string array"): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array when declared`);
  }
  return value.map((item, index) => {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error(`${label} contains a non-string or empty value at ${index}`);
    }
    return item.trim();
  }).sort();
}

function joinUrlParts(...parts: string[]): string {
  const [first = "", ...rest] = parts;
  return (
    first.replace(/\/+$/, "") +
    rest.map((part) => `/${part.replace(/^\/+|\/+$/g, "")}`).join("")
  );
}

function positiveBudget(
  value: number | undefined,
  fallback: number,
  label: string,
): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return result;
}

function createSwaggerNormalizationContext(
  spec: Record<string, unknown>,
  options: DataGoSwaggerNormalizationOptions,
): SwaggerNormalizationContext {
  const context: SwaggerNormalizationContext = {
    spec,
    documentUrl: options.documentUrl
      ? exactHttpUrl(options.documentUrl)
      : null,
    maxDocumentNodes: positiveBudget(
      options.maxDocumentNodes,
      DEFAULT_SWAGGER_BUDGETS.maxDocumentNodes,
      "maxDocumentNodes",
    ),
    maxReferenceResolutions: positiveBudget(
      options.maxReferenceResolutions,
      DEFAULT_SWAGGER_BUDGETS.maxReferenceResolutions,
      "maxReferenceResolutions",
    ),
    maxFields: positiveBudget(
      options.maxFields,
      DEFAULT_SWAGGER_BUDGETS.maxFields,
      "maxFields",
    ),
    maxDepth: positiveBudget(
      options.maxDepth,
      DEFAULT_SWAGGER_BUDGETS.maxDepth,
      "maxDepth",
    ),
    documentNodes: 0,
    referenceResolutions: 0,
    fields: 0,
  };
  const visited = new WeakSet<object>();
  const active = new WeakSet<object>();
  const visit = (value: unknown, depth: number, path: string): void => {
    context.documentNodes += 1;
    if (context.documentNodes > context.maxDocumentNodes) {
      throw new Error(
        `OPENAPI_NODE_BUDGET_EXCEEDED:${context.maxDocumentNodes}:at=${path}`,
      );
    }
    if (depth > context.maxDepth) {
      throw new Error(`OPENAPI_DEPTH_BUDGET_EXCEEDED:${context.maxDepth}:at=${path}`);
    }
    if (value === null || typeof value !== "object") return;
    const objectValue = value as object;
    if (active.has(objectValue)) {
      throw new Error(`CYCLIC_OPENAPI_OBJECT_GRAPH:at=${path}`);
    }
    if (visited.has(objectValue)) return;
    visited.add(objectValue);
    active.add(objectValue);
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, depth + 1, `${path}/${index}`));
    } else {
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        visit(item, depth + 1, `${path}/${key}`);
      }
    }
    active.delete(objectValue);
  };
  visit(spec, 0, "#");
  return context;
}

function documentUrlForBase(
  context: SwaggerNormalizationContext,
  reason: string,
): string {
  if (!context.documentUrl) {
    throw new Error(`OPENAPI_DOCUMENT_URL_REQUIRED:${reason}`);
  }
  return context.documentUrl;
}

function exactEndpointBase(value: string, base: string | undefined, label: string): string {
  let result: string;
  try {
    result = exactHttpUrl(value, base);
  } catch (error) {
    throw new Error(
      `${label}:${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = new URL(result);
  if (parsed.search || parsed.hash) {
    throw new Error(`${label}: endpoint base must not contain query or fragment`);
  }
  return result;
}

function swagger2Bases(context: SwaggerNormalizationContext): string[] {
  const { spec } = context;
  const hasHost = Object.prototype.hasOwnProperty.call(spec, "host");
  const rawHost = optionalText(spec.host);
  if (hasHost && !rawHost) throw new Error("SWAGGER_2_HOST_MALFORMED");
  if (
    rawHost &&
    (rawHost.includes("?") ||
      rawHost.includes("#") ||
      rawHost.includes("@") ||
      rawHost.includes("\\") ||
      rawHost.includes("://"))
  ) {
    throw new Error(`SWAGGER_2_HOST_MALFORMED:${rawHost}`);
  }

  let schemes: string[];
  if (spec.schemes === undefined || (Array.isArray(spec.schemes) && spec.schemes.length === 0)) {
    const documentUrl = new URL(
      documentUrlForBase(context, "Swagger 2 schemes are omitted"),
    );
    schemes = [documentUrl.protocol.slice(0, -1)];
  } else {
    if (!Array.isArray(spec.schemes)) {
      throw new Error("SWAGGER_2_SCHEMES_MALFORMED: expected an array");
    }
    schemes = spec.schemes.map((scheme, index) => {
      if (typeof scheme !== "string") {
        throw new Error(`SWAGGER_2_SCHEMES_MALFORMED:index=${index}`);
      }
      const normalized = scheme.trim().toLowerCase();
      if (normalized !== "http" && normalized !== "https") {
        throw new Error(`SWAGGER_2_SCHEME_UNSUPPORTED:${scheme}`);
      }
      return normalized;
    });
  }

  const host = rawHost ?? new URL(
    documentUrlForBase(context, "Swagger 2 host is omitted"),
  ).host;
  const hasBasePath = Object.prototype.hasOwnProperty.call(spec, "basePath");
  const basePath = optionalText(spec.basePath) ?? "";
  if (hasBasePath && typeof spec.basePath !== "string") {
    throw new Error("SWAGGER_2_BASE_PATH_MALFORMED");
  }
  return [...new Set(schemes)].map((scheme) =>
    exactEndpointBase(
      joinUrlParts(`${scheme}://${host}`, basePath),
      undefined,
      "SWAGGER_2_ENDPOINT_BASE_INVALID",
    ),
  ).sort();
}

function expandOpenApiServerUrl(
  server: Record<string, unknown>,
  label: string,
): string {
  const rawUrl = optionalText(server.url);
  if (!rawUrl) throw new Error(`${label}: missing non-empty url`);
  if (
    Object.prototype.hasOwnProperty.call(server, "variables") &&
    !optionalRecord(server.variables)
  ) {
    throw new Error(`${label}: variables must be an object when declared`);
  }
  const variables = optionalRecord(server.variables) ?? {};
  const expanded = rawUrl.replaceAll(/\{([^{}]+)\}/g, (_match, rawName: string) => {
    const name = rawName.trim();
    const variable = optionalRecord(variables[name]);
    const defaultValue = variable?.default;
    if (typeof defaultValue !== "string") {
      throw new Error(`${label}: server variable ${name} is missing a string default`);
    }
    return defaultValue;
  });
  if (/[{}]/.test(expanded)) {
    throw new Error(`${label}: unresolved or malformed server URL template`);
  }
  return expanded;
}

function openApi3Bases(
  context: SwaggerNormalizationContext,
  serversValue: unknown,
  label: string,
): string[] {
  const rawServers = serversValue === undefined
    ? [{ url: "/" }]
    : serversValue;
  if (!Array.isArray(rawServers) || rawServers.length === 0) {
    throw new Error(`${label}: servers must be a non-empty array when declared`);
  }
  const bases = rawServers.map((rawServer, index) => {
    const server = resolveLocalReference(
      context,
      rawServer,
      `${label}/servers/${index}`,
    );
    if (!server) throw new Error(`${label}: server ${index} must be an object`);
    const expanded = expandOpenApiServerUrl(server, `${label}/servers/${index}`);
    const absolute = /^[A-Za-z][A-Za-z\d+.-]*:/.test(expanded);
    return exactEndpointBase(
      expanded,
      absolute
        ? undefined
        : documentUrlForBase(context, `${label} has a relative server URL`),
      "OPENAPI_3_SERVER_URL_INVALID",
    );
  });
  return [...new Set(bases)].sort();
}

function decodePointer(value: string): string {
  return value.replaceAll("~1", "/").replaceAll("~0", "~");
}

function localReferenceTarget(
  context: SwaggerNormalizationContext,
  reference: string,
  usage: string,
): unknown {
  if (reference === "#") return context.spec;
  if (!reference.startsWith("#/")) {
    if (reference.startsWith("#")) {
      throw new Error(`MALFORMED_LOCAL_REF:${reference}:at=${usage}`);
    }
    throw new Error(`EXTERNAL_REF_UNSUPPORTED:${reference}:at=${usage}`);
  }
  let cursor: unknown = context.spec;
  for (const rawPart of reference.slice(2).split("/")) {
    let part: string;
    try {
      part = decodePointer(decodeURIComponent(rawPart));
    } catch {
      throw new Error(`MALFORMED_LOCAL_REF_ENCODING:${reference}:at=${usage}`);
    }
    if (Array.isArray(cursor)) {
      if (!/^\d+$/.test(part) || Number(part) >= cursor.length) {
        throw new Error(`UNRESOLVED_LOCAL_REF:${reference}:at=${usage}`);
      }
      cursor = cursor[Number(part)];
      continue;
    }
    const current = optionalRecord(cursor);
    if (!current || !Object.prototype.hasOwnProperty.call(current, part)) {
      throw new Error(`UNRESOLVED_LOCAL_REF:${reference}:at=${usage}`);
    }
    cursor = current[part];
  }
  return cursor;
}

function resolveLocalReference(
  context: SwaggerNormalizationContext,
  value: unknown,
  usage: string,
  chain: readonly string[] = [],
): Record<string, unknown> | null {
  const item = optionalRecord(value);
  if (!item) return null;
  if (!Object.prototype.hasOwnProperty.call(item, "$ref")) return item;
  const reference = optionalText(item.$ref);
  if (!reference) throw new Error(`MALFORMED_REF:at=${usage}`);
  context.referenceResolutions += 1;
  if (context.referenceResolutions > context.maxReferenceResolutions) {
    throw new Error(
      `OPENAPI_REF_BUDGET_EXCEEDED:${context.maxReferenceResolutions}:at=${usage}`,
    );
  }
  if (chain.includes(reference)) {
    throw new Error(
      `CYCLIC_REF_UNSUPPORTED:${[...chain, reference].join(" -> ")}:at=${usage}`,
    );
  }
  const target = localReferenceTarget(context, reference, usage);
  const targetRecord = optionalRecord(target);
  if (!targetRecord) {
    throw new Error(`REF_TARGET_NOT_OBJECT:${reference}:at=${usage}`);
  }
  return resolveLocalReference(
    context,
    targetRecord,
    usage,
    [...chain, reference],
  ) ?? targetRecord;
}

function validateAllDocumentReferences(context: SwaggerNormalizationContext): void {
  const visited = new WeakSet<object>();
  const visit = (value: unknown, path: string): void => {
    if (value === null || typeof value !== "object") return;
    const objectValue = value as object;
    if (visited.has(objectValue)) return;
    visited.add(objectValue);
    if (!Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, "$ref")) {
      resolveLocalReference(context, value, path);
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}/${index}`));
    } else {
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        visit(item, `${path}/${key}`);
      }
    }
  };
  visit(context.spec, "#");
}

function schemaType(schema: Record<string, unknown> | null): string | null {
  if (!schema) return null;
  const direct = optionalText(schema.type);
  if (direct) return direct;
  if (schema.properties && typeof schema.properties === "object") return "object";
  if (schema.items) return "array";
  return null;
}

function fieldFromSchema(
  context: SwaggerNormalizationContext,
  schema: Record<string, unknown>,
  values: {
    name: string;
    path: string;
    location: string;
    required: boolean | null;
    statusCode?: string | null;
    mediaType?: string | null;
  },
): DataGoSwaggerField {
  context.fields += 1;
  if (context.fields > context.maxFields) {
    throw new Error(`OPENAPI_FIELD_BUDGET_EXCEEDED:${context.maxFields}:at=${values.path}`);
  }
  return {
    ...values,
    statusCode: values.statusCode ?? null,
    mediaType: values.mediaType ?? null,
    type: schemaType(schema),
    format: optionalText(schema.format),
    description: optionalText(schema.description),
    schemaRef: optionalText(schema.$ref),
    enumValues: Array.isArray(schema.enum) ? schema.enum : [],
    defaultValue: schema.default ?? null,
    example: schema.example ?? null,
  };
}

function flattenSchemaFields(
  normalization: SwaggerNormalizationContext,
  rawSchema: unknown,
  fieldContext: {
    prefix: string;
    location: string;
    required: boolean | null;
    statusCode?: string | null;
    mediaType?: string | null;
  },
  depth = 0,
  references = new Set<string>(),
): DataGoSwaggerField[] {
  if (depth > normalization.maxDepth) {
    throw new Error(
      `OPENAPI_SCHEMA_DEPTH_BUDGET_EXCEEDED:${normalization.maxDepth}:at=${fieldContext.prefix}`,
    );
  }
  const unresolved = optionalRecord(rawSchema);
  if (!unresolved) {
    throw new Error(`OPENAPI_SCHEMA_MALFORMED:at=${fieldContext.prefix}`);
  }
  const reference = optionalText(unresolved.$ref);
  if (Object.prototype.hasOwnProperty.call(unresolved, "$ref") && !reference) {
    throw new Error(`MALFORMED_REF:at=${fieldContext.prefix}`);
  }
  if (reference && references.has(reference)) {
    throw new Error(
      `CYCLIC_REF_UNSUPPORTED:${[...references, reference].join(" -> ")}:at=${fieldContext.prefix}`,
    );
  }
  const nextReferences = new Set(references);
  if (reference) nextReferences.add(reference);
  const schema = resolveLocalReference(
    normalization,
    unresolved,
    `schema:${fieldContext.prefix}`,
  ) ?? unresolved;
  const results: DataGoSwaggerField[] = [];
  for (const combinator of ["allOf", "oneOf", "anyOf"] as const) {
    if (!Array.isArray(schema[combinator])) continue;
    for (const child of schema[combinator]) {
      results.push(
        ...flattenSchemaFields(
          normalization,
          child,
          fieldContext,
          depth + 1,
          nextReferences,
        ),
      );
    }
  }
  const properties = optionalRecord(schema.properties);
  const requiredNames = new Set(
    stringArray(schema.required, `${fieldContext.prefix || "$schema"}.required`),
  );
  if (properties) {
    for (const [name, childRaw] of Object.entries(properties)) {
      const child = resolveLocalReference(
        normalization,
        childRaw,
        `schema:${fieldContext.prefix}/properties/${name}`,
      ) ?? optionalRecord(childRaw);
      if (!child) {
        throw new Error(`OPENAPI_SCHEMA_PROPERTY_MALFORMED:${fieldContext.prefix}.${name}`);
      }
      const path = fieldContext.prefix ? `${fieldContext.prefix}.${name}` : name;
      results.push(
        fieldFromSchema(normalization, child, {
          name,
          path,
          location: fieldContext.location,
          required: requiredNames.has(name),
          statusCode: fieldContext.statusCode,
          mediaType: fieldContext.mediaType,
        }),
      );
      results.push(
        ...flattenSchemaFields(
          normalization,
          childRaw,
          { ...fieldContext, prefix: path, required: requiredNames.has(name) },
          depth + 1,
          nextReferences,
        ),
      );
    }
  }
  if (schemaType(schema) === "array" && schema.items) {
    results.push(
      ...flattenSchemaFields(
        normalization,
        schema.items,
        { ...fieldContext, prefix: `${fieldContext.prefix}[]` },
        depth + 1,
        nextReferences,
      ),
    );
  }
  return results;
}

function normalizedParameterFields(
  context: SwaggerNormalizationContext,
  parameters: unknown[],
): DataGoSwaggerField[] {
  const fields: DataGoSwaggerField[] = [];
  for (const [index, rawParameter] of parameters.entries()) {
    const parameter = resolveLocalReference(
      context,
      rawParameter,
      `parameters/${index}`,
    );
    if (!parameter) throw new Error(`OPENAPI_PARAMETER_MALFORMED:index=${index}`);
    if (
      Object.prototype.hasOwnProperty.call(parameter, "required") &&
      typeof parameter.required !== "boolean"
    ) {
      throw new Error(`OPENAPI_PARAMETER_REQUIRED_MALFORMED:index=${index}`);
    }
    if (
      Object.prototype.hasOwnProperty.call(parameter, "schema") &&
      resolveLocalReference(
        context,
        parameter.schema,
        `parameters/${index}/schema`,
      ) === null &&
      optionalRecord(parameter.schema) === null
    ) {
      throw new Error(`OPENAPI_PARAMETER_SCHEMA_MALFORMED:index=${index}`);
    }
    const name = optionalText(parameter.name) ?? "$parameter";
    const location = optionalText(parameter.in) ?? "unknown";
    const parameterSchema =
      resolveLocalReference(context, parameter.schema, `parameters/${index}/schema`) ??
      optionalRecord(parameter.schema) ??
      parameter;
    fields.push(
      fieldFromSchema(context, parameterSchema, {
        name,
        path: name,
        location,
        required:
          typeof parameter.required === "boolean" ? parameter.required : null,
      }),
    );
    if (parameter.schema) {
      fields.push(
        ...flattenSchemaFields(context, parameter.schema, {
          prefix: name,
          location,
          required:
            typeof parameter.required === "boolean" ? parameter.required : null,
        }),
      );
    }
  }
  return fields;
}

function requestBodyFields(
  context: SwaggerNormalizationContext,
  requestBodyValue: unknown,
): DataGoSwaggerField[] {
  if (requestBodyValue === undefined) return [];
  const requestBody = resolveLocalReference(context, requestBodyValue, "requestBody");
  if (!requestBody) throw new Error("OPENAPI_REQUEST_BODY_MALFORMED");
  if (
    Object.prototype.hasOwnProperty.call(requestBody, "required") &&
    typeof requestBody.required !== "boolean"
  ) {
    throw new Error("OPENAPI_REQUEST_BODY_REQUIRED_MALFORMED");
  }
  const hasContent = Object.prototype.hasOwnProperty.call(requestBody, "content");
  const content = optionalRecord(requestBody.content);
  if (hasContent && !content) {
    throw new Error("OPENAPI_REQUEST_BODY_CONTENT_MALFORMED");
  }
  if (!content) return [];
  const fields: DataGoSwaggerField[] = [];
  for (const [mediaType, rawMedia] of Object.entries(content)) {
    const media = optionalRecord(rawMedia);
    if (!media) throw new Error(`OPENAPI_MEDIA_TYPE_MALFORMED:${mediaType}`);
    if (!Object.prototype.hasOwnProperty.call(media, "schema")) continue;
    const schema = resolveLocalReference(
      context,
      media.schema,
      `requestBody/content/${mediaType}/schema`,
    ) ?? optionalRecord(media.schema);
    if (!schema) {
      throw new Error(`OPENAPI_REQUEST_BODY_SCHEMA_MALFORMED:${mediaType}`);
    }
    fields.push(
      fieldFromSchema(context, schema, {
        name: "$body",
        path: "$body",
        location: "body",
        required:
          typeof requestBody.required === "boolean" ? requestBody.required : null,
        mediaType,
      }),
    );
    fields.push(
      ...flattenSchemaFields(context, media.schema, {
        prefix: "$body",
        location: "body",
        required:
          typeof requestBody.required === "boolean" ? requestBody.required : null,
        mediaType,
      }),
    );
  }
  return fields;
}

function normalizedResponseFields(
  context: SwaggerNormalizationContext,
  responses: Record<string, unknown>,
  isSwagger2: boolean,
  produces: string[],
): DataGoSwaggerField[] {
  const fields: DataGoSwaggerField[] = [];
  for (const [statusCode, rawResponse] of Object.entries(responses)) {
    const response = resolveLocalReference(
      context,
      rawResponse,
      `responses/${statusCode}`,
    );
    if (!response) throw new Error(`OPENAPI_RESPONSE_MALFORMED:${statusCode}`);
    if (
      Object.prototype.hasOwnProperty.call(response, "schema") &&
      resolveLocalReference(
        context,
        response.schema,
        `responses/${statusCode}/schema`,
      ) === null &&
      optionalRecord(response.schema) === null
    ) {
      throw new Error(`OPENAPI_RESPONSE_SCHEMA_MALFORMED:${statusCode}`);
    }
    if (isSwagger2 && response.schema !== undefined) {
      const mediaTypes = produces.length > 0 ? produces : [null];
      for (const mediaType of mediaTypes) {
        fields.push(
          ...flattenSchemaFields(context, response.schema, {
            prefix: "$response",
            location: "response",
            required: null,
            statusCode,
            mediaType,
          }),
        );
      }
      continue;
    }
    const content = optionalRecord(response.content);
    if (Object.prototype.hasOwnProperty.call(response, "content") && !content) {
      throw new Error(`OPENAPI_RESPONSE_CONTENT_MALFORMED:${statusCode}`);
    }
    if (!content) continue;
    if (Object.keys(content).length === 0) {
      throw new Error(`OPENAPI_RESPONSE_CONTENT_EMPTY:${statusCode}`);
    }
    for (const [mediaType, rawMedia] of Object.entries(content)) {
      const media = optionalRecord(rawMedia);
      if (!media) {
        throw new Error(`OPENAPI_RESPONSE_MEDIA_TYPE_MALFORMED:${statusCode}:${mediaType}`);
      }
      if (!Object.prototype.hasOwnProperty.call(media, "schema")) continue;
      if (
        resolveLocalReference(
          context,
          media.schema,
          `responses/${statusCode}/content/${mediaType}/schema`,
        ) === null &&
        optionalRecord(media.schema) === null
      ) {
        throw new Error(
          `OPENAPI_RESPONSE_SCHEMA_MALFORMED:${statusCode}:${mediaType}`,
        );
      }
      fields.push(
        ...flattenSchemaFields(context, media.schema, {
          prefix: "$response",
          location: "response",
          required: null,
          statusCode,
          mediaType,
        }),
      );
    }
  }
  const unique = new Map<string, DataGoSwaggerField>();
  for (const field of fields) {
    unique.set(
      `${field.statusCode}\0${field.mediaType}\0${field.location}\0${field.path}`,
      field,
    );
  }
  return [...unique.values()].sort(
    (left, right) =>
      (left.statusCode ?? "").localeCompare(right.statusCode ?? "") ||
      (left.mediaType ?? "").localeCompare(right.mediaType ?? "") ||
      left.path.localeCompare(right.path),
  );
}

function securitySchemeDefinitions(
  spec: Record<string, unknown>,
  isSwagger2: boolean,
): Record<string, unknown> {
  if (isSwagger2) {
    const definitions = optionalRecord(spec.securityDefinitions);
    if (
      Object.prototype.hasOwnProperty.call(spec, "securityDefinitions") &&
      !definitions
    ) {
      throw new Error("SWAGGER_SECURITY_DEFINITIONS_MALFORMED");
    }
    return definitions ?? {};
  }
  const components = optionalRecord(spec.components);
  if (Object.prototype.hasOwnProperty.call(spec, "components") && !components) {
    throw new Error("OPENAPI_COMPONENTS_MALFORMED");
  }
  const definitions = optionalRecord(components?.securitySchemes);
  if (
    components &&
    Object.prototype.hasOwnProperty.call(components, "securitySchemes") &&
    !definitions
  ) {
    throw new Error("OPENAPI_SECURITY_SCHEMES_MALFORMED");
  }
  return definitions ?? {};
}

function normalizedAuthentication(
  context: SwaggerNormalizationContext,
  operation: Record<string, unknown>,
  requestFields: DataGoSwaggerField[],
  isSwagger2: boolean,
): DataGoAuthenticationContract {
  const hasOperationSecurity = Object.prototype.hasOwnProperty.call(
    operation,
    "security",
  );
  const effectiveSecurity = hasOperationSecurity
    ? operation.security
    : context.spec.security;
  if (effectiveSecurity !== undefined && !Array.isArray(effectiveSecurity)) {
    throw new Error("OPENAPI_SECURITY_REQUIREMENTS_MALFORMED: expected an array");
  }
  const anonymousAlternative =
    Array.isArray(effectiveSecurity) &&
    effectiveSecurity.some((value) => {
      const requirement = optionalRecord(value);
      return requirement !== null && Object.keys(requirement).length === 0;
    });
  const variables = new Map<string, DataGoAuthenticationVariable>();
  for (const field of requestFields) {
    if (!AUTH_NAME.test(field.name)) continue;
    const location = ["query", "header", "path", "cookie", "body"].includes(
      field.location,
    )
      ? (field.location as DataGoAuthenticationVariable["location"])
      : "unknown";
    variables.set(
      `PARAMETER\0${location}\0${field.name}`,
      authVariable(field.name, location, field.required, "DECLARED_PARAMETER"),
    );
  }
  const definitions = securitySchemeDefinitions(context.spec, isSwagger2);
  if (Array.isArray(effectiveSecurity)) {
    for (const [requirementIndex, requirementValue] of effectiveSecurity.entries()) {
      const requirement = optionalRecord(requirementValue);
      if (!requirement) {
        throw new Error(
          `OPENAPI_SECURITY_REQUIREMENT_MALFORMED:index=${requirementIndex}`,
        );
      }
      for (const [schemeName, rawScopes] of Object.entries(requirement)) {
        const rawScheme = definitions[schemeName];
        if (rawScheme === undefined) {
          throw new Error(`OPENAPI_SECURITY_SCHEME_UNRESOLVED:${schemeName}`);
        }
        const scheme = resolveLocalReference(
          context,
          rawScheme,
          `security/${requirementIndex}/${schemeName}`,
        ) ?? optionalRecord(rawScheme);
        if (!scheme) {
          throw new Error(`OPENAPI_SECURITY_SCHEME_MALFORMED:${schemeName}`);
        }
        if (
          !Array.isArray(rawScopes) ||
          rawScopes.some((scope) => typeof scope !== "string")
        ) {
          throw new Error(`OPENAPI_SECURITY_SCOPES_MALFORMED:${schemeName}`);
        }
        const type = optionalText(scheme.type) ?? "unknown";
        const declaredLocation = optionalText(scheme.in);
        const location = ["query", "header", "path", "cookie"].includes(
          declaredLocation ?? "",
        )
          ? (declaredLocation as DataGoAuthenticationVariable["location"])
          : type === "http" || type === "basic" || type === "oauth2"
            ? "header"
            : "unknown";
        const name = optionalText(scheme.name) ?? schemeName;
        variables.set(`SCHEME\0${schemeName}`, {
          name,
          location,
          required: !anonymousAlternative,
          schemeType: type,
          source: "SECURITY_SCHEME",
          securitySchemeName: schemeName,
          httpScheme: optionalText(scheme.scheme) ?? (type === "basic" ? "basic" : null),
          bearerFormat: optionalText(scheme.bearerFormat),
          openIdConnectUrl: optionalText(scheme.openIdConnectUrl),
          scopes: [...rawScopes].sort(),
        });
      }
    }
  }
  const explicitlyNoSecurity =
    Array.isArray(effectiveSecurity) && effectiveSecurity.length === 0;
  const required = explicitlyNoSecurity || anonymousAlternative
    ? false
    : variables.size > 0 ||
        (Array.isArray(effectiveSecurity) && effectiveSecurity.length > 0)
      ? true
      : null;
  return {
    required,
    variables: [...variables.values()].sort(
      (left, right) =>
        left.location.localeCompare(right.location) ||
        left.name.localeCompare(right.name),
    ),
    securityRequirements: effectiveSecurity ?? null,
  };
}

export function normalizeSwaggerOperations(
  input: unknown,
  options: DataGoSwaggerNormalizationOptions = {},
): DataGoSwaggerOperationContract[] {
  const spec = record(input, "swagger/openapi document");
  const context = createSwaggerNormalizationContext(spec, options);
  const isSwagger2 = spec.swagger === "2.0";
  const isOpenApi3 =
    typeof spec.openapi === "string" && spec.openapi.startsWith("3.");
  if (!isSwagger2 && !isOpenApi3) {
    throw new Error("Unsupported Swagger/OpenAPI version");
  }
  validateAllDocumentReferences(context);
  const paths = record(spec.paths, "swagger/openapi paths");
  const rootBases = isSwagger2 ? swagger2Bases(context) : [];
  const contracts: DataGoSwaggerOperationContract[] = [];
  for (const [path, rawPathItem] of Object.entries(paths)) {
    if (!path.startsWith("/")) {
      throw new Error(`OPENAPI_PATH_MALFORMED:${path}`);
    }
    const pathItem = resolveLocalReference(context, rawPathItem, `paths/${path}`) ??
      record(rawPathItem, `path ${path}`);
    const pathItemNonOperationKeys = new Set([
      "$ref",
      "summary",
      "description",
      "servers",
      "parameters",
    ]);
    for (const rawKey of Object.keys(pathItem)) {
      const normalizedKey = rawKey.toLowerCase();
      if (
        HTTP_METHODS.has(normalizedKey) ||
        pathItemNonOperationKeys.has(rawKey) ||
        normalizedKey.startsWith("x-")
      ) {
        continue;
      }
      throw new Error(`OPENAPI_PATH_ITEM_KEY_UNRECOGNIZED:${path}:${rawKey}`);
    }
    if (
      pathItem.parameters !== undefined &&
      !Array.isArray(pathItem.parameters)
    ) {
      throw new Error(`OPENAPI_PATH_PARAMETERS_MALFORMED:${path}`);
    }
    const pathParameters = Array.isArray(pathItem.parameters)
      ? pathItem.parameters
      : [];
    for (const [rawMethod, rawOperation] of Object.entries(pathItem)) {
      const method = rawMethod.toLowerCase();
      if (!HTTP_METHODS.has(method)) continue;
      const operation = resolveLocalReference(
        context,
        rawOperation,
        `paths/${path}/${method}`,
      ) ??
        record(rawOperation, `${method.toUpperCase()} ${path}`);
      if (
        operation.parameters !== undefined &&
        !Array.isArray(operation.parameters)
      ) {
        throw new Error(`OPENAPI_OPERATION_PARAMETERS_MALFORMED:${method}:${path}`);
      }
      const parameters = [
        ...pathParameters,
        ...(Array.isArray(operation.parameters) ? operation.parameters : []),
      ];
      const responses = optionalRecord(operation.responses);
      if (!responses) {
        throw new Error(`OPENAPI_OPERATION_RESPONSES_MALFORMED:${method}:${path}`);
      }
      if (
        Object.prototype.hasOwnProperty.call(operation, "deprecated") &&
        typeof operation.deprecated !== "boolean"
      ) {
        throw new Error(`OPENAPI_OPERATION_DEPRECATED_MALFORMED:${method}:${path}`);
      }
      const operationServers = isOpenApi3
        ? openApi3Bases(
            context,
            Object.prototype.hasOwnProperty.call(operation, "servers")
              ? operation.servers
              : Object.prototype.hasOwnProperty.call(pathItem, "servers")
                ? pathItem.servers
                : spec.servers,
            `${method.toUpperCase()} ${path}`,
          )
        : rootBases;
      const produces = isSwagger2
        ? stringArray(
            operation.produces ?? spec.produces,
            `${method.toUpperCase()} ${path} produces`,
          )
        : Object.keys(
            Object.entries(responses).reduce<Record<string, unknown>>(
              (formats, [statusCode, responseValue]) => {
                const response = resolveLocalReference(
                  context,
                  responseValue,
                  `responses/${statusCode}`,
                );
                const content = optionalRecord(response?.content);
                if (content) Object.assign(formats, content);
                return formats;
              },
              {},
            ),
          ).sort();
      const endpointTemplates = operationServers
        .map((base) => joinUrlParts(base, path))
        .sort();
      const requestFields = [
        ...normalizedParameterFields(context, parameters),
        ...requestBodyFields(context, operation.requestBody),
      ];
      const uniqueRequestFields = new Map<string, DataGoSwaggerField>();
      for (const field of requestFields) {
        uniqueRequestFields.set(
          `${field.location}\0${field.mediaType}\0${field.path}`,
          field,
        );
      }
      const normalizedRequestFields = [...uniqueRequestFields.values()].sort(
        (left, right) =>
          left.location.localeCompare(right.location) ||
          (left.mediaType ?? "").localeCompare(right.mediaType ?? "") ||
          left.path.localeCompare(right.path),
      );
      contracts.push({
        specVersion: isSwagger2 ? "SWAGGER_2" : "OPENAPI_3",
        method: method.toUpperCase(),
        path,
        operationId: optionalText(operation.operationId),
        summary: optionalText(operation.summary),
        description: optionalText(operation.description),
        endpointTemplates,
        protocols: [
          ...new Set(
            endpointTemplates
              .map(protocolFromUrl)
              .filter(
                (value): value is DataGoTransportProtocol => value !== null,
              ),
          ),
        ].sort(),
        parameters,
        requestBody: operation.requestBody ?? null,
        requestFields: normalizedRequestFields,
        responses,
        responseFields: normalizedResponseFields(
          context,
          responses,
          isSwagger2,
          produces,
        ),
        responseStatusCodes: Object.keys(responses).sort(),
        produces,
        security: operation.security ?? spec.security ?? null,
        authentication: normalizedAuthentication(
          context,
          operation,
          normalizedRequestFields,
          isSwagger2,
        ),
        deprecated: operation.deprecated === true,
      });
    }
  }
  return contracts.sort(
    (left, right) =>
      left.path.localeCompare(right.path) || left.method.localeCompare(right.method),
  );
}
