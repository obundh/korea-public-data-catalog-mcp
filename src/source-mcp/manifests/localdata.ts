import { createHash } from "node:crypto";

import rawContracts from "../generated/localdata-contracts.json" with { type: "json" };

import type {
  OperationParameterManifest,
  SourceManifest,
  SourceOperationManifest,
} from "../types.js";

const HOST = "www.data.go.kr";
const NOTICE_URL =
  "https://www.data.go.kr/bbs/ntc/selectNotice.do?originId=NOTICE_0000000004824";
const EXPECTED_SOURCE_EXPORT_SHA256 =
  "146eda282bdd29152034077f1a03ebceb9d523b975259fd8990f1e0ca707de45";
const EXPECTED_GENERATED_PAYLOAD_SHA256 =
  "cc55b10adb8a0af17365d855c43c3dd946a966b38cf5289da4a186c43252b914";
const MAX_HTML_BYTES = 2 * 1024 * 1024;

export type LocaldataAccessType = "API" | "FILE";
export type LocaldataUniverseKind = "PERMIT" | "CONVENIENCE";

export interface LocaldataAccessUnitContract {
  dataset_id: string;
  access_type: LocaldataAccessType;
  public_data_id: string;
  title: string;
  landing_url: string;
  source_modified_at: string;
  access_views: string[];
  format: string;
  api_type: string | null;
  reported_file_rows: number | null;
  mcp_checklist_status: string;
}

export interface LocaldataDatasetContract {
  dataset_id: string;
  universe_sequence: number;
  universe_kind: LocaldataUniverseKind;
  universe_label: string;
  group_name: string;
  logical_service_name: string;
  access_units: LocaldataAccessUnitContract[];
}

interface LocaldataContractBundle {
  contract_version: "localdata-source-contracts-v1";
  official_source_id: "localdata";
  official_notice_url: string;
  source_export_schema_version: "localdata-access-units-v1";
  source_export_sha256: string;
  enumeration_status: "COMPLETE";
  content_capture_status: "PARTIAL_NOT_DOWNLOADED";
  logical_dataset_count: number;
  access_unit_count: number;
  access_type_counts: { API: number; FILE: number };
  universe_kind_counts: { PERMIT: number; CONVENIENCE: number };
  logical_datasets: LocaldataDatasetContract[];
  generated_payload_sha256: string;
}

export const localdataContracts = rawContracts as LocaldataContractBundle;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function generatedPayloadHash(bundle: LocaldataContractBundle): string {
  return sha256(
    JSON.stringify({
      contract_version: bundle.contract_version,
      official_source_id: bundle.official_source_id,
      official_notice_url: bundle.official_notice_url,
      source_export_schema_version: bundle.source_export_schema_version,
      source_export_sha256: bundle.source_export_sha256,
      enumeration_status: bundle.enumeration_status,
      content_capture_status: bundle.content_capture_status,
      logical_dataset_count: bundle.logical_dataset_count,
      access_unit_count: bundle.access_unit_count,
      access_type_counts: bundle.access_type_counts,
      universe_kind_counts: bundle.universe_kind_counts,
      logical_datasets: bundle.logical_datasets,
    }),
  );
}

function validateGeneratedContracts(bundle: LocaldataContractBundle): void {
  if (
    bundle.contract_version !== "localdata-source-contracts-v1" ||
    bundle.official_source_id !== "localdata" ||
    bundle.official_notice_url !== NOTICE_URL ||
    bundle.source_export_schema_version !== "localdata-access-units-v1" ||
    bundle.source_export_sha256 !== EXPECTED_SOURCE_EXPORT_SHA256 ||
    bundle.enumeration_status !== "COMPLETE" ||
    bundle.content_capture_status !== "PARTIAL_NOT_DOWNLOADED" ||
    bundle.logical_dataset_count !== 209 ||
    bundle.access_unit_count !== 418 ||
    bundle.access_type_counts.API !== 209 ||
    bundle.access_type_counts.FILE !== 209 ||
    bundle.universe_kind_counts.PERMIT !== 195 ||
    bundle.universe_kind_counts.CONVENIENCE !== 14 ||
    bundle.logical_datasets.length !== 209 ||
    bundle.generated_payload_sha256 !== EXPECTED_GENERATED_PAYLOAD_SHA256 ||
    generatedPayloadHash(bundle) !== bundle.generated_payload_sha256
  ) {
    throw new Error(
      "LOCALDATA generated contract invariant changed; regenerate twice and re-audit the converged export before registering it",
    );
  }

  const logicalIds = new Set<string>();
  const logicalNames = new Set<string>();
  const accessIds = new Set<string>();
  const universeCounts = { PERMIT: 0, CONVENIENCE: 0 };
  const accessCounts = { API: 0, FILE: 0 };
  for (const [index, dataset] of bundle.logical_datasets.entries()) {
    const sequence = index + 1;
    const expectedLogicalId = `LOGICAL:${String(sequence).padStart(4, "0")}`;
    if (
      dataset.universe_sequence !== sequence ||
      dataset.dataset_id !== expectedLogicalId ||
      logicalIds.has(dataset.dataset_id) ||
      logicalNames.has(dataset.logical_service_name) ||
      (dataset.universe_kind !== "PERMIT" &&
        dataset.universe_kind !== "CONVENIENCE") ||
      dataset.access_units.length !== 2 ||
      dataset.access_units[0]?.access_type !== "API" ||
      dataset.access_units[1]?.access_type !== "FILE"
    ) {
      throw new Error(`LOCALDATA generated logical pair invariant failed: ${sequence}`);
    }
    logicalIds.add(dataset.dataset_id);
    logicalNames.add(dataset.logical_service_name);
    universeCounts[dataset.universe_kind] += 1;
    for (const access of dataset.access_units) {
      const expectedAccessId = `${access.access_type}:${access.public_data_id}`;
      const expectedSuffix =
        access.access_type === "API" ? "openapi.do" : "fileData.do";
      if (
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(access.public_data_id) ||
        access.dataset_id !== expectedAccessId ||
        accessIds.has(access.dataset_id) ||
        access.landing_url !==
          `https://${HOST}/data/${access.public_data_id}/${expectedSuffix}`
      ) {
        throw new Error(
          `LOCALDATA generated access unit invariant failed: ${access.dataset_id}`,
        );
      }
      accessIds.add(access.dataset_id);
      accessCounts[access.access_type] += 1;
    }
  }
  if (
    logicalIds.size !== 209 ||
    logicalNames.size !== 209 ||
    accessIds.size !== 418 ||
    universeCounts.PERMIT !== 195 ||
    universeCounts.CONVENIENCE !== 14 ||
    accessCounts.API !== 209 ||
    accessCounts.FILE !== 209
  ) {
    throw new Error("LOCALDATA generated count/duplicate/pair reconciliation failed");
  }
}

validateGeneratedContracts(localdataContracts);

const publicDataIdParameter: OperationParameterManifest = {
  name: "public_data_id",
  location: "path",
  type: "string",
  required: true,
  description:
    "생성 계약의 API:<id> 또는 FILE:<id> 접근 단위에 포함된 공공데이터포털 목록키",
  pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
};

export const localdataOperations: SourceOperationManifest[] = [
  {
    id: "get_api_landing",
    title: "LOCALDATA 후속 OpenAPI landing page",
    description:
      "생성 계약에 포함된 209개 API 접근 단위의 공공데이터포털 landing page만 읽습니다. 실제 원천 API를 호출하지 않습니다.",
    method: "GET",
    hostname: HOST,
    pathTemplate: "/data/{public_data_id}/openapi.do",
    parameters: [publicDataIdParameter],
    credentialId: null,
    risk: "read",
    timeoutMs: 20_000,
    maxResponseBytes: MAX_HTML_BYTES,
    acceptedStatusCodes: [200],
    acceptedContentTypes: ["text/html"],
  },
  {
    id: "get_file_landing",
    title: "LOCALDATA 후속 파일데이터 landing page",
    description:
      "생성 계약에 포함된 209개 FILE 접근 단위의 공공데이터포털 landing page만 읽습니다. 파일을 다운로드하지 않습니다.",
    method: "GET",
    hostname: HOST,
    pathTemplate: "/data/{public_data_id}/fileData.do",
    parameters: [publicDataIdParameter],
    credentialId: null,
    risk: "read",
    timeoutMs: 20_000,
    maxResponseBytes: MAX_HTML_BYTES,
    acceptedStatusCodes: [200],
    acceptedContentTypes: ["text/html"],
  },
];

export const localdataManifest: SourceManifest = {
  manifestVersion: "source-mcp-manifest-v0.1",
  sourceId: "localdata",
  displayName: "지방행정 인허가·생활편의정보 소스 MCP",
  status: "experimental",
  owner: "행정안전부",
  description:
    "구 LOCALDATA의 공공데이터포털 후속 209개 논리 데이터셋과 정확한 API·FILE 418개 접근 단위를 키 없이 검색하는 embedded catalog MCP",
  officialGuideUrl: NOTICE_URL,
  allowedHosts: [HOST],
  credentials: [],
  operations: localdataOperations,
  downloadPolicy: {
    optInEnvVar: "LOCALDATA_ALLOW_DOWNLOADS",
    defaultMaxBytes: MAX_HTML_BYTES,
    hardMaxBytes: MAX_HTML_BYTES,
  },
};
