import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";

import type {
  PublicDataInventory,
  PublicDataRecordKind,
} from "./public-data-inventory.js";
import { BetaPreviewInventory } from "./beta-preview-inventory.js";
import { PublicCatalogInventory } from "./public-catalog-inventory.js";
import {
  resolveVerifiedRuntimeLegalRelease,
  type RuntimeLegalRelease,
} from "./legal-release-runtime.js";

export interface PublicDataToolOptions {
  runtimeRelease?: RuntimeLegalRelease;
  mode?: PublicDataRuntimeMode;
  /**
   * Optional externally-owned inventory. Remote stateless transports create a
   * fresh McpServer per HTTP request, so they inject one immutable process-wide
   * catalog here instead of rebuilding the 96,056-row index for every call.
   * Externally supplied inventories are never closed by the request server.
   */
  inventory?: PublicDataInventoryBackend;
}

export type PublicDataRuntimeMode = "catalog" | "beta" | "production";

export type PublicDataInventoryBackend =
  | PublicCatalogInventory
  | PublicDataInventory
  | BetaPreviewInventory;

function resolveRuntimeMode(options: PublicDataToolOptions): PublicDataRuntimeMode {
  if (options.runtimeRelease !== undefined) {
    if (options.mode === "beta") {
      throw new Error("runtimeRelease cannot be combined with beta mode");
    }
    return "production";
  }
  const configured = options.mode ?? process.env.KOREA_PUBLIC_DATA_MODE ?? "catalog";
  if (
    configured === "catalog" ||
    configured === "beta" ||
    configured === "production"
  ) {
    return configured;
  }
  throw new Error(
    "KOREA_PUBLIC_DATA_MODE must be 'catalog', 'beta', or 'production'",
  );
}

const RecordKindSchema = z.enum([
  "dataset",
  "access_unit",
  "operation",
  "relation",
  "non_data",
]);

const PUBLIC_CATALOG_ADVISORY = Object.freeze({
  // Keep the public wire identifier stable for existing MCP clients.
  version: "PUBLIC_BETA_ADVISORY_V1",
  use_scope: "REFERENCE_ONLY",
  data_scope: "STATIC_METADATA_ONLY",
  legal_advice_provided: false,
  data_use_authorization_granted: false,
  warranty_provided: false,
  currentness_guaranteed: false,
  completeness_guaranteed: false,
  official_endorsement_claimed: false,
  actual_data_values_queried: false,
  national_total_claimed: false,
  host_ai_disclosure: "APPLY_WHEN_REQUIRED",
  official_terms_check_required: true,
  official_terms_check_basis: "CURRENT_PROVIDER_TERMS_AT_OFFICIAL_URL",
  input_echo_policy: "RAW_QUERY_AND_GOAL_OMITTED",
} as const);

const SENSITIVE_INPUT_PATTERNS: readonly RegExp[] = [
  /(?:^|\D)\d{6}\s*-?\s*[1-8]\d{6}(?:\D|$)/u,
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/iu,
  /(?:^|\D)(?:01[016789]|0(?:2|[3-6][1-5]))[-\s]?\d{3,4}[-\s]?\d{4}(?:\D|$)/u,
  /\bsk-[A-Za-z0-9_-]{8,}\b/u,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/u,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*\b/iu,
  /(?:service\s*key|api[\s_-]*key|api\s*\uD0A4|access[\s_-]*token|refresh[\s_-]*token|token|password|passwd|pwd|\uC11C\uBE44\uC2A4\s*\uD0A4|\uC778\uC99D\s*\uD0A4|\uC5D0\uC774\uD53C\uC544\uC774\s*\uD0A4|\uD1A0\uD070|\uBE44\uBC00\uBC88\uD638)\s*(?:[:=]|[\uC740\uB294\uC774\uAC00])?\s*["']?[A-Za-z0-9%+/_=-]{6,}/iu,
];

function assertNoSensitiveInput(values: Array<string | undefined>): void {
  if (
    values.some((value) =>
      value === undefined
        ? false
        : SENSITIVE_INPUT_PATTERNS.some((pattern) => pattern.test(value)),
    )
  ) {
    throw new Error(
      "SENSITIVE_INPUT_REJECTED: Do not include a resident ID, API key, token, or password in search or goal input.",
    );
  }
}

const INPUT_DERIVED_RESPONSE_FIELDS = new Set([
  "data_needs",
  "matched_needs",
  "unmet_needs",
  "recommendation_reason",
  "limitations",
  "implementation_constraints",
  "product_concept",
]);

function omitRawInputEchoes(
  value: unknown,
  rawInputs: string[],
  fieldName?: string,
): unknown {
  if (typeof value === "string" && fieldName && INPUT_DERIVED_RESPONSE_FIELDS.has(fieldName)) {
    return rawInputs.reduce(
      (redacted, rawInput) =>
        rawInput.length > 0 ? redacted.split(rawInput).join("[INPUT_OMITTED]") : redacted,
      value,
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => omitRawInputEchoes(item, rawInputs, fieldName));
  }
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== "query" && key !== "goal")
      .map(([key, item]) => [key, omitRawInputEchoes(item, rawInputs, key)]),
  );
}

function result(value: unknown, rawInputs: string[] = []) {
  const withoutInputEchoes = omitRawInputEchoes(
    value,
    rawInputs.map((item) => item.trim()).filter(Boolean),
  );
  const responseValue =
    withoutInputEchoes !== null &&
    typeof withoutInputEchoes === "object" &&
    !Array.isArray(withoutInputEchoes)
      ? {
          ...(withoutInputEchoes as Record<string, unknown>),
          advisory: PUBLIC_CATALOG_ADVISORY,
        }
      : { value: withoutInputEchoes, advisory: PUBLIC_CATALOG_ADVISORY };
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(responseValue, null, 2),
      },
    ],
    structuredContent: responseValue,
  };
}

function errorResult(code: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [
      {
        type: "text" as const,
        text: `${code}: ${message}`,
      },
    ],
    isError: true as const,
  };
}

export function registerPublicDataTools(
  server: McpServer,
  options: PublicDataToolOptions = {},
): void {
  const runtimeMode = resolveRuntimeMode(options);
  const ownsInventory = options.inventory === undefined;
  let inventory: PublicDataInventoryBackend | null = options.inventory ?? null;
  let inventoryPromise: Promise<PublicDataInventoryBackend> | null = null;
  let runtimeRelease: RuntimeLegalRelease | null = options.runtimeRelease ?? null;

  const getInventory = async (): Promise<PublicDataInventoryBackend> => {
    if (runtimeMode === "production") {
      runtimeRelease ??= resolveVerifiedRuntimeLegalRelease();
      runtimeRelease.assertUsable();
    }
    if (inventory !== null) return inventory;
    if (inventoryPromise !== null) return inventoryPromise;
    inventoryPromise = (async () => {
      if (runtimeMode === "catalog") {
        return new PublicCatalogInventory();
      }
      if (runtimeMode === "beta") {
        return new BetaPreviewInventory();
      }
      const { PublicDataInventory: ProductionInventory } = await import(
        "./public-data-inventory.js"
      );
      const verifiedRelease = runtimeRelease;
      if (verifiedRelease === null) {
        throw new Error("verified production release is unavailable");
      }
      return new ProductionInventory(verifiedRelease.search_index_path, {
        expected_legal_gate_binding_sha256:
          verifiedRelease.legal_gate_binding_sha256,
        denylist_matcher: (target) =>
          verifiedRelease.isTargetSuppressed(target.target_type, target.target_id),
      });
    })();
    try {
      inventory = await inventoryPromise;
      return inventory;
    } catch (error) {
      inventoryPromise = null;
      throw error;
    }
  };

  const readOnlyAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  } as const;

  server.registerTool(
    "list_public_data_sources",
    {
      title: "대한민국 공공데이터 소스 목록",
      description:
        "현재 로컬 런타임에 포함된 정적 메타데이터 소스와 기준일·행 수 범위를 조회합니다. 기본 카탈로그는 공공데이터포털 월간 CSV 전체 96,056행을 담지만 포털 표시 87,581행과 차이가 있어 대한민국 전체 총량으로 단정하지 않습니다. 외부 포털에는 접속하지 않습니다.",
      inputSchema: {
        query: z.string().max(200).optional(),
        authority_levels: z.array(z.string().min(1).max(40)).max(10).optional(),
        review_states: z.array(z.string().min(1).max(60)).max(10).optional(),
        enabled: z.boolean().optional(),
        only_with_records: z.boolean().default(false),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).max(1_000_000_000).default(0),
      },
      annotations: readOnlyAnnotations,
    },
    async (input) => {
      try {
        assertNoSensitiveInput([
          input.query,
          ...(input.authority_levels ?? []),
          ...(input.review_states ?? []),
        ]);
        return result(
          (await getInventory()).listSources(input),
          input.query ? [input.query] : [],
        );
      } catch (error) {
        return errorResult("PUBLIC_DATA_SNAPSHOT_UNAVAILABLE", error);
      }
    },
  );

  server.registerTool(
    "search_public_datasets",
    {
      title: "대한민국 공공데이터 메타데이터 검색",
      description:
        "2026-06-30 기준 로컬 정적 목록에서 이름·기관·분류·형식·키워드와 공식 링크 후보를 검색합니다. 원자료 값이나 외부 API를 조회하지 않으며 이용허락 표시는 공식 페이지 재확인을 위한 출처 메타데이터입니다.",
      inputSchema: {
        query: z.string().max(500).default(""),
        regions: z.array(z.string().min(1).max(80)).max(20).optional(),
        classifications: z.array(z.string().min(1).max(80)).max(20).optional(),
        providers: z.array(z.string().min(1).max(100)).max(20).optional(),
        source_ids: z.array(z.string().min(1).max(100)).max(50).optional(),
        access_types: z.array(z.string().min(1).max(80)).max(20).optional(),
        formats: z.array(z.string().min(1).max(40)).max(20).optional(),
        licenses: z.array(z.string().min(1).max(120)).max(20).optional(),
        authentication_required: z.boolean().optional(),
        statuses: z.array(z.string().min(1).max(40)).max(10).optional(),
        record_kinds: z.array(RecordKindSchema).max(5).optional(),
        include_non_data: z.boolean().default(false),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).max(1_000_000_000).default(0),
      },
      annotations: readOnlyAnnotations,
    },
    async (input) => {
      try {
        assertNoSensitiveInput([
          input.query,
          ...(input.regions ?? []),
          ...(input.classifications ?? []),
          ...(input.providers ?? []),
          ...(input.source_ids ?? []),
          ...(input.access_types ?? []),
          ...(input.formats ?? []),
          ...(input.licenses ?? []),
          ...(input.statuses ?? []),
        ]);
        return result(
          (await getInventory()).searchDatasets({
            ...input,
            record_kinds: input.record_kinds as PublicDataRecordKind[] | undefined,
          }),
          [input.query],
        );
      } catch (error) {
        return errorResult("PUBLIC_DATA_SEARCH_FAILED", error);
      }
    },
  );

  server.registerTool(
    "get_public_dataset_details",
    {
      title: "공공데이터셋 상세와 연결 레코드",
      description:
        "검색 결과 ID로 데이터 종류·기관·분류·형식·갱신주기·키워드·공식 링크를 조회합니다. 원자료 설명·필드·연락처·실제 값과 결합 키는 포함하지 않습니다.",
      inputSchema: {
        dataset_id: z.string().min(1).max(1_000),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ dataset_id }) => {
      try {
        assertNoSensitiveInput([dataset_id]);
        const details = (await getInventory()).getDatasetDetails(dataset_id);
        if (details === null) {
          return errorResult(
            "UNKNOWN_PUBLIC_DATASET_ID",
            "요청한 ID는 현재 로컬 카탈로그에 없습니다. search_public_datasets를 먼저 호출하세요.",
          );
        }
        return result(details);
      } catch (error) {
        return errorResult("PUBLIC_DATA_DETAILS_FAILED", error);
      }
    },
  );

  server.registerTool(
    "recommend_data_combination",
    {
      title: "공공데이터 조합 추천",
      description:
        "만들고 싶은 서비스·분석을 데이터 요구로 나눠 전체 정적 목록에서 관련 공공데이터 종류·기관·공식 확인 링크를 제안합니다. 실제 취득·가공·결합은 공식 페이지를 확인한 뒤 사용자 제품에서 수행합니다.",
      inputSchema: {
        goal: z.string().min(2).max(1_000),
        data_needs: z.array(z.string().min(1).max(200)).max(12).optional(),
        regions: z.array(z.string().min(1).max(80)).max(20).optional(),
        limit: z.number().int().min(1).max(20).default(8),
      },
      annotations: readOnlyAnnotations,
    },
    async (input) => {
      try {
        assertNoSensitiveInput([
          input.goal,
          ...(input.data_needs ?? []),
          ...(input.regions ?? []),
        ]);
        return result(
          (await getInventory()).recommendCombination(input),
          [input.goal],
        );
      } catch (error) {
        return errorResult("PUBLIC_DATA_RECOMMENDATION_FAILED", error);
      }
    },
  );

  server.registerTool(
    "design_public_data_product",
    {
      title: "공공데이터 서비스·제품 설계",
      description:
        "정적 목록의 데이터 종류와 공식 제공처를 바탕으로 제품 구성·데이터 흐름·확인 절차·예상 결과물의 참고 설계안을 만듭니다. 실제 데이터는 조회하지 않습니다.",
      inputSchema: {
        goal: z.string().min(2).max(1_000),
        data_needs: z.array(z.string().min(1).max(200)).max(12).optional(),
        regions: z.array(z.string().min(1).max(80)).max(20).optional(),
        desired_outputs: z.array(z.string().min(1).max(200)).max(20).optional(),
        limit: z.number().int().min(1).max(20).default(8),
      },
      annotations: readOnlyAnnotations,
    },
    async (input) => {
      try {
        assertNoSensitiveInput([
          input.goal,
          ...(input.data_needs ?? []),
          ...(input.regions ?? []),
          ...(input.desired_outputs ?? []),
        ]);
        return result((await getInventory()).designProduct(input), [input.goal]);
      } catch (error) {
        return errorResult("PUBLIC_DATA_PRODUCT_DESIGN_FAILED", error);
      }
    },
  );

  server.registerTool(
    "check_combination_feasibility",
    {
      title: "공공데이터 조합 가능성 검사",
      description:
        "선택한 카탈로그 ID가 존재하는지 확인하고 실제 스키마·지역·인증·결합 키를 공식 페이지에서 추가 확인해야 하는 항목을 정리합니다. 원자료를 호출하거나 결합하지 않습니다.",
      inputSchema: {
        dataset_ids: z.array(z.string().min(1).max(1_000)).min(1).max(20),
        regions: z.array(z.string().min(1).max(80)).max(20).optional(),
      },
      annotations: readOnlyAnnotations,
    },
    async (input) => {
      try {
        assertNoSensitiveInput([
          ...input.dataset_ids,
          ...(input.regions ?? []),
        ]);
        return result((await getInventory()).checkFeasibility(input));
      } catch (error) {
        return errorResult("PUBLIC_DATA_FEASIBILITY_FAILED", error);
      }
    },
  );

  server.registerTool(
    "get_inventory_coverage_status",
    {
      title: "공공데이터 인벤토리 커버리지 상태",
      description:
        "현재 런타임 채널, 기준일, CSV 파싱 행 수, 포털 표시 행 수와 그 차이, 유형별 수를 반환합니다. 이 숫자는 정적 스냅샷 범위이며 대한민국 전체 공공데이터의 현재 총량이 아닙니다.",
      inputSchema: {},
      annotations: readOnlyAnnotations,
    },
    async () => {
      try {
        const loaded = await getInventory();
        return result({
          available: true,
          readonly: true,
          network_access: false,
          ...loaded.coverage(),
        });
      } catch (error) {
        return result({
          available: false,
          readonly: true,
          network_access: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );

  const previousOnClose = server.server.onclose;
  server.server.onclose = () => {
    if (ownsInventory) inventory?.close();
    inventory = null;
    inventoryPromise = null;
    runtimeRelease?.dispose();
    runtimeRelease = null;
    previousOnClose?.();
  };
}
