import { isIP } from "node:net";

import { SourceMcpError } from "./error.js";
import { aiHubManifest } from "./manifests/ai-hub.js";
import { busanManifest } from "./manifests/busan.js";
import { dataGoApiContractCatalogManifest } from "./manifests/data-go-kr-api-contract-catalog.js";
import { dataGoKrLiveCatalogManifest } from "./manifests/data-go-kr-live-catalog.js";
import { dataGoKrStandardMembersManifest } from "./manifests/data-go-kr-standard-members.js";
import { dataOneWindowManifest } from "./manifests/data-one-window.js";
import { ecosManifest } from "./manifests/ecos.js";
import { gyeonggiDataDreamManifest } from "./manifests/gyeonggi-data-dream.js";
import { kosisManifest } from "./manifests/kosis.js";
import { lawOpenApiManifest } from "./manifests/law-openapi.js";
import { localdataManifest } from "./manifests/localdata.js";
import { openDartManifest } from "./manifests/open-dart.js";
import { seoulOpenDataManifest } from "./manifests/seoul-open-data.js";
import { vworldManifest } from "./manifests/vworld.js";
import type {
  OperationParameterManifest,
  SourceManifest,
  SourceOperationManifest,
} from "./types.js";

const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const ID = /^[a-z][a-z0-9_-]*$/;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MAX_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const FORBIDDEN_CREDENTIAL_HEADERS = new Set([
  "connection",
  "content-length",
  "cookie",
  "host",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function placeholders(pathTemplate: string): string[] {
  return [...pathTemplate.matchAll(/\{([a-z][a-z0-9_]*)\}/g)].map(
    (match) => match[1]!,
  );
}

function validateParameter(
  operation: SourceOperationManifest,
  parameter: OperationParameterManifest,
): void {
  if (!ID.test(parameter.name)) {
    throw new Error(`Invalid parameter name ${operation.id}.${parameter.name}`);
  }
  if (
    parameter.wireName &&
    !/^[A-Za-z][A-Za-z0-9_]*$/.test(parameter.wireName)
  ) {
    throw new Error(
      `Invalid wire parameter name ${operation.id}.${parameter.wireName}`,
    );
  }
  if (parameter.pattern) {
    const pattern = new RegExp(parameter.pattern);
    if (
      !parameter.pattern.startsWith("^") ||
      !parameter.pattern.endsWith("$")
    ) {
      throw new Error(
        `Parameter patterns must be anchored: ${operation.id}.${parameter.name}`,
      );
    }
    void pattern;
  }
  if (
    parameter.minimum !== undefined &&
    parameter.maximum !== undefined &&
    parameter.minimum > parameter.maximum
  ) {
    throw new Error(
      `Invalid parameter range ${operation.id}.${parameter.name}`,
    );
  }
  if (
    parameter.enum &&
    (parameter.enum.length === 0 ||
      new Set(parameter.enum).size !== parameter.enum.length ||
      parameter.enum.some(
        (value) =>
          (parameter.type === "string" && typeof value !== "string") ||
          (parameter.type === "integer" &&
            (typeof value !== "number" || !Number.isSafeInteger(value))) ||
          (parameter.type === "boolean" && typeof value !== "boolean"),
      ))
  ) {
    throw new Error(`Invalid parameter enum ${operation.id}.${parameter.name}`);
  }
}

export function validateSourceManifest(
  manifest: SourceManifest,
): SourceManifest {
  if (manifest.manifestVersion !== "source-mcp-manifest-v0.1") {
    throw new Error(
      `Unsupported source manifest version: ${manifest.manifestVersion}`,
    );
  }
  if (!ID.test(manifest.sourceId))
    throw new Error(`Invalid source id: ${manifest.sourceId}`);
  if (manifest.status !== "experimental") {
    throw new Error(
      `Source manifests are not yet eligible for stable status: ${manifest.sourceId}`,
    );
  }
  const guide = new URL(manifest.officialGuideUrl);
  if (guide.protocol !== "https:")
    throw new Error("Official guide URL must use HTTPS");
  if (manifest.allowedHosts.length === 0)
    throw new Error("allowedHosts cannot be empty");
  const allowedHosts = new Set<string>();
  for (const rawHost of manifest.allowedHosts) {
    const host = rawHost.toLowerCase();
    if (host !== rawHost || !HOST.test(host) || isIP(host) !== 0) {
      throw new Error(`Invalid exact allowed host: ${rawHost}`);
    }
    if (allowedHosts.has(host))
      throw new Error(`Duplicate allowed host: ${host}`);
    allowedHosts.add(host);
  }

  if (!ENV_NAME.test(manifest.downloadPolicy.optInEnvVar)) {
    throw new Error(
      `Invalid download opt-in env var: ${manifest.downloadPolicy.optInEnvVar}`,
    );
  }
  if (
    !Number.isSafeInteger(manifest.downloadPolicy.defaultMaxBytes) ||
    !Number.isSafeInteger(manifest.downloadPolicy.hardMaxBytes) ||
    manifest.downloadPolicy.defaultMaxBytes < 1 ||
    manifest.downloadPolicy.defaultMaxBytes >
      manifest.downloadPolicy.hardMaxBytes ||
    manifest.downloadPolicy.hardMaxBytes > MAX_RESPONSE_BYTES
  ) {
    throw new Error(`Invalid download byte policy for ${manifest.sourceId}`);
  }

  const credentialIds = new Set<string>();
  for (const credential of manifest.credentials) {
    if (!ID.test(credential.id) || credentialIds.has(credential.id)) {
      throw new Error(`Invalid or duplicate credential id: ${credential.id}`);
    }
    credentialIds.add(credential.id);
    if (!ENV_NAME.test(credential.envVar)) {
      throw new Error(`Invalid credential env var: ${credential.envVar}`);
    }
    if (credential.injection.location === "header") {
      if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(credential.injection.wireName)) {
        throw new Error(`Invalid credential HTTP header: ${credential.id}`);
      }
      if (
        FORBIDDEN_CREDENTIAL_HEADERS.has(
          credential.injection.wireName.toLowerCase(),
        )
      ) {
        throw new Error(`Unsafe credential HTTP header: ${credential.id}`);
      }
    } else if (credential.injection.location === "query") {
      if (
        !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(credential.injection.wireName)
      ) {
        throw new Error(`Invalid credential query name: ${credential.id}`);
      }
    } else if (!ID.test(credential.injection.placeholder)) {
      throw new Error(`Invalid credential path placeholder: ${credential.id}`);
    }
    const credentialGuide = new URL(credential.officialGuideUrl);
    if (credentialGuide.protocol !== "https:") {
      throw new Error(`Credential guide must use HTTPS: ${credential.id}`);
    }
  }

  const operationIds = new Set<string>();
  for (const operation of manifest.operations) {
    if (!ID.test(operation.id) || operationIds.has(operation.id)) {
      throw new Error(`Invalid or duplicate operation id: ${operation.id}`);
    }
    operationIds.add(operation.id);
    if (
      operation.method !== "GET" ||
      !["read", "download"].includes(operation.risk)
    ) {
      throw new Error(`Unsupported operation method or risk: ${operation.id}`);
    }
    if (!allowedHosts.has(operation.hostname)) {
      throw new Error(
        `Operation host is not exactly allowlisted: ${operation.id}`,
      );
    }
    if (
      !operation.pathTemplate.startsWith("/") ||
      operation.pathTemplate.includes("://") ||
      operation.pathTemplate.includes("\\") ||
      !/^\/[A-Za-z0-9._~/{\}-]*$/.test(operation.pathTemplate) ||
      operation.pathTemplate.split("/").includes("..")
    ) {
      throw new Error(`Unsafe operation path template: ${operation.id}`);
    }
    if (
      !Number.isSafeInteger(operation.timeoutMs) ||
      operation.timeoutMs < 50 ||
      operation.timeoutMs > MAX_TIMEOUT_MS ||
      !Number.isSafeInteger(operation.maxResponseBytes) ||
      operation.maxResponseBytes < 1 ||
      operation.maxResponseBytes > MAX_RESPONSE_BYTES
    ) {
      throw new Error(`Invalid operation limits: ${operation.id}`);
    }
    if (
      operation.acceptedStatusCodes.length === 0 ||
      new Set(operation.acceptedStatusCodes).size !==
        operation.acceptedStatusCodes.length ||
      operation.acceptedStatusCodes.some(
        (status) =>
          !Number.isSafeInteger(status) ||
          status < 200 ||
          status > 599 ||
          (status >= 300 && status < 400),
      )
    ) {
      throw new Error(`Invalid accepted HTTP statuses: ${operation.id}`);
    }
    if (
      operation.acceptedContentTypes.length === 0 ||
      new Set(operation.acceptedContentTypes).size !==
        operation.acceptedContentTypes.length ||
      operation.acceptedContentTypes.some(
        (contentType) =>
          contentType !== contentType.toLowerCase() ||
          !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(contentType),
      )
    ) {
      throw new Error(`Invalid accepted content types: ${operation.id}`);
    }
    if (
      operation.risk === "download" &&
      operation.maxResponseBytes > manifest.downloadPolicy.hardMaxBytes
    ) {
      throw new Error(
        `Download operation exceeds manifest hard limit: ${operation.id}`,
      );
    }
    if (operation.credentialId && !credentialIds.has(operation.credentialId)) {
      throw new Error(`Unknown credential on operation ${operation.id}`);
    }
    if (operation.credentialId) {
      const credential = manifest.credentials.find(
        (item) => item.id === operation.credentialId,
      );
      if (!credential?.requiredFor.includes(operation.id)) {
        throw new Error(
          `Operation credential reverse mapping mismatch: ${operation.id}`,
        );
      }
    }
    const parameterNames = new Set<string>();
    const queryWireNames = new Set<string>();
    for (const parameter of operation.parameters) {
      validateParameter(operation, parameter);
      if (parameterNames.has(parameter.name)) {
        throw new Error(
          `Duplicate parameter ${operation.id}.${parameter.name}`,
        );
      }
      parameterNames.add(parameter.name);
      if (parameter.location === "path" && !parameter.required) {
        throw new Error(
          `Path parameter must be required: ${operation.id}.${parameter.name}`,
        );
      }
      if (parameter.location === "query") {
        const wireName = parameter.wireName ?? parameter.name;
        if (queryWireNames.has(wireName)) {
          throw new Error(
            `Duplicate query wire name ${operation.id}.${wireName}`,
          );
        }
        queryWireNames.add(wireName);
      }
    }
    const credential = operation.credentialId
      ? (manifest.credentials.find(
          (item) => item.id === operation.credentialId,
        ) ?? null)
      : null;
    if (credential?.injection.location === "query") {
      if (queryWireNames.has(credential.injection.wireName)) {
        throw new Error(
          `Credential query name collides with a tool parameter: ${operation.id}`,
        );
      }
    }
    const credentialPathPlaceholder =
      credential?.injection.location === "path"
        ? credential.injection.placeholder
        : null;
    const declaredPathParameters = operation.parameters
      .filter((parameter) => parameter.location === "path")
      .map((parameter) => parameter.name)
      .sort();
    const allTemplateParameters = placeholders(operation.pathTemplate);
    if (
      credentialPathPlaceholder !== null &&
      allTemplateParameters.filter(
        (placeholder) => placeholder === credentialPathPlaceholder,
      ).length !== 1
    ) {
      throw new Error(
        `Credential path placeholder mismatch on operation ${operation.id}`,
      );
    }
    const templateParameters = allTemplateParameters
      .filter((placeholder) => placeholder !== credentialPathPlaceholder)
      .sort();
    if (
      JSON.stringify(declaredPathParameters) !==
      JSON.stringify(templateParameters)
    ) {
      throw new Error(`Path placeholder mismatch on operation ${operation.id}`);
    }
  }
  for (const credential of manifest.credentials) {
    for (const operationId of credential.requiredFor) {
      const operation = manifest.operations.find(
        (item) => item.id === operationId,
      );
      if (!operation || operation.credentialId !== credential.id) {
        throw new Error(
          `Credential requiredFor mismatch: ${credential.id}/${operationId}`,
        );
      }
    }
  }
  return manifest;
}

const manifests = new Map(
  [
    aiHubManifest,
    busanManifest,
    dataGoApiContractCatalogManifest,
    dataGoKrLiveCatalogManifest,
    dataGoKrStandardMembersManifest,
    dataOneWindowManifest,
    ecosManifest,
    gyeonggiDataDreamManifest,
    kosisManifest,
    lawOpenApiManifest,
    localdataManifest,
    openDartManifest,
    seoulOpenDataManifest,
    vworldManifest,
  ].map((manifest) => {
    const validated = validateSourceManifest(manifest);
    return [validated.sourceId, validated] as const;
  }),
);

export function getSourceManifest(sourceId: string): SourceManifest {
  const manifest = manifests.get(sourceId);
  if (!manifest) {
    throw new SourceMcpError(
      "UNKNOWN_SOURCE",
      `알 수 없는 source_id '${sourceId}'. 사용 가능: ${[...manifests.keys()].join(", ")}`,
    );
  }
  return manifest;
}

export function listSourceIds(): string[] {
  return [...manifests.keys()].sort();
}
