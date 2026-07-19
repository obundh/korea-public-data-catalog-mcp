import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { relative, resolve } from "node:path";

import {
  compactTimestamp,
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

interface RegistrySource {
  source_id: string;
  base_url: string;
  enumeration_url: string | null;
  enabled: boolean;
  review_state: string;
}

interface PlatformDefinition {
  findingId: string;
  name: string;
  hostname: string;
}

const platforms: PlatformDefinition[] = [
  { findingId: "integrated-map", name: "통합 데이터지도", hostname: "bigdata-map.kr" },
  { findingId: "finance", name: "금융 빅데이터 플랫폼", hostname: "bigdata-finance.kr" },
  { findingId: "environment", name: "환경 빅데이터 플랫폼", hostname: "bigdata-environment.kr" },
  { findingId: "culture", name: "문화 빅데이터 플랫폼", hostname: "bigdata-culture.kr" },
  { findingId: "transportation", name: "교통 빅데이터 플랫폼", hostname: "bigdata-transportation.kr" },
  { findingId: "healthcare", name: "헬스케어 빅데이터 플랫폼", hostname: "bigdata-cancer.kr" },
  { findingId: "market", name: "유통·소비 빅데이터 플랫폼", hostname: "bigdata-market.kr" },
  { findingId: "telecom", name: "통신 빅데이터 플랫폼", hostname: "bigdata-telecom.kr" },
  { findingId: "sme", name: "중소·중견기업 빅데이터 플랫폼", hostname: "bigdata-sme.kr" },
  { findingId: "region", name: "지역경제 빅데이터 플랫폼", hostname: "bigdata-region.kr" },
  { findingId: "forest", name: "산림 빅데이터 플랫폼", hostname: "bigdata-forest.kr" },
  { findingId: "agrofood", name: "농식품 빅데이터 플랫폼", hostname: "bigdata-agrofood.kr" },
  { findingId: "digital-industry", name: "디지털 산업혁신 빅데이터 플랫폼", hostname: "bigdata-dx.kr" },
  { findingId: "lifelog", name: "라이프로그 빅데이터 플랫폼", hostname: "bigdata-lifelog.kr" },
  { findingId: "fire-safety", name: "소방안전 빅데이터 플랫폼", hostname: "bigdata-119.kr" },
  { findingId: "policing", name: "스마트치안 빅데이터 플랫폼", hostname: "bigdata-policing.kr" },
  { findingId: "marine", name: "해양수산 빅데이터 플랫폼", hostname: "bigdata-sea.kr" },
  { findingId: "infectious-disease", name: "감염병 빅데이터 플랫폼", hostname: "bigdata-covid.kr" },
  { findingId: "geospatial", name: "공간융합 빅데이터 플랫폼", hostname: "bigdata-geo.kr" },
  { findingId: "realestate", name: "부동산 빅데이터 플랫폼", hostname: "bigdata-realestate.kr" },
  { findingId: "smartfarm", name: "스마트팜 빅데이터 플랫폼", hostname: "n-farm.kr" },
  { findingId: "coast", name: "연안 빅데이터 플랫폼", hostname: "bigdata-coast.kr" },
];

const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const startedAt = utcNow();
const passId =
  process.env.SOURCE_DISCOVERY_PASS_ID ??
  `nia-bigdata-platform-taxonomy-${compactTimestamp()}`;
const officialPageUrl =
  "https://www.nia.or.kr/site/nia_kor/ex/bbs/View.do?bcIdx=27287&cbIdx=26537";
const officialPdfUrl =
  "https://www.nia.or.kr/common/board/Download.do?bcIdx=27287&cbIdx=26537&fileNo=1";
const rawDirectory = resolve(
  repositoryRoot,
  "inventory/raw/source-discovery/official-nia-bigdata-platform-taxonomy",
  passId,
);
const discoveryDirectory = resolve(repositoryRoot, "inventory/discovery/passes");
const reportDirectory = resolve(repositoryRoot, "inventory/reports");
mkdirSync(rawDirectory, { recursive: true });
mkdirSync(discoveryDirectory, { recursive: true });
mkdirSync(reportDirectory, { recursive: true });

function download(url: string, redirects = 0): Promise<Buffer> {
  if (redirects > 5) return Promise.reject(new Error("Too many redirects"));
  return new Promise((resolvePromise, reject) => {
    const target = new URL(url);
    const operation = request(
      target,
      {
        headers: {
          "user-agent":
            "korea-public-data-census/0.1 (+official taxonomy audit)",
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          response.resume();
          const redirected = new URL(response.headers.location, target).toString();
          download(redirected, redirects + 1).then(resolvePromise, reject);
          return;
        }
        if (status !== 200) {
          response.resume();
          reject(new Error(`Official NIA download returned HTTP ${status}`));
          return;
        }
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolvePromise(Buffer.concat(chunks)));
        response.on("error", reject);
      },
    );
    operation.setTimeout(120_000, () =>
      operation.destroy(new Error("Official NIA download timed out")),
    );
    operation.on("error", reject);
    operation.end();
  });
}

const [officialPage, officialPdf] = await Promise.all([
  download(officialPageUrl),
  download(officialPdfUrl),
]);
if (!officialPdf.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
  throw new Error("Official NIA attachment is not a PDF");
}
const officialPagePath = resolve(rawDirectory, "nia-official-page.html");
const officialPdfPath = resolve(rawDirectory, "nia-2024-brochure.pdf");
writeFileSync(officialPagePath, officialPage);
writeFileSync(officialPdfPath, officialPdf);

const python = spawnSync(
  "python",
  [
    "-c",
    "from pypdf import PdfReader; import sys; p=PdfReader(sys.argv[1]); assert len(p.pages) >= 84; print(p.pages[83].extract_text())",
    officialPdfPath,
  ],
  {
    encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    maxBuffer: 10 * 1024 * 1024,
  },
);
if (python.status !== 0) {
  throw new Error(`Failed to extract NIA brochure page 84: ${python.stderr}`);
}
const page84Text = python.stdout;
const page84Path = resolve(rawDirectory, "brochure-page-84.txt");
writeFileSync(page84Path, page84Text, "utf8");
const extractedHostnames = [
  ...new Set(
    [...page84Text.matchAll(/(?:www\.)?((?:bigdata-[a-z0-9]+|n-farm)\.kr)/gi)].map(
      (match) => match[1]!.toLowerCase(),
    ),
  ),
].sort();
const expectedHostnames = platforms.map((platform) => platform.hostname).sort();
const missingHostnames = expectedHostnames.filter(
  (hostname) => !extractedHostnames.includes(hostname),
);
const unexpectedHostnames = extractedHostnames.filter(
  (hostname) => !expectedHostnames.includes(hostname),
);
if (missingHostnames.length > 0 || unexpectedHostnames.length > 0) {
  throw new Error(
    `NIA page-84 domain reconciliation failed: missing=${missingHostnames.join(",")}; unexpected=${unexpectedHostnames.join(",")}`,
  );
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
    const related = sourceIdsByDomain.get(domain) ?? new Set<string>();
    related.add(source.source_id);
    sourceIdsByDomain.set(domain, related);
  }
}

const assignedSourceIds = new Set<string>();
const findings: DiscoveryFindingInput[] = platforms.map((platform) => {
  const exactMatches = [
    ...(sourceIdsByExactHost.get(platform.hostname) ?? new Set<string>()),
  ];
  const domainMatches = [
    ...(sourceIdsByDomain.get(platform.hostname) ?? new Set<string>()),
  ];
  const matches = exactMatches.length > 0 ? exactMatches : domainMatches;
  const canonicalSourceId = matches.length === 1 ? matches[0]! : null;
  let disposition: DiscoveryFindingInput["disposition"] = "UNRESOLVED";
  if (canonicalSourceId !== null) {
    disposition = assignedSourceIds.has(canonicalSourceId)
      ? "DUPLICATE"
      : "IN_SCOPE";
    assignedSourceIds.add(canonicalSourceId);
  }
  return {
    finding_id: `nia-bigdata-platform-${platform.findingId}`,
    canonical_source_id: canonicalSourceId,
    name: platform.name,
    url: `https://${platform.hostname}/`,
    evidence_url: officialPageUrl,
    disposition,
    rationale:
      canonicalSourceId === null
        ? `NIA 공식 2024 빅데이터 플랫폼·센터 브로셔 p84의 도메인 현황에 등재됨. registry exact/domain match=${matches.join(",") || "none"}`
        : `NIA 공식 브로셔 p84 등재 도메인이 registry source ${canonicalSourceId}와 일치한다.`,
  };
});

const finishedAt = utcNow();
const pass: DiscoveryPassInput = {
  version: "source-discovery-pass-v1",
  pass_id: passId,
  epoch_id: epochId,
  pass_name: "NIA 공식 빅데이터 플랫폼 21개 분야·통합지도 전수 명부",
  method_family: "OFFICIAL_NIA_PLATFORM_TAXONOMY",
  independence_basis:
    "NIA가 발행한 공식 사업 브로셔의 도메인 현황 페이지를 원문 PDF에서 직접 추출·검산하며, data.go.kr 링크나 기존 registry를 발견 입력으로 사용하지 않는다.",
  started_at: startedAt,
  finished_at: finishedAt,
  status: "COMPLETE",
  raw_evidence: [
    {
      official_page_url: officialPageUrl,
      official_pdf_url: officialPdfUrl,
      official_page_path: relative(repositoryRoot, officialPagePath).replaceAll(
        "\\",
        "/",
      ),
      official_page_sha256: sha256(officialPage),
      official_pdf_path: relative(repositoryRoot, officialPdfPath).replaceAll(
        "\\",
        "/",
      ),
      official_pdf_sha256: sha256(officialPdf),
      official_pdf_bytes: officialPdf.byteLength,
      extracted_page: 84,
      extracted_page_path: relative(repositoryRoot, page84Path).replaceAll(
        "\\",
        "/",
      ),
      extracted_page_sha256: sha256(page84Text),
      reconciled_domains: extractedHostnames.length,
      expected_domains: expectedHostnames.length,
      missing_domains: missingHostnames,
      unexpected_domains: unexpectedHostnames,
    },
  ],
  notes:
    "공식 브로셔에 기재된 통합지도 1개와 분야별 플랫폼 21개 도메인을 모두 추출했다. 이후 변경 도메인·redirect와 현재 catalog 범위는 후보 판정 단계에서 별도 보존한다.",
  findings,
};
parseDiscoveryPass(pass);
const passPath = resolve(discoveryDirectory, `${passId}.json`);
writeFileSync(passPath, `${JSON.stringify(pass, null, 2)}\n`, "utf8");
const report = {
  report_version: "nia-bigdata-platform-taxonomy-v1",
  generated_at: finishedAt,
  pass_id: passId,
  status: "COMPLETE",
  counts: {
    official_domains: extractedHostnames.length,
    expected_domains: expectedHostnames.length,
    in_scope_registry_matches: findings.filter(
      (finding) => finding.disposition === "IN_SCOPE",
    ).length,
    unresolved: findings.filter(
      (finding) => finding.disposition === "UNRESOLVED",
    ).length,
  },
  official_pdf_sha256: sha256(officialPdf),
  extracted_page_sha256: sha256(page84Text),
  pass_path: relative(repositoryRoot, passPath).replaceAll("\\", "/"),
};
const reportPath = resolve(
  reportDirectory,
  `nia-bigdata-platform-taxonomy-${compactTimestamp()}.json`,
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
