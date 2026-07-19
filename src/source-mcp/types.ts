import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  | JsonPrimitive
  | JsonValue[]
  | { [key: string]: JsonValue };

export type OperationArgument = string | number | boolean;
export type OperationArguments = Record<string, OperationArgument>;

export type CredentialInjectionManifest =
  | {
      location: "header";
      wireName: string;
    }
  | {
      location: "query";
      wireName: string;
    }
  | {
      location: "path";
      placeholder: string;
    };

export interface SourceCredentialManifest {
  id: string;
  envVar: string;
  injection: CredentialInjectionManifest;
  description: string;
  requiredFor: string[];
  approvalRequired: boolean;
  officialGuideUrl: string;
}

export interface OperationParameterManifest {
  name: string;
  wireName?: string;
  location: "path" | "query";
  type: "string" | "integer" | "boolean";
  required: boolean;
  description: string;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  enum?: OperationArgument[];
}

export interface SourceOperationManifest {
  id: string;
  title: string;
  description: string;
  method: "GET";
  hostname: string;
  pathTemplate: string;
  parameters: OperationParameterManifest[];
  credentialId: string | null;
  risk: "read" | "download";
  timeoutMs: number;
  maxResponseBytes: number;
  acceptedStatusCodes: number[];
  acceptedContentTypes: string[];
}

export interface SourceManifest {
  manifestVersion: "source-mcp-manifest-v0.1";
  sourceId: string;
  displayName: string;
  status: "experimental";
  owner: string;
  description: string;
  officialGuideUrl: string;
  allowedHosts: string[];
  credentials: SourceCredentialManifest[];
  operations: SourceOperationManifest[];
  downloadPolicy: {
    optInEnvVar: string;
    defaultMaxBytes: number;
    hardMaxBytes: number;
  };
}

export interface OperationCallOptions {
  timeoutMs?: number;
  maxResponseBytes?: number;
  confirmDownload?: boolean;
}

export interface OperationResponse {
  operation_id: string;
  status: number;
  content_type: string;
  byte_length: number;
  encoding: "json" | "text" | "base64";
  data: JsonValue;
}

export interface SearchDatasetsInput {
  query?: string;
  cursor: number;
  limit: number;
  includePackages: boolean;
}

export interface GetDatasetDetailsInput {
  datasetId: string;
  kind: "dataset" | "package";
  fileQuery?: string;
  cursor: number;
  limit: number;
}

export interface SourceRuntimeContext {
  manifest: SourceManifest;
  env: Readonly<Record<string, string | undefined>>;
  callOperation(
    operationId: string,
    args: OperationArguments,
    options?: OperationCallOptions,
  ): Promise<OperationResponse>;
}

export interface SourceAdapter {
  manifest: SourceManifest;
  searchDatasets(
    input: SearchDatasetsInput,
    context: SourceRuntimeContext,
  ): Promise<JsonValue>;
  getDatasetDetails(
    input: GetDatasetDetailsInput,
    context: SourceRuntimeContext,
  ): Promise<JsonValue>;
  beforeCallApi?(
    operation: SourceOperationManifest,
    args: OperationArguments,
    options: OperationCallOptions,
    context: SourceRuntimeContext,
  ): Promise<void>;
}

export type FetchImplementation = typeof fetch;
export type ResolveHost = (hostname: string) => Promise<string[]>;

export interface SourceRuntimeDependencies {
  env?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: FetchImplementation;
  resolveHost?: ResolveHost;
}

export interface CreatedSourceServer {
  server: McpServer;
  manifest: SourceManifest;
}
