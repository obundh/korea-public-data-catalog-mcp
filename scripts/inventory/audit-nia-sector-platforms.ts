import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import {
  compactTimestamp,
  repositoryRoot,
  utcNow,
} from "./db.js";
import {
  canonicalNiaAuditSignature,
  niaPlatformDefinitions,
  parseNfarmDatasetPage,
  parseOneWindowDatasetSearch,
  parseOneWindowPlatformList,
  probeMatchesExpectedPlatform,
  type NiaPlatformDefinition,
  type OneWindowDatasetEnumeration,
} from "./nia-sector-platform-audit-lib.js";
import {
  parseDiscoveryPass,
  sha256,
  type DiscoveryPassInput,
} from "./source-universe-lib.js";

const OFFICIAL_BROCHURE_PAGE =
  "https://www.nia.or.kr/site/nia_kor/ex/bbs/View.do?bcIdx=27287&cbIdx=26537";
const OFFICIAL_BROCHURE_PDF =
  "https://www.nia.or.kr/common/board/Download.do?bcIdx=27287&cbIdx=26537&fileNo=1";
const OFFICIAL_ONE_WINDOW_RELEASE =
  "https://www.nia.or.kr/site/nia_kor/ex/bbs/View.do?bcIdx=28579&cbIdx=90549";
const OFFICIAL_CATALOG_GUIDE_PAGE =
  "https://www.nia.or.kr/site/nia_kor/ex/bbs/View.do?bcIdx=28715&cbIdx=26537&parentSeq=28715";
const OFFICIAL_CATALOG_GUIDE_PDF =
  "https://www.nia.or.kr/common/board/Download.do?bcIdx=28715&cbIdx=26537&fileNo=1";
const ONE_WINDOW_ORIGIN = "https://www.data1window.kr";
const ONE_WINDOW_HOME = `${ONE_WINDOW_ORIGIN}/`;
const ONE_WINDOW_COMMON_SCRIPT = `${ONE_WINDOW_ORIGIN}/js/comm/common-script.js`;
const ONE_WINDOW_PLATFORM_LIST =
  `${ONE_WINDOW_ORIGIN}/vrest/api/v1/resource/platform/list`;
const ONE_WINDOW_FILE_COUNT =
  `${ONE_WINDOW_ORIGIN}/vrest/api/v1/resource/gds/getGdsCount?srvcTypeCd=01`;
const ONE_WINDOW_API_COUNT =
  `${ONE_WINDOW_ORIGIN}/vrest/api/v1/resource/gds/getGdsCount?srvcTypeCd=02`;
const ONE_WINDOW_SEARCH =
  `${ONE_WINDOW_ORIGIN}/vsearch/vector_dataset_index*/_search`;
const ONE_WINDOW_PIT =
  `${ONE_WINDOW_ORIGIN}/vsearch/vector_dataset_index/_pit?keep_alive=1m`;
const ONE_WINDOW_PIT_SEARCH = `${ONE_WINDOW_ORIGIN}/vsearch/_search`;
const NFARM_DATASET_API =
  "https://www-api.n-farm.kr/data-sets/filter-datasets";
const KNOWN_BROCHURE = resolve(
  repositoryRoot,
  "inventory/raw/source-discovery/official-nia-bigdata-platform-taxonomy",
  "nia-bigdata-platform-taxonomy-2024-full-20260718-pass2",
  "nia-2024-brochure.pdf",
);

interface FetchResult {
  requestedUrl: string;
  finalUrl: string;
  status: number;
  mimeType: string;
  fetchedAt: string;
  body: Buffer;
}

interface ProbeSummary {
  requested_url: string;
  final_url: string | null;
  status: number | null;
  mime_type: string | null;
  fetched_at: string;
  byte_length: number | null;
  sha256: string | null;
  expected_marker_match: boolean;
  error: string | null;
  raw_path: string | null;
}

interface PlatformAuditRow {
  id: string;
  name: string;
  owner: string;
  brochure_page: number;
  owner_evidence_tokens: string[];
  owner_evidence_reconciled: boolean;
  decision: NiaPlatformDefinition["decision"];
  historic_url: string;
  current_url: string | null;
  aliases: string[];
  catalog_url: string | null;
  api_url: string | null;
  authentication: string;
  blocker: string | null;
  evidence_urls: string[];
  one_window: {
    platform_name: string | null;
    listing_name: string | null;
    listed: boolean;
    listed_platform_id: string | null;
    listed_homepage: string | null;
    listed_owner: string | null;
    reported_total: number | null;
    enumerated_rows: number | null;
    unique_dataset_ids: number | null;
    count_delta: number | null;
    duplicate_dataset_ids: string[];
    dataset_id_sha256: string | null;
    type_counts: Record<string, number>;
    manifest_path: string | null;
  };
  direct_enumeration: {
    status: "EXACT" | "BLOCKED";
    official_url: string | null;
    reported_total: number | null;
    enumerated_rows: number | null;
    unique_ids: number | null;
    count_delta: number | null;
    duplicate_ids: string[];
    id_sha256: string | null;
    delta_vs_one_window: number | null;
    manifest_path: string | null;
    blocker: string | null;
  };
  probes: ProbeSummary[];
}

interface OneWindowOverallEnumeration {
  reportedTotal: number;
  rows: Array<{
    elasticId: string;
    datasetId: string;
    platformName: string | null;
    type: string | null;
  }>;
  uniqueDatasetIds: number;
  countDelta: number;
  duplicateDatasetIds: string[];
  datasetIdSha256: string;
  platformCounts: Record<string, number>;
  typeCounts: Record<string, number>;
  manifestPath: string;
  pagePaths: string[];
  pitPath: string;
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const startedAt = utcNow();
const passId =
  process.env.SOURCE_DISCOVERY_PASS_ID ??
  `nia-sector-platform-current-audit-${compactTimestamp()}`;
const timeoutMs = positiveIntegerEnv("NIA_SECTOR_TIMEOUT_MS", 25_000);
const probeConcurrency = positiveIntegerEnv("NIA_SECTOR_CONCURRENCY", 5);
const maxOneWindowRows = positiveIntegerEnv("NIA_SECTOR_MAX_ONE_WINDOW_ROWS", 10_000);

const rawDirectory = resolve(
  repositoryRoot,
  "inventory/raw/source-discovery/official-nia-sector-platform-current-audit",
  passId,
);
const snapshotDirectory = resolve(
  repositoryRoot,
  "inventory/discovery/nia-sector-platform-audits",
);
const proposalsDirectory = resolve(repositoryRoot, "inventory/discovery/proposals");
const passesDirectory = resolve(repositoryRoot, "inventory/discovery/passes");
const reportsDirectory = resolve(repositoryRoot, "inventory/reports");
for (const directory of [
  rawDirectory,
  snapshotDirectory,
  proposalsDirectory,
  passesDirectory,
  reportsDirectory,
]) {
  mkdirSync(directory, { recursive: true });
}

function relativePath(path: string): string {
  return relative(repositoryRoot, path).replaceAll("\\", "/");
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = "cause" in error ? (error as Error & { cause?: unknown }).cause : null;
    return cause ? `${error.name}: ${error.message}; cause=${String(cause)}` : `${error.name}: ${error.message}`;
  }
  return String(error);
}

async function fetchBuffer(
  url: string,
  options: RequestInit = {},
  retries = 2,
): Promise<FetchResult> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        ...options,
        redirect: "follow",
        signal: controller.signal,
        headers: {
          "user-agent":
            "korea-public-data-census/0.1 (+NIA sector platform official audit)",
          accept: "text/html,application/json,application/pdf,*/*;q=0.5",
          ...(options.headers ?? {}),
        },
      });
      const body = Buffer.from(await response.arrayBuffer());
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} from ${url}`);
      }
      return {
        requestedUrl: url,
        finalUrl: response.url,
        status: response.status,
        mimeType: response.headers.get("content-type") ?? "application/octet-stream",
        fetchedAt: utcNow(),
        body,
      };
    } catch (error) {
      lastError = error;
      if (attempt <= retries) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 400 * attempt));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

function saveFetch(fetchResult: FetchResult, filename: string): string {
  const path = resolve(rawDirectory, filename);
  writeFileSync(path, fetchResult.body);
  return path;
}

function parseJsonBuffer(value: Buffer, label: string): unknown {
  try {
    return JSON.parse(value.toString("utf8")) as unknown;
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${errorText(error)}`);
  }
}

function parseCountResponse(value: unknown, label: string): number {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} count response must be an object`);
  }
  const count = Number((value as Record<string, unknown>).result);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(`${label} count is invalid`);
  }
  return count;
}

function extractBrochurePages(pdfPath: string): Record<string, string> {
  const operation = spawnSync(
    "python",
    [
      "-c",
      [
        "from pypdf import PdfReader",
        "import json, sys",
        "p=PdfReader(sys.argv[1])",
        "print(json.dumps({str(i+1):(page.extract_text() or '') for i,page in enumerate(p.pages)}, ensure_ascii=False))",
      ].join("; "),
      pdfPath,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      maxBuffer: 50 * 1024 * 1024,
    },
  );
  if (operation.status !== 0) {
    throw new Error(`Failed to extract NIA brochure: ${operation.stderr}`);
  }
  return JSON.parse(operation.stdout) as Record<string, string>;
}

async function mapConcurrent<T, R>(
  values: T[],
  concurrency: number,
  operation: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const output = new Array<R>(values.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, Math.max(values.length, 1)) },
    async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= values.length) return;
        output[index] = await operation(values[index]!, index);
      }
    },
  );
  await Promise.all(workers);
  return output;
}

async function enumerateOneWindowOverall(): Promise<OneWindowOverallEnumeration> {
  const pitFetch = await fetchBuffer(ONE_WINDOW_PIT, { method: "POST" }, 1);
  const pitPath = saveFetch(pitFetch, "one-window-search-pit.json");
  const pitJson = parseJsonBuffer(pitFetch.body, "One-window PIT") as Record<
    string,
    unknown
  >;
  let pitId = String(pitJson.id ?? "").trim();
  if (!pitId) throw new Error("One-window PIT response lacks id");

  const rows: OneWindowOverallEnumeration["rows"] = [];
  const pagePaths: string[] = [];
  let reportedTotal: number | null = null;
  let searchAfter: unknown[] | null = null;
  for (let page = 1; page <= 100; page += 1) {
    const query: Record<string, unknown> = {
      size: maxOneWindowRows,
      track_total_hits: true,
      _source: ["dataset_id", "plaform_name", "type"],
      sort: [{ _shard_doc: "asc" }],
      pit: { id: pitId, keep_alive: "1m" },
    };
    if (searchAfter !== null) query.search_after = searchAfter;
    const pageFetch = await fetchBuffer(
      ONE_WINDOW_PIT_SEARCH,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(query),
      },
      2,
    );
    const pagePath = resolve(
      rawDirectory,
      `one-window-overall-page-${String(page).padStart(3, "0")}.json.gz`,
    );
    writeFileSync(pagePath, gzipSync(pageFetch.body, { level: 9 }));
    pagePaths.push(relativePath(pagePath));
    const value = parseJsonBuffer(
      pageFetch.body,
      `One-window PIT page ${page}`,
    ) as Record<string, any>;
    const pageTotal = Number(value.hits?.total?.value);
    const relation = String(value.hits?.total?.relation ?? "");
    if (!Number.isSafeInteger(pageTotal) || relation !== "eq") {
      throw new Error(`One-window PIT page ${page} lacks exact total`);
    }
    if (reportedTotal === null) reportedTotal = pageTotal;
    if (reportedTotal !== pageTotal) {
      throw new Error(
        `One-window PIT total changed within snapshot: ${reportedTotal} -> ${pageTotal}`,
      );
    }
    const hits = value.hits?.hits;
    if (!Array.isArray(hits)) {
      throw new Error(`One-window PIT page ${page} lacks hits array`);
    }
    for (const [index, raw] of hits.entries()) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`One-window PIT page ${page} hit ${index} is invalid`);
      }
      const hit = raw as Record<string, any>;
      const source = hit._source;
      const elasticId = String(hit._id ?? "").trim();
      const datasetId = String(source?.dataset_id ?? "").trim();
      if (!elasticId || !datasetId) {
        throw new Error(
          `One-window PIT page ${page} hit ${index} lacks elastic/dataset ID`,
        );
      }
      rows.push({
        elasticId,
        datasetId,
        platformName:
          typeof source?.plaform_name === "string" && source.plaform_name.trim()
            ? source.plaform_name.trim()
            : null,
        type:
          typeof source?.type === "string" && source.type.trim()
            ? source.type.trim()
            : null,
      });
    }
    const refreshedPitId = String(value.pit_id ?? "").trim();
    if (refreshedPitId) pitId = refreshedPitId;
    if (hits.length === 0 || rows.length >= pageTotal) break;
    const lastSort = hits[hits.length - 1]?.sort;
    if (!Array.isArray(lastSort) || lastSort.length === 0) {
      throw new Error(`One-window PIT page ${page} lacks search_after sort`);
    }
    searchAfter = lastSort;
  }
  if (reportedTotal === null) {
    throw new Error("One-window PIT enumeration returned no total");
  }
  const datasetCounts = new Map<string, number>();
  const platformCounts = new Map<string, number>();
  const typeCounts = new Map<string, number>();
  for (const row of rows) {
    datasetCounts.set(row.datasetId, (datasetCounts.get(row.datasetId) ?? 0) + 1);
    const platformName = row.platformName ?? "(missing)";
    platformCounts.set(
      platformName,
      (platformCounts.get(platformName) ?? 0) + 1,
    );
    const type = row.type ?? "(missing)";
    typeCounts.set(type, (typeCounts.get(type) ?? 0) + 1);
  }
  const duplicateDatasetIds = [...datasetCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id)
    .sort((left, right) => left.localeCompare(right, "en", { numeric: true }));
  const ids = [...datasetCounts.keys()].sort((left, right) =>
    left.localeCompare(right, "en", { numeric: true }),
  );
  const manifest = {
    official_pit_url: ONE_WINDOW_PIT,
    official_search_url: ONE_WINDOW_PIT_SEARCH,
    pit_expiry_note:
      "Proxy does not allow DELETE /_pit; keep_alive=1m makes the server-side snapshot expire automatically.",
    reported_total: reportedTotal,
    enumerated_rows: rows.length,
    count_delta: rows.length - reportedTotal,
    unique_dataset_ids: ids.length,
    duplicate_dataset_ids: duplicateDatasetIds,
    dataset_id_sha256: sha256(ids.join("\n")),
    platform_counts: Object.fromEntries(
      [...platformCounts.entries()].sort(([left], [right]) =>
        left.localeCompare(right, "ko"),
      ),
    ),
    type_counts: Object.fromEntries(
      [...typeCounts.entries()].sort(([left], [right]) => left.localeCompare(right, "ko")),
    ),
    rows,
  };
  const manifestPath = resolve(rawDirectory, "one-window-overall-manifest.json.gz");
  writeFileSync(
    manifestPath,
    gzipSync(Buffer.from(JSON.stringify(manifest)), { level: 9 }),
  );
  return {
    reportedTotal,
    rows,
    uniqueDatasetIds: ids.length,
    countDelta: rows.length - reportedTotal,
    duplicateDatasetIds,
    datasetIdSha256: sha256(ids.join("\n")),
    platformCounts: manifest.platform_counts,
    typeCounts: manifest.type_counts,
    manifestPath,
    pagePaths,
    pitPath,
  };
}

function safeFilename(value: string): string {
  return value
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

async function probeUrl(
  platform: NiaPlatformDefinition,
  url: string,
  index: number,
): Promise<ProbeSummary> {
  const fetchedAt = utcNow();
  try {
    const result = await fetchBuffer(url, {}, 0);
    const extension = result.mimeType.includes("json") ? "json" : "html";
    const path = resolve(
      rawDirectory,
      "probes",
      `${platform.id}-${index + 1}-${safeFilename(url)}.${extension}`,
    );
    mkdirSync(resolve(rawDirectory, "probes"), { recursive: true });
    writeFileSync(path, result.body);
    return {
      requested_url: url,
      final_url: result.finalUrl,
      status: result.status,
      mime_type: result.mimeType,
      fetched_at: result.fetchedAt,
      byte_length: result.body.byteLength,
      sha256: sha256(result.body),
      expected_marker_match: probeMatchesExpectedPlatform(
        result.body.toString("utf8"),
        platform.expectedMarkers,
      ),
      error: null,
      raw_path: relativePath(path),
    };
  } catch (error) {
    return {
      requested_url: url,
      final_url: null,
      status: null,
      mime_type: null,
      fetched_at: fetchedAt,
      byte_length: null,
      sha256: null,
      expected_marker_match: false,
      error: errorText(error),
      raw_path: null,
    };
  }
}

const [
  brochurePageFetch,
  oneWindowReleaseFetch,
  catalogGuidePageFetch,
  catalogGuidePdfFetch,
  oneWindowHomeFetch,
  oneWindowCommonScriptFetch,
  oneWindowPlatformFetch,
  oneWindowFileCountFetch,
  oneWindowApiCountFetch,
] = await Promise.all([
  fetchBuffer(OFFICIAL_BROCHURE_PAGE),
  fetchBuffer(OFFICIAL_ONE_WINDOW_RELEASE),
  fetchBuffer(OFFICIAL_CATALOG_GUIDE_PAGE),
  fetchBuffer(OFFICIAL_CATALOG_GUIDE_PDF),
  fetchBuffer(ONE_WINDOW_HOME),
  fetchBuffer(ONE_WINDOW_COMMON_SCRIPT),
  fetchBuffer(ONE_WINDOW_PLATFORM_LIST),
  fetchBuffer(ONE_WINDOW_FILE_COUNT),
  fetchBuffer(ONE_WINDOW_API_COUNT),
]);

const brochurePagePath = saveFetch(brochurePageFetch, "nia-2024-brochure-page.html");
const oneWindowReleasePath = saveFetch(
  oneWindowReleaseFetch,
  "nia-2025-one-window-release.html",
);
const catalogGuidePagePath = saveFetch(
  catalogGuidePageFetch,
  "nia-catalog-standard-guide-page.html",
);
const catalogGuidePdfPath = saveFetch(
  catalogGuidePdfFetch,
  "nia-data-catalog-standard-guide-v1.pdf",
);
const oneWindowHomePath = saveFetch(oneWindowHomeFetch, "one-window-home.html");
const oneWindowCommonScriptPath = saveFetch(
  oneWindowCommonScriptFetch,
  "one-window-common-script.js",
);
const oneWindowPlatformPath = saveFetch(
  oneWindowPlatformFetch,
  "one-window-platform-list.json",
);
const oneWindowFileCountPath = saveFetch(
  oneWindowFileCountFetch,
  "one-window-file-count.json",
);
const oneWindowApiCountPath = saveFetch(
  oneWindowApiCountFetch,
  "one-window-api-count.json",
);

if (!catalogGuidePdfFetch.body.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
  throw new Error("NIA data-catalog standard guide is not a PDF");
}
const releaseText = oneWindowReleaseFetch.body.toString("utf8");
if (!releaseText.includes("data1window.kr") || !releaseText.includes("17개 분야별")) {
  throw new Error("NIA 2025 release no longer contains One-window/17-sector evidence");
}
const commonScriptText = oneWindowCommonScriptFetch.body.toString("utf8");
for (const required of [
  'const setUrl = window.location.origin + "/vrest"',
  'const setSearchUrl = window.location.origin + "/vsearch"',
  'const searchIndexName = "vector_dataset_index*"',
]) {
  if (!commonScriptText.includes(required)) {
    throw new Error(`One-window common script lost required endpoint evidence: ${required}`);
  }
}

const brochurePdfPath = resolve(rawDirectory, "nia-2024-brochure.pdf");
if (process.env.NIA_SECTOR_REFRESH_PDF === "1" || !existsSync(KNOWN_BROCHURE)) {
  const brochurePdfFetch = await fetchBuffer(OFFICIAL_BROCHURE_PDF, {}, 1);
  if (!brochurePdfFetch.body.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    throw new Error("NIA 2024 brochure attachment is not a PDF");
  }
  writeFileSync(brochurePdfPath, brochurePdfFetch.body);
} else {
  copyFileSync(KNOWN_BROCHURE, brochurePdfPath);
}
const brochurePdf = readFileSync(brochurePdfPath);
const brochurePages = extractBrochurePages(brochurePdfPath);
const brochureTextPath = resolve(rawDirectory, "nia-2024-brochure-pages.json");
writeFileSync(brochureTextPath, `${JSON.stringify(brochurePages, null, 2)}\n`, "utf8");
const page84 = brochurePages["84"] ?? "";
const expectedHistoricHosts = niaPlatformDefinitions
  .map((platform) => new URL(platform.historicUrl).hostname.replace(/^www\./, ""))
  .sort();
const page84Hosts = [
  ...new Set(
    [...page84.matchAll(/(?:www\.)?((?:bigdata-[a-z0-9]+|n-farm)\.kr)/gi)].map(
      (match) => match[1]!.toLowerCase(),
    ),
  ),
].sort();
const missingPage84Hosts = expectedHistoricHosts.filter(
  (hostname) => !page84Hosts.includes(hostname),
);
const unexpectedPage84Hosts = page84Hosts.filter(
  (hostname) => !expectedHistoricHosts.includes(hostname),
);
if (missingPage84Hosts.length > 0 || unexpectedPage84Hosts.length > 0) {
  throw new Error(
    `NIA page-84 host mismatch: missing=${missingPage84Hosts.join(",")}; unexpected=${unexpectedPage84Hosts.join(",")}`,
  );
}

const oneWindowPlatformList = parseOneWindowPlatformList(
  parseJsonBuffer(oneWindowPlatformFetch.body, "One-window platform list"),
);
const fileCount = parseCountResponse(
  parseJsonBuffer(oneWindowFileCountFetch.body, "One-window file count"),
  "file",
);
const apiCount = parseCountResponse(
  parseJsonBuffer(oneWindowApiCountFetch.body, "One-window API count"),
  "API",
);
const overallSearchFetch = await fetchBuffer(ONE_WINDOW_SEARCH, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ query: { match_all: {} }, track_total_hits: true, size: 0 }),
});
const overallSearchPath = saveFetch(
  overallSearchFetch,
  "one-window-overall-search-count.json",
);
const overallSearchJson = parseJsonBuffer(
  overallSearchFetch.body,
  "One-window overall search",
) as Record<string, any>;
const overallSearchCount = Number(overallSearchJson.hits?.total?.value);
const overallSearchRelation = String(overallSearchJson.hits?.total?.relation ?? "");
if (!Number.isSafeInteger(overallSearchCount) || overallSearchRelation !== "eq") {
  throw new Error("One-window overall search count is not exact");
}
const overallEnumeration = await enumerateOneWindowOverall();
if (
  overallEnumeration.reportedTotal !== overallSearchCount ||
  overallEnumeration.countDelta !== 0 ||
  overallEnumeration.duplicateDatasetIds.length !== 0
) {
  throw new Error(
    `One-window full ID enumeration mismatch: count=${overallSearchCount}/${overallEnumeration.reportedTotal}/${overallEnumeration.rows.length}; duplicates=${overallEnumeration.duplicateDatasetIds.length}`,
  );
}

const nfarmQuery = { page: 1, size: 10_000, sortBy: "", dataSetNames: [] };
const nfarmFetch = await fetchBuffer(NFARM_DATASET_API, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(nfarmQuery),
});
const nfarmPath = saveFetch(nfarmFetch, "n-farm-direct-dataset-manifest.json");
const nfarmEnumeration = parseNfarmDatasetPage(
  parseJsonBuffer(nfarmFetch.body, "N-farm direct dataset catalog"),
);
if (
  nfarmEnumeration.reportedPages > 1 ||
  nfarmEnumeration.countDelta !== 0 ||
  nfarmEnumeration.duplicateDatasetIds.length !== 0
) {
  throw new Error(
    `N-farm direct enumeration mismatch: pages=${nfarmEnumeration.reportedPages}; delta=${nfarmEnumeration.countDelta}; duplicates=${nfarmEnumeration.duplicateDatasetIds.length}`,
  );
}

const platformListByName = new Map(
  oneWindowPlatformList.rows.map((row) => [row.name, row]),
);
const datasetEnumerationByPlatformId = new Map<
  string,
  OneWindowDatasetEnumeration
>();
const datasetManifestPathByPlatformId = new Map<string, string>();

await mapConcurrent(
  niaPlatformDefinitions.filter(
    (platform) => platform.oneWindowPlatformName !== null,
  ),
  Math.min(probeConcurrency, 4),
  async (platform) => {
    const platformName = platform.oneWindowPlatformName!;
    const query = {
      query: { term: { "plaform_name.keyword": platformName } },
      track_total_hits: true,
      size: maxOneWindowRows,
      _source: [
        "dataset_id",
        "plaform_name",
        "title",
        "type",
        "modified",
        "crtr_gds_no",
      ],
    };
    const fetchResult = await fetchBuffer(ONE_WINDOW_SEARCH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(query),
    });
    const parsed = parseOneWindowDatasetSearch(
      parseJsonBuffer(fetchResult.body, `${platform.id} One-window datasets`),
      platformName,
    );
    if (parsed.reportedTotal > maxOneWindowRows) {
      throw new Error(
        `${platform.id} has ${parsed.reportedTotal} rows, above configured exact-enumeration limit ${maxOneWindowRows}`,
      );
    }
    const manifestPath = resolve(
      rawDirectory,
      `one-window-${platform.id}-datasets.json`,
    );
    writeFileSync(
      manifestPath,
      `${JSON.stringify(
        {
          official_url: ONE_WINDOW_SEARCH,
          query,
          reported_total: parsed.reportedTotal,
          count_delta: parsed.countDelta,
          unique_dataset_ids: parsed.uniqueDatasetIds,
          duplicate_dataset_ids: parsed.duplicateDatasetIds,
          dataset_id_sha256: parsed.datasetIdSha256,
          rows: parsed.rows,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    datasetEnumerationByPlatformId.set(platform.id, parsed);
    datasetManifestPathByPlatformId.set(platform.id, manifestPath);
  },
);

const sectorVsOverallCounts = niaPlatformDefinitions
  .filter((platform) => platform.oneWindowPlatformName !== null)
  .map((platform) => {
    const sectorCount =
      datasetEnumerationByPlatformId.get(platform.id)?.reportedTotal ?? 0;
    const overallCount =
      overallEnumeration.platformCounts[platform.oneWindowPlatformName!] ?? 0;
    return {
      platform_id: platform.id,
      platform_name: platform.oneWindowPlatformName!,
      sector_query_count: sectorCount,
      overall_pit_count: overallCount,
      delta: sectorCount - overallCount,
    };
  });
const sectorOverallMismatches = sectorVsOverallCounts.filter(
  (item) => item.delta !== 0,
);
if (sectorOverallMismatches.length > 0) {
  throw new Error(
    `One-window sector/overall PIT count mismatch: ${JSON.stringify(sectorOverallMismatches)}`,
  );
}

const probesByPlatform = new Map<string, ProbeSummary[]>();
await mapConcurrent(
  niaPlatformDefinitions,
  probeConcurrency,
  async (platform) => {
    const probes = await mapConcurrent(platform.aliases, 2, (url, index) =>
      probeUrl(platform, url, index),
    );
    probesByPlatform.set(platform.id, probes);
  },
);

const platformRows: PlatformAuditRow[] = niaPlatformDefinitions.map(
  (platform) => {
    const pageWindow = [
      brochurePages[String(platform.brochurePage)] ?? "",
      brochurePages[String(platform.brochurePage + 1)] ?? "",
      brochurePages[String(platform.brochurePage + 2)] ?? "",
    ].join("\n");
    const ownerEvidenceReconciled = platform.ownerEvidenceTokens.every((token) =>
      pageWindow.includes(token),
    );
    const listingName =
      platform.oneWindowListingName ?? platform.oneWindowPlatformName;
    const listed = listingName
      ? platformListByName.get(listingName) ?? null
      : null;
    const sectorEnumeration =
      datasetEnumerationByPlatformId.get(platform.id) ?? null;
    const isIntegratedMap = platform.id === "integrated-map";
    const reportedTotal = isIntegratedMap
      ? overallEnumeration.reportedTotal
      : sectorEnumeration?.reportedTotal ?? null;
    const enumeratedRows = isIntegratedMap
      ? overallEnumeration.rows.length
      : sectorEnumeration?.rows.length ?? null;
    const uniqueDatasetIds = isIntegratedMap
      ? overallEnumeration.uniqueDatasetIds
      : sectorEnumeration?.uniqueDatasetIds ?? null;
    const countDelta = isIntegratedMap
      ? overallEnumeration.countDelta
      : sectorEnumeration?.countDelta ?? null;
    const duplicateDatasetIds = isIntegratedMap
      ? overallEnumeration.duplicateDatasetIds
      : sectorEnumeration?.duplicateDatasetIds ?? [];
    const datasetIdSha256 = isIntegratedMap
      ? overallEnumeration.datasetIdSha256
      : sectorEnumeration?.datasetIdSha256 ?? null;
    const manifestPath = isIntegratedMap
      ? overallEnumeration.manifestPath
      : datasetManifestPathByPlatformId.get(platform.id) ?? null;
    const typeCounts = isIntegratedMap
      ? overallEnumeration.typeCounts
      : Object.fromEntries(
          [...
            (sectorEnumeration?.rows.reduce((counts, row) => {
              const type = row.type ?? "(missing)";
              counts.set(type, (counts.get(type) ?? 0) + 1);
              return counts;
            }, new Map<string, number>()) ?? new Map<string, number>()),
          ].sort(([left], [right]) => left.localeCompare(right, "ko")),
        );
    const directEnumeration = isIntegratedMap
      ? {
          status: "EXACT" as const,
          official_url: ONE_WINDOW_PIT_SEARCH,
          reported_total: overallEnumeration.reportedTotal,
          enumerated_rows: overallEnumeration.rows.length,
          unique_ids: overallEnumeration.uniqueDatasetIds,
          count_delta: overallEnumeration.countDelta,
          duplicate_ids: overallEnumeration.duplicateDatasetIds,
          id_sha256: overallEnumeration.datasetIdSha256,
          delta_vs_one_window: 0,
          manifest_path: relativePath(overallEnumeration.manifestPath),
          blocker: null,
        }
      : platform.id === "smartfarm"
        ? {
            status: "EXACT" as const,
            official_url: NFARM_DATASET_API,
            reported_total: nfarmEnumeration.reportedTotal,
            enumerated_rows: nfarmEnumeration.rows.length,
            unique_ids: nfarmEnumeration.uniqueDatasetIds,
            count_delta: nfarmEnumeration.countDelta,
            duplicate_ids: nfarmEnumeration.duplicateDatasetIds,
            id_sha256: nfarmEnumeration.datasetIdSha256,
            delta_vs_one_window:
              nfarmEnumeration.reportedTotal - (reportedTotal ?? 0),
            manifest_path: relativePath(nfarmPath),
            blocker: null,
          }
        : {
            status: "BLOCKED" as const,
            official_url: platform.catalogUrl,
            reported_total: null,
            enumerated_rows: null,
            unique_ids: null,
            count_delta: null,
            duplicate_ids: [],
            id_sha256: null,
            delta_vs_one_window: null,
            manifest_path: null,
            blocker: platform.blocker,
          };
    return {
      id: platform.id,
      name: platform.name,
      owner: platform.owner,
      brochure_page: platform.brochurePage,
      owner_evidence_tokens: platform.ownerEvidenceTokens,
      owner_evidence_reconciled: ownerEvidenceReconciled,
      decision: platform.decision,
      historic_url: platform.historicUrl,
      current_url: platform.currentUrl,
      aliases: platform.aliases,
      catalog_url: platform.catalogUrl,
      api_url: platform.apiUrl,
      authentication: platform.authentication,
      blocker: platform.blocker,
      evidence_urls: platform.evidenceUrls,
      one_window: {
        platform_name: platform.oneWindowPlatformName,
        listing_name: listingName,
        listed: listed !== null,
        listed_platform_id: listed?.platformId ?? null,
        listed_homepage: listed?.homepage ?? null,
        listed_owner: listed?.owner ?? null,
        reported_total: reportedTotal,
        enumerated_rows: enumeratedRows,
        unique_dataset_ids: uniqueDatasetIds,
        count_delta: countDelta,
        duplicate_dataset_ids: duplicateDatasetIds,
        dataset_id_sha256: datasetIdSha256,
        type_counts: typeCounts,
        manifest_path: manifestPath ? relativePath(manifestPath) : null,
      },
      direct_enumeration: directEnumeration,
      probes: probesByPlatform.get(platform.id) ?? [],
    };
  },
);

const unreconciledOwners = platformRows
  .filter((platform) => !platform.owner_evidence_reconciled)
  .map((platform) => platform.id);
if (unreconciledOwners.length > 0) {
  throw new Error(
    `Brochure owner evidence reconciliation failed: ${unreconciledOwners.join(", ")}`,
  );
}

const auditSignature = canonicalNiaAuditSignature(
  platformRows.map((platform) => ({
    id: platform.id,
    decision: platform.decision,
    currentUrl: platform.current_url,
    aliases: platform.aliases,
    oneWindowReportedTotal: platform.one_window.reported_total,
    oneWindowDatasetIdSha256: platform.one_window.dataset_id_sha256,
  })),
);
const finishedAt = utcNow();
const directActive = platformRows.filter((platform) =>
  platform.probes.some(
    (probe) => probe.status === 200 && probe.expected_marker_match,
  ),
).length;
const exactEnumerations = platformRows.filter(
  (platform) =>
    platform.one_window.reported_total !== null &&
    platform.one_window.count_delta === 0 &&
    platform.one_window.duplicate_dataset_ids.length === 0,
).length;
const exactDirectEnumerations = platformRows.filter(
  (platform) => platform.direct_enumeration.status === "EXACT",
).length;
const zeroMetadataPlatforms = platformRows
  .filter(
    (platform) =>
      platform.id !== "integrated-map" &&
      platform.one_window.reported_total === 0,
  )
  .map((platform) => platform.id);
const sectorMetadataCount = sectorVsOverallCounts.reduce(
  (sum, item) => sum + item.sector_query_count,
  0,
);

const snapshot = {
  version: "nia-sector-platform-current-audit-v1",
  pass_id: passId,
  epoch_id: epochId,
  started_at: startedAt,
  finished_at: finishedAt,
  bounded_universe: {
    integrated_map: 1,
    sector_platforms: 21,
    total: platformRows.length,
    brochure_page_84_hosts: page84Hosts,
    missing_page_84_hosts: missingPage84Hosts,
    unexpected_page_84_hosts: unexpectedPage84Hosts,
  },
  one_window: {
    official_home: ONE_WINDOW_HOME,
    platform_list_url: ONE_WINDOW_PLATFORM_LIST,
    search_url: ONE_WINDOW_SEARCH,
    reported_platforms: oneWindowPlatformList.reportedTotal,
    file_product_count: fileCount,
    api_product_count: apiCount,
    product_count_sum: fileCount + apiCount,
    search_index_count: overallSearchCount,
    search_index_relation: overallSearchRelation,
    search_index_enumerated_rows: overallEnumeration.rows.length,
    search_index_unique_dataset_ids: overallEnumeration.uniqueDatasetIds,
    search_index_count_delta: overallEnumeration.countDelta,
    search_index_duplicate_dataset_ids:
      overallEnumeration.duplicateDatasetIds,
    search_index_dataset_id_sha256: overallEnumeration.datasetIdSha256,
    search_index_manifest_path: relativePath(overallEnumeration.manifestPath),
    search_index_page_paths: overallEnumeration.pagePaths,
    search_index_pit_path: relativePath(overallEnumeration.pitPath),
    search_minus_product_count: overallSearchCount - (fileCount + apiCount),
    sector_metadata_count: sectorMetadataCount,
    platform_list_path: relativePath(oneWindowPlatformPath),
    overall_search_count_path: relativePath(overallSearchPath),
  },
  reconciliation: {
    owner_evidence_failures: unreconciledOwners,
    exact_one_window_enumerations: exactEnumerations,
    exact_direct_enumerations: exactDirectEnumerations,
    sector_vs_overall_counts: sectorVsOverallCounts,
    sector_vs_overall_mismatches: sectorOverallMismatches,
    zero_metadata_platforms: zeroMetadataPlatforms,
    direct_expected_marker_active: directActive,
    all_platforms_audited: platformRows.length === 22,
    signature_sha256: auditSignature,
  },
  platforms: platformRows,
  raw_evidence: [
    {
      official_url: OFFICIAL_BROCHURE_PAGE,
      path: relativePath(brochurePagePath),
      sha256: sha256(brochurePageFetch.body),
    },
    {
      official_url: OFFICIAL_BROCHURE_PDF,
      path: relativePath(brochurePdfPath),
      sha256: sha256(brochurePdf),
      reused_existing_verified_artifact:
        process.env.NIA_SECTOR_REFRESH_PDF !== "1" && existsSync(KNOWN_BROCHURE),
    },
    {
      official_url: OFFICIAL_ONE_WINDOW_RELEASE,
      path: relativePath(oneWindowReleasePath),
      sha256: sha256(oneWindowReleaseFetch.body),
    },
    {
      official_url: OFFICIAL_CATALOG_GUIDE_PAGE,
      path: relativePath(catalogGuidePagePath),
      sha256: sha256(catalogGuidePageFetch.body),
    },
    {
      official_url: OFFICIAL_CATALOG_GUIDE_PDF,
      path: relativePath(catalogGuidePdfPath),
      sha256: sha256(catalogGuidePdfFetch.body),
    },
    {
      official_url: ONE_WINDOW_HOME,
      path: relativePath(oneWindowHomePath),
      sha256: sha256(oneWindowHomeFetch.body),
    },
    {
      official_url: ONE_WINDOW_COMMON_SCRIPT,
      path: relativePath(oneWindowCommonScriptPath),
      sha256: sha256(oneWindowCommonScriptFetch.body),
    },
    {
      official_url: ONE_WINDOW_FILE_COUNT,
      path: relativePath(oneWindowFileCountPath),
      sha256: sha256(oneWindowFileCountFetch.body),
    },
    {
      official_url: ONE_WINDOW_API_COUNT,
      path: relativePath(oneWindowApiCountPath),
      sha256: sha256(oneWindowApiCountFetch.body),
    },
    {
      official_url: ONE_WINDOW_PIT_SEARCH,
      pit_path: relativePath(overallEnumeration.pitPath),
      page_paths: overallEnumeration.pagePaths,
      manifest_path: relativePath(overallEnumeration.manifestPath),
      dataset_id_sha256: overallEnumeration.datasetIdSha256,
      reported_total: overallEnumeration.reportedTotal,
      count_delta: overallEnumeration.countDelta,
    },
    {
      official_url: NFARM_DATASET_API,
      path: relativePath(nfarmPath),
      sha256: sha256(nfarmFetch.body),
      reported_total: nfarmEnumeration.reportedTotal,
      count_delta: nfarmEnumeration.countDelta,
      dataset_id_sha256: nfarmEnumeration.datasetIdSha256,
    },
    {
      extracted_brochure_pages_path: relativePath(brochureTextPath),
      extracted_brochure_pages_sha256: sha256(readFileSync(brochureTextPath)),
    },
  ],
};
const snapshotPath = resolve(snapshotDirectory, `${passId}.json`);
writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");

const canonicalProposals = {
  version: "source-registry-proposals-v1",
  generated_at: finishedAt,
  source_audit_pass_id: passId,
  notice:
    "제안 파일이며 inventory/source-registry.json을 자동 변경하지 않는다. BLOCKED 항목은 현행 공식 URL 재확인 전 활성화 금지.",
  entries: platformRows.map((platform) => ({
    proposed_source_id:
      platform.id === "integrated-map"
        ? "nia-one-window"
        : `nia-sector-${platform.id}`,
    name:
      platform.id === "integrated-map"
        ? "NIA One-window 통합 데이터 카탈로그"
        : platform.name,
    official_owner: platform.owner,
    base_url: platform.current_url ?? platform.historic_url,
    authority_level:
      platform.id === "integrated-map" ? "NATIONAL_CATALOG" : "OWNER",
    collector_type:
      platform.id === "integrated-map" ? "SEARCH_INDEX" : "CATALOG",
    enumeration_url:
      platform.direct_enumeration.status === "EXACT"
        ? platform.direct_enumeration.official_url
        : platform.catalog_url,
    auth_env_var: null,
    proposed_review_state: [
      "ACTIVE_CURRENT_DOMAIN",
      "MOVED_TO_CURRENT_ALIAS",
      "HISTORIC_DOMAIN_REPURPOSED_ALIAS_ACTIVE",
      "SUPERSEDED_BY_ONE_WINDOW",
    ].includes(platform.decision)
      ? "OFFICIAL_URL_VERIFIED"
      : "BLOCKED_CURRENT_ENDPOINT",
    enabled: false,
    aliases: platform.aliases,
    decision: platform.decision,
    api_url: platform.api_url,
    authentication: platform.authentication,
    one_window_platform_name: platform.one_window.platform_name,
    one_window_dataset_count: platform.one_window.reported_total,
    one_window_dataset_id_sha256: platform.one_window.dataset_id_sha256,
    direct_enumeration: platform.direct_enumeration,
    blocker: platform.blocker,
    evidence_urls: platform.evidence_urls,
  })),
};
const proposalsPath = resolve(
  proposalsDirectory,
  `${passId}-source-registry-proposals.json`,
);
writeFileSync(
  proposalsPath,
  `${JSON.stringify(canonicalProposals, null, 2)}\n`,
  "utf8",
);

const discoveryPass: DiscoveryPassInput = {
  version: "source-discovery-pass-v1",
  pass_id: passId,
  epoch_id: epochId,
  pass_name: "NIA 21개 분야 플랫폼·통합지도·One-window 현재 상태 전수 감사",
  method_family: "OFFICIAL_NIA_CURRENT_PLATFORM_AUDIT",
  independence_basis:
    "NIA 2024 공식 브로셔의 폐쇄형 22개 도메인 명부를 기준으로 NIA 2025 One-window 발표·현행 One-window 플랫폼/API·각 공식 후보 호스트를 독립 재수집한다.",
  started_at: startedAt,
  finished_at: finishedAt,
  status: "COMPLETE",
  raw_evidence: [
    {
      snapshot_path: relativePath(snapshotPath),
      snapshot_signature_sha256: auditSignature,
      brochure_pdf_sha256: sha256(brochurePdf),
      catalog_guide_pdf_sha256: sha256(catalogGuidePdfFetch.body),
      one_window_platforms: oneWindowPlatformList.reportedTotal,
      one_window_search_index_count: overallSearchCount,
      one_window_search_index_id_sha256: overallEnumeration.datasetIdSha256,
      exact_one_window_enumerations: exactEnumerations,
      exact_direct_enumerations: exactDirectEnumerations,
      sector_vs_overall_zero_delta: sectorOverallMismatches.length === 0,
      direct_expected_marker_active: directActive,
    },
  ],
  notes:
    "감사 범위 수집은 완료했다. UNRESOLVED는 registry 미등록을 뜻하며, 폐쇄·TLS·DNS·문서화되지 않은 직접 API blocker는 snapshot에 보존했다. 과거 bigdata-geo.kr은 재사용 도메인이므로 current alias와 분리했다.",
  findings: platformRows.map((platform) => ({
    finding_id: `nia-current-platform-${platform.id}`,
    canonical_source_id: null,
    name: platform.name,
    url: platform.current_url ?? platform.historic_url,
    evidence_url:
      platform.id === "integrated-map"
        ? OFFICIAL_ONE_WINDOW_RELEASE
        : OFFICIAL_BROCHURE_PAGE,
    disposition: "UNRESOLVED",
    rationale: `${platform.decision}; owner=${platform.owner}; one-window-count=${platform.one_window.reported_total ?? "n/a"}; blocker=${platform.blocker ?? "none"}`,
  })),
};
parseDiscoveryPass(discoveryPass);
const passPath = resolve(passesDirectory, `${passId}.json`);
writeFileSync(passPath, `${JSON.stringify(discoveryPass, null, 2)}\n`, "utf8");

const report = {
  report_version: "nia-sector-platform-current-audit-report-v1",
  generated_at: finishedAt,
  pass_id: passId,
  status: "COMPLETE",
  counts: {
    bounded_platforms: platformRows.length,
    sector_platforms: platformRows.length - 1,
    one_window_platforms: oneWindowPlatformList.reportedTotal,
    exact_one_window_enumerations: exactEnumerations,
    exact_direct_enumerations: exactDirectEnumerations,
    one_window_search_index_unique_ids: overallEnumeration.uniqueDatasetIds,
    one_window_sector_metadata_rows: sectorMetadataCount,
    one_window_zero_metadata: zeroMetadataPlatforms.length,
    direct_expected_marker_active: directActive,
    direct_enumeration_blockers: platformRows.filter(
      (platform) => platform.direct_enumeration.status === "BLOCKED",
    ).length,
  },
  one_window_reconciliation: snapshot.one_window,
  snapshot_signature_sha256: auditSignature,
  snapshot_path: relativePath(snapshotPath),
  proposals_path: relativePath(proposalsPath),
  discovery_pass_path: relativePath(passPath),
};
const reportPath = resolve(
  reportsDirectory,
  `nia-sector-platform-current-audit-${compactTimestamp()}.json`,
);
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(
  JSON.stringify(
    { ...report, report_path: relativePath(reportPath), raw_directory: relativePath(rawDirectory) },
    null,
    2,
  ),
);
