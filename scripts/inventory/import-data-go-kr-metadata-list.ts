import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import * as cheerio from "cheerio";
import { parse } from "csv-parse/sync";
import iconv from "iconv-lite";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

type ListingType = "FILE" | "API" | "STD";

interface ParsedTopRow {
  physicalRecordNumber: number;
  cells: string[];
  listKey: string;
  listName: string;
  keywords: string;
  providerName: string;
  providerCode: string;
  listingType: ListingType;
  serviceType: string;
  dataFormat: string;
  requestVariables: string;
  outputResults: string;
  updateCycle: string;
  totalRows: string;
  sourceRowSha256: string;
  externalId: string;
  recordType: TopRecordType;
  continuationExternalIds: string[];
}

type TopRecordType =
  | "DATA_GO_KR_METADATA_FILE"
  | "DATA_GO_KR_METADATA_API"
  | "DATA_GO_KR_METADATA_STD_MEMBER";

interface QuarantineRow {
  physicalRecordNumber: number;
  reason: "BLANK_LIST_KEY_CONTINUATION" | "UNKNOWN_LIST_TYPE";
  cells: string[];
  sourceRowSha256: string;
  externalId: string;
  candidateParentListKey: string | null;
  candidateParentExternalId: string | null;
  candidateParentRecordType: TopRecordType | null;
}

interface InventoryRecord {
  externalId: string;
  recordType:
    | TopRecordType
    | "DATA_GO_KR_API_REQUEST_SCHEMA"
    | "DATA_GO_KR_API_RESPONSE_SCHEMA"
    | "DATA_GO_KR_METADATA_QUARANTINE";
  title: string;
  description: string;
  classification: string;
  providerCode: string;
  providerName: string;
  landingUrl: string;
  sourceModifiedAt: string | null;
  payload: Record<string, unknown>;
}

interface SavedArtifact {
  officialUrl: string;
  localPath: string;
  fetchedAt: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
  rowCount: number | null;
}

const sourceId = "data-go-kr-metadata-list";
const sourceDatasetId = "15121937";
const epochId =
  process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const inputPath = resolve(
  repositoryRoot,
  process.argv[2] ??
    "inventory/raw/data-go-kr/official-metadata-list-current.csv",
);
const officialPageUrl =
  "https://www.data.go.kr/data/15121937/fileData.do";
const officialDownloadUrl =
  "https://www.data.go.kr/cmm/cmm/fileDownload.do?atchFileId=FILE_000000003671255&fileDetailSn=1&insertDataPrcus=N";
const expectedArtifactSha256 =
  "ab3ccec8f646bbc049febe4a35c6a5f0cbdc932af9341a1526199455e4ebd82b";
const expectedHeaders = [
  "목록키",
  "목록명",
  "키워드",
  "제공기관명",
  "제공기관코드",
  "목록유형",
  "서비스 유형",
  "데이터포맷",
  "요청변수",
  "출력결과",
  "주기",
  "전체행",
] as const;
const expectedCounts = {
  physical_data_records: 108_234,
  valid_top_level_records: 108_184,
  quarantine_records: 50,
  by_type: {
    FILE: 83_695,
    API: 12_061,
    STD: 12_428,
  },
} as const;
const sourceModifiedAt = "2026-07-03";
const runId = `${sourceId}-import-${compactTimestamp()}`;
const runDirectory = resolve(
  repositoryRoot,
  `inventory/raw/data-go-kr-metadata-list/${runId}`,
);
const reportDirectory = resolve(repositoryRoot, "inventory/reports");
const quarantineDirectory = resolve(
  repositoryRoot,
  "inventory/quarantine/data-go-kr-metadata-list",
);
mkdirSync(runDirectory, { recursive: true });
mkdirSync(reportDirectory, { recursive: true });
mkdirSync(quarantineDirectory, { recursive: true });

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function isListingType(value: string): value is ListingType {
  return value === "FILE" || value === "API" || value === "STD";
}

function recordTypeFor(listingType: ListingType): TopRecordType {
  if (listingType === "FILE") {
    return "DATA_GO_KR_METADATA_FILE";
  }
  if (listingType === "API") {
    return "DATA_GO_KR_METADATA_API";
  }
  return "DATA_GO_KR_METADATA_STD_MEMBER";
}

function landingUrl(listKey: string, listingType: ListingType): string {
  const suffix =
    listingType === "FILE"
      ? "fileData.do"
      : listingType === "API"
        ? "openapi.do"
        : "standard.do";
  return `https://www.data.go.kr/data/${listKey}/${suffix}`;
}

function topExternalId(
  cells: readonly string[],
  listingType: ListingType,
): string {
  const listKey = cells[0] as string;
  if (listingType === "FILE") {
    return `file:${listKey}`;
  }
  if (listingType === "API") {
    return `api:${listKey}`;
  }
  const providerCode = (cells[4] as string).trim() || "NO_PROVIDER_CODE";
  const semanticHash = sha256(JSON.stringify(cells));
  return `std-member:${listKey}:${providerCode}:${semanticHash.slice(0, 24)}`;
}

function rowObject(cells: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    expectedHeaders.map((header, index) => [header, cells[index] ?? ""]),
  );
}

function schemaSegments(value: string): string[] {
  // The upstream cell is retained byte-for-byte after CP949 decoding. These
  // segments are deliberately labelled best-effort because some field labels
  // themselves contain commas (for example "1,2,3급 호텔").
  return value.split(",").map((segment) => segment.trim());
}

function parseCsv(raw: Buffer): {
  decoded: string;
  headers: string[];
  physicalDataRecords: number;
  topRows: ParsedTopRow[];
  quarantineRows: QuarantineRow[];
  typeCounts: Record<ListingType, number>;
  replacementCharacterCount: number;
} {
  const decoded = iconv.decode(raw, "cp949");
  const replacementCharacterCount = decoded.split("\uFFFD").length - 1;
  const parsed = parse(decoded, {
    bom: true,
    relax_column_count: false,
    relax_quotes: false,
    skip_empty_lines: false,
  }) as string[][];
  const headers = parsed[0];
  if (headers === undefined) {
    throw new Error("metadata CSV has no header row");
  }
  if (
    headers.length !== expectedHeaders.length ||
    expectedHeaders.some((header, index) => headers[index] !== header)
  ) {
    throw new Error(
      `unexpected metadata CSV headers: ${JSON.stringify(headers)}`,
    );
  }

  const topRows: ParsedTopRow[] = [];
  const quarantineRows: QuarantineRow[] = [];
  const typeCounts: Record<ListingType, number> = {
    FILE: 0,
    API: 0,
    STD: 0,
  };
  let latestTopRow: ParsedTopRow | null = null;
  const dataRows = parsed.slice(1);
  for (let index = 0; index < dataRows.length; index += 1) {
    const cells = dataRows[index] as string[];
    const physicalRecordNumber = index + 1;
    if (cells.length !== expectedHeaders.length) {
      throw new Error(
        `physical record ${physicalRecordNumber} has ${cells.length} columns`,
      );
    }
    const listKey = (cells[0] ?? "").trim();
    const listingTypeValue = (cells[5] ?? "").trim();
    const sourceRowSha256 = sha256(JSON.stringify(cells));
    if (listKey === "" || !isListingType(listingTypeValue)) {
      const reason =
        listKey === ""
          ? "BLANK_LIST_KEY_CONTINUATION"
          : "UNKNOWN_LIST_TYPE";
      const externalId = `quarantine:physical-${physicalRecordNumber}:${sourceRowSha256.slice(0, 16)}`;
      const quarantine: QuarantineRow = {
        physicalRecordNumber,
        reason,
        cells,
        sourceRowSha256,
        externalId,
        candidateParentListKey: latestTopRow?.listKey ?? null,
        candidateParentExternalId: latestTopRow?.externalId ?? null,
        candidateParentRecordType: latestTopRow?.recordType ?? null,
      };
      quarantineRows.push(quarantine);
      if (latestTopRow !== null && listKey === "") {
        latestTopRow.continuationExternalIds.push(externalId);
      }
      continue;
    }

    const listingType = listingTypeValue;
    const recordType = recordTypeFor(listingType);
    const externalId = topExternalId(cells, listingType);
    const row: ParsedTopRow = {
      physicalRecordNumber,
      cells,
      listKey,
      listName: cells[1] ?? "",
      keywords: cells[2] ?? "",
      providerName: cells[3] ?? "",
      providerCode: cells[4] ?? "",
      listingType,
      serviceType: cells[6] ?? "",
      dataFormat: cells[7] ?? "",
      requestVariables: cells[8] ?? "",
      outputResults: cells[9] ?? "",
      updateCycle: cells[10] ?? "",
      totalRows: cells[11] ?? "",
      sourceRowSha256,
      externalId,
      recordType,
      continuationExternalIds: [],
    };
    topRows.push(row);
    typeCounts[listingType] += 1;
    latestTopRow = row;
  }
  return {
    decoded,
    headers,
    physicalDataRecords: dataRows.length,
    topRows,
    quarantineRows,
    typeCounts,
    replacementCharacterCount,
  };
}

async function fetchOfficialPage(): Promise<{
  rawHtml: string | null;
  error: string | null;
}> {
  let latestError: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await fetch(officialPageUrl, {
        headers: {
          Accept: "text/html,*/*;q=0.8",
          "User-Agent":
            "korea-public-data-census/0.1 (+inventory; contact via repository)",
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      return { rawHtml: await response.text(), error: null };
    } catch (error) {
      latestError = error;
      if (attempt < 3) {
        await new Promise<void>((resolveDelay) =>
          setTimeout(resolveDelay, 300 * 2 ** (attempt - 1)),
        );
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  return { rawHtml: null, error: String(latestError) };
}

function parseOfficialPage(rawHtml: string): {
  title: string;
  reportedRowCounts: number[];
  descriptionSaysFileAndApiOnly: boolean;
  descriptionMentionsStd: boolean;
} {
  const $ = cheerio.load(rawHtml);
  const title = normalizeText($("meta[property='og:title']").attr("content") ?? $("title").text());
  const reportedRowCounts = [
    ...new Set(
      $("th")
        .toArray()
        .filter((cell) => normalizeText($(cell).text()) === "전체 행")
        .map((cell) =>
          normalizeText($(cell).next("td").text()).replaceAll(",", ""),
        )
        .filter((value) => /^[0-9]+$/.test(value))
        .map(Number),
    ),
  ].sort((left, right) => left - right);
  const bodyText = normalizeText($("body").text());
  return {
    title,
    reportedRowCounts,
    descriptionSaysFileAndApiOnly: bodyText.includes(
      "목록유형에는 FILE, API로 구분",
    ),
    descriptionMentionsStd:
      bodyText.includes("FILE, API, STD") ||
      bodyText.includes("FILE, STD, API"),
  };
}

const database = openInventoryDatabase();
const startedAt = utcNow();
const rawCsv = readFileSync(inputPath);
const csvSha256 = sha256(rawCsv);
database
  .prepare(
    `INSERT INTO crawl_run (
      run_id, epoch_id, source_id, mode, collector_version, parser_version,
      started_at, status, artifact_sha256
    ) VALUES (?, ?, ?, 'IMPORT', 'data-go-kr-metadata-list-import-v1',
      'cp949-strict-csv-quarantine-v1', ?, 'RUNNING', ?)`,
  )
  .run(runId, epochId, sourceId, startedAt, csvSha256);

const insertArtifact = database.prepare(
  `INSERT OR IGNORE INTO raw_artifact (
    artifact_id, run_id, source_id, official_url, local_path, fetched_at,
    mime_type, byte_length, sha256, row_count
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
const insertArtifactOccurrence = database.prepare(
  `INSERT OR IGNORE INTO raw_artifact_occurrence (
    occurrence_id, run_id, source_id, artifact_sha256, official_url,
    local_path, fetched_at, mime_type, byte_length, row_count
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
const artifactHashes: string[] = [];

function persistArtifact(artifact: SavedArtifact): void {
  insertArtifact.run(
    sha256(`${sourceId}\0${runId}\0${artifact.localPath}\0${artifact.sha256}`),
    runId,
    sourceId,
    artifact.officialUrl,
    artifact.localPath,
    artifact.fetchedAt,
    artifact.mimeType,
    artifact.byteLength,
    artifact.sha256,
    artifact.rowCount,
  );
  insertArtifactOccurrence.run(
    sha256(`${runId}\0${artifact.localPath}\0${artifact.sha256}`),
    runId,
    sourceId,
    artifact.sha256,
    artifact.officialUrl,
    artifact.localPath,
    artifact.fetchedAt,
    artifact.mimeType,
    artifact.byteLength,
    artifact.rowCount,
  );
  artifactHashes.push(artifact.sha256);
}

function writeReport(report: Record<string, unknown>): string {
  const reportPath = resolve(reportDirectory, `${runId}.json`);
  writeFileSync(
    reportPath,
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );
  return relative(repositoryRoot, reportPath).replaceAll("\\", "/");
}

function topInventoryRecord(row: ParsedTopRow): InventoryRecord {
  return {
    externalId: row.externalId,
    recordType: row.recordType,
    title: row.listName || `${row.listingType} ${row.listKey}`,
    description: row.keywords,
    classification: `공공데이터포털 목록 메타정보 > ${row.listingType}`,
    providerCode: row.providerCode,
    providerName: row.providerName,
    landingUrl: landingUrl(row.listKey, row.listingType),
    sourceModifiedAt,
    payload: {
      hierarchy_level:
        row.listingType === "STD"
          ? "STANDARD_INSTITUTION_MEMBER"
          : "CATALOG_LISTING",
      source_dataset_id: sourceDatasetId,
      list_key: row.listKey,
      list_name: row.listName,
      keywords: row.keywords,
      provider_name: row.providerName,
      provider_code: row.providerCode,
      listing_type: row.listingType,
      service_type: row.serviceType,
      data_format: row.dataFormat,
      request_variables_raw: row.requestVariables,
      output_results_raw: row.outputResults,
      update_cycle: row.updateCycle,
      total_rows: row.totalRows,
      source_row_sha256: row.sourceRowSha256,
      malformed_continuation_policy: "QUARANTINE_NO_HEURISTIC_MERGE",
      continuation_quarantine_external_ids:
        row.continuationExternalIds,
      original_columns: rowObject(row.cells),
    },
  };
}

function apiSchemaRecord(
  row: ParsedTopRow,
  direction: "REQUEST" | "RESPONSE",
): InventoryRecord {
  const rawValue =
    direction === "REQUEST" ? row.requestVariables : row.outputResults;
  const recordType =
    direction === "REQUEST"
      ? "DATA_GO_KR_API_REQUEST_SCHEMA"
      : "DATA_GO_KR_API_RESPONSE_SCHEMA";
  const label = direction === "REQUEST" ? "요청변수" : "출력결과";
  return {
    externalId: `api:${row.listKey}:${direction.toLowerCase()}`,
    recordType,
    title: `${row.listName} — ${label}`,
    description: "",
    classification: `공공데이터포털 목록 메타정보 > API > ${label}`,
    providerCode: row.providerCode,
    providerName: row.providerName,
    landingUrl: landingUrl(row.listKey, "API"),
    sourceModifiedAt,
    payload: {
      hierarchy_level: "API_INTERFACE_SCHEMA",
      parent_external_id: row.externalId,
      parent_record_type: row.recordType,
      list_key: row.listKey,
      direction,
      raw_value: rawValue,
      comma_segments_best_effort: schemaSegments(rawValue),
      comma_segmentation_is_authoritative: false,
      empty: rawValue === "",
      incomplete_due_to_quarantined_continuation:
        direction === "RESPONSE" &&
        row.continuationExternalIds.length > 0,
      continuation_quarantine_external_ids:
        direction === "RESPONSE" ? row.continuationExternalIds : [],
    },
  };
}

function quarantineInventoryRecord(row: QuarantineRow): InventoryRecord {
  return {
    externalId: row.externalId,
    recordType: "DATA_GO_KR_METADATA_QUARANTINE",
    title: `메타정보 격리 레코드 ${row.physicalRecordNumber}`,
    description:
      row.reason === "BLANK_LIST_KEY_CONTINUATION"
        ? "목록키가 비어 있고 앞 레코드 출력결과의 연속 조각으로 보이지만 휴리스틱 병합하지 않은 원본 레코드"
        : "지원하지 않는 목록유형을 가진 원본 레코드",
    classification: "공공데이터포털 목록 메타정보 > QUARANTINE",
    providerCode: "",
    providerName: "행정안전부·공공데이터활용지원센터",
    landingUrl: officialPageUrl,
    sourceModifiedAt,
    payload: {
      hierarchy_level: "QUARANTINED_PHYSICAL_RECORD",
      reason: row.reason,
      physical_record_number_excluding_header:
        row.physicalRecordNumber,
      source_row_sha256: row.sourceRowSha256,
      candidate_parent_list_key: row.candidateParentListKey,
      candidate_parent_external_id: row.candidateParentExternalId,
      candidate_parent_record_type: row.candidateParentRecordType,
      recovery_policy: "QUARANTINE_NO_HEURISTIC_MERGE",
      original_cells: row.cells,
    },
  };
}

async function main(): Promise<void> {
  const parsed = parseCsv(rawCsv);
  const fileArtifact: SavedArtifact = {
    officialUrl: officialDownloadUrl,
    localPath: relative(repositoryRoot, inputPath).replaceAll("\\", "/"),
    fetchedAt: startedAt,
    mimeType: "text/csv; charset=windows-949",
    byteLength: statSync(inputPath).size,
    sha256: csvSha256,
    rowCount: parsed.physicalDataRecords,
  };
  persistArtifact(fileArtifact);

  const pageFetch = await fetchOfficialPage();
  let pageEvidence: ReturnType<typeof parseOfficialPage> | null = null;
  let pageArtifact: SavedArtifact | null = null;
  if (pageFetch.rawHtml !== null) {
    pageEvidence = parseOfficialPage(pageFetch.rawHtml);
    const rawPage = Buffer.from(pageFetch.rawHtml, "utf8");
    const pageSha256 = sha256(rawPage);
    const pagePath = resolve(runDirectory, "official-source-page.html.gz");
    writeFileSync(pagePath, gzipSync(rawPage));
    pageArtifact = {
      officialUrl: officialPageUrl,
      localPath: relative(repositoryRoot, pagePath).replaceAll("\\", "/"),
      fetchedAt: utcNow(),
      mimeType: "text/html; charset=utf-8",
      byteLength: rawPage.length,
      sha256: pageSha256,
      rowCount: null,
    };
    persistArtifact(pageArtifact);
  }

  const topExternalIds = new Set<string>();
  const duplicateTopExternalIds: string[] = [];
  for (const row of parsed.topRows) {
    const key = `${row.recordType}\0${row.externalId}`;
    if (topExternalIds.has(key)) {
      duplicateTopExternalIds.push(key);
    }
    topExternalIds.add(key);
  }
  const standardRows = parsed.topRows.filter(
    (row) => row.listingType === "STD",
  );
  const standardDefinitionKeys = new Set(
    standardRows.map((row) => row.listKey),
  );
  const standardProviderPairs = new Map<string, number>();
  for (const row of standardRows) {
    const key = `${row.listKey}\0${row.providerCode}\0${row.providerName}`;
    standardProviderPairs.set(
      key,
      (standardProviderPairs.get(key) ?? 0) + 1,
    );
  }
  const duplicateStandardProviderPairRows = [
    ...standardProviderPairs.values(),
  ].reduce((sum, count) => sum + Math.max(0, count - 1), 0);

  const internalChecks = {
    artifact_sha256_matches_expected:
      csvSha256 === expectedArtifactSha256,
    header_exact_match: true,
    cp949_replacement_character_count:
      parsed.replacementCharacterCount,
    physical_data_records_match:
      parsed.physicalDataRecords ===
      expectedCounts.physical_data_records,
    valid_top_level_records_match:
      parsed.topRows.length ===
      expectedCounts.valid_top_level_records,
    quarantine_records_match:
      parsed.quarantineRows.length ===
      expectedCounts.quarantine_records,
    valid_plus_quarantine_reconciles_physical:
      parsed.topRows.length + parsed.quarantineRows.length ===
      parsed.physicalDataRecords,
    file_count_matches:
      parsed.typeCounts.FILE === expectedCounts.by_type.FILE,
    api_count_matches:
      parsed.typeCounts.API === expectedCounts.by_type.API,
    std_count_matches:
      parsed.typeCounts.STD === expectedCounts.by_type.STD,
    type_sum_reconciles_valid:
      parsed.typeCounts.FILE +
        parsed.typeCounts.API +
        parsed.typeCounts.STD ===
      parsed.topRows.length,
    top_observation_ids_unique:
      duplicateTopExternalIds.length === 0,
  };
  const internalReconciled = Object.entries(internalChecks).every(
    ([key, value]) =>
      key === "cp949_replacement_character_count"
        ? value === 0
        : value === true,
  );

  const quarantineGroups = new Map<string, number[]>();
  for (const row of parsed.quarantineRows) {
    const parent = row.candidateParentListKey ?? "__UNLINKED__";
    const group = quarantineGroups.get(parent) ?? [];
    group.push(row.physicalRecordNumber);
    quarantineGroups.set(parent, group);
  }
  const quarantineReport = {
    run_id: runId,
    source_id: sourceId,
    source_dataset_id: sourceDatasetId,
    artifact_sha256: csvSha256,
    policy: "QUARANTINE_NO_HEURISTIC_MERGE",
    rationale:
      "Blank-key rows contain ambiguous comma-shifted fragments. They are linked to the nearest preceding top-level record but are not merged into output results.",
    count: parsed.quarantineRows.length,
    groups: [...quarantineGroups]
      .map(([parentListKey, physicalRecordNumbers]) => ({
        candidate_parent_list_key: parentListKey,
        record_count: physicalRecordNumbers.length,
        physical_record_numbers_excluding_header:
          physicalRecordNumbers,
      }))
      .sort((left, right) =>
        compareStrings(
          left.candidate_parent_list_key,
          right.candidate_parent_list_key,
        ),
      ),
    records: parsed.quarantineRows,
  };
  const quarantinePath = resolve(quarantineDirectory, `${runId}.json`);
  writeFileSync(
    quarantinePath,
    `${JSON.stringify(quarantineReport, null, 2)}\n`,
    "utf8",
  );

  const existingRows = database
    .prepare(
      `SELECT external_id, record_type, payload_sha256
       FROM source_observation
       WHERE source_id = ?`,
    )
    .all(sourceId) as Array<{
    external_id: string;
    record_type: string;
    payload_sha256: string;
  }>;
  const existing = new Map(
    existingRows.map((row) => [
      `${row.record_type}\0${row.external_id}`,
      row.payload_sha256,
    ]),
  );
  const seen = new Set<string>();
  let newCount = 0;
  let changedCount = 0;
  const now = utcNow();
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
  const insertSnapshot = database.prepare(
    `INSERT OR IGNORE INTO source_snapshot_member (run_id, observation_id)
     VALUES (?, ?)`,
  );
  const insertChecklist = database.prepare(
    `INSERT OR IGNORE INTO mcp_checklist (
      observation_id, status, evidence_json, updated_at
    ) VALUES (?, 'UNASSESSED', ?, ?)`,
  );

  function persistObservation(record: InventoryRecord): void {
    const key = `${record.recordType}\0${record.externalId}`;
    if (seen.has(key)) {
      throw new Error(`duplicate observation identity in import: ${key}`);
    }
    seen.add(key);
    const payloadJson = JSON.stringify(record.payload);
    const payloadSha256 = sha256(payloadJson);
    const previousHash = existing.get(key);
    if (previousHash === undefined) {
      newCount += 1;
    } else if (previousHash !== payloadSha256) {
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
    insertSnapshot.run(runId, observationId);
    insertChecklist.run(
      observationId,
      JSON.stringify([
        {
          kind: "DATA_GO_KR_OFFICIAL_METADATA_LIST",
          source_dataset_id: sourceDatasetId,
          artifact_sha256: csvSha256,
          run_id: runId,
        },
      ]),
      now,
    );
  }

  database.exec("BEGIN IMMEDIATE");
  try {
    for (const row of parsed.topRows) {
      persistObservation(topInventoryRecord(row));
      if (row.listingType === "API") {
        persistObservation(apiSchemaRecord(row, "REQUEST"));
        persistObservation(apiSchemaRecord(row, "RESPONSE"));
      }
    }
    for (const row of parsed.quarantineRows) {
      persistObservation(quarantineInventoryRecord(row));
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  const missingCount = [...existing.keys()].filter(
    (key) => !seen.has(key),
  ).length;
  const pageReportedCount =
    pageEvidence?.reportedRowCounts.length === 1
      ? pageEvidence.reportedRowCounts[0] ?? null
      : null;
  const pageCountReconciled =
    pageReportedCount !== null &&
    pageReportedCount === parsed.physicalDataRecords;
  const partialReasons = [
    !internalReconciled ? "INTERNAL_EXPECTED_COUNTS_NOT_RECONCILED" : null,
    parsed.quarantineRows.length > 0
      ? "MALFORMED_CONTINUATION_ROWS_QUARANTINED"
      : null,
    pageFetch.rawHtml === null
      ? "OFFICIAL_SOURCE_PAGE_FETCH_FAILED"
      : null,
    pageEvidence !== null && pageEvidence.reportedRowCounts.length !== 1
      ? "OFFICIAL_PAGE_REPORTED_ROW_COUNT_AMBIGUOUS"
      : null,
    !pageCountReconciled
      ? "OFFICIAL_PAGE_REPORTED_TOTAL_MISMATCH"
      : null,
    pageEvidence?.descriptionSaysFileAndApiOnly === true &&
    pageEvidence.descriptionMentionsStd === false &&
    parsed.typeCounts.STD > 0
      ? "OFFICIAL_PAGE_DESCRIPTION_OMITS_STD_PRESENT_IN_FILE"
      : null,
  ].filter((value): value is string => value !== null);
  const status = partialReasons.length === 0 ? "COMPLETE" : "PARTIAL";
  const apiRows = parsed.topRows.filter((row) => row.listingType === "API");
  const aggregateArtifactSha256 = sha256(
    [...artifactHashes].sort(compareStrings).join("\n"),
  );
  const notes = {
    source_dataset_id: sourceDatasetId,
    official_page_url: officialPageUrl,
    official_download_url: officialDownloadUrl,
    encoding: "CP949",
    expected_artifact_sha256: expectedArtifactSha256,
    actual_artifact_sha256: csvSha256,
    official_page_title: pageEvidence?.title ?? null,
    official_page_reported_row_counts:
      pageEvidence?.reportedRowCounts ?? [],
    official_page_reported_count_reconciled:
      pageCountReconciled,
    physical_data_records: parsed.physicalDataRecords,
    valid_top_level_records: parsed.topRows.length,
    quarantine_records: parsed.quarantineRows.length,
    quarantine_groups: quarantineGroups.size,
    quarantine_policy: "QUARANTINE_NO_HEURISTIC_MERGE",
    quarantine_report_path: relative(
      repositoryRoot,
      quarantinePath,
    ).replaceAll("\\", "/"),
    type_counts: parsed.typeCounts,
    distinct_standard_definition_keys:
      standardDefinitionKeys.size,
    duplicate_standard_provider_pair_rows:
      duplicateStandardProviderPairRows,
    api_request_schema_observations: apiRows.length,
    api_response_schema_observations: apiRows.length,
    api_request_schema_nonempty: apiRows.filter(
      (row) => row.requestVariables !== "",
    ).length,
    api_response_schema_nonempty: apiRows.filter(
      (row) => row.outputResults !== "",
    ).length,
    api_schema_segmentation_is_authoritative: false,
    source_alias_policy:
      "Source-specific observations are retained; no cross-source alias is deleted or merged.",
    internal_checks: internalChecks,
    partial_reasons: partialReasons,
    official_page_fetch_error: pageFetch.error,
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
      pageReportedCount,
      parsed.physicalDataRecords,
      seen.size,
      newCount,
      changedCount,
      missingCount,
      aggregateArtifactSha256,
      JSON.stringify(notes),
      runId,
    );
  const report = {
    run_id: runId,
    epoch_id: epochId,
    source_id: sourceId,
    status,
    started_at: startedAt,
    finished_at: utcNow(),
    artifact: fileArtifact,
    page_artifact: pageArtifact,
    aggregate_artifact_sha256: aggregateArtifactSha256,
    ...notes,
    counts: {
      physical_data_records: parsed.physicalDataRecords,
      valid_top_level_records: parsed.topRows.length,
      quarantine_records: parsed.quarantineRows.length,
      top_level_by_type: parsed.typeCounts,
      api_schema_children: apiRows.length * 2,
      observations_in_snapshot: seen.size,
      new_observations: newCount,
      changed_observations: changedCount,
      missing_observations_not_deactivated_due_partial_status:
        missingCount,
      raw_artifact_occurrences: artifactHashes.length,
    },
    mcp_checklist_status: "UNASSESSED",
  };
  const reportPath = writeReport(report);
  console.log(
    JSON.stringify(
      {
        run_id: runId,
        source_id: sourceId,
        status,
        official_page_reported_row_counts:
          pageEvidence?.reportedRowCounts ?? [],
        partial_reasons: partialReasons,
        counts: report.counts,
        internal_checks: internalChecks,
        report_path: reportPath,
        quarantine_report_path:
          notes.quarantine_report_path,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    database
      .prepare(
        `UPDATE crawl_run
         SET status = 'FAILED', finished_at = ?, fatal_error_count = 1,
             notes = ?
         WHERE run_id = ?`,
      )
      .run(
        utcNow(),
        JSON.stringify({
          error: message,
          partial_reasons: ["FATAL_IMPORT_ERROR"],
        }),
        runId,
      );
    writeReport({
      run_id: runId,
      epoch_id: epochId,
      source_id: sourceId,
      status: "FAILED",
      error: message,
    });
    console.error(message);
    process.exitCode = 1;
  })
  .finally(() => database.close());
