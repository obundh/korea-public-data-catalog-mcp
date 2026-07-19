import assert from "node:assert/strict";
import { test } from "node:test";

import { Response } from "undici";

import {
  assertRedtableStaticTarget,
  auditRedtableStaticMetadataFromArtifacts,
  parseAndValidateRedtableLanding,
  secureFetchRedtableArtifact,
} from "../scripts/inventory/redtable-collector-lib.js";
import {
  REDTABLE_EXPECTED_TOTAL_OPERATIONS,
  REDTABLE_PORTAL_CONTRACTS,
} from "../scripts/inventory/redtable-static-contracts.js";
import {
  buildFrozenRedtableLanding,
  FROZEN_REDTABLE_OPERATION_COUNTS,
  frozenRedtableFixtureUniverse,
} from "./fixtures/redtable-official-landings.js";

const FIXED_DATE = new Date("2026-07-19T00:00:00.000Z");
const fixedNow = () => FIXED_DATE;
const PUBLIC_RESOLVER = async () => ["93.184.216.34"];

test("frozen Redtable universe is exactly 8 portals and 113 operations", () => {
  assert.deepEqual(
    REDTABLE_PORTAL_CONTRACTS.map((contract) => contract.source_id),
    [
      "redtable-busan-7beach",
      "redtable-busan-food",
      "redtable-gwangju",
      "redtable-gyeongnam-mice",
      "redtable-gyeongnam",
      "redtable-incheon",
      "redtable-jeonnam",
      "redtable-seoul",
    ],
  );
  assert.equal(
    Object.values(FROZEN_REDTABLE_OPERATION_COUNTS).reduce(
      (sum, count) => sum + count,
      0,
    ),
    REDTABLE_EXPECTED_TOTAL_OPERATIONS,
  );
  assert.deepEqual(
    Object.fromEntries(
      REDTABLE_PORTAL_CONTRACTS.map((contract) => [
        contract.source_id,
        contract.expected_operation_count,
      ]),
    ),
    FROZEN_REDTABLE_OPERATION_COUNTS,
  );
  for (const contract of REDTABLE_PORTAL_CONTRACTS) {
    assert.match(contract.documentation_sha256, /^[0-9a-f]{64}$/u);
    assert.equal(
      new Set(contract.operations.map((operation) => operation.path)).size,
      contract.operations.length,
    );
    assert.ok(
      contract.operations.every(
        (operation) => operation.response_field_names.length > 0,
      ),
    );
  }
});

test("strict landing parser enumerates every frozen operation", () => {
  for (const contract of REDTABLE_PORTAL_CONTRACTS) {
    const parsed = parseAndValidateRedtableLanding(
      buildFrozenRedtableLanding(contract),
      contract,
    );
    assert.equal(parsed.operations.length, contract.expected_operation_count);
    assert.deepEqual(
      parsed.operations.map((operation) => operation.path),
      contract.operations.map((operation) => operation.path),
    );
  }
});

test("full artifact audit publishes all 113 operations only after all gates pass", () => {
  const fixture = frozenRedtableFixtureUniverse();
  const report = auditRedtableStaticMetadataFromArtifacts(fixture.artifacts, {
    contracts: fixture.contracts,
    now: fixedNow,
  });
  assert.equal(report.status, "COMPLETE");
  assert.equal(report.publishable, true);
  assert.equal(report.validated_source_count, 8);
  assert.equal(report.validated_operation_count, 113);
  assert.equal(report.published_operation_count, 113);
  assert.equal(report.unique_operation_count, 113);
  assert.equal(report.operations.length, 113);
  assert.equal(report.portals.length, 8);
  assert.match(report.payload_sha256 ?? "", /^[0-9a-f]{64}$/u);

  const bySource = new Map(report.portals.map((portal) => [portal.source_id, portal]));
  assert.equal(
    bySource
      .get("redtable-busan-7beach")!
      .operations.find((operation) => operation.path === "/api/rstr/oprt")!
      .response_fields.length,
    32,
  );
  assert.equal(
    bySource
      .get("redtable-gyeongnam-mice")!
      .operations.find((operation) => operation.path === "/api/fclty/oprt")!
      .response_fields.length,
    41,
  );
  assert.equal(
    bySource
      .get("redtable-incheon")!
      .operations.find((operation) => operation.path === "/api/rstr/oper")!
      .response_fields.length,
    28,
  );
  assert.deepEqual(
    bySource
      .get("redtable-gyeongnam-mice")!
      .join_key_candidates.map((candidate) => candidate.field_name),
    ["FCLTY_ID", "MENU_ID"],
  );
  assert.deepEqual(
    bySource
      .get("redtable-incheon")!
      .join_key_candidates.map((candidate) => candidate.field_name),
    ["MENU_ID", "RSTR_ID"],
  );
  assert.equal(
    bySource.get("redtable-gyeongnam-mice")!.documentation_anomalies.length,
    3,
  );
  assert.equal(
    bySource.get("redtable-incheon")!.documentation_anomalies.length,
    1,
  );
  assert.equal(
    bySource.get("redtable-jeonnam")!.documentation_anomalies.length,
    1,
  );
  for (const portal of report.portals) {
    assert.equal(portal.callable, false);
    assert.equal(portal.authentication.runtime_policy, "USER_SUPPLIED_TOKEN_ONLY");
    assert.equal(portal.authentication.centrally_managed_key_allowed, false);
    assert.equal(portal.license.statement, null);
    assert.equal(portal.license.manual_review_required, true);
    assert.match(portal.alias_evidence.landing_url, /^https:\/\/www\.data\.go\.kr\/data\//u);
  }
});

test("semantic payload hash ignores volatile landing markup and raw artifact size", () => {
  const first = frozenRedtableFixtureUniverse();
  const firstReport = auditRedtableStaticMetadataFromArtifacts(first.artifacts, {
    contracts: first.contracts,
    now: fixedNow,
  });
  const second = frozenRedtableFixtureUniverse();
  second.artifacts["redtable-seoul"].landing_html +=
    "<!-- volatile session/CSRF markup intentionally ignored -->";
  const secondReport = auditRedtableStaticMetadataFromArtifacts(second.artifacts, {
    contracts: second.contracts,
    now: fixedNow,
  });
  assert.equal(firstReport.status, "COMPLETE");
  assert.equal(secondReport.status, "COMPLETE");
  assert.notEqual(
    firstReport.portals.find(
      (portal) => portal.source_id === "redtable-seoul",
    )!.artifacts.landing_sha256,
    secondReport.portals.find(
      (portal) => portal.source_id === "redtable-seoul",
    )!.artifacts.landing_sha256,
  );
  assert.equal(firstReport.payload_sha256, secondReport.payload_sha256);
});

test("count, schema, authentication, and PDF drift all fail closed", async (t) => {
  const cases: Array<{
    name: string;
    mutate: (fixture: ReturnType<typeof frozenRedtableFixtureUniverse>) => void;
    error: RegExp;
  }> = [
    {
      name: "count drift",
      mutate: (fixture) => {
        const id = "redtable-seoul";
        fixture.artifacts[id].landing_html = fixture.artifacts[id].landing_html.replace(
          /<tr><td>13<\/td>[\s\S]*?<\/tr>/u,
          "",
        );
      },
      error: /landing count drift/u,
    },
    {
      name: "table header drift",
      mutate: (fixture) => {
        const id = "redtable-busan-food";
        fixture.artifacts[id].landing_html = fixture.artifacts[id].landing_html.replace(
          "API URL",
          "Endpoint URL",
        );
      },
      error: /expected one operation table/u,
    },
    {
      name: "operation path drift",
      mutate: (fixture) => {
        const id = "redtable-gwangju";
        fixture.artifacts[id].landing_html = fixture.artifacts[id].landing_html.replace(
          "/api/menu/korean",
          "/api/menu/ko",
        );
      },
      error: /operation row 1 drifted/u,
    },
    {
      name: "authentication drift",
      mutate: (fixture) => {
        const id = "redtable-gyeongnam";
        fixture.artifacts[id].landing_html = fixture.artifacts[id].landing_html.replace(
          "서비스 Key (전용Token발급)",
          "인증 없음",
        );
      },
      error: /서비스 인증\/권한 drift/u,
    },
    {
      name: "PDF hash drift",
      mutate: (fixture) => {
        const id = "redtable-incheon";
        fixture.artifacts[id].documentation_pdf = new TextEncoder().encode(
          "%PDF-1.7\nchanged\n",
        );
      },
      error: /documentation hash drift/u,
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, () => {
      const fixture = frozenRedtableFixtureUniverse();
      scenario.mutate(fixture);
      const report = auditRedtableStaticMetadataFromArtifacts(fixture.artifacts, {
        contracts: fixture.contracts,
        now: fixedNow,
      });
      assert.equal(report.status, "PARTIAL");
      assert.equal(report.publishable, false);
      assert.equal(report.published_operation_count, 0);
      assert.equal(report.operations.length, 0);
      assert.equal(report.portals.length, 0);
      assert.ok(report.failures.some((failure) => scenario.error.test(failure.error)));
    });
  }
});

test("static target allowlist can never address Redtable data APIs or secrets", () => {
  const contract = REDTABLE_PORTAL_CONTRACTS[0]!;
  assert.doesNotThrow(() =>
    assertRedtableStaticTarget(
      new URL(contract.landing_url),
      contract,
      "LANDING_HTML",
    ),
  );
  assert.doesNotThrow(() =>
    assertRedtableStaticTarget(
      new URL(contract.documentation_url),
      contract,
      "DOCUMENTATION_PDF",
    ),
  );
  assert.throws(
    () =>
      assertRedtableStaticTarget(
        new URL("https://busan-7beach.openapi.redtable.global/api/menu/korean"),
        contract,
        "LANDING_HTML",
      ),
    /outside the exact|data-value/u,
  );
  assert.throws(
    () =>
      assertRedtableStaticTarget(
        new URL(`${contract.landing_url}?serviceKey=secret`),
        contract,
        "LANDING_HTML",
      ),
    /secret-bearing/u,
  );
  assert.throws(
    () =>
      assertRedtableStaticTarget(
        new URL(contract.landing_url.replace("https:", "http:")),
        contract,
        "LANDING_HTML",
      ),
    /unsafe/u,
  );
  assert.throws(
    () =>
      assertRedtableStaticTarget(
        new URL("https://example.com/"),
        contract,
        "LANDING_HTML",
      ),
    /outside the exact/u,
  );
});

test("secure fetch pins public DNS and emits no secret-bearing request state", async () => {
  const contract = REDTABLE_PORTAL_CONTRACTS[0]!;
  let calls = 0;
  const artifact = await secureFetchRedtableArtifact(contract, "LANDING_HTML", {
    resolveHost: PUBLIC_RESOLVER,
    request: (async (url, init) => {
      calls += 1;
      assert.equal(new URL(String(url)).search, "");
      const headers = new Headers(init?.headers);
      assert.equal(headers.has("authorization"), false);
      assert.equal(headers.has("cookie"), false);
      assert.equal(headers.has("x-api-key"), false);
      assert.equal(init?.redirect, "manual");
      return new Response("<html>safe static metadata</html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    }) as never,
  });
  assert.equal(calls, 1);
  assert.equal(artifact.final_url, contract.landing_url);
  assert.equal(artifact.kind, "LANDING_HTML");
});

test("secure fetch rejects private DNS, unsafe redirects, oversized bodies, and MIME drift", async (t) => {
  const contract = REDTABLE_PORTAL_CONTRACTS[0]!;
  await t.test("private DNS", async () => {
    let calls = 0;
    await assert.rejects(
      secureFetchRedtableArtifact(contract, "LANDING_HTML", {
        resolveHost: async () => ["127.0.0.1"],
        request: (async () => {
          calls += 1;
          return new Response("never");
        }) as never,
      }),
      /exclusively to public addresses/u,
    );
    assert.equal(calls, 0);
  });
  await t.test("redirect to data API", async () => {
    let calls = 0;
    await assert.rejects(
      secureFetchRedtableArtifact(contract, "LANDING_HTML", {
        resolveHost: PUBLIC_RESOLVER,
        request: (async () => {
          calls += 1;
          return new Response(null, {
            status: 302,
            headers: { location: "/api/menu/korean" },
          });
        }) as never,
      }),
      /outside the exact|data-value/u,
    );
    assert.equal(calls, 1);
  });
  await t.test("cross-origin redirect", async () => {
    await assert.rejects(
      secureFetchRedtableArtifact(contract, "LANDING_HTML", {
        resolveHost: PUBLIC_RESOLVER,
        request: (async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://example.com/" },
          })) as never,
      }),
      /outside the exact/u,
    );
  });
  await t.test("bounded body", async () => {
    await assert.rejects(
      secureFetchRedtableArtifact(contract, "LANDING_HTML", {
        resolveHost: PUBLIC_RESOLVER,
        request: (async () =>
          new Response(new Uint8Array(512 * 1024 + 1), {
            status: 200,
            headers: { "content-type": "text/html" },
          })) as never,
      }),
      /exceeds 524288/u,
    );
  });
  await t.test("MIME drift", async () => {
    await assert.rejects(
      secureFetchRedtableArtifact(contract, "LANDING_HTML", {
        resolveHost: PUBLIC_RESOLVER,
        request: (async () =>
          new Response("{}", {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as never,
      }),
      /unexpected Content-Type/u,
    );
  });
  await t.test("fake PDF body", async () => {
    await assert.rejects(
      secureFetchRedtableArtifact(contract, "DOCUMENTATION_PDF", {
        resolveHost: PUBLIC_RESOLVER,
        request: (async () =>
          new Response("not a PDF", {
            status: 200,
            headers: { "content-type": "application/pdf" },
          })) as never,
      }),
      /lacks a PDF signature/u,
    );
  });
});
