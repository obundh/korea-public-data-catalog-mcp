import { createHash } from "node:crypto";

import type { OneWindowPlatformRow } from "./nia-sector-platform-audit-lib.js";

export const ONE_WINDOW_DATASET_SOURCE_FIELDS = [
  "dataset_id",
  "crtr_gds_no",
  "title",
  "description",
  "plaform_name",
  "gds_clsf_nm",
  "categories",
  "classifies",
  "type",
  "file_type",
  "price_info",
  "keywords",
  "modified",
] as const;

export interface OneWindowDatasetDocument {
  elasticId: string;
  datasetId: string;
  catalogId: string;
  title: string;
  description: string;
  platformName: string;
  sectorName: string;
  categoryName: string;
  catalogClassification: string;
  productType: string;
  fileType: string;
  priceInfo: string;
  keywords: string | null;
  modified: string;
}

export interface OneWindowPitHit {
  document: OneWindowDatasetDocument;
  sort: unknown[];
}

export interface OneWindowPitPage {
  reportedTotal: number;
  totalRelation: "eq";
  pitId: string | null;
  hits: OneWindowPitHit[];
}

export interface OneWindowPlatformMetadata {
  platformId: string | null;
  listedName: string | null;
  homepage: string | null;
  owner: string | null;
}

export interface OneWindowInventoryRecord {
  externalId: string;
  recordType: "ONE_WINDOW_DATASET";
  title: string;
  description: string;
  classification: string;
  providerCode: string;
  providerName: string;
  landingUrl: string;
  sourceModifiedAt: string | null;
  payload: Record<string, unknown>;
}

export interface OneWindowEnumerationAudit {
  reportedTotal: number;
  enumeratedRows: number;
  uniqueDatasetIds: number;
  duplicateDatasetIds: string[];
  datasetIdSha256: string;
  platformCounts: Record<string, number>;
  sectorCounts: Record<string, number>;
  categoryCounts: Record<string, number>;
  productTypeCounts: Record<string, number>;
  fileTypeCounts: Record<string, number>;
  platformPartitionSum: number;
  sectorPartitionSum: number;
  categoryPartitionSum: number;
  productTypePartitionSum: number;
  fileTypePartitionSum: number;
}

export interface OneWindowRunCompletenessInput {
  explicitCapConfigured: boolean;
  reportedTotal: number;
  enumeratedRows: number;
  uniqueDatasetIds: number;
  duplicateDatasetIds: string[];
  totalsConsistentAcrossPages: boolean;
  platformPartitionSum: number;
  sectorPartitionSum: number;
  categoryPartitionSum: number;
  productTypePartitionSum: number;
  fileTypePartitionSum: number;
  unmatchedPlatformNames: string[];
  rawPageCount: number;
}

export interface OneWindowRunCompleteness {
  status: "COMPLETE" | "PARTIAL";
  complete: boolean;
  partialReasons: string[];
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function requireObject(
  value: unknown,
  context: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${context} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requiredString(
  object: Record<string, unknown>,
  key: string,
  context: string,
): string {
  const value = object[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${context}.${key} must be a nonempty string`);
  }
  return value.trim();
}

function requiredText(
  object: Record<string, unknown>,
  key: string,
  context: string,
): string {
  const value = object[key];
  if (typeof value !== "string") {
    throw new Error(`${context}.${key} must be a string`);
  }
  return value.trim();
}

function optionalString(
  object: Record<string, unknown>,
  key: string,
  context: string,
): string | null {
  const value = object[key];
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") {
    throw new Error(`${context}.${key} must be a string or null`);
  }
  return value.trim() || null;
}

export function sha256OneWindow(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalizeOneWindowPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeOneWindowPayload);
  if (typeof value !== "object" || value === null) return value;
  const object = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(object)
      .sort(compareStrings)
      .map((key) => [key, canonicalizeOneWindowPayload(object[key])]),
  );
}

export function canonicalOneWindowJson(value: unknown): string {
  return JSON.stringify(canonicalizeOneWindowPayload(value));
}

export function parseOneWindowPitPage(value: unknown): OneWindowPitPage {
  const root = requireObject(value, "One-window PIT response");
  const hitsContainer = requireObject(root.hits, "One-window PIT response.hits");
  const total = requireObject(
    hitsContainer.total,
    "One-window PIT response.hits.total",
  );
  const reportedTotal = Number(total.value);
  if (!Number.isSafeInteger(reportedTotal) || reportedTotal < 0) {
    throw new Error("One-window PIT total must be a nonnegative integer");
  }
  if (total.relation !== "eq") {
    throw new Error("One-window PIT total must be exact relation=eq");
  }
  if (!Array.isArray(hitsContainer.hits)) {
    throw new Error("One-window PIT response.hits.hits must be an array");
  }
  const hits = hitsContainer.hits.map((raw, index): OneWindowPitHit => {
    const hit = requireObject(raw, `One-window PIT hit[${index}]`);
    const source = requireObject(
      hit._source,
      `One-window PIT hit[${index}]._source`,
    );
    const elasticId = requiredString(hit, "_id", `One-window PIT hit[${index}]`);
    if (!Array.isArray(hit.sort) || hit.sort.length === 0) {
      throw new Error(`One-window PIT hit[${index}].sort must be nonempty`);
    }
    return {
      document: {
        elasticId,
        datasetId: requiredString(
          source,
          "dataset_id",
          `One-window PIT hit[${index}]._source`,
        ),
        catalogId: requiredString(
          source,
          "crtr_gds_no",
          `One-window PIT hit[${index}]._source`,
        ),
        title: requiredString(
          source,
          "title",
          `One-window PIT hit[${index}]._source`,
        ),
        description: requiredText(
          source,
          "description",
          `One-window PIT hit[${index}]._source`,
        ),
        platformName: requiredString(
          source,
          "plaform_name",
          `One-window PIT hit[${index}]._source`,
        ),
        sectorName: requiredString(
          source,
          "gds_clsf_nm",
          `One-window PIT hit[${index}]._source`,
        ),
        categoryName: requiredString(
          source,
          "categories",
          `One-window PIT hit[${index}]._source`,
        ),
        catalogClassification: requiredString(
          source,
          "classifies",
          `One-window PIT hit[${index}]._source`,
        ),
        productType: requiredString(
          source,
          "type",
          `One-window PIT hit[${index}]._source`,
        ),
        fileType: requiredString(
          source,
          "file_type",
          `One-window PIT hit[${index}]._source`,
        ),
        priceInfo: requiredString(
          source,
          "price_info",
          `One-window PIT hit[${index}]._source`,
        ),
        keywords: optionalString(
          source,
          "keywords",
          `One-window PIT hit[${index}]._source`,
        ),
        modified: requiredString(
          source,
          "modified",
          `One-window PIT hit[${index}]._source`,
        ),
      },
      sort: hit.sort,
    };
  });
  const pitId = optionalString(root, "pit_id", "One-window PIT response");
  return {
    reportedTotal,
    totalRelation: "eq",
    pitId,
    hits,
  };
}

export function normalizeOneWindowModified(value: string): string | null {
  const compact = value.trim();
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(compact);
  if (match === null) return compact || null;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

export function normalizeOneWindowCatalogIds(value: string): string[] {
  return [...new Set(value.split(/\s+/).map((item) => item.trim()).filter(Boolean))]
    .sort((left, right) =>
      left.localeCompare(right, "en", { numeric: true }),
    );
}

export function resolveOneWindowPlatformMetadata(
  platformName: string,
  platforms: readonly OneWindowPlatformRow[],
): OneWindowPlatformMetadata {
  const listingName =
    platformName === "공간융합" ? "공간데이터마켓" : platformName;
  const row = platforms.find(({ name }) => name === listingName) ?? null;
  return {
    platformId: row?.platformId ?? null,
    listedName: row?.name ?? null,
    homepage: row?.homepage ?? null,
    owner: row?.owner ?? null,
  };
}

export function buildOneWindowInventoryRecord(
  document: OneWindowDatasetDocument,
  platform: OneWindowPlatformMetadata,
): OneWindowInventoryRecord {
  const sourceModifiedAt = normalizeOneWindowModified(document.modified);
  const landingUrl = `https://www.data1window.kr/dbSrch/detail?id=${encodeURIComponent(document.elasticId)}`;
  const classificationParts = [
    document.platformName,
    document.sectorName,
    document.categoryName,
  ].filter((value, index, values) => values.indexOf(value) === index);
  const payload = {
    schema_version: "one-window-dataset-v2",
    elastic_id: document.elasticId,
    dataset_id: document.datasetId,
    catalog_ids: normalizeOneWindowCatalogIds(document.catalogId),
    title: document.title,
    description: document.description,
    platform: {
      name: document.platformName,
      registry_id: platform.platformId,
      registry_name: platform.listedName,
      homepage: platform.homepage,
      listed_owner: platform.owner,
    },
    sector: {
      name: document.sectorName,
      category: document.categoryName,
    },
    format: {
      product_type: document.productType,
      file_type: document.fileType,
    },
    access: {
      price_info: document.priceInfo,
    },
    keywords: document.keywords,
    modified: document.modified,
    source_modified_at: sourceModifiedAt,
    landing_url: landingUrl,
  };
  return {
    externalId: document.datasetId,
    recordType: "ONE_WINDOW_DATASET",
    title: document.title,
    description: document.description,
    classification: classificationParts.join(" > "),
    providerCode: platform.platformId ?? "",
    providerName: document.platformName,
    landingUrl,
    sourceModifiedAt,
    payload,
  };
}

function sortedCounts(
  documents: readonly OneWindowDatasetDocument[],
  select: (document: OneWindowDatasetDocument) => string,
): Record<string, number> {
  const counts = new Map<string, number>();
  for (const document of documents) {
    const key = select(document);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Object.fromEntries(
    [...counts.entries()].sort(([left], [right]) => compareStrings(left, right)),
  );
}

function sumCounts(counts: Record<string, number>): number {
  return Object.values(counts).reduce((sum, count) => sum + count, 0);
}

export function auditOneWindowEnumeration(
  documents: readonly OneWindowDatasetDocument[],
  reportedTotal: number,
): OneWindowEnumerationAudit {
  const datasetCounts = new Map<string, number>();
  for (const document of documents) {
    datasetCounts.set(
      document.datasetId,
      (datasetCounts.get(document.datasetId) ?? 0) + 1,
    );
  }
  const duplicateDatasetIds = [...datasetCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([datasetId]) => datasetId)
    .sort((left, right) =>
      left.localeCompare(right, "en", { numeric: true }),
    );
  const datasetIds = [...datasetCounts.keys()].sort((left, right) =>
    left.localeCompare(right, "en", { numeric: true }),
  );
  const platformCounts = sortedCounts(documents, ({ platformName }) => platformName);
  const sectorCounts = sortedCounts(documents, ({ sectorName }) => sectorName);
  const categoryCounts = sortedCounts(documents, ({ categoryName }) => categoryName);
  const productTypeCounts = sortedCounts(documents, ({ productType }) => productType);
  const fileTypeCounts = sortedCounts(documents, ({ fileType }) => fileType);
  return {
    reportedTotal,
    enumeratedRows: documents.length,
    uniqueDatasetIds: datasetIds.length,
    duplicateDatasetIds,
    datasetIdSha256: sha256OneWindow(datasetIds.join("\n")),
    platformCounts,
    sectorCounts,
    categoryCounts,
    productTypeCounts,
    fileTypeCounts,
    platformPartitionSum: sumCounts(platformCounts),
    sectorPartitionSum: sumCounts(sectorCounts),
    categoryPartitionSum: sumCounts(categoryCounts),
    productTypePartitionSum: sumCounts(productTypeCounts),
    fileTypePartitionSum: sumCounts(fileTypeCounts),
  };
}

export function evaluateOneWindowRunCompleteness(
  input: OneWindowRunCompletenessInput,
): OneWindowRunCompleteness {
  const partialReasons = [
    input.explicitCapConfigured ? "EXPLICIT_PAGE_CAP_CONFIGURED" : null,
    !input.totalsConsistentAcrossPages ? "PIT_TOTAL_CHANGED_DURING_RUN" : null,
    input.enumeratedRows !== input.reportedTotal
      ? "ENUMERATED_ROWS_DO_NOT_MATCH_REPORTED_TOTAL"
      : null,
    input.uniqueDatasetIds !== input.reportedTotal
      ? "UNIQUE_DATASET_IDS_DO_NOT_MATCH_REPORTED_TOTAL"
      : null,
    input.duplicateDatasetIds.length > 0 ? "DUPLICATE_DATASET_IDS" : null,
    input.platformPartitionSum !== input.reportedTotal
      ? "PLATFORM_PARTITION_SUM_MISMATCH"
      : null,
    input.sectorPartitionSum !== input.reportedTotal
      ? "SECTOR_PARTITION_SUM_MISMATCH"
      : null,
    input.categoryPartitionSum !== input.reportedTotal
      ? "CATEGORY_PARTITION_SUM_MISMATCH"
      : null,
    input.productTypePartitionSum !== input.reportedTotal
      ? "PRODUCT_TYPE_PARTITION_SUM_MISMATCH"
      : null,
    input.fileTypePartitionSum !== input.reportedTotal
      ? "FILE_TYPE_PARTITION_SUM_MISMATCH"
      : null,
    input.unmatchedPlatformNames.length > 0
      ? "UNMATCHED_PLATFORM_REGISTRY_NAMES"
      : null,
    input.rawPageCount < 1 ? "RAW_SEARCH_EVIDENCE_MISSING" : null,
  ].filter((value): value is string => value !== null);
  return {
    status: partialReasons.length === 0 ? "COMPLETE" : "PARTIAL",
    complete: partialReasons.length === 0,
    partialReasons,
  };
}
