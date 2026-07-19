import { createHash } from "node:crypto";

import { load, type Cheerio, type CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import {
  Headers as UndiciHeaders,
  fetch as undiciFetch,
  type Dispatcher,
} from "undici";

import {
  assertPublicDataGoContractTarget,
  createPinnedDataGoDispatcher,
  type DataGoHostResolver,
  type ValidatedDataGoContractTarget,
} from "./data-go-http-security.js";

export const MND_OPEN_DATA_SOURCE_ID = "mnd-open-data";
export const MND_OPEN_DATA_ORIGIN = "https://opendata.mnd.go.kr";
export const MND_OPEN_DATA_LIST_PATH =
  "/openinf/dataset/datasetlist2.jsp";
export const MND_OPEN_DATA_LIST_URL =
  `${MND_OPEN_DATA_ORIGIN}${MND_OPEN_DATA_LIST_PATH}`;
export const MND_OPEN_DATA_API_DETAIL_PATH =
  "/openinf/openapiview2.jsp";
export const MND_VALUE_API_ORIGIN = "https://openapi.mnd.go.kr";

const DATASET_TABLE_SUMMARY = "Dataset \uBAA9\uB85D";
const META_TABLE_SUMMARY = "\uBA54\uD0C0\uC815\uBCF4 \uB9AC\uC2A4\uD2B8";
const REQUEST_TABLE_SUMMARY = "\uC694\uCCAD\uC778\uC790\uB9AC\uC2A4\uD2B8";
const OUTPUT_TABLE_SUMMARY = "\uCD9C\uB825 \uAC12 \uB9AC\uC2A4\uD2B8";

const LABELS = {
  classification: "\uBD84\uB958\uCCB4\uACC4",
  sourceSystem: "\uC6D0\uBCF8\uC2DC\uC2A4\uD15C",
  keywords: "\uD0A4\uC6CC\uB4DC",
  copyrightOwner: "\uC800\uC791\uAD8C\uC790\uBA85",
  provider: "\uC81C\uACF5\uAE30\uAD00",
  copyrightContact: "\uC800\uC791\uAD8C\uC790\uC5F0\uB77D\uCC98",
  department: "\uC81C\uACF5\uBD80\uC11C",
  thirdPartyRights: "\uC81C3\uC790 \uAD8C\uB9AC \uD3EC\uD568",
  responsiblePerson: "\uB2F4\uB2F9\uC790\uBA85",
  fileType: "\uD30C\uC77C\uC720\uD615",
  responsibleContact: "\uB2F4\uB2F9\uC790\uC5F0\uB77D\uCC98",
  updateFrequency: "\uC5C5\uB370\uC774\uD2B8 \uC8FC\uAE30",
  createdAt: "\uC0DD\uC131\uAE30\uC900\uC77C",
  dataAsOf: "\uB370\uC774\uD130 \uAE30\uC900\uC77C",
  registeredAt: "DATA\uB4F1\uB85D\uC77C",
  license: "\uACF5\uACF5\uC800\uC791\uBB3C-\uACF5\uACF5\uB204\uB9AC \uC720\uD615",
  description: "\uC124\uBA85",
} as const;

const LIST_HEADERS = [
  "\uACF5\uACF5\uC815\uBCF4",
  "\uC11C\uBE44\uC2A4",
  "\uC11C\uBE44\uC2A4\uC720\uD615",
  "\uAE30\uAD00/\uBD84\uB958",
  "\uCD5C\uC885\uC218\uC815\uC77C",
  "\uC870\uD68C\uC218",
] as const;

const REQUEST_HEADERS = [
  "\uBCC0\uC218\uBA85",
  "\uD0C0\uC785",
  "\uBCC0\uC218\uC124\uBA85",
  "\uAC12\uC124\uBA85",
] as const;
const OUTPUT_HEADERS = [
  "No",
  "\uCD9C\uB825\uBA85",
  "\uCD9C\uB825 \uC124\uBA85",
] as const;
const REQUIRED_REQUEST_FIELDS = [
  "KEY",
  "TYPE",
  "SERVICE",
  "START_INDEX",
  "END_INDEX",
] as const;

export type MndServiceFormat = "S" | "A" | "M" | "F" | "L" | "C";

const FORMAT_NAMES: Readonly<Record<MndServiceFormat, string>> = {
  S: "Sheet",
  A: "OpenAPI",
  M: "Map",
  F: "File",
  L: "Link",
  C: "Chart",
};

const FORMAT_PATHS: Readonly<Record<MndServiceFormat, string>> = {
  S: "/openinf/sheetview2.jsp",
  A: MND_OPEN_DATA_API_DETAIL_PATH,
  M: "/openinf/mapview2.jsp",
  F: "/openinf/fileview2.jsp",
  L: "/openinf/linkview2.jsp",
  C: "/openinf/chartview2.jsp",
};

export interface MndDatasetListRow {
  infId: string;
  publicInformationTitle: string;
  serviceTitle: string;
  description: string;
  primaryFormat: MndServiceFormat;
  formats: MndServiceFormat[];
  provider: string;
  category: string;
  modifiedDate: string;
  views: number;
  landingUrl: string;
  formatLandingUrls: Partial<Record<MndServiceFormat, string>>;
}

export interface MndParsedListPage {
  apiOnly: boolean;
  currentPage: number;
  pageCount: number;
  totalCount: number;
  rows: MndDatasetListRow[];
}

export interface MndApiField {
  name: string;
  type: string | null;
  description: string;
  valueDescription: string | null;
  required: boolean;
}

export interface MndJoinCandidate {
  fieldName: string;
  fieldDescription: string;
  semanticType:
    | "IDENTIFIER_OR_CODE"
    | "TEMPORAL"
    | "LATITUDE"
    | "LONGITUDE"
    | "ADDRESS";
  confidence: "CANDIDATE";
  evidence: "PUBLISHED_RESPONSE_FIELD";
}

export interface MndApiDetail {
  infId: string;
  datasetId: string;
  title: string;
  datasetTitle: string;
  description: string;
  provider: string;
  serviceCode: string;
  documentationUrl: string;
  publishedRequestAddress: string;
  normalizedRequestOrigin: typeof MND_VALUE_API_ORIGIN;
  endpointTemplate: string;
  requestFields: MndApiField[];
  responseFields: MndApiField[];
  joinCandidates: MndJoinCandidate[];
  license: string | null;
  metadata: {
    classification: string | null;
    sourceSystem: string | null;
    keywords: string[];
    copyrightOwnerStatus: "WITHHELD_POTENTIAL_PERSONAL_DATA";
    provider: string;
    department: string | null;
    thirdPartyRights: string | null;
    fileType: string | null;
    updateFrequency: string | null;
    createdAt: string | null;
    dataAsOf: string | null;
    registeredAt: string | null;
  };
  authentication: {
    officialIssuedKeyRequired: true;
    credentialParameter: "KEY";
    userSpecificKeyRequired: true;
    centralKeySharingProhibited: true;
    policySource: "COLLECTOR_DEPLOYMENT_SAFETY_POLICY";
  };
  actualValueCallsPerformed: false;
}

export type MndDataGoAliasKind = "API" | "DATASET_ONLY";
export type MndAliasTargetStatus =
  | "CURRENT_API"
  | "CURRENT_DATASET_NON_API"
  | "CURRENT_DATASET_API_VIA_NON_API_ALIAS"
  | "ABSENT_FROM_CURRENT_LIST";

export interface MndDataGoAlias {
  dataGoId: string;
  title: string;
  landingUrl: string;
  observedOfficialOutboundUrl: string;
  normalizedMndUrl: string;
  infId: string;
  kind: MndDataGoAliasKind;
  evidenceSourceId: "data-go-kr-api-contracts";
  evidenceRecordType: "DATA_GO_KR_API_LINK";
}

export interface MndDocumentEvidence {
  officialUrl: string;
  kind: "FULL_LIST" | "API_FILTERED_LIST" | "API_DOCUMENTATION";
  mimeType: string;
  byteLength: number;
  sha256: string;
  rowCount: number;
}

export interface MndCatalogContract {
  fullListPageCount: number;
  apiListPageCount: number;
  datasetCount: number;
  apiCount: number;
  dataGoAliasCount: number;
  dataGoApiAliasCount: number;
  dataGoDatasetOnlyAliasCount: number;
  dataGoMinimumDirectOnlyApiCount: number;
  dataGoCurrentApiAliasCount: number;
  dataGoCurrentDirectOnlyApiCount: number;
  datasetIdsSha256: string;
  apiDatasetIdsSha256: string;
  apiServiceMapSha256: string;
  datasetFormatMapSha256: string;
  dataGoAliasMapSha256: string;
  dataGoAliasTargetStatusMapSha256: string;
}

export type MndCatalogBlockerCode =
  | "PAGE_COUNT_MISMATCH"
  | "DATASET_COUNT_MISMATCH"
  | "API_COUNT_MISMATCH"
  | "ALIAS_COUNT_MISMATCH"
  | "DIRECT_ONLY_COUNT_MISMATCH"
  | "DATASET_ID_CHURN"
  | "API_ID_CHURN"
  | "API_SERVICE_CHURN"
  | "FORMAT_CHURN"
  | "ALIAS_CHURN"
  | "MISSING_LICENSE";

export interface MndCatalogBlocker {
  code: MndCatalogBlockerCode;
  expected: string | number | boolean;
  observed: string | number | boolean;
  message: string;
}

export interface MndCatalogAudit {
  complete: boolean;
  expectedContract: MndCatalogContract;
  observedContract: MndCatalogContract;
  blockers: MndCatalogBlocker[];
  coverage: {
    datasets: number;
    apis: number;
    dataGoAliases: number;
    dataGoApiAliases: number;
    currentDataGoApiAliases: number;
    directOnlyApis: number;
    minimumDirectOnlyApisFromAliasEvidence: number;
    documents: number;
    actualValueCalls: 0;
  };
}

export interface MndCollectedCatalog {
  datasets: MndDatasetListRow[];
  apiDetails: MndApiDetail[];
  aliases: MndDataGoAlias[];
  documents: MndDocumentEvidence[];
  /** Sanitized catalog/documentation HTML only; never an actual value response. */
  rawDocuments: MndRawDocument[];
  audit: MndCatalogAudit;
  collectionPolicy: {
    queryTimeNetworkRequired: false;
    actualValueApiCallsPerformed: false;
    onlyPublicCatalogAndDocumentationFetched: true;
    userSpecificKeyRequired: true;
    centralKeySharingProhibited: true;
  };
}

export interface MndInventoryRecord {
  externalId: string;
  recordType:
    | "MND_OPEN_DATA_DATASET"
    | "MND_OPEN_DATA_API"
    | "MND_OPEN_DATA_DATA_GO_ALIAS";
  title: string;
  description: string;
  classification: string;
  providerName: string;
  landingUrl: string;
  sourceModifiedAt: string | null;
  payload: Record<string, unknown>;
  checklistStatus:
    | "ACCESS_EVIDENCE_READY"
    | "BLOCKED_AUTH"
    | "EXACT_ALIAS_COVERED";
}

export interface MndRawDocument {
  officialUrl: string;
  body: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
}

export class MndCatalogValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "MndCatalogValidationError";
    this.code = code;
  }
}

export class MndCatalogTransportError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "MndCatalogTransportError";
    this.code = code;
  }
}

export const MND_OPEN_DATA_EXPECTED_CONTRACT: Readonly<MndCatalogContract> = {
  fullListPageCount: 15,
  apiListPageCount: 8,
  datasetCount: 144,
  apiCount: 79,
  dataGoAliasCount: 9,
  dataGoApiAliasCount: 8,
  dataGoDatasetOnlyAliasCount: 1,
  dataGoMinimumDirectOnlyApiCount: 71,
  dataGoCurrentApiAliasCount: 2,
  dataGoCurrentDirectOnlyApiCount: 77,
  datasetIdsSha256:
    "e807450c7050c5134dbcd18b45c9736d12c6198d7ca9967a7063cec6841103a8",
  apiDatasetIdsSha256:
    "9fdfaa3f0e5ddcb6ac264cb52bffca24a86c449df49164834a076a86ef3505a9",
  apiServiceMapSha256:
    "072942d798937880a201423ee3ffad5ce7d8c5d3293af3bf008fd3d4d9f1c9bb",
  datasetFormatMapSha256:
    "6c411d1eecfa9467131d06890b17a0ef7f44034581cfe4f93b147b1e91d8e746",
  dataGoAliasMapSha256:
    "bf6cfb537adb3f18f9095ac97454345640dd08bc12c2066d5ad49863c2ab19f1",
  dataGoAliasTargetStatusMapSha256:
    "9d2ccbd73c491c67ad3e8fa13c3439821b883ae2ea362331d85bc1f369807881",
};

export const MND_DATA_GO_ALIASES: readonly MndDataGoAlias[] = [
  alias("3034724", "\uAD6D\uBC29\uBD80_\uAD70\uC0AC\uBC95\uC6D0 \uC5F0\uB77D\uCC98 \uC815\uBCF4", "OA-9437", "API"),
  alias("3034718", "\uAD6D\uBC29\uC815\uBCF4\uAE30\uC220\uD45C\uC900 \uBAA9\uB85D", "OA-9517", "DATASET_ONLY"),
  alias("3034742", "\uAD6D\uBC29\uBD80 \uAD70\uBB34\uC6D0 \uCC44\uC6A9\uC2DC\uD5D8 \uD604\uD669", "OA-9423", "API"),
  alias("3034733", "\uAD6D\uBC29\uBD80_\uD574\uAD70 \uBAA8\uC9D1 \uC815\uBCF4", "OA-9488", "API"),
  alias("3061347", "\uAD6D\uBC29\uBD80_\uAD6D\uAC00\uC790\uACA9", "OA-9499", "API"),
  alias("3081235", "\uAD6D\uBC29\uBD80_\uC721\uAD70 \uD589\uC0AC \uC815\uBCF4", "OA-9470", "API"),
  alias("15013060", "\uAD6D\uBC29\uBD80 \uBCD1\uC0AC \uBCF4\uAE09\uAE30\uC900 \uC815\uBCF4", "OA-9497", "API"),
  alias("15013068", "\uAD70 \uBCF5\uC9C0\uC2DC\uC124 \uC8FC\uBCC0 \uAD00\uAD11\uC9C0 \uC815\uBCF4", "OA-9492", "API"),
  alias("15013070", "\uAD6D\uBC29\uBD80_TMO(\uC5EC\uD589\uC7A5\uBCD1 \uC548\uB0B4\uC18C) \uC815\uBCF4", "OA-9494", "API"),
];

function alias(
  dataGoId: string,
  title: string,
  infId: string,
  kind: MndDataGoAliasKind,
): MndDataGoAlias {
  const path = kind === "API" ? MND_OPEN_DATA_API_DETAIL_PATH : FORMAT_PATHS.S;
  return {
    dataGoId,
    title,
    landingUrl: `https://www.data.go.kr/data/${dataGoId}/openapi.do`,
    observedOfficialOutboundUrl:
      `http://opendata.mnd.go.kr${path}?infId=${infId}`,
    normalizedMndUrl: `${MND_OPEN_DATA_ORIGIN}${path}?infId=${infId}`,
    infId,
    kind,
    evidenceSourceId: "data-go-kr-api-contracts",
    evidenceRecordType: "DATA_GO_KR_API_LINK",
  };
}

function normalizeText(value: string): string {
  return value.replace(/\u00a0/gu, " ").replace(/\s+/gu, " ").trim();
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareMndId(left: string, right: string): number {
  return left.localeCompare(right, "en", { numeric: true });
}

export function mndSha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function sortedHash(values: Iterable<string>): string {
  return mndSha256([...values].sort(compareText).join("\n"));
}

export function canonicalizeMndPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeMndPayload);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => compareText(left, right))
        .map(([key, item]) => [key, canonicalizeMndPayload(item)]),
    );
  }
  return value;
}

export function canonicalMndJson(value: unknown): string {
  return `${JSON.stringify(canonicalizeMndPayload(value))}\n`;
}

function formatLandingUrl(infId: string, format: MndServiceFormat): string {
  return `${MND_OPEN_DATA_ORIGIN}${FORMAT_PATHS[format]}?infId=${infId}`;
}

export function buildMndListUrl(pageNo: number, apiOnly = false): string {
  if (!Number.isSafeInteger(pageNo) || pageNo < 1 || pageNo > 25) {
    throw new MndCatalogTransportError(
      "INVALID_PAGE",
      "MND list page must be an integer from 1 to 25",
    );
  }
  const url = new URL(MND_OPEN_DATA_LIST_URL);
  if (apiOnly) url.searchParams.set("leftSrvType", "A");
  url.searchParams.set("pageNo", String(pageNo));
  return url.toString();
}

export function buildMndApiDocumentationUrl(infId: string): string {
  if (!/^OA-\d+$/u.test(infId)) {
    throw new MndCatalogTransportError(
      "INVALID_INF_ID",
      `invalid MND public-information ID: ${infId}`,
    );
  }
  return `${MND_OPEN_DATA_ORIGIN}${MND_OPEN_DATA_API_DETAIL_PATH}?infId=${infId}`;
}

export function assertMndDocumentationUrl(value: string | URL): URL {
  let target: URL;
  try {
    target = value instanceof URL ? new URL(value) : new URL(value);
  } catch {
    throw new MndCatalogTransportError("UNSAFE_URL", "invalid MND documentation URL");
  }
  if (
    target.protocol !== "https:" ||
    target.hostname.toLowerCase() !== "opendata.mnd.go.kr" ||
    target.port !== "" ||
    target.username !== "" ||
    target.password !== "" ||
    target.hash !== ""
  ) {
    throw new MndCatalogTransportError(
      "UNSAFE_URL",
      `URL is outside the MND public documentation origin: ${target.toString()}`,
    );
  }
  const entries = [...target.searchParams.entries()];
  const repeated = new Set<string>();
  for (const [key] of entries) {
    if (target.searchParams.getAll(key).length !== 1) repeated.add(key);
  }
  if (repeated.size > 0) {
    throw new MndCatalogTransportError(
      "UNSAFE_URL",
      `MND documentation URL repeats query keys: ${[...repeated].join(",")}`,
    );
  }
  if (target.pathname === MND_OPEN_DATA_LIST_PATH) {
    const allowed = new Set(["leftSrvType", "pageNo"]);
    if (entries.some(([key]) => !allowed.has(key))) {
      throw new MndCatalogTransportError(
        "UNSAFE_URL",
        "MND list URL contains an unapproved query parameter",
      );
    }
    const filter = target.searchParams.get("leftSrvType");
    if (filter !== null && filter !== "A") {
      throw new MndCatalogTransportError(
        "UNSAFE_URL",
        "only the published Open API list filter is allowed",
      );
    }
    const page = target.searchParams.get("pageNo");
    if (page !== null && (!/^\d+$/u.test(page) || Number(page) < 1 || Number(page) > 25)) {
      throw new MndCatalogTransportError(
        "UNSAFE_URL",
        "MND list page is outside the bounded census range",
      );
    }
    const canonical = new URL(MND_OPEN_DATA_LIST_URL);
    if (filter !== null) canonical.searchParams.set("leftSrvType", filter);
    if (page !== null) canonical.searchParams.set("pageNo", String(Number(page)));
    return canonical;
  }
  if (target.pathname === MND_OPEN_DATA_API_DETAIL_PATH) {
    if (
      entries.length !== 1 ||
      entries[0]?.[0] !== "infId" ||
      !/^OA-\d+$/u.test(entries[0]?.[1] ?? "")
    ) {
      throw new MndCatalogTransportError(
        "UNSAFE_URL",
        "MND API documentation URL requires exactly one OA-* infId",
      );
    }
    return new URL(buildMndApiDocumentationUrl(entries[0]![1]));
  }
  throw new MndCatalogTransportError(
    "UNSAFE_URL",
    `path is not an approved public catalog/documentation page: ${target.pathname}`,
  );
}

function exactTable(
  $: CheerioAPI,
  summary: string,
): Cheerio<AnyNode> {
  const tables = $("table").filter(
    (_index, element) => normalizeText($(element).attr("summary") ?? "") === summary,
  );
  if (tables.length !== 1) {
    throw new MndCatalogValidationError(
      "SCHEMA_CHANGE",
      `expected one table with summary ${JSON.stringify(summary)}, observed ${tables.length}`,
    );
  }
  return tables.first();
}

function assertHeaders(
  $: CheerioAPI,
  table: Cheerio<AnyNode>,
  expected: readonly string[],
  context: string,
): void {
  const headers = table
    .find("thead tr")
    .first()
    .children("th")
    .map((_index, element) => normalizeText($(element).text()))
    .get();
  if (canonicalMndJson(headers) !== canonicalMndJson(expected)) {
    throw new MndCatalogValidationError(
      "SCHEMA_CHANGE",
      `${context} headers changed: ${JSON.stringify(headers)}`,
    );
  }
}

function parseDataSetView(value: string): {
  infId: string;
  format: MndServiceFormat;
} {
  const match = value.match(
    /(?:javascript:)?dataSetView\('(?<infId>OA-\d+)','(?<format>[A-Z])'\)/u,
  );
  if (!match?.groups) {
    throw new MndCatalogValidationError(
      "SCHEMA_CHANGE",
      `unrecognized dataSetView action: ${value}`,
    );
  }
  const format = match.groups.format as MndServiceFormat;
  if (!(format in FORMAT_NAMES)) {
    throw new MndCatalogValidationError(
      "SCHEMA_CHANGE",
      `unknown MND service format ${format}`,
    );
  }
  return { infId: match.groups.infId!, format };
}

export function parseMndDatasetListPage(
  html: string,
  apiOnly = false,
): MndParsedListPage {
  const $ = load(html);
  const table = exactTable($, DATASET_TABLE_SUMMARY);
  assertHeaders($, table, LIST_HEADERS, "dataset list");

  const totalText = normalizeText($("div.total").first().text());
  const totalMatch = totalText.match(/(?<total>\d+)\s*\uAC74/u);
  const pageMatch = totalText.match(
    /(?<current>\d+)\s*\/\s*(?<last>\d+)\s*\uD398\uC774\uC9C0/u,
  );
  if (!totalMatch?.groups || !pageMatch?.groups) {
    throw new MndCatalogValidationError(
      "SCHEMA_CHANGE",
      `dataset list total/page marker changed: ${totalText}`,
    );
  }
  const totalCount = Number(totalMatch.groups.total);
  const currentPage = Number(pageMatch.groups.current);
  const pageCount = Number(pageMatch.groups.last);
  if (
    !Number.isSafeInteger(totalCount) ||
    !Number.isSafeInteger(currentPage) ||
    !Number.isSafeInteger(pageCount) ||
    totalCount < 1 ||
    currentPage < 1 ||
    pageCount < 1 ||
    currentPage > pageCount ||
    pageCount > 25
  ) {
    throw new MndCatalogValidationError(
      "SCHEMA_CHANGE",
      "dataset list exposed an invalid or unbounded total/page marker",
    );
  }

  const rows: MndDatasetListRow[] = [];
  table.find("tbody > tr").each((_rowIndex, rowElement) => {
    const cells = $(rowElement).children("td");
    if (cells.length !== 6) {
      throw new MndCatalogValidationError(
        "SCHEMA_CHANGE",
        `dataset row has ${cells.length} cells instead of 6`,
      );
    }
    const serviceCell = cells.eq(1);
    const titleAnchor = serviceCell.find("a.Title").first();
    if (titleAnchor.length !== 1) {
      throw new MndCatalogValidationError(
        "SCHEMA_CHANGE",
        "dataset row lost its service-title anchor",
      );
    }
    const primary = parseDataSetView(titleAnchor.attr("onclick") ?? "");
    const formatValues: MndServiceFormat[] = [];
    cells.eq(2).find("a[onclick]").each((_formatIndex, anchorElement) => {
      const parsed = parseDataSetView($(anchorElement).attr("onclick") ?? "");
      if (parsed.infId !== primary.infId) {
        throw new MndCatalogValidationError(
          "SCHEMA_CHANGE",
          `format links disagree on the row infId ${primary.infId}`,
        );
      }
      const image = $(anchorElement).find("img").first();
      const renderedName = normalizeText(
        image.attr("alt") ?? image.attr("title") ?? "",
      ).toLowerCase();
      if (renderedName !== FORMAT_NAMES[parsed.format].toLowerCase()) {
        throw new MndCatalogValidationError(
          "SCHEMA_CHANGE",
          `format ${parsed.format} rendered as ${renderedName || "missing"}`,
        );
      }
      formatValues.push(parsed.format);
    });
    const formats = [...new Set(formatValues)].sort(compareText);
    if (formats.length === 0 || !formats.includes(primary.format)) {
      throw new MndCatalogValidationError(
        "SCHEMA_CHANGE",
        `dataset ${primary.infId} has inconsistent service formats`,
      );
    }
    if (apiOnly && (!formats.includes("A") || primary.format !== "A")) {
      throw new MndCatalogValidationError(
        "SCHEMA_CHANGE",
        `Open API filter returned non-API primary row ${primary.infId}`,
      );
    }
    const publicInformationTitle = normalizeText(
      cells.eq(0).attr("title") ?? cells.eq(0).text(),
    );
    const serviceTitle = normalizeText(
      serviceCell.attr("title") ?? titleAnchor.text().replace(/^\s*\d+\.\s*/u, ""),
    );
    const description = normalizeText(serviceCell.find("span.tag").text()).replace(
      /^\[\uC124\uBA85\]\s*/u,
      "",
    );
    const providerParts = cells
      .eq(3)
      .children("div")
      .map((_index, element) => normalizeText($(element).text()).replace(/^\//u, ""))
      .get();
    const modifiedDate = normalizeText(cells.eq(4).text());
    const viewsText = normalizeText(cells.eq(5).text()).replaceAll(",", "");
    if (
      publicInformationTitle === "" ||
      serviceTitle === "" ||
      providerParts.length !== 2 ||
      providerParts.some((part) => part === "") ||
      !/^\d{4}\.\d{2}\.\d{2}$/u.test(modifiedDate) ||
      !/^\d+$/u.test(viewsText)
    ) {
      throw new MndCatalogValidationError(
        "SCHEMA_CHANGE",
        `dataset ${primary.infId} lost required list metadata`,
      );
    }
    const formatLandingUrls = Object.fromEntries(
      formats.map((format) => [format, formatLandingUrl(primary.infId, format)]),
    ) as Partial<Record<MndServiceFormat, string>>;
    rows.push({
      infId: primary.infId,
      publicInformationTitle,
      serviceTitle,
      description,
      primaryFormat: primary.format,
      formats,
      provider: providerParts[0]!,
      category: providerParts[1]!,
      modifiedDate,
      views: Number(viewsText),
      landingUrl: formatLandingUrl(primary.infId, primary.format),
      formatLandingUrls,
    });
  });
  const expectedRows =
    currentPage < pageCount ? 10 : totalCount - 10 * (pageCount - 1);
  if (expectedRows < 1 || expectedRows > 10 || rows.length !== expectedRows) {
    throw new MndCatalogValidationError(
      "PAGE_TOTAL_MISMATCH",
      `page ${currentPage}/${pageCount} contains ${rows.length} rows; total ${totalCount} implies ${expectedRows}`,
    );
  }
  const ids = rows.map((row) => row.infId);
  if (new Set(ids).size !== ids.length) {
    throw new MndCatalogValidationError(
      "DUPLICATE_ID",
      `dataset list page ${currentPage} repeats an infId`,
    );
  }
  return { apiOnly, currentPage, pageCount, totalCount, rows };
}

function tableMetadata($: CheerioAPI, table: Cheerio<AnyNode>): Map<string, string> {
  const values = new Map<string, string>();
  table.find("tr").each((_rowIndex, rowElement) => {
    const cells = $(rowElement).children("th,td").toArray();
    for (let index = 0; index < cells.length; index += 1) {
      const cell = cells[index]!;
      if (cell.tagName !== "th") continue;
      const next = cells[index + 1];
      if (!next || next.tagName !== "td") {
        throw new MndCatalogValidationError(
          "SCHEMA_CHANGE",
          "metadata heading is not followed by a value cell",
        );
      }
      const key = normalizeText($(cell).text());
      const value = normalizeText($(next).text());
      if (values.has(key)) {
        throw new MndCatalogValidationError(
          "SCHEMA_CHANGE",
          `metadata label repeats: ${key}`,
        );
      }
      values.set(key, value);
      index += 1;
    }
  });
  return values;
}

function uniqueInputValue($: CheerioAPI, name: string): string {
  const values = [
    ...new Set(
      $(`input[name="${name}"]`)
        .map((_index, element) => normalizeText($(element).attr("value") ?? ""))
        .get()
        .filter((value) => value !== ""),
    ),
  ];
  if (values.length !== 1) {
    throw new MndCatalogValidationError(
      "SCHEMA_CHANGE",
      `expected one stable hidden ${name} value, observed ${values.length}`,
    );
  }
  return values[0]!;
}

function nullableMetadata(values: Map<string, string>, key: string): string | null {
  const value = values.get(key) ?? "";
  return value === "" ? null : value;
}

function deriveJoinCandidates(fields: readonly MndApiField[]): MndJoinCandidate[] {
  const candidates: MndJoinCandidate[] = [];
  for (const field of fields) {
    const evidence = `${field.name} ${field.description}`.toLowerCase();
    let semanticType: MndJoinCandidate["semanticType"] | null = null;
    if (/(?:latitude|\blat\b|\uC704\uB3C4)/iu.test(evidence)) {
      semanticType = "LATITUDE";
    } else if (/(?:longitude|\blon\b|\blng\b|\uACBD\uB3C4)/iu.test(evidence)) {
      semanticType = "LONGITUDE";
    } else if (/(?:address|addr|\uC8FC\uC18C)/iu.test(evidence)) {
      semanticType = "ADDRESS";
    } else if (
      /(?:date|year|month|day|_dt\b|\uB0A0\uC9DC|\uC77C\uC790|\uC5F0\uB3C4|\uB144\uB3C4|\uC6D4)/iu.test(
        evidence,
      )
    ) {
      semanticType = "TEMPORAL";
    } else if (
      /(?:^id$|_id\b|code|_cd\b|\uCF54\uB4DC|\uBC88\uD638|\uC2DD\uBCC4)/iu.test(evidence)
    ) {
      semanticType = "IDENTIFIER_OR_CODE";
    }
    if (semanticType !== null) {
      candidates.push({
        fieldName: field.name,
        fieldDescription: field.description,
        semanticType,
        confidence: "CANDIDATE",
        evidence: "PUBLISHED_RESPONSE_FIELD",
      });
    }
  }
  return candidates;
}

export function parseMndApiDocumentation(
  html: string,
  expectedInfId: string,
): MndApiDetail {
  if (!/^OA-\d+$/u.test(expectedInfId)) {
    throw new MndCatalogValidationError(
      "INVALID_INF_ID",
      `invalid expected MND infId ${expectedInfId}`,
    );
  }
  const $ = load(html);
  const infId = uniqueInputValue($, "infId");
  if (infId !== expectedInfId) {
    throw new MndCatalogValidationError(
      "DOCUMENT_IDENTITY_MISMATCH",
      `requested ${expectedInfId} but documentation identifies ${infId}`,
    );
  }
  const datasetId = uniqueInputValue($, "dsId");
  const title = uniqueInputValue($, "infNm");
  const datasetTitle = uniqueInputValue($, "dtNm");
  if (!/^[A-Za-z0-9_]+$/u.test(datasetId)) {
    throw new MndCatalogValidationError(
      "SCHEMA_CHANGE",
      `documentation ${infId} has an invalid dataset ID`,
    );
  }

  const metadata = tableMetadata($, exactTable($, META_TABLE_SUMMARY));
  const provider = nullableMetadata(metadata, LABELS.provider);
  if (provider === null) {
    throw new MndCatalogValidationError(
      "SCHEMA_CHANGE",
      `documentation ${infId} has no provider`,
    );
  }
  const description = nullableMetadata(metadata, LABELS.description) ?? "";
  const license = nullableMetadata(metadata, LABELS.license);

  const requestTable = exactTable($, REQUEST_TABLE_SUMMARY);
  assertHeaders($, requestTable, REQUEST_HEADERS, `API ${infId} request`);
  const requestFields: MndApiField[] = [];
  requestTable.find("tbody > tr").each((_rowIndex, rowElement) => {
    const cells = $(rowElement).children("td");
    if (cells.length !== 4) {
      throw new MndCatalogValidationError(
        "SCHEMA_CHANGE",
        `API ${infId} request row has ${cells.length} cells`,
      );
    }
    const name = normalizeText(cells.eq(0).text());
    const type = normalizeText(cells.eq(1).text());
    const fieldDescription = normalizeText(cells.eq(2).text());
    const valueDescription = normalizeText(cells.eq(3).text());
    if (!/^[A-Z][A-Z0-9_]*$/u.test(name) || type === "" || fieldDescription === "") {
      throw new MndCatalogValidationError(
        "SCHEMA_CHANGE",
        `API ${infId} has an invalid published request field`,
      );
    }
    requestFields.push({
      name,
      type,
      description: fieldDescription,
      valueDescription: valueDescription || null,
      required: /\uD544\uC218/u.test(type),
    });
  });
  if (
    canonicalMndJson(requestFields.map((field) => field.name)) !==
    canonicalMndJson(REQUIRED_REQUEST_FIELDS)
  ) {
    throw new MndCatalogValidationError(
      "SCHEMA_CHANGE",
      `API ${infId} request envelope changed`,
    );
  }
  const serviceCode = requestFields.find((field) => field.name === "SERVICE")
    ?.valueDescription;
  if (serviceCode === null || serviceCode === undefined || !/^[A-Za-z0-9_]+$/u.test(serviceCode)) {
    throw new MndCatalogValidationError(
      "SCHEMA_CHANGE",
      `API ${infId} has no stable SERVICE code`,
    );
  }

  const outputTable = exactTable($, OUTPUT_TABLE_SUMMARY);
  assertHeaders($, outputTable, OUTPUT_HEADERS, `API ${infId} output`);
  const responseFields: MndApiField[] = [];
  outputTable.find("tbody > tr").each((rowIndex, rowElement) => {
    const cells = $(rowElement).children("td");
    if (cells.length !== 3 || normalizeText(cells.eq(0).text()) !== String(rowIndex + 1)) {
      throw new MndCatalogValidationError(
        "SCHEMA_CHANGE",
        `API ${infId} output rows lost their published sequence`,
      );
    }
    const name = normalizeText(cells.eq(1).text());
    const fieldDescription = normalizeText(cells.eq(2).text());
    if (name === "" || fieldDescription === "") {
      throw new MndCatalogValidationError(
        "SCHEMA_CHANGE",
        `API ${infId} has an empty published output field`,
      );
    }
    responseFields.push({
      name,
      type: null,
      description: fieldDescription,
      valueDescription: null,
      required: false,
    });
  });
  if (
    responseFields.length === 0 ||
    new Set(responseFields.map((field) => field.name)).size !== responseFields.length
  ) {
    throw new MndCatalogValidationError(
      "SCHEMA_CHANGE",
      `API ${infId} output schema is empty or repeats names`,
    );
  }

  const requestAddressNodes = $("div.openLine.toppd");
  const publishedRequestAddress = normalizeText(requestAddressNodes.first().text())
    .match(/https?:\/\/openapi\.mnd\.go\.kr\/?/u)?.[0]
    .replace(/\/$/u, "");
  if (requestAddressNodes.length !== 1 || publishedRequestAddress === undefined) {
    throw new MndCatalogValidationError(
      "SCHEMA_CHANGE",
      `API ${infId} documentation lost its official request address`,
    );
  }

  return {
    infId,
    datasetId,
    title,
    datasetTitle,
    description,
    provider,
    serviceCode,
    documentationUrl: buildMndApiDocumentationUrl(infId),
    publishedRequestAddress,
    normalizedRequestOrigin: MND_VALUE_API_ORIGIN,
    endpointTemplate:
      `${MND_VALUE_API_ORIGIN}/{KEY}/{TYPE}/${serviceCode}/{START_INDEX}/{END_INDEX}/`,
    requestFields,
    responseFields,
    joinCandidates: deriveJoinCandidates(responseFields),
    license,
    metadata: {
      classification: nullableMetadata(metadata, LABELS.classification),
      sourceSystem: nullableMetadata(metadata, LABELS.sourceSystem),
      keywords: (nullableMetadata(metadata, LABELS.keywords) ?? "")
        .split(",")
        .map(normalizeText)
        .filter((value) => value !== ""),
      copyrightOwnerStatus: "WITHHELD_POTENTIAL_PERSONAL_DATA",
      provider,
      department: nullableMetadata(metadata, LABELS.department),
      thirdPartyRights: nullableMetadata(metadata, LABELS.thirdPartyRights),
      fileType: nullableMetadata(metadata, LABELS.fileType),
      updateFrequency: nullableMetadata(metadata, LABELS.updateFrequency),
      createdAt: nullableMetadata(metadata, LABELS.createdAt),
      dataAsOf: nullableMetadata(metadata, LABELS.dataAsOf),
      registeredAt: nullableMetadata(metadata, LABELS.registeredAt),
    },
    authentication: {
      officialIssuedKeyRequired: true,
      credentialParameter: "KEY",
      userSpecificKeyRequired: true,
      centralKeySharingProhibited: true,
      policySource: "COLLECTOR_DEPLOYMENT_SAFETY_POLICY",
    },
    actualValueCallsPerformed: false,
  };
}

export function sanitizeMndDocumentationHtml(html: string): string {
  const $ = load(html);
  $("iframe").remove();
  $("a[href]").each((_index, element) => {
    const href = $(element).attr("href") ?? "";
    try {
      const target = new URL(href, MND_OPEN_DATA_ORIGIN);
      if (target.hostname.toLowerCase() === "openapi.mnd.go.kr") {
        $(element).attr("href", "#actual-value-api-not-fetched");
      }
    } catch {
      // Malformed presentation-only links are irrelevant to metadata parsing.
    }
  });
  const piiLabels = new Set<string>([
    LABELS.copyrightOwner,
    LABELS.copyrightContact,
    LABELS.responsiblePerson,
    LABELS.responsibleContact,
  ]);
  $("table tr").each((_rowIndex, rowElement) => {
    const cells = $(rowElement).children("th,td").toArray();
    for (let index = 0; index < cells.length; index += 1) {
      const cell = cells[index]!;
      if (cell.tagName !== "th" || !piiLabels.has(normalizeText($(cell).text()))) continue;
      const next = cells[index + 1];
      if (next?.tagName === "td") $(next).empty().text("[redacted]");
    }
  });
  $("input").each((_index, element) => {
    const name = ($(element).attr("name") ?? "").toLowerCase();
    if (/(?:user|contact|manager|person)/u.test(name)) $(element).attr("value", "");
  });
  return $.html();
}

export function assertMndDocumentationRedacted(html: string): void {
  const $ = load(html);
  if ($("iframe").length !== 0) {
    throw new MndCatalogValidationError(
      "UNREDACTED_ARTIFACT",
      "MND ledger-eligible HTML still contains an iframe",
    );
  }
  $("a[href]").each((_index, element) => {
    const href = $(element).attr("href") ?? "";
    try {
      if (new URL(href, MND_OPEN_DATA_ORIGIN).hostname === "openapi.mnd.go.kr") {
        throw new MndCatalogValidationError(
          "UNREDACTED_ARTIFACT",
          "MND ledger-eligible HTML still links to the actual value API",
        );
      }
    } catch (error) {
      if (error instanceof MndCatalogValidationError) throw error;
    }
  });
  const piiLabels = new Set<string>([
    LABELS.copyrightOwner,
    LABELS.copyrightContact,
    LABELS.responsiblePerson,
    LABELS.responsibleContact,
  ]);
  $("table tr").each((_rowIndex, rowElement) => {
    const cells = $(rowElement).children("th,td").toArray();
    for (let index = 0; index < cells.length; index += 1) {
      const cell = cells[index]!;
      if (cell.tagName !== "th" || !piiLabels.has(normalizeText($(cell).text()))) continue;
      const next = cells[index + 1];
      if (
        next?.tagName !== "td" ||
        normalizeText($(next).text()) !== "[redacted]"
      ) {
        throw new MndCatalogValidationError(
          "UNREDACTED_ARTIFACT",
          `MND ledger-eligible HTML retained a sensitive metadata value`,
        );
      }
    }
  });
  $("input").each((_index, element) => {
    const name = ($(element).attr("name") ?? "").toLowerCase();
    if (
      /(?:user|contact|manager|person)/u.test(name) &&
      normalizeText($(element).attr("value") ?? "") !== ""
    ) {
      throw new MndCatalogValidationError(
        "UNREDACTED_ARTIFACT",
        "MND ledger-eligible HTML retained a sensitive hidden input",
      );
    }
  });
}

export interface FetchMndHtmlDependencies {
  resolveHost?: DataGoHostResolver;
  fetchImpl?: typeof undiciFetch;
  createDispatcher?: (
    validated: ValidatedDataGoContractTarget,
  ) => Dispatcher;
}

export interface FetchMndHtmlOptions extends FetchMndHtmlDependencies {
  timeoutMs?: number;
  maximumBodyBytes?: number;
  maximumRedirects?: number;
  userAgent?: string;
}

async function readBoundedMndBody(
  response: Response,
  maximumBodyBytes: number,
): Promise<Buffer> {
  if (response.body === null) {
    throw new MndCatalogTransportError("EMPTY_BODY", "MND response has no body");
  }
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/u.test(declared) && Number(declared) > maximumBodyBytes) {
    await response.body.cancel("declared MND body too large").catch(() => undefined);
    throw new MndCatalogTransportError(
      "BODY_TOO_LARGE",
      `declared MND response exceeds ${maximumBodyBytes} bytes`,
    );
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      total += result.value.byteLength;
      if (total > maximumBodyBytes) {
        await reader.cancel("MND response too large").catch(() => undefined);
        throw new MndCatalogTransportError(
          "BODY_TOO_LARGE",
          `MND response exceeds ${maximumBodyBytes} bytes`,
        );
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) {
    throw new MndCatalogTransportError("EMPTY_BODY", "MND response body is empty");
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total);
}

export async function fetchMndDocumentationHtml(
  rawUrl: string | URL,
  options: FetchMndHtmlOptions = {},
): Promise<MndRawDocument> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maximumBodyBytes = options.maximumBodyBytes ?? 1024 * 1024;
  const maximumRedirects = options.maximumRedirects ?? 2;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) {
    throw new MndCatalogTransportError(
      "INVALID_LIMIT",
      "timeoutMs must be an integer from 100 to 120000",
    );
  }
  if (
    !Number.isSafeInteger(maximumBodyBytes) ||
    maximumBodyBytes < 1024 ||
    maximumBodyBytes > 4 * 1024 * 1024
  ) {
    throw new MndCatalogTransportError(
      "INVALID_LIMIT",
      "maximumBodyBytes must be from 1024 to 4194304",
    );
  }
  if (!Number.isSafeInteger(maximumRedirects) || maximumRedirects < 0 || maximumRedirects > 3) {
    throw new MndCatalogTransportError(
      "INVALID_LIMIT",
      "maximumRedirects must be an integer from 0 to 3",
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("MND request timeout")), timeoutMs);
  const fetchImpl = options.fetchImpl ?? undiciFetch;
  const dispatcherFactory = options.createDispatcher ?? createPinnedDataGoDispatcher;
  try {
    let target = assertMndDocumentationUrl(rawUrl);
    for (let redirectCount = 0; redirectCount <= maximumRedirects; redirectCount += 1) {
      const validated = await assertPublicDataGoContractTarget(
        target,
        controller.signal,
        options.resolveHost,
      );
      const dispatcher = dispatcherFactory(validated);
      try {
        const headers = new UndiciHeaders({
          accept: "text/html,application/xhtml+xml;q=0.9",
          "user-agent":
            options.userAgent ?? "korea-open-api-mcp-mnd-static-metadata-census/1.0",
        });
        headers.delete("authorization");
        headers.delete("cookie");
        const response = await fetchImpl(target, {
          method: "GET",
          headers,
          redirect: "manual",
          signal: controller.signal,
          dispatcher,
        });
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          await response.body?.cancel("MND redirect").catch(() => undefined);
          if (location === null) {
            throw new MndCatalogTransportError(
              "REDIRECT_REJECTED",
              `MND redirect ${response.status} omitted Location`,
            );
          }
          if (redirectCount === maximumRedirects) {
            throw new MndCatalogTransportError(
              "REDIRECT_LIMIT",
              `MND documentation redirect limit ${maximumRedirects} exceeded`,
            );
          }
          const next = new URL(location, target);
          target = assertMndDocumentationUrl(next);
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel("MND HTTP status rejected").catch(() => undefined);
          throw new MndCatalogTransportError(
            "HTTP_STATUS",
            `MND documentation returned HTTP ${response.status}`,
          );
        }
        const mimeType = response.headers.get("content-type") ?? "";
        if (!/^text\/html(?:\s*;|$)/iu.test(mimeType)) {
          await response.body?.cancel("MND MIME rejected").catch(() => undefined);
          throw new MndCatalogTransportError(
            "CONTENT_TYPE_REJECTED",
            `MND documentation is not HTML: ${mimeType || "missing"}`,
          );
        }
        const bytes = await readBoundedMndBody(response as unknown as Response, maximumBodyBytes);
        let decoded: string;
        try {
          decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          throw new MndCatalogTransportError(
            "INVALID_UTF8",
            "MND documentation is not valid UTF-8",
          );
        }
        const body = sanitizeMndDocumentationHtml(decoded);
        const sanitizedBytes = Buffer.from(body, "utf8");
        return {
          officialUrl: target.toString(),
          body,
          mimeType,
          byteLength: sanitizedBytes.length,
          sha256: mndSha256(sanitizedBytes),
        };
      } finally {
        await dispatcher.destroy().catch(() => undefined);
      }
    }
    throw new MndCatalogTransportError(
      "REDIRECT_LIMIT",
      "MND documentation redirect loop escaped the bounded reader",
    );
  } catch (error) {
    if (controller.signal.aborted) {
      throw new MndCatalogTransportError(
        "REQUEST_TIMEOUT",
        `MND documentation request exceeded ${timeoutMs} ms`,
      );
    }
    if (
      error instanceof MndCatalogTransportError ||
      error instanceof MndCatalogValidationError
    ) {
      throw error;
    }
    throw new MndCatalogTransportError(
      "REQUEST_FAILED",
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    clearTimeout(timer);
  }
}

function validatePageSeries(
  pages: readonly MndParsedListPage[],
  apiOnly: boolean,
): MndDatasetListRow[] {
  const sorted = [...pages].sort((left, right) => left.currentPage - right.currentPage);
  if (sorted.length === 0) {
    throw new MndCatalogValidationError("PAGE_TOTAL_MISMATCH", "empty MND page series");
  }
  const first = sorted[0]!;
  if (first.pageCount !== sorted.length) {
    throw new MndCatalogValidationError(
      "PAGE_TOTAL_MISMATCH",
      `MND page series has ${sorted.length} pages but reports ${first.pageCount}`,
    );
  }
  for (let index = 0; index < sorted.length; index += 1) {
    const page = sorted[index]!;
    if (
      page.currentPage !== index + 1 ||
      page.pageCount !== first.pageCount ||
      page.totalCount !== first.totalCount ||
      page.apiOnly !== apiOnly
    ) {
      throw new MndCatalogValidationError(
        "PAGE_TOTAL_MISMATCH",
        "MND totals or page identities changed during enumeration",
      );
    }
  }
  const rows = sorted.flatMap((page) => page.rows);
  if (rows.length !== first.totalCount) {
    throw new MndCatalogValidationError(
      "PAGE_TOTAL_MISMATCH",
      `MND page rows ${rows.length} do not equal reported total ${first.totalCount}`,
    );
  }
  const ids = rows.map((row) => row.infId);
  if (new Set(ids).size !== ids.length) {
    throw new MndCatalogValidationError(
      "DUPLICATE_ID",
      "MND page series repeats a dataset infId",
    );
  }
  return rows.sort((left, right) => compareMndId(left.infId, right.infId));
}

function listRowIdentity(row: MndDatasetListRow): string {
  return canonicalMndJson({
    infId: row.infId,
    publicInformationTitle: row.publicInformationTitle,
    serviceTitle: row.serviceTitle,
    description: row.description,
    formats: [...row.formats].sort(compareText),
    provider: row.provider,
    category: row.category,
    modifiedDate: row.modifiedDate,
  });
}

export function resolveMndAliasTargetStatus(
  value: MndDataGoAlias,
  datasets: readonly MndDatasetListRow[],
  apiDetails: readonly MndApiDetail[],
): MndAliasTargetStatus {
  const dataset = datasets.find((candidate) => candidate.infId === value.infId);
  if (dataset === undefined) return "ABSENT_FROM_CURRENT_LIST";
  const currentApi = apiDetails.some((detail) => detail.infId === value.infId);
  if (value.kind === "API") {
    return currentApi && dataset.formats.includes("A")
      ? "CURRENT_API"
      : "CURRENT_DATASET_NON_API";
  }
  return currentApi
    ? "CURRENT_DATASET_API_VIA_NON_API_ALIAS"
    : "CURRENT_DATASET_NON_API";
}

export function deriveMndCatalogContract(
  datasets: readonly MndDatasetListRow[],
  apiDetails: readonly MndApiDetail[],
  aliases: readonly MndDataGoAlias[],
  fullListPageCount: number,
  apiListPageCount: number,
): MndCatalogContract {
  const datasetIds = datasets.map((dataset) => dataset.infId);
  const apiIds = apiDetails.map((detail) => detail.infId);
  if (
    new Set(datasetIds).size !== datasetIds.length ||
    new Set(apiIds).size !== apiIds.length ||
    new Set(aliases.map((value) => value.dataGoId)).size !== aliases.length
  ) {
    throw new MndCatalogValidationError(
      "DUPLICATE_ID",
      "MND contract inputs contain duplicate stable identities",
    );
  }
  const apiAliasCount = aliases.filter((value) => value.kind === "API").length;
  const datasetOnlyAliasCount = aliases.length - apiAliasCount;
  const aliasStatuses = aliases.map((value) => ({
    value,
    status: resolveMndAliasTargetStatus(value, datasets, apiDetails),
  }));
  const currentApiAliasCount = aliasStatuses.filter(
    ({ status }) => status === "CURRENT_API",
  ).length;
  return {
    fullListPageCount,
    apiListPageCount,
    datasetCount: datasets.length,
    apiCount: apiDetails.length,
    dataGoAliasCount: aliases.length,
    dataGoApiAliasCount: apiAliasCount,
    dataGoDatasetOnlyAliasCount: datasetOnlyAliasCount,
    // Eight data.go.kr outbound links are historical alias evidence. At best
    // they cover eight of the 79 APIs, so 71 is the minimum direct-only set.
    // The current direct-list overlap is recorded separately and is presently 2.
    dataGoMinimumDirectOnlyApiCount: apiDetails.length - apiAliasCount,
    dataGoCurrentApiAliasCount: currentApiAliasCount,
    dataGoCurrentDirectOnlyApiCount: apiDetails.length - currentApiAliasCount,
    datasetIdsSha256: sortedHash(datasetIds),
    apiDatasetIdsSha256: sortedHash(apiIds),
    apiServiceMapSha256: sortedHash(
      apiDetails.map((detail) => `${detail.infId}\0${detail.serviceCode}`),
    ),
    datasetFormatMapSha256: sortedHash(
      datasets.map(
        (dataset) =>
          `${dataset.infId}\0${[...dataset.formats].sort(compareText).join(",")}`,
      ),
    ),
    dataGoAliasMapSha256: sortedHash(
      aliases.map((value) => `${value.dataGoId}\0${value.infId}\0${value.kind}`),
    ),
    dataGoAliasTargetStatusMapSha256: sortedHash(
      aliasStatuses.map(
        ({ value, status }) => `${value.dataGoId}\0${status}`,
      ),
    ),
  };
}

function contractBlockerCode(key: keyof MndCatalogContract): MndCatalogBlockerCode {
  if (key === "fullListPageCount" || key === "apiListPageCount") return "PAGE_COUNT_MISMATCH";
  if (key === "datasetCount") return "DATASET_COUNT_MISMATCH";
  if (key === "apiCount") return "API_COUNT_MISMATCH";
  if (
    key === "dataGoAliasCount" ||
    key === "dataGoApiAliasCount" ||
    key === "dataGoDatasetOnlyAliasCount"
  ) return "ALIAS_COUNT_MISMATCH";
  if (
    key === "dataGoMinimumDirectOnlyApiCount" ||
    key === "dataGoCurrentDirectOnlyApiCount"
  ) return "DIRECT_ONLY_COUNT_MISMATCH";
  if (key === "dataGoCurrentApiAliasCount") return "ALIAS_COUNT_MISMATCH";
  if (key === "datasetIdsSha256") return "DATASET_ID_CHURN";
  if (key === "apiDatasetIdsSha256") return "API_ID_CHURN";
  if (key === "apiServiceMapSha256") return "API_SERVICE_CHURN";
  if (key === "datasetFormatMapSha256") return "FORMAT_CHURN";
  return "ALIAS_CHURN";
}

export function auditMndCatalog(
  datasets: readonly MndDatasetListRow[],
  apiDetails: readonly MndApiDetail[],
  aliases: readonly MndDataGoAlias[],
  documents: readonly MndDocumentEvidence[],
  fullListPageCount: number,
  apiListPageCount: number,
  expectedContract: MndCatalogContract = MND_OPEN_DATA_EXPECTED_CONTRACT,
): MndCatalogAudit {
  const observedContract = deriveMndCatalogContract(
    datasets,
    apiDetails,
    aliases,
    fullListPageCount,
    apiListPageCount,
  );
  const blockers: MndCatalogBlocker[] = [];
  for (const key of Object.keys(expectedContract) as Array<keyof MndCatalogContract>) {
    if (observedContract[key] !== expectedContract[key]) {
      blockers.push({
        code: contractBlockerCode(key),
        expected: expectedContract[key],
        observed: observedContract[key],
        message: `MND contract field ${key} drifted`,
      });
    }
  }
  const missingLicenses = apiDetails.filter((detail) => detail.license === null);
  if (missingLicenses.length > 0) {
    blockers.push({
      code: "MISSING_LICENSE",
      expected: 0,
      observed: missingLicenses.length,
      message: `MND API documents without published license metadata: ${missingLicenses
        .map((detail) => detail.infId)
        .join(",")}`,
    });
  }
  const currentDataGoApiAliases = aliases.filter(
    (value) =>
      resolveMndAliasTargetStatus(value, datasets, apiDetails) === "CURRENT_API",
  ).length;
  return {
    complete: blockers.length === 0,
    expectedContract: { ...expectedContract },
    observedContract,
    blockers,
    coverage: {
      datasets: datasets.length,
      apis: apiDetails.length,
      dataGoAliases: aliases.length,
      dataGoApiAliases: aliases.filter((value) => value.kind === "API").length,
      currentDataGoApiAliases,
      directOnlyApis: apiDetails.length - currentDataGoApiAliases,
      minimumDirectOnlyApisFromAliasEvidence:
        apiDetails.length - aliases.filter((value) => value.kind === "API").length,
      documents: documents.length,
      actualValueCalls: 0,
    },
  };
}

export type MndDocumentFetcher = (url: string) => Promise<MndRawDocument>;

async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  worker: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  const runners = Array.from(
    { length: Math.min(concurrency, Math.max(1, values.length)) },
    async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= values.length) return;
        results[index] = await worker(values[index] as T, index);
      }
    },
  );
  await Promise.all(runners);
  return results;
}

export async function collectMndOpenDataCatalog(options: {
  fetchDocument?: MndDocumentFetcher;
  concurrency?: number;
  maximumTotalBytes?: number;
  expectedContract?: MndCatalogContract;
  aliases?: readonly MndDataGoAlias[];
  failOnIncomplete?: boolean;
} = {}): Promise<MndCollectedCatalog> {
  const concurrency = options.concurrency ?? 4;
  const maximumTotalBytes = options.maximumTotalBytes ?? 64 * 1024 * 1024;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new MndCatalogTransportError(
      "INVALID_LIMIT",
      "MND concurrency must be an integer from 1 to 8",
    );
  }
  if (
    !Number.isSafeInteger(maximumTotalBytes) ||
    maximumTotalBytes < 1024 * 1024 ||
    maximumTotalBytes > 256 * 1024 * 1024
  ) {
    throw new MndCatalogTransportError(
      "INVALID_LIMIT",
      "MND total byte budget must be from 1 MiB to 256 MiB",
    );
  }
  const fetchDocument =
    options.fetchDocument ?? ((url: string) => fetchMndDocumentationHtml(url));
  const documents: MndDocumentEvidence[] = [];
  const rawDocuments: MndRawDocument[] = [];
  let consumedBytes = 0;
  const fetchAndKeep = async (
    url: string,
    kind: MndDocumentEvidence["kind"],
    parseRowCount: (body: string) => number,
  ): Promise<MndRawDocument> => {
    const expectedUrl = assertMndDocumentationUrl(url).toString();
    const fetched = await fetchDocument(expectedUrl);
    if (assertMndDocumentationUrl(fetched.officialUrl).toString() !== expectedUrl) {
      throw new MndCatalogTransportError(
        "DOCUMENT_IDENTITY_MISMATCH",
        `MND fetcher returned ${fetched.officialUrl} for ${expectedUrl}`,
      );
    }
    const fetchedBytes = Buffer.from(fetched.body, "utf8");
    if (
      fetchedBytes.length !== fetched.byteLength ||
      mndSha256(fetchedBytes) !== fetched.sha256 ||
      !/^text\/html(?:\s*;|$)/iu.test(fetched.mimeType)
    ) {
      throw new MndCatalogTransportError(
        "DOCUMENT_PROVENANCE_MISMATCH",
        `MND fetcher returned invalid body provenance for ${expectedUrl}`,
      );
    }
    // Enforce redaction at the collection boundary even for injected/custom
    // fetchers, then hash exactly the bytes eligible for ledger persistence.
    const sanitizedBody = sanitizeMndDocumentationHtml(fetched.body);
    assertMndDocumentationRedacted(sanitizedBody);
    const sanitizedBytes = Buffer.from(sanitizedBody, "utf8");
    const document: MndRawDocument = {
      officialUrl: expectedUrl,
      body: sanitizedBody,
      mimeType: fetched.mimeType,
      byteLength: sanitizedBytes.length,
      sha256: mndSha256(sanitizedBytes),
    };
    consumedBytes += document.byteLength;
    if (consumedBytes > maximumTotalBytes) {
      throw new MndCatalogTransportError(
        "TOTAL_BODY_BUDGET",
        `MND documentation exceeded total byte budget ${maximumTotalBytes}`,
      );
    }
    documents.push({
      officialUrl: expectedUrl,
      kind,
      mimeType: document.mimeType,
      byteLength: document.byteLength,
      sha256: document.sha256,
      rowCount: parseRowCount(document.body),
    });
    rawDocuments.push(document);
    return document;
  };

  // The legacy JSP occasionally renders another concurrent request's page marker.
  // Catalog pages are therefore read serially even when API-document concurrency is
  // higher; every returned marker must still agree with the requested page.
  const firstFullDocument = await fetchAndKeep(
    buildMndListUrl(1),
    "FULL_LIST",
    (body) => parseMndDatasetListPage(body, false).rows.length,
  );
  const firstApiDocument = await fetchAndKeep(
    buildMndListUrl(1, true),
    "API_FILTERED_LIST",
    (body) => parseMndDatasetListPage(body, true).rows.length,
  );
  const firstFullPage = parseMndDatasetListPage(firstFullDocument.body, false);
  const firstApiPage = parseMndDatasetListPage(firstApiDocument.body, true);

  const remainingFullPages = await mapConcurrent(
    Array.from({ length: firstFullPage.pageCount - 1 }, (_value, index) => index + 2),
    1,
    async (pageNo) => {
      const document = await fetchAndKeep(
        buildMndListUrl(pageNo),
        "FULL_LIST",
        (body) => parseMndDatasetListPage(body, false).rows.length,
      );
      return parseMndDatasetListPage(document.body, false);
    },
  );
  const remainingApiPages = await mapConcurrent(
    Array.from({ length: firstApiPage.pageCount - 1 }, (_value, index) => index + 2),
    1,
    async (pageNo) => {
      const document = await fetchAndKeep(
        buildMndListUrl(pageNo, true),
        "API_FILTERED_LIST",
        (body) => parseMndDatasetListPage(body, true).rows.length,
      );
      return parseMndDatasetListPage(document.body, true);
    },
  );
  const datasets = validatePageSeries(
    [firstFullPage, ...remainingFullPages],
    false,
  );
  const filteredApis = validatePageSeries(
    [firstApiPage, ...remainingApiPages],
    true,
  );
  const fullApiRows = datasets.filter((dataset) => dataset.formats.includes("A"));
  if (
    canonicalMndJson(fullApiRows.map((dataset) => dataset.infId).sort(compareMndId)) !==
    canonicalMndJson(filteredApis.map((dataset) => dataset.infId).sort(compareMndId))
  ) {
    throw new MndCatalogValidationError(
      "FILTER_RECONCILIATION_FAILED",
      "MND API filter IDs do not equal the OpenAPI formats in the full list",
    );
  }
  const fullById = new Map(datasets.map((dataset) => [dataset.infId, dataset]));
  for (const filtered of filteredApis) {
    const full = fullById.get(filtered.infId);
    if (full === undefined || listRowIdentity(full) !== listRowIdentity(filtered)) {
      throw new MndCatalogValidationError(
        "FILTER_RECONCILIATION_FAILED",
        `MND full/API-filter metadata disagrees for ${filtered.infId}`,
      );
    }
  }

  const apiDetails = await mapConcurrent(
    fullApiRows,
    concurrency,
    async (dataset) => {
      const documentationUrl = buildMndApiDocumentationUrl(dataset.infId);
      const document = await fetchAndKeep(
        documentationUrl,
        "API_DOCUMENTATION",
        (body) => parseMndApiDocumentation(body, dataset.infId).responseFields.length,
      );
      const detail = parseMndApiDocumentation(document.body, dataset.infId);
      if (
        detail.title !== dataset.serviceTitle ||
        detail.datasetTitle !== dataset.publicInformationTitle ||
        detail.provider !== dataset.provider
      ) {
        throw new MndCatalogValidationError(
          "DOCUMENT_IDENTITY_MISMATCH",
          `MND API documentation metadata disagrees with list row ${dataset.infId}`,
        );
      }
      return detail;
    },
  );
  apiDetails.sort((left, right) => compareMndId(left.infId, right.infId));

  const aliases = [...(options.aliases ?? MND_DATA_GO_ALIASES)].sort((left, right) =>
    left.dataGoId.localeCompare(right.dataGoId, "en", { numeric: true }),
  );
  const audit = auditMndCatalog(
    datasets,
    apiDetails,
    aliases,
    documents,
    firstFullPage.pageCount,
    firstApiPage.pageCount,
    options.expectedContract ?? MND_OPEN_DATA_EXPECTED_CONTRACT,
  );
  const catalog: MndCollectedCatalog = {
    datasets,
    apiDetails,
    aliases,
    documents: documents.sort((left, right) => compareText(left.officialUrl, right.officialUrl)),
    rawDocuments: rawDocuments.sort((left, right) =>
      compareText(left.officialUrl, right.officialUrl),
    ),
    audit,
    collectionPolicy: {
      queryTimeNetworkRequired: false,
      actualValueApiCallsPerformed: false,
      onlyPublicCatalogAndDocumentationFetched: true,
      userSpecificKeyRequired: true,
      centralKeySharingProhibited: true,
    },
  };
  if ((options.failOnIncomplete ?? true) && !audit.complete) {
    throw new MndCatalogValidationError(
      "CONTRACT_DRIFT",
      `MND catalog is incomplete: ${audit.blockers
        .map((blocker) => `${blocker.code}:${blocker.message}`)
        .join("; ")}`,
    );
  }
  return catalog;
}

export function buildMndInventoryRecords(
  catalog: MndCollectedCatalog,
): MndInventoryRecord[] {
  if (!catalog.audit.complete) {
    throw new MndCatalogValidationError(
      "INCOMPLETE_CATALOG",
      "refusing to build MND observations from an incomplete audit",
    );
  }
  const details = new Map(catalog.apiDetails.map((detail) => [detail.infId, detail]));
  const aliasesByInfId = new Map<string, MndDataGoAlias[]>();
  for (const value of catalog.aliases) {
    const current = aliasesByInfId.get(value.infId) ?? [];
    current.push(value);
    aliasesByInfId.set(value.infId, current);
  }
  const records: MndInventoryRecord[] = [];
  for (const dataset of catalog.datasets) {
    const detail = details.get(dataset.infId);
    const aliases = aliasesByInfId.get(dataset.infId) ?? [];
    records.push({
      externalId: `dataset:${dataset.infId}`,
      recordType: "MND_OPEN_DATA_DATASET",
      title: dataset.serviceTitle,
      description: detail?.description || dataset.description,
      classification: dataset.category,
      providerName: dataset.provider,
      landingUrl: detail?.documentationUrl ?? dataset.landingUrl,
      sourceModifiedAt: dataset.modifiedDate.replaceAll(".", "-") + "T00:00:00+09:00",
      payload: {
        source_id: MND_OPEN_DATA_SOURCE_ID,
        inf_id: dataset.infId,
        public_information_title: dataset.publicInformationTitle,
        formats: dataset.formats,
        primary_format: dataset.primaryFormat,
        format_landing_urls: dataset.formatLandingUrls,
        provider: dataset.provider,
        category: dataset.category,
        list_description: dataset.description,
        views_at_collection: dataset.views,
        api_external_id:
          detail === undefined ? null : `api:${detail.infId}:${detail.serviceCode}`,
        data_go_aliases: aliases.map((value) => ({
          data_go_id: value.dataGoId,
          title: value.title,
          landing_url: value.landingUrl,
          evidence_source_id: value.evidenceSourceId,
          observed_official_outbound_url: value.observedOfficialOutboundUrl,
          current_target_status: resolveMndAliasTargetStatus(
            value,
            catalog.datasets,
            catalog.apiDetails,
          ),
        })),
        metadata_scope:
          detail === undefined
            ? "LIST_ONLY_NON_API_DETAIL_NOT_FETCHED_TO_AVOID_VALUE_BODY"
            : "LIST_AND_PUBLIC_API_DOCUMENTATION",
        query_time_network_required: false,
        actual_value_calls_performed: false,
      },
      checklistStatus: detail === undefined ? "ACCESS_EVIDENCE_READY" : "BLOCKED_AUTH",
    });
  }
  for (const detail of catalog.apiDetails) {
    const aliases = aliasesByInfId.get(detail.infId) ?? [];
    records.push({
      externalId: `api:${detail.infId}:${detail.serviceCode}`,
      recordType: "MND_OPEN_DATA_API",
      title: detail.title,
      description: detail.description,
      classification: detail.metadata.classification ?? "\uAD6D\uBC29",
      providerName: detail.provider,
      landingUrl: detail.documentationUrl,
      sourceModifiedAt: detail.metadata.dataAsOf
        ? detail.metadata.dataAsOf.replaceAll(".", "-") + "T00:00:00+09:00"
        : null,
      payload: {
        parent_source_id: MND_OPEN_DATA_SOURCE_ID,
        parent_external_id: `dataset:${detail.infId}`,
        parent_record_type: "MND_OPEN_DATA_DATASET",
        inf_id: detail.infId,
        dataset_id: detail.datasetId,
        service_code: detail.serviceCode,
        method: "GET",
        published_request_address: detail.publishedRequestAddress,
        normalized_request_origin: detail.normalizedRequestOrigin,
        endpoint_template: detail.endpointTemplate,
        documentation_url: detail.documentationUrl,
        request_fields: detail.requestFields,
        response_fields: detail.responseFields,
        join_candidates: detail.joinCandidates,
        metadata: detail.metadata,
        license: detail.license,
        authentication: detail.authentication,
        access_blockers: [
          "USER_SPECIFIC_KEY_REQUIRED",
          "CENTRAL_KEY_SHARING_PROHIBITED",
        ],
        data_go_aliases: aliases.map((value) => ({
          data_go_id: value.dataGoId,
          landing_url: value.landingUrl,
          observed_official_outbound_url: value.observedOfficialOutboundUrl,
          current_target_status: resolveMndAliasTargetStatus(
            value,
            catalog.datasets,
            catalog.apiDetails,
          ),
        })),
        query_time_network_required: false,
        actual_value_calls_performed: false,
      },
      checklistStatus: "BLOCKED_AUTH",
    });
  }
  const detailById = new Map(catalog.apiDetails.map((detail) => [detail.infId, detail]));
  const datasetById = new Map(catalog.datasets.map((dataset) => [dataset.infId, dataset]));
  for (const value of catalog.aliases) {
    const dataset = datasetById.get(value.infId);
    const detail = detailById.get(value.infId);
    const currentTargetStatus = resolveMndAliasTargetStatus(
      value,
      catalog.datasets,
      catalog.apiDetails,
    );
    records.push({
      externalId: `data-go:${value.dataGoId}`,
      recordType: "MND_OPEN_DATA_DATA_GO_ALIAS",
      title: value.title,
      description: `data.go.kr alias to direct MND metadata ${value.infId}`,
      classification: dataset?.category ?? "\uAD6D\uBC29",
      providerName: dataset?.provider ?? "\uAD6D\uBC29\uBD80",
      landingUrl: value.landingUrl,
      sourceModifiedAt: null,
      payload: {
        data_go_id: value.dataGoId,
        alias_kind: value.kind,
        evidence_source_id: value.evidenceSourceId,
        evidence_record_type: value.evidenceRecordType,
        observed_official_outbound_url: value.observedOfficialOutboundUrl,
        normalized_mnd_url: value.normalizedMndUrl,
        current_target_status: currentTargetStatus,
        current_target_limitation:
          currentTargetStatus === "CURRENT_API"
            ? null
            : "HISTORICAL_DATA_GO_OUTBOUND_DOES_NOT_CURRENTLY_RESOLVE_TO_A_DIRECT_MND_API_LIST_ENTRY",
        target_dataset_external_id:
          dataset === undefined ? null : `dataset:${value.infId}`,
        target_api_external_id:
          currentTargetStatus === "CURRENT_API" && detail !== undefined
            ? `api:${detail.infId}:${detail.serviceCode}`
            : null,
        actual_value_calls_performed: false,
      },
      checklistStatus: "EXACT_ALIAS_COVERED",
    });
  }
  records.sort((left, right) =>
    compareText(
      `${left.recordType}\0${left.externalId}`,
      `${right.recordType}\0${right.externalId}`,
    ),
  );
  const keys = records.map((record) => `${record.recordType}\0${record.externalId}`);
  if (new Set(keys).size !== keys.length) {
    throw new MndCatalogValidationError(
      "DUPLICATE_RECORD_ID",
      "MND inventory record identities collide",
    );
  }
  return records;
}
