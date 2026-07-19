import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { load } from "cheerio";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";
import {
  buildAdministrativeLexicon,
  buildOfficialPortalProbeUrls,
  classifyRegionalProvider,
  currentTopLevelRegions,
  isRegionalDataPortalText,
  normalizeOfficialHomepageRoot,
  parseGov24DirectoryPage,
  parseGov24DirectoryTotal,
  type Gov24SiteEntry,
  type ProviderIdentity,
  type RegionalProviderClassification,
} from "./regional-provider-portal-lib.js";
import { normalizeDiscoveryUrl } from "./source-universe-lib.js";

interface DirectorySource {
  name: string;
  url: string;
  authority: string;
  coverage_note: string;
}

interface ProviderReviewInput {
  provider_name: string;
  status: string;
  evidence_url: string;
  rationale: string;
}

interface PortalInput {
  portal_id: string;
  provider_names: string[];
  portal_name: string;
  url: string;
  evidence_url: string;
  verification:
    | "OWNER_PAGE_CONFIRMED"
    | "OFFICIAL_GOVERNMENT_DIRECTORY";
  canonical_source_id: string | null;
  rationale: string;
}

interface RegionalEvidenceInput {
  version: "regional-portal-evidence-v1";
  reviewed_at: string;
  directory_sources: DirectorySource[];
  provider_reviews: ProviderReviewInput[];
  portals: PortalInput[];
}

interface LatestRunRow {
  run_id: string;
  finished_at: string;
  artifact_sha256: string | null;
  unique_count: number;
}

interface ArtifactEvidence {
  url: string;
  local_path: string;
  sha256: string;
  byte_length: number;
  content_type: string;
  status: number;
  fetched_at: string;
}

interface ProbeResult {
  provider_code: string;
  provider_name: string;
  url: string;
  status: number | null;
  final_url: string | null;
  content_type: string | null;
  title: string;
  heading: string;
  positive: boolean;
  error: string | null;
  sha256: string | null;
  byte_length: number;
  local_path: string | null;
}

interface ProbeManifest {
  version: "regional-provider-portal-probe-manifest-v1";
  generated_at: string;
  executed: boolean;
  complete?: boolean;
  input_count?: number;
  target_provider_count: number;
  results: ProbeResult[];
}

interface PortalMatch {
  portal_id: string;
  portal_name: string;
  url: string;
  evidence_url: string;
  verification: string;
  discovery_method: "CURATED_OFFICIAL_REVIEW" | "GOV24_DIRECTORY" | "STANDARD_URL_PROBE";
  canonical_source_id: string | null;
  rationale: string;
}

const sourceId = "data-go-kr-monthly-list";
const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const expectedProviderCount = 1_117;
const evidencePath = resolve(
  repositoryRoot,
  "inventory/discovery/regional-portal-evidence.json",
);
const rawRoot = resolve(
  repositoryRoot,
  "inventory/raw/regional-provider-portals/20260718-pass1",
);
const gov24RawRoot = resolve(rawRoot, "gov24");
const curatedRawRoot = resolve(rawRoot, "curated");
const probeRawRoot = resolve(rawRoot, "probes");
const probeManifestPath = resolve(rawRoot, "probe-manifest.json");
const exportJsonPath = resolve(
  repositoryRoot,
  "inventory/exports/regional-provider-portal-coverage.json",
);
const exportCsvPath = resolve(
  repositoryRoot,
  "inventory/exports/regional-provider-portal-coverage.csv",
);
const discoveryPassPath = resolve(
  repositoryRoot,
  "inventory/discovery/passes/regional-provider-official-portal-audit-20260718-pass1.json",
);
const runProbes = process.argv.includes("--probe-homepages");
const refresh = process.argv.includes("--refresh");
const now = utcNow();

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function relativePath(path: string): string {
  return relative(repositoryRoot, path).replaceAll("\\", "/");
}

function safeFileName(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9._-]+/g, "-").replaceAll(/^-|-$/g, "");
}

function formatError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as Error & { cause?: unknown }).cause;
  if (cause instanceof Error && cause.message !== error.message) {
    return `${error.message} | cause: ${cause.message}`;
  }
  return error.message;
}

function parseEvidence(value: unknown): RegionalEvidenceInput {
  if (!value || typeof value !== "object") {
    throw new Error("regional portal evidence must be an object");
  }
  const input = value as Partial<RegionalEvidenceInput>;
  if (input.version !== "regional-portal-evidence-v1") {
    throw new Error("Unsupported regional portal evidence version");
  }
  if (
    !Array.isArray(input.directory_sources) ||
    !Array.isArray(input.provider_reviews) ||
    !Array.isArray(input.portals)
  ) {
    throw new Error("regional portal evidence arrays are missing");
  }
  const portalIds = new Set<string>();
  for (const portal of input.portals) {
    if (portalIds.has(portal.portal_id)) {
      throw new Error(`Duplicate portal_id: ${portal.portal_id}`);
    }
    portalIds.add(portal.portal_id);
    normalizeDiscoveryUrl(portal.url);
    normalizeDiscoveryUrl(portal.evidence_url);
  }
  return input as RegionalEvidenceInput;
}

async function fetchWithRetry(url: string, attempts = 3): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(30_000),
        headers: {
          "user-agent":
            "korea-public-data-census/0.1 (+regional portal source-universe audit)",
          accept: "text/html,application/pdf,application/xhtml+xml;q=0.9,*/*;q=0.5",
        },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function fetchCachedArtifact(
  url: string,
  path: string,
): Promise<{ buffer: Buffer; evidence: ArtifactEvidence }> {
  mkdirSync(dirname(path), { recursive: true });
  if (!refresh && existsSync(path)) {
    const compressed = readFileSync(path);
    const buffer = path.endsWith(".gz") ? gunzipSync(compressed) : compressed;
    return {
      buffer,
      evidence: {
        url,
        local_path: relativePath(path),
        sha256: sha256(buffer),
        byte_length: buffer.length,
        content_type: path.endsWith(".pdf") ? "application/pdf" : "text/html",
        status: 200,
        fetched_at: now,
      },
    };
  }
  const response = await fetchWithRetry(url);
  const buffer = Buffer.from(await response.arrayBuffer());
  writeFileSync(path, path.endsWith(".gz") ? gzipSync(buffer, { level: 9 }) : buffer);
  return {
    buffer,
    evidence: {
      url,
      local_path: relativePath(path),
      sha256: sha256(buffer),
      byte_length: buffer.length,
      content_type: response.headers.get("content-type") ?? "application/octet-stream",
      status: response.status,
      fetched_at: now,
    },
  };
}

async function mapInBatches<T, R>(
  values: readonly T[],
  batchSize: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  const output: R[] = [];
  for (let index = 0; index < values.length; index += batchSize) {
    output.push(
      ...(await Promise.all(values.slice(index, index + batchSize).map(mapper))),
    );
  }
  return output;
}

function gov24PageUrl(pageIndex: number): string {
  const url = new URL("https://www.gov.kr/portal/orgSite");
  url.searchParams.set("pageIndex", String(pageIndex));
  url.searchParams.set("srchOrder", "ORG");
  url.searchParams.set("srchOrgAstCd", "ALL");
  url.searchParams.set("srchFsOrgAstCd", "ALL");
  return url.toString();
}

async function collectGov24Directory(): Promise<{
  entries: Gov24SiteEntry[];
  reportedTotal: number;
  artifacts: ArtifactEvidence[];
}> {
  mkdirSync(gov24RawRoot, { recursive: true });
  const firstUrl = gov24PageUrl(1);
  const first = await fetchCachedArtifact(
    firstUrl,
    resolve(gov24RawRoot, "page-0001.html.gz"),
  );
  const firstHtml = first.buffer.toString("utf8");
  const reportedTotal = parseGov24DirectoryTotal(firstHtml);
  const firstEntries = parseGov24DirectoryPage(firstHtml);
  if (firstEntries.length === 0) {
    throw new Error("정부24 첫 페이지에서 누리집 항목을 추출하지 못했습니다.");
  }
  const pageCount = Math.ceil(reportedTotal / firstEntries.length);
  const remainingPages = Array.from(
    { length: pageCount - 1 },
    (_, index) => index + 2,
  );
  const collected = await mapInBatches(remainingPages, 6, async (pageIndex) => {
    const url = gov24PageUrl(pageIndex);
    const artifact = await fetchCachedArtifact(
      url,
      resolve(gov24RawRoot, `page-${String(pageIndex).padStart(4, "0")}.html.gz`),
    );
    return {
      entries: parseGov24DirectoryPage(artifact.buffer.toString("utf8")),
      evidence: artifact.evidence,
    };
  });
  const entries = [firstEntries, ...collected.map((page) => page.entries)].flat();
  return {
    entries,
    reportedTotal,
    artifacts: [first.evidence, ...collected.map((page) => page.evidence)],
  };
}

function hostname(rawUrl: string): string {
  return new URL(normalizeDiscoveryUrl(rawUrl)).hostname;
}

function homepageForProvider(
  provider: ProviderIdentity & RegionalProviderClassification,
  entries: readonly Gov24SiteEntry[],
): string | null {
  const compactProviderName = provider.provider_name.replaceAll(/\s+/g, "");
  const exact = entries
    .filter((entry) => {
      const compactTitle = entry.title.replaceAll(/\s+/g, "");
      if (
        compactTitle === compactProviderName ||
        compactTitle === `${compactProviderName}청`
      ) {
        return true;
      }
      if (provider.kind !== "BASIC_LOCAL_GOVERNMENT") return false;
      const municipality = providerMunicipalityToken(provider.provider_name);
      if (!municipality) return false;
      if (
        compactTitle !== municipality &&
        compactTitle !== `${municipality}청`
      ) {
        return false;
      }
      return provider.regions.some((region) => entry.owner.includes(region));
    })
    .map((entry) => entry.url)
    .sort((left, right) => left.length - right.length || left.localeCompare(right));
  if (exact[0]) return exact[0];
  if (provider.kind !== "BASIC_LOCAL_GOVERNMENT") return null;
  const municipality = providerMunicipalityToken(provider.provider_name);
  if (!municipality) return null;
  const municipalityStem = municipality.slice(0, -1);
  const regionalCandidates = entries
    .filter((entry) => {
      if (!provider.regions.some((region) => entry.owner.includes(region))) {
        return false;
      }
      const compactTitle = entry.title.replaceAll(/\s+/g, "");
      const compactDescription = entry.description.replaceAll(/\s+/g, "");
      if (
        compactDescription.includes(compactProviderName) ||
        compactDescription.includes(`${compactProviderName}청`)
      ) {
        return true;
      }
      if (!compactTitle.includes(municipalityStem)) return false;
      return (
        compactTitle.includes(municipality) ||
        /(?:시|군|구)청$/.test(compactTitle) ||
        /(?:특례시|대표|대표누리집)$/.test(compactTitle)
      );
    })
    .sort((left, right) => {
      const leftDescription = left.description.replaceAll(/\s+/g, "");
      const rightDescription = right.description.replaceAll(/\s+/g, "");
      const leftScore = leftDescription.includes(compactProviderName) ? 0 : 1;
      const rightScore = rightDescription.includes(compactProviderName) ? 0 : 1;
      return (
        leftScore - rightScore ||
        left.url.length - right.url.length ||
        left.url.localeCompare(right.url)
      );
    });
  return regionalCandidates[0]?.url ?? null;
}

function providerMunicipalityToken(providerName: string): string | null {
  const token = providerName.split(/\s+/).at(-1) ?? "";
  return /(?:시|군|구)$/.test(token) ? token : null;
}

function matchDirectoryPortalProviders(
  entry: Gov24SiteEntry,
  targets: ReadonlyArray<ProviderIdentity & RegionalProviderClassification>,
  homepages: ReadonlyMap<string, string>,
): string[] {
  const combined = `${entry.title} ${entry.owner} ${entry.description}`;
  const entryHost = hostname(entry.url);
  const matches = new Set<string>();
  for (const provider of targets) {
    if (combined.includes(provider.provider_name)) {
      matches.add(provider.provider_name);
      continue;
    }
    const homepage = homepages.get(provider.provider_name);
    if (homepage) {
      const homepageHost = hostname(homepage);
      if (entryHost === homepageHost || entryHost.endsWith(`.${homepageHost}`)) {
        matches.add(provider.provider_name);
        continue;
      }
    }
    if (provider.kind !== "BASIC_LOCAL_GOVERNMENT") continue;
    const municipality = providerMunicipalityToken(provider.provider_name);
    if (!municipality || !combined.includes(municipality)) continue;
    if (
      provider.regions.some(
        (region) => entry.owner.includes(region) || combined.includes(region),
      )
    ) {
      matches.add(provider.provider_name);
    }
  }
  return [...matches].sort();
}

async function fetchTextPrefix(url: string): Promise<{
  response: Response;
  buffer: Buffer;
}> {
  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(8_000),
    headers: {
      "user-agent":
        "korea-public-data-census/0.1 (+bounded official homepage portal probe)",
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
      range: "bytes=0-262143",
    },
  });
  if (!response.body) return { response, buffer: Buffer.alloc(0) };
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = response.body.getReader();
  while (total < 262_144) {
    const result = await reader.read();
    if (result.done) break;
    const chunk = Buffer.from(result.value);
    const remaining = 262_144 - total;
    chunks.push(chunk.subarray(0, remaining));
    total += Math.min(chunk.length, remaining);
    if (chunk.length > remaining) break;
  }
  await reader.cancel().catch(() => undefined);
  return { response, buffer: Buffer.concat(chunks) };
}

function decodeHtml(buffer: Buffer, contentType: string): string {
  const ascii = buffer.subarray(0, 4096).toString("ascii");
  const charset =
    contentType.match(/charset\s*=\s*['\"]?([^;'\"\s]+)/i)?.[1] ??
    ascii.match(/charset\s*=\s*['\"]?([^;'\"\s/>]+)/i)?.[1] ??
    "utf-8";
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return buffer.toString("utf8");
  }
}

async function probeUrl(
  provider: ProviderIdentity,
  url: string,
): Promise<ProbeResult> {
  try {
    const { response, buffer } = await fetchTextPrefix(url);
    const contentType = response.headers.get("content-type") ?? "";
    const html = decodeHtml(buffer, contentType);
    const $ = load(html);
    const title = $("title").first().text().replaceAll(/\s+/g, " ").trim();
    const heading = $("h1, h2").first().text().replaceAll(/\s+/g, " ").trim();
    const errorText = `${title} ${heading} ${$("body").text().slice(0, 3000)}`;
    const positive =
      response.ok &&
      /text\/html|application\/xhtml\+xml/i.test(contentType) &&
      isRegionalDataPortalText(`${title} ${heading}`) &&
      !/(?:404|페이지를 찾을 수|잘못된 접근|존재하지 않는 페이지|서비스 준비중)/i.test(
        errorText,
      );
    let localPath: string | null = null;
    const contentHash = buffer.length > 0 ? sha256(buffer) : null;
    if (positive && contentHash) {
      const path = resolve(
        probeRawRoot,
        `${safeFileName(provider.provider_code)}-${safeFileName(hostname(response.url || url))}-${contentHash.slice(0, 12)}.html.gz`,
      );
      mkdirSync(probeRawRoot, { recursive: true });
      if (!existsSync(path)) writeFileSync(path, gzipSync(buffer, { level: 9 }));
      localPath = relativePath(path);
    }
    return {
      provider_code: provider.provider_code,
      provider_name: provider.provider_name,
      url,
      status: response.status,
      final_url: response.url || url,
      content_type: contentType,
      title,
      heading,
      positive,
      error: null,
      sha256: contentHash,
      byte_length: buffer.length,
      local_path: localPath,
    };
  } catch (error) {
    return {
      provider_code: provider.provider_code,
      provider_name: provider.provider_name,
      url,
      status: null,
      final_url: null,
      content_type: null,
      title: "",
      heading: "",
      positive: false,
      error: formatError(error),
      sha256: null,
      byte_length: 0,
      local_path: null,
    };
  }
}

function csvCell(value: unknown): string {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

const evidence = parseEvidence(
  JSON.parse(readFileSync(evidencePath, "utf8")) as unknown,
);
const database = openInventoryDatabase();

try {
  const latestRun = database
    .prepare(
      `SELECT run_id, finished_at, artifact_sha256, unique_count
       FROM crawl_run
       WHERE source_id = ? AND mode = 'IMPORT' AND status = 'COMPLETE'
       ORDER BY finished_at DESC, run_id DESC LIMIT 1`,
    )
    .get(sourceId) as unknown as LatestRunRow | undefined;
  if (!latestRun) throw new Error("완료된 공공데이터포털 월간 원장 run이 없습니다.");

  const providers = database
    .prepare(
      `SELECT observation.provider_code, observation.provider_name,
              COUNT(*) AS dataset_count
       FROM source_snapshot_member member
       JOIN source_observation observation
         ON observation.observation_id = member.observation_id
       WHERE member.run_id = ?
       GROUP BY observation.provider_code, observation.provider_name
       ORDER BY observation.provider_name, observation.provider_code`,
    )
    .all(latestRun.run_id) as unknown as ProviderIdentity[];
  if (providers.length !== expectedProviderCount) {
    throw new Error(
      `월간 원장 제공기관 수가 기대값 ${expectedProviderCount}와 다릅니다: ${providers.length}`,
    );
  }
  const lexicon = buildAdministrativeLexicon(
    providers.map((provider) => provider.provider_name),
  );
  const classified = providers.map((provider) => ({
    ...provider,
    ...classifyRegionalProvider(provider.provider_name, lexicon),
  }));
  const targets = classified.filter(
    (provider) => provider.kind !== "OUTSIDE_REGIONAL_FIRST_PASS",
  );
  const targetNameSet = new Set(targets.map((provider) => provider.provider_name));

  const gov24 = await collectGov24Directory();
  const gov24Unique = new Map<string, Gov24SiteEntry>();
  for (const entry of gov24.entries) {
    gov24Unique.set(`${entry.title}\0${entry.url}`, entry);
  }
  const gov24Entries = [...gov24Unique.values()];
  const homepages = new Map<string, string>();
  for (const provider of targets) {
    const homepage = homepageForProvider(provider, gov24Entries);
    if (homepage) homepages.set(provider.provider_name, homepage);
  }

  const curatedArtifacts: ArtifactEvidence[] = [];
  const curatedArtifactErrors: Array<{ portal_id: string; url: string; error: string }> = [];
  const uniqueCuratedUrls = new Map<string, PortalInput>();
  for (const portal of evidence.portals) {
    if (!uniqueCuratedUrls.has(portal.evidence_url)) {
      uniqueCuratedUrls.set(portal.evidence_url, portal);
    }
  }
  const curatedFetchResults = await mapInBatches(
    [...uniqueCuratedUrls.values()],
    5,
    async (portal) => {
      try {
        const result = await fetchCachedArtifact(
          portal.evidence_url,
          resolve(curatedRawRoot, `${safeFileName(portal.portal_id)}.html.gz`),
        );
        return { evidence: result.evidence, error: null };
      } catch (error) {
        return {
          evidence: null,
          error: {
            portal_id: portal.portal_id,
            url: portal.evidence_url,
            error: formatError(error),
          },
        };
      }
    },
  );
  for (const result of curatedFetchResults) {
    if (result.evidence) curatedArtifacts.push(result.evidence);
    if (result.error) curatedArtifactErrors.push(result.error);
  }
  const secondaryDirectory = evidence.directory_sources[1];
  if (secondaryDirectory) {
    try {
      const result = await fetchCachedArtifact(
        secondaryDirectory.url,
        resolve(rawRoot, "inu-data-portal-directory.pdf"),
      );
      curatedArtifacts.push(result.evidence);
    } catch (error) {
      curatedArtifactErrors.push({
        portal_id: "inu-data-portal-directory",
        url: secondaryDirectory.url,
        error: formatError(error),
      });
    }
  }

  const matchesByProvider = new Map<string, PortalMatch[]>();
  function addMatch(providerName: string, portal: PortalMatch): void {
    const matches = matchesByProvider.get(providerName) ?? [];
    if (!matches.some((match) => hostname(match.url) === hostname(portal.url))) {
      matches.push(portal);
      matches.sort((left, right) => left.portal_id.localeCompare(right.portal_id));
      matchesByProvider.set(providerName, matches);
    }
  }
  for (const portal of evidence.portals) {
    for (const providerName of portal.provider_names) {
      if (!targetNameSet.has(providerName)) continue;
      addMatch(providerName, {
        portal_id: portal.portal_id,
        portal_name: portal.portal_name,
        url: portal.url,
        evidence_url: portal.evidence_url,
        verification: portal.verification,
        discovery_method: "CURATED_OFFICIAL_REVIEW",
        canonical_source_id: portal.canonical_source_id,
        rationale: portal.rationale,
      });
    }
  }

  const knownPortalHosts = new Set(evidence.portals.map((portal) => hostname(portal.url)));
  const gov24PortalDiscoveries: Array<PortalMatch & { provider_names: string[] }> = [];
  for (const entry of gov24Entries) {
    if (!isRegionalDataPortalText(`${entry.title} ${entry.description}`)) continue;
    if (knownPortalHosts.has(hostname(entry.url))) continue;
    const providerNames = matchDirectoryPortalProviders(entry, targets, homepages);
    if (providerNames.length === 0) continue;
    const portal: PortalMatch & { provider_names: string[] } = {
      portal_id: `gov24-${sha256(hostname(entry.url)).slice(0, 16)}`,
      portal_name: entry.title,
      url: entry.url,
      evidence_url: entry.url,
      verification: "GOV24_OFFICIAL_SITE_DIRECTORY",
      discovery_method: "GOV24_DIRECTORY",
      canonical_source_id: null,
      rationale: `정부24 정부/지자체 누리집 전 목록에 ${entry.owner} 소관으로 등재: ${entry.description}`,
      provider_names: providerNames,
    };
    if (
      gov24PortalDiscoveries.some(
        (existing) => hostname(existing.url) === hostname(portal.url),
      )
    ) {
      continue;
    }
    gov24PortalDiscoveries.push(portal);
    knownPortalHosts.add(hostname(portal.url));
    for (const providerName of providerNames) addMatch(providerName, portal);
  }

  const probeTargets = targets.filter(
    (provider) =>
      homepages.has(provider.provider_name) &&
      !(matchesByProvider.get(provider.provider_name)?.length),
  );
  let probeResults: ProbeResult[] = [];
  if (runProbes) {
    const probeInputs = probeTargets.flatMap((provider) =>
      buildOfficialPortalProbeUrls(homepages.get(provider.provider_name)!).map(
        (url) => ({ provider, url }),
      ),
    );
    const probeKey = (providerCode: string, url: string): string =>
      `${providerCode}\0${url}`;
    const expectedKeys = new Set(
      probeInputs.map(({ provider, url }) => probeKey(provider.provider_code, url)),
    );
    const resultByKey = new Map<string, ProbeResult>();
    let reusedCompleteManifest = false;
    if (!refresh && existsSync(probeManifestPath)) {
      try {
        const previous = JSON.parse(
          readFileSync(probeManifestPath, "utf8"),
        ) as ProbeManifest;
        if (
          previous.version === "regional-provider-portal-probe-manifest-v1"
        ) {
          for (const result of previous.results) {
            const key = probeKey(result.provider_code, result.url);
            if (expectedKeys.has(key)) resultByKey.set(key, result);
          }
          reusedCompleteManifest =
            previous.executed && resultByKey.size === probeInputs.length;
        }
      } catch {
        resultByKey.clear();
      }
    }
    if (!reusedCompleteManifest) {
      const missingInputs = probeInputs.filter(
        ({ provider, url }) =>
          !resultByKey.has(probeKey(provider.provider_code, url)),
      );
      const probeBatchSize = 32;
      for (let index = 0; index < missingInputs.length; index += probeBatchSize) {
        const batch = missingInputs.slice(index, index + probeBatchSize);
        const batchResults = await Promise.all(
          batch.map(({ provider, url }) => probeUrl(provider, url)),
        );
        for (const result of batchResults) {
          resultByKey.set(probeKey(result.provider_code, result.url), result);
        }
        probeResults = probeInputs.flatMap(({ provider, url }) => {
          const result = resultByKey.get(probeKey(provider.provider_code, url));
          return result ? [result] : [];
        });
        const checkpoint: ProbeManifest = {
          version: "regional-provider-portal-probe-manifest-v1",
          generated_at: now,
          executed: false,
          complete: false,
          input_count: probeInputs.length,
          target_provider_count: probeTargets.length,
          results: probeResults,
        };
        writeFileSync(
          probeManifestPath,
          `${JSON.stringify(checkpoint, null, 2)}\n`,
          "utf8",
        );
        const completed = Math.min(index + batch.length, missingInputs.length);
        if (completed === missingInputs.length || completed % (probeBatchSize * 5) === 0) {
          console.error(
            `[regional-portal-probe] ${resultByKey.size}/${probeInputs.length} complete`,
          );
        }
      }
      probeResults = probeInputs.map(({ provider, url }) => {
        const result = resultByKey.get(probeKey(provider.provider_code, url));
        if (!result) {
          throw new Error(`프로브 체크포인트 결과 누락: ${provider.provider_code} ${url}`);
        }
        return result;
      });
      const completedManifest: ProbeManifest = {
        version: "regional-provider-portal-probe-manifest-v1",
        generated_at: now,
        executed: true,
        complete: true,
        input_count: probeInputs.length,
        target_provider_count: probeTargets.length,
        results: probeResults,
      };
      writeFileSync(
        probeManifestPath,
        `${JSON.stringify(completedManifest, null, 2)}\n`,
        "utf8",
      );
    } else {
      probeResults = probeInputs.map(({ provider, url }) =>
        resultByKey.get(probeKey(provider.provider_code, url))!,
      );
    }
  }
  const probeDiscoveries: Array<PortalMatch & { provider_names: string[] }> = [];
  for (const result of probeResults.filter((probe) => probe.positive)) {
    const finalUrl = result.final_url ?? result.url;
    if (knownPortalHosts.has(hostname(finalUrl))) continue;
    const portal: PortalMatch & { provider_names: string[] } = {
      portal_id: `probe-${sha256(hostname(finalUrl)).slice(0, 16)}`,
      portal_name: result.title || result.heading || `${result.provider_name} 데이터 포털 후보`,
      url: finalUrl,
      evidence_url: finalUrl,
      verification: "AUTOMATED_OFFICIAL_DOMAIN_PROBE_LEAD",
      discovery_method: "STANDARD_URL_PROBE",
      canonical_source_id: null,
      rationale:
        "정부24에 등재된 기관 공식 홈페이지를 기준으로 고정된 data/bigdata/opendata/openapi/insight 서브도메인·경로를 탐색했고 페이지 제목에서 데이터 포털/OpenAPI 표지를 확인했다. 수동 소유권 재검토가 필요하다.",
      provider_names: [result.provider_name],
    };
    probeDiscoveries.push(portal);
    knownPortalHosts.add(hostname(finalUrl));
    addMatch(result.provider_name, portal);
  }

  mkdirSync(resolve(repositoryRoot, "inventory/exports"), { recursive: true });
  mkdirSync(resolve(repositoryRoot, "inventory/reports"), { recursive: true });
  mkdirSync(resolve(repositoryRoot, "inventory/discovery/passes"), {
    recursive: true,
  });
  const providerReviewMap = new Map(
    evidence.provider_reviews.map((review) => [review.provider_name, review]),
  );
  const coverage = classified.map((provider) => {
    const portalMatches = matchesByProvider.get(provider.provider_name) ?? [];
    const homepage = homepages.get(provider.provider_name) ?? null;
    const override = providerReviewMap.get(provider.provider_name);
    let reviewState: string;
    let reviewRationale: string;
    if (portalMatches.length > 0) {
      reviewState = portalMatches.some(
        (portal) => portal.verification === "OWNER_PAGE_CONFIRMED",
      )
        ? "PORTAL_CONFIRMED_OFFICIAL"
        : "PORTAL_OFFICIAL_DIRECTORY_OR_PROBE_LEAD";
      reviewRationale = `${portalMatches.length}개 데이터 전용 포털/OpenAPI 근거가 연결됨`;
    } else if (override) {
      reviewState = override.status;
      reviewRationale = override.rationale;
    } else if (provider.kind === "OUTSIDE_REGIONAL_FIRST_PASS") {
      reviewState = "OUTSIDE_REGIONAL_FIRST_PASS";
      reviewRationale = provider.rationale;
    } else if (!homepage) {
      reviewState = "UNREVIEWED_NO_GOV24_HOMEPAGE_MATCH";
      reviewRationale =
        "원장 기관명과 정확히 일치하는 정부24 공식 누리집 항목을 찾지 못해 표준 URL 탐색을 수행할 수 없음";
    } else if (!runProbes) {
      reviewState = "PENDING_STANDARD_OFFICIAL_URL_PROBES";
      reviewRationale =
        "정부24 공식 누리집은 대조했으나 data/bigdata/opendata/openapi 표준 경로 탐색을 아직 실행하지 않음";
    } else {
      reviewState = "NO_PORTAL_DETECTED_BY_REVIEWED_METHODS";
      reviewRationale =
        "정부24 전 목록·국립대 포털 목록·고정된 공식 홈페이지 경로 탐색에서 데이터 전용 표지를 찾지 못함. 포털 부재의 확정 판정이 아니라 추가 수동 검색 대상임";
    }
    return {
      provider_code: provider.provider_code,
      provider_name: provider.provider_name,
      dataset_count: provider.dataset_count,
      regional_kind: provider.kind,
      regions: provider.regions,
      classification_rationale: provider.rationale,
      official_homepage_url: homepage,
      review_state: reviewState,
      review_rationale: reviewRationale,
      portals: portalMatches,
    };
  });

  const exportObject = {
    version: "regional-provider-portal-coverage-v1",
    generated_at: now,
    epoch_id: epochId,
    source_run: latestRun,
    provider_pair_count: providers.length,
    expected_provider_pair_count: expectedProviderCount,
    current_top_level_regions: currentTopLevelRegions,
    gov24: {
      reported_total: gov24.reportedTotal,
      parsed_entry_count: gov24.entries.length,
      unique_entry_count: gov24Entries.length,
      exact_target_homepage_matches: homepages.size,
      regional_data_portal_discoveries: gov24PortalDiscoveries.length,
    },
    probes: {
      executed: runProbes,
      target_provider_count: probeTargets.length,
      attempted_url_count: probeResults.length,
      positive_url_count: probeResults.filter((probe) => probe.positive).length,
      error_count: probeResults.filter((probe) => probe.error !== null).length,
    },
    coverage,
  };
  const exportJson = `${JSON.stringify(exportObject, null, 2)}\n`;
  writeFileSync(exportJsonPath, exportJson, "utf8");
  const csvHeaders = [
    "provider_code",
    "provider_name",
    "dataset_count",
    "regional_kind",
    "regions",
    "official_homepage_url",
    "review_state",
    "portal_ids",
    "portal_urls",
    "review_rationale",
  ];
  const csv = [
    csvHeaders.join(","),
    ...coverage.map((row) =>
      [
        row.provider_code,
        row.provider_name,
        row.dataset_count,
        row.regional_kind,
        row.regions.join("|"),
        row.official_homepage_url ?? "",
        row.review_state,
        row.portals.map((portal) => portal.portal_id).join("|"),
        row.portals.map((portal) => portal.url).join("|"),
        row.review_rationale,
      ]
        .map(csvCell)
        .join(","),
    ),
  ].join("\r\n");
  writeFileSync(exportCsvPath, `${csv}\r\n`, "utf8");

  const existingProbeManifestMatches =
    !refresh &&
    runProbes &&
    existsSync(probeManifestPath) &&
    (() => {
      try {
        const previous = JSON.parse(
          readFileSync(probeManifestPath, "utf8"),
        ) as ProbeManifest;
        return (
          previous.executed &&
          previous.target_provider_count === probeTargets.length &&
          JSON.stringify(previous.results) === JSON.stringify(probeResults)
        );
      } catch {
        return false;
      }
    })();
  if (!existingProbeManifestMatches) {
    const probeManifest: ProbeManifest = {
      version: "regional-provider-portal-probe-manifest-v1",
      generated_at: now,
      executed: runProbes,
      target_provider_count: probeTargets.length,
      results: probeResults,
    };
    writeFileSync(
      probeManifestPath,
      `${JSON.stringify(probeManifest, null, 2)}\n`,
      "utf8",
    );
  }
  const gov24ManifestPath = resolve(rawRoot, "gov24-manifest.json");
  writeFileSync(
    gov24ManifestPath,
    `${JSON.stringify(
      {
        version: "gov24-site-directory-snapshot-v1",
        generated_at: now,
        reported_total: gov24.reportedTotal,
        parsed_entry_count: gov24.entries.length,
        unique_entry_count: gov24Entries.length,
        artifacts: gov24.artifacts,
        entries: gov24Entries,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const discoveryFindings = new Map<
    string,
    {
      finding_id: string;
      canonical_source_id: string | null;
      name: string;
      url: string;
      evidence_url: string;
      disposition: "DUPLICATE" | "UNRESOLVED";
      rationale: string;
    }
  >();
  for (const portal of evidence.portals) {
    const host = hostname(portal.url);
    discoveryFindings.set(host, {
      finding_id: portal.portal_id,
      canonical_source_id: portal.canonical_source_id,
      name: portal.portal_name,
      url: portal.url,
      evidence_url: portal.evidence_url,
      disposition: portal.canonical_source_id ? "DUPLICATE" : "UNRESOLVED",
      rationale: portal.rationale,
    });
  }
  for (const portal of [...gov24PortalDiscoveries, ...probeDiscoveries]) {
    const host = hostname(portal.url);
    if (discoveryFindings.has(host)) continue;
    discoveryFindings.set(host, {
      finding_id: portal.portal_id,
      canonical_source_id: null,
      name: portal.portal_name,
      url: portal.url,
      evidence_url: portal.evidence_url,
      disposition: "UNRESOLVED",
      rationale: portal.rationale,
    });
  }
  const reviewCounts = Object.fromEntries(
    [...new Set(coverage.map((row) => row.review_state))]
      .sort()
      .map((state) => [
        state,
        coverage.filter((row) => row.review_state === state).length,
      ]),
  );
  const kindCounts = Object.fromEntries(
    [...new Set(coverage.map((row) => row.regional_kind))]
      .sort()
      .map((kind) => [
        kind,
        coverage.filter((row) => row.regional_kind === kind).length,
      ]),
  );
  const unmatchedConfiguredProviderNames = [
    ...new Set(evidence.portals.flatMap((portal) => portal.provider_names)),
  ]
    .filter((providerName) => !targetNameSet.has(providerName))
    .sort();
  const pass = {
    version: "source-discovery-pass-v1",
    pass_id: "regional-provider-official-portal-audit-20260718-pass1",
    epoch_id: epochId,
    pass_name: "월간 원장 1,117개 제공기관 기반 지역 공공데이터 포털 공식 근거 전수 대조 1차",
    method_family: "REGIONAL_PROVIDER_OFFICIAL_DIRECTORY_AUDIT",
    independence_basis:
      "공공데이터포털 월간 원장의 제공기관 집합을 모집단으로 고정하고, registry가 아닌 정부24 정부·지자체 누리집 전 페이지와 국립 인천대학교 공식 데이터 포털 참고 목록, 각 소유기관 공식 페이지 및 공식 도메인의 고정 URL 탐색을 대조했다.",
    started_at: now,
    finished_at: utcNow(),
    status: "PARTIAL",
    raw_evidence: [
      {
        source_run_id: latestRun.run_id,
        source_artifact_sha256: latestRun.artifact_sha256,
        provider_pair_count: providers.length,
        expected_provider_pair_count: expectedProviderCount,
      },
      {
        path: relativePath(gov24ManifestPath),
        sha256: sha256(readFileSync(gov24ManifestPath)),
        reported_total: gov24.reportedTotal,
        parsed_entry_count: gov24.entries.length,
        artifact_count: gov24.artifacts.length,
      },
      {
        path: relativePath(exportJsonPath),
        sha256: sha256(exportJson),
        provider_pair_count: providers.length,
        regional_target_count: targets.length,
      },
      {
        path: relativePath(exportCsvPath),
        sha256: sha256(readFileSync(exportCsvPath)),
      },
      {
        path: relativePath(probeManifestPath),
        sha256: sha256(readFileSync(probeManifestPath)),
        executed: runProbes,
        attempted_url_count: probeResults.length,
      },
      {
        directory_sources: evidence.directory_sources,
        curated_artifact_count: curatedArtifacts.length,
        curated_artifact_errors: curatedArtifactErrors,
      },
    ],
    notes:
      "PARTIAL은 검색 일부를 전수로 과장하지 않기 위한 상태다. 이 패스는 1,117개 원장 제공기관의 분류·정부24 전 목록 대조 범위는 보존하지만, 지방공기업 후보의 소유관계와 표준 URL에 없는 별도 포털, 자동 탐색 무응답 기관은 추가 수동 검토가 필요하다.",
    findings: [...discoveryFindings.values()].sort((left, right) =>
      left.finding_id.localeCompare(right.finding_id),
    ),
  };
  writeFileSync(discoveryPassPath, `${JSON.stringify(pass, null, 2)}\n`, "utf8");

  const report = {
    version: "regional-provider-portal-audit-report-v1",
    generated_at: now,
    source_run: latestRun,
    provider_pair_count: providers.length,
    regional_target_count: targets.length,
    classification_counts: kindCounts,
    review_counts: reviewCounts,
    gov24: exportObject.gov24,
    probes: exportObject.probes,
    configured_portal_count: evidence.portals.length,
    gov24_new_portal_count: gov24PortalDiscoveries.length,
    probe_new_portal_count: probeDiscoveries.length,
    finding_count: discoveryFindings.size,
    unresolved_finding_count: [...discoveryFindings.values()].filter(
      (finding) => finding.disposition === "UNRESOLVED",
    ).length,
    curated_artifact_error_count: curatedArtifactErrors.length,
    unmatched_configured_provider_names: unmatchedConfiguredProviderNames,
    output: {
      coverage_json: relativePath(exportJsonPath),
      coverage_csv: relativePath(exportCsvPath),
      discovery_pass: relativePath(discoveryPassPath),
      gov24_manifest: relativePath(gov24ManifestPath),
      probe_manifest: relativePath(probeManifestPath),
    },
  };
  const reportPath = resolve(
    repositoryRoot,
    `inventory/reports/regional-provider-portal-audit-${compactTimestamp()}.json`,
  );
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(
    JSON.stringify({ ...report, report_path: relativePath(reportPath) }, null, 2),
  );
} finally {
  database.close();
}
