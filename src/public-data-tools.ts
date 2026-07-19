import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";

import {
  PublicDataInventory,
  type PublicDataRecordKind,
} from "./public-data-inventory.js";
import { BetaPreviewInventory } from "./beta-preview-inventory.js";
import {
  resolveVerifiedRuntimeLegalRelease,
  type RuntimeLegalRelease,
} from "./legal-release-runtime.js";

export interface PublicDataToolOptions {
  runtimeRelease?: RuntimeLegalRelease;
  mode?: PublicDataRuntimeMode;
}

export type PublicDataRuntimeMode = "beta" | "production";

type PublicDataInventoryBackend = PublicDataInventory | BetaPreviewInventory;

function resolveRuntimeMode(options: PublicDataToolOptions): PublicDataRuntimeMode {
  if (options.runtimeRelease !== undefined) {
    if (options.mode === "beta") {
      throw new Error("runtimeRelease cannot be combined with beta mode");
    }
    return "production";
  }
  const configured = options.mode ?? process.env.KOREA_PUBLIC_DATA_MODE ?? "beta";
  if (configured === "beta" || configured === "production") return configured;
  throw new Error(
    "KOREA_PUBLIC_DATA_MODE must be either 'beta' or 'production'",
  );
}

const RecordKindSchema = z.enum([
  "dataset",
  "access_unit",
  "operation",
  "relation",
  "non_data",
]);

const PUBLIC_BETA_ADVISORY = Object.freeze({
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
          advisory: PUBLIC_BETA_ADVISORY,
        }
      : { value: withoutInputEchoes, advisory: PUBLIC_BETA_ADVISORY };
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
  let inventory: PublicDataInventoryBackend | null = null;
  let runtimeRelease: RuntimeLegalRelease | null = options.runtimeRelease ?? null;

  const getInventory = (): PublicDataInventoryBackend => {
    if (runtimeMode === "beta") {
      if (inventory !== null) return inventory;
      inventory = new BetaPreviewInventory();
      return inventory;
    }
    runtimeRelease ??= resolveVerifiedRuntimeLegalRelease();
    runtimeRelease.assertUsable();
    if (inventory !== null) return inventory;
    inventory = new PublicDataInventory(runtimeRelease.search_index_path, {
      expected_legal_gate_binding_sha256:
        runtimeRelease.legal_gate_binding_sha256,
      denylist_matcher: (target) =>
        runtimeRelease!.isTargetSuppressed(target.target_type, target.target_id),
    });
    return inventory;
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
        "현재 로컬 런타임에 포함된 정적 메타데이터 소스와 그 범위를 조회합니다. 베타 기본값은 공공데이터포털 링크를 담은 소수 예시이며 대한민국 전체 소스 수가 아닙니다. 외부 포털에는 접속하지 않습니다.",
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
        return result(getInventory().listSources(input), input.query ? [input.query] : []);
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
        "로컬 정적 메타데이터에서 이름·기관·공식 링크 후보를 검색합니다. 기본 베타의 라이선스 문구는 출처 표기일 뿐 이용 승인이나 법률 판단이 아니며, 실제 값과 외부 API를 조회하지 않습니다.",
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
          getInventory().searchDatasets({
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
        "검색 결과 ID로 공개 가능한 정적 메타데이터와 공식 링크를 조회합니다. 베타에서는 필드·결합 키·현재 제공 여부가 미검증일 수 있으므로 응답의 blocker와 불확실성을 함께 확인해야 합니다.",
      inputSchema: {
        dataset_id: z.string().min(1).max(1_000),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ dataset_id }) => {
      try {
        assertNoSensitiveInput([dataset_id]);
        const details = getInventory().getDatasetDetails(dataset_id);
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
        "만들고 싶은 서비스·분석을 데이터 요구로 나눠 정적 메타데이터 후보와 공식 확인 링크를 제안합니다. 베타 후보는 참고용이며 실제 취득·결합 가능성·적법성을 보증하지 않습니다.",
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
        return result(getInventory().recommendCombination(input), [input.goal]);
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
        "정적 메타데이터 후보를 바탕으로 제품 구성·데이터 흐름·확인 절차·예상 결과물의 참고 설계안을 만듭니다. 실제 데이터 값을 조회하거나 구현 성공·최신성·법률 적합성을 보증하지 않습니다.",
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
        return result(getInventory().designProduct(input), [input.goal]);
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
        "선택한 후보의 ID·지역·메타데이터상 결합 키·인증·라이선스 blocker를 점검합니다. 베타에서는 검증된 스키마와 결합 키가 없어 보수적으로 PARTIAL이 될 수 있으며, 원자료 이용 허가나 법률 적합성 판정이 아닙니다.",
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
        return result(getInventory().checkFeasibility(input));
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
        "현재 런타임 채널, 기준일, 예시 레코드 수, blocker와 메타데이터 공백을 반환합니다. 이 숫자는 현재 로컬 카탈로그 범위일 뿐 대한민국 전체 공공데이터 총량이 아닙니다.",
      inputSchema: {},
      annotations: readOnlyAnnotations,
    },
    async () => {
      try {
        const loaded = getInventory();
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
    inventory?.close();
    inventory = null;
    runtimeRelease?.dispose();
    runtimeRelease = null;
    previousOnClose?.();
  };
}
