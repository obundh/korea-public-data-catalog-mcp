import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";

import { getSourceAdapter } from "./adapters/index.js";
import { asSourceMcpError, SourceMcpError } from "./error.js";
import { getSourceManifest } from "./manifest.js";
import {
  buildOperationUrl,
  credentialSecretValues,
  redactText,
  SafeOperationClient,
  secretRedactionVariants,
} from "./security.js";
import type {
  CreatedSourceServer,
  JsonValue,
  OperationArguments,
  OperationCallOptions,
  SourceCredentialManifest,
  SourceManifest,
  SourceOperationManifest,
  SourceRuntimeDependencies,
} from "./types.js";

function publicCredentialInjection(
  credential: SourceCredentialManifest,
): JsonValue {
  if (credential.injection.location === "path") {
    return {
      location: "path",
      placeholder: credential.injection.placeholder,
    };
  }
  return {
    location: credential.injection.location,
    wire_name: credential.injection.wireName,
  };
}

function asToolResult(value: JsonValue) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(value, null, 2),
      },
    ],
    structuredContent: value as Record<string, unknown>,
  };
}

function publicOperationSchema(
  manifest: SourceManifest,
  operation: SourceOperationManifest,
): JsonValue {
  const credential = operation.credentialId
    ? manifest.credentials.find((item) => item.id === operation.credentialId) ?? null
    : null;
  return {
    operation_id: operation.id,
    title: operation.title,
    description: operation.description,
    method: operation.method,
    official_host: operation.hostname,
    path_template: operation.pathTemplate,
    parameters: operation.parameters.map((parameter) => ({
      name: parameter.name,
      wire_name: parameter.wireName ?? parameter.name,
      location: parameter.location,
      type: parameter.type,
      required: parameter.required,
      description: parameter.description,
      pattern: parameter.pattern ?? null,
      minimum: parameter.minimum ?? null,
      maximum: parameter.maximum ?? null,
      enum: parameter.enum ?? null,
    })),
    credential: credential
      ? {
          env_var: credential.envVar,
          sent_as: publicCredentialInjection(credential),
          dataset_approval_required: credential.approvalRequired,
        }
      : null,
    risk: operation.risk,
    timeout_max_ms: operation.timeoutMs,
    response_max_bytes: operation.maxResponseBytes,
    accepted_status_codes: operation.acceptedStatusCodes,
    accepted_content_types: operation.acceptedContentTypes,
  };
}

function credentialRequirements(
  manifest: SourceManifest,
  env: Readonly<Record<string, string | undefined>>,
  operationId?: string,
): JsonValue {
  let operations = manifest.operations;
  if (operationId) {
    const operation = operations.find((item) => item.id === operationId);
    if (!operation) {
      throw new SourceMcpError(
        "UNKNOWN_OPERATION",
        `manifest에 없는 operation_id '${operationId}'.`,
      );
    }
    operations = [operation];
  }
  const credentialIds = new Set(
    operations.flatMap((operation) =>
      operation.credentialId ? [operation.credentialId] : [],
    ),
  );
  const credentials = manifest.credentials
    .filter((credential) => credentialIds.has(credential.id))
    .map((credential) => ({
      credential_id: credential.id,
      env_var: credential.envVar,
      present: Boolean(env[credential.envVar]?.trim()),
      sent_as: publicCredentialInjection(credential),
      approval_required: credential.approvalRequired,
      required_for: credential.requiredFor,
      description: credential.description,
      official_guide_url: credential.officialGuideUrl,
    }));
  const hasDownloads = operations.some((operation) => operation.risk === "download");
  return {
    source_id: manifest.sourceId,
    operation_id: operationId ?? null,
    credentials,
    download_policy: hasDownloads
      ? {
          enabled_by_default: false,
          opt_in_env_var: manifest.downloadPolicy.optInEnvVar,
          opt_in_present: /^(?:1|true|yes|on)$/i.test(
            env[manifest.downloadPolicy.optInEnvVar]?.trim() ?? "",
          ),
          call_confirmation_required: true,
          default_max_bytes: manifest.downloadPolicy.defaultMaxBytes,
          hard_max_bytes: manifest.downloadPolicy.hardMaxBytes,
        }
      : null,
    secret_values_returned: false,
  };
}

export function createSourceServer(
  sourceId: string,
  dependencies: SourceRuntimeDependencies = {},
): CreatedSourceServer {
  const manifest = getSourceManifest(sourceId);
  const adapter = getSourceAdapter(sourceId);
  if (adapter.manifest.sourceId !== manifest.sourceId) {
    throw new Error(`Adapter/manifest source mismatch: ${sourceId}`);
  }
  const env = dependencies.env ?? process.env;
  const client = new SafeOperationClient(manifest, {
    env,
    fetchImpl: dependencies.fetchImpl,
    resolveHost: dependencies.resolveHost,
  });
  const context = {
    manifest,
    env,
    callOperation: (
      operationId: string,
      args: OperationArguments,
      options?: OperationCallOptions,
    ) => client.call(operationId, args, options),
  };
  const secrets = () =>
    secretRedactionVariants(credentialSecretValues(manifest, env));
  const errorResult = (error: unknown) => {
    const sourceError = asSourceMcpError(error);
    const value = {
      error: {
        code: sourceError.code,
        message: redactText(sourceError.message, secrets()),
      },
    };
    return {
      ...asToolResult(value),
      isError: true,
    };
  };
  const server = new McpServer(
    {
      name: `korea-public-data-source-${manifest.sourceId}-mcp`,
      version: "0.1.0-experimental",
    },
    {
      instructions:
        `이 서버는 ${manifest.displayName}의 실험적 독립 런타임입니다. ` +
        "URL이나 비밀 키를 도구 인자로 받지 않습니다. get_operation_schema와 get_credential_requirements로 허용 범위를 확인하고, call_api에는 manifest operation_id만 전달하세요.",
    },
  );

  server.registerTool(
    "search_datasets",
    {
      title: `${manifest.displayName} 데이터셋 검색`,
      description:
        "소스 adapter가 검증한 공식 카탈로그를 검색합니다. 사용자 인증키를 받거나 반환하지 않습니다.",
      inputSchema: {
        query: z.string().max(200).optional().describe("제목 또는 공개 식별자 검색어"),
        cursor: z.number().int().min(0).max(10_000_000).default(0),
        limit: z.number().int().min(1).max(50).default(20),
        include_packages: z.boolean().default(false),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ query, cursor, limit, include_packages }) => {
      try {
        return asToolResult(
          await adapter.searchDatasets(
            { query, cursor, limit, includePackages: include_packages },
            context,
          ),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_dataset_details",
    {
      title: `${manifest.displayName} 데이터셋 상세`,
      description:
        "공식 카탈로그의 데이터셋 상세·스키마·접근 단위를 제한된 페이지 단위로 조회합니다.",
      inputSchema: {
        dataset_id: z
          .string()
          .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
        kind: z.enum(["dataset", "package"]).default("dataset"),
        file_query: z.string().max(200).optional(),
        cursor: z.number().int().min(0).max(10_000_000).default(0),
        limit: z.number().int().min(1).max(100).default(50),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ dataset_id, kind, file_query, cursor, limit }) => {
      try {
        return asToolResult(
          await adapter.getDatasetDetails(
            {
              datasetId: dataset_id,
              kind,
              fileQuery: file_query,
              cursor,
              limit,
            },
            context,
          ),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_operation_schema",
    {
      title: `${manifest.displayName} 허용 오퍼레이션`,
      description:
        "manifest에 선언된 공식 호스트·경로·인자·응답 상한을 조회합니다.",
      inputSchema: {
        operation_id: z.string().max(100).optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ operation_id }) => {
      try {
        const operations = operation_id
          ? [
              manifest.operations.find((operation) => operation.id === operation_id) ??
                (() => {
                  throw new SourceMcpError(
                    "UNKNOWN_OPERATION",
                    `manifest에 없는 operation_id '${operation_id}'.`,
                  );
                })(),
            ]
          : manifest.operations;
        return asToolResult({
          source_id: manifest.sourceId,
          manifest_version: manifest.manifestVersion,
          status: manifest.status,
          official_guide_url: manifest.officialGuideUrl,
          allowed_hosts: manifest.allowedHosts,
          operations: operations.map((operation) =>
            publicOperationSchema(manifest, operation),
          ),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "call_api",
    {
      title: `${manifest.displayName} 승인 오퍼레이션 호출`,
      description:
        "임의 URL이 아니라 manifest의 operation_id만 호출합니다. 인증은 서버 프로세스 환경변수에서 읽으며 인자·결과에 키를 포함하지 않습니다.",
      inputSchema: {
        operation_id: z.string().min(1).max(100),
        arguments: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .default({}),
        timeout_ms: z.number().int().min(50).max(60_000).optional(),
        max_response_bytes: z.number().int().min(1).max(16 * 1024 * 1024).optional(),
        confirm_download: z.boolean().default(false),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({
      operation_id,
      arguments: operationArguments,
      timeout_ms,
      max_response_bytes,
      confirm_download,
    }) => {
      try {
        const operation = manifest.operations.find((item) => item.id === operation_id);
        if (!operation) {
          throw new SourceMcpError(
            "UNKNOWN_OPERATION",
            `manifest에 없는 operation_id '${operation_id}'.`,
          );
        }
        const options: OperationCallOptions = {
          timeoutMs: timeout_ms,
          maxResponseBytes: max_response_bytes,
          confirmDownload: confirm_download,
        };
        buildOperationUrl(manifest, operation, operationArguments);
        client.assertPreflightPolicy(operation, options);
        client.assertCredentialAvailable(operation);
        await adapter.beforeCallApi?.(
          operation,
          operationArguments,
          options,
          context,
        );
        return asToolResult(
          (await context.callOperation(
            operation.id,
            operationArguments,
            options,
          )) as unknown as JsonValue,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_credential_requirements",
    {
      title: `${manifest.displayName} 인증 요구사항`,
      description:
        "필요한 환경변수 이름, 현재 설정 여부, 데이터 승인 및 다운로드 opt-in 요구를 반환합니다. 키 값은 반환하지 않습니다.",
      inputSchema: {
        operation_id: z.string().max(100).optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ operation_id }) => {
      try {
        return asToolResult(credentialRequirements(manifest, env, operation_id));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return { server, manifest };
}
