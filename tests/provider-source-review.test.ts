import assert from "node:assert/strict";
import test from "node:test";

import { parseProviderReviewDecisionFile } from "../scripts/inventory/provider-source-review-lib.js";

function decisionFile() {
  return {
    version: "provider-source-review-decisions-v1",
    epoch_id: "epoch",
    basis_run_id: "run",
    decisions: [
      {
        provider_code: "100",
        review_status: "SEPARATE_SOURCE_REGISTERED",
        canonical_source_ids: ["source-b", "source-a", "source-a"],
        evidence: [
          {
            official_url: "http://WWW.Example.go.kr/data/?utm_source=x",
            rationale: "Official catalog page",
          },
        ],
      },
    ],
  };
}

test("provider review decisions normalize evidence and source IDs", () => {
  const parsed = parseProviderReviewDecisionFile(decisionFile());
  assert.deepEqual(parsed.decisions[0]?.canonical_source_ids, [
    "source-a",
    "source-b",
  ]);
  assert.equal(
    parsed.decisions[0]?.evidence[0]?.official_url,
    "https://example.go.kr/data",
  );
});

test("registered separate sources require a canonical source", () => {
  const value = decisionFile();
  value.decisions[0]!.canonical_source_ids = [];
  assert.throws(
    () => parseProviderReviewDecisionFile(value),
    /needs a canonical source/,
  );
});

test("provider review decisions reject duplicate providers and missing evidence", () => {
  const duplicate = decisionFile();
  duplicate.decisions.push({ ...duplicate.decisions[0]! });
  assert.throws(
    () => parseProviderReviewDecisionFile(duplicate),
    /Duplicate provider_code/,
  );

  const noEvidence = decisionFile();
  noEvidence.decisions[0]!.evidence = [];
  assert.throws(
    () => parseProviderReviewDecisionFile(noEvidence),
    /needs official evidence/,
  );
});
