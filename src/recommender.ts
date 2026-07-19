import { catalog } from "./catalog.js";
import type {
  CatalogEntry,
  Freshness,
  McpStatus,
} from "./schemas.js";

export const SCORE_VERSION = "keyword-coverage-v4-catalog-scope";

export interface RecommendMcpsInput {
  goal: string;
  data_needs?: string[];
  constraints?: {
    regions?: string[];
    freshness?: "any" | Freshness;
    credential_policy?: "allow" | "prefer_none" | "require_none";
  };
  limit?: number;
  include_planned?: boolean;
}

interface CapabilityMatch {
  capabilityId: string;
  capabilitySummary: string;
  score: number;
  matchedTerms: string[];
  freshness: Freshness;
  regions: string[];
  historyFrom: string | null;
}

interface EntryContextMatch {
  score: number;
  matchedTerms: string[];
}

export interface MatchedNeed {
  need: string;
  capability_ids: string[];
  matched_terms: string[];
}

export interface Recommendation {
  rank: number;
  mcp_id: string;
  display_name: string;
  status: McpStatus;
  ranking_score: number;
  confidence: "high" | "medium" | "low";
  matched_needs: MatchedNeed[];
  reasons: string[];
  caveats: string[];
  credential_summary: {
    requirement: "required" | "none" | "unknown";
    env_vars: string[];
    providers: string[];
  };
  install_summary: CatalogEntry["install"];
  local_execution_summary: CatalogEntry["local_execution"];
  next_action: {
    tool: "get_mcp_details";
    arguments: { mcp_id: string };
  };
}

export interface RecommendMcpsResult {
  catalog_version: string;
  score_version: string;
  normalized_needs: string[];
  recommendations: Recommendation[];
  combination: {
    mcp_ids: string[];
    reason: string;
    covered_needs: string[];
    uncovered_needs: string[];
  } | null;
  uncovered_needs: string[];
}

interface ScoredEntry {
  entry: CatalogEntry;
  score: number;
  matchedNeeds: MatchedNeed[];
  credentialCapabilityIds: string[];
  reasons: string[];
  caveats: string[];
}

const STOP_WORDS = new Set([
  "그리고",
  "에서",
  "으로",
  "하고",
  "싶어",
  "싶다",
  "알려줘",
  "찾아줘",
  "조회",
  "정보",
  "최근",
  "현재",
  "대한",
]);

export function normalizeText(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function tokens(value: string): string[] {
  return normalizeText(value)
    .split(" ")
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

function matchPhrase(
  query: string,
  queryTokens: Set<string>,
  phrase: string,
  weight: number,
): { score: number; matched: boolean } {
  const normalizedPhrase = normalizeText(phrase);
  // 한 글자 한국어 키워드는 "비"/"비교"처럼 부분문자열 오탐이 너무 많다.
  // 한 글자 개념은 카탈로그에서 "비 예보"처럼 문맥이 있는 구문으로 적는다.
  if ([...normalizedPhrase].length < 2) {
    return { score: 0, matched: false };
  }

  if (query.includes(normalizedPhrase)) {
    return { score: weight, matched: true };
  }

  const phraseTokens = tokens(normalizedPhrase);
  if (phraseTokens.length === 0) {
    return { score: 0, matched: false };
  }

  const overlap = phraseTokens.filter((token) => queryTokens.has(token)).length;
  if (overlap === 0) {
    return { score: 0, matched: false };
  }

  const ratio = overlap / phraseTokens.length;
  return {
    score: weight * ratio * (ratio === 1 ? 0.8 : 0.45),
    matched: true,
  };
}

function matchCapability(
  need: string,
  capability: CatalogEntry["capabilities"][number],
  goalContext?: string,
): CapabilityMatch {
  const query = normalizeText(need);
  if (
    capability.execution_scope === "catalog_only" &&
    (isExecutionRequestWithoutCatalogIntent(query) ||
      (goalContext !== undefined &&
        isExecutionRequestWithoutCatalogIntent(normalizeText(goalContext))))
  ) {
    return {
      capabilityId: capability.id,
      capabilitySummary: capability.summary,
      score: 0,
      matchedTerms: [],
      freshness: capability.coverage.freshness,
      regions: capability.coverage.regions,
      historyFrom: capability.coverage.history_from,
    };
  }
  const queryTokens = new Set(tokens(query));
  let score = 0;
  const matchedTerms = new Set<string>();

  const fields: Array<{ values: string[]; weight: number }> = [
    { values: capability.keywords, weight: 14 },
    { values: capability.intents, weight: 10 },
    { values: [capability.summary], weight: 7 },
    { values: capability.example_queries, weight: 4 },
  ];

  for (const field of fields) {
    let fieldScore = 0;
    for (const value of field.values) {
      const match = matchPhrase(query, queryTokens, value, field.weight);
      if (match.matched) {
        fieldScore += match.score;
        matchedTerms.add(value);
      }
    }
    score += Math.min(fieldScore, field.weight * 2);
  }

  return {
    capabilityId: capability.id,
    capabilitySummary: capability.summary,
    score,
    matchedTerms: [...matchedTerms].slice(0, 8),
    freshness: capability.coverage.freshness,
    regions: capability.coverage.regions,
    historyFrom: capability.coverage.history_from,
  };
}

const CATALOG_INTENT_MARKERS = [
  "목록",
  "카탈로그",
  "메타데이터",
  "찾",
  "검색",
  "가이드",
  "계약",
  "접근유형",
  "접근 유형",
  "어떤 데이터",
] as const;

const EXECUTION_INTENT_MARKERS = [
  "호출",
  "다운로드",
  "원문",
  "본문",
  "데이터 값",
  "데이터값",
  "결과값",
  "통계값",
  "실시간 값",
  "실시간값",
  "실제 데이터",
] as const;

function isExecutionRequestWithoutCatalogIntent(query: string): boolean {
  const execution = EXECUTION_INTENT_MARKERS.some((marker) =>
    query.includes(marker),
  );
  const catalogDiscovery = CATALOG_INTENT_MARKERS.some((marker) =>
    query.includes(marker),
  );
  return execution && !catalogDiscovery;
}

function matchEntryContext(goal: string, entry: CatalogEntry): EntryContextMatch {
  const query = normalizeText(goal);
  const queryTokens = new Set(tokens(query));
  const matchedTerms = new Set<string>();
  let score = 0;
  const fields: Array<{ values: string[]; weight: number }> = [
    { values: entry.domains, weight: 10 },
    { values: [entry.display_name], weight: 6 },
    { values: [entry.summary], weight: 5 },
  ];

  for (const field of fields) {
    let fieldScore = 0;
    for (const value of field.values) {
      const match = matchPhrase(query, queryTokens, value, field.weight);
      if (match.matched) {
        fieldScore += match.score;
        matchedTerms.add(value);
      }
    }
    score += Math.min(fieldScore, field.weight);
  }

  return { score, matchedTerms: [...matchedTerms] };
}

function relevantCredentials(
  entry: CatalogEntry,
  capabilityIds: Set<string>,
): CatalogEntry["credentials"] {
  return entry.credentials.filter((credential) =>
    credential.required_for.some((capabilityId) => capabilityIds.has(capabilityId)),
  );
}

function credentialRequirement(
  credentials: CatalogEntry["credentials"],
): "required" | "none" | "unknown" {
  if (credentials.some((credential) => credential.requirement === "required")) {
    return "required";
  }
  if (credentials.some((credential) => credential.requirement === "unknown")) {
    return "unknown";
  }
  return "none";
}

function freshnessSatisfies(match: CapabilityMatch, requested: Freshness): boolean {
  if (requested === "historical") {
    return (
      match.freshness === "historical" ||
      match.freshness === "mixed" ||
      match.historyFrom !== null
    );
  }
  if (match.freshness === "historical") {
    return false;
  }
  if (match.freshness === "mixed") {
    return true;
  }
  if (requested === "mixed") {
    return false;
  }
  if (match.freshness === requested) {
    return true;
  }

  const order: Record<Exclude<Freshness, "historical" | "mixed">, number> = {
    realtime: 3,
    daily: 2,
    monthly: 1,
  };

  return order[match.freshness] >= order[requested];
}

function statusPoints(status: McpStatus): number {
  switch (status) {
    case "stable":
      return 5;
    case "experimental":
      return 3;
    case "planned":
    case "deprecated":
    case "unavailable":
      return 0;
  }
}

function scoreEntry(
  entry: CatalogEntry,
  needs: string[],
  input: RecommendMcpsInput,
): ScoredEntry | null {
  if (["deprecated", "unavailable"].includes(entry.status.state)) {
    return null;
  }
  if (!input.include_planned && entry.status.state === "planned") {
    return null;
  }

  const matchedNeeds: MatchedNeed[] = [];
  const winningMatches: CapabilityMatch[] = [];
  const requestedFreshness = input.constraints?.freshness;
  const requestedRegions = input.constraints?.regions ?? [];
  const entryContext = matchEntryContext(input.goal, entry);

  for (const need of needs) {
    const matches = entry.capabilities
      .map((capability) => {
        const directMatch = matchCapability(need, capability, input.goal);
        if (!input.data_needs?.length || directMatch.score === 0) {
          return directMatch;
        }

        const goalContextMatch = matchCapability(
          input.goal,
          capability,
          input.goal,
        );
        return {
          ...directMatch,
          score:
            directMatch.score + Math.min(12, goalContextMatch.score * 0.35),
          matchedTerms: [
            ...new Set([
              ...directMatch.matchedTerms,
              ...goalContextMatch.matchedTerms,
            ]),
          ].slice(0, 8),
        };
      })
      .filter((match) => match.score >= 8)
      .filter(
        (match) =>
          !requestedFreshness ||
          requestedFreshness === "any" ||
          freshnessSatisfies(match, requestedFreshness),
      )
      .filter(
        (match) =>
          requestedRegions.length === 0 ||
          match.regions.includes("대한민국") ||
          requestedRegions.every((region) => match.regions.includes(region)),
      )
      .sort((a, b) => b.score - a.score);

    const best = matches[0];
    if (!best) {
      continue;
    }

    winningMatches.push(best);
    matchedNeeds.push({
      need,
      capability_ids: matches.slice(0, 2).map((match) => match.capabilityId),
      matched_terms: [
        ...new Set(matches.flatMap((match) => match.matchedTerms)),
      ].slice(0, 8),
    });
  }

  if (matchedNeeds.length === 0) {
    return null;
  }

  // A matched need may expose a secondary capability as extra context. Only the
  // best capability for each need determines whether credentials are required;
  // otherwise a generic secondary match (for example, "AI Hub download") makes
  // credential-free discovery look authenticated.
  const credentialCapabilityIds = [
    ...new Set(winningMatches.map((match) => match.capabilityId)),
  ];
  const credentials = relevantCredentials(entry, new Set(credentialCapabilityIds));
  const requirement = credentialRequirement(credentials);
  const credentialPolicy = input.constraints?.credential_policy ?? "allow";
  if (credentialPolicy === "require_none" && requirement !== "none") {
    return null;
  }

  const strongestMatch = Math.max(...winningMatches.map((match) => match.score));
  const relevancePoints = Math.min(
    60,
    Math.round(strongestMatch * 1.35) + Math.min(10, Math.round(entryContext.score)),
  );
  const coveragePoints = Math.round((matchedNeeds.length / needs.length) * 25);
  let constraintPoints = 10;
  const caveats = [...entry.caveats];

  if (credentialPolicy === "prefer_none" && requirement !== "none") {
    constraintPoints -= 4;
    caveats.push("인증키가 없는 MCP를 선호했지만 이 MCP는 인증 설정이 필요할 수 있습니다.");
  }

  if (entry.status.state === "planned") {
    caveats.push("아직 배포되지 않은 계획 단계 MCP이므로 현재 설치하거나 호출할 수 없습니다.");
  }

  if (requirement === "required") {
    caveats.push("공공 API 키 값은 이 카탈로그 MCP가 받거나 보관하지 않습니다.");
  }

  const reasons = matchedNeeds.map((matchedNeed) => {
    const capabilityNames = matchedNeed.capability_ids
      .map((capabilityId) =>
        entry.capabilities.find((capability) => capability.id === capabilityId),
      )
      .filter((capability): capability is CatalogEntry["capabilities"][number] =>
        Boolean(capability),
      )
      .map((capability) => capability.summary);
    return `‘${matchedNeed.need}’ 요구가 ${capabilityNames.join(", ")} 기능과 일치합니다.`;
  });

  return {
    entry,
    score:
      relevancePoints +
      coveragePoints +
      Math.max(0, constraintPoints) +
      statusPoints(entry.status.state),
    matchedNeeds,
    credentialCapabilityIds,
    reasons,
    caveats: [...new Set(caveats)],
  };
}

function buildCombination(
  scoredEntries: ScoredEntry[],
  needs: string[],
): RecommendMcpsResult["combination"] {
  if (
    needs.length < 2 ||
    scoredEntries.length < 2 ||
    scoredEntries.some((item) => item.matchedNeeds.length === needs.length)
  ) {
    return null;
  }

  const candidateCombinations: ScoredEntry[][] = [];
  const collect = (
    size: number,
    start: number,
    selected: ScoredEntry[],
  ): void => {
    if (selected.length === size) {
      candidateCombinations.push([...selected]);
      return;
    }
    for (let index = start; index < scoredEntries.length; index += 1) {
      const candidate = scoredEntries[index];
      if (!candidate) {
        continue;
      }
      selected.push(candidate);
      collect(size, index + 1, selected);
      selected.pop();
    }
  };

  for (let size = 2; size <= Math.min(3, scoredEntries.length); size += 1) {
    collect(size, 0, []);
  }

  const rankedCombinations = candidateCombinations
    .map((items) => {
      const covered = new Set(
        items.flatMap((item) => item.matchedNeeds.map((match) => match.need)),
      );
      return {
        items,
        covered,
        totalScore: items.reduce((sum, item) => sum + item.score, 0),
      };
    })
    .filter((candidate) => candidate.covered.size > 0)
    .sort(
      (a, b) =>
        b.covered.size - a.covered.size ||
        a.items.length - b.items.length ||
        b.totalScore - a.totalScore,
    );

  const best = rankedCombinations[0];
  if (!best) {
    return null;
  }

  const uncovered = needs.filter((need) => !best.covered.has(need));
  return {
    mcp_ids: best.items.map((item) => item.entry.id),
    reason:
      "한 개의 MCP가 모든 데이터 요구를 충족하지 않아 최대 3개 후보 조합을 비교해 가장 많이 충족하는 조합을 제안했습니다.",
    covered_needs: needs.filter((need) => best.covered.has(need)),
    uncovered_needs: uncovered,
  };
}

export function recommendMcps(input: RecommendMcpsInput): RecommendMcpsResult {
  const normalizedNeeds = [
    ...new Set(
      (input.data_needs?.length ? input.data_needs : [input.goal])
        .map(normalizeText)
        .filter(Boolean),
    ),
  ];
  const effectiveInput: RecommendMcpsInput = {
    ...input,
    include_planned: input.include_planned ?? false,
  };

  const scoredEntries = catalog.entries
    .map((entry) => scoreEntry(entry, normalizedNeeds, effectiveInput))
    .filter((item): item is ScoredEntry => item !== null)
    .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));

  const limit = Math.min(5, Math.max(1, input.limit ?? 3));
  const visibleEntries = scoredEntries.slice(0, limit);
  const recommendations: Recommendation[] = visibleEntries.map((item, index) => {
    const credentials = relevantCredentials(
      item.entry,
      new Set(item.credentialCapabilityIds),
    );
    const requirement = credentialRequirement(credentials);
    const allNeedsCovered = item.matchedNeeds.length === normalizedNeeds.length;
    const confidence: Recommendation["confidence"] =
      item.score >= 80 && allNeedsCovered
        ? "high"
        : item.score >= 55
          ? "medium"
          : "low";

    return {
      rank: index + 1,
      mcp_id: item.entry.id,
      display_name: item.entry.display_name,
      status: item.entry.status.state,
      ranking_score: Math.min(100, item.score),
      confidence,
      matched_needs: item.matchedNeeds,
      reasons: item.reasons,
      caveats: item.caveats,
      credential_summary: {
        requirement,
        env_vars: credentials
          .map((credential) => credential.env_var)
          .filter((envVar): envVar is string => Boolean(envVar)),
        providers: [
          ...new Set(credentials.map((credential) => credential.provider)),
        ],
      },
      install_summary: item.entry.install,
      local_execution_summary: item.entry.local_execution,
      next_action: {
        tool: "get_mcp_details",
        arguments: { mcp_id: item.entry.id },
      },
    };
  });

  const coveredNeeds = new Set(
    scoredEntries.flatMap((item) => item.matchedNeeds.map((match) => match.need)),
  );

  return {
    catalog_version: catalog.catalog_version,
    score_version: SCORE_VERSION,
    normalized_needs: normalizedNeeds,
    recommendations,
    combination: buildCombination(scoredEntries, normalizedNeeds),
    uncovered_needs: normalizedNeeds.filter((need) => !coveredNeeds.has(need)),
  };
}
