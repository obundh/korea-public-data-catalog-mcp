import assert from "node:assert/strict";
import test from "node:test";

import {
  compareDiscoveryPassRepeats,
  compareDiscoveryPasses,
  discoveryCandidateId,
  normalizeDiscoveryUrl,
  parseDiscoveryPass,
  registrableDomain,
  type DiscoveryPassForComparison,
} from "../scripts/inventory/source-universe-lib.js";

test("discovery URLs normalize tracking, host case, and trailing slash", () => {
  assert.equal(
    normalizeDiscoveryUrl(
      "http://WWW.Data.GO.KR/path/?utm_source=test&b=2&a=1#fragment",
    ),
    "https://data.go.kr/path?a=1&b=2",
  );
  assert.equal(registrableDomain("https://api.data.go.kr/path"), "data.go.kr");
});

test("candidate identity keeps distinct official services on one parent domain", () => {
  assert.notEqual(
    discoveryCandidateId("https://bigdata.kepco.co.kr/"),
    discoveryCandidateId("https://edsm.kepco.co.kr/"),
  );
  assert.equal(
    discoveryCandidateId("http://WWW.FAIRDATA.GO.KR/path"),
    discoveryCandidateId("https://fairdata.go.kr/other"),
  );
});

test("pass parser rejects duplicate in-scope canonical sources", () => {
  const common = {
    canonical_source_id: "alpha",
    name: "Alpha",
    url: "https://alpha.go.kr/",
    evidence_url: "https://alpha.go.kr/catalog",
    disposition: "IN_SCOPE",
    rationale: "official",
  };
  assert.throws(
    () =>
      parseDiscoveryPass({
        version: "source-discovery-pass-v1",
        pass_id: "pass-a",
        epoch_id: "epoch",
        pass_name: "Pass A",
        method_family: "OFFICIAL_TAXONOMY",
        independence_basis: "official organization taxonomy",
        started_at: "2026-07-18T00:00:00Z",
        finished_at: "2026-07-18T01:00:00Z",
        status: "COMPLETE",
        raw_evidence: [],
        notes: "",
        findings: [
          { ...common, finding_id: "one" },
          { ...common, finding_id: "two" },
        ],
      }),
    /Duplicate IN_SCOPE canonical_source_id/,
  );
});

function pass(
  passId: string,
  methodFamily: string,
  sourceIds: string[],
  unresolved = false,
): DiscoveryPassForComparison {
  return {
    pass_id: passId,
    method_family: methodFamily,
    status: "COMPLETE",
    findings: [
      ...sourceIds.map((sourceId) => ({
        finding_id: sourceId,
        canonical_source_id: sourceId,
        disposition: "IN_SCOPE" as const,
      })),
      ...(unresolved
        ? [
            {
              finding_id: "unknown",
              canonical_source_id: null,
              disposition: "UNRESOLVED" as const,
            },
          ]
        : []),
    ],
  };
}

test("independent complete passes resolve only on zero symmetric difference", () => {
  const result = compareDiscoveryPasses(
    pass("left", "OFFICIAL_TAXONOMY", ["alpha", "beta"]),
    pass("right", "OUTBOUND_LINK_SWEEP", ["beta", "alpha"]),
  );
  assert.equal(result.status, "RESOLVED");
  assert.deepEqual(result.shared, ["alpha", "beta"]);
  assert.deepEqual(result.left_only, []);
  assert.deepEqual(result.right_only, []);
});

test("a source-set difference keeps the comparison open", () => {
  const result = compareDiscoveryPasses(
    pass("left", "OFFICIAL_TAXONOMY", ["alpha", "beta"]),
    pass("right", "OUTBOUND_LINK_SWEEP", ["alpha", "gamma"]),
  );
  assert.equal(result.status, "OPEN");
  assert.deepEqual(result.left_only, ["beta"]);
  assert.deepEqual(result.right_only, ["gamma"]);
});

test("unresolved findings or the same method family cannot resolve", () => {
  const unresolvedResult = compareDiscoveryPasses(
    pass("left", "OFFICIAL_TAXONOMY", ["alpha"]),
    pass("right", "OUTBOUND_LINK_SWEEP", ["alpha"], true),
  );
  assert.equal(unresolvedResult.status, "OPEN");
  assert.equal(unresolvedResult.unresolved_findings.length, 1);

  const dependentResult = compareDiscoveryPasses(
    pass("left", "OFFICIAL_TAXONOMY", ["alpha"]),
    pass("right", "OFFICIAL_TAXONOMY", ["alpha"]),
  );
  assert.equal(dependentResult.status, "OPEN");
  assert.equal(dependentResult.eligible_independent_complete_passes, false);
});

test("two complete passes of one method are stable only with identical findings", () => {
  const stable = compareDiscoveryPassRepeats(
    pass("older", "OUTBOUND_LINK_SWEEP", ["alpha", "beta"]),
    pass("newer", "OUTBOUND_LINK_SWEEP", ["beta", "alpha"]),
  );
  assert.equal(stable.status, "STABLE");
  assert.equal(stable.shared_unchanged.length, 2);

  const changed = compareDiscoveryPassRepeats(
    pass("older", "OUTBOUND_LINK_SWEEP", ["alpha", "beta"]),
    pass("newer", "OUTBOUND_LINK_SWEEP", ["alpha", "gamma"]),
  );
  assert.equal(changed.status, "CHANGED");
  assert.equal(changed.older_only.length, 1);
  assert.equal(changed.newer_only.length, 1);
});
