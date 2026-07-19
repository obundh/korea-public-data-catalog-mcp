import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import { parse } from "csv-parse";

const root = resolve(import.meta.dirname, "..");
const inputPath = resolve(
  root,
  process.argv[2] ??
    "inventory/raw/data-go-kr/official-list-2026-06-30.csv",
);
const outputPath = resolve(
  root,
  process.argv[3] ??
    "catalog/data-go-kr-public-catalog-2026-06-30.json.gz",
);
const manifestPath = resolve(
  root,
  process.argv[4] ??
    "catalog/data-go-kr-public-catalog-2026-06-30.manifest.json",
);

const SOURCE_ARTIFACT_SHA256 =
  "eaf911c6171ed7ca4e37c58f8afff866ff37f15b763cc5746c347ea347613c67";
const PARSED_RECORD_COUNT = 96_056;
const SOURCE_REPORTED_RECORD_COUNT = 87_581;
const SNAPSHOT_DATE = "2026-06-30";
const SOURCE_URL = "https://www.data.go.kr/data/15062804/fileData.do";
const FIELD_NAMES = Object.freeze([
  "catalog_key",
  "catalog_type",
  "title",
  "provider",
  "classification",
  "format",
  "update_cycle",
  "official_url",
  "source_license_label",
  "keywords",
]);
const EXPECTED_TYPE_COUNTS = Object.freeze({ FILE: 83_695, API: 12_061, STD: 300 });
const SENSITIVE_METADATA_PATTERNS = Object.freeze([
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/iu,
  /(?:^|\D)(?:01[016789]|0(?:2|[3-6][1-5]))[-\s]?\d{3,4}[-\s]?\d{4}(?:\D|$)/u,
  /(?:^|\D)\d{6}\s*-?\s*[1-8]\d{6}(?:\D|$)/u,
]);

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function required(record, key, rowNumber) {
  const value = record[key]?.normalize("NFKC").trim() ?? "";
  if (!value) throw new Error(`row ${rowNumber}: missing required column ${key}`);
  return value;
}

function optional(record, key) {
  return record[key]?.normalize("NFKC").trim() ?? "";
}

const sourceBytes = await readFile(inputPath);
const sourceSha256 = sha256(sourceBytes);
if (sourceSha256 !== SOURCE_ARTIFACT_SHA256) {
  throw new Error(
    `unexpected source artifact sha256: ${sourceSha256} (expected ${SOURCE_ARTIFACT_SHA256})`,
  );
}

/** @type {string[][]} */
const records = [];
const uniqueKeys = new Set();
const catalogTypeCounts = {};
let rowNumber = 1;
const parser = createReadStream(inputPath).pipe(
  parse({
    bom: true,
    columns: true,
    relax_column_count: false,
    skip_empty_lines: true,
  }),
);
for await (const record of parser) {
  rowNumber += 1;
  const catalogKey = required(record, "목록키", rowNumber);
  const catalogType = required(record, "목록유형", rowNumber);
  const identity = `${catalogType}\0${catalogKey}`;
  if (uniqueKeys.has(identity)) {
    throw new Error(`row ${rowNumber}: duplicate catalog identity ${catalogType}:${catalogKey}`);
  }
  uniqueKeys.add(identity);
  catalogTypeCounts[catalogType] = (catalogTypeCounts[catalogType] ?? 0) + 1;
  const publicRecord = [
    catalogKey,
    catalogType,
    required(record, "목록명", rowNumber),
    required(record, "제공기관", rowNumber),
    optional(record, "분류체계"),
    optional(record, "확장자(데이터포맷)"),
    optional(record, "업데이트 주기"),
    required(record, "목록 URL", rowNumber),
    optional(record, "이용허락범위"),
    optional(record, "키워드"),
  ];
  if (
    publicRecord.some((value) =>
      SENSITIVE_METADATA_PATTERNS.some((pattern) => pattern.test(value)),
    )
  ) {
    throw new Error(`row ${rowNumber}: selected metadata contains contact or ID data`);
  }
  records.push(publicRecord);
}

if (records.length !== PARSED_RECORD_COUNT) {
  throw new Error(
    `unexpected parsed record count: ${records.length} (expected ${PARSED_RECORD_COUNT})`,
  );
}
if (uniqueKeys.size !== records.length) {
  throw new Error("catalog identities are not unique");
}
if (JSON.stringify(catalogTypeCounts) !== JSON.stringify(EXPECTED_TYPE_COUNTS)) {
  throw new Error(
    `unexpected catalog type counts: ${JSON.stringify(catalogTypeCounts)}`,
  );
}

const catalog = {
  catalog_version: "data-go-kr-public-routing-catalog-v1",
  source_id: "data-go-kr-monthly-list",
  source_url: SOURCE_URL,
  source_snapshot_date: SNAPSHOT_DATE,
  source_artifact_sha256: SOURCE_ARTIFACT_SHA256,
  parsed_record_count: PARSED_RECORD_COUNT,
  source_reported_record_count: SOURCE_REPORTED_RECORD_COUNT,
  count_discrepancy: PARSED_RECORD_COUNT - SOURCE_REPORTED_RECORD_COUNT,
  catalog_type_counts: catalogTypeCounts,
  count_reconciliation:
    "The official CSV contains 96,056 unique (catalog_type, catalog_key) rows while the source detail page reports 87,581 rows. No CSV rows were silently dropped.",
  contains_actual_data_values: false,
  contains_source_descriptions: false,
  contains_contact_details: false,
  fields: FIELD_NAMES,
  global_fields: ["source_snapshot_date"],
  records,
};
const uncompressed = Buffer.from(JSON.stringify(catalog), "utf8");
const compressed = gzipSync(uncompressed, { level: 9 });

const manifest = {
  catalog_version: catalog.catalog_version,
  source_id: catalog.source_id,
  source_url: SOURCE_URL,
  source_snapshot_date: SNAPSHOT_DATE,
  source_artifact_sha256: SOURCE_ARTIFACT_SHA256,
  parsed_record_count: PARSED_RECORD_COUNT,
  source_reported_record_count: SOURCE_REPORTED_RECORD_COUNT,
  count_discrepancy: catalog.count_discrepancy,
  catalog_type_counts: catalogTypeCounts,
  row_identity: ["catalog_type", "catalog_key"],
  fields: FIELD_NAMES,
  global_fields: ["source_snapshot_date"],
  contains_actual_data_values: false,
  contains_source_descriptions: false,
  contains_contact_details: false,
  uncompressed_bytes: uncompressed.byteLength,
  compressed_bytes: compressed.byteLength,
  uncompressed_sha256: sha256(uncompressed),
  compressed_sha256: sha256(compressed),
};

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, compressed);
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
