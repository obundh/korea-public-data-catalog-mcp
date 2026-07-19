import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import {
  parseDataGoLinkResponse,
  provisionModeFromPayload,
  requiresExternalFileTargetAudit,
} from "./data-go-external-file-target-lib.js";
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

interface MonthlyRecordRow {
  external_id: string;
  title: string;
  provider_code: string;
  provider_name: string;
  payload_json: string;
}

interface RegistrySource {
  source_id: string;
  name: string;
  base_url: string;
  enumeration_url: string | null;
  enabled: boolean;
  review_state: string;
}

interface TargetAudit {
  external_id: string;
  title: string;
  provider_code: string;
  provider_name: string;
  provision_mode: string;
  endpoint_url: string;
  status: "OK" | "UPSTREAM_INVALID" | "FAILED";
  target_url: string | null;
  raw_response_sha256: string | null;
  error: string | null;
}

interface RawResponse {
  external_id: string;
  endpoint_url: string;
  response_text: string;
}

interface HostGroup {
  hostname: string;
  urls: Set<string>;
  recordIds: Set<string>;
  providers: Set<string>;
  recordTitles: string[];
}

const sourceId = "data-go-kr-monthly-list";
const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const concurrency = Math.max(
  1,
  Number(process.env.DATA_GO_KR_EXTERNAL_FILE_CONCURRENCY ?? "16"),
);
const maxRecordsRaw = process.env.DATA_GO_KR_EXTERNAL_FILE_MAX_RECORDS;
const maxRecords = maxRecordsRaw ? Math.max(1, Number(maxRecordsRaw)) : null;
if (!Number.isSafeInteger(concurrency)) {
  throw new Error("DATA_GO_KR_EXTERNAL_FILE_CONCURRENCY must be an integer");
}
if (maxRecords !== null && !Number.isSafeInteger(maxRecords)) {
  throw new Error("DATA_GO_KR_EXTERNAL_FILE_MAX_RECORDS must be an integer");
}

const startedAt = utcNow();
const passId =
  process.env.SOURCE_DISCOVERY_PASS_ID ??
  `data-go-external-file-targets-${compactTimestamp()}`;
const rawDirectory = resolve(
  repositoryRoot,
  "inventory/raw/source-discovery/data-go-external-file-targets",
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
    "The latest data-go-kr monthly-list run must be a COMPLETE full snapshot",
  );
}
const allMonthlyRecords = database
  .prepare(
    `SELECT observation.external_id, observation.title,
            observation.provider_code, observation.provider_name,
            observation.payload_json
     FROM source_snapshot_member member
     JOIN source_observation observation
       ON observation.observation_id = member.observation_id
     WHERE member.run_id = ? AND observation.record_type = 'FILE'
     ORDER BY observation.external_id`,
  )
  .all(latestRun.run_id) as unknown as MonthlyRecordRow[];
database.close();
const allExternalRecords = allMonthlyRecords.filter((record) =>
  requiresExternalFileTargetAudit(record.payload_json),
);
if (allExternalRecords.length === 0) {
  throw new Error("The monthly snapshot contains no external file targets");
}
const selectedRecords =
  maxRecords === null
    ? allExternalRecords
    : allExternalRecords.slice(0, maxRecords);
const intentionallyLimited = selectedRecords.length !== allExternalRecords.length;

async function fetchTargetResponse(
  record: MonthlyRecordRow,
): Promise<{ endpointUrl: string; responseText: string }> {
  const endpointUrl = `https://www.data.go.kr/tcs/dss/selectLinkUrl.do?publicDataPk=${encodeURIComponent(
    record.external_id,
  )}`;
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(endpointUrl, {
        headers: {
          accept: "application/json,text/plain,*/*",
          referer: `https://www.data.go.kr/data/${encodeURIComponent(
            record.external_id,
          )}/fileData.do`,
          "user-agent":
            "korea-public-data-census/0.1 (+official external-file audit)",
          "x-requested-with": "XMLHttpRequest",
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const responseText = await response.text();
      return { endpointUrl, responseText };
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

const audits = new Array<TargetAudit>(selectedRecords.length);
const rawResponses = new Array<RawResponse | null>(selectedRecords.length).fill(
  null,
);
let nextIndex = 0;
let completed = 0;
async function worker(): Promise<void> {
  while (true) {
    const index = nextIndex;
    nextIndex += 1;
    if (index >= selectedRecords.length) return;
    const record = selectedRecords[index]!;
    const provisionMode = provisionModeFromPayload(record.payload_json);
    const endpointUrl = `https://www.data.go.kr/tcs/dss/selectLinkUrl.do?publicDataPk=${encodeURIComponent(
      record.external_id,
    )}`;
    try {
      const result = await fetchTargetResponse(record);
      rawResponses[index] = {
        external_id: record.external_id,
        endpoint_url: result.endpointUrl,
        response_text: result.responseText,
      };
      try {
        const target = parseDataGoLinkResponse(result.responseText);
        audits[index] = {
          external_id: record.external_id,
          title: record.title,
          provider_code: record.provider_code,
          provider_name: record.provider_name,
          provision_mode: provisionMode,
          endpoint_url: result.endpointUrl,
          status: "OK",
          target_url: target.linkUrl,
          raw_response_sha256: sha256(result.responseText),
          error: null,
        };
      } catch (error) {
        audits[index] = {
          external_id: record.external_id,
          title: record.title,
          provider_code: record.provider_code,
          provider_name: record.provider_name,
          provision_mode: provisionMode,
          endpoint_url: result.endpointUrl,
          status: "UPSTREAM_INVALID",
          target_url: null,
          raw_response_sha256: sha256(result.responseText),
          error: error instanceof Error ? error.message : String(error),
        };
      }
    } catch (error) {
      audits[index] = {
        external_id: record.external_id,
        title: record.title,
        provider_code: record.provider_code,
        provider_name: record.provider_name,
        provision_mode: provisionMode,
        endpoint_url: endpointUrl,
        status: "FAILED",
        target_url: null,
        raw_response_sha256: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    completed += 1;
    if (completed % 250 === 0 || completed === selectedRecords.length) {
      console.error(
        `data.go.kr external file target ${completed.toLocaleString()}/${selectedRecords.length.toLocaleString()}`,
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

const rawResponseText = `${rawResponses
  .flatMap((response) => (response === null ? [] : [JSON.stringify(response)]))
  .join("\n")}\n`;
const rawResponsePath = resolve(rawDirectory, "responses.ndjson.gz");
writeFileSync(
  rawResponsePath,
  gzipSync(Buffer.from(rawResponseText, "utf8"), { level: 9 }),
);
const rawResponseSha256 = sha256(rawResponseText);

const hostGroups = new Map<string, HostGroup>();
for (const audit of audits) {
  if (audit.status !== "OK" || audit.target_url === null) continue;
  const hostname = new URL(audit.target_url).hostname.toLowerCase();
  const group = hostGroups.get(hostname) ?? {
    hostname,
    urls: new Set<string>(),
    recordIds: new Set<string>(),
    providers: new Set<string>(),
    recordTitles: [],
  };
  group.urls.add(audit.target_url);
  group.recordIds.add(audit.external_id);
  if (audit.provider_name) group.providers.add(audit.provider_name);
  if (group.recordTitles.length < 10 && !group.recordTitles.includes(audit.title)) {
    group.recordTitles.push(audit.title);
  }
  hostGroups.set(hostname, group);
}

const registry = JSON.parse(
  readFileSync(resolve(repositoryRoot, "inventory/source-registry.json"), "utf8"),
) as RegistrySource[];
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

const inScopeSourceIds = new Set<string>();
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
    let disposition: DiscoveryFindingInput["disposition"] = "UNRESOLVED";
    if (canonicalSourceId !== null) {
      disposition = inScopeSourceIds.has(canonicalSourceId)
        ? "DUPLICATE"
        : "IN_SCOPE";
      inScopeSourceIds.add(canonicalSourceId);
    }
    const representativeUrl = [...group.urls].sort()[0]!;
    const providerSample = [...group.providers].sort().slice(0, 10);
    return {
      finding_id: sha256(`data-go-external-file-host\0${group.hostname}`),
      canonical_source_id: canonicalSourceId,
      name: `${group.hostname} 기관 자체 파일 대상 (${group.recordIds.size.toLocaleString()}건)`,
      url: representativeUrl,
      evidence_url: representativeUrl,
      disposition,
      rationale:
        canonicalSourceId === null
          ? `공식 월간목록의 기관 자체/LOD 파일 ${group.recordIds.size}건에서 발견. registry exact/domain match=${matches.join(",") || "none"}; providers=${providerSample.join(" | ")}`
          : `공식 월간목록의 기관 자체/LOD 파일 ${group.recordIds.size}건 대상 host가 registry source ${canonicalSourceId}와 일치한다. providers=${providerSample.join(" | ")}`,
    };
  });

const invalidAudits = audits.filter(
  (audit) => audit.status === "UPSTREAM_INVALID",
);
const failedAudits = audits.filter((audit) => audit.status === "FAILED");
const finishedAt = utcNow();
const manifest = {
  version: "data-go-external-file-target-manifest-v1",
  pass_id: passId,
  epoch_id: epochId,
  monthly_list_run_id: latestRun.run_id,
  monthly_file_records: allMonthlyRecords.length,
  expected_external_file_records: allExternalRecords.length,
  selected_external_file_records: selectedRecords.length,
  intentionally_limited: intentionallyLimited,
  target_successes: audits.filter((audit) => audit.status === "OK").length,
  upstream_invalid_targets: invalidAudits.length,
  request_failures: failedAudits.length,
  unique_external_hosts: hostGroups.size,
  raw_responses_path: relative(repositoryRoot, rawResponsePath).replaceAll(
    "\\",
    "/",
  ),
  raw_responses_sha256: rawResponseSha256,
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
  pass_name: "공공데이터포털 기관 자체·LOD 파일 외부 대상 전수 역추적",
  method_family: "DATA_GO_EXTERNAL_FILE_TARGET_SWEEP",
  independence_basis:
    "수동 포털 명단이 아니라 최신 COMPLETE 월간 목록의 제공형태가 기관 자체 다운로드 또는 LOD인 모든 FILE 레코드를 골라 data.go.kr 공식 link 조회 엔드포인트의 실제 외부 URL을 전수 확인한다.",
  started_at: startedAt,
  finished_at: finishedAt,
  status: passStatus,
  raw_evidence: [
    {
      monthly_list_run_id: latestRun.run_id,
      manifest_path: relative(repositoryRoot, manifestPath).replaceAll("\\", "/"),
      manifest_sha256: manifestSha256,
      raw_responses_path: relative(repositoryRoot, rawResponsePath).replaceAll(
        "\\",
        "/",
      ),
      raw_responses_sha256: rawResponseSha256,
      expected_external_file_records: allExternalRecords.length,
      selected_external_file_records: selectedRecords.length,
      successful_targets: audits.filter((audit) => audit.status === "OK").length,
      upstream_invalid_targets: invalidAudits.length,
      request_failures: failedAudits.length,
    },
  ],
  notes:
    passStatus === "COMPLETE"
      ? `최신 월간 원장의 기관 자체 다운로드·LOD 대상 전체를 확인했다. 공식 응답 자체가 무효인 ${invalidAudits.length}건은 UPSTREAM_INVALID로 원문과 함께 보존했으며 각 유효 host를 별도 공공데이터 source인지 후속 판정한다.`
      : `제한 또는 HTTP 요청 실패가 남아 PARTIAL: limited=${intentionallyLimited}, request_failures=${failedAudits.length}, upstream_invalid=${invalidAudits.length}`,
  findings,
};
parseDiscoveryPass(pass);
const passPath = resolve(discoveryDirectory, `${passId}.json`);
writeFileSync(passPath, `${JSON.stringify(pass, null, 2)}\n`, "utf8");

const report = {
  report_version: "data-go-external-file-target-discovery-v1",
  generated_at: finishedAt,
  pass_id: passId,
  status: passStatus,
  monthly_list_run_id: latestRun.run_id,
  counts: {
    monthly_file_records: allMonthlyRecords.length,
    expected_external_file_records: allExternalRecords.length,
    selected_external_file_records: selectedRecords.length,
    target_successes: audits.filter((audit) => audit.status === "OK").length,
    upstream_invalid_targets: invalidAudits.length,
    request_failures: failedAudits.length,
    unique_external_hosts: hostGroups.size,
    matched_registry_sources: inScopeSourceIds.size,
    unresolved_hosts: findings.filter(
      (finding) => finding.disposition === "UNRESOLVED",
    ).length,
  },
  upstream_invalid_sample: invalidAudits.slice(0, 50),
  request_failure_sample: failedAudits.slice(0, 50),
  manifest_sha256: manifestSha256,
  raw_responses_sha256: rawResponseSha256,
  pass_path: relative(repositoryRoot, passPath).replaceAll("\\", "/"),
};
const reportPath = resolve(
  reportDirectory,
  `data-go-external-file-targets-${compactTimestamp()}.json`,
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
