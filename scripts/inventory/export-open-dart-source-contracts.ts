import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { defaultDatabasePath, repositoryRoot } from "./db.js";

const SOURCE_ID = "open-dart";
const OUTPUT_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/generated/open-dart-contracts.json",
);
const OFFICIAL_HOST = "opendart.fss.or.kr";
const EXPECTED_OPERATION_COUNT = 85;
const EXPECTED_ENDPOINT_COUNTS = {
  JSON: 82,
  XML: 82,
  ZIP: 3,
} as const;

interface ObservationRow {
  external_id: string;
  title: string;
  description: string;
  payload_json: string;
}

interface DartField {
  key: string;
  name: string;
  type: string | null;
  required: string | null;
  description: string;
}

interface OperationPayload {
  api_id: string;
  group_code: string;
  group_name: string;
  guide_url: string;
  request_fields: DartField[];
  response_fields: DartField[];
  authentication_environment_variable: string;
}

interface DistributionPayload {
  api_id: string;
  method: string;
  endpoint_template: string;
  output_format: string;
  normalized_format: string;
  credential_env_var: string;
  credential_parameter: string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function requiredString(value: unknown, context: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${context} must be a nonempty string`);
  }
  return value.trim();
}

function parseJson<T>(value: string, context: string): T {
  try {
    return JSON.parse(value) as T;
  } catch (error) {
    throw new Error(`${context} is not valid JSON`, { cause: error });
  }
}

function assertField(field: DartField, context: string): void {
  if (!/^[a-z][a-z0-9_]*$/.test(requiredString(field.key, `${context}.key`))) {
    throw new Error(`${context}.key is not a safe DART parameter name`);
  }
  requiredString(field.name || field.key, `${context}.name`);
  if (field.required !== null && field.required !== "Y" && field.required !== "N") {
    throw new Error(`${context}.required must be Y, N, or null`);
  }
  if (typeof field.description !== "string") {
    throw new Error(`${context}.description must be a string`);
  }
}

function main(): void {
  const databasePath = process.env.INVENTORY_DATABASE_PATH?.trim()
    ? resolve(process.env.INVENTORY_DATABASE_PATH)
    : defaultDatabasePath;
  const outputPath = process.env.OPEN_DART_SOURCE_CONTRACT_OUTPUT?.trim()
    ? resolve(process.env.OPEN_DART_SOURCE_CONTRACT_OUTPUT)
    : OUTPUT_PATH;
  const database = new DatabaseSync(databasePath, { readOnly: true });
  database.exec("PRAGMA busy_timeout = 30000");
  try {
    const operations = database
      .prepare(
        `SELECT external_id, title, description, payload_json
           FROM source_observation
          WHERE source_id = ?
            AND record_type = 'DART_API_OPERATION'
            AND active_in_source = 1
          ORDER BY external_id`,
      )
      .all(SOURCE_ID) as unknown as ObservationRow[];
    const distributions = database
      .prepare(
        `SELECT external_id, title, description, payload_json
           FROM source_observation
          WHERE source_id = ?
            AND record_type = 'DART_DISTRIBUTION'
            AND external_id LIKE 'distribution:api:%'
            AND active_in_source = 1
          ORDER BY external_id`,
      )
      .all(SOURCE_ID) as unknown as ObservationRow[];

    if (operations.length !== EXPECTED_OPERATION_COUNT) {
      throw new Error(
        `Open DART operation count changed: expected ${EXPECTED_OPERATION_COUNT}, observed ${operations.length}. Re-audit the official guide before updating the invariant.`,
      );
    }
    const expectedEndpointTotal = Object.values(EXPECTED_ENDPOINT_COUNTS).reduce(
      (sum, count) => sum + count,
      0,
    );
    if (distributions.length !== expectedEndpointTotal) {
      throw new Error(
        `Open DART endpoint count changed: expected ${expectedEndpointTotal}, observed ${distributions.length}.`,
      );
    }

    const endpointsByApiId = new Map<
      string,
      Array<{
        method: "GET";
        path: string;
        format: "JSON" | "XML" | "ZIP";
        output_format: string;
      }>
    >();
    const formatCounts = new Map<string, number>();
    for (const row of distributions) {
      const payload = parseJson<DistributionPayload>(
        row.payload_json,
        row.external_id,
      );
      const apiId = requiredString(payload.api_id, `${row.external_id}.api_id`);
      if (!/^\d{7}$/.test(apiId)) {
        throw new Error(`${row.external_id}.api_id is not seven digits`);
      }
      if (payload.method !== "GET") {
        throw new Error(`${row.external_id} uses unsupported method ${payload.method}`);
      }
      if (
        payload.normalized_format !== "JSON" &&
        payload.normalized_format !== "XML" &&
        payload.normalized_format !== "ZIP"
      ) {
        throw new Error(
          `${row.external_id} has unsupported format ${payload.normalized_format}`,
        );
      }
      if (
        payload.credential_env_var !== "DART_API_KEY" ||
        payload.credential_parameter !== "crtfc_key"
      ) {
        throw new Error(`${row.external_id} credential contract changed`);
      }
      const endpoint = new URL(payload.endpoint_template);
      if (
        endpoint.protocol !== "https:" ||
        endpoint.hostname !== OFFICIAL_HOST ||
        endpoint.port !== "" ||
        endpoint.username !== "" ||
        endpoint.password !== "" ||
        endpoint.search !== "" ||
        endpoint.hash !== ""
      ) {
        throw new Error(`${row.external_id} endpoint is outside the exact official origin`);
      }
      if (!/^\/api\/[A-Za-z0-9._-]+$/.test(endpoint.pathname)) {
        throw new Error(`${row.external_id} endpoint path is not safely representable`);
      }
      const values = endpointsByApiId.get(apiId) ?? [];
      values.push({
        method: "GET",
        path: endpoint.pathname,
        format: payload.normalized_format,
        output_format: requiredString(
          payload.output_format,
          `${row.external_id}.output_format`,
        ),
      });
      endpointsByApiId.set(apiId, values);
      formatCounts.set(
        payload.normalized_format,
        (formatCounts.get(payload.normalized_format) ?? 0) + 1,
      );
    }
    for (const [format, expectedCount] of Object.entries(
      EXPECTED_ENDPOINT_COUNTS,
    )) {
      if (formatCounts.get(format) !== expectedCount) {
        throw new Error(
          `Open DART ${format} endpoint count changed: expected ${expectedCount}, observed ${formatCounts.get(format) ?? 0}.`,
        );
      }
    }

    const seenApiIds = new Set<string>();
    const contracts = operations.map((row) => {
      const payload = parseJson<OperationPayload>(row.payload_json, row.external_id);
      const apiId = requiredString(payload.api_id, `${row.external_id}.api_id`);
      if (row.external_id !== `operation:${apiId}` || !/^\d{7}$/.test(apiId)) {
        throw new Error(`${row.external_id} operation identifier mismatch`);
      }
      if (seenApiIds.has(apiId)) {
        throw new Error(`duplicate Open DART api_id ${apiId}`);
      }
      seenApiIds.add(apiId);
      if (payload.authentication_environment_variable !== "DART_API_KEY") {
        throw new Error(`${row.external_id} authentication contract changed`);
      }
      const guideUrl = new URL(payload.guide_url);
      if (
        guideUrl.protocol !== "https:" ||
        guideUrl.hostname !== OFFICIAL_HOST ||
        guideUrl.pathname !== "/guide/detail.do" ||
        guideUrl.searchParams.get("apiId") !== apiId ||
        guideUrl.searchParams.get("apiGrpCd") !== payload.group_code
      ) {
        throw new Error(`${row.external_id} guide URL is not the exact official detail URL`);
      }
      if (!Array.isArray(payload.request_fields) || !Array.isArray(payload.response_fields)) {
        throw new Error(`${row.external_id} field contracts must be arrays`);
      }
      payload.request_fields.forEach((field, index) =>
        assertField(field, `${row.external_id}.request_fields[${index}]`),
      );
      payload.response_fields.forEach((field, index) =>
        assertField(field, `${row.external_id}.response_fields[${index}]`),
      );
      const credentialFields = payload.request_fields.filter(
        (field) => field.key === "crtfc_key",
      );
      if (
        credentialFields.length !== 1 ||
        credentialFields[0]?.required !== "Y"
      ) {
        throw new Error(`${row.external_id} must declare one required crtfc_key`);
      }
      const requestFields = payload.request_fields.filter(
        (field) => field.key !== "crtfc_key",
      );
      if (new Set(requestFields.map((field) => field.key)).size !== requestFields.length) {
        throw new Error(`${row.external_id} has duplicate request field keys`);
      }
      const endpoints = (endpointsByApiId.get(apiId) ?? []).sort((left, right) =>
        compareStrings(left.format, right.format),
      );
      if (endpoints.length === 0) {
        throw new Error(`${row.external_id} has no official endpoint`);
      }
      if (new Set(endpoints.map((endpoint) => endpoint.format)).size !== endpoints.length) {
        throw new Error(`${row.external_id} has duplicate endpoint formats`);
      }
      return {
        api_id: apiId,
        title: requiredString(row.title, `${row.external_id}.title`),
        description: requiredString(
          row.description,
          `${row.external_id}.description`,
        ),
        group_code: requiredString(
          payload.group_code,
          `${row.external_id}.group_code`,
        ),
        group_name: requiredString(
          payload.group_name,
          `${row.external_id}.group_name`,
        ),
        guide_url: guideUrl.toString(),
        request_fields: requestFields,
        response_fields: payload.response_fields,
        endpoints,
      };
    });
    if (endpointsByApiId.size !== contracts.length) {
      throw new Error(
        `Open DART endpoint/operation coverage mismatch: ${endpointsByApiId.size}/${contracts.length}`,
      );
    }

    const contractJson = JSON.stringify(contracts);
    const output = {
      contract_version: "open-dart-source-contracts-v1",
      official_source_id: SOURCE_ID,
      official_guide_url: "https://opendart.fss.or.kr/guide/main.do",
      operation_count: contracts.length,
      endpoint_count: distributions.length,
      endpoint_format_counts: EXPECTED_ENDPOINT_COUNTS,
      contract_sha256: sha256(contractJson),
      operations: contracts,
    };
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
    process.stdout.write(
      `${JSON.stringify(
        {
          output_path: outputPath,
          operation_count: contracts.length,
          endpoint_count: distributions.length,
          endpoint_format_counts: EXPECTED_ENDPOINT_COUNTS,
          contract_sha256: output.contract_sha256,
        },
        null,
        2,
      )}\n`,
    );
  } finally {
    database.close();
  }
}

main();
