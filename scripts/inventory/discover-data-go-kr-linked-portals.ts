import {
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import { load } from "cheerio";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";
import {
  normalizeDiscoveryUrl,
  parseDiscoveryPass,
  registrableDomain,
  sha256,
  type DiscoveryFindingInput,
  type DiscoveryPassInput,
} from "./source-universe-lib.js";

interface LinkedRecordRow {
  external_id: string;
  title: string;
}

interface RegistrySource {
  source_id: string;
  name: string;
  base_url: string;
  enumeration_url: string | null;
  enabled: boolean;
  review_state: string;
}

interface DetailAudit {
  external_id: string;
  title: string;
  detail_url: string;
  status: "OK" | "FAILED";
  outbound_urls: string[];
  raw_path: string | null;
  raw_sha256: string | null;
  raw_bytes: number;
  error: string | null;
}

interface HostGroup {
  hostname: string;
  urls: Set<string>;
  recordIds: Set<string>;
  recordTitles: string[];
}

const sourceId = "data-go-kr-live-catalog";
const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const concurrency = Math.max(
  1,
  Number(process.env.DATA_GO_KR_LINKED_DISCOVERY_CONCURRENCY ?? "12"),
);
const maxRecordsRaw = process.env.DATA_GO_KR_LINKED_DISCOVERY_MAX_RECORDS;
const maxRecords = maxRecordsRaw ? Math.max(1, Number(maxRecordsRaw)) : null;
if (!Number.isSafeInteger(concurrency)) {
  throw new Error("DATA_GO_KR_LINKED_DISCOVERY_CONCURRENCY must be an integer");
}
if (maxRecords !== null && !Number.isSafeInteger(maxRecords)) {
  throw new Error("DATA_GO_KR_LINKED_DISCOVERY_MAX_RECORDS must be an integer");
}

const startedAt = utcNow();
const passId =
  process.env.SOURCE_DISCOVERY_PASS_ID ??
  `data-go-linked-outbound-${compactTimestamp()}`;
const rawDirectory = resolve(
  repositoryRoot,
  "inventory/raw/source-discovery/data-go-linked-outbound",
  passId,
);
const discoveryDirectory = resolve(repositoryRoot, "inventory/discovery/passes");
const reportDirectory = resolve(repositoryRoot, "inventory/reports");
mkdirSync(rawDirectory, { recursive: true });
mkdirSync(discoveryDirectory, { recursive: true });
mkdirSync(reportDirectory, { recursive: true });

const database = openInventoryDatabase();
const latestRun = database
  .prepare(
    `SELECT run_id, status, mode, unique_count
     FROM crawl_run
     WHERE epoch_id = ? AND source_id = ?
     ORDER BY started_at DESC, run_id DESC LIMIT 1`,
  )
  .get(epochId, sourceId) as unknown as
  | {
      run_id: string;
      status: string;
      mode: string;
      unique_count: number;
    }
  | undefined;
if (
  !latestRun ||
  latestRun.status !== "COMPLETE" ||
  (latestRun.mode !== "FULL" && latestRun.mode !== "IMPORT")
) {
  database.close();
  throw new Error(
    "The latest data-go-kr-live-catalog run must be a COMPLETE full snapshot",
  );
}
const allRecords = database
  .prepare(
    `SELECT observation.external_id, observation.title
     FROM source_snapshot_member member
     JOIN source_observation observation
       ON observation.observation_id = member.observation_id
     WHERE member.run_id = ? AND observation.record_type = 'LINKED'
     ORDER BY observation.external_id`,
  )
  .all(latestRun.run_id) as unknown as LinkedRecordRow[];
database.close();
if (allRecords.length === 0) {
  throw new Error("The live catalog snapshot contains no LINKED records");
}
const selectedRecords =
  maxRecords === null ? allRecords : allRecords.slice(0, maxRecords);
const intentionallyLimited = selectedRecords.length !== allRecords.length;

const ignoredHosts = new Set([
  "data.go.kr",
  "www.data.go.kr",
  "facebook.com",
  "www.facebook.com",
  "twitter.com",
  "www.mois.go.kr",
  "mois.go.kr",
  "blog.naver.com",
]);

function cleanExternalUrl(rawUrl: string): string | null {
  try {
    const absolute = new URL(rawUrl, "https://www.data.go.kr/");
    if (absolute.protocol !== "http:" && absolute.protocol !== "https:") {
      return null;
    }
    if (ignoredHosts.has(absolute.hostname.toLowerCase())) return null;
    return normalizeDiscoveryUrl(absolute.toString());
  } catch {
    return null;
  }
}

async function fetchWithRetry(url: string): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          "user-agent":
            "korea-public-data-census/0.1 (+official outbound-link audit)",
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await new Promise((resolvePromise) =>
          setTimeout(resolvePromise, attempt * 500),
        );
      }
    }
  }
  throw lastError;
}

async function inspectDetail(record: LinkedRecordRow): Promise<DetailAudit> {
  const detailUrl = `https://www.data.go.kr/data/${encodeURIComponent(
    record.external_id,
  )}/linkedData.do`;
  try {
    const html = await fetchWithRetry(detailUrl);
    const raw = Buffer.from(html, "utf8");
    const $ = load(html);
    const pageTitle = $("title").text().replaceAll(/\s+/g, " ").trim();
    if (pageTitle.includes("에러")) {
      throw new Error(`Portal returned an error page: ${pageTitle}`);
    }
    const primaryUrls = $("a.link-api-btn[href]")
      .toArray()
      .flatMap((element) => {
        const cleaned = cleanExternalUrl($(element).attr("href") ?? "");
        return cleaned ? [cleaned] : [];
      });
    const fallbackUrls = $("a[href]")
      .toArray()
      .flatMap((element) => {
        const href = $(element).attr("href") ?? "";
        const text = $(element).text().trim();
        if (!/^https?:/i.test(href) && !/^https?:/i.test(text)) return [];
        const cleaned = cleanExternalUrl(href || text);
        return cleaned ? [cleaned] : [];
      });
    const outboundUrls = [...new Set([...primaryUrls, ...fallbackUrls])].sort();
    if (outboundUrls.length === 0) {
      throw new Error("No external LINK target found in the official detail page");
    }
    const rawSha256 = sha256(raw);
    const rawPath = resolve(rawDirectory, `${record.external_id}.html.gz`);
    writeFileSync(rawPath, gzipSync(raw, { level: 9 }));
    return {
      external_id: record.external_id,
      title: record.title,
      detail_url: detailUrl,
      status: "OK",
      outbound_urls: outboundUrls,
      raw_path: relative(repositoryRoot, rawPath).replaceAll("\\", "/"),
      raw_sha256: rawSha256,
      raw_bytes: raw.byteLength,
      error: null,
    };
  } catch (error) {
    return {
      external_id: record.external_id,
      title: record.title,
      detail_url: detailUrl,
      status: "FAILED",
      outbound_urls: [],
      raw_path: null,
      raw_sha256: null,
      raw_bytes: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const audits = new Array<DetailAudit>(selectedRecords.length);
let nextIndex = 0;
let completed = 0;
async function worker(): Promise<void> {
  while (true) {
    const index = nextIndex;
    nextIndex += 1;
    if (index >= selectedRecords.length) return;
    audits[index] = await inspectDetail(selectedRecords[index]!);
    completed += 1;
    if (completed % 100 === 0 || completed === selectedRecords.length) {
      console.error(
        `data.go.kr LINKED detail ${completed.toLocaleString()}/${selectedRecords.length.toLocaleString()}`,
      );
    }
  }
}
await Promise.all(
  Array.from(
    { length: Math.min(concurrency, selectedRecords.length) },
    async () => worker(),
  ),
);

const hostGroups = new Map<string, HostGroup>();
for (const audit of audits) {
  if (audit.status !== "OK") continue;
  for (const outboundUrl of audit.outbound_urls) {
    const hostname = new URL(outboundUrl).hostname.toLowerCase();
    const group = hostGroups.get(hostname) ?? {
      hostname,
      urls: new Set<string>(),
      recordIds: new Set<string>(),
      recordTitles: [],
    };
    group.urls.add(outboundUrl);
    group.recordIds.add(audit.external_id);
    if (group.recordTitles.length < 10 && !group.recordTitles.includes(audit.title)) {
      group.recordTitles.push(audit.title);
    }
    hostGroups.set(hostname, group);
  }
}

const registryRaw = readFileSync(
  resolve(repositoryRoot, "inventory/source-registry.json"),
  "utf8",
);
const registry = JSON.parse(registryRaw) as RegistrySource[];
const sourceIdsByExactHost = new Map<string, Set<string>>();
const sourceIdsByDomain = new Map<string, Set<string>>();
for (const source of registry.filter(
  (entry) => entry.enabled && entry.review_state !== "REJECTED",
)) {
  for (const rawUrl of [source.base_url, source.enumeration_url]) {
    if (!rawUrl) continue;
    const normalized = normalizeDiscoveryUrl(rawUrl);
    const hostname = new URL(normalized).hostname;
    const exact = sourceIdsByExactHost.get(hostname) ?? new Set<string>();
    exact.add(source.source_id);
    sourceIdsByExactHost.set(hostname, exact);
    const domain = registrableDomain(normalized);
    const domainSources = sourceIdsByDomain.get(domain) ?? new Set<string>();
    domainSources.add(source.source_id);
    sourceIdsByDomain.set(domain, domainSources);
  }
}

const findings: DiscoveryFindingInput[] = [...hostGroups.values()]
  .sort((a, b) => a.hostname.localeCompare(b.hostname))
  .map((group) => {
    const exactMatches = [
      ...(sourceIdsByExactHost.get(group.hostname) ?? new Set<string>()),
    ];
    const domain = registrableDomain(`https://${group.hostname}/`);
    const domainMatches = [
      ...(sourceIdsByDomain.get(domain) ?? new Set<string>()),
    ];
    const matches = exactMatches.length > 0 ? exactMatches : domainMatches;
    const canonicalSourceId = matches.length === 1 ? matches[0]! : null;
    const representativeUrl = [...group.urls].sort()[0]!;
    return {
      finding_id: sha256(`data-go-linked-host\0${group.hostname}`),
      canonical_source_id: canonicalSourceId,
      name: `${group.hostname} 외부 LINK 데이터 (${group.recordIds.size.toLocaleString()}건)`,
      url: representativeUrl,
      evidence_url: representativeUrl,
      disposition: canonicalSourceId === null ? "UNRESOLVED" : "IN_SCOPE",
      rationale:
        canonicalSourceId === null
          ? `공식 LINKED 상세 ${group.recordIds.size}건에서 발견. registry exact/domain match=${matches.join(",") || "none"}; samples=${group.recordTitles.join(" | ")}`
          : `공식 LINKED 상세 ${group.recordIds.size}건의 대상 host가 registry source ${canonicalSourceId}와 일치한다.`,
    };
  });

const failedAudits = audits.filter((audit) => audit.status === "FAILED");
const finishedAt = utcNow();
const manifest = {
  version: "data-go-linked-outbound-manifest-v1",
  pass_id: passId,
  epoch_id: epochId,
  live_catalog_run_id: latestRun.run_id,
  expected_linked_records: allRecords.length,
  selected_linked_records: selectedRecords.length,
  intentionally_limited: intentionallyLimited,
  detail_successes: audits.length - failedAudits.length,
  detail_failures: failedAudits.length,
  unique_external_hosts: hostGroups.size,
  audits,
};
const manifestPath = resolve(rawDirectory, "manifest.json");
const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
writeFileSync(manifestPath, manifestText, "utf8");
const manifestSha256 = sha256(manifestText);
const passStatus =
  !intentionallyLimited && failedAudits.length === 0 ? "COMPLETE" : "PARTIAL";
const pass: DiscoveryPassInput = {
  version: "source-discovery-pass-v1",
  pass_id: passId,
  epoch_id: epochId,
  pass_name: "공공데이터포털 LINKED 상세 외부 대상 host 전수 역추적",
  method_family: "DATA_GO_LINKED_OUTBOUND_SWEEP",
  independence_basis:
    "수동 registry나 분야별 포털 명단이 아니라 최신 COMPLETE data.go.kr LINKED snapshot의 모든 상세 페이지에 게시된 외부 바로가기 URL에서 출처 후보를 재발견한다.",
  started_at: startedAt,
  finished_at: finishedAt,
  status: passStatus,
  raw_evidence: [
    {
      live_catalog_run_id: latestRun.run_id,
      manifest_path: relative(repositoryRoot, manifestPath).replaceAll(
        "\\",
        "/",
      ),
      manifest_sha256: manifestSha256,
      expected_linked_records: allRecords.length,
      selected_linked_records: selectedRecords.length,
      successful_detail_pages: audits.length - failedAudits.length,
      failed_detail_pages: failedAudits.length,
      raw_directory: relative(repositoryRoot, rawDirectory).replaceAll(
        "\\",
        "/",
      ),
    },
  ],
  notes:
    passStatus === "COMPLETE"
      ? "최신 LINKED snapshot의 모든 상세 페이지를 확인했다. 이 방법에서 보이지 않는 독립 포털은 다른 발견 pass와의 대칭차로 계속 남는다."
      : `제한 또는 상세 실패가 남아 PARTIAL: limited=${intentionallyLimited}, failures=${failedAudits.length}`,
  findings,
};
parseDiscoveryPass(pass);
const passPath = resolve(discoveryDirectory, `${passId}.json`);
writeFileSync(passPath, `${JSON.stringify(pass, null, 2)}\n`, "utf8");
const report = {
  report_version: "data-go-linked-outbound-discovery-v1",
  generated_at: finishedAt,
  pass_id: passId,
  status: passStatus,
  live_catalog_run_id: latestRun.run_id,
  counts: {
    expected_linked_records: allRecords.length,
    selected_linked_records: selectedRecords.length,
    detail_successes: audits.length - failedAudits.length,
    detail_failures: failedAudits.length,
    unique_external_hosts: hostGroups.size,
    matched_registry_sources: new Set(
      findings.flatMap((finding) =>
        finding.canonical_source_id ? [finding.canonical_source_id] : [],
      ),
    ).size,
    unresolved_hosts: findings.filter(
      (finding) => finding.disposition === "UNRESOLVED",
    ).length,
  },
  failure_sample: failedAudits.slice(0, 20),
  manifest_sha256: manifestSha256,
  pass_path: relative(repositoryRoot, passPath).replaceAll("\\", "/"),
};
const reportPath = resolve(
  reportDirectory,
  `data-go-linked-outbound-${compactTimestamp()}.json`,
);
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(
  JSON.stringify(
    {
      ...report,
      report_path: relative(repositoryRoot, reportPath).replaceAll("\\", "/"),
    },
    null,
    2,
  ),
);
