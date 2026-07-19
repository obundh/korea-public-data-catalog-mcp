import { normalizeDiscoveryUrl } from "./source-universe-lib.js";

export const externallyHostedFileProvisionModes = new Set([
  "기관자체에서 다운로드(제공데이터URL기재)",
  "LOD연계URL등록",
]);

export function provisionModeFromPayload(payloadJson: string): string {
  const value = JSON.parse(payloadJson) as unknown;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Monthly-list payload must be an object");
  }
  const mode = (value as Record<string, unknown>)["제공형태"];
  return typeof mode === "string" ? mode.trim() : "";
}

export function requiresExternalFileTargetAudit(payloadJson: string): boolean {
  return externallyHostedFileProvisionModes.has(
    provisionModeFromPayload(payloadJson),
  );
}

export interface DataGoLinkResponse {
  status: true;
  linkUrl: string;
}

export function parseDataGoLinkResponse(responseText: string): DataGoLinkResponse {
  const parsed = JSON.parse(responseText) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("data.go.kr link response must be an object");
  }
  const record = parsed as Record<string, unknown>;
  if (record.status !== true) {
    throw new Error("data.go.kr link response status is not true");
  }
  if (typeof record.linkUrl !== "string" || record.linkUrl.trim() === "") {
    throw new Error("data.go.kr link response has no linkUrl");
  }
  const linkUrl = normalizeDiscoveryUrl(record.linkUrl.trim());
  const hostname = new URL(linkUrl).hostname.toLowerCase();
  if (hostname === "data.go.kr" || hostname === "www.data.go.kr") {
    throw new Error("data.go.kr link response points back to data.go.kr");
  }
  return { status: true, linkUrl };
}
