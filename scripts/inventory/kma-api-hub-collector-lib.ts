import { createHash } from "node:crypto";

import { load, type CheerioAPI, type Cheerio } from "cheerio";
import type { AnyNode } from "domhandler";

export const KMA_API_HUB_SOURCE_ID = "kma-api-hub";
export const KMA_API_HUB_ORIGIN = "https://apihub.kma.go.kr";
export const KMA_API_HUB_INDUSTRIAL_CATEGORY_ID = "1085";

export type KmaCatalogKind = "NORMAL" | "INDUSTRIAL";

export interface KmaCategory {
  categoryId: string;
  title: string;
  description: string;
  kind: KmaCatalogKind;
  landingUrl: string;
}

export interface KmaGroupReference {
  categoryId: string;
  groupId: string;
  title: string;
  kind: KmaCatalogKind;
  dataTab: string | null;
  landingUrl: string;
}

export interface KmaDetailField {
  name: string;
  value: string;
}

export interface KmaApiField {
  name: string;
  meaning: string | null;
  description: string | null;
}

export interface KmaOperationPlacement {
  operationId: string;
  categoryId: string;
  categoryTitle: string;
  groupId: string;
  groupTitle: string;
  catalogKind: KmaCatalogKind;
  sectionTitle: string;
  sectionDescription: string;
  title: string;
  documentationUrl: string;
  endpointTemplate: string;
  requestFields: KmaApiField[];
  responseFields: KmaApiField[];
}

export interface KmaParsedGroupPage {
  category: KmaCategory;
  groups: KmaGroupReference[];
  selectedGroup: KmaGroupReference;
  details: KmaDetailField[];
  placements: KmaOperationPlacement[];
  schemaEvidence: {
    sectionCount: number;
    operationHeadingCount: number;
    endpointLinkCount: number;
    requestTableCount: number;
    responseTableCount: number;
  };
}

export interface KmaRawDocument {
  officialUrl: string;
  body: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
  rowCount: number | null;
}

export interface KmaCollectedCatalog {
  categories: KmaCategory[];
  groups: KmaGroupReference[];
  placements: KmaOperationPlacement[];
  documents: KmaRawDocument[];
  audit: KmaCatalogAudit;
}

export interface KmaCatalogContract {
  normalCategoryCount: number;
  industrialCategoryCount: number;
  normalGroupCount: number;
  industrialGroupCount: number;
  normalPlacementCount: number;
  industrialPlacementCount: number;
  normalUniqueOperationCount: number;
  industrialUniqueOperationCount: number;
  combinedUniqueOperationCount: number;
  normalCategoryIdsSha256: string;
  normalGroupKeysSha256: string;
  industrialGroupIdsSha256: string;
  normalUniqueOperationIdsSha256: string;
  industrialUniqueOperationIdsSha256: string;
  combinedUniqueOperationIdsSha256: string;
  normalOperationIdMultisetSha256: string;
  industrialOperationIdMultisetSha256: string;
  normalGroupOperationContractSha256: string;
  industrialGroupOperationContractSha256: string;
}

export interface KmaCatalogBlocker {
  code:
    | "CATEGORY_COUNT_MISMATCH"
    | "GROUP_COUNT_MISMATCH"
    | "PLACEMENT_COUNT_MISMATCH"
    | "UNIQUE_OPERATION_COUNT_MISMATCH"
    | "CATEGORY_ID_CHURN"
    | "GROUP_ID_CHURN"
    | "OPERATION_ID_CHURN"
    | "DUPLICATE_ID_MULTIPLICITY_CHURN"
    | "GROUP_PLACEMENT_CHURN"
    | "OPERATION_ID_NAMESPACE_COLLISION"
    | "SCHEMA_CHANGE";
  expected: string | number | boolean;
  observed: string | number | boolean;
  message: string;
}

export interface KmaCatalogAudit {
  complete: boolean;
  observedContract: KmaCatalogContract;
  expectedContract: KmaCatalogContract;
  blockers: KmaCatalogBlocker[];
  counts: {
    categories: number;
    groups: number;
    placements: number;
    uniqueOperations: number;
    duplicatePlacements: number;
    normalPlacements: number;
    industrialPlacements: number;
  };
}

export interface KmaInventoryRecord {
  externalId: string;
  recordType:
    | "KMA_API_CATEGORY"
    | "KMA_API_GROUP"
    | "KMA_API_OPERATION"
    | "KMA_API_OPERATION_PLACEMENT";
  title: string;
  description: string;
  classification: string;
  landingUrl: string;
  payload: Record<string, unknown>;
  checklistStatus:
    | "ACCESS_EVIDENCE_READY"
    | "BLOCKED_AUTH"
    | "NON_DATA_RECORD_CONFIRMED";
}

export class KmaCatalogValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "KmaCatalogValidationError";
    this.code = code;
  }
}

export class KmaCatalogTransportError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "KmaCatalogTransportError";
    this.code = code;
  }
}

const EXPECTED_NORMAL_CATEGORY_IDS = [
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  "10",
  "12",
  "14",
  "971",
] as const;

export const KMA_API_HUB_EXPECTED_CONTRACT: Readonly<KmaCatalogContract> = {
  normalCategoryCount: 12,
  industrialCategoryCount: 1,
  normalGroupCount: 55,
  industrialGroupCount: 6,
  normalPlacementCount: 619,
  industrialPlacementCount: 37,
  normalUniqueOperationCount: 444,
  industrialUniqueOperationCount: 37,
  combinedUniqueOperationCount: 481,
  normalCategoryIdsSha256:
    "9c36c70a6d91dc574535000b97e38daa2a60cfe488e31c0a1943d30f9efcdd0c",
  normalGroupKeysSha256:
    "e89ba1ecaff4be5509342abc00deca3085ca3457678a0fea22b94e235f6a2a62",
  industrialGroupIdsSha256:
    "03315ce20ff450a59aa1757ac615a08830c9346758fae4caa57d3e52700b182c",
  normalUniqueOperationIdsSha256:
    "62480e949c7700d61590eeb652dc83877ef19c99ef7b55e181c04a83541a90cb",
  industrialUniqueOperationIdsSha256:
    "31a32abd5fe827cc257111d6a1a20139e466ede73b5df659b2cf3b3befe73a54",
  combinedUniqueOperationIdsSha256:
    "e502d569828c0f57e32f2f7a317d2a435e9422fd80cafa0b7b820b2f7656743e",
  normalOperationIdMultisetSha256:
    "c63aeace5e475c26217366c27c31d384323ecf6dc9642b45540660d20b599705",
  industrialOperationIdMultisetSha256:
    "31a32abd5fe827cc257111d6a1a20139e466ede73b5df659b2cf3b3befe73a54",
  normalGroupOperationContractSha256:
    "06e7800558d34d3c07145bd8526e51ac652874e2d9deed8e0a2fe88062402147",
  industrialGroupOperationContractSha256:
    "67da29f5dfb0d9ae9fc049be5704d28cfb2e5ad68f5826775f49bdbdc390192d",
};

const DOCUMENT_PATHS = new Set([
  "/main.do",
  "/apiList.do",
  "/specialApiList.do",
]);
const DOCUMENT_QUERY_KEYS: Record<string, ReadonlySet<string>> = {
  "/main.do": new Set(),
  "/apiList.do": new Set(["seqApi", "seqApiSub"]),
  "/specialApiList.do": new Set(["seqApi", "seqApiSub"]),
};
const CREDENTIAL_PARAMETER = /^(?:api[-_]?key|auth[-_]?key|service[-_]?key|access[-_]?token|token)$/iu;
const NUMERIC_ID = /^\d+$/u;

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareNumericText(left: string, right: string): number {
  return left.localeCompare(right, "en", { numeric: true });
}

function normalizeText(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function sortedHash(values: Iterable<string>): string {
  return sha256([...values].sort(compareNumericText).join("\n"));
}

export function canonicalizeKmaPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeKmaPayload);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => compareText(left, right))
      .map(([key, item]) => [key, canonicalizeKmaPayload(item)]),
  );
}

export function canonicalKmaJson(value: unknown): string {
  return JSON.stringify(canonicalizeKmaPayload(value));
}

function requireNumericId(value: string, context: string): string {
  if (!NUMERIC_ID.test(value)) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `${context} must be a numeric internal ID`,
    );
  }
  return value;
}

function exactOne<T>(values: readonly T[], context: string): T {
  if (values.length !== 1) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `${context} expected exactly one value, found ${values.length}`,
    );
  }
  return values[0] as T;
}

export function assertKmaDocumentationUrl(value: string | URL): URL {
  let url: URL;
  try {
    url = value instanceof URL ? new URL(value.toString()) : new URL(value);
  } catch {
    throw new KmaCatalogTransportError("INVALID_URL", "documentation URL is invalid");
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "apihub.kma.go.kr" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    throw new KmaCatalogTransportError(
      "SSRF_URL_REJECTED",
      "documentation URL must be credential-free HTTPS on apihub.kma.go.kr",
    );
  }
  if (!DOCUMENT_PATHS.has(url.pathname)) {
    throw new KmaCatalogTransportError(
      "SSRF_PATH_REJECTED",
      `documentation path is not allowlisted: ${url.pathname}`,
    );
  }
  const allowedKeys = DOCUMENT_QUERY_KEYS[url.pathname] as ReadonlySet<string>;
  const seen = new Set<string>();
  for (const [key, valuePart] of url.searchParams) {
    if (!allowedKeys.has(key) || seen.has(key) || !NUMERIC_ID.test(valuePart)) {
      throw new KmaCatalogTransportError(
        "SSRF_QUERY_REJECTED",
        `documentation query is not allowlisted: ${key}`,
      );
    }
    seen.add(key);
  }
  if (url.pathname === "/main.do" && seen.size !== 0) {
    throw new KmaCatalogTransportError(
      "SSRF_QUERY_REJECTED",
      "main document does not accept query parameters",
    );
  }
  if (
    url.pathname !== "/main.do" &&
    seen.has("seqApiSub") &&
    !seen.has("seqApi")
  ) {
    throw new KmaCatalogTransportError(
      "SSRF_QUERY_REJECTED",
      "seqApiSub requires seqApi",
    );
  }
  return url;
}

export function normalizeKmaEndpointTemplate(rawValue: string): {
  endpointTemplate: string;
  parameterNames: string[];
  credentialParameterNames: string[];
} {
  const compact = normalizeText(rawValue).replace(/\s+/gu, "");
  let url: URL;
  try {
    url = new URL(
      compact
        .replaceAll("{인증키입력}", "credential-placeholder")
        .replaceAll("{인증키}", "credential-placeholder"),
    );
  } catch {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      "operation sample URL is invalid",
    );
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "apihub.kma.go.kr" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    !url.pathname.startsWith("/api/")
  ) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      "operation sample URL must target the official HTTPS /api/ origin",
    );
  }
  const parameterNames: string[] = [];
  const credentialParameterNames: string[] = [];
  const pieces: string[] = [];
  const seenNames = new Set<string>();
  const seenCredentialNames = new Set<string>();
  // A legacy subset uses positional CGI query segments, and a few official
  // examples repeat a named parameter.  Preserve the signature and order while
  // replacing every example value; rejecting those shapes would silently drop
  // documented operations from the census.
  const rawPieces = url.search.length > 1 ? url.search.slice(1).split("&") : [];
  let positionalIndex = 0;
  for (const rawPiece of rawPieces) {
    const separator = rawPiece.indexOf("=");
    if (separator < 0) {
      positionalIndex += 1;
      pieces.push(`{arg${positionalIndex}}`);
      continue;
    }
    let key: string;
    try {
      key = decodeURIComponent(rawPiece.slice(0, separator).replaceAll("+", " "));
    } catch {
      throw new KmaCatalogValidationError(
        "SCHEMA_CHANGE",
        "operation sample URL contains an invalid encoded parameter name",
      );
    }
    if (!key) {
      throw new KmaCatalogValidationError(
        "SCHEMA_CHANGE",
        "operation sample URL contains an empty parameter name",
      );
    }
    if (!seenNames.has(key)) {
      parameterNames.push(key);
      seenNames.add(key);
    }
    const credential = CREDENTIAL_PARAMETER.test(key);
    if (credential && !seenCredentialNames.has(key)) {
      credentialParameterNames.push(key);
      seenCredentialNames.add(key);
    }
    pieces.push(`${encodeURIComponent(key)}={${credential ? "credential" : key}}`);
  }
  if (credentialParameterNames.length === 0) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      "operation sample URL no longer exposes an authentication parameter",
    );
  }
  const endpointTemplate = `${KMA_API_HUB_ORIGIN}${url.pathname}${
    pieces.length === 0 ? "" : `?${pieces.join("&")}`
  }`;
  return {
    endpointTemplate,
    parameterNames,
    credentialParameterNames,
  };
}

export function sanitizeKmaDocumentHtml(value: string): string {
  return value
    .replace(
      /((?:\?|&|&amp;)(?:api[-_]?key|auth[-_]?key|service[-_]?key|access[-_]?token|token)=)[^&#"'<\s]*/giu,
      "$1{credential}",
    )
    .replace(
      /((?:api[-_]?key|auth[-_]?key|service[-_]?key|access[-_]?token|token)\s*[:=]\s*)(?:"[^"]*"|'[^']*')/giu,
      '$1"{credential}"',
    );
}

function ownText($: CheerioAPI, element: AnyNode): string {
  return normalizeText($(element).clone().children().remove().end().text());
}

function parseJsonArrayAssignment(
  html: string,
  variableName: string,
): Array<Record<string, unknown>> {
  const escaped = variableName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = html.match(
    new RegExp(`(?:const\\s+)?${escaped}\\s*=\\s*(\\[[\\s\\S]*?\\]);`, "u"),
  );
  if (!match) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `official page no longer exposes ${variableName}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1] as string) as unknown;
  } catch {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `${variableName} is not strict JSON`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `${variableName} must be an array`,
    );
  }
  return parsed.map((value, index) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new KmaCatalogValidationError(
        "SCHEMA_CHANGE",
        `${variableName}[${index}] must be an object`,
      );
    }
    return value as Record<string, unknown>;
  });
}

function scalarText(
  object: Record<string, unknown>,
  key: string,
  context: string,
): string {
  const value = object[key];
  if (typeof value !== "string" && typeof value !== "number") {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `${context}.${key} must be a scalar`,
    );
  }
  const normalized = normalizeText(String(value));
  if (!normalized) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `${context}.${key} must not be empty`,
    );
  }
  return normalized;
}

export function parseKmaMainPage(html: string): KmaCategory[] {
  const $ = load(html);
  if (normalizeText($("title").first().text()) !== "기상청 API허브") {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      "main page title changed",
    );
  }
  const categories = new Map<string, KmaCategory>();
  $(".mlink[onclick*='/apiList.do?seqApi=']").each((_index, element) => {
    const onclick = $(element).attr("onclick") ?? "";
    const match = onclick.match(/\/apiList\.do\?seqApi=(\d+)/u);
    if (!match) return;
    const categoryId = requireNumericId(match[1] as string, "main category ID");
    const title = normalizeText($(element).find("h4").first().text());
    const description = normalizeText($(element).find(".ptex").first().text());
    if (!title || !description) {
      throw new KmaCatalogValidationError(
        "SCHEMA_CHANGE",
        `main category ${categoryId} lacks title or description`,
      );
    }
    const category: KmaCategory = {
      categoryId,
      title,
      description,
      kind: "NORMAL",
      landingUrl: `${KMA_API_HUB_ORIGIN}/apiList.do?seqApi=${categoryId}`,
    };
    const previous = categories.get(categoryId);
    if (previous && canonicalKmaJson(previous) !== canonicalKmaJson(category)) {
      throw new KmaCatalogValidationError(
        "SCHEMA_CHANGE",
        `main category ${categoryId} is conflicting`,
      );
    }
    categories.set(categoryId, category);
  });
  const industrialLinks = $("a[href='/specialApiList.do'] img[alt]")
    .map((_index, element) => normalizeText($(element).attr("alt") ?? ""))
    .get()
    .filter(Boolean);
  const industrialTitle = exactOne(industrialLinks, "industrial category link")
    .replace(/\s*API\s*$/u, "")
    .trim();
  categories.set(KMA_API_HUB_INDUSTRIAL_CATEGORY_ID, {
    categoryId: KMA_API_HUB_INDUSTRIAL_CATEGORY_ID,
    title: industrialTitle,
    description: "산업분야에서 필요로하는 데이터를 묶음으로 제공합니다.",
    kind: "INDUSTRIAL",
    landingUrl: `${KMA_API_HUB_ORIGIN}/specialApiList.do`,
  });
  if (categories.size === 1) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      "main page exposes no normal API category",
    );
  }
  return [...categories.values()].sort((left, right) =>
    compareNumericText(left.categoryId, right.categoryId),
  );
}

function parseNormalGroupReferences(
  html: string,
  categoryId: string,
): KmaGroupReference[] {
  const scriptRows = parseJsonArrayAssignment(html, "apiList");
  const fromScript = scriptRows.map((row, index): KmaGroupReference => {
    const groupId = requireNumericId(
      scalarText(row, "seqApi", `apiList[${index}]`),
      `apiList[${index}].seqApi`,
    );
    return {
      categoryId,
      groupId,
      title: scalarText(row, "nmApi", `apiList[${index}]`),
      kind: "NORMAL",
      dataTab: null,
      landingUrl: `${KMA_API_HUB_ORIGIN}/apiList.do?seqApi=${categoryId}&seqApiSub=${groupId}`,
    };
  });
  const $ = load(html);
  const fromDom: KmaGroupReference[] = [];
  $(".tab_list.type li[onclick*='seqApiSub=']").each((_index, element) => {
    const onclick = $(element).attr("onclick") ?? "";
    const match = onclick.match(/seqApi=(\d+)&(?:amp;)?seqApiSub=(\d+)/u);
    if (!match) return;
    const domCategoryId = requireNumericId(match[1] as string, "DOM category ID");
    const groupId = requireNumericId(match[2] as string, "DOM group ID");
    fromDom.push({
      categoryId: domCategoryId,
      groupId,
      title: normalizeText($(element).find("a").first().text()),
      kind: "NORMAL",
      dataTab: null,
      landingUrl: `${KMA_API_HUB_ORIGIN}/apiList.do?seqApi=${domCategoryId}&seqApiSub=${groupId}`,
    });
  });
  const normalize = (values: KmaGroupReference[]) =>
    [...values].sort((left, right) => compareNumericText(left.groupId, right.groupId));
  if (canonicalKmaJson(normalize(fromScript)) !== canonicalKmaJson(normalize(fromDom))) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `category ${categoryId} script and DOM group lists disagree`,
    );
  }
  if (fromScript.length === 0) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `category ${categoryId} has no groups`,
    );
  }
  const unique = new Set(fromScript.map((group) => group.groupId));
  if (unique.size !== fromScript.length) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `category ${categoryId} repeats a group ID`,
    );
  }
  return fromScript;
}

export function parseKmaNormalCategoryPage(
  html: string,
  expectedCategoryId: string,
): { category: KmaCategory; groups: KmaGroupReference[] } {
  requireNumericId(expectedCategoryId, "expected normal category ID");
  const $ = load(html);
  const pageCategoryId = normalizeText($("#seqApi").attr("value") ?? "");
  if (pageCategoryId !== expectedCategoryId) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `normal category page expected ${expectedCategoryId}, found ${pageCategoryId || "none"}`,
    );
  }
  const title = normalizeText($(".contents h2").first().text());
  const description = normalizeText($(".contents > .tit-cont01").first().text());
  if (!title || !description) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `normal category ${expectedCategoryId} lacks title or description`,
    );
  }
  return {
    category: {
      categoryId: expectedCategoryId,
      title,
      description,
      kind: "NORMAL",
      landingUrl: `${KMA_API_HUB_ORIGIN}/apiList.do?seqApi=${expectedCategoryId}`,
    },
    groups: parseNormalGroupReferences(html, expectedCategoryId),
  };
}

export function parseKmaIndustrialIndexPage(html: string): {
  category: KmaCategory;
  groups: KmaGroupReference[];
} {
  const $ = load(html);
  const categoryId = normalizeText($("#seqApi").attr("value") ?? "");
  if (categoryId !== KMA_API_HUB_INDUSTRIAL_CATEGORY_ID) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `industrial page expected category ${KMA_API_HUB_INDUSTRIAL_CATEGORY_ID}`,
    );
  }
  const title = normalizeText($(".contents h2").first().text());
  const description = normalizeText($(".contents > .tit-cont01").first().text());
  if (!title || !description) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      "industrial category lacks title or description",
    );
  }
  const scriptRows = parseJsonArrayAssignment(html, "apiSubList");
  const groups = scriptRows.map((row, index): KmaGroupReference => {
    const groupId = requireNumericId(
      scalarText(row, "seqApi", `apiSubList[${index}]`),
      `apiSubList[${index}].seqApi`,
    );
    return {
      categoryId,
      groupId,
      title: scalarText(row, "nmApi", `apiSubList[${index}]`),
      kind: "INDUSTRIAL",
      dataTab: scalarText(row, "dataTab", `apiSubList[${index}]`),
      landingUrl: `${KMA_API_HUB_ORIGIN}/specialApiList.do?seqApi=${categoryId}&seqApiSub=${groupId}`,
    };
  });
  const domGroups = $(".tab_list.type li.sub-cell")
    .map((_index, element) => ({
      dataTab: normalizeText($(element).attr("data-tab") ?? ""),
      title: normalizeText($(element).text()),
    }))
    .get();
  if (
    canonicalKmaJson(groups.map(({ dataTab, title: groupTitle }) => ({ dataTab, title: groupTitle }))) !==
    canonicalKmaJson(domGroups)
  ) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      "industrial script and DOM group lists disagree",
    );
  }
  if (new Set(groups.map((group) => group.groupId)).size !== groups.length) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      "industrial page repeats a group ID",
    );
  }
  return {
    category: {
      categoryId,
      title,
      description,
      kind: "INDUSTRIAL",
      landingUrl: `${KMA_API_HUB_ORIGIN}/specialApiList.do`,
    },
    groups,
  };
}

function parseDetailFields($: CheerioAPI): KmaDetailField[] {
  const tables = $(".contents > .Tbl-wrap").filter((_index, element) =>
    normalizeText($(element).find("caption").first().text()).toLowerCase() ===
      "api 상세",
  );
  if (tables.length > 1) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      "normal group exposes multiple api detail tables",
    );
  }
  const result: KmaDetailField[] = [];
  tables.find("tbody tr").each((_index, row) => {
    const name = normalizeText($(row).find("th").first().text());
    const value = normalizeText($(row).find("td").first().text());
    if (name && value) result.push({ name, value });
  });
  return result;
}

function tableHeaderTexts($: CheerioAPI, table: AnyNode): string[] {
  return $(table)
    .find("thead th")
    .map((_index, cell) => normalizeText($(cell).text()))
    .get();
}

function uniqueFields(fields: readonly KmaApiField[]): KmaApiField[] {
  const byJson = new Map<string, KmaApiField>();
  for (const field of fields) {
    const key = canonicalKmaJson(field);
    byJson.set(key, field);
  }
  return [...byJson.values()].sort((left, right) =>
    compareText(canonicalKmaJson(left), canonicalKmaJson(right)),
  );
}

function parseRequestTable($: CheerioAPI, table: AnyNode): KmaApiField[] {
  const headers = tableHeaderTexts($, table);
  const nameIndex = headers.indexOf("인자명");
  if (nameIndex < 0) return [];
  const meaningIndex = headers.indexOf("의미");
  const descriptionIndex = headers.indexOf("설명");
  const fields: KmaApiField[] = [];
  $(table).find("tbody tr").each((_index, row) => {
    const cells = $(row)
      .find("th,td")
      .map((_cellIndex, cell) => normalizeText($(cell).text()))
      .get();
    const name = normalizeText(cells[nameIndex] ?? "");
    if (!name) return;
    fields.push({
      name,
      meaning: meaningIndex >= 0 ? normalizeText(cells[meaningIndex] ?? "") || null : null,
      description:
        descriptionIndex >= 0
          ? normalizeText(cells[descriptionIndex] ?? "") || null
          : null,
    });
  });
  return uniqueFields(fields);
}

function parseResponseTable($: CheerioAPI, table: AnyNode): KmaApiField[] {
  const headers = tableHeaderTexts($, table);
  const nameIndexes = headers
    .map((header, index) => ({ header, index }))
    .filter(({ header }) => header === "변수명" || header === "항목명")
    .map(({ index }) => index);
  if (nameIndexes.length === 0) return [];
  const fields: KmaApiField[] = [];
  $(table).find("tbody tr").each((_index, row) => {
    const cells = $(row)
      .find("th,td")
      .map((_cellIndex, cell) => normalizeText($(cell).text()))
      .get();
    for (const nameIndex of nameIndexes) {
      const name = normalizeText(cells[nameIndex] ?? "");
      if (!name) continue;
      fields.push({
        name,
        meaning: normalizeText(cells[nameIndex + 1] ?? "") || null,
        description: null,
      });
    }
  });
  return uniqueFields(fields);
}

function parseFieldsInRange(
  $: CheerioAPI,
  range: Cheerio<AnyNode>,
): { requestFields: KmaApiField[]; responseFields: KmaApiField[] } {
  const requestFields: KmaApiField[] = [];
  const responseFields: KmaApiField[] = [];
  range.find("table").each((_index, table) => {
    requestFields.push(...parseRequestTable($, table));
    responseFields.push(...parseResponseTable($, table));
  });
  return {
    requestFields: uniqueFields(requestFields),
    responseFields: uniqueFields(responseFields),
  };
}

function placementUrl(
  kind: KmaCatalogKind,
  categoryId: string,
  groupId: string,
): string {
  return kind === "NORMAL"
    ? `${KMA_API_HUB_ORIGIN}/apiList.do?seqApi=${categoryId}&seqApiSub=${groupId}`
    : `${KMA_API_HUB_ORIGIN}/specialApiList.do?seqApi=${categoryId}&seqApiSub=${groupId}`;
}

function operationIdFromHeading($: CheerioAPI, element: AnyNode): string | null {
  const html = $(element).html() ?? "";
  const matches = [...html.matchAll(/onClickGenerateUrl\((\d+)\)/gu)];
  if (matches.length === 0) return null;
  return requireNumericId(
    exactOne(matches, "operation route marker")[1] as string,
    "operation route ID",
  );
}

export function parseKmaNormalGroupPage(
  html: string,
  expectedCategory: KmaCategory,
  expectedGroup: KmaGroupReference,
): KmaParsedGroupPage {
  if (expectedCategory.kind !== "NORMAL" || expectedGroup.kind !== "NORMAL") {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      "normal parser received a non-normal category or group",
    );
  }
  const categoryPage = parseKmaNormalCategoryPage(html, expectedCategory.categoryId);
  if (
    categoryPage.category.title !== expectedCategory.title ||
    categoryPage.category.description !== expectedCategory.description
  ) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `normal category ${expectedCategory.categoryId} metadata disagrees with main page`,
    );
  }
  const selected = categoryPage.groups.find(
    (group) => group.groupId === expectedGroup.groupId,
  );
  if (!selected || selected.title !== expectedGroup.title) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `normal group ${expectedGroup.groupId} is absent or renamed within the same run`,
    );
  }
  const $ = load(html);
  const activeTitles = $(".tab_list.type li.active a")
    .map((_index, element) => normalizeText($(element).text()))
    .get()
    .filter(Boolean);
  if (exactOne(activeTitles, "normal active group") !== expectedGroup.title) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `normal page did not activate group ${expectedGroup.groupId}`,
    );
  }
  const documentationUrl = placementUrl(
    "NORMAL",
    expectedCategory.categoryId,
    expectedGroup.groupId,
  );
  const placements: KmaOperationPlacement[] = [];
  let currentSectionTitle = "";
  let currentSectionDescription = "";
  $(".contents h3, .contents h4").each((_index, heading) => {
    if (heading.tagName === "h3") {
      currentSectionTitle = normalizeText($(heading).text());
      currentSectionDescription = normalizeText(
        $(heading).next("p.tit-cont02").first().text(),
      );
      return;
    }
    const operationId = operationIdFromHeading($, heading);
    if (operationId === null) return;
    if (!currentSectionTitle) {
      throw new KmaCatalogValidationError(
        "SCHEMA_CHANGE",
        `operation ${operationId} appears before a section heading`,
      );
    }
    // A small number of official pages use the h3 as the operation label and
    // leave the route-bearing h4 with only the application button.  Preserve
    // that documented shape instead of inventing a title.
    const title = ownText($, heading) || currentSectionTitle;
    const range = $(heading).nextUntil("h3,h4");
    const sampleUrls = range
      .find("a.url-link")
      .map((_urlIndex, anchor) => normalizeText($(anchor).text()))
      .get()
      .filter(Boolean);
    const endpoint = normalizeKmaEndpointTemplate(
      exactOne(sampleUrls, `operation ${operationId} sample URL`),
    );
    const fields = parseFieldsInRange($, range);
    placements.push({
      operationId,
      categoryId: expectedCategory.categoryId,
      categoryTitle: expectedCategory.title,
      groupId: expectedGroup.groupId,
      groupTitle: expectedGroup.title,
      catalogKind: "NORMAL",
      sectionTitle: currentSectionTitle,
      sectionDescription: currentSectionDescription,
      title,
      documentationUrl,
      endpointTemplate: endpoint.endpointTemplate,
      requestFields: fields.requestFields,
      responseFields: fields.responseFields,
    });
  });
  const rawRouteIds = [...html.matchAll(/onClickGenerateUrl\((\d+)\)/gu)].map(
    (match) => match[1] as string,
  );
  if (rawRouteIds.length !== placements.length) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `normal group ${expectedGroup.groupId} route markers were not mapped one-to-one`,
    );
  }
  const endpointLinkCount = $(".contents a.url-link").length;
  const requestTableCount = $(".contents table").filter((_index, table) =>
    tableHeaderTexts($, table).includes("인자명"),
  ).length;
  const responseTableCount = $(".contents table").filter((_index, table) =>
    tableHeaderTexts($, table).some(
      (header) => header === "변수명" || header === "항목명",
    ),
  ).length;
  if (
    placements.length === 0 ||
    endpointLinkCount !== placements.length ||
    requestTableCount === 0
  ) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `normal group ${expectedGroup.groupId} lost operation, endpoint, or request-table structure`,
    );
  }
  return {
    category: categoryPage.category,
    groups: categoryPage.groups,
    selectedGroup: selected,
    details: parseDetailFields($),
    placements,
    schemaEvidence: {
      sectionCount: $(".contents h3").length,
      operationHeadingCount: placements.length,
      endpointLinkCount,
      requestTableCount,
      responseTableCount,
    },
  };
}

export function parseKmaIndustrialGroupPage(
  html: string,
  expectedCategory: KmaCategory,
  expectedGroup: KmaGroupReference,
): KmaParsedGroupPage {
  if (
    expectedCategory.kind !== "INDUSTRIAL" ||
    expectedGroup.kind !== "INDUSTRIAL"
  ) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      "industrial parser received a non-industrial category or group",
    );
  }
  const index = parseKmaIndustrialIndexPage(html);
  if (
    index.category.title !== expectedCategory.title ||
    index.category.description !== expectedCategory.description
  ) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      "industrial category metadata disagrees within the same run",
    );
  }
  const selected = index.groups.find((group) => group.groupId === expectedGroup.groupId);
  if (!selected || selected.title !== expectedGroup.title) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `industrial group ${expectedGroup.groupId} is absent or renamed within the same run`,
    );
  }
  const $ = load(html);
  const selectedMatches = [
    ...html.matchAll(/\blet\s+seqApiSub\s*=\s*(\d+)\s*;/gu),
  ];
  const selectedId = requireNumericId(
    exactOne(selectedMatches, "industrial selected group marker")[1] as string,
    "industrial selected group ID",
  );
  const parentRows = parseJsonArrayAssignment(html, "apiList").map(
    (row, rowIndex) => ({
      id: requireNumericId(
        scalarText(row, "seqApi", `apiList[${rowIndex}]`),
        `apiList[${rowIndex}].seqApi`,
      ),
      title: scalarText(row, "nmApi", `apiList[${rowIndex}]`),
    }),
  );
  const activeParents = $(".tab_list.type > ul > li.active")
    .map((_index, element) => ({
      title: normalizeText($(element).children("a").first().text()),
      tab:
        ($(element).attr("onclick") ?? "").match(
          /onClickShowSubMenu\('([^']+)'\)/u,
        )?.[1] ?? "",
    }))
    .get();
  const activeParent = exactOne(activeParents, "industrial active parent tab");
  const activeParentRow = parentRows.find(
    (row) => row.title === activeParent.title && row.id === selectedId,
  );
  const expectedDataTab = expectedGroup.dataTab ?? "";
  const belongsToActiveParent =
    expectedDataTab === activeParent.tab ||
    expectedDataTab.startsWith(`${activeParent.tab}-`);
  if (!activeParentRow || !belongsToActiveParent) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `industrial page did not activate the parent tab for group ${expectedGroup.groupId}`,
    );
  }
  const documentationUrl = placementUrl(
    "INDUSTRIAL",
    expectedCategory.categoryId,
    expectedGroup.groupId,
  );
  const placements: KmaOperationPlacement[] = [];
  $(".contents h3").each((_index, section) => {
    const range = $(section).nextUntil("h3");
    const routeHeadings = range
      .filter("h4")
      .add(range.find("h4"))
      .filter((_headingIndex, heading) => operationIdFromHeading($, heading) !== null);
    if (routeHeadings.length !== 1) {
      throw new KmaCatalogValidationError(
        "SCHEMA_CHANGE",
        `industrial operation section must expose one route ID, found ${routeHeadings.length}`,
      );
    }
    const operationId = operationIdFromHeading($, routeHeadings.get(0) as AnyNode) as string;
    const title = normalizeText($(section).text());
    if (!title) {
      throw new KmaCatalogValidationError(
        "SCHEMA_CHANGE",
        `industrial operation ${operationId} has an empty title`,
      );
    }
    const sampleUrls = range
      .find("a.url-link")
      .map((_urlIndex, anchor) => normalizeText($(anchor).text()))
      .get()
      .filter(Boolean);
    const endpoint = normalizeKmaEndpointTemplate(
      exactOne(sampleUrls, `industrial operation ${operationId} sample URL`),
    );
    const fields = parseFieldsInRange($, range);
    if (fields.requestFields.length === 0) {
      throw new KmaCatalogValidationError(
        "SCHEMA_CHANGE",
        `industrial operation ${operationId} lost its request fields`,
      );
    }
    placements.push({
      operationId,
      categoryId: expectedCategory.categoryId,
      categoryTitle: expectedCategory.title,
      groupId: expectedGroup.groupId,
      groupTitle: expectedGroup.title,
      catalogKind: "INDUSTRIAL",
      sectionTitle: title,
      sectionDescription: normalizeText($(section).next("p.tit-cont02").first().text()),
      title,
      documentationUrl,
      endpointTemplate: endpoint.endpointTemplate,
      requestFields: fields.requestFields,
      responseFields: fields.responseFields,
    });
  });
  const rawRouteIds = [...html.matchAll(/onClickGenerateUrl\((\d+)\)/gu)].map(
    (match) => match[1] as string,
  );
  const endpointLinkCount = $(".contents a.url-link").length;
  const requestTableCount = $(".contents table").filter((_index, table) =>
    tableHeaderTexts($, table).includes("인자명"),
  ).length;
  const responseTableCount = $(".contents table").filter((_index, table) =>
    tableHeaderTexts($, table).some(
      (header) => header === "변수명" || header === "항목명",
    ),
  ).length;
  if (
    placements.length === 0 ||
    rawRouteIds.length !== placements.length ||
    endpointLinkCount !== placements.length ||
    requestTableCount < placements.length
  ) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `industrial group ${expectedGroup.groupId} lost operation, endpoint, or request-table structure`,
    );
  }
  return {
    category: index.category,
    groups: index.groups,
    selectedGroup: selected,
    details: [],
    placements,
    schemaEvidence: {
      sectionCount: $(".contents h3").length,
      operationHeadingCount: placements.length,
      endpointLinkCount,
      requestTableCount,
      responseTableCount,
    },
  };
}

function groupOperationContracts(
  placements: readonly KmaOperationPlacement[],
  kind: KmaCatalogKind,
): string[] {
  const byGroup = new Map<string, string[]>();
  for (const placement of placements.filter((item) => item.catalogKind === kind)) {
    const key = `${placement.categoryId}:${placement.groupId}`;
    const ids = byGroup.get(key) ?? [];
    ids.push(placement.operationId);
    byGroup.set(key, ids);
  }
  return [...byGroup.entries()].map(
    ([key, ids]) => `${key}:${ids.length}:${sortedHash(ids)}`,
  );
}

export function deriveKmaCatalogContract(
  categories: readonly KmaCategory[],
  groups: readonly KmaGroupReference[],
  placements: readonly KmaOperationPlacement[],
): KmaCatalogContract {
  const normalCategories = categories.filter((category) => category.kind === "NORMAL");
  const industrialCategories = categories.filter(
    (category) => category.kind === "INDUSTRIAL",
  );
  const normalGroups = groups.filter((group) => group.kind === "NORMAL");
  const industrialGroups = groups.filter((group) => group.kind === "INDUSTRIAL");
  const normalIds = placements
    .filter((placement) => placement.catalogKind === "NORMAL")
    .map((placement) => placement.operationId);
  const industrialIds = placements
    .filter((placement) => placement.catalogKind === "INDUSTRIAL")
    .map((placement) => placement.operationId);
  const combinedIds = [...normalIds, ...industrialIds];
  return {
    normalCategoryCount: normalCategories.length,
    industrialCategoryCount: industrialCategories.length,
    normalGroupCount: normalGroups.length,
    industrialGroupCount: industrialGroups.length,
    normalPlacementCount: normalIds.length,
    industrialPlacementCount: industrialIds.length,
    normalUniqueOperationCount: new Set(normalIds).size,
    industrialUniqueOperationCount: new Set(industrialIds).size,
    combinedUniqueOperationCount: new Set(combinedIds).size,
    normalCategoryIdsSha256: sortedHash(
      normalCategories.map((category) => category.categoryId),
    ),
    normalGroupKeysSha256: sortedHash(
      normalGroups.map((group) => `${group.categoryId}:${group.groupId}`),
    ),
    industrialGroupIdsSha256: sortedHash(
      industrialGroups.map((group) => group.groupId),
    ),
    normalUniqueOperationIdsSha256: sortedHash(new Set(normalIds)),
    industrialUniqueOperationIdsSha256: sortedHash(new Set(industrialIds)),
    combinedUniqueOperationIdsSha256: sortedHash(new Set(combinedIds)),
    normalOperationIdMultisetSha256: sortedHash(normalIds),
    industrialOperationIdMultisetSha256: sortedHash(industrialIds),
    normalGroupOperationContractSha256: sortedHash(
      groupOperationContracts(placements, "NORMAL"),
    ),
    industrialGroupOperationContractSha256: sortedHash(
      groupOperationContracts(placements, "INDUSTRIAL"),
    ),
  };
}

export function auditKmaCatalog(
  categories: readonly KmaCategory[],
  groups: readonly KmaGroupReference[],
  placements: readonly KmaOperationPlacement[],
  expectedContract: KmaCatalogContract = KMA_API_HUB_EXPECTED_CONTRACT,
): KmaCatalogAudit {
  const observed = deriveKmaCatalogContract(categories, groups, placements);
  const blockers: KmaCatalogBlocker[] = [];
  const check = (
    code: KmaCatalogBlocker["code"],
    key: keyof KmaCatalogContract,
    message: string,
  ): void => {
    if (observed[key] === expectedContract[key]) return;
    blockers.push({
      code,
      expected: expectedContract[key],
      observed: observed[key],
      message,
    });
  };
  check("CATEGORY_COUNT_MISMATCH", "normalCategoryCount", "normal category count changed");
  check(
    "CATEGORY_COUNT_MISMATCH",
    "industrialCategoryCount",
    "industrial category count changed",
  );
  check("GROUP_COUNT_MISMATCH", "normalGroupCount", "normal group count changed");
  check(
    "GROUP_COUNT_MISMATCH",
    "industrialGroupCount",
    "industrial group count changed",
  );
  check(
    "PLACEMENT_COUNT_MISMATCH",
    "normalPlacementCount",
    "normal rendered placement count changed",
  );
  check(
    "PLACEMENT_COUNT_MISMATCH",
    "industrialPlacementCount",
    "industrial rendered placement count changed",
  );
  check(
    "UNIQUE_OPERATION_COUNT_MISMATCH",
    "normalUniqueOperationCount",
    "normal unique route count changed",
  );
  check(
    "UNIQUE_OPERATION_COUNT_MISMATCH",
    "industrialUniqueOperationCount",
    "industrial unique route count changed",
  );
  check(
    "UNIQUE_OPERATION_COUNT_MISMATCH",
    "combinedUniqueOperationCount",
    "combined unique route count changed",
  );
  check("CATEGORY_ID_CHURN", "normalCategoryIdsSha256", "normal category ID set changed");
  check("GROUP_ID_CHURN", "normalGroupKeysSha256", "normal category/group mapping changed");
  check(
    "GROUP_ID_CHURN",
    "industrialGroupIdsSha256",
    "industrial group ID set changed",
  );
  check(
    "OPERATION_ID_CHURN",
    "normalUniqueOperationIdsSha256",
    "normal route ID set changed",
  );
  check(
    "OPERATION_ID_CHURN",
    "industrialUniqueOperationIdsSha256",
    "industrial route ID set changed",
  );
  check(
    "OPERATION_ID_CHURN",
    "combinedUniqueOperationIdsSha256",
    "combined route ID set changed",
  );
  check(
    "DUPLICATE_ID_MULTIPLICITY_CHURN",
    "normalOperationIdMultisetSha256",
    "normal route ID multiplicity changed",
  );
  check(
    "DUPLICATE_ID_MULTIPLICITY_CHURN",
    "industrialOperationIdMultisetSha256",
    "industrial route ID multiplicity changed",
  );
  check(
    "GROUP_PLACEMENT_CHURN",
    "normalGroupOperationContractSha256",
    "normal per-group route placement changed",
  );
  check(
    "GROUP_PLACEMENT_CHURN",
    "industrialGroupOperationContractSha256",
    "industrial per-group route placement changed",
  );
  const normalSet = new Set(
    placements
      .filter((placement) => placement.catalogKind === "NORMAL")
      .map((placement) => placement.operationId),
  );
  const collisions = new Set(
    placements
      .filter(
        (placement) =>
          placement.catalogKind === "INDUSTRIAL" && normalSet.has(placement.operationId),
      )
      .map((placement) => placement.operationId),
  );
  if (collisions.size > 0) {
    blockers.push({
      code: "OPERATION_ID_NAMESPACE_COLLISION",
      expected: false,
      observed: true,
      message: `normal and industrial catalogs share route IDs: ${[...collisions]
        .sort(compareNumericText)
        .slice(0, 20)
        .join(", ")}`,
    });
  }
  const invalidPlacements = placements.filter(
    (placement) =>
      !placement.title ||
      !placement.sectionTitle ||
      !placement.documentationUrl ||
      !placement.endpointTemplate ||
      !placement.endpointTemplate.includes("authKey={credential}"),
  );
  if (invalidPlacements.length > 0) {
    blockers.push({
      code: "SCHEMA_CHANGE",
      expected: 0,
      observed: invalidPlacements.length,
      message: "one or more placements lack required structural metadata",
    });
  }
  return {
    complete: blockers.length === 0,
    observedContract: observed,
    expectedContract,
    blockers,
    counts: {
      categories: categories.length,
      groups: groups.length,
      placements: placements.length,
      uniqueOperations: observed.combinedUniqueOperationCount,
      duplicatePlacements:
        placements.length - observed.combinedUniqueOperationCount,
      normalPlacements: observed.normalPlacementCount,
      industrialPlacements: observed.industrialPlacementCount,
    },
  };
}

function placementIdentity(placement: KmaOperationPlacement): string {
  const signature = canonicalKmaJson({
    endpoint_template: placement.endpointTemplate,
    section_title: placement.sectionTitle,
    title: placement.title,
  });
  return `placement:${placement.categoryId}:${placement.groupId}:${placement.operationId}:${sha256(signature).slice(0, 24)}`;
}

function mergeFields(
  placements: readonly KmaOperationPlacement[],
  key: "requestFields" | "responseFields",
): KmaApiField[] {
  return uniqueFields(placements.flatMap((placement) => placement[key]));
}

export function buildKmaInventoryRecords(
  catalog: Pick<KmaCollectedCatalog, "categories" | "groups" | "placements" | "audit">,
): KmaInventoryRecord[] {
  if (!catalog.audit.complete) {
    throw new KmaCatalogValidationError(
      "CATALOG_INCOMPLETE",
      "refusing to build observations from an incomplete catalog audit",
    );
  }
  const records: KmaInventoryRecord[] = [];
  const categoryById = new Map(
    catalog.categories.map((category) => [category.categoryId, category]),
  );
  for (const category of catalog.categories) {
    records.push({
      externalId: `category:${category.categoryId}`,
      recordType: "KMA_API_CATEGORY",
      title: category.title,
      description: category.description,
      classification: category.title,
      landingUrl: category.landingUrl,
      payload: {
        category_id: category.categoryId,
        catalog_kind: category.kind,
        access_type: "API_CATALOG_CATEGORY",
        authentication_required: false,
        official_owner: "기상청",
      },
      checklistStatus: "NON_DATA_RECORD_CONFIRMED",
    });
  }
  for (const group of catalog.groups) {
    const category = categoryById.get(group.categoryId);
    if (!category) {
      throw new KmaCatalogValidationError(
        "SCHEMA_CHANGE",
        `group ${group.groupId} references absent category ${group.categoryId}`,
      );
    }
    records.push({
      externalId: `group:${group.categoryId}:${group.groupId}`,
      recordType: "KMA_API_GROUP",
      title: group.title,
      description: `${category.title} > ${group.title}`,
      classification: `${category.title} > ${group.title}`,
      landingUrl: group.landingUrl,
      payload: {
        parent_source_id: KMA_API_HUB_SOURCE_ID,
        parent_external_id: `category:${group.categoryId}`,
        parent_record_type: "KMA_API_CATEGORY",
        category_id: group.categoryId,
        group_id: group.groupId,
        catalog_kind: group.kind,
        data_tab: group.dataTab,
        access_type: "API_CATALOG_GROUP",
        authentication_required: false,
      },
      checklistStatus: "NON_DATA_RECORD_CONFIRMED",
    });
  }
  const placementsByOperation = new Map<string, KmaOperationPlacement[]>();
  for (const placement of catalog.placements) {
    const values = placementsByOperation.get(placement.operationId) ?? [];
    values.push(placement);
    placementsByOperation.set(placement.operationId, values);
  }
  for (const [operationId, values] of [...placementsByOperation.entries()].sort(
    ([left], [right]) => compareNumericText(left, right),
  )) {
    const sortedPlacements = [...values].sort((left, right) =>
      compareText(placementIdentity(left), placementIdentity(right)),
    );
    const titles = [...new Set(sortedPlacements.map((placement) => placement.title))].sort(
      compareText,
    );
    const classifications = [
      ...new Set(
        sortedPlacements.map(
          (placement) =>
            `${placement.categoryTitle} > ${placement.groupTitle} > ${placement.sectionTitle}`,
        ),
      ),
    ].sort(compareText);
    const endpointTemplates = [
      ...new Set(sortedPlacements.map((placement) => placement.endpointTemplate)),
    ].sort(compareText);
    const documentationUrls = [
      ...new Set(sortedPlacements.map((placement) => placement.documentationUrl)),
    ].sort(compareText);
    records.push({
      externalId: `operation:${operationId}`,
      recordType: "KMA_API_OPERATION",
      title: titles[0] ?? `기상청 API ${operationId}`,
      description: titles.join(" | "),
      classification: classifications[0] ?? "기상청 API허브",
      landingUrl: documentationUrls[0] ?? `${KMA_API_HUB_ORIGIN}/`,
      payload: {
        operation_id: operationId,
        method: "GET",
        access_type: "API",
        authentication_required: true,
        authentication_parameter_names: ["authKey"],
        authentication_environment_variable: null,
        actual_value_calls_performed: false,
        endpoint_templates: endpointTemplates,
        documentation_urls: documentationUrls,
        classification_paths: classifications,
        rendered_titles: titles,
        placement_count: sortedPlacements.length,
        request_fields: mergeFields(sortedPlacements, "requestFields"),
        response_fields: mergeFields(sortedPlacements, "responseFields"),
      },
      checklistStatus: "BLOCKED_AUTH",
    });
  }
  const placementIds = new Set<string>();
  for (const placement of catalog.placements) {
    const externalId = placementIdentity(placement);
    if (placementIds.has(externalId)) {
      throw new KmaCatalogValidationError(
        "DUPLICATE_PLACEMENT_ID",
        `rendered placement identity collided: ${externalId}`,
      );
    }
    placementIds.add(externalId);
    records.push({
      externalId,
      recordType: "KMA_API_OPERATION_PLACEMENT",
      title: placement.title,
      description: placement.sectionDescription,
      classification: `${placement.categoryTitle} > ${placement.groupTitle} > ${placement.sectionTitle}`,
      landingUrl: placement.documentationUrl,
      payload: {
        parent_source_id: KMA_API_HUB_SOURCE_ID,
        parent_external_id: `operation:${placement.operationId}`,
        parent_record_type: "KMA_API_OPERATION",
        category_id: placement.categoryId,
        category_title: placement.categoryTitle,
        group_id: placement.groupId,
        group_title: placement.groupTitle,
        catalog_kind: placement.catalogKind,
        section_title: placement.sectionTitle,
        endpoint_template: placement.endpointTemplate,
        access_type: "API_VARIANT_RELATION",
        authentication_required: true,
        actual_value_calls_performed: false,
        request_fields: placement.requestFields,
        response_fields: placement.responseFields,
      },
      checklistStatus: "ACCESS_EVIDENCE_READY",
    });
  }
  const sorted = records.sort((left, right) =>
    compareText(
      `${left.recordType}\0${left.externalId}`,
      `${right.recordType}\0${right.externalId}`,
    ),
  );
  const keys = new Set<string>();
  for (const record of sorted) {
    const key = `${record.recordType}\0${record.externalId}`;
    if (keys.has(key)) {
      throw new KmaCatalogValidationError(
        "DUPLICATE_RECORD_ID",
        `inventory record identity repeats: ${key}`,
      );
    }
    keys.add(key);
  }
  return sorted;
}

export interface FetchKmaHtmlOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maximumBodyBytes?: number;
  userAgent?: string;
}

async function readBoundedBody(
  response: Response,
  maximumBodyBytes: number,
  controller: AbortController,
): Promise<Buffer> {
  if (response.body === null) {
    throw new KmaCatalogTransportError("EMPTY_BODY", "response has no body");
  }
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const parsed = Number(declared);
    if (Number.isFinite(parsed) && parsed > maximumBodyBytes) {
      controller.abort();
      throw new KmaCatalogTransportError(
        "BODY_TOO_LARGE",
        `declared response body exceeds ${maximumBodyBytes} bytes`,
      );
    }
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
        controller.abort();
        throw new KmaCatalogTransportError(
          "BODY_TOO_LARGE",
          `response body exceeds ${maximumBodyBytes} bytes`,
        );
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) {
    throw new KmaCatalogTransportError("EMPTY_BODY", "response body is empty");
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total);
}

export async function fetchKmaHtml(
  rawUrl: string | URL,
  options: FetchKmaHtmlOptions = {},
): Promise<KmaRawDocument> {
  const url = assertKmaDocumentationUrl(rawUrl);
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maximumBodyBytes = options.maximumBodyBytes ?? 2 * 1024 * 1024;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) {
    throw new KmaCatalogTransportError(
      "INVALID_LIMIT",
      "timeoutMs must be an integer from 100 to 120000",
    );
  }
  if (
    !Number.isSafeInteger(maximumBodyBytes) ||
    maximumBodyBytes < 1_024 ||
    maximumBodyBytes > 16 * 1024 * 1024
  ) {
    throw new KmaCatalogTransportError(
      "INVALID_LIMIT",
      "maximumBodyBytes must be from 1024 to 16777216",
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await (options.fetchImpl ?? fetch)(url, {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        signal: controller.signal,
        headers: {
          accept: "text/html,application/xhtml+xml;q=0.9",
          "user-agent":
            options.userAgent ?? "korea-open-api-mcp-kma-metadata-census/1.0",
        },
      });
    } catch (error) {
      const timedOut = controller.signal.aborted;
      throw new KmaCatalogTransportError(
        timedOut ? "REQUEST_TIMEOUT" : "REQUEST_FAILED",
        timedOut
          ? `documentation request exceeded ${timeoutMs} ms`
          : error instanceof Error
            ? error.message
            : String(error),
      );
    }
    if (response.status >= 300 && response.status < 400) {
      throw new KmaCatalogTransportError(
        "REDIRECT_REJECTED",
        `documentation request returned redirect ${response.status}`,
      );
    }
    if (!response.ok) {
      throw new KmaCatalogTransportError(
        "HTTP_STATUS",
        `documentation request returned HTTP ${response.status}`,
      );
    }
    const mimeType = response.headers.get("content-type") ?? "";
    if (!/^text\/html(?:\s*;|$)/iu.test(mimeType)) {
      throw new KmaCatalogTransportError(
        "CONTENT_TYPE_REJECTED",
        `documentation response is not HTML: ${mimeType || "missing"}`,
      );
    }
    const bytes = await readBoundedBody(response, maximumBodyBytes, controller);
    let body: string;
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new KmaCatalogTransportError(
        "INVALID_UTF8",
        "documentation response is not valid UTF-8",
      );
    }
    const sanitizedBody = sanitizeKmaDocumentHtml(body);
    const sanitizedBytes = Buffer.from(sanitizedBody, "utf8");
    return {
      officialUrl: url.toString(),
      body: sanitizedBody,
      mimeType,
      byteLength: sanitizedBytes.length,
      sha256: sha256(sanitizedBytes),
      rowCount: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export type KmaDocumentFetcher = (url: string) => Promise<KmaRawDocument>;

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

function assertSameCategory(
  expected: KmaCategory,
  observed: KmaCategory,
  context: string,
): void {
  if (canonicalKmaJson(expected) !== canonicalKmaJson(observed)) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      `${context} category metadata disagrees within the same crawl`,
    );
  }
}

export async function collectKmaApiHubCatalog(options: {
  fetchDocument?: KmaDocumentFetcher;
  concurrency?: number;
  expectedContract?: KmaCatalogContract;
} = {}): Promise<KmaCollectedCatalog> {
  const fetchDocument = options.fetchDocument ?? ((url) => fetchKmaHtml(url));
  const concurrency = options.concurrency ?? 4;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new KmaCatalogTransportError(
      "INVALID_LIMIT",
      "concurrency must be an integer from 1 to 8",
    );
  }
  const documents: KmaRawDocument[] = [];
  const fetchAndKeep = async (url: string): Promise<KmaRawDocument> => {
    const document = await fetchDocument(url);
    const expectedUrl = assertKmaDocumentationUrl(url).toString();
    if (assertKmaDocumentationUrl(document.officialUrl).toString() !== expectedUrl) {
      throw new KmaCatalogTransportError(
        "DOCUMENT_IDENTITY_MISMATCH",
        "fetcher returned a document for a different official URL",
      );
    }
    documents.push(document);
    return document;
  };

  const mainDocument = await fetchAndKeep(`${KMA_API_HUB_ORIGIN}/main.do`);
  const categories = parseKmaMainPage(mainDocument.body);
  const normalCategories = categories.filter((category) => category.kind === "NORMAL");
  const industrialCategory = exactOne(
    categories.filter((category) => category.kind === "INDUSTRIAL"),
    "industrial category",
  );
  const categoryPages = await mapConcurrent(
    normalCategories,
    concurrency,
    async (category) => {
      const document = await fetchAndKeep(category.landingUrl);
      const parsed = parseKmaNormalCategoryPage(document.body, category.categoryId);
      assertSameCategory(category, parsed.category, `normal ${category.categoryId}`);
      return parsed;
    },
  );
  const normalGroups = categoryPages.flatMap((page) => page.groups);
  const industrialIndexDocument = await fetchAndKeep(industrialCategory.landingUrl);
  const industrialIndex = parseKmaIndustrialIndexPage(industrialIndexDocument.body);
  assertSameCategory(industrialCategory, industrialIndex.category, "industrial");
  const industrialGroups = industrialIndex.groups;
  const groupKeys = [
    ...normalGroups.map((group) => `${group.categoryId}:${group.groupId}`),
    ...industrialGroups.map((group) => `${group.categoryId}:${group.groupId}`),
  ];
  if (new Set(groupKeys).size !== groupKeys.length) {
    throw new KmaCatalogValidationError(
      "SCHEMA_CHANGE",
      "catalog repeats a category/group identity",
    );
  }

  const normalPages = await mapConcurrent(
    normalGroups,
    concurrency,
    async (group) => {
      const category = categoryPages.find(
        (page) => page.category.categoryId === group.categoryId,
      )?.category;
      if (!category) {
        throw new KmaCatalogValidationError(
          "SCHEMA_CHANGE",
          `normal group ${group.groupId} has no category`,
        );
      }
      const document = await fetchAndKeep(group.landingUrl);
      const parsed = parseKmaNormalGroupPage(document.body, category, group);
      if (
        canonicalKmaJson(parsed.groups) !==
        canonicalKmaJson(
          normalGroups.filter((candidate) => candidate.categoryId === group.categoryId),
        )
      ) {
        throw new KmaCatalogValidationError(
          "SCHEMA_CHANGE",
          `normal group list changed while crawling category ${group.categoryId}`,
        );
      }
      document.rowCount = parsed.placements.length;
      return parsed;
    },
  );
  const industrialPages = await mapConcurrent(
    industrialGroups,
    concurrency,
    async (group) => {
      const document = await fetchAndKeep(group.landingUrl);
      const parsed = parseKmaIndustrialGroupPage(
        document.body,
        industrialCategory,
        group,
      );
      if (canonicalKmaJson(parsed.groups) !== canonicalKmaJson(industrialGroups)) {
        throw new KmaCatalogValidationError(
          "SCHEMA_CHANGE",
          "industrial group list changed during crawl",
        );
      }
      document.rowCount = parsed.placements.length;
      return parsed;
    },
  );
  const groups = [...normalGroups, ...industrialGroups].sort((left, right) =>
    compareText(
      `${left.categoryId}\0${left.groupId}`,
      `${right.categoryId}\0${right.groupId}`,
    ),
  );
  const placements = [...normalPages, ...industrialPages]
    .flatMap((page) => page.placements)
    .sort((left, right) =>
      compareText(
        `${left.catalogKind}\0${left.categoryId}\0${left.groupId}\0${left.operationId}\0${left.sectionTitle}\0${left.title}\0${left.endpointTemplate}`,
        `${right.catalogKind}\0${right.categoryId}\0${right.groupId}\0${right.operationId}\0${right.sectionTitle}\0${right.title}\0${right.endpointTemplate}`,
      ),
    );
  const audit = auditKmaCatalog(
    categories,
    groups,
    placements,
    options.expectedContract ?? KMA_API_HUB_EXPECTED_CONTRACT,
  );
  return {
    categories,
    groups,
    placements,
    documents: documents.sort((left, right) =>
      compareText(left.officialUrl, right.officialUrl),
    ),
    audit,
  };
}

export function expectedNormalCategoryIds(): string[] {
  return [...EXPECTED_NORMAL_CATEGORY_IDS];
}
