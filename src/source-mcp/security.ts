import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { SourceMcpError } from "./error.js";
import type {
  FetchImplementation,
  JsonValue,
  OperationArguments,
  OperationCallOptions,
  OperationParameterManifest,
  OperationResponse,
  ResolveHost,
  SourceCredentialManifest,
  SourceManifest,
  SourceOperationManifest,
} from "./types.js";

export const defaultResolveHost: ResolveHost = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map(
    (address) => address.address,
  );

function isForbiddenIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return true;
  const [a, b, c] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function isForbiddenIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().split("%")[0] ?? "";
  const firstHextet = Number.parseInt(normalized.split(":", 1)[0] || "0", 16);
  if (!Number.isFinite(firstHextet) || firstHextet < 0x2000 || firstHextet > 0x3fff) {
    return true;
  }
  const firstTwo = normalized.match(/^([0-9a-f]+):([0-9a-f]*)(?::|$)/);
  const secondHextet = Number.parseInt(firstTwo?.[2] || "0", 16);
  return (
    firstHextet === 0x2002 ||
    (firstHextet === 0x2001 && secondHextet === 0) ||
    (firstHextet === 0x2001 && secondHextet === 2) ||
    (firstHextet === 0x2001 &&
      secondHextet >= 0x10 &&
      secondHextet <= 0x2f) ||
    (firstHextet === 0x2001 && secondHextet === 0xdb8)
  );
}

export function isForbiddenNetworkAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isForbiddenIpv4(ip);
  if (family === 6) return isForbiddenIpv6(ip);
  return true;
}

export function assertAllowedOperationUrl(
  manifest: SourceManifest,
  operation: SourceOperationManifest,
  url: URL,
): void {
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    (url.port !== "" && url.port !== "443") ||
    url.hostname !== operation.hostname ||
    !manifest.allowedHosts.includes(url.hostname)
  ) {
    throw new SourceMcpError(
      "SSRF_BLOCKED",
      `manifest에 선언되지 않은 네트워크 대상은 호출할 수 없습니다: ${url.hostname}`,
    );
  }
}

function validateArgument(
  operation: SourceOperationManifest,
  parameter: OperationParameterManifest,
  value: unknown,
): string | number | boolean {
  if (parameter.type === "string" && typeof value !== "string") {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      `${operation.id}.${parameter.name}은(는) 문자열이어야 합니다.`,
    );
  }
  if (
    parameter.type === "integer" &&
    (typeof value !== "number" || !Number.isSafeInteger(value))
  ) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      `${operation.id}.${parameter.name}은(는) 안전한 정수여야 합니다.`,
    );
  }
  if (parameter.type === "boolean" && typeof value !== "boolean") {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      `${operation.id}.${parameter.name}은(는) boolean이어야 합니다.`,
    );
  }
  const scalar = value as string | number | boolean;
  if (parameter.pattern && !new RegExp(parameter.pattern).test(String(scalar))) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      `${operation.id}.${parameter.name} 형식이 manifest 제약과 다릅니다.`,
    );
  }
  if (
    parameter.minimum !== undefined &&
    typeof scalar === "number" &&
    scalar < parameter.minimum
  ) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      `${operation.id}.${parameter.name}은(는) ${parameter.minimum} 이상이어야 합니다.`,
    );
  }
  if (
    parameter.maximum !== undefined &&
    typeof scalar === "number" &&
    scalar > parameter.maximum
  ) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      `${operation.id}.${parameter.name}은(는) ${parameter.maximum} 이하여야 합니다.`,
    );
  }
  if (parameter.enum && !parameter.enum.includes(scalar)) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      `${operation.id}.${parameter.name} 허용값: ${parameter.enum.join(", ")}`,
    );
  }
  return scalar;
}

export function buildOperationUrl(
  manifest: SourceManifest,
  operation: SourceOperationManifest,
  args: OperationArguments,
  credentialSecret?: string,
): URL {
  const known = new Set(operation.parameters.map((parameter) => parameter.name));
  const unknown = Object.keys(args).filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      `${operation.id}에 선언되지 않은 인자: ${unknown.sort().join(", ")}`,
    );
  }
  let path = operation.pathTemplate;
  const query = new URLSearchParams();
  for (const parameter of operation.parameters) {
    const raw = args[parameter.name];
    if (raw === undefined) {
      if (parameter.required) {
        throw new SourceMcpError(
          "INVALID_ARGUMENT",
          `${operation.id} 필수 인자 누락: ${parameter.name}`,
        );
      }
      continue;
    }
    const value = validateArgument(operation, parameter, raw);
    if (parameter.location === "path") {
      path = path.replace(`{${parameter.name}}`, encodeURIComponent(String(value)));
    } else {
      query.set(parameter.wireName ?? parameter.name, String(value));
    }
  }
  const credential = credentialForOperation(manifest, operation);
  if (credential?.injection.location === "query" && credentialSecret) {
    query.set(credential.injection.wireName, credentialSecret);
  } else if (credential?.injection.location === "path") {
    // The public schema/preflight path never needs the secret. A fixed sentinel
    // completes URL validation without accepting the credential as a tool arg.
    const replacement = credentialSecret || "credential-from-environment";
    path = path.replace(
      `{${credential.injection.placeholder}}`,
      encodeURIComponent(replacement),
    );
  }
  if (/\{[^}]+\}/.test(path)) {
    throw new SourceMcpError("INVALID_ARGUMENT", `${operation.id} 경로 인자가 완성되지 않았습니다.`);
  }
  const url = new URL(`https://${operation.hostname}${path}`);
  url.search = query.toString();
  assertAllowedOperationUrl(manifest, operation, url);
  return url;
}

export function credentialSecretValues(
  manifest: SourceManifest,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  return manifest.credentials
    .map((credential) => env[credential.envVar]?.trim() ?? "")
    .filter((value) => value.length > 0)
    .sort((left, right) => right.length - left.length);
}

export function secretRedactionVariants(secrets: readonly string[]): string[] {
  const variants = new Set<string>();
  const add = (value: string) => {
    if (value) variants.add(value);
  };
  for (const secret of secrets) {
    if (!secret) continue;
    add(secret);
    const encoded = encodeURIComponent(secret);
    add(encoded);
    add(encoded.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase()));
    add(
      new URLSearchParams([["secret", secret]])
        .toString()
        .slice("secret=".length),
    );
    const jsonEncoded = JSON.stringify(secret);
    add(jsonEncoded.slice(1, -1));
    const base64 = Buffer.from(secret, "utf8").toString("base64");
    add(base64);
    add(base64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""));
  }
  return [...variants].sort((left, right) => right.length - left.length);
}

export function redactText(value: string, secrets: readonly string[]): string {
  let redacted = value;
  for (const secret of secrets) {
    if (secret) redacted = redacted.split(secret).join("[REDACTED]");
  }
  return redacted.replace(
    /\b(apikey|api[_-]?key|authorization|servicekey)\b\s*[:=]\s*[^\s,;]+/gi,
    "$1=[REDACTED]",
  );
}

export function redactJson(value: unknown, secrets: readonly string[]): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactJson(item, secrets));
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        /^(?:apikey|api[_-]?key|authorization|servicekey)$/i.test(key)
          ? key
          : redactText(key, secrets),
        /^(?:apikey|api[_-]?key|authorization|servicekey)$/i.test(key)
          ? "[REDACTED]"
          : redactJson(item, secrets),
      ]),
    );
  }
  return redactText(String(value), secrets);
}

function credentialForOperation(
  manifest: SourceManifest,
  operation: SourceOperationManifest,
): SourceCredentialManifest | null {
  if (!operation.credentialId) return null;
  return (
    manifest.credentials.find(
      (credential) => credential.id === operation.credentialId,
    ) ?? null
  );
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new SourceMcpError(
      "RESPONSE_TOO_LARGE",
      `상류 응답 Content-Length ${contentLength}바이트가 호출 상한 ${maxBytes}바이트를 초과합니다.`,
    );
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      const chunk = Buffer.from(part.value);
      total += chunk.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SourceMcpError(
          "RESPONSE_TOO_LARGE",
          `상류 응답이 호출 상한 ${maxBytes}바이트를 초과했습니다.`,
        );
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function truthy(value: string | undefined): boolean {
  return /^(?:1|true|yes|on)$/i.test(value?.trim() ?? "");
}

export class SafeOperationClient {
  private readonly fetchImpl: FetchImplementation;
  private readonly resolveHost: ResolveHost;
  private readonly env: Readonly<Record<string, string | undefined>>;

  constructor(
    private readonly manifest: SourceManifest,
    dependencies: {
      env: Readonly<Record<string, string | undefined>>;
      fetchImpl?: FetchImplementation;
      resolveHost?: ResolveHost;
    },
  ) {
    this.env = dependencies.env;
    this.fetchImpl = dependencies.fetchImpl ?? fetch;
    this.resolveHost = dependencies.resolveHost ?? defaultResolveHost;
  }

  assertPreflightPolicy(
    operation: SourceOperationManifest,
    options: OperationCallOptions,
  ): void {
    if (operation.risk !== "download") return;
    if (!truthy(this.env[this.manifest.downloadPolicy.optInEnvVar])) {
      throw new SourceMcpError(
        "DOWNLOAD_DISABLED",
        `다운로드는 기본 비활성화 상태입니다. ${this.manifest.downloadPolicy.optInEnvVar}=true를 명시해야 합니다.`,
      );
    }
    if (options.confirmDownload !== true) {
      throw new SourceMcpError(
        "DOWNLOAD_CONFIRMATION_REQUIRED",
        "다운로드 호출에는 confirm_download=true가 필요합니다.",
      );
    }
  }

  assertCredentialAvailable(operation: SourceOperationManifest): void {
    const credential = credentialForOperation(this.manifest, operation);
    if (credential && !this.env[credential.envVar]?.trim()) {
      throw new SourceMcpError(
        "CREDENTIAL_MISSING",
        `${operation.id} 호출에는 환경변수 ${credential.envVar}가 필요합니다.`,
      );
    }
  }

  async call(
    operationId: string,
    args: OperationArguments,
    options: OperationCallOptions = {},
  ): Promise<OperationResponse> {
    const operation = this.manifest.operations.find((item) => item.id === operationId);
    if (!operation) {
      throw new SourceMcpError(
        "UNKNOWN_OPERATION",
        `manifest에 없는 operation_id '${operationId}'.`,
      );
    }
    this.assertPreflightPolicy(operation, options);
    this.assertCredentialAvailable(operation);
    const credential = credentialForOperation(this.manifest, operation);
    const secret = credential ? this.env[credential.envVar]?.trim() ?? "" : "";
    const secrets = secretRedactionVariants(
      credentialSecretValues(this.manifest, this.env),
    );
    const url = buildOperationUrl(
      this.manifest,
      operation,
      args,
      secret || undefined,
    );
    const maxAllowed =
      operation.risk === "download"
        ? Math.min(operation.maxResponseBytes, this.manifest.downloadPolicy.hardMaxBytes)
        : operation.maxResponseBytes;
    const maxBytes =
      options.maxResponseBytes ??
      (operation.risk === "download"
        ? this.manifest.downloadPolicy.defaultMaxBytes
        : operation.maxResponseBytes);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > maxAllowed) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        `${operation.id} max_response_bytes 허용 범위는 1..${maxAllowed}입니다.`,
      );
    }
    const timeoutMs = options.timeoutMs ?? operation.timeoutMs;
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 50 ||
      timeoutMs > operation.timeoutMs
    ) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        `${operation.id} timeout_ms 허용 범위는 50..${operation.timeoutMs}입니다.`,
      );
    }
    const deadline = Date.now() + timeoutMs;
    let dnsTimer: ReturnType<typeof setTimeout> | undefined;
    const addresses = await Promise.race([
      this.resolveHost(operation.hostname),
      new Promise<never>((_resolve, reject) => {
        dnsTimer = setTimeout(
          () =>
            reject(
              new SourceMcpError(
                "UPSTREAM_TIMEOUT",
                `${operation.id} DNS 검증이 ${timeoutMs}ms 제한을 초과했습니다.`,
              ),
            ),
          timeoutMs,
        );
      }),
    ]).finally(() => {
      if (dnsTimer) clearTimeout(dnsTimer);
    });
    if (
      addresses.length === 0 ||
      addresses.some((address) => isForbiddenNetworkAddress(address))
    ) {
      throw new SourceMcpError(
        "SSRF_BLOCKED",
        `${operation.hostname}의 DNS 결과가 공개 네트워크 주소로 검증되지 않았습니다.`,
      );
    }

    const headers = new Headers({
      accept: operation.acceptedContentTypes.join(", "),
      "user-agent": "korea-public-data-source-mcp/0.1-experimental",
    });
    if (credential?.injection.location === "header") {
      headers.set(credential.injection.wireName, secret);
    }

    const controller = new AbortController();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new SourceMcpError(
        "UPSTREAM_TIMEOUT",
        `${operation.id} 호출이 ${timeoutMs}ms 제한을 초과했습니다.`,
      );
    }
    const timer = setTimeout(() => controller.abort(), remainingMs);
    try {
      const response = await this.fetchImpl(url, {
        method: operation.method,
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new SourceMcpError(
          "UPSTREAM_REDIRECT_BLOCKED",
          `${operation.id} 상류 리디렉션은 SSRF 방어를 위해 따르지 않습니다.`,
        );
      }
      const contentType = (response.headers.get("content-type") ?? "")
        .split(";", 1)[0]!
        .trim()
        .toLowerCase();
      if (
        contentType &&
        !operation.acceptedContentTypes.some(
          (accepted) => contentType === accepted || contentType.startsWith(`${accepted}+`),
        )
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw new SourceMcpError(
          "UPSTREAM_CONTENT_TYPE_REJECTED",
          `${operation.id} 응답 Content-Type '${contentType}'은 manifest 허용 목록에 없습니다.`,
        );
      }
      const body = await readBoundedBody(response, maxBytes);
      if (!operation.acceptedStatusCodes.includes(response.status)) {
        const preview = redactText(body.toString("utf8").slice(0, 500), secrets);
        throw new SourceMcpError(
          "UPSTREAM_HTTP_ERROR",
          `${operation.id} 상류 HTTP ${response.status}${preview ? `: ${preview}` : ""}`,
        );
      }
      let encoding: OperationResponse["encoding"];
      let data: JsonValue;
      if (contentType.includes("json")) {
        try {
          data = redactJson(JSON.parse(body.toString("utf8")) as unknown, secrets);
          encoding = "json";
        } catch {
          data = redactText(body.toString("utf8"), secrets);
          encoding = "text";
        }
      } else if (contentType.startsWith("text/") || contentType === "") {
        data = redactText(body.toString("utf8"), secrets);
        encoding = "text";
      } else {
        if (
          secrets.some((secretValue) =>
            body.includes(Buffer.from(secretValue, "utf8")),
          )
        ) {
          throw new SourceMcpError(
            "UPSTREAM_RESPONSE_INVALID",
            `${operation.id} binary response reflected credential material and was discarded.`,
          );
        }
        data = body.toString("base64");
        encoding = "base64";
      }
      return {
        operation_id: operation.id,
        status: response.status,
        content_type: contentType || "application/octet-stream",
        byte_length: body.length,
        encoding,
        data,
      };
    } catch (error) {
      if (error instanceof SourceMcpError) throw error;
      if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
        throw new SourceMcpError(
          "UPSTREAM_TIMEOUT",
          `${operation.id} 호출이 ${timeoutMs}ms 제한을 초과했습니다.`,
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new SourceMcpError("UPSTREAM_HTTP_ERROR", redactText(message, secrets));
    } finally {
      clearTimeout(timer);
    }
  }
}
