import { SourceMcpError } from "../error.js";
import {
  openDartContracts,
  openDartManifest,
  openDartOperationId,
  type OpenDartOperationContract,
} from "../manifests/open-dart.js";
import type {
  GetDatasetDetailsInput,
  JsonValue,
  OperationArguments,
  OperationCallOptions,
  SearchDatasetsInput,
  SourceAdapter,
  SourceOperationManifest,
  SourceRuntimeContext,
} from "../types.js";

const contractsByApiId = new Map(
  openDartContracts.operations.map((contract) => [contract.api_id, contract]),
);
const operationContext = new Map<
  string,
  { contract: OpenDartOperationContract; format: "JSON" | "XML" | "ZIP" }
>();
for (const contract of openDartContracts.operations) {
  for (const endpoint of contract.endpoints) {
    operationContext.set(openDartOperationId(contract.api_id, endpoint.format), {
      contract,
      format: endpoint.format,
    });
  }
}

function normalize(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .replaceAll(/\s+/g, " ")
    .trim();
}

function asJsonValue(value: unknown): JsonValue {
  return value as JsonValue;
}

function dateParts(value: string, name: string): {
  year: number;
  month: number;
  day: number;
  time: number;
} {
  if (!/^\d{8}$/.test(value)) {
    throw new SourceMcpError("INVALID_ARGUMENT", `${name}은 YYYYMMDD 형식이어야 합니다.`);
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const time = Date.UTC(year, month - 1, day);
  const parsed = new Date(time);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new SourceMcpError("INVALID_ARGUMENT", `${name}이 실제 달력 날짜가 아닙니다.`);
  }
  return { year, month, day, time };
}

function subtractCalendarMonths(
  parts: { year: number; month: number; day: number },
  months: number,
): number {
  const firstOfTargetMonth = new Date(
    Date.UTC(parts.year, parts.month - 1 - months, 1),
  );
  const lastDay = new Date(
    Date.UTC(
      firstOfTargetMonth.getUTCFullYear(),
      firstOfTargetMonth.getUTCMonth() + 1,
      0,
    ),
  ).getUTCDate();
  return Date.UTC(
    firstOfTargetMonth.getUTCFullYear(),
    firstOfTargetMonth.getUTCMonth(),
    Math.min(parts.day, lastDay),
  );
}

function validateCrossFieldArguments(
  operationId: string,
  contract: OpenDartOperationContract,
  args: OperationArguments,
  context: SourceRuntimeContext,
): void {
  const key = context.env.DART_API_KEY?.trim() ?? "";
  if (!/^[A-Za-z0-9]{40}$/.test(key)) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      `${operationId} 호출의 DART_API_KEY는 Open DART가 발급한 40자리 영문·숫자 키여야 합니다.`,
    );
  }
  const beginText = typeof args.bgn_de === "string" ? args.bgn_de : null;
  const endText = typeof args.end_de === "string" ? args.end_de : null;
  const begin = beginText ? dateParts(beginText, "bgn_de") : null;
  const end = endText ? dateParts(endText, "end_de") : null;
  if (begin && end && begin.time > end.time) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      "bgn_de는 end_de보다 늦을 수 없습니다.",
    );
  }
  if (
    contract.api_id === "2019001" &&
    !args.corp_code &&
    begin &&
    end &&
    begin.time < subtractCalendarMonths(end, 3)
  ) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      "공시검색은 corp_code가 없을 때 공식 제한에 따라 검색기간이 3개월 이하여야 합니다.",
    );
  }
  if (typeof args.bsns_year === "string") {
    const year = Number(args.bsns_year);
    const currentYear = new Date().getUTCFullYear();
    const minimum = ["2022001", "2022002"].includes(contract.api_id)
      ? 2023
      : ["2026001", "2026002"].includes(contract.api_id)
        ? 2026
        : 2015;
    if (year < minimum || year > currentYear) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        `${contract.title}의 bsns_year 허용 범위는 ${minimum}..${currentYear}입니다.`,
      );
    }
  }
}

function contractSearchText(contract: OpenDartOperationContract): string {
  return normalize(
    [
      contract.api_id,
      contract.title,
      contract.description,
      contract.group_code,
      contract.group_name,
      ...contract.request_fields.flatMap((field) => [
        field.key,
        field.name,
        field.description,
      ]),
      ...contract.response_fields.flatMap((field) => [field.key, field.name]),
    ].join(" "),
  );
}

function publicContractSummary(
  contract: OpenDartOperationContract,
): Record<string, JsonValue> {
  return {
    dataset_id: contract.api_id,
    api_id: contract.api_id,
    title: contract.title,
    description: contract.description,
    group_code: contract.group_code,
    group_name: contract.group_name,
    guide_url: contract.guide_url,
    endpoint_count: contract.endpoints.length,
    formats: contract.endpoints.map((endpoint) => endpoint.format),
    request_field_count: contract.request_fields.length,
    response_field_count: contract.response_fields.length,
  };
}

export const openDartAdapter: SourceAdapter = {
  manifest: openDartManifest,

  async searchDatasets(
    input: SearchDatasetsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    const query = normalize(input.query ?? "");
    const matched = openDartContracts.operations.filter(
      (contract) => !query || contractSearchText(contract).includes(query),
    );
    const page = matched.slice(input.cursor, input.cursor + input.limit);
    const nextCursor = input.cursor + page.length;
    return asJsonValue({
      source_id: "open-dart",
      contract_version: openDartContracts.contract_version,
      contract_sha256: openDartContracts.contract_sha256,
      coverage_scope: {
        official_api_function_total: openDartContracts.operation_count,
        official_endpoint_total: openDartContracts.endpoint_count,
        endpoint_format_counts: openDartContracts.endpoint_format_counts,
        exact_function_coverage: contractsByApiId.size === 85,
        exact_endpoint_coverage: operationContext.size === 167,
        packages_supported: false,
      },
      query: input.query ?? null,
      matched_total: matched.length,
      cursor: input.cursor,
      limit: input.limit,
      next_cursor: nextCursor < matched.length ? nextCursor : null,
      items: page.map(publicContractSummary),
    });
  },

  async getDatasetDetails(
    input: GetDatasetDetailsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    if (input.kind !== "dataset") {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "Open DART는 package 종류를 노출하지 않습니다. kind=dataset을 사용하세요.",
      );
    }
    const contract = contractsByApiId.get(input.datasetId);
    if (!contract) {
      throw new SourceMcpError(
        "DATASET_NOT_FOUND",
        `공식 Open DART 85개 기능에 api_id '${input.datasetId}'가 없습니다.`,
      );
    }
    const fieldQuery = normalize(input.fileQuery ?? "");
    const matchedResponseFields = contract.response_fields.filter((field) => {
      if (!fieldQuery) return true;
      return normalize(
        [field.key, field.name, field.description, field.type ?? ""].join(" "),
      ).includes(fieldQuery);
    });
    const responseFields = matchedResponseFields.slice(
      input.cursor,
      input.cursor + input.limit,
    );
    const nextCursor = input.cursor + responseFields.length;
    return asJsonValue({
      source_id: "open-dart",
      ...publicContractSummary(contract),
      credential_env_var: "DART_API_KEY",
      credential_value_returned: false,
      request_fields: contract.request_fields,
      endpoints: contract.endpoints.map((endpoint) => ({
        operation_id: openDartOperationId(contract.api_id, endpoint.format),
        method: endpoint.method,
        official_host: "opendart.fss.or.kr",
        path: endpoint.path,
        format: endpoint.format,
        output_format: endpoint.output_format,
        risk: endpoint.format === "ZIP" ? "download" : "read",
      })),
      response_field_query: input.fileQuery ?? null,
      response_field_total: contract.response_fields.length,
      matched_response_field_total: matchedResponseFields.length,
      response_field_cursor: input.cursor,
      response_field_limit: input.limit,
      next_response_field_cursor:
        nextCursor < matchedResponseFields.length ? nextCursor : null,
      response_fields: responseFields,
    });
  },

  async beforeCallApi(
    operation: SourceOperationManifest,
    args: OperationArguments,
    _options: OperationCallOptions,
    context: SourceRuntimeContext,
  ): Promise<void> {
    const mapped = operationContext.get(operation.id);
    if (!mapped) {
      throw new SourceMcpError(
        "UNKNOWN_OPERATION",
        `Open DART generated contract에 '${operation.id}'가 없습니다.`,
      );
    }
    validateCrossFieldArguments(operation.id, mapped.contract, args, context);
  },
};
