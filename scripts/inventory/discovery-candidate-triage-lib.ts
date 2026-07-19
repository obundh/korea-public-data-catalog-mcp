import { createHash } from "node:crypto";

import { terminalProviderReviewStatuses } from "./provider-source-review-lib.js";
import { isRegionalDataPortalText } from "./regional-provider-portal-lib.js";
import {
  normalizeDiscoveryUrl,
  registrableDomain,
} from "./source-universe-lib.js";

export const discoveryCandidateTriageClassifications = [
  "OFFICIAL_SOURCE",
  "REGISTRY_EXACT_ALIAS",
  "REGISTRY_DOMAIN_ALIAS",
  "CLOSED_OR_MOVED",
  "NON_SOURCE_OR_CONTENT_LINK",
  "REVIEW_REQUIRED",
] as const;

export type DiscoveryCandidateTriageClassification =
  (typeof discoveryCandidateTriageClassifications)[number];

export interface DiscoveryCandidateInput {
  candidate_id: string;
  name: string;
  url: string;
  discovered_from: string;
  status: string;
  reason: string;
  first_seen_at: string;
  last_reviewed_at: string | null;
}

export interface RegistrySourceInput {
  source_id: string;
  name: string;
  base_url: string;
  enumeration_url: string | null;
}

export interface ProviderReviewInput {
  provider_name: string;
  review_status: string;
  canonical_source_ids: string[];
}

export interface DiscoveryFindingEvidenceInput {
  pass_id: string;
  pass_status: string;
  method_family: string;
  normalized_url: string;
  disposition: string;
  canonical_source_id: string | null;
  rationale: string;
}

export interface CandidateTriageContext {
  candidates: readonly DiscoveryCandidateInput[];
  registrySources: readonly RegistrySourceInput[];
  providerReviews?: readonly ProviderReviewInput[];
  findingEvidence?: readonly DiscoveryFindingEvidenceInput[];
}

export interface CandidateTriageDecision {
  candidate_id: string;
  name: string;
  url: string;
  normalized_url: string;
  hostname: string;
  registrable_domain: string;
  discovered_from: string;
  candidate_reason: string;
  classification: DiscoveryCandidateTriageClassification;
  confidence: "DETERMINISTIC" | "MANUAL_REVIEW";
  rule_id: string;
  rationale: string;
  canonical_source_ids: string[];
  replacement_urls: string[];
  provider_review_signals: Array<{
    provider_name: string;
    review_status: string;
    canonical_source_ids: string[];
  }>;
}

export interface CandidateTriageReport {
  report_version: "source-discovery-candidate-triage-dry-run-v1";
  rules_version: "source-discovery-candidate-triage-rules-v1";
  generated_at: string;
  input: {
    candidate_count: number;
    registry_source_count: number;
    provider_review_count: number;
    finding_evidence_count: number;
    input_sha256: string;
  };
  summary: {
    classification_counts: Record<DiscoveryCandidateTriageClassification, number>;
    auto_classified_count: number;
    manual_review_required_count: number;
    coverage_complete: boolean;
  };
  false_positive_guardrails: string[];
  decisions: CandidateTriageDecision[];
  manual_review_queue: CandidateTriageDecision[];
}

const externalTargetPass =
  "source_discovery_pass:data-go-external-file-targets-full-20260718-pass3";
const regionalAuditPass =
  "source_discovery_pass:regional-provider-official-portal-audit-20260718-pass1";
const currentNiaAuditPrefix =
  "source_discovery_pass:nia-sector-platform-current-audit-";
const historicNiaTaxonomyPrefix =
  "source_discovery_pass:nia-bigdata-platform-taxonomy-";
const officialWebSweepPrefix =
  "source_discovery_pass:official-web-portal-sweep-";

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function normalizedCandidateName(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function providerNamesFromReason(reason: string): string[] {
  const marker = "providers=";
  const index = reason.lastIndexOf(marker);
  if (index < 0) return [];
  return uniqueSorted(
    reason
      .slice(index + marker.length)
      .split("|")
      .map((value) => value.trim())
      .filter(Boolean),
  );
}

function registryUrls(source: RegistrySourceInput): string[] {
  return [source.base_url, source.enumeration_url]
    .filter((value): value is string => value !== null)
    .map(normalizeDiscoveryUrl);
}

function officialNiaState(reason: string): string {
  return reason.split(";", 1)[0]?.trim() ?? "";
}

function hasDirectRegionalCatalogEvidence(candidate: DiscoveryCandidateInput): boolean {
  if (!isRegionalDataPortalText(`${candidate.name} ${candidate.reason}`)) {
    return false;
  }
  if (
    /수동 소유권 재검토|승계·현행화 여부|추가 확인이 필요/.test(
      candidate.reason,
    )
  ) {
    return false;
  }
  return /(?:데이터 조회|다운로드|공공데이터 목록|파일·API 카탈로그|공공·민간 파일·API 카탈로그|공공데이터를 개방|OpenAPI (?:목록|이용|카탈로그|개발자 공간|통합 창구)|데이터셋|자체 카탈로그|파일데이터|파일·OpenAPI|파일·시트·지도·OpenAPI|데이터 검색|데이터광장|수집·분석·시각화|데이터 서비스|공공데이터 제공 포털|전용 카탈로그)/.test(
    candidate.reason,
  );
}

function hasOfficialWebSourceEvidence(candidate: DiscoveryCandidateInput): boolean {
  const reason = candidate.reason;
  if (
    /소유권.*재검증|공개 데이터 범위.*재검증|법적 범위.*판정|공공데이터인지|카탈로그인지|범위 포함 여부|관계.*확인해야/.test(
      reason,
    )
  ) {
    return false;
  }
  return /공식 사이트가 .*Open API를 별도 제공|다른 인증키·호출정책으로 .*독립 API catalog|공공데이터포털 LINK API가 .*자체 Open API 경로/.test(
    reason,
  );
}

function inputHash(context: CandidateTriageContext): string {
  const stable = {
    candidates: [...context.candidates].sort((a, b) =>
      a.candidate_id.localeCompare(b.candidate_id),
    ),
    registry_sources: [...context.registrySources].sort((a, b) =>
      a.source_id.localeCompare(b.source_id),
    ),
    provider_reviews: [...(context.providerReviews ?? [])].sort((a, b) =>
      `${a.provider_name}\0${a.review_status}`.localeCompare(
        `${b.provider_name}\0${b.review_status}`,
      ),
    ),
    finding_evidence: [...(context.findingEvidence ?? [])].sort((a, b) =>
      `${a.pass_id}\0${a.normalized_url}\0${a.disposition}`.localeCompare(
        `${b.pass_id}\0${b.normalized_url}\0${b.disposition}`,
      ),
    ),
  };
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

function decision(
  candidate: DiscoveryCandidateInput,
  classification: DiscoveryCandidateTriageClassification,
  ruleId: string,
  rationale: string,
  canonicalSourceIds: Iterable<string> = [],
  replacementUrls: Iterable<string> = [],
  providerReviewSignals: CandidateTriageDecision["provider_review_signals"] = [],
): CandidateTriageDecision {
  const normalizedUrl = normalizeDiscoveryUrl(candidate.url);
  return {
    candidate_id: candidate.candidate_id,
    name: candidate.name,
    url: candidate.url,
    normalized_url: normalizedUrl,
    hostname: new URL(normalizedUrl).hostname,
    registrable_domain: registrableDomain(normalizedUrl),
    discovered_from: candidate.discovered_from,
    candidate_reason: candidate.reason,
    classification,
    confidence:
      classification === "REVIEW_REQUIRED"
        ? "MANUAL_REVIEW"
        : "DETERMINISTIC",
    rule_id: ruleId,
    rationale,
    canonical_source_ids: uniqueSorted(canonicalSourceIds),
    replacement_urls: uniqueSorted(
      [...replacementUrls].map(normalizeDiscoveryUrl),
    ),
    provider_review_signals: [...providerReviewSignals].sort((a, b) =>
      a.provider_name.localeCompare(b.provider_name),
    ),
  };
}

export function classifyDiscoveryCandidates(
  context: CandidateTriageContext,
): CandidateTriageDecision[] {
  const candidates = [...context.candidates].sort((a, b) =>
    a.candidate_id.localeCompare(b.candidate_id),
  );
  const candidateIds = new Set<string>();
  for (const candidate of candidates) {
    if (candidateIds.has(candidate.candidate_id)) {
      throw new Error(`Duplicate candidate_id: ${candidate.candidate_id}`);
    }
    candidateIds.add(candidate.candidate_id);
    if (!['NEW', 'VERIFYING'].includes(candidate.status)) {
      throw new Error(
        `Dry-run triage only accepts NEW/VERIFYING candidates: ${candidate.candidate_id}`,
      );
    }
  }

  const exactRegistry = new Map<string, Set<string>>();
  const hostnameRegistry = new Map<string, Set<string>>();
  for (const source of context.registrySources) {
    for (const url of registryUrls(source)) {
      const exact = exactRegistry.get(url) ?? new Set<string>();
      exact.add(source.source_id);
      exactRegistry.set(url, exact);
      const hostname = new URL(url).hostname;
      const host = hostnameRegistry.get(hostname) ?? new Set<string>();
      host.add(source.source_id);
      hostnameRegistry.set(hostname, host);
    }
  }

  const reviewsByProvider = new Map<string, ProviderReviewInput[]>();
  for (const review of context.providerReviews ?? []) {
    const list = reviewsByProvider.get(review.provider_name) ?? [];
    list.push(review);
    reviewsByProvider.set(review.provider_name, list);
  }
  const findingsByUrl = new Map<string, DiscoveryFindingEvidenceInput[]>();
  for (const finding of context.findingEvidence ?? []) {
    const url = normalizeDiscoveryUrl(finding.normalized_url);
    const list = findingsByUrl.get(url) ?? [];
    list.push(finding);
    findingsByUrl.set(url, list);
  }
  const currentNiaByName = new Map<string, DiscoveryCandidateInput[]>();
  for (const candidate of candidates.filter((item) =>
    item.discovered_from.startsWith(currentNiaAuditPrefix),
  )) {
    const name = normalizedCandidateName(candidate.name);
    const list = currentNiaByName.get(name) ?? [];
    list.push(candidate);
    currentNiaByName.set(name, list);
  }

  return candidates.map((candidate) => {
    const normalizedUrl = normalizeDiscoveryUrl(candidate.url);
    const exactSourceIds = exactRegistry.get(normalizedUrl) ?? new Set<string>();
    if (exactSourceIds.size > 0) {
      return decision(
        candidate,
        "REGISTRY_EXACT_ALIAS",
        "REGISTRY_EXACT_URL",
        "후보 URL이 registry의 base_url 또는 enumeration_url과 정규화 후 완전히 일치한다.",
        exactSourceIds,
      );
    }

    const hostname = new URL(normalizedUrl).hostname;
    const hostnameSourceIds = hostnameRegistry.get(hostname) ?? new Set<string>();
    if (hostnameSourceIds.size === 1) {
      return decision(
        candidate,
        "REGISTRY_DOMAIN_ALIAS",
        "REGISTRY_EXACT_HOSTNAME",
        "후보가 registry의 단일 source와 동일한 정확한 hostname을 사용한다. 경로·query 차이는 해당 source 내부 landing page로 보존한다.",
        hostnameSourceIds,
      );
    }
    if (hostnameSourceIds.size > 1) {
      return decision(
        candidate,
        "REVIEW_REQUIRED",
        "REGISTRY_HOSTNAME_AMBIGUOUS",
        "동일 hostname이 둘 이상의 registry source 경계에 사용되어 자동 별칭 판정이 안전하지 않다.",
        hostnameSourceIds,
      );
    }

    if (candidate.discovered_from.startsWith(historicNiaTaxonomyPrefix)) {
      const replacements = (currentNiaByName.get(
        normalizedCandidateName(candidate.name),
      ) ?? []).filter((item) => item.candidate_id !== candidate.candidate_id);
      if (replacements.length > 0) {
        return decision(
          candidate,
          "CLOSED_OR_MOVED",
          "NIA_HISTORIC_DOMAIN_REPLACED",
          "2024 NIA 명부의 역사적 도메인과 같은 플랫폼명이 최신 NIA 현행성 감사에서 다른 현행·대체 URL로 확인됐다.",
          [],
          replacements.map((item) => item.url),
        );
      }
    }

    const niaState = officialNiaState(candidate.reason);
    if (niaState === "HISTORIC_DOMAIN_UNLISTED_UNREACHABLE") {
      return decision(
        candidate,
        "CLOSED_OR_MOVED",
        "NIA_HISTORIC_UNLISTED_UNREACHABLE",
        "최신 NIA 현행성 감사에서 역사적 도메인이 현행 명부에서 사라지고 접근도 불가능한 것으로 기록됐다.",
      );
    }
    if (
      candidate.discovered_from === regionalAuditPass &&
      /통합된 사실/.test(candidate.reason) &&
      /승계·현행화 여부/.test(candidate.reason)
    ) {
      return decision(
        candidate,
        "CLOSED_OR_MOVED",
        "REGIONAL_GOVERNMENT_REORGANIZED",
        "지역 감사 근거에 구 기관의 행정통합과 현행 기관 변경이 명시되어 기존 포털 경계를 그대로 현행 source로 볼 수 없다.",
      );
    }

    const findings = findingsByUrl.get(normalizedUrl) ?? [];
    const outOfScopeFinding = findings.find(
      (finding) =>
        finding.disposition === "OUT_OF_SCOPE" &&
        ["COMPLETE", "PARTIAL"].includes(finding.pass_status),
    );
    if (outOfScopeFinding) {
      return decision(
        candidate,
        "NON_SOURCE_OR_CONTENT_LINK",
        "EXISTING_OUT_OF_SCOPE_FINDING",
        `기존 ${outOfScopeFinding.method_family} 감사에서 독립 source가 아닌 것으로 판정됐다: ${outOfScopeFinding.rationale}`,
      );
    }

    const providerSignals = providerNamesFromReason(candidate.reason)
      .flatMap((providerName) => reviewsByProvider.get(providerName) ?? [])
      .filter((review) =>
        terminalProviderReviewStatuses.includes(
          review.review_status as (typeof terminalProviderReviewStatuses)[number],
        ),
      )
      .map((review) => ({
        provider_name: review.provider_name,
        review_status: review.review_status,
        canonical_source_ids: uniqueSorted(review.canonical_source_ids),
      }));
    const providerNonSource = providerSignals.find((signal) =>
      [
        "NATIONAL_CATALOG_ONLY_EVIDENCED",
        "PROVIDER_ALIAS",
        "OUT_OF_SCOPE",
      ].includes(signal.review_status),
    );
    if (providerNonSource) {
      return decision(
        candidate,
        "NON_SOURCE_OR_CONTENT_LINK",
        "TERMINAL_PROVIDER_REVIEW_NON_SOURCE",
        "provider-source-review의 공식 근거 기반 terminal 판정상 별도 source가 아니며, 이 URL은 배포·본문 접근 경로로만 보존한다.",
        providerSignals.flatMap((signal) => signal.canonical_source_ids),
        [],
        providerSignals,
      );
    }

    if (candidate.discovered_from === externalTargetPass) {
      return decision(
        candidate,
        "NON_SOURCE_OR_CONTENT_LINK",
        "DATA_GO_EXTERNAL_FILE_CONTENT_LINK",
        "공공데이터포털 월간 원장의 기관 자체/LOD 파일 landing·download 대상에서 발견된 URL이다. 공식 기관 도메인이라도 독립 전수 카탈로그 증거가 아니므로 새 source로 승격하지 않는다.",
        [],
        [],
        providerSignals,
      );
    }

    if (candidate.discovered_from.startsWith(currentNiaAuditPrefix)) {
      if (
        [
          "ACTIVE_CURRENT_DOMAIN",
          "MOVED_TO_CURRENT_ALIAS",
          "HISTORIC_DOMAIN_REPURPOSED_ALIAS_ACTIVE",
        ].includes(niaState)
      ) {
        return decision(
          candidate,
          "OFFICIAL_SOURCE",
          "NIA_CURRENT_PLATFORM_CONFIRMED",
          `최신 NIA 현행성 감사의 결정 상태 ${niaState}와 소유기관·One-window 대조 근거가 존재한다.`,
        );
      }
      return decision(
        candidate,
        "REVIEW_REQUIRED",
        "NIA_CURRENT_PLATFORM_NOT_REACHABLE",
        `NIA 현행 명부 근거는 있으나 상태 ${niaState || "UNKNOWN"}만으로 현재 독립 카탈로그 접근성을 확정할 수 없다.`,
      );
    }

    if (candidate.discovered_from === regionalAuditPass) {
      if (hasDirectRegionalCatalogEvidence(candidate)) {
        return decision(
          candidate,
          "OFFICIAL_SOURCE",
          "REGIONAL_DIRECT_CATALOG_EVIDENCE",
          "지역 provider 감사에서 공식 기관 소유와 데이터셋·파일·OpenAPI 등 독립 카탈로그 기능을 직접 확인한 근거가 있다.",
        );
      }
      return decision(
        candidate,
        "REVIEW_REQUIRED",
        "REGIONAL_OWNER_OR_CATALOG_SCOPE_UNCONFIRMED",
        "데이터 포털 표지는 있으나 소유권 재검토가 명시됐거나 독립 카탈로그 기능의 직접 근거가 부족하다.",
      );
    }

    if (candidate.discovered_from.startsWith(officialWebSweepPrefix)) {
      if (hasOfficialWebSourceEvidence(candidate)) {
        return decision(
          candidate,
          "OFFICIAL_SOURCE",
          "OFFICIAL_WEB_INDEPENDENT_API_CONFIRMED",
          "공식 사이트 또는 공공데이터포털 LINK 근거가 별도 OpenAPI/독립 API catalog를 명시한다.",
        );
      }
      return decision(
        candidate,
        "REVIEW_REQUIRED",
        "OFFICIAL_WEB_SCOPE_OR_OWNERSHIP_UNCONFIRMED",
        "공식성·공공데이터 범위·독립 카탈로그 경계 중 하나 이상이 기존 근거에서 미확정이다.",
      );
    }

    return decision(
      candidate,
      "REVIEW_REQUIRED",
      "NO_TERMINAL_RULE",
      "현재 봉인된 근거만으로 공식 source, registry 별칭, 이전·폐쇄, 본문 링크 중 하나를 안전하게 확정할 수 없다.",
    );
  });
}

export function buildDiscoveryCandidateTriageReport(
  context: CandidateTriageContext,
  generatedAt: string,
): CandidateTriageReport {
  const decisions = classifyDiscoveryCandidates(context);
  const classificationCounts = Object.fromEntries(
    discoveryCandidateTriageClassifications.map((classification) => [
      classification,
      decisions.filter((item) => item.classification === classification).length,
    ]),
  ) as Record<DiscoveryCandidateTriageClassification, number>;
  const manualReviewQueue = decisions.filter(
    (item) => item.classification === "REVIEW_REQUIRED",
  );
  return {
    report_version: "source-discovery-candidate-triage-dry-run-v1",
    rules_version: "source-discovery-candidate-triage-rules-v1",
    generated_at: generatedAt,
    input: {
      candidate_count: context.candidates.length,
      registry_source_count: context.registrySources.length,
      provider_review_count: context.providerReviews?.length ?? 0,
      finding_evidence_count: context.findingEvidence?.length ?? 0,
      input_sha256: inputHash(context),
    },
    summary: {
      classification_counts: classificationCounts,
      auto_classified_count: decisions.length - manualReviewQueue.length,
      manual_review_required_count: manualReviewQueue.length,
      coverage_complete:
        decisions.length === context.candidates.length &&
        new Set(decisions.map((item) => item.candidate_id)).size ===
          context.candidates.length,
    },
    false_positive_guardrails: [
      "registrable-domain 일치만으로 registry alias를 만들지 않고 정확한 hostname이 단일 source에 대응할 때만 domain alias로 분류한다.",
      "공공데이터포털의 기관 자체/LOD landing·download URL은 독립 카탈로그 증거가 아니므로 공식 기관 도메인이어도 content link로 분류한다.",
      "지역 포털 자동 승격은 공식 소유 근거와 데이터셋·파일·OpenAPI 등 직접 카탈로그 기능 근거가 함께 있을 때만 허용한다.",
      "NIA 과거 명부의 도메인은 플랫폼명이 같은 최신 현행성 감사 URL이 있을 때만 moved/closed로 자동 판정한다.",
      "현행 명부 등재만 있고 접근 불가한 URL, 위탁 소유권·공공데이터 범위가 불명확한 URL은 REVIEW_REQUIRED로 남긴다.",
      "이 보고서는 dry-run이며 source_discovery_candidate와 source_registry를 변경하지 않는다.",
    ],
    decisions,
    manual_review_queue: manualReviewQueue,
  };
}
