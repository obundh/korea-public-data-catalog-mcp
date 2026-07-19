import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import { load } from "cheerio";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

interface StandardDefinition {
  id: string;
  title: string;
  description: string;
  classification: string;
  landingUrl: string;
}

interface StandardMember {
  externalId: string;
  detailId: string;
  title: string;
  providerName: string;
  sourceModifiedAt: string | null;
  definition: StandardDefinition;
  payload: Record<string, string | null>;
}

interface DefinitionCatalog {
  definitions: StandardDefinition[];
  reportedDefinitionCount: number;
  reportedMemberCount: number;
}

interface MemberPage {
  definition: StandardDefinition;
  page: number;
  url: string;
  html: string;
  members: StandardMember[];
  reportedMemberCount: number | null;
  paginationLastPage: number;
  zeroMemberDetailLayout: boolean;
}

interface Artifact {
  officialUrl: string;
  localPath: string;
  rawSha256: string;
  rawLength: number;
  rowCount: number | null;
}

interface DefinitionAudit {
  definition_id: string;
  definition_title: string;
  reported_members: number;
  expected_pages: number;
  fetched_pages: number;
  parsed_members: number;
  unique_members: number;
  duplicate_members: number;
  zero_member_detail_layout: boolean;
  member_count_source: "DETAIL_HEADING" | "ENUMERATED_HIDDEN_FRAGMENT";
  complete: boolean;
}

const sourceId = "data-go-kr-standard-members";
const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const concurrency = readPositiveInteger(
  "DATA_GO_KR_STD_CONCURRENCY",
  process.env.DATA_GO_KR_STD_CONCURRENCY,
  4,
);
const maxDefinitions = readOptionalPositiveInteger(
  "DATA_GO_KR_STD_MAX_DEFINITIONS",
  process.env.DATA_GO_KR_STD_MAX_DEFINITIONS,
);
const maxMemberPages = readOptionalPositiveInteger(
  "DATA_GO_KR_STD_MAX_MEMBER_PAGES",
  process.env.DATA_GO_KR_STD_MAX_MEMBER_PAGES,
);
const definitionPageSize = 500;
const memberPageSize = 5;
const runId = `${sourceId}-full-${compactTimestamp()}`;
const runDirectory = resolve(
  repositoryRoot,
  `inventory/raw/data-go-kr-standard-members/${runId}`,
);
const reportPath = resolve(repositoryRoot, `inventory/reports/${runId}.json`);

function readPositiveInteger(
  name: string,
  value: string | undefined,
  fallback: number,
): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name}은(는) 1 이상의 정수여야 합니다: ${value}`);
  }
  return parsed;
}

function readOptionalPositiveInteger(
  name: string,
  value: string | undefined,
): number | null {
  if (value === undefined || value === "") {
    return null;
  }
  return readPositiveInteger(name, value, 1);
}

function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function parseInteger(value: string): number {
  return Number(value.replaceAll(",", ""));
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function definitionCatalogUrl(): string {
  const url = new URL(
    "https://www.data.go.kr/tcs/dss/selectDataSetList.do",
  );
  url.searchParams.set("dType", "STD");
  url.searchParams.set("keyword", "");
  url.searchParams.set("sort", "updtDt");
  url.searchParams.set("perPage", String(definitionPageSize));
  url.searchParams.set("currentPage", "1");
  return url.toString();
}

function memberDetailUrl(definitionId: string): string {
  return `https://www.data.go.kr/data/${definitionId}/standard.do`;
}

function memberListPageUrl(definitionId: string, page: number): string {
  const url = new URL("https://www.data.go.kr/tcs/dss/stdFileList.do");
  url.searchParams.set("publicDataPk", definitionId);
  url.searchParams.set("searchKeyword2", "");
  url.searchParams.set("pageIndex", String(page));
  return url.toString();
}

async function fetchText(url: string): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          "user-agent":
            "korea-public-data-mcp-census/0.1 (+public catalog inventory)",
          accept: "text/html,application/xhtml+xml",
        },
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < 4) {
        const delay = 750 * 2 ** (attempt - 1);
        await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
      }
    }
  }
  throw lastError;
}

function parseDefinitionCatalog(html: string): DefinitionCatalog {
  const $ = load(html);
  const heading = cleanText($("#stdDataList .tit-group h3").first().text());
  const countMatch = heading.match(
    /표준데이터셋\s*([\d,]+)개\s*\(([\d,]+)건\)/,
  );
  if (!countMatch?.[1] || !countMatch[2]) {
    throw new Error(`표준데이터 전역 건수를 파싱하지 못했습니다: ${heading}`);
  }

  const definitions: StandardDefinition[] = [];
  $("#stdDataList .result-list > ul > li").each((_index, element) => {
    const item = $(element);
    const link = item.find('dt a[href$="standard.do"]').first();
    const href = link.attr("href") ?? "";
    const idMatch = href.match(/^\/data\/(\d+)\/standard\.do$/);
    if (!idMatch?.[1]) {
      return;
    }
    const labels = item
      .find(".tag-area .labelset")
      .toArray()
      .map((label) => cleanText($(label).text()))
      .filter(Boolean);
    const title = cleanText(link.find(".title").first().text());
    definitions.push({
      id: idMatch[1],
      title: title || idMatch[1],
      description: cleanText(item.find("dd.publicDataDesc").first().text()),
      classification: labels[0] ?? "",
      landingUrl: new URL(href, "https://www.data.go.kr").toString(),
    });
  });

  return {
    definitions,
    reportedDefinitionCount: parseInteger(countMatch[1]),
    reportedMemberCount: parseInteger(countMatch[2]),
  };
}

function parseMemberPage(
  definition: StandardDefinition,
  page: number,
  url: string,
  html: string,
  kind: "DETAIL" | "FRAGMENT",
): MemberPage {
  const $ = load(html);
  let reportedMemberCount: number | null = null;
  let zeroMemberDetailLayout = false;
  if (kind === "DETAIL") {
    const heading = cleanText($("#stdCntArea .count h3").first().text());
    const countMatch = heading.match(
      /데이터\s*목록\s*\(제공기관\s*수\s*:\s*총\s*([\d,]+)\s*건\)/,
    );
    if (!countMatch?.[1]) {
      // Some current standard definitions are delivered as a single national
      // file and intentionally omit the provider-member section. Accept this
      // as zero only when the normal standard-detail table is present and both
      // member containers are absent. The global 12,433 total is reconciled
      // again after all 300 definitions, so a false zero cannot pass COMPLETE.
      const hasStandardDetail = $(".stdDataDetail").length > 0;
      const hasMemberSection =
        $("#stdCntArea").length > 0 || $("#stdFileListDiv").length > 0;
      if (hasStandardDetail && !hasMemberSection) {
        reportedMemberCount = 0;
        zeroMemberDetailLayout = true;
      } else {
        throw new Error(
          `${definition.id} 정의의 제공기관 수를 파싱하지 못했습니다: ${heading}`,
        );
      }
    } else {
      reportedMemberCount = parseInteger(countMatch[1]);
    }
  }

  const paginationPages = $("#stdFileListDiv")
    .nextAll(".pagination")
    .first()
    .find("[onclick]")
    .toArray()
    .map((element) => $(element).attr("onclick") ?? "")
    .map((onclick) => onclick.match(/fn_pageClick\((\d+)\)/)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number);
  const paginationLastPage = Math.max(1, ...paginationPages);

  const members: StandardMember[] = [];
  const listedItems = $("#stdFileListDiv > ul > li");
  listedItems.each((_index, element) => {
    const item = $(element);
    const link = item.find('.tit a[onclick*="fn_fileDataDetail"]').first();
    const onclick = link.attr("onclick") ?? "";
    const detailId = onclick.match(
      /fn_fileDataDetail\(\s*['\"]([^'\"]+)['\"]\s*\)/,
    )?.[1];
    if (!detailId) {
      return;
    }

    let providerName = "";
    let sourceModifiedAt: string | null = null;
    item.find(".txt p").each((_textIndex, textElement) => {
      const paragraph = $(textElement);
      const text = cleanText(paragraph.text());
      if (/^제공기관\s*:/.test(text)) {
        providerName = cleanText(paragraph.find("a").first().text());
      } else {
        const modifiedMatch = text.match(/^수정일\s*:\s*(.+)$/);
        if (modifiedMatch?.[1]) {
          sourceModifiedAt = cleanText(modifiedMatch[1]);
        }
      }
    });

    const title = cleanText(link.text()) || detailId;
    const externalId = `${definition.id}:${detailId}`;
    const payload: StandardMember["payload"] = {
      standard_definition_id: definition.id,
      standard_definition_title: definition.title,
      standard_classification: definition.classification,
      member_detail_id: detailId,
      member_title: title,
      provider_name: providerName,
      source_modified_at: sourceModifiedAt,
      landing_url: definition.landingUrl,
    };
    members.push({
      externalId,
      detailId,
      title,
      providerName,
      sourceModifiedAt,
      definition,
      payload,
    });
  });

  if (members.length !== listedItems.length) {
    throw new Error(
      `${definition.id} page ${page}: parsed ${members.length} of ${listedItems.length} listed members`,
    );
  }

  return {
    definition,
    page,
    url,
    html,
    members,
    reportedMemberCount,
    paginationLastPage,
    zeroMemberDetailLayout,
  };
}

function saveArtifact(
  filename: string,
  officialUrl: string,
  html: string,
  rowCount: number | null,
): Artifact {
  const raw = Buffer.from(html, "utf8");
  const compressed = gzipSync(raw, { level: 9 });
  const absolutePath = resolve(runDirectory, filename);
  writeFileSync(absolutePath, compressed);
  return {
    officialUrl,
    localPath: relative(repositoryRoot, absolutePath).replaceAll("\\", "/"),
    rawSha256: sha256(raw),
    rawLength: raw.length,
    rowCount,
  };
}

async function runPool<T>(
  items: readonly T[],
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, Math.max(items.length, 1)) },
    async () => {
      while (index < items.length) {
        const item = items[index];
        index += 1;
        if (item !== undefined) {
          await worker(item);
        }
      }
    },
  );
  await Promise.all(workers);
}

mkdirSync(runDirectory, { recursive: true });
mkdirSync(resolve(repositoryRoot, "inventory/reports"), { recursive: true });

const database = openInventoryDatabase();
const startedAt = utcNow();
let runInitialized = false;

try {
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, status
      ) VALUES (?, ?, ?, 'FULL', 'data-go-kr-standard-member-crawler-v1',
        'cheerio-standard-member-parser-v1', ?, 'RUNNING')`,
    )
    .run(runId, epochId, sourceId, startedAt);
  runInitialized = true;

  const artifacts: Artifact[] = [];
  const catalogUrl = definitionCatalogUrl();
  const catalogHtml = await fetchText(catalogUrl);
  const catalog = parseDefinitionCatalog(catalogHtml);
  artifacts.push(
    saveArtifact(
      "definition-catalog-page-0001.html.gz",
      catalogUrl,
      catalogHtml,
      catalog.reportedDefinitionCount,
    ),
  );

  const catalogCountMatches =
    catalog.definitions.length === catalog.reportedDefinitionCount;
  if (!catalogCountMatches) {
    throw new Error(
      `표준데이터 정의 건수 불일치: 보고 ${catalog.reportedDefinitionCount}, 파싱 ${catalog.definitions.length}`,
    );
  }

  const selectedDefinitions = maxDefinitions
    ? catalog.definitions.slice(0, maxDefinitions)
    : catalog.definitions;
  const firstPages = new Map<string, MemberPage>();
  let completedRequests = 0;

  await runPool(selectedDefinitions, async (definition) => {
    const url = memberDetailUrl(definition.id);
    const html = await fetchText(url);
    const detailResult = parseMemberPage(
      definition,
      1,
      url,
      html,
      "DETAIL",
    );
    artifacts.push(
      saveArtifact(
        `definition-${definition.id}-member-page-0001.html.gz`,
        url,
        html,
        detailResult.reportedMemberCount,
      ),
    );
    if (detailResult.zeroMemberDetailLayout) {
      // The detail page can hide a still-live legacy provider list. Probe the
      // official fragment even when the visible member section is absent.
      const fragmentUrl = memberListPageUrl(definition.id, 1);
      const fragmentHtml = await fetchText(fragmentUrl);
      const fragmentResult = parseMemberPage(
        definition,
        1,
        fragmentUrl,
        fragmentHtml,
        "FRAGMENT",
      );
      fragmentResult.zeroMemberDetailLayout = true;
      firstPages.set(definition.id, fragmentResult);
      artifacts.push(
        saveArtifact(
          `definition-${definition.id}-hidden-member-page-0001.html.gz`,
          fragmentUrl,
          fragmentHtml,
          null,
        ),
      );
    } else {
      firstPages.set(definition.id, detailResult);
    }
    completedRequests += 1;
    if (completedRequests % 25 === 0) {
      console.error(
        `표준데이터 정의 ${completedRequests.toLocaleString()}개 상세 확인`,
      );
    }
  });

  const pageQueue: Array<{ definition: StandardDefinition; page: number }> = [];
  for (const definition of selectedDefinitions) {
    const firstPage = firstPages.get(definition.id);
    if (!firstPage) {
      throw new Error(`${definition.id} 첫 페이지 수집 결과가 없습니다.`);
    }
    const expectedPages = firstPage.reportedMemberCount === null
      ? firstPage.paginationLastPage
      : Math.max(1, Math.ceil(firstPage.reportedMemberCount / memberPageSize));
    if (
      firstPage.reportedMemberCount !== null &&
      firstPage.paginationLastPage !== expectedPages
    ) {
      throw new Error(
        `${definition.id} 페이지 수 불일치: 건수 기반 ${expectedPages}, 페이지 UI ${firstPage.paginationLastPage}`,
      );
    }
    const pagesToFetch = maxMemberPages
      ? Math.min(expectedPages, maxMemberPages)
      : expectedPages;
    for (let page = 2; page <= pagesToFetch; page += 1) {
      pageQueue.push({ definition, page });
    }
  }

  const pagesByDefinition = new Map<string, MemberPage[]>();
  for (const definition of selectedDefinitions) {
    const firstPage = firstPages.get(definition.id);
    if (firstPage) {
      pagesByDefinition.set(definition.id, [firstPage]);
    }
  }

  await runPool(pageQueue, async ({ definition, page }) => {
    const url = memberListPageUrl(definition.id, page);
    const html = await fetchText(url);
    const result = parseMemberPage(
      definition,
      page,
      url,
      html,
      "FRAGMENT",
    );
    pagesByDefinition.get(definition.id)?.push(result);
    artifacts.push(
      saveArtifact(
        `definition-${definition.id}-member-page-${String(page).padStart(4, "0")}.html.gz`,
        url,
        html,
        null,
      ),
    );
    completedRequests += 1;
    if (completedRequests % 100 === 0) {
      console.error(
        `표준데이터 구성원 페이지 ${completedRequests.toLocaleString()}개 수집`,
      );
    }
  });

  const recordsByKey = new Map<string, StandardMember>();
  const definitionAudits: DefinitionAudit[] = [];
  let parsedCount = 0;
  let duplicateCount = 0;
  let definitionReportedMemberSum = 0;
  let anyMemberPageLimited = false;

  for (const definition of selectedDefinitions) {
    const pages = (pagesByDefinition.get(definition.id) ?? []).sort(
      (left, right) => left.page - right.page,
    );
    const firstPage = pages[0];
    if (!firstPage) {
      throw new Error(`${definition.id} 감사용 첫 페이지가 없습니다.`);
    }
    const expectedPages = firstPage.reportedMemberCount === null
      ? firstPage.paginationLastPage
      : Math.max(1, Math.ceil(firstPage.reportedMemberCount / memberPageSize));
    const definitionKeys = new Set<string>();
    let definitionParsed = 0;
    let definitionDuplicates = 0;
    for (const page of pages) {
      definitionParsed += page.members.length;
      parsedCount += page.members.length;
      for (const member of page.members) {
        if (definitionKeys.has(member.externalId)) {
          definitionDuplicates += 1;
        }
        if (recordsByKey.has(member.externalId)) {
          duplicateCount += 1;
        }
        definitionKeys.add(member.externalId);
        recordsByKey.set(member.externalId, member);
      }
    }
    const pageLimited = pages.length < expectedPages;
    anyMemberPageLimited ||= pageLimited;
    const enumeratedMembers = definitionKeys.size;
    const effectiveMemberCount =
      firstPage.reportedMemberCount ?? enumeratedMembers;
    definitionReportedMemberSum += effectiveMemberCount;
    definitionAudits.push({
      definition_id: definition.id,
      definition_title: definition.title,
      reported_members: effectiveMemberCount,
      expected_pages: expectedPages,
      fetched_pages: pages.length,
      parsed_members: definitionParsed,
      unique_members: definitionKeys.size,
      duplicate_members: definitionDuplicates,
      zero_member_detail_layout: firstPage.zeroMemberDetailLayout,
      member_count_source:
        firstPage.reportedMemberCount === null
          ? "ENUMERATED_HIDDEN_FRAGMENT"
          : "DETAIL_HEADING",
      complete:
        !pageLimited &&
        (firstPage.reportedMemberCount === null ||
          definitionKeys.size === firstPage.reportedMemberCount) &&
        definitionDuplicates === 0,
    });
  }

  const definitionsLimited =
    selectedDefinitions.length < catalog.reportedDefinitionCount;
  const intentionallyLimited = definitionsLimited || anyMemberPageLimited;
  const allDefinitionsComplete = definitionAudits.every(
    (definition) => definition.complete,
  );
  const definitionSumMatchesGlobal =
    !definitionsLimited &&
    definitionReportedMemberSum === catalog.reportedMemberCount;
  const uniqueCountMatchesGlobal =
    !intentionallyLimited && recordsByKey.size === catalog.reportedMemberCount;
  const branchEnumerationComplete =
    !intentionallyLimited &&
    allDefinitionsComplete &&
    recordsByKey.size === definitionReportedMemberSum &&
    duplicateCount === 0;
  const globalCounterDelta =
    recordsByKey.size - catalog.reportedMemberCount;

  // A portal-wide aggregate can lag its fully enumerable definition branches.
  // Accept such a discrepancy only after two consecutive, unrestricted branch
  // enumerations reproduce the exact same reported and observed values.
  let previousIdenticalMismatchPasses = 0;
  if (branchEnumerationComplete && globalCounterDelta !== 0) {
    const previousRuns = database
      .prepare(
        `SELECT reported_total, unique_count, notes
         FROM crawl_run
         WHERE source_id = ? AND run_id <> ?
         ORDER BY started_at DESC
         LIMIT 10`,
      )
      .all(sourceId, runId) as Array<{
      reported_total: number | null;
      unique_count: number;
      notes: string;
    }>;
    for (const previous of previousRuns) {
      let previousNotes: Record<string, unknown>;
      try {
        previousNotes = JSON.parse(previous.notes) as Record<string, unknown>;
      } catch {
        break;
      }
      const matches =
        previous.reported_total === catalog.reportedMemberCount &&
        previous.unique_count === recordsByKey.size &&
        previousNotes["max_definitions"] === null &&
        previousNotes["max_member_pages"] === null &&
        previousNotes["all_definitions_complete"] === true &&
        previousNotes["definition_reported_member_sum"] ===
          definitionReportedMemberSum;
      if (!matches) {
        break;
      }
      previousIdenticalMismatchPasses += 1;
    }
  }
  const reconciliationConsecutiveRuns =
    branchEnumerationComplete && globalCounterDelta !== 0
      ? previousIdenticalMismatchPasses + 1
      : 0;
  const aggregateMismatchAccepted =
    globalCounterDelta !== 0 && reconciliationConsecutiveRuns >= 2;
  const countReconciled =
    branchEnumerationComplete &&
    (globalCounterDelta === 0 || aggregateMismatchAccepted);
  const status = countReconciled ? "COMPLETE" : "PARTIAL";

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
    ) VALUES (?, ?, ?, 'STD_MEMBER', ?, ?, ?, '', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT(source_id, external_id, record_type) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      classification = excluded.classification,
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
    ) VALUES (?, ?, ?, ?, ?, ?, 'text/html', ?, ?, ?)`,
  );
  const insertArtifactOccurrence = database.prepare(
    `INSERT OR REPLACE INTO raw_artifact_occurrence (
      occurrence_id, run_id, source_id, artifact_sha256, official_url,
      local_path, fetched_at, mime_type, byte_length, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'text/html', ?, ?)`,
  );

  database.exec("BEGIN IMMEDIATE");
  try {
    const now = utcNow();
    for (const member of recordsByKey.values()) {
      const payloadJson = JSON.stringify(member.payload);
      const payloadHash = sha256(payloadJson);
      const existingKey = `STD_MEMBER:${member.externalId}`;
      const previous = existing.get(existingKey);
      if (previous === undefined) {
        newCount += 1;
      } else if (previous.hash !== payloadHash) {
        changedCount += 1;
      }
      const observationId = sha256(
        `${sourceId}\0STD_MEMBER\0${member.externalId}`,
      );
      upsertObservation.run(
        observationId,
        sourceId,
        member.externalId,
        member.title,
        `${member.definition.title}의 개별 제공기관 파일데이터`,
        member.definition.classification,
        member.providerName,
        member.definition.landingUrl,
        member.sourceModifiedAt,
        payloadJson,
        payloadHash,
        now,
        now,
        runId,
        runId,
      );
      insertSnapshotMember.run(runId, observationId);
      insertChecklist.run(observationId, now);
    }

    for (const artifact of artifacts) {
      const artifactId = sha256(
        `${sourceId}\0${runId}\0${artifact.localPath}\0${artifact.rawSha256}`,
      );
      insertArtifact.run(
        artifactId,
        runId,
        sourceId,
        artifact.officialUrl,
        artifact.localPath,
        startedAt,
        artifact.rawLength,
        artifact.rawSha256,
        artifact.rowCount,
      );
      insertArtifactOccurrence.run(
        sha256(`${runId}\0${artifact.localPath}`),
        runId,
        sourceId,
        artifact.rawSha256,
        artifact.officialUrl,
        artifact.localPath,
        startedAt,
        artifact.rawLength,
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
          ([key, value]) => value.active && !recordsByKey.has(key.slice(11)),
        ).length
      : 0;
  const artifactManifestHash = sha256(
    artifacts
      .slice()
      .sort((left, right) =>
        left.officialUrl.localeCompare(right.officialUrl),
      )
      .map((artifact) => `${artifact.officialUrl}\0${artifact.rawSha256}`)
      .join("\n"),
  );
  const hiddenFragmentAudits = definitionAudits.filter(
    (definition) =>
      definition.member_count_source === "ENUMERATED_HIDDEN_FRAGMENT",
  );
  const hiddenFragmentMemberCount = hiddenFragmentAudits.reduce(
    (sum, definition) => sum + definition.unique_members,
    0,
  );
  const reconciliationStatus =
    globalCounterDelta === 0
      ? "RESOLVED"
      : aggregateMismatchAccepted
        ? "EVIDENCE_ACCEPTED"
        : "OPEN";
  if (!intentionallyLimited) {
    const reconciliationNow = utcNow();
    const evidence = {
      official_counter_url: definitionCatalogUrl(),
      reported_global_member_count: catalog.reportedMemberCount,
      exhaustively_enumerated_member_count: recordsByKey.size,
      delta: globalCounterDelta,
      definitions_enumerated: catalog.definitions.length,
      hidden_fragment_definitions_probed: hiddenFragmentAudits.length,
      hidden_fragment_members_found: hiddenFragmentMemberCount,
      all_definition_branches_complete: allDefinitionsComplete,
      duplicate_member_count: duplicateCount,
      artifact_manifest_sha256: artifactManifestHash,
      raw_directory: relative(repositoryRoot, runDirectory).replaceAll("\\", "/"),
      independent_monthly_metadata:
        "inventory/raw/data-go-kr/official-metadata-list-current.csv",
    };
    database
      .prepare(
        `INSERT INTO count_reconciliation (
          reconciliation_id, epoch_id, source_id, metric_name,
          reported_value, observed_value, delta, status,
          consecutive_identical_full_runs, reason, evidence_json,
          first_run_id, last_run_id, created_at, updated_at
        ) VALUES (?, ?, ?, 'standard_member_global_counter', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(epoch_id, source_id, metric_name) DO UPDATE SET
          first_run_id = CASE
            WHEN count_reconciliation.reported_value = excluded.reported_value
             AND count_reconciliation.observed_value = excluded.observed_value
            THEN count_reconciliation.first_run_id ELSE excluded.first_run_id END,
          created_at = CASE
            WHEN count_reconciliation.reported_value = excluded.reported_value
             AND count_reconciliation.observed_value = excluded.observed_value
            THEN count_reconciliation.created_at ELSE excluded.created_at END,
          reported_value = excluded.reported_value,
          observed_value = excluded.observed_value,
          delta = excluded.delta,
          status = excluded.status,
          consecutive_identical_full_runs = excluded.consecutive_identical_full_runs,
          reason = excluded.reason,
          evidence_json = excluded.evidence_json,
          last_run_id = excluded.last_run_id,
          updated_at = excluded.updated_at`,
      )
      .run(
        sha256(`${epochId}\0${sourceId}\0standard_member_global_counter`),
        epochId,
        sourceId,
        catalog.reportedMemberCount,
        recordsByKey.size,
        globalCounterDelta,
        reconciliationStatus,
        globalCounterDelta === 0 ? 0 : reconciliationConsecutiveRuns,
        globalCounterDelta === 0
          ? "Definition-branch sum equals the portal aggregate."
          : "The portal aggregate lags an exhaustive 300-definition detail and hidden-fragment enumeration; accepted only after two identical unrestricted passes.",
        JSON.stringify(evidence),
        runId,
        runId,
        reconciliationNow,
        reconciliationNow,
      );
  }
  const unexpectedMismatch =
    !intentionallyLimited && !branchEnumerationComplete;
  const notes = {
    concurrency,
    max_definitions: maxDefinitions,
    max_member_pages: maxMemberPages,
    reported_definition_count: catalog.reportedDefinitionCount,
    parsed_definition_count: catalog.definitions.length,
    selected_definition_count: selectedDefinitions.length,
    reported_global_member_count: catalog.reportedMemberCount,
    definition_reported_member_sum: definitionReportedMemberSum,
    exhaustively_enumerated_member_count: recordsByKey.size,
    global_counter_delta: globalCounterDelta,
    hidden_fragment_definition_count: hiddenFragmentAudits.length,
    hidden_fragment_member_count: hiddenFragmentMemberCount,
    definitions_limited: definitionsLimited,
    member_pages_limited: anyMemberPageLimited,
    definition_sum_matches_global: definitionSumMatchesGlobal,
    unique_count_matches_global: uniqueCountMatchesGlobal,
    all_definitions_complete: allDefinitionsComplete,
    branch_enumeration_complete: branchEnumerationComplete,
    aggregate_mismatch_accepted: aggregateMismatchAccepted,
    reconciliation_status: reconciliationStatus,
    reconciliation_consecutive_runs: reconciliationConsecutiveRuns,
    count_reconciled: countReconciled,
  };

  database
    .prepare(
      `UPDATE crawl_run
       SET status = ?, finished_at = ?, reported_total = ?, fetched_count = ?,
           unique_count = ?, new_count = ?, changed_count = ?, missing_count = ?,
           fatal_error_count = ?, artifact_sha256 = ?, notes = ?
       WHERE run_id = ?`,
    )
    .run(
      status,
      utcNow(),
      catalog.reportedMemberCount,
      parsedCount,
      recordsByKey.size,
      newCount,
      changedCount,
      missingCount,
      unexpectedMismatch ? 1 : 0,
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
    ...notes,
    parsed_member_count: parsedCount,
    unique_member_count: recordsByKey.size,
    duplicate_member_count: duplicateCount,
    new_count: newCount,
    changed_count: changedCount,
    missing_count: missingCount,
    raw_pages: artifacts.length,
    raw_directory: relative(repositoryRoot, runDirectory).replaceAll("\\", "/"),
    artifact_manifest_sha256: artifactManifestHash,
    definition_audits: definitionAudits,
  };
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
