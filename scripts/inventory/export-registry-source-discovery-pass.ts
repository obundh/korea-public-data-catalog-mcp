import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import {
  compactTimestamp,
  repositoryRoot,
  utcNow,
} from "./db.js";
import {
  normalizeDiscoveryUrl,
  parseDiscoveryPass,
  sha256,
  type DiscoveryPassInput,
} from "./source-universe-lib.js";

interface RegistrySource {
  source_id: string;
  name: string;
  base_url: string;
  enumeration_url: string | null;
  enabled: boolean;
  review_state: string;
}

const registryPath = resolve(repositoryRoot, "inventory/source-registry.json");
const registryRaw = readFileSync(registryPath);
const registry = JSON.parse(registryRaw.toString("utf8")) as RegistrySource[];
const now = utcNow();
const passId =
  process.env.SOURCE_DISCOVERY_PASS_ID ??
  `registry-baseline-${compactTimestamp()}`;
const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const activeSources = registry
  .filter((source) => source.enabled && source.review_state !== "REJECTED")
  .sort((a, b) => a.source_id.localeCompare(b.source_id));

const pass: DiscoveryPassInput = {
  version: "source-discovery-pass-v1",
  pass_id: passId,
  epoch_id: epochId,
  pass_name: "현재 source registry 전수 기준선",
  method_family: "CURATED_REGISTRY_BASELINE",
  independence_basis:
    "현재까지 채택된 모든 발견 결과를 합친 가변 registry의 독립 스냅샷이며, 다른 발견법의 결과와 비교하기 위한 기준선일 뿐 자체로 완전성을 주장하지 않는다.",
  started_at: now,
  finished_at: now,
  status: "COMPLETE",
  raw_evidence: [
    {
      path: "inventory/source-registry.json",
      sha256: sha256(registryRaw),
      active_source_count: activeSources.length,
    },
  ],
  notes:
    "COMPLETE는 registry 파일의 전수 스냅샷이 끝났다는 뜻이며, 대한민국 공공데이터 source universe가 완전하다는 뜻이 아니다.",
  findings: activeSources.map((source) => ({
    finding_id: sha256(`registry-baseline\0${source.source_id}`),
    canonical_source_id: source.source_id,
    name: source.name,
    url: normalizeDiscoveryUrl(source.base_url),
    evidence_url: normalizeDiscoveryUrl(
      source.enumeration_url ?? source.base_url,
    ),
    disposition: "IN_SCOPE",
    rationale: `registry review_state=${source.review_state}`,
  })),
};
parseDiscoveryPass(pass);

const outputDirectory = resolve(repositoryRoot, "inventory/discovery/passes");
mkdirSync(outputDirectory, { recursive: true });
const outputPath = resolve(outputDirectory, `${passId}.json`);
writeFileSync(outputPath, `${JSON.stringify(pass, null, 2)}\n`, "utf8");
console.log(
  JSON.stringify(
    {
      pass_id: passId,
      active_source_count: activeSources.length,
      registry_sha256: sha256(registryRaw),
      output_path: relative(repositoryRoot, outputPath).replaceAll("\\", "/"),
    },
    null,
    2,
  ),
);
