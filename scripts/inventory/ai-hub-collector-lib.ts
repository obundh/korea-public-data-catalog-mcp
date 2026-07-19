import { load } from "cheerio";

export type AiHubCatalogKind = "data" | "extrldata";

export interface AiHubCatalogRow {
  datasetId: string;
  catalogKind: AiHubCatalogKind;
  title: string;
  category: string;
  constructionYear: string | null;
  byteLength: number | null;
  accessLabel: string | null;
  safetyZoneLabel: string | null;
  badges: string[];
  landingUrl: string;
  rawCounters: {
    views: number | null;
    likes: number | null;
    downloads: number | null;
  };
}

export interface AiHubCatalogPage {
  reportedTotal: number;
  reportedLastPage: number;
  rows: AiHubCatalogRow[];
}

export interface AiHubShellListRow {
  key: string;
  title: string;
}

export interface AiHubFileTreeRow {
  fileKey: string;
  filename: string;
  displaySize: string;
  byteLength: number | null;
  path: string[];
}

export interface AiHubAjaxFileRow {
  fileKey: string;
  filename: string;
  byteLength: number;
  path: string[];
  datasetKey: string | null;
}

export interface AiHubDatasetDetail {
  title: string | null;
  constructionYear: string | null;
  fields: Record<string, string>;
  keywords: string[];
}

const AI_HUB_ORIGIN = "https://www.aihub.or.kr";

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function parseInteger(value: string): number | null {
  const normalized = value.replace(/[^0-9-]/g, "");
  if (!/^-?\d+$/.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map(normalizeText).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, "ko"),
  );
}

export function parseAiHubCatalogPage(
  html: string,
  catalogKind: AiHubCatalogKind,
): AiHubCatalogPage {
  const $ = load(html);
  const bodyText = normalizeText($("body").text());
  const totalMatch = bodyText.match(/데이터셋\s*\(([\d,]+)건\)/);
  if (!totalMatch) {
    throw new Error("AI Hub catalog page does not expose a dataset total");
  }
  const reportedTotal = Number(totalMatch[1]?.replaceAll(",", ""));
  if (!Number.isSafeInteger(reportedTotal) || reportedTotal < 0) {
    throw new Error("AI Hub catalog reported total is invalid");
  }

  let reportedLastPage = 1;
  const pagePattern = /fnList\((\d+)\)/g;
  for (const match of html.matchAll(pagePattern)) {
    const page = Number(match[1]);
    if (Number.isSafeInteger(page)) reportedLastPage = Math.max(reportedLastPage, page);
  }

  const rowsById = new Map<string, AiHubCatalogRow>();
  $('a[href*="/aihubdata/data/view.do"][href*="dataSetSn="]').each(
    (_index, anchor) => {
      const href = $(anchor).attr("href");
      if (!href) return;
      const url = new URL(href, AI_HUB_ORIGIN);
      const datasetId = url.searchParams.get("dataSetSn")?.trim() ?? "";
      const actualKind = url.searchParams.get("aihubDataSe")?.trim() ?? "";
      if (!/^\d+$/.test(datasetId) || actualKind !== catalogKind) return;
      const item = $(anchor).closest("li");
      const title = normalizeText(item.find(".textBox .text").first().text());
      const category = normalizeText(item.find(".kind").first().text());
      if (!title || !category) {
        throw new Error(`AI Hub catalog row ${datasetId} is missing title/category`);
      }
      const fileVolume = item.find(".fileVolume").first();
      const byteLength = parseInteger(fileVolume.text());
      const constructionYear =
        normalizeText(
          fileVolume.attr("data-dataCnstcYear") ??
            fileVolume.attr("data-datacnstcyear") ??
            "",
        ) || null;
      const accessButton = item.find(".btnRight").first();
      const accessLabel = normalizeText(accessButton.text()) || null;
      const safetyZoneLabel = normalizeText(item.find(".kind2").first().text()) || null;
      const badges = uniqueStrings(
        item
          .find(".labelPos")
          .map((_badgeIndex, badge) => $(badge).text())
          .get(),
      );
      const countersText = item.find(".info").text();
      const counter = (label: string): number | null => {
        const match = countersText.match(new RegExp(`${label}\\s*([\\d,]+)`));
        return match ? parseInteger(match[1] ?? "") : null;
      };
      const landingUrl = new URL(href, AI_HUB_ORIGIN);
      landingUrl.searchParams.set("currMenu", catalogKind === "data" ? "115" : "118");
      landingUrl.searchParams.set("topMenu", "100");
      landingUrl.searchParams.set("aihubDataSe", catalogKind);
      landingUrl.searchParams.set("dataSetSn", datasetId);
      for (const key of [...landingUrl.searchParams.keys()]) {
        if (!["currMenu", "topMenu", "aihubDataSe", "dataSetSn"].includes(key)) {
          landingUrl.searchParams.delete(key);
        }
      }
      const row: AiHubCatalogRow = {
        datasetId,
        catalogKind,
        title,
        category,
        constructionYear,
        byteLength,
        accessLabel,
        safetyZoneLabel,
        badges,
        landingUrl: landingUrl.toString(),
        rawCounters: {
          views: counter("조회수"),
          likes: counter("관심등록"),
          downloads: counter("다운수"),
        },
      };
      const existing = rowsById.get(datasetId);
      if (existing && JSON.stringify(existing) !== JSON.stringify(row)) {
        throw new Error(`AI Hub catalog contains conflicting row ${datasetId}`);
      }
      rowsById.set(datasetId, row);
    },
  );

  return {
    reportedTotal,
    reportedLastPage,
    rows: [...rowsById.values()].sort((left, right) =>
      left.datasetId.localeCompare(right.datasetId, "en", { numeric: true }),
    ),
  };
}

export function parseAiHubShellList(
  text: string,
  kind: "dataset" | "package",
): AiHubShellListRow[] {
  const expectedHeader = kind === "dataset" ? "DataSet 목록" : "DataPackage 목록";
  if (!text.includes(expectedHeader)) {
    throw new Error(`AI Hub shell response is missing ${expectedHeader}`);
  }
  const rowsByKey = new Map<string, AiHubShellListRow>();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s*,\s*(.+?)\s*$/);
    if (!match) continue;
    const key = match[1] as string;
    const title = normalizeText(match[2] as string);
    if (!title) throw new Error(`AI Hub shell row ${key} has an empty title`);
    const existing = rowsByKey.get(key);
    if (existing && existing.title !== title) {
      throw new Error(`AI Hub shell list contains conflicting key ${key}`);
    }
    rowsByKey.set(key, { key, title });
  }
  if (rowsByKey.size === 0) {
    throw new Error(`AI Hub shell ${kind} list contains no rows`);
  }
  return [...rowsByKey.values()].sort((left, right) =>
    left.key.localeCompare(right.key, "en", { numeric: true }),
  );
}

const SIZE_MULTIPLIERS: Record<string, number> = {
  B: 1,
  BYTE: 1,
  BYTES: 1,
  KB: 1024,
  MB: 1024 ** 2,
  GB: 1024 ** 3,
  TB: 1024 ** 4,
};

export function parseAiHubDisplaySize(value: string): number | null {
  const normalized = normalizeText(value).replaceAll(",", "");
  const match = normalized.match(/^(\d+(?:\.\d+)?)\s*([A-Za-z]+)$/);
  if (!match) return null;
  const amount = Number(match[1]);
  const multiplier = SIZE_MULTIPLIERS[(match[2] as string).toUpperCase()];
  if (!Number.isFinite(amount) || multiplier === undefined) return null;
  const bytes = Math.round(amount * multiplier);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

export function parseAiHubFileTree(text: string): AiHubFileTreeRow[] {
  if (!text.includes("The contents are encoded in UTF-8")) {
    throw new Error("AI Hub file tree response is missing its official preamble");
  }
  const parentAtDepth = new Map<number, string>();
  const rowsByFileKey = new Map<string, AiHubFileTreeRow>();
  for (const rawLine of text.split(/\r?\n/)) {
    const markerIndexCandidates = [rawLine.indexOf("├─"), rawLine.indexOf("└─")].filter(
      (value) => value >= 0,
    );
    if (markerIndexCandidates.length === 0) continue;
    const markerIndex = Math.min(...markerIndexCandidates);
    // The official endpoint mixes four-space indentation with the three-code-point
    // continuation token `│  `.  Dividing the marker column by four therefore
    // collapses adjacent levels (for example columns 12 and 15).  The absolute
    // marker column is itself a stable ordering key: every child is farther right,
    // while siblings share a column.  Keep that exact column as the hierarchy depth.
    const depth = markerIndex;
    const content = normalizeText(rawLine.slice(markerIndex + 2));
    const fileMatch = content.match(/^(.+?)\s*\|\s*([^|]+?)\s*\|\s*(\d+)\s*$/);
    if (fileMatch) {
      const filename = normalizeText(fileMatch[1] as string);
      const displaySize = normalizeText(fileMatch[2] as string);
      const fileKey = fileMatch[3] as string;
      const path = [...parentAtDepth.entries()]
        .filter(([parentDepth]) => parentDepth < depth)
        .sort(([left], [right]) => left - right)
        .map(([, name]) => name)
        .concat(filename);
      const row: AiHubFileTreeRow = {
        fileKey,
        filename,
        displaySize,
        byteLength: parseAiHubDisplaySize(displaySize),
        path,
      };
      const existing = rowsByFileKey.get(fileKey);
      if (existing && JSON.stringify(existing) !== JSON.stringify(row)) {
        throw new Error(`AI Hub file tree contains conflicting file key ${fileKey}`);
      }
      rowsByFileKey.set(fileKey, row);
      continue;
    }
    if (content) {
      parentAtDepth.set(depth, content);
      for (const parentDepth of [...parentAtDepth.keys()]) {
        if (parentDepth > depth) parentAtDepth.delete(parentDepth);
      }
    }
  }
  return [...rowsByFileKey.values()].sort((left, right) =>
    left.fileKey.localeCompare(right.fileKey, "en", { numeric: true }),
  );
}

function requiredScalarString(value: unknown, context: string): string {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`${context} must be a string or number`);
  }
  const normalized = String(value).trim();
  if (!normalized) throw new Error(`${context} must not be empty`);
  return normalized;
}

export function parseAiHubAjaxFileList(text: string): AiHubAjaxFileRow[] {
  const decoded = JSON.parse(text) as unknown;
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new Error("AI Hub AJAX file response must be an object");
  }
  const envelope = decoded as Record<string, unknown>;
  if (envelope.success !== true || !Array.isArray(envelope.list)) {
    throw new Error("AI Hub AJAX file response is not successful");
  }
  const rowsByKey = new Map<string, AiHubAjaxFileRow>();
  for (const [index, value] of envelope.list.entries()) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`AI Hub AJAX file row ${index} must be an object`);
    }
    const object = value as Record<string, unknown>;
    const fileKey = requiredScalarString(object.fileSn, `list[${index}].fileSn`);
    if (!/^\d+$/.test(fileKey)) {
      throw new Error(`list[${index}].fileSn must be numeric`);
    }
    const rawSize =
      typeof object.fileSize === "number" ? object.fileSize : Number(object.fileSize);
    if (!Number.isSafeInteger(rawSize) || rawSize < 0) {
      throw new Error(`list[${index}].fileSize must be a nonnegative integer`);
    }
    const rawPath = requiredScalarString(
      object.fileStreCours,
      `list[${index}].fileStreCours`,
    );
    const path = rawPath
      .split("/")
      .map(normalizeText)
      .filter(Boolean);
    if (path.length === 0) {
      throw new Error(`list[${index}].fileStreCours has no path components`);
    }
    const datasetKey =
      object.dataSetSn === null || object.dataSetSn === undefined
        ? null
        : requiredScalarString(object.dataSetSn, `list[${index}].dataSetSn`);
    const row: AiHubAjaxFileRow = {
      fileKey,
      filename: path.at(-1) as string,
      byteLength: rawSize,
      path,
      datasetKey,
    };
    const existing = rowsByKey.get(fileKey);
    if (existing && JSON.stringify(existing) !== JSON.stringify(row)) {
      throw new Error(`AI Hub AJAX file list contains conflicting file key ${fileKey}`);
    }
    rowsByKey.set(fileKey, row);
  }
  return [...rowsByKey.values()].sort((left, right) =>
    left.fileKey.localeCompare(right.fileKey, "en", { numeric: true }),
  );
}

export function auditAiHubFileReconciliation(
  shellFiles: readonly AiHubFileTreeRow[],
  ajaxFiles: readonly AiHubAjaxFileRow[],
): {
  complete: boolean;
  shellOnlyFileKeys: string[];
  ajaxOnlyFileKeys: string[];
  pathMismatches: Array<{
    fileKey: string;
    shellPath: string;
    ajaxPath: string;
  }>;
} {
  const shellByKey = new Map(shellFiles.map((file) => [file.fileKey, file]));
  const ajaxByKey = new Map(ajaxFiles.map((file) => [file.fileKey, file]));
  const compare = (left: string, right: string) =>
    left.localeCompare(right, "en", { numeric: true });
  const shellOnlyFileKeys = [...shellByKey.keys()]
    .filter((key) => !ajaxByKey.has(key))
    .sort(compare);
  const ajaxOnlyFileKeys = [...ajaxByKey.keys()]
    .filter((key) => !shellByKey.has(key))
    .sort(compare);
  const pathMismatches = [...shellByKey.entries()]
    .map(([fileKey, shell]) => {
      const ajax = ajaxByKey.get(fileKey);
      if (!ajax) return null;
      const shellPath = shell.path.join("/");
      const ajaxPath = ajax.path.join("/");
      return shellPath === ajaxPath ? null : { fileKey, shellPath, ajaxPath };
    })
    .filter((value): value is NonNullable<typeof value> => value !== null)
    .sort((left, right) => compare(left.fileKey, right.fileKey));
  return {
    complete:
      shellOnlyFileKeys.length === 0 &&
      ajaxOnlyFileKeys.length === 0 &&
      pathMismatches.length === 0,
    shellOnlyFileKeys,
    ajaxOnlyFileKeys,
    pathMismatches,
  };
}

export function parseAiHubDatasetDetail(html: string): AiHubDatasetDetail {
  const $ = load(html);
  const fields: Record<string, string> = {};
  const retainedFields = new Set([
    "데이터 영역",
    "데이터 유형",
    "데이터 형식",
    "데이터 출처",
    "라벨링 유형",
    "라벨링 형식",
    "데이터 활용 서비스",
    "데이터 구축년도 / 데이터 구축량",
  ]);
  $("th").each((_index, header) => {
    const key = normalizeText($(header).text().replaceAll("/", " / "));
    const value = normalizeText($(header).next("td").first().text());
    if (!retainedFields.has(key) || !value) return;
    const previous = fields[key];
    fields[key] = previous && previous !== value ? `${previous} | ${value}` : value;
  });
  const pageText = normalizeText($("body").text());
  const yearMatch = pageText.match(/구축년도\s*:\s*(\d{4})/);
  const titleCandidates = [
    $(".dataHead h3").first().text(),
    $(".dataSetTitle h3").first().text(),
    $(".datasetTitle h3").first().text(),
    $(".titleBox h3").first().text(),
    $("h2").first().text(),
  ].map(normalizeText);
  const title = titleCandidates.find(Boolean) ?? null;
  const keywordValues = [
    ...($("meta[name=keywords]").attr("content")?.split(",") ?? []),
    ...$(".dataHead .tag a")
      .map((_index, anchor) => $(anchor).text().replace(/^#/, ""))
      .get(),
  ];
  return {
    title,
    constructionYear: yearMatch?.[1] ?? null,
    fields: Object.fromEntries(
      Object.entries(fields).sort(([left], [right]) => left.localeCompare(right, "ko")),
    ),
    keywords: uniqueStrings(keywordValues),
  };
}

export function canonicalizeAiHubPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeAiHubPayload);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !["rawCounters", "fetchedAt"].includes(key))
      .sort(([left], [right]) => left.localeCompare(right, "en"))
      .map(([key, item]) => [key, canonicalizeAiHubPayload(item)]),
  );
}

export function auditAiHubEnumeration(input: {
  mainReportedTotal: number;
  mainRows: AiHubCatalogRow[];
  externalReportedTotal: number;
  externalRows: AiHubCatalogRow[];
  shellDatasets: AiHubShellListRow[];
  shellPackages: AiHubShellListRow[];
  detailKeys: string[];
  fileTreeDatasetKeys: string[];
  packageTreeKeys: string[];
}): {
  complete: boolean;
  mainCountDelta: number;
  externalCountDelta: number;
  shellOnlyDatasetKeys: string[];
  missingDetailKeys: string[];
  unexpectedDetailKeys: string[];
  missingFileTreeDatasetKeys: string[];
  unexpectedFileTreeDatasetKeys: string[];
  missingPackageTreeKeys: string[];
  unexpectedPackageTreeKeys: string[];
} {
  const mainKeys = new Set(input.mainRows.map((row) => row.datasetId));
  const externalKeys = new Set(input.externalRows.map((row) => row.datasetId));
  const expectedDetailKeys = new Set([
    ...[...mainKeys].map((key) => `data:${key}`),
    ...[...externalKeys].map((key) => `extrldata:${key}`),
  ]);
  const shellKeys = new Set(input.shellDatasets.map((row) => row.key));
  const packageKeys = new Set(input.shellPackages.map((row) => row.key));
  const difference = (left: Set<string>, right: Set<string>): string[] =>
    [...left].filter((key) => !right.has(key)).sort((a, b) =>
      a.localeCompare(b, "en", { numeric: true }),
    );
  const detailKeys = new Set(input.detailKeys);
  const fileTreeKeys = new Set(input.fileTreeDatasetKeys);
  const packageTreeKeys = new Set(input.packageTreeKeys);
  const result = {
    complete: false,
    mainCountDelta: input.mainRows.length - input.mainReportedTotal,
    externalCountDelta: input.externalRows.length - input.externalReportedTotal,
    shellOnlyDatasetKeys: difference(shellKeys, mainKeys),
    missingDetailKeys: difference(expectedDetailKeys, detailKeys),
    unexpectedDetailKeys: difference(detailKeys, expectedDetailKeys),
    missingFileTreeDatasetKeys: difference(shellKeys, fileTreeKeys),
    unexpectedFileTreeDatasetKeys: difference(fileTreeKeys, shellKeys),
    missingPackageTreeKeys: difference(packageKeys, packageTreeKeys),
    unexpectedPackageTreeKeys: difference(packageTreeKeys, packageKeys),
  };
  result.complete =
    result.mainCountDelta === 0 &&
    result.externalCountDelta === 0 &&
    result.shellOnlyDatasetKeys.length === 0 &&
    result.missingDetailKeys.length === 0 &&
    result.unexpectedDetailKeys.length === 0 &&
    result.missingFileTreeDatasetKeys.length === 0 &&
    result.unexpectedFileTreeDatasetKeys.length === 0 &&
    result.missingPackageTreeKeys.length === 0 &&
    result.unexpectedPackageTreeKeys.length === 0;
  return result;
}
