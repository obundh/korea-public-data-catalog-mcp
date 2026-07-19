import {
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

import { compactTimestamp, repositoryRoot, utcNow } from "./db.js";
import { parseOneWindowPlatformList } from "./nia-sector-platform-audit-lib.js";
import {
  buildOneWindowInventoryRecord,
  canonicalOneWindowJson,
  parseOneWindowPitPage,
  resolveOneWindowPlatformMetadata,
  sha256OneWindow,
} from "./one-window-collector-lib.js";

interface CrawlReport {
  report_version: "data-one-window-catalog-crawl-v1";
  run_id: string;
  status: "COMPLETE" | "PARTIAL" | "FAILED";
  collector_version: string;
  parser_version: string;
  reported_total: number;
  enumerated_rows: number;
  unique_dataset_ids: number;
  duplicate_dataset_ids: string[];
  dataset_id_sha256: string;
  platform_counts: Record<string, number>;
  sector_counts: Record<string, number>;
  product_type_counts: Record<string, number>;
  search_index_minus_product_count: number;
  new_count: number;
  changed_count: number;
  missing_count: number;
}

interface RunSnapshot {
  report: CrawlReport;
  payloadHashes: Map<string, string>;
  computedDatasetIdSha256: string;
  rawPageCount: number;
}

function readJson(path: string, context: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `${context} is not readable JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function readReport(runId: string): CrawlReport {
  const path = resolve(repositoryRoot, "inventory/reports", `${runId}.json`);
  const value = readJson(path, `${runId} report`);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${runId} report must be an object`);
  }
  const report = value as Partial<CrawlReport>;
  if (
    report.report_version !== "data-one-window-catalog-crawl-v1" ||
    report.run_id !== runId ||
    typeof report.collector_version !== "string" ||
    typeof report.parser_version !== "string" ||
    typeof report.reported_total !== "number" ||
    typeof report.unique_dataset_ids !== "number"
  ) {
    throw new Error(`${runId} report has an unsupported shape`);
  }
  return report as CrawlReport;
}

function loadRun(runId: string): RunSnapshot {
  const report = readReport(runId);
  const runDirectory = resolve(
    repositoryRoot,
    "inventory/raw/data-one-window",
    runId,
  );
  const platformPath = resolve(runDirectory, "platform-list.json");
  if (!existsSync(platformPath)) {
    throw new Error(`${runId} lacks platform-list.json`);
  }
  const platforms = parseOneWindowPlatformList(
    readJson(platformPath, `${runId} platform list`),
  );
  const pageNames = readdirSync(runDirectory)
    .filter((name) => /^search-page-\d{4}\.json\.gz$/.test(name))
    .sort();
  if (pageNames.length === 0) throw new Error(`${runId} has no raw search pages`);
  const payloadHashes = new Map<string, string>();
  for (const pageName of pageNames) {
    const pagePath = resolve(runDirectory, pageName);
    const pageValue = JSON.parse(
      gunzipSync(readFileSync(pagePath)).toString("utf8"),
    ) as unknown;
    const page = parseOneWindowPitPage(pageValue);
    for (const { document } of page.hits) {
      if (payloadHashes.has(document.datasetId)) {
        throw new Error(`${runId} duplicates dataset_id ${document.datasetId}`);
      }
      const metadata = resolveOneWindowPlatformMetadata(
        document.platformName,
        platforms.rows,
      );
      if (metadata.platformId === null) {
        throw new Error(
          `${runId} cannot match platform ${document.platformName} to platform list`,
        );
      }
      const record = buildOneWindowInventoryRecord(document, metadata);
      payloadHashes.set(
        document.datasetId,
        sha256OneWindow(canonicalOneWindowJson(record.payload)),
      );
    }
  }
  const ids = [...payloadHashes.keys()].sort((left, right) =>
    left.localeCompare(right, "en", { numeric: true }),
  );
  const computedDatasetIdSha256 = sha256OneWindow(ids.join("\n"));
  if (
    payloadHashes.size !== report.unique_dataset_ids ||
    computedDatasetIdSha256 !== report.dataset_id_sha256
  ) {
    throw new Error(
      `${runId} raw pages do not reconcile to its report: ` +
        `${payloadHashes.size}/${report.unique_dataset_ids}, ` +
        `${computedDatasetIdSha256}/${report.dataset_id_sha256}`,
    );
  }
  return {
    report,
    payloadHashes,
    computedDatasetIdSha256,
    rawPageCount: pageNames.length,
  };
}

function compareRuns(left: RunSnapshot, right: RunSnapshot): {
  left_run_id: string;
  right_run_id: string;
  status: "STABLE" | "CHANGED";
  left_only_count: number;
  right_only_count: number;
  payload_changed_count: number;
  left_only_ids: string[];
  right_only_ids: string[];
  payload_changed_ids: string[];
  id_sha256_equal: boolean;
  platform_counts_equal: boolean;
  sector_counts_equal: boolean;
  product_type_counts_equal: boolean;
  product_counter_delta_equal: boolean;
} {
  const leftOnly = [...left.payloadHashes.keys()]
    .filter((id) => !right.payloadHashes.has(id))
    .sort();
  const rightOnly = [...right.payloadHashes.keys()]
    .filter((id) => !left.payloadHashes.has(id))
    .sort();
  const changed = [...left.payloadHashes.entries()]
    .filter(([id, hash]) => {
      const rightHash = right.payloadHashes.get(id);
      return rightHash !== undefined && rightHash !== hash;
    })
    .map(([id]) => id)
    .sort();
  const idShaEqual =
    left.computedDatasetIdSha256 === right.computedDatasetIdSha256;
  const platformCountsEqual =
    canonicalOneWindowJson(left.report.platform_counts) ===
    canonicalOneWindowJson(right.report.platform_counts);
  const sectorCountsEqual =
    canonicalOneWindowJson(left.report.sector_counts) ===
    canonicalOneWindowJson(right.report.sector_counts);
  const productTypeCountsEqual =
    canonicalOneWindowJson(left.report.product_type_counts) ===
    canonicalOneWindowJson(right.report.product_type_counts);
  const productCounterDeltaEqual =
    left.report.search_index_minus_product_count ===
    right.report.search_index_minus_product_count;
  const stable =
    left.report.status === "COMPLETE" &&
    right.report.status === "COMPLETE" &&
    leftOnly.length === 0 &&
    rightOnly.length === 0 &&
    changed.length === 0 &&
    idShaEqual &&
    platformCountsEqual &&
    sectorCountsEqual &&
    productTypeCountsEqual &&
    productCounterDeltaEqual;
  return {
    left_run_id: left.report.run_id,
    right_run_id: right.report.run_id,
    status: stable ? "STABLE" : "CHANGED",
    left_only_count: leftOnly.length,
    right_only_count: rightOnly.length,
    payload_changed_count: changed.length,
    left_only_ids: leftOnly,
    right_only_ids: rightOnly,
    payload_changed_ids: changed,
    id_sha256_equal: idShaEqual,
    platform_counts_equal: platformCountsEqual,
    sector_counts_equal: sectorCountsEqual,
    product_type_counts_equal: productTypeCountsEqual,
    product_counter_delta_equal: productCounterDeltaEqual,
  };
}

const runIds = process.argv.slice(2);
if (runIds.length !== 3 || new Set(runIds).size !== 3) {
  throw new Error(
    "Usage: compare-data-one-window-runs.ts <baseline-run-id> <zero-run-1-id> <zero-run-2-id>",
  );
}
const snapshots = runIds.map(loadRun);
const parserVersions = new Set(
  snapshots.map(({ report }) => report.parser_version),
);
const collectorVersions = new Set(
  snapshots.map(({ report }) => report.collector_version),
);
const comparisons = [
  compareRuns(snapshots[0]!, snapshots[1]!),
  compareRuns(snapshots[1]!, snapshots[2]!),
];
const repeatRunsHaveZeroDbDelta = snapshots.slice(1).every(({ report }) =>
  report.new_count === 0 &&
  report.changed_count === 0 &&
  report.missing_count === 0
);
const stable =
  parserVersions.size === 1 &&
  collectorVersions.size === 1 &&
  comparisons.every(({ status }) => status === "STABLE") &&
  repeatRunsHaveZeroDbDelta;
const report = {
  report_version: "data-one-window-repeat-comparison-v1",
  generated_at: utcNow(),
  status: stable ? "STABLE" : "CHANGED",
  baseline_run_id: runIds[0],
  zero_delta_run_ids: runIds.slice(1),
  collector_versions: [...collectorVersions],
  parser_versions: [...parserVersions],
  reported_total: snapshots[2]!.report.reported_total,
  unique_dataset_ids: snapshots[2]!.report.unique_dataset_ids,
  dataset_id_sha256: snapshots[2]!.computedDatasetIdSha256,
  raw_page_counts: snapshots.map(({ report, rawPageCount }) => ({
    run_id: report.run_id,
    raw_page_count: rawPageCount,
  })),
  repeat_runs_have_zero_db_delta: repeatRunsHaveZeroDbDelta,
  product_counter_delta:
    snapshots[2]!.report.search_index_minus_product_count,
  comparisons,
};
const reportPath = resolve(
  repositoryRoot,
  "inventory/reports",
  `data-one-window-repeat-comparison-${compactTimestamp()}.json`,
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
if (!stable) process.exitCode = 2;
