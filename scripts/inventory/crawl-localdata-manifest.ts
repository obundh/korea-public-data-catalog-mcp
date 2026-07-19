import { createHash } from "node:crypto";
import {
  createReadStream,
  mkdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { relative, resolve } from "node:path";

import { load } from "cheerio";
import { parse } from "csv-parse";
import { strFromU8, unzipSync } from "fflate";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

type AccessType = "FILE" | "API";
type UniverseKind = "PERMIT" | "CONVENIENCE";
type CsvRecord = Record<string, string>;

interface ManifestDataset {
  sequence: number;
  universeKind: UniverseKind;
  universeLabel: string;
  serviceName: string;
  canonicalName: string;
  groupName: string;
  apiViews: string[];
}

interface NoticeApiLink {
  publicDataId: string;
  title: string;
  canonicalName: string;
  landingUrl: string;
}

interface CatalogEntry {
  publicDataId: string;
  accessType: AccessType;
  catalogName: string;
  canonicalName: string;
  title: string;
  description: string;
  classification: string;
  providerCode: string;
  providerName: string;
  landingUrl: string;
  sourceModifiedAt: string | null;
  updateCycle: string;
  format: string;
  apiType: string;
  coreData: boolean;
  rowCount: number | null;
}

interface InventoryRecord {
  externalId: string;
  recordType: AccessType;
  title: string;
  description: string;
  classification: string;
  providerCode: string;
  providerName: string;
  landingUrl: string;
  sourceModifiedAt: string | null;
  payload: Record<string, unknown>;
}

interface RawArtifact {
  officialUrl: string;
  localPath: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
  rowCount: number | null;
}

interface ParsedWorkbook {
  datasets: ManifestDataset[];
  apiRows: number;
  fileRows: number;
  apiDuplicateNames: string[];
  fileDuplicateNames: string[];
  sheetMismatches: Array<{
    sequence: number;
    apiName: string | null;
    fileName: string | null;
  }>;
}

const sourceId = "localdata";
const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const latestNoticeOriginId =
  process.env.LOCALDATA_NOTICE_ORIGIN_ID ?? "NOTICE_0000000004824";
const noticeUrl = `https://www.data.go.kr/bbs/ntc/selectNotice.do?originId=${encodeURIComponent(latestNoticeOriginId)}`;
const corePageUrl =
  "https://www.data.go.kr/tcs/eds/selectCoreDataView.do?coreDataInsttCode=1741000&coreDataSn=6";
const coreManifestUrl =
  "https://www.data.go.kr/tcs/eds/selectCoreDataRelPublicDataList.json";
const monthlyListPageUrl = "https://www.data.go.kr/data/15062804/fileData.do";
const monthlyListPath = resolve(
  repositoryRoot,
  process.env.LOCALDATA_DATA_GO_KR_LIST_PATH ??
    "inventory/raw/data-go-kr/official-list-2026-06-30.csv",
);
const maxDatasets = readOptionalInteger(
  "LOCALDATA_MAX_DATASETS",
  process.env.LOCALDATA_MAX_DATASETS,
  1,
  209,
);
const runId = `${sourceId}-manifest-full-${compactTimestamp()}`;
const runDirectory = resolve(repositoryRoot, `inventory/raw/localdata/${runId}`);
const reportDirectory = resolve(repositoryRoot, "inventory/reports");
const reportPath = resolve(reportDirectory, `${runId}.json`);
const exportDirectory = resolve(repositoryRoot, "inventory/exports");
const exportPath = resolve(exportDirectory, "localdata-access-units.json");

mkdirSync(runDirectory, { recursive: true });
mkdirSync(reportDirectory, { recursive: true });
mkdirSync(exportDirectory, { recursive: true });

function readOptionalInteger(
  name: string,
  value: string | undefined,
  minimum: number,
  maximum: number,
): number | null {
  if (value === undefined || value.trim() === "") {
    return null;
  }
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < minimum ||
    parsed > maximum
  ) {
    throw new Error(
      `${name} must be an integer from ${minimum} through ${maximum}: ${value}`,
    );
  }
  return parsed;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function canonicalServiceName(value: string): string {
  return value
    .normalize("NFC")
    .replace(/조회서비스\s*$/u, "")
    .replace(/_\d{8}\s*$/u, "")
    .replaceAll("/", "및")
    .replace(/\s+/g, "")
    .trim();
}

function groupName(serviceName: string, universeKind: UniverseKind): string {
  if (universeKind === "CONVENIENCE") {
    return "생활편의정보";
  }
  return serviceName.split("_")[1] ?? "미분류";
}

async function fetchBuffer(
  url: string,
  init: RequestInit = {},
  attempts = 4,
): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45_000);
    try {
      const response = await fetch(url, {
        ...init,
        signal: controller.signal,
        headers: {
          "user-agent":
            "korea-public-data-census/0.1 (+official-manifest-audit)",
          ...(init.headers ?? {}),
        },
      });
      if (!response.ok) {
        throw new Error(`${url} returned HTTP ${response.status}`);
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt === attempts) {
        break;
      }
      await new Promise((resolvePromise) =>
        setTimeout(resolvePromise, 350 * 2 ** (attempt - 1)),
      );
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastError;
}

function saveArtifact(
  filename: string,
  officialUrl: string,
  bytes: Buffer,
  mimeType: string,
  rowCount: number | null,
): RawArtifact {
  const absolutePath = resolve(runDirectory, filename);
  writeFileSync(absolutePath, bytes);
  return {
    officialUrl,
    localPath: relative(repositoryRoot, absolutePath).replaceAll("\\", "/"),
    mimeType,
    byteLength: bytes.length,
    sha256: sha256(bytes),
    rowCount,
  };
}

function parseNotice(
  html: string,
): {
  attachmentFileId: string;
  attachmentDetailNumber: string;
  apiLinks: NoticeApiLink[];
  declaredCountsFound: boolean;
} {
  const $ = load(html);
  const attachmentFileId = $("#atchFileId").attr("value")?.trim() ?? "";
  const downloadLinks = $('a[href*="fn_fileDownload"]').toArray();
  const serviceListLink =
    downloadLinks.find((element) =>
      cleanText($(element).text()).includes("지방행정인허가_생활편의정보 목록"),
    ) ?? downloadLinks.at(-1);
  const downloadHref = serviceListLink
    ? $(serviceListLink).attr("href") ?? ""
    : "";
  const downloadMatch = downloadHref.match(
    /fn_fileDownload\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*\)/,
  );
  const attachmentDetailNumber = downloadMatch?.[2] ?? "";
  if (
    !attachmentFileId ||
    !downloadMatch?.[1] ||
    attachmentFileId !== downloadMatch[1] ||
    !attachmentDetailNumber
  ) {
    throw new Error("공식 공지의 첨부 XLSX 식별자를 확인하지 못했습니다.");
  }

  const apiLinks: NoticeApiLink[] = [];
  $(".api-info-list a.api-list").each((_index, element) => {
    const link = $(element);
    const href = new URL(link.attr("href") ?? "", noticeUrl).toString();
    const publicDataId = href.match(/\/data\/(\d+)\/openapi\.do/)?.[1];
    if (!publicDataId) {
      return;
    }
    const title = cleanText(link.text());
    apiLinks.push({
      publicDataId,
      title,
      canonicalName: canonicalServiceName(title),
      landingUrl: href,
    });
  });

  const pageText = cleanText($.root().text());
  const declaredCountsFound =
    /지방행정\s*인허가\s*(?:정보\s*)?195종/u.test(pageText) &&
    /생활편의정보\s*14종/u.test(pageText);
  return {
    attachmentFileId,
    attachmentDetailNumber,
    apiLinks,
    declaredCountsFound,
  };
}

function decodeSharedStrings(files: Record<string, Uint8Array>): string[] {
  const bytes = files["xl/sharedStrings.xml"];
  if (!bytes) {
    return [];
  }
  const $ = load(strFromU8(bytes), { xmlMode: true });
  return $("si")
    .toArray()
    .map((element) =>
      $(element)
        .find("t")
        .toArray()
        .map((textElement) => $(textElement).text())
        .join(""),
    );
}

function parseSheetRows(
  xml: string,
  sharedStrings: readonly string[],
): Array<Record<string, string>> {
  const $ = load(xml, { xmlMode: true });
  const rows: Array<Record<string, string>> = [];
  $("sheetData row").each((_rowIndex, rowElement) => {
    const row: Record<string, string> = {};
    $(rowElement)
      .find("c")
      .each((_cellIndex, cellElement) => {
        const cell = $(cellElement);
        const reference = cell.attr("r") ?? "";
        const column = reference.match(/^[A-Z]+/)?.[0];
        if (!column) {
          return;
        }
        const type = cell.attr("t") ?? "";
        const rawValue = cell.find("v").first().text();
        if (type === "s") {
          row[column] = sharedStrings[Number(rawValue)] ?? "";
        } else if (type === "inlineStr") {
          row[column] = cell.find("is t").text();
        } else {
          row[column] = rawValue;
        }
      });
    rows.push(row);
  });
  return rows;
}

function workbookSheetPaths(
  files: Record<string, Uint8Array>,
): Map<string, string> {
  const workbookBytes = files["xl/workbook.xml"];
  const relationshipsBytes = files["xl/_rels/workbook.xml.rels"];
  if (!workbookBytes || !relationshipsBytes) {
    throw new Error("첨부 XLSX의 workbook 관계 파일이 없습니다.");
  }
  const workbook = load(strFromU8(workbookBytes), { xmlMode: true });
  const relationships = load(strFromU8(relationshipsBytes), { xmlMode: true });
  const targetById = new Map<string, string>();
  relationships("Relationship").each((_index, element) => {
    const id = relationships(element).attr("Id") ?? "";
    const target = relationships(element).attr("Target") ?? "";
    if (id && target) {
      targetById.set(id, target);
    }
  });

  const result = new Map<string, string>();
  workbook("sheet").each((_index, element) => {
    const sheet = workbook(element);
    const name = sheet.attr("name") ?? "";
    const relationshipId = sheet.attr("r:id") ?? "";
    const target = targetById.get(relationshipId);
    if (name && target) {
      result.set(name, `xl/${target.replace(/^\/?xl\//, "")}`);
    }
  });
  return result;
}

function duplicateValues(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      duplicates.add(value);
    }
    seen.add(value);
  }
  return [...duplicates].sort();
}

function parseWorkbook(bytes: Buffer): ParsedWorkbook {
  const files = unzipSync(bytes) as Record<string, Uint8Array>;
  const sharedStrings = decodeSharedStrings(files);
  const sheetPaths = workbookSheetPaths(files);
  const apiSheet = [...sheetPaths.entries()].find(([name]) =>
    /OpenAPI/i.test(name),
  );
  const fileSheet = [...sheetPaths.entries()].find(([name]) =>
    /FILE|파일/i.test(name),
  );
  if (!apiSheet || !fileSheet) {
    throw new Error(
      `첨부 XLSX에서 OpenAPI/FILE 시트를 찾지 못했습니다: ${[
        ...sheetPaths.keys(),
      ].join(", ")}`,
    );
  }
  const apiBytes = files[apiSheet[1]];
  const fileBytes = files[fileSheet[1]];
  if (!apiBytes || !fileBytes) {
    throw new Error("첨부 XLSX의 OpenAPI/FILE 시트 XML이 없습니다.");
  }

  const apiRows = parseSheetRows(strFromU8(apiBytes), sharedStrings)
    .filter((row) => /^\d+$/.test(row.B ?? ""))
    .map((row) => ({
      sequence: Number(row.B),
      universeLabel: cleanText(row.C ?? ""),
      serviceName: cleanText(row.D ?? ""),
      views: cleanText(row.E ?? "")
        .split("/")
        .map((value) => value.trim())
        .filter(Boolean),
    }));
  const fileRows = parseSheetRows(strFromU8(fileBytes), sharedStrings)
    .filter((row) => /^\d+$/.test(row.B ?? ""))
    .map((row) => ({
      sequence: Number(row.B),
      universeLabel: cleanText(row.C ?? ""),
      serviceName: cleanText(row.D ?? ""),
    }));

  const apiBySequence = new Map(apiRows.map((row) => [row.sequence, row]));
  const fileBySequence = new Map(fileRows.map((row) => [row.sequence, row]));
  const sheetMismatches: ParsedWorkbook["sheetMismatches"] = [];
  const datasets: ManifestDataset[] = [];
  const sequences = new Set([
    ...apiBySequence.keys(),
    ...fileBySequence.keys(),
  ]);
  for (const sequence of [...sequences].sort((left, right) => left - right)) {
    const apiRow = apiBySequence.get(sequence);
    const fileRow = fileBySequence.get(sequence);
    if (
      !apiRow ||
      !fileRow ||
      canonicalServiceName(apiRow.serviceName) !==
        canonicalServiceName(fileRow.serviceName) ||
      apiRow.universeLabel !== fileRow.universeLabel
    ) {
      sheetMismatches.push({
        sequence,
        apiName: apiRow?.serviceName ?? null,
        fileName: fileRow?.serviceName ?? null,
      });
      continue;
    }
    const universeKind: UniverseKind = apiRow.universeLabel.includes("생활편의")
      ? "CONVENIENCE"
      : "PERMIT";
    datasets.push({
      sequence,
      universeKind,
      universeLabel: apiRow.universeLabel,
      serviceName: apiRow.serviceName,
      canonicalName: canonicalServiceName(apiRow.serviceName),
      groupName: groupName(apiRow.serviceName, universeKind),
      apiViews: apiRow.views,
    });
  }

  return {
    datasets,
    apiRows: apiRows.length,
    fileRows: fileRows.length,
    apiDuplicateNames: duplicateValues(
      apiRows.map((row) => canonicalServiceName(row.serviceName)),
    ),
    fileDuplicateNames: duplicateValues(
      fileRows.map((row) => canonicalServiceName(row.serviceName)),
    ),
    sheetMismatches,
  };
}

function parseCoreCategoryCounts(html: string): Map<string, number> {
  const $ = load(html);
  const result = new Map<string, number>();
  $(".writing table tr").each((_index, element) => {
    const cells = $(element)
      .find("td")
      .toArray()
      .map((cell) => cleanText($(cell).text()));
    const countIndex = cells.findIndex((cell) => /^\d+종$/u.test(cell));
    if (countIndex < 2) {
      return;
    }
    const category = cells[countIndex - 2] ?? "";
    const count = Number((cells[countIndex] ?? "").replace(/종$/u, ""));
    if (category && Number.isSafeInteger(count)) {
      result.set(category, count);
    }
  });
  return result;
}

function parseCoreManifest(bytes: Buffer): string[] {
  const parsed = JSON.parse(bytes.toString("utf8")) as {
    status?: boolean;
    coreDataRelPublicDataList?: Array<{ publicDataPk?: string }>;
  };
  if (parsed.status !== true || !Array.isArray(parsed.coreDataRelPublicDataList)) {
    throw new Error("국가중점데이터 연결 목록 JSON 형식이 예상과 다릅니다.");
  }
  return parsed.coreDataRelPublicDataList
    .map((entry) => entry.publicDataPk?.trim() ?? "")
    .filter(Boolean);
}

async function readMonthlyCatalog(
  manifestNames: ReadonlySet<string>,
): Promise<{
  totalRows: number;
  candidateRows: number;
  matchedByKey: Map<string, CatalogEntry[]>;
}> {
  const parser = createReadStream(monthlyListPath).pipe(
    parse({
      bom: true,
      columns: true,
      relax_column_count: false,
      skip_empty_lines: true,
    }),
  );
  const matchedByKey = new Map<string, CatalogEntry[]>();
  let totalRows = 0;
  let candidateRows = 0;
  for await (const rawRecord of parser) {
    totalRows += 1;
    const row = rawRecord as CsvRecord;
    const accessType = row["목록유형"];
    if (
      row["제공기관코드"] !== "1741000" ||
      (accessType !== "FILE" && accessType !== "API")
    ) {
      continue;
    }
    candidateRows += 1;
    const catalogName = row["목록명"] ?? "";
    const canonicalName = canonicalServiceName(catalogName);
    if (!manifestNames.has(canonicalName)) {
      continue;
    }
    const publicDataId = row["목록키"] ?? "";
    if (!publicDataId) {
      continue;
    }
    const rowCountValue = (row["전체행"] ?? "").replaceAll(",", "").trim();
    const rowCount = /^\d+$/.test(rowCountValue) ? Number(rowCountValue) : null;
    const entry: CatalogEntry = {
      publicDataId,
      accessType,
      catalogName,
      canonicalName,
      title: row["파일데이터명"] || catalogName,
      description: row["설명"] ?? "",
      classification: row["분류체계"] ?? "",
      providerCode: row["제공기관코드"] ?? "",
      providerName: row["제공기관"] ?? "",
      landingUrl: row["목록 URL"] ?? "",
      sourceModifiedAt: row["수정일"] || null,
      updateCycle: row["업데이트 주기"] ?? "",
      format: row["확장자(데이터포맷)"] ?? "",
      apiType: row["API 유형"] ?? "",
      coreData: row["국가중점여부"] === "Y",
      rowCount,
    };
    const key = `${accessType}:${canonicalName}`;
    const entries = matchedByKey.get(key) ?? [];
    entries.push(entry);
    matchedByKey.set(key, entries);
  }
  return { totalRows, candidateRows, matchedByKey };
}

function setsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  return [...left].every((value) => right.has(value));
}

const database = openInventoryDatabase();
const startedAt = utcNow();
let runInitialized = false;

try {
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, status
      ) VALUES (?, ?, ?, 'FULL', 'localdata-successor-manifest-v1',
        'notice-xlsx-csv-reconciler-v1', ?, 'RUNNING')`,
    )
    .run(runId, epochId, sourceId, startedAt);
  runInitialized = true;

  const [noticeBytes, corePageBytes, coreManifestBytes] = await Promise.all([
    fetchBuffer(noticeUrl),
    fetchBuffer(corePageUrl),
    fetchBuffer(coreManifestUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
      },
      body: "coreDataInsttCode=1741000&coreDataSn=6",
    }),
  ]);
  const notice = parseNotice(noticeBytes.toString("utf8"));
  const attachmentUrl =
    `https://www.data.go.kr/cmm/cmm/fileDownload.do?atchFileId=${encodeURIComponent(notice.attachmentFileId)}` +
    `&fileDetailSn=${encodeURIComponent(notice.attachmentDetailNumber)}`;
  const workbookBytes = await fetchBuffer(attachmentUrl);

  const workbook = parseWorkbook(workbookBytes);
  const manifestNames = new Set(
    workbook.datasets.map((dataset) => dataset.canonicalName),
  );
  const monthlyHashPromise = hashFile(monthlyListPath);
  const monthlyCatalog = await readMonthlyCatalog(manifestNames);
  const monthlySha256 = await monthlyHashPromise;
  const coreIds = parseCoreManifest(coreManifestBytes);
  const coreCategoryCounts = parseCoreCategoryCounts(
    corePageBytes.toString("utf8"),
  );

  const artifacts: RawArtifact[] = [
    saveArtifact(
      "successor-notice.html",
      noticeUrl,
      noticeBytes,
      "text/html; charset=utf-8",
      notice.apiLinks.length,
    ),
    saveArtifact(
      "official-service-list.xlsx",
      attachmentUrl,
      workbookBytes,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      workbook.datasets.length * 2,
    ),
    saveArtifact(
      "national-core-page.html",
      corePageUrl,
      corePageBytes,
      "text/html; charset=utf-8",
      [...coreCategoryCounts.values()].reduce(
        (sum, value) => sum + value,
        0,
      ),
    ),
    saveArtifact(
      "national-core-related-data.json",
      coreManifestUrl,
      coreManifestBytes,
      "application/json; charset=utf-8",
      coreIds.length,
    ),
    {
      officialUrl: monthlyListPageUrl,
      localPath: relative(repositoryRoot, monthlyListPath).replaceAll("\\", "/"),
      mimeType: "text/csv; charset=utf-8",
      byteLength: statSync(monthlyListPath).size,
      sha256: monthlySha256,
      rowCount: monthlyCatalog.totalRows,
    },
  ];

  const noticeLinksByName = new Map<string, NoticeApiLink[]>();
  for (const link of notice.apiLinks) {
    const links = noticeLinksByName.get(link.canonicalName) ?? [];
    links.push(link);
    noticeLinksByName.set(link.canonicalName, links);
  }
  const noticeDuplicateIds = duplicateValues(
    notice.apiLinks.map((link) => link.publicDataId),
  );
  const noticeDuplicateNames = [...noticeLinksByName.entries()]
    .filter(([, links]) => links.length > 1)
    .map(([name]) => name)
    .sort();
  const missingNoticeNames = workbook.datasets
    .filter(
      (dataset) =>
        (noticeLinksByName.get(dataset.canonicalName)?.length ?? 0) !== 1,
    )
    .map((dataset) => dataset.serviceName);
  const extraNoticeNames = [...noticeLinksByName.keys()]
    .filter((name) => !manifestNames.has(name))
    .sort();

  const recordsByKey = new Map<string, InventoryRecord>();
  const missingCatalogMappings: Array<{
    sequence: number;
    service_name: string;
    access_type: AccessType;
    matches: number;
  }> = [];
  const apiIdMismatches: Array<{
    sequence: number;
    service_name: string;
    notice_id: string | null;
    monthly_id: string | null;
  }> = [];
  const mappedPermitIds = new Set<string>();
  const selectedDatasets = maxDatasets
    ? workbook.datasets.slice(0, maxDatasets)
    : workbook.datasets;

  for (const dataset of selectedDatasets) {
    for (const accessType of ["FILE", "API"] as const) {
      const mappingKey = `${accessType}:${dataset.canonicalName}`;
      const matches = monthlyCatalog.matchedByKey.get(mappingKey) ?? [];
      if (matches.length !== 1) {
        missingCatalogMappings.push({
          sequence: dataset.sequence,
          service_name: dataset.serviceName,
          access_type: accessType,
          matches: matches.length,
        });
        continue;
      }
      const catalog = matches[0];
      if (!catalog) {
        continue;
      }
      const noticeLink = noticeLinksByName.get(dataset.canonicalName)?.[0];
      if (
        accessType === "API" &&
        (!noticeLink || noticeLink.publicDataId !== catalog.publicDataId)
      ) {
        apiIdMismatches.push({
          sequence: dataset.sequence,
          service_name: dataset.serviceName,
          notice_id: noticeLink?.publicDataId ?? null,
          monthly_id: catalog.publicDataId,
        });
      }
      if (dataset.universeKind === "PERMIT") {
        mappedPermitIds.add(catalog.publicDataId);
      }
      const landingUrl =
        accessType === "API" && noticeLink
          ? noticeLink.landingUrl
          : catalog.landingUrl;
      const record: InventoryRecord = {
        externalId: catalog.publicDataId,
        recordType: accessType,
        title: `${dataset.serviceName} (${accessType === "FILE" ? "파일데이터" : "OpenAPI"})`,
        description: catalog.description,
        classification: `LOCALDATA / ${dataset.universeLabel} / ${dataset.groupName}`,
        providerCode: catalog.providerCode,
        providerName: catalog.providerName,
        landingUrl,
        sourceModifiedAt: catalog.sourceModifiedAt,
        payload: {
          universe_sequence: dataset.sequence,
          universe_kind: dataset.universeKind,
          universe_label: dataset.universeLabel,
          logical_service_name: dataset.serviceName,
          logical_service_key: dataset.canonicalName,
          group_name: dataset.groupName,
          access_type: accessType,
          public_data_id: catalog.publicDataId,
          catalog_name: catalog.catalogName,
          landing_url: landingUrl,
          access_views:
            accessType === "API" ? dataset.apiViews : ["전체 파일"],
          metadata: {
            classification: catalog.classification,
            update_cycle: catalog.updateCycle,
            format: catalog.format,
            api_type: catalog.apiType || null,
            national_core_data: catalog.coreData,
            reported_file_rows: catalog.rowCount,
            source_modified_at: catalog.sourceModifiedAt,
          },
          official_evidence: {
            successor_notice: noticeUrl,
            service_list_attachment: attachmentUrl,
            national_core_page:
              dataset.universeKind === "PERMIT" ? corePageUrl : null,
            monthly_catalog: monthlyListPageUrl,
          },
          transition: {
            legacy_portal: "https://www.localdata.go.kr/",
            successor_portal: "https://www.data.go.kr/",
            successor_started_on: "2026-01-14",
            legacy_shutdown_on: "2026-04-15",
          },
        },
      };
      const key = `${record.recordType}:${record.externalId}`;
      if (recordsByKey.has(key)) {
        throw new Error(`LOCALDATA 접근 단위 중복 키: ${key}`);
      }
      recordsByKey.set(key, record);
    }
  }

  const permitDatasets = workbook.datasets.filter(
    (dataset) => dataset.universeKind === "PERMIT",
  );
  const convenienceDatasets = workbook.datasets.filter(
    (dataset) => dataset.universeKind === "CONVENIENCE",
  );
  const workbookSequenceComplete = workbook.datasets.every(
    (dataset, index) => dataset.sequence === index + 1,
  );
  const workbookCountReconciled =
    workbook.apiRows === 209 &&
    workbook.fileRows === 209 &&
    workbook.datasets.length === 209 &&
    permitDatasets.length === 195 &&
    convenienceDatasets.length === 14 &&
    workbook.apiDuplicateNames.length === 0 &&
    workbook.fileDuplicateNames.length === 0 &&
    workbook.sheetMismatches.length === 0 &&
    workbookSequenceComplete;
  const noticeCountReconciled =
    notice.declaredCountsFound &&
    notice.apiLinks.length === 209 &&
    noticeDuplicateIds.length === 0 &&
    noticeDuplicateNames.length === 0 &&
    missingNoticeNames.length === 0 &&
    extraNoticeNames.length === 0;
  const categoryCountsFromManifest = new Map<string, number>();
  for (const dataset of permitDatasets) {
    categoryCountsFromManifest.set(
      dataset.groupName,
      (categoryCountsFromManifest.get(dataset.groupName) ?? 0) + 1,
    );
  }
  const coreCategoryCountsMatch =
    categoryCountsFromManifest.size === coreCategoryCounts.size &&
    [...categoryCountsFromManifest.entries()].every(
      ([category, count]) => coreCategoryCounts.get(category) === count,
    );
  const coreIdSet = new Set(coreIds);
  const coreManifestReconciled =
    coreIds.length === 390 &&
    coreIdSet.size === 390 &&
    mappedPermitIds.size === 390 &&
    setsEqual(coreIdSet, mappedPermitIds) &&
    coreCategoryCountsMatch;
  const selectedWasLimited = selectedDatasets.length < workbook.datasets.length;
  const reportedFileRows = workbook.datasets.reduce((sum, dataset) => {
    const fileEntries =
      monthlyCatalog.matchedByKey.get(`FILE:${dataset.canonicalName}`) ?? [];
    return sum + (fileEntries.length === 1 ? (fileEntries[0]?.rowCount ?? 0) : 0);
  }, 0);
  const allCatalogMappingsReconciled =
    missingCatalogMappings.length === 0 &&
    apiIdMismatches.length === 0 &&
    (!selectedWasLimited ? recordsByKey.size === 418 : true);
  const fullyReconciled =
    !selectedWasLimited &&
    workbookCountReconciled &&
    noticeCountReconciled &&
    coreManifestReconciled &&
    allCatalogMappingsReconciled;
  const status = fullyReconciled ? "COMPLETE" : "PARTIAL";

  const existingRows = database
    .prepare(
      `SELECT external_id, record_type, payload_sha256, active_in_source
       FROM source_observation
       WHERE source_id = ?`,
    )
    .all(sourceId) as Array<{
    external_id: string;
    record_type: string;
    payload_sha256: string;
    active_in_source: number;
  }>;
  const existing = new Map(
    existingRows.map((row) => [
      `${row.record_type}:${row.external_id}`,
      { hash: row.payload_sha256, active: row.active_in_source === 1 },
    ]),
  );
  let newCount = 0;
  let changedCount = 0;

  const upsertObservation = database.prepare(
    `INSERT INTO source_observation (
      observation_id, source_id, external_id, record_type, title,
      description, classification, provider_code, provider_name, landing_url,
      source_modified_at, payload_json, payload_sha256, active_in_source,
      first_seen_at, last_seen_at, first_run_id, last_run_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT(source_id, external_id, record_type) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      classification = excluded.classification,
      provider_code = excluded.provider_code,
      provider_name = excluded.provider_name,
      landing_url = excluded.landing_url,
      source_modified_at = excluded.source_modified_at,
      payload_json = excluded.payload_json,
      payload_sha256 = excluded.payload_sha256,
      active_in_source = 1,
      last_seen_at = excluded.last_seen_at,
      last_run_id = excluded.last_run_id`,
  );
  const insertSnapshotMember = database.prepare(
    `INSERT OR IGNORE INTO source_snapshot_member (run_id, observation_id)
     VALUES (?, ?)`,
  );
  const insertChecklist = database.prepare(
    `INSERT OR IGNORE INTO mcp_checklist (observation_id, status, updated_at)
     VALUES (?, 'UNASSESSED', ?)`,
  );
  const insertArtifact = database.prepare(
    `INSERT OR IGNORE INTO raw_artifact (
      artifact_id, run_id, source_id, official_url, local_path, fetched_at,
      mime_type, byte_length, sha256, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertArtifactOccurrence = database.prepare(
    `INSERT OR REPLACE INTO raw_artifact_occurrence (
      occurrence_id, run_id, source_id, artifact_sha256, official_url,
      local_path, fetched_at, mime_type, byte_length, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  database.exec("BEGIN IMMEDIATE");
  try {
    const now = utcNow();
    for (const [key, record] of recordsByKey) {
      const payloadJson = JSON.stringify(record.payload);
      const payloadSha256 = sha256(payloadJson);
      const previous = existing.get(key);
      if (previous === undefined) {
        newCount += 1;
      } else if (previous.hash !== payloadSha256) {
        changedCount += 1;
      }
      const observationId = sha256(
        `${sourceId}\0${record.recordType}\0${record.externalId}`,
      );
      upsertObservation.run(
        observationId,
        sourceId,
        record.externalId,
        record.recordType,
        record.title,
        record.description,
        record.classification,
        record.providerCode,
        record.providerName,
        record.landingUrl,
        record.sourceModifiedAt,
        payloadJson,
        payloadSha256,
        now,
        now,
        runId,
        runId,
      );
      insertSnapshotMember.run(runId, observationId);
      insertChecklist.run(observationId, now);
    }

    for (const artifact of artifacts) {
      insertArtifact.run(
        sha256(`${sourceId}\0${artifact.sha256}`),
        runId,
        sourceId,
        artifact.officialUrl,
        artifact.localPath,
        startedAt,
        artifact.mimeType,
        artifact.byteLength,
        artifact.sha256,
        artifact.rowCount,
      );
      insertArtifactOccurrence.run(
        sha256(`${runId}\0${artifact.officialUrl}\0${artifact.localPath}`),
        runId,
        sourceId,
        artifact.sha256,
        artifact.officialUrl,
        artifact.localPath,
        startedAt,
        artifact.mimeType,
        artifact.byteLength,
        artifact.rowCount,
      );
    }

    if (status === "COMPLETE") {
      database
        .prepare(
          `UPDATE source_observation
           SET active_in_source = 0
           WHERE source_id = ?
             AND observation_id NOT IN (
               SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
             )`,
        )
        .run(sourceId, runId);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  const missingCount =
    status === "COMPLETE"
      ? [...existing.entries()].filter(
          ([key, value]) => value.active && !recordsByKey.has(key),
        ).length
      : 0;
  const artifactManifestHash = sha256(
    artifacts
      .slice()
      .sort((left, right) => left.officialUrl.localeCompare(right.officialUrl))
      .map((artifact) => `${artifact.officialUrl}\0${artifact.sha256}`)
      .join("\n"),
  );
  const reconciliationFailures = [
    !workbookCountReconciled,
    !noticeCountReconciled,
    !coreManifestReconciled,
    !allCatalogMappingsReconciled,
  ].filter(Boolean).length;
  const notes = {
    legacy_portal_shutdown_on: "2026-04-15",
    successor_portal_started_on: "2026-01-14",
    latest_notice_origin_id: latestNoticeOriginId,
    max_datasets: maxDatasets,
    selected_datasets: selectedDatasets.length,
    selected_was_limited: selectedWasLimited,
    declared_permit_datasets: 195,
    declared_convenience_datasets: 14,
    expected_access_units: 418,
    scope: "MANIFEST_ACCESS_UNIT_CENSUS",
    workbook_count_reconciled: workbookCountReconciled,
    notice_count_reconciled: noticeCountReconciled,
    core_manifest_reconciled: coreManifestReconciled,
    all_catalog_mappings_reconciled: allCatalogMappingsReconciled,
    content_capture_status: "PARTIAL_NOT_DOWNLOADED",
    downloaded_dataset_files: 0,
    reported_file_rows_not_downloaded: reportedFileRows,
    content_capture_completion_blocker:
      "209개 FILE 배포의 원문 행·스키마·다운로드 무결성이 아직 검증되지 않았습니다.",
    reconciliation_failures: reconciliationFailures,
  };

  database
    .prepare(
      `UPDATE crawl_run
       SET status = ?, finished_at = ?, reported_total = ?, fetched_count = ?,
           unique_count = ?, new_count = ?, changed_count = ?, missing_count = ?,
           fatal_error_count = 0, artifact_sha256 = ?, notes = ?
       WHERE run_id = ?`,
    )
    .run(
      status,
      utcNow(),
      418,
      recordsByKey.size,
      recordsByKey.size,
      newCount,
      changedCount,
      missingCount,
      artifactManifestHash,
      JSON.stringify(notes),
      runId,
    );
  database
    .prepare(
      `UPDATE source_registry
       SET last_checked_at = ?,
           review_state = CASE WHEN ? = 'COMPLETE'
             THEN 'ENUMERATION_VERIFIED' ELSE review_state END
       WHERE source_id = ?`,
    )
    .run(utcNow(), status, sourceId);

  const report = {
    run_id: runId,
    epoch_id: epochId,
    status,
    scope: {
      logical_datasets: workbook.datasets.length,
      permit_datasets: permitDatasets.length,
      convenience_datasets: convenienceDatasets.length,
      expected_access_units: 418,
      selected_datasets: selectedDatasets.length,
      selected_access_units: recordsByKey.size,
      max_datasets: maxDatasets,
    },
    transition: {
      legacy_portal: "https://www.localdata.go.kr/",
      successor_portal: "https://www.data.go.kr/",
      successor_started_on: "2026-01-14",
      legacy_shutdown_on: "2026-04-15",
      evidence_notice: noticeUrl,
    },
    content_capture: {
      status: "PARTIAL_NOT_DOWNLOADED",
      reason:
        "이 collector의 범위는 공식 universe와 접근 단위 열거입니다. 209개 배포 파일의 사업장 원문은 크기와 개인정보 최소수집 원칙 때문에 저장하지 않았습니다.",
      downloaded_dataset_files: 0,
      declared_file_distributions: 209,
      reported_rows_across_file_distributions: reportedFileRows,
      enumeration_status: status,
      completion_blocker:
        "209개 FILE 배포의 원문 행·스키마·다운로드 무결성이 아직 검증되지 않았습니다.",
      status_schema_candidate:
        "crawl_run.status는 manifest 열거 완전성과 content capture 완전성을 한 값으로 표현할 수 없습니다. coverage dimension별 상태를 저장하는 별도 테이블 또는 content_capture_status 컬럼이 필요합니다.",
    },
    official_evidence: {
      notice_url: noticeUrl,
      attachment_url: attachmentUrl,
      core_page_url: corePageUrl,
      core_manifest_url: coreManifestUrl,
      monthly_list_page_url: monthlyListPageUrl,
      monthly_list_path: relative(repositoryRoot, monthlyListPath).replaceAll(
        "\\",
        "/",
      ),
      monthly_list_sha256: monthlySha256,
      monthly_list_rows: monthlyCatalog.totalRows,
      normalized_access_unit_export: relative(repositoryRoot, exportPath).replaceAll(
        "\\",
        "/",
      ),
      raw_directory: relative(repositoryRoot, runDirectory).replaceAll("\\", "/"),
      artifact_manifest_sha256: artifactManifestHash,
    },
    workbook_audit: {
      api_rows: workbook.apiRows,
      file_rows: workbook.fileRows,
      parsed_datasets: workbook.datasets.length,
      permit_datasets: permitDatasets.length,
      convenience_datasets: convenienceDatasets.length,
      sequence_complete: workbookSequenceComplete,
      api_duplicate_names: workbook.apiDuplicateNames,
      file_duplicate_names: workbook.fileDuplicateNames,
      sheet_mismatches: workbook.sheetMismatches,
      count_reconciled: workbookCountReconciled,
    },
    notice_audit: {
      declared_counts_found: notice.declaredCountsFound,
      api_links: notice.apiLinks.length,
      duplicate_api_ids: noticeDuplicateIds,
      duplicate_api_names: noticeDuplicateNames,
      missing_manifest_names: missingNoticeNames,
      extra_notice_names: extraNoticeNames,
      count_reconciled: noticeCountReconciled,
    },
    national_core_audit: {
      reported_related_units: coreIds.length,
      unique_related_units: coreIdSet.size,
      mapped_permit_units: mappedPermitIds.size,
      id_sets_equal: setsEqual(coreIdSet, mappedPermitIds),
      category_counts_from_page: Object.fromEntries(coreCategoryCounts),
      category_counts_from_attachment: Object.fromEntries(
        categoryCountsFromManifest,
      ),
      category_counts_equal: coreCategoryCountsMatch,
      reconciled: coreManifestReconciled,
    },
    monthly_catalog_audit: {
      total_rows: monthlyCatalog.totalRows,
      ministry_candidate_rows: monthlyCatalog.candidateRows,
      matched_access_units: recordsByKey.size,
      missing_or_ambiguous_mappings: missingCatalogMappings,
      api_id_mismatches: apiIdMismatches,
      reconciled: allCatalogMappingsReconciled,
    },
    inventory_delta: {
      new_count: newCount,
      changed_count: changedCount,
      missing_count: missingCount,
      checklist_default_status: "UNASSESSED",
    },
    reconciliation_failures: reconciliationFailures,
  };
  const checklistRows = database
    .prepare(
      `SELECT o.external_id, o.record_type, m.status
       FROM source_observation o
       JOIN mcp_checklist m ON m.observation_id = o.observation_id
       WHERE o.source_id = ? AND o.active_in_source = 1`,
    )
    .all(sourceId) as Array<{
    external_id: string;
    record_type: string;
    status: string;
  }>;
  const checklistByKey = new Map(
    checklistRows.map((row) => [
      `${row.record_type}:${row.external_id}`,
      row.status,
    ]),
  );
  const accessUnits = [...recordsByKey.values()]
    .map((record) => {
      const payload = record.payload as {
        universe_sequence: number;
        universe_kind: UniverseKind;
        universe_label: string;
        logical_service_name: string;
        group_name: string;
        access_views: string[];
        metadata: {
          reported_file_rows: number | null;
          format: string;
          api_type: string | null;
        };
      };
      return {
        universe_sequence: payload.universe_sequence,
        universe_kind: payload.universe_kind,
        universe_label: payload.universe_label,
        group_name: payload.group_name,
        logical_service_name: payload.logical_service_name,
        access_type: record.recordType,
        public_data_id: record.externalId,
        title: record.title,
        landing_url: record.landingUrl,
        source_modified_at: record.sourceModifiedAt,
        access_views: payload.access_views,
        format: payload.metadata.format,
        api_type: payload.metadata.api_type,
        reported_file_rows: payload.metadata.reported_file_rows,
        mcp_checklist_status:
          checklistByKey.get(`${record.recordType}:${record.externalId}`) ??
          "UNASSESSED",
      };
    })
    .sort(
      (left, right) =>
        left.universe_sequence - right.universe_sequence ||
        left.access_type.localeCompare(right.access_type),
    );
  writeFileSync(
    exportPath,
    `${JSON.stringify(
      {
        schema_version: "localdata-access-units-v1",
        source_id: sourceId,
        enumeration_status: status,
        content_capture_status: "PARTIAL_NOT_DOWNLOADED",
        logical_dataset_count: workbook.datasets.length,
        access_unit_count: accessUnits.length,
        items: accessUnits,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  if (runInitialized) {
    database
      .prepare(
        `UPDATE crawl_run
         SET status = 'FAILED', finished_at = ?, fatal_error_count = 1,
             notes = ?
         WHERE run_id = ?`,
      )
      .run(utcNow(), message, runId);
  }
  writeFileSync(
    reportPath,
    `${JSON.stringify(
      {
        run_id: runId,
        epoch_id: epochId,
        status: "FAILED",
        error: message,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  throw error;
} finally {
  database.close();
}
