import { createHash } from "node:crypto";

import rawContracts from "../generated/vworld-catalog-contracts.json" with { type: "json" };

import type {
  OperationParameterManifest,
  SourceManifest,
  SourceOperationManifest,
} from "../types.js";

const HOST = "api.vworld.kr";
const GUIDE = "https://www.vworld.kr/dev/v4dv_catalogguide_s001.do";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const EXPECTED_RUN_ID =
  "vworld-official-manifests-20260718224718013";
const EXPECTED_PRECEDING_RUN_ID =
  "vworld-official-manifests-20260718224438251";
const EXPECTED_SOURCE_ARTIFACT_AGGREGATE_SHA256 =
  "dbd7e13bef748eca164bf85e4a7e47ba968d43b9da46b4e511b72687b8cd5045";
const EXPECTED_PRECEDING_SOURCE_ARTIFACT_AGGREGATE_SHA256 =
  "7ee1de6ffed35654d0e8de0fe580942f6c3af870c953a88a90e9d4c9aa99cb45";
const EXPECTED_RUN_REPORT_SHA256 =
  "93af6737bc253a84fe7db432dcdc7f58d10b9c61824ab68ab976651726273779";
const EXPECTED_PRECEDING_RUN_REPORT_SHA256 =
  "6fce5b18995f6d87808c52498736479cb6f8cbdead50f98a6ffac82cf5411a82";
const EXPECTED_RAW_ARTIFACT_IDENTITY_SHA256 =
  "9a3a2befa4a20cfc8326d439aee7ed4d900a6755e6d7b58b4743e05dd8e44a86";
const EXPECTED_CATALOG_GUIDE_ARTIFACT_SHA256 =
  "46af1a03067df89f42d8d1e65f9275d7ea22db8d02847537fd7f841cd6c7529d";
const EXPECTED_SOURCE_OBSERVATION_AGGREGATE_SHA256 =
  "dda35cc17485bbfe854438e4c62ccdaba1995232bbaf4d1a3551580ad69f655a";
const EXPECTED_GENERATED_PAYLOAD_SHA256 =
  "de3b8880dc53495e523891a9fe180d8d91be681f55631925ca90b4f93fbb144d";

export type VworldServiceCode = "DT" | "MK" | "NA";
export type VworldOperationId =
  | "list_download_classes"
  | "list_download_datasets"
  | "list_download_resources_by_dataset_id"
  | "search_download_resources_by_name";

export interface VworldContractField {
  name: string;
  description: string;
  documented_values: string;
}

export interface VworldRequestContractField extends VworldContractField {
  required: boolean;
}

export interface VworldOperationContract {
  operation_id: VworldOperationId;
  source_operation_id: "getGidList" | "getGidDsList" | "getDatasetList";
  title: string;
  method: "GET";
  origin: string;
  path: string;
  formats: ["json", "xml"];
  request_fields: VworldRequestContractField[];
  response_fields: VworldContractField[];
}

export interface VworldClassificationContract {
  classification_id: string;
  gid_cd: string;
  gid_nm: string;
  dataset_count: number;
  public_api_exposed_dataset_count: number;
}

export interface VworldDatasetContract {
  dataset_id: string;
  vworld_dataset_id: string;
  service_code: VworldServiceCode;
  gid_cd: string;
  gid_nm: string;
  title: string;
  description: string;
  provider: string;
  landing_url: string;
  classification_path: string[];
  formats: string[];
  base_date: string | null;
  modified_date: string | null;
  public_catalog_api_exposed: boolean;
  callable: boolean;
  resource_metadata_count: number;
  map_layer_access_count: number;
  binary_download_requires_portal_login: boolean;
}

export interface VworldCatalogContractBundle {
  contract_version: "vworld-catalog-source-contracts-v1";
  official_source_id: "vworld";
  official_api_origin: "https://api.vworld.kr";
  official_catalog_guide_url: string;
  provenance: {
    run_id: string;
    preceding_same_version_run_id: string;
    epoch_id: string;
    collector_version: string;
    parser_version: string;
    source_artifact_aggregate_sha256: string;
    preceding_source_artifact_aggregate_sha256: string;
    run_report_sha256: string;
    preceding_run_report_sha256: string;
    raw_artifact_occurrence_count: number;
    raw_artifact_identity_sha256: string;
    preceding_changed_observation_count: number;
    source_observation_aggregate_sha256: string;
    catalog_guide_artifact_sha256: string;
  };
  counts: {
    census_observations: number;
    endpoints: number;
    operation_modes: number;
    classifications: number;
    datasets: number;
    public_api_exposed_datasets: number;
    public_api_unexposed_dt_datasets: number;
    resource_observations: number;
    service_codes: Record<VworldServiceCode, number>;
  };
  operations: VworldOperationContract[];
  classifications: VworldClassificationContract[];
  datasets: VworldDatasetContract[];
  generated_payload_sha256: string;
}

export const vworldContracts = rawContracts as VworldCatalogContractBundle;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function generatedPayloadHash(bundle: VworldCatalogContractBundle): string {
  const { generated_payload_sha256: _generatedHash, ...payload } = bundle;
  return sha256(JSON.stringify(payload));
}

const formatParameter: OperationParameterManifest = {
  name: "format",
  location: "query",
  type: "string",
  required: false,
  description: "응답 형식. 생략하면 공식 기본값 XML을 사용합니다.",
  enum: ["json", "xml"],
};

const classificationParameter: OperationParameterManifest = {
  name: "gid_cd",
  location: "query",
  type: "string",
  required: true,
  description: "VWorld 다운로드 카탈로그 분류체계 코드 01..16.",
  enum: Array.from({ length: 16 }, (_value, index) =>
    String(index + 1).padStart(2, "0"),
  ),
};

const pageNumberParameter: OperationParameterManifest = {
  name: "page_no",
  wireName: "pageNo",
  location: "query",
  type: "integer",
  required: false,
  description: "응답 페이지 번호.",
  minimum: 1,
  maximum: 100_000,
};

const pageSizeParameter: OperationParameterManifest = {
  name: "num_of_rows",
  wireName: "numOfRows",
  location: "query",
  type: "integer",
  required: false,
  description: "페이지당 응답 건수. 공식 상한은 1,000건입니다.",
  minimum: 1,
  maximum: 1_000,
};

const datasetIdParameter: OperationParameterManifest = {
  name: "ds_id",
  location: "query",
  type: "string",
  required: true,
  description: "VWorld 다운로드 데이터셋 ID.",
  pattern: "^[A-Za-z0-9_]{1,64}$",
};

const datasetNameParameter: OperationParameterManifest = {
  name: "ds_nm",
  location: "query",
  type: "string",
  required: true,
  description: "리소스를 검색할 데이터셋명.",
  pattern: "^[^\\u0000-\\u001F\\u007F]{1,100}$",
};

const responseContract = {
  credentialId: null,
  risk: "read" as const,
  timeoutMs: 15_000,
  maxResponseBytes: MAX_RESPONSE_BYTES,
  acceptedStatusCodes: [200],
  acceptedContentTypes: ["application/json", "application/xml", "text/xml"],
};

export const vworldOperations: SourceOperationManifest[] = [
  {
    id: "list_download_classes",
    title: "VWorld 다운로드 분류체계 목록",
    description:
      "키 없이 공식 VWorld 다운로드 카탈로그의 16개 분류체계를 조회합니다.",
    method: "GET",
    hostname: HOST,
    pathTemplate: "/ned/dtmk/getGidList.do",
    parameters: [formatParameter],
    ...responseContract,
  },
  {
    id: "list_download_datasets",
    title: "VWorld 분류체계별 데이터셋 목록",
    description:
      "키 없이 선택한 공식 분류체계의 다운로드 데이터셋 메타데이터를 조회합니다.",
    method: "GET",
    hostname: HOST,
    pathTemplate: "/ned/dtmk/getGidDsList.do",
    parameters: [
      classificationParameter,
      pageNumberParameter,
      pageSizeParameter,
      formatParameter,
    ],
    ...responseContract,
  },
  {
    id: "list_download_resources_by_dataset_id",
    title: "VWorld 데이터셋 ID별 리소스 목록",
    description:
      "키 없이 공식 분류체계 코드와 데이터셋 ID로 다운로드 리소스 메타데이터를 조회합니다. 파일 본문은 다운로드하지 않습니다.",
    method: "GET",
    hostname: HOST,
    pathTemplate: "/ned/dtmk/getDatasetList.do",
    parameters: [
      classificationParameter,
      datasetIdParameter,
      pageNumberParameter,
      pageSizeParameter,
      formatParameter,
    ],
    ...responseContract,
  },
  {
    id: "search_download_resources_by_name",
    title: "VWorld 데이터셋명 리소스 검색",
    description:
      "키 없이 데이터셋명으로 공식 다운로드 리소스 메타데이터를 검색합니다. 파일 본문은 다운로드하지 않습니다.",
    method: "GET",
    hostname: HOST,
    pathTemplate: "/ned/dtmk/getDatasetList.do",
    parameters: [
      datasetNameParameter,
      pageNumberParameter,
      pageSizeParameter,
      formatParameter,
    ],
    ...responseContract,
  },
];

function validateGeneratedContracts(bundle: VworldCatalogContractBundle): void {
  const counts = bundle.counts;
  if (
    bundle.contract_version !== "vworld-catalog-source-contracts-v1" ||
    bundle.official_source_id !== "vworld" ||
    bundle.official_api_origin !== `https://${HOST}` ||
    bundle.official_catalog_guide_url !== GUIDE ||
    bundle.provenance.run_id !== EXPECTED_RUN_ID ||
    bundle.provenance.preceding_same_version_run_id !==
      EXPECTED_PRECEDING_RUN_ID ||
    bundle.provenance.epoch_id !== "kr-public-data-2026-07-18" ||
    bundle.provenance.collector_version !== "vworld-hierarchical-census-v2" ||
    bundle.provenance.parser_version !== "vworld-html-xml-strict-v2" ||
    bundle.provenance.source_artifact_aggregate_sha256 !==
      EXPECTED_SOURCE_ARTIFACT_AGGREGATE_SHA256 ||
    bundle.provenance.preceding_source_artifact_aggregate_sha256 !==
      EXPECTED_PRECEDING_SOURCE_ARTIFACT_AGGREGATE_SHA256 ||
    bundle.provenance.run_report_sha256 !== EXPECTED_RUN_REPORT_SHA256 ||
    bundle.provenance.preceding_run_report_sha256 !==
      EXPECTED_PRECEDING_RUN_REPORT_SHA256 ||
    bundle.provenance.raw_artifact_occurrence_count !== 2_694 ||
    bundle.provenance.raw_artifact_identity_sha256 !==
      EXPECTED_RAW_ARTIFACT_IDENTITY_SHA256 ||
    bundle.provenance.preceding_changed_observation_count !== 3 ||
    bundle.provenance.source_observation_aggregate_sha256 !==
      EXPECTED_SOURCE_OBSERVATION_AGGREGATE_SHA256 ||
    bundle.provenance.catalog_guide_artifact_sha256 !==
      EXPECTED_CATALOG_GUIDE_ARTIFACT_SHA256 ||
    counts.census_observations !== 144_357 ||
    counts.endpoints !== 3 ||
    counts.operation_modes !== 4 ||
    counts.classifications !== 16 ||
    counts.datasets !== 737 ||
    counts.public_api_exposed_datasets !== 658 ||
    counts.public_api_unexposed_dt_datasets !== 79 ||
    counts.resource_observations !== 142_506 ||
    counts.service_codes.DT !== 79 ||
    counts.service_codes.MK !== 630 ||
    counts.service_codes.NA !== 28 ||
    bundle.operations.length !== 4 ||
    bundle.classifications.length !== 16 ||
    bundle.datasets.length !== 737 ||
    bundle.generated_payload_sha256 !== EXPECTED_GENERATED_PAYLOAD_SHA256 ||
    generatedPayloadHash(bundle) !== bundle.generated_payload_sha256
  ) {
    throw new Error(
      "VWorld generated catalog contract invariant changed; regenerate twice and re-audit the official guide before registering it",
    );
  }

  const expectedOperations: Record<
    VworldOperationId,
    {
      sourceOperationId: VworldOperationContract["source_operation_id"];
      path: string;
      requestFields: string[];
      requiredFields: string[];
      responseFieldCount: number;
    }
  > = {
    list_download_classes: {
      sourceOperationId: "getGidList",
      path: "/ned/dtmk/getGidList.do",
      requestFields: ["format"],
      requiredFields: [],
      responseFieldCount: 2,
    },
    list_download_datasets: {
      sourceOperationId: "getGidDsList",
      path: "/ned/dtmk/getGidDsList.do",
      requestFields: ["format", "gid_cd", "numOfRows", "pageNo"],
      requiredFields: ["gid_cd"],
      responseFieldCount: 8,
    },
    list_download_resources_by_dataset_id: {
      sourceOperationId: "getDatasetList",
      path: "/ned/dtmk/getDatasetList.do",
      requestFields: ["ds_id", "format", "gid_cd", "numOfRows", "pageNo"],
      requiredFields: ["ds_id", "gid_cd"],
      responseFieldCount: 9,
    },
    search_download_resources_by_name: {
      sourceOperationId: "getDatasetList",
      path: "/ned/dtmk/getDatasetList.do",
      requestFields: ["ds_nm", "format", "numOfRows", "pageNo"],
      requiredFields: ["ds_nm"],
      responseFieldCount: 9,
    },
  };
  const operationIds = new Set<VworldOperationId>();
  for (const contract of bundle.operations) {
    const expected = expectedOperations[contract.operation_id];
    const manifestOperation = vworldOperations.find(
      (operation) => operation.id === contract.operation_id,
    );
    const requestFields = contract.request_fields
      .map((field) => field.name)
      .sort();
    const requiredFields = contract.request_fields
      .filter((field) => field.required)
      .map((field) => field.name)
      .sort();
    const manifestFields = (manifestOperation?.parameters ?? [])
      .map((parameter) => parameter.wireName ?? parameter.name)
      .sort();
    if (
      !expected ||
      !manifestOperation ||
      operationIds.has(contract.operation_id) ||
      contract.source_operation_id !== expected.sourceOperationId ||
      contract.method !== "GET" ||
      contract.origin !== `https://${HOST}` ||
      contract.path !== expected.path ||
      JSON.stringify(contract.formats) !== JSON.stringify(["json", "xml"]) ||
      JSON.stringify(requestFields) !==
        JSON.stringify([...expected.requestFields].sort()) ||
      JSON.stringify(requiredFields) !==
        JSON.stringify([...expected.requiredFields].sort()) ||
      JSON.stringify(manifestFields) !== JSON.stringify(requestFields) ||
      contract.response_fields.length !== expected.responseFieldCount ||
      new Set(requestFields).size !== requestFields.length ||
      new Set(contract.response_fields.map((field) => field.name)).size !==
        contract.response_fields.length ||
      contract.title.trim() === "" ||
      contract.request_fields.some(
        (field) =>
          field.name.trim() === "" ||
          typeof field.description !== "string" ||
          typeof field.documented_values !== "string" ||
          typeof field.required !== "boolean",
      ) ||
      contract.response_fields.some(
        (field) =>
          field.name.trim() === "" ||
          typeof field.description !== "string" ||
          typeof field.documented_values !== "string",
      )
    ) {
      throw new Error(
        `VWorld generated operation contract mismatch: ${contract.operation_id}`,
      );
    }
    operationIds.add(contract.operation_id);
  }

  const classificationByCode = new Map<string, VworldClassificationContract>();
  let classificationDatasetTotal = 0;
  let classificationExposedTotal = 0;
  for (let index = 0; index < bundle.classifications.length; index += 1) {
    const classification = bundle.classifications[index]!;
    const expectedCode = String(index + 1).padStart(2, "0");
    if (
      classification.gid_cd !== expectedCode ||
      classification.classification_id !== `download-class:${expectedCode}` ||
      classification.gid_nm.trim() === "" ||
      !Number.isSafeInteger(classification.dataset_count) ||
      classification.dataset_count < 0 ||
      !Number.isSafeInteger(classification.public_api_exposed_dataset_count) ||
      classification.public_api_exposed_dataset_count < 0 ||
      classification.public_api_exposed_dataset_count >
        classification.dataset_count ||
      classificationByCode.has(classification.gid_cd)
    ) {
      throw new Error(
        `VWorld generated classification invariant failed: ${classification.classification_id}`,
      );
    }
    classificationByCode.set(classification.gid_cd, classification);
    classificationDatasetTotal += classification.dataset_count;
    classificationExposedTotal +=
      classification.public_api_exposed_dataset_count;
  }

  const datasetIds = new Set<string>();
  const callableIdentities = new Set<string>();
  const datasetCountsByClass = new Map<string, number>();
  const exposedCountsByClass = new Map<string, number>();
  const serviceCounts: Record<VworldServiceCode, number> = {
    DT: 0,
    MK: 0,
    NA: 0,
  };
  let exposedDatasets = 0;
  let unexposedDtDatasets = 0;
  let resourceObservations = 0;
  let mapLayerAccesses = 0;
  for (const dataset of bundle.datasets) {
    const classification = classificationByCode.get(dataset.gid_cd);
    const expectedDatasetId = `download:${dataset.service_code}:${dataset.vworld_dataset_id}`;
    let landing: URL;
    try {
      landing = new URL(dataset.landing_url);
    } catch {
      throw new Error(
        `VWorld dataset has an invalid landing URL: ${dataset.dataset_id}`,
      );
    }
    if (
      !classification ||
      dataset.gid_nm !== classification.gid_nm ||
      dataset.dataset_id !== expectedDatasetId ||
      datasetIds.has(dataset.dataset_id) ||
      !/^[A-Za-z0-9_]{1,64}$/.test(dataset.vworld_dataset_id) ||
      !["DT", "MK", "NA"].includes(dataset.service_code) ||
      dataset.title.trim() === "" ||
      !Array.isArray(dataset.classification_path) ||
      !Array.isArray(dataset.formats) ||
      dataset.callable !== dataset.public_catalog_api_exposed ||
      dataset.callable !== (dataset.service_code !== "DT") ||
      dataset.binary_download_requires_portal_login !== true ||
      !Number.isSafeInteger(dataset.resource_metadata_count) ||
      dataset.resource_metadata_count < 0 ||
      !Number.isSafeInteger(dataset.map_layer_access_count) ||
      dataset.map_layer_access_count < 0 ||
      landing.protocol !== "https:" ||
      landing.hostname !== "www.vworld.kr" ||
      landing.username !== "" ||
      landing.password !== "" ||
      landing.port !== "" ||
      landing.hash !== "" ||
      landing.pathname !== "/dtmk/dtmk_ntads_s002.do" ||
      [...landing.searchParams.keys()].join("\0") !== "svcCde\0dsId" ||
      landing.searchParams.get("svcCde") !== dataset.service_code ||
      landing.searchParams.get("dsId") !== dataset.vworld_dataset_id
    ) {
      throw new Error(
        `VWorld generated dataset invariant failed: ${dataset.dataset_id}`,
      );
    }
    if (dataset.callable) {
      const callableIdentity = `${dataset.gid_cd}\0${dataset.vworld_dataset_id}`;
      if (callableIdentities.has(callableIdentity)) {
        throw new Error(
          `VWorld duplicate callable dataset identity: ${dataset.dataset_id}`,
        );
      }
      callableIdentities.add(callableIdentity);
      exposedDatasets += 1;
      exposedCountsByClass.set(
        dataset.gid_cd,
        (exposedCountsByClass.get(dataset.gid_cd) ?? 0) + 1,
      );
    } else {
      unexposedDtDatasets += 1;
    }
    datasetIds.add(dataset.dataset_id);
    serviceCounts[dataset.service_code] += 1;
    datasetCountsByClass.set(
      dataset.gid_cd,
      (datasetCountsByClass.get(dataset.gid_cd) ?? 0) + 1,
    );
    resourceObservations += dataset.resource_metadata_count;
    mapLayerAccesses += dataset.map_layer_access_count;
  }
  if (
    operationIds.size !== 4 ||
    classificationDatasetTotal !== counts.datasets ||
    classificationExposedTotal !== counts.public_api_exposed_datasets ||
    datasetIds.size !== counts.datasets ||
    exposedDatasets !== counts.public_api_exposed_datasets ||
    unexposedDtDatasets !== counts.public_api_unexposed_dt_datasets ||
    resourceObservations !== counts.resource_observations ||
    mapLayerAccesses !== 279 ||
    serviceCounts.DT !== counts.service_codes.DT ||
    serviceCounts.MK !== counts.service_codes.MK ||
    serviceCounts.NA !== counts.service_codes.NA ||
    bundle.classifications.some(
      (classification) =>
        (datasetCountsByClass.get(classification.gid_cd) ?? 0) !==
          classification.dataset_count ||
        (exposedCountsByClass.get(classification.gid_cd) ?? 0) !==
          classification.public_api_exposed_dataset_count,
    ) ||
    /VWORLD_API_KEY|VWORLD_PORTAL_SESSION_COOKIE/.test(JSON.stringify(bundle))
  ) {
    throw new Error(
      "VWorld generated catalog count/relationship reconciliation failed",
    );
  }
}

validateGeneratedContracts(vworldContracts);

export const vworldManifest: SourceManifest = {
  manifestVersion: "source-mcp-manifest-v0.1",
  sourceId: "vworld",
  displayName: "VWorld 공간정보 다운로드 카탈로그 소스 MCP",
  status: "experimental",
  owner: "국토교통부",
  description:
    "VWorld 공식 다운로드 카탈로그를 로컬 생성 계약으로 검색하고, 키가 필요 없는 메타데이터 API 3개만 고정 호스트로 호출하는 실험적 소스 MCP",
  officialGuideUrl: GUIDE,
  allowedHosts: [HOST],
  credentials: [],
  operations: vworldOperations,
  downloadPolicy: {
    optInEnvVar: "VWORLD_ALLOW_DOWNLOADS",
    defaultMaxBytes: MAX_RESPONSE_BYTES,
    hardMaxBytes: MAX_RESPONSE_BYTES,
  },
};
