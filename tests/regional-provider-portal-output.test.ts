import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";

import {
  currentTopLevelRegions,
  isRegionalDataPortalText,
} from "../scripts/inventory/regional-provider-portal-lib.js";

const root = resolve(import.meta.dirname, "..");
const coverage = JSON.parse(
  readFileSync(
    resolve(root, "inventory/exports/regional-provider-portal-coverage.json"),
    "utf8",
  ),
) as {
  provider_pair_count: number;
  expected_provider_pair_count: number;
  current_top_level_regions: string[];
  gov24: {
    reported_total: number;
    parsed_entry_count: number;
    unique_entry_count: number;
    exact_target_homepage_matches: number;
  };
  probes: {
    executed: boolean;
    target_provider_count: number;
    attempted_url_count: number;
    positive_url_count: number;
  };
  coverage: Array<{
    provider_code: string;
    provider_name: string;
    regional_kind: string;
    official_homepage_url: string | null;
  }>;
};
const probeManifest = JSON.parse(
  readFileSync(
    resolve(
      root,
      "inventory/raw/regional-provider-portals/20260718-pass1/probe-manifest.json",
    ),
    "utf8",
  ),
) as {
  executed: boolean;
  complete: boolean;
  input_count: number;
  target_provider_count: number;
  results: Array<{
    provider_code: string;
    provider_name: string;
    url: string;
    final_url: string | null;
    title: string;
    heading: string;
    positive: boolean;
    sha256: string | null;
    byte_length: number;
    local_path: string | null;
  }>;
};

test("2026-07 지역 제공기관 감사 모집단과 정부24 전 페이지 수가 닫힌다", () => {
  assert.equal(coverage.provider_pair_count, 1_117);
  assert.equal(coverage.expected_provider_pair_count, 1_117);
  assert.equal(coverage.coverage.length, 1_117);
  assert.equal(
    new Set(
      coverage.coverage.map(
        (provider) => `${provider.provider_code}\0${provider.provider_name}`,
      ),
    ).size,
    1_117,
  );
  assert.deepEqual(coverage.current_top_level_regions, [
    ...currentTopLevelRegions,
  ]);
  assert.equal(
    coverage.coverage.filter(
      (provider) => provider.regional_kind !== "OUTSIDE_REGIONAL_FIRST_PASS",
    ).length,
    420,
  );
  assert.deepEqual(coverage.gov24, {
    reported_total: 923,
    parsed_entry_count: 923,
    unique_entry_count: 923,
    exact_target_homepage_matches: 256,
    regional_data_portal_discoveries: 0,
  });
});

test("공식 홈페이지 고정 URL 탐색 체크포인트가 중복·빈 행 없이 완결된다", () => {
  assert.equal(probeManifest.executed, true);
  assert.equal(probeManifest.complete, true);
  assert.equal(probeManifest.input_count, 2_280);
  assert.equal(probeManifest.target_provider_count, 228);
  assert.equal(probeManifest.results.length, 2_280);
  assert.equal(
    new Set(
      probeManifest.results.map(
        (result) => `${result.provider_code}\0${result.url}`,
      ),
    ).size,
    probeManifest.results.length,
  );
  assert.deepEqual(coverage.probes, {
    executed: true,
    target_provider_count: 228,
    attempted_url_count: 2_280,
    positive_url_count: 27,
    error_count: 1_207,
  });
});

test("양성 탐색 원문 27건은 모두 보존됐고 기록된 해시와 일치한다", () => {
  const positives = probeManifest.results.filter((result) => result.positive);
  assert.equal(positives.length, 27);
  for (const result of positives) {
    assert.ok(result.final_url);
    assert.ok(
      isRegionalDataPortalText(`${result.title} ${result.heading}`),
      `${result.provider_name}: ${result.title} ${result.heading}`,
    );
    assert.ok(result.local_path);
    assert.ok(result.sha256);
    const path = resolve(root, result.local_path!);
    assert.equal(existsSync(path), true, path);
    const raw = gunzipSync(readFileSync(path));
    assert.equal(raw.length, result.byte_length);
    assert.equal(createHash("sha256").update(raw).digest("hex"), result.sha256);
  }
});
