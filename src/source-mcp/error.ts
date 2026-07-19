export type SourceMcpErrorCode =
  | "UNKNOWN_SOURCE"
  | "UNKNOWN_OPERATION"
  | "INVALID_ARGUMENT"
  | "SSRF_BLOCKED"
  | "UPSTREAM_REDIRECT_BLOCKED"
  | "UPSTREAM_TIMEOUT"
  | "UPSTREAM_HTTP_ERROR"
  | "UPSTREAM_CONTENT_TYPE_REJECTED"
  | "RESPONSE_TOO_LARGE"
  | "CREDENTIAL_MISSING"
  | "DOWNLOAD_DISABLED"
  | "DOWNLOAD_CONFIRMATION_REQUIRED"
  | "DOWNLOAD_SIZE_UNKNOWN"
  | "DOWNLOAD_TOO_LARGE"
  | "DATASET_NOT_FOUND"
  | "DATASET_FILE_NOT_FOUND"
  | "UPSTREAM_RESPONSE_INVALID";

export class SourceMcpError extends Error {
  constructor(
    readonly code: SourceMcpErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SourceMcpError";
  }
}

export function asSourceMcpError(error: unknown): SourceMcpError {
  if (error instanceof SourceMcpError) return error;
  if (error instanceof Error) {
    return new SourceMcpError("UPSTREAM_HTTP_ERROR", error.message);
  }
  return new SourceMcpError("UPSTREAM_HTTP_ERROR", String(error));
}
