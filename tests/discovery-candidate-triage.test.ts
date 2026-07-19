import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resolve } from "node:path";

import {
  buildDiscoveryCandidateTriageReport,
  classifyDiscoveryCandidates,
  type CandidateTriageContext,
  type DiscoveryCandidateInput,
} from "../scripts/inventory/discovery-candidate-triage-lib.js";

const root = resolve(import.meta.dirname, "..");

function candidate(
  id: string,
  url: string,
  discoveredFrom: string,
  reason = "근거",
  name = id,
): DiscoveryCandidateInput {
  return {
    candidate_id: id,
    name,
    url,
    discovered_from: discoveredFrom,
    status: "NEW",
    reason,
    first_seen_at: "2026-07-18T00:00:00.000Z",
    last_reviewed_at: null,
  };
}

test("exact URL과 exact hostname만 registry alias로 자동 분류한다", () => {
  const context: CandidateTriageContext = {
    candidates: [
      candidate("exact", "http://www.example.go.kr/?utm_source=x", "pass"),
      candidate("host", "https://example.go.kr/data/view?id=1", "pass"),
      candidate("parent", "https://other.example.go.kr/data", "pass"),
    ],
    registrySources: [
      {
        source_id: "example",
        name: "예시",
        base_url: "https://example.go.kr/",
        enumeration_url: "https://example.go.kr/catalog",
      },
    ],
  };
  const decisions = classifyDiscoveryCandidates(context);
  assert.equal(decisions[0]?.classification, "REGISTRY_EXACT_ALIAS");
  assert.equal(decisions[1]?.classification, "REGISTRY_DOMAIN_ALIAS");
  assert.equal(decisions[2]?.classification, "REVIEW_REQUIRED");
  assert.equal(decisions[2]?.registrable_domain, "example.go.kr");
});

test("기관 자체 파일 landing URL은 공식 도메인이어도 새 source로 승격하지 않는다", () => {
  const [result] = classifyDiscoveryCandidates({
    candidates: [
      candidate(
        "content",
        "https://agency.go.kr/board/view.do?id=1",
        "source_discovery_pass:data-go-external-file-targets-full-20260718-pass3",
        "공식 월간목록의 기관 자체/LOD 파일 1건에서 발견. registry exact/domain match=none; providers=예시기관",
      ),
    ],
    registrySources: [],
  });
  assert.equal(result?.classification, "NON_SOURCE_OR_CONTENT_LINK");
  assert.equal(result?.rule_id, "DATA_GO_EXTERNAL_FILE_CONTENT_LINK");
});

test("provider-source-review의 terminal 판정은 본문 링크 분류에 canonical 근거를 전달한다", () => {
  const [result] = classifyDiscoveryCandidates({
    candidates: [
      candidate(
        "provider-alias",
        "https://agency.example.kr/data/view",
        "source_discovery_pass:data-go-external-file-targets-full-20260718-pass3",
        "공식 월간목록의 기관 자체/LOD 파일 1건에서 발견. providers=예시기관",
      ),
    ],
    registrySources: [],
    providerReviews: [
      {
        provider_name: "예시기관",
        review_status: "PROVIDER_ALIAS",
        canonical_source_ids: ["canonical-source"],
      },
    ],
  });
  assert.equal(result?.classification, "NON_SOURCE_OR_CONTENT_LINK");
  assert.equal(result?.rule_id, "TERMINAL_PROVIDER_REVIEW_NON_SOURCE");
  assert.deepEqual(result?.canonical_source_ids, ["canonical-source"]);
});

test("NIA 과거 도메인은 같은 플랫폼의 최신 대체 URL이 있을 때만 moved로 판정한다", () => {
  const decisions = classifyDiscoveryCandidates({
    candidates: [
      candidate(
        "old",
        "https://old-platform.kr/",
        "source_discovery_pass:nia-bigdata-platform-taxonomy-2024-full-20260718-pass2",
        "2024 명부",
        "예시 빅데이터 플랫폼",
      ),
      candidate(
        "new",
        "https://new-platform.kr/",
        "source_discovery_pass:nia-sector-platform-current-audit-20260719-pass2",
        "MOVED_TO_CURRENT_ALIAS; owner=예시기관; one-window-count=10",
        "예시 빅데이터 플랫폼",
      ),
    ],
    registrySources: [],
  });
  assert.equal(decisions[0]?.classification, "OFFICIAL_SOURCE");
  assert.equal(decisions[1]?.classification, "CLOSED_OR_MOVED");
  assert.deepEqual(decisions[1]?.replacement_urls, [
    "https://new-platform.kr/",
  ]);
});

test("현행 명부에만 있고 접근 불가능한 NIA URL은 폐쇄로 과장하지 않는다", () => {
  const [result] = classifyDiscoveryCandidates({
    candidates: [
      candidate(
        "unreachable",
        "https://unreachable.example.kr/",
        "source_discovery_pass:nia-sector-platform-current-audit-20260719-pass2",
        "CURRENT_ALIAS_LISTED_BUT_UNREACHABLE; owner=예시기관; blocker=timeout",
        "예시 플랫폼",
      ),
    ],
    registrySources: [],
  });
  assert.equal(result?.classification, "REVIEW_REQUIRED");
  assert.equal(result?.rule_id, "NIA_CURRENT_PLATFORM_NOT_REACHABLE");
});

test("report는 입력 순서와 무관하게 byte-level 결정적 구조를 만든다", () => {
  const candidates = [
    candidate("b", "https://b.example.kr/", "pass"),
    candidate("a", "https://a.example.kr/", "pass"),
  ];
  const first = buildDiscoveryCandidateTriageReport(
    { candidates, registrySources: [] },
    "2026-07-19T00:00:00.000Z",
  );
  const second = buildDiscoveryCandidateTriageReport(
    { candidates: [...candidates].reverse(), registrySources: [] },
    "2026-07-19T00:00:00.000Z",
  );
  assert.deepEqual(first, second);
  assert.equal(first.summary.coverage_complete, true);
});

test("현재 backlog 1,165개를 누락·중복 없이 dry-run 분류한다", () => {
  const backlog = JSON.parse(
    readFileSync(
      resolve(root, "inventory/exports/source-mcp-backlog.json"),
      "utf8",
    ),
  ) as {
    generated_at: string;
    open_discovery_candidates: DiscoveryCandidateInput[];
  };
  const registrySources = JSON.parse(
    readFileSync(resolve(root, "inventory/source-registry.json"), "utf8"),
  ) as CandidateTriageContext["registrySources"];
  const report = buildDiscoveryCandidateTriageReport(
    {
      candidates: backlog.open_discovery_candidates,
      registrySources,
    },
    backlog.generated_at,
  );
  assert.equal(report.input.candidate_count, 1165);
  assert.equal(report.decisions.length, 1165);
  assert.equal(new Set(report.decisions.map((item) => item.candidate_id)).size, 1165);
  assert.equal(report.summary.coverage_complete, true);
  assert.equal(
    report.decisions.find(
      (item) => item.url === "https://data1window.kr/",
    )?.classification,
    "REGISTRY_EXACT_ALIAS",
  );
  assert.equal(
    report.decisions.find((item) => item.hostname === "aihub.or.kr")
      ?.classification,
    "REGISTRY_DOMAIN_ALIAS",
  );
  assert.equal(
    report.decisions.find((item) => item.hostname === "apihub.kma.go.kr")
      ?.classification,
    "OFFICIAL_SOURCE",
  );
});
