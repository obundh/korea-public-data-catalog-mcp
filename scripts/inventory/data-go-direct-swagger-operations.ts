import { createHash } from "node:crypto";

export type DirectSwaggerSpecVersion = "SWAGGER_2" | "OPENAPI_3";

export type DirectSwaggerReferenceKind =
  | "LOCAL"
  | "EXTERNAL"
  | "INVALID";

export interface DirectSwaggerDiagnostic {
  code:
    | "PATH_ITEM_REF_NOT_RESOLVED"
    | "OPERATION_REF_NOT_RESOLVED"
    | "NON_CANONICAL_PATH_ITEM_MEMBER"
    | "MALFORMED_OPERATION_TEXT"
    | "MALFORMED_OPERATION_PARAMETERS"
    | "MALFORMED_OPERATION_REQUEST_BODY"
    | "MALFORMED_OPERATION_RESPONSES"
    | "MISSING_OPERATION_RESPONSES";
  location: string;
  message: string;
  reference?: string;
}

export interface DirectSwaggerPreservedReference {
  location: string;
  reference: string | null;
  kind: DirectSwaggerReferenceKind;
}

export interface DirectSwaggerOperationObservation {
  spec_version: DirectSwaggerSpecVersion;
  method: string;
  path: string;
  operation_id: string | null;
  summary: string | null;
  description: string | null;
  path_item_parameters_raw: unknown | null;
  parameters_raw: unknown | null;
  request_body_raw: unknown | null;
  responses_raw: unknown | null;
  response_status_codes: string[];
  document_sha256: string;
  document_hash_basis:
    | "SOURCE_BYTES"
    | "DECODED_TEXT_UTF8"
    | "CANONICAL_JSON";
  partial_complete: boolean;
  normalization_error: string | null;
  diagnostics: DirectSwaggerDiagnostic[];
  preserved_references: DirectSwaggerPreservedReference[];
}

export interface DirectSwaggerExtractionResult {
  spec_version: DirectSwaggerSpecVersion;
  document_sha256: string;
  document_hash_basis:
    | "SOURCE_BYTES"
    | "DECODED_TEXT_UTF8"
    | "CANONICAL_JSON";
  partial_complete: boolean;
  normalization_error: string | null;
  operations: DirectSwaggerOperationObservation[];
  diagnostics: DirectSwaggerDiagnostic[];
}

export interface DirectSwaggerExtractionOptions {
  /** The strict normalizer failure that caused this preservation pass. */
  normalizationError?: string | null;
  /** Exact fetched document bytes, when available. Otherwise canonical JSON is hashed. */
  documentSource?: string | Uint8Array;
  maxDocumentNodes?: number;
  maxDocumentDepth?: number;
  maxDocumentBytes?: number;
  maxPaths?: number;
  maxOperations?: number;
  maxPreservedReferences?: number;
  maxDiagnostics?: number;
  /** Aggregate serialized size of the returned preservation payload. */
  maxOutputNodes?: number;
  maxOutputBytes?: number;
}

const HTTP_METHODS = new Set([
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
]);

const SWAGGER_2_PATH_MEMBERS = new Set(["$ref", "parameters"]);
const OPENAPI_3_PATH_MEMBERS = new Set([
  "$ref",
  "summary",
  "description",
  "servers",
  "parameters",
]);

const DEFAULT_LIMITS = {
  maxDocumentNodes: 250_000,
  maxDocumentDepth: 64,
  maxDocumentBytes: 32 * 1024 * 1024,
  maxPaths: 50_000,
  maxOperations: 4_096,
  maxPreservedReferences: 100_000,
  maxDiagnostics: 10_000,
  maxOutputNodes: 500_000,
  maxOutputBytes: 16 * 1024 * 1024,
} as const;

interface Limits {
  maxDocumentNodes: number;
  maxDocumentDepth: number;
  maxDocumentBytes: number;
  maxPaths: number;
  maxOperations: number;
  maxPreservedReferences: number;
  maxDiagnostics: number;
  maxOutputNodes: number;
  maxOutputBytes: number;
}

interface ExtractionBudgetState {
  references: number;
  diagnostics: number;
  outputNodes: number;
  outputBytes: number;
}

interface CanonicalHashState {
  hash: ReturnType<typeof createHash>;
  nodes: number;
  bytes: number;
  limits: Limits;
  ancestors: Set<object>;
}

function positiveInteger(
  value: number | undefined,
  fallback: number,
  label: string,
): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return selected;
}

function limits(options: DirectSwaggerExtractionOptions): Limits {
  return {
    maxDocumentNodes: positiveInteger(
      options.maxDocumentNodes,
      DEFAULT_LIMITS.maxDocumentNodes,
      "maxDocumentNodes",
    ),
    maxDocumentDepth: positiveInteger(
      options.maxDocumentDepth,
      DEFAULT_LIMITS.maxDocumentDepth,
      "maxDocumentDepth",
    ),
    maxDocumentBytes: positiveInteger(
      options.maxDocumentBytes,
      DEFAULT_LIMITS.maxDocumentBytes,
      "maxDocumentBytes",
    ),
    maxPaths: positiveInteger(
      options.maxPaths,
      DEFAULT_LIMITS.maxPaths,
      "maxPaths",
    ),
    maxOperations: positiveInteger(
      options.maxOperations,
      DEFAULT_LIMITS.maxOperations,
      "maxOperations",
    ),
    maxPreservedReferences: positiveInteger(
      options.maxPreservedReferences,
      DEFAULT_LIMITS.maxPreservedReferences,
      "maxPreservedReferences",
    ),
    maxDiagnostics: positiveInteger(
      options.maxDiagnostics,
      DEFAULT_LIMITS.maxDiagnostics,
      "maxDiagnostics",
    ),
    maxOutputNodes: positiveInteger(
      options.maxOutputNodes,
      DEFAULT_LIMITS.maxOutputNodes,
      "maxOutputNodes",
    ),
    maxOutputBytes: positiveInteger(
      options.maxOutputBytes,
      DEFAULT_LIMITS.maxOutputBytes,
      "maxOutputBytes",
    ),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function strictRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${label} must be a plain object`);
  }
  return value;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function jsonLocationSegment(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

function updateCanonicalHash(state: CanonicalHashState, value: string): void {
  const bytes = Buffer.byteLength(value);
  state.bytes += bytes;
  if (state.bytes > state.limits.maxDocumentBytes) {
    throw new Error(
      `DIRECT_SWAGGER_DOCUMENT_BYTE_BUDGET_EXCEEDED:${state.limits.maxDocumentBytes}`,
    );
  }
  state.hash.update(value);
}

function hashCanonicalValue(
  value: unknown,
  state: CanonicalHashState,
  depth: number,
  location: string,
): void {
  state.nodes += 1;
  if (state.nodes > state.limits.maxDocumentNodes) {
    throw new Error(
      `DIRECT_SWAGGER_DOCUMENT_NODE_BUDGET_EXCEEDED:${state.limits.maxDocumentNodes}`,
    );
  }
  if (depth > state.limits.maxDocumentDepth) {
    throw new Error(
      `DIRECT_SWAGGER_DOCUMENT_DEPTH_BUDGET_EXCEEDED:${state.limits.maxDocumentDepth}:at=${location}`,
    );
  }

  if (value === null || typeof value === "boolean" || typeof value === "string") {
    updateCanonicalHash(state, JSON.stringify(value));
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`DIRECT_SWAGGER_NON_FINITE_NUMBER:at=${location}`);
    }
    updateCanonicalHash(state, JSON.stringify(value));
    return;
  }
  if (typeof value !== "object") {
    throw new Error(`DIRECT_SWAGGER_NON_JSON_VALUE:at=${location}`);
  }

  if (state.ancestors.has(value)) {
    throw new Error(`DIRECT_SWAGGER_CYCLIC_OBJECT_GRAPH:at=${location}`);
  }
  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      updateCanonicalHash(state, "[");
      for (let index = 0; index < value.length; index += 1) {
        if (index > 0) updateCanonicalHash(state, ",");
        hashCanonicalValue(value[index], state, depth + 1, `${location}/${index}`);
      }
      updateCanonicalHash(state, "]");
      return;
    }

    const object = strictRecord(value, `swagger value at ${location}`);
    const descriptors = Object.getOwnPropertyDescriptors(object);
    const keys = Object.keys(object).sort(compareText);
    updateCanonicalHash(state, "{");
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]!;
      const descriptor = descriptors[key];
      if (!descriptor || descriptor.get || descriptor.set) {
        throw new Error(`DIRECT_SWAGGER_ACCESSOR_UNSUPPORTED:at=${location}/${jsonLocationSegment(key)}`);
      }
      if (index > 0) updateCanonicalHash(state, ",");
      updateCanonicalHash(state, JSON.stringify(key));
      updateCanonicalHash(state, ":");
      hashCanonicalValue(
        descriptor.value,
        state,
        depth + 1,
        `${location}/${jsonLocationSegment(key)}`,
      );
    }
    updateCanonicalHash(state, "}");
  } finally {
    state.ancestors.delete(value);
  }
}

function canonicalDocumentSha256(
  document: Record<string, unknown>,
  selectedLimits: Limits,
): string {
  const state: CanonicalHashState = {
    hash: createHash("sha256"),
    nodes: 0,
    bytes: 0,
    limits: selectedLimits,
    ancestors: new Set(),
  };
  hashCanonicalValue(document, state, 0, "#");
  return state.hash.digest("hex");
}

function cloneJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return Object.freeze(value.map(cloneJsonValue));
  if (isRecord(value)) {
    const entries = Object.entries(value).map(
      ([key, child]) => [key, cloneJsonValue(child)] as const,
    );
    return Object.freeze(Object.fromEntries(entries));
  }
  return value;
}

function accountOutputBytes(
  state: ExtractionBudgetState,
  selectedLimits: Limits,
  value: string,
): void {
  state.outputBytes += Buffer.byteLength(value);
  if (state.outputBytes > selectedLimits.maxOutputBytes) {
    throw new Error(
      `DIRECT_SWAGGER_OUTPUT_BYTE_BUDGET_EXCEEDED:${selectedLimits.maxOutputBytes}`,
    );
  }
}

function accountJsonOutput(
  value: unknown,
  state: ExtractionBudgetState,
  selectedLimits: Limits,
  location: string,
  ancestors: Set<object> = new Set(),
): void {
  state.outputNodes += 1;
  if (state.outputNodes > selectedLimits.maxOutputNodes) {
    throw new Error(
      `DIRECT_SWAGGER_OUTPUT_NODE_BUDGET_EXCEEDED:${selectedLimits.maxOutputNodes}`,
    );
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    accountOutputBytes(state, selectedLimits, JSON.stringify(value));
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`DIRECT_SWAGGER_OUTPUT_NON_FINITE_NUMBER:at=${location}`);
    }
    accountOutputBytes(state, selectedLimits, JSON.stringify(value));
    return;
  }
  if (typeof value !== "object") {
    throw new Error(`DIRECT_SWAGGER_OUTPUT_NON_JSON_VALUE:at=${location}`);
  }
  if (ancestors.has(value)) {
    throw new Error(`DIRECT_SWAGGER_OUTPUT_CYCLIC_OBJECT_GRAPH:at=${location}`);
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      accountOutputBytes(state, selectedLimits, "[");
      for (let index = 0; index < value.length; index += 1) {
        if (index > 0) accountOutputBytes(state, selectedLimits, ",");
        accountJsonOutput(
          value[index],
          state,
          selectedLimits,
          `${location}/${index}`,
          ancestors,
        );
      }
      accountOutputBytes(state, selectedLimits, "]");
      return;
    }
    const object = strictRecord(value, `preserved output at ${location}`);
    accountOutputBytes(state, selectedLimits, "{");
    const entries = Object.entries(object);
    for (let index = 0; index < entries.length; index += 1) {
      if (index > 0) accountOutputBytes(state, selectedLimits, ",");
      const [key, child] = entries[index]!;
      accountOutputBytes(state, selectedLimits, JSON.stringify(key));
      accountOutputBytes(state, selectedLimits, ":");
      accountJsonOutput(
        child,
        state,
        selectedLimits,
        `${location}/${jsonLocationSegment(key)}`,
        ancestors,
      );
    }
    accountOutputBytes(state, selectedLimits, "}");
  } finally {
    ancestors.delete(value);
  }
}

function optionalText(
  value: unknown,
  member: "operationId" | "summary" | "description",
  location: string,
  diagnostics: DirectSwaggerDiagnostic[],
  selectedLimits: Limits,
  budget: ExtractionBudgetState,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  addOutputDiagnostic(diagnostics, selectedLimits, budget, {
    code: "MALFORMED_OPERATION_TEXT",
    location: `${location}/${member}`,
    message: `${member} was present but was not a string; no coercion was applied`,
  });
  return null;
}

function addLocalDiagnostic(
  diagnostics: DirectSwaggerDiagnostic[],
  selectedLimits: Limits,
  diagnostic: DirectSwaggerDiagnostic,
): void {
  if (diagnostics.length >= selectedLimits.maxDiagnostics) {
    throw new Error(
      `DIRECT_SWAGGER_DIAGNOSTIC_BUDGET_EXCEEDED:${selectedLimits.maxDiagnostics}`,
    );
  }
  diagnostics.push(diagnostic);
}

function addOutputDiagnostic(
  diagnostics: DirectSwaggerDiagnostic[],
  selectedLimits: Limits,
  budget: ExtractionBudgetState,
  diagnostic: DirectSwaggerDiagnostic,
): void {
  budget.diagnostics += 1;
  if (budget.diagnostics > selectedLimits.maxDiagnostics) {
    throw new Error(
      `DIRECT_SWAGGER_DIAGNOSTIC_BUDGET_EXCEEDED:${selectedLimits.maxDiagnostics}`,
    );
  }
  diagnostics.push(diagnostic);
}

function addOutputReference(
  result: DirectSwaggerPreservedReference[],
  selectedLimits: Limits,
  budget: ExtractionBudgetState,
  reference: DirectSwaggerPreservedReference,
): void {
  budget.references += 1;
  if (budget.references > selectedLimits.maxPreservedReferences) {
    throw new Error(
      `DIRECT_SWAGGER_REFERENCE_BUDGET_EXCEEDED:${selectedLimits.maxPreservedReferences}`,
    );
  }
  result.push(reference);
}

function referenceKind(value: unknown): DirectSwaggerReferenceKind {
  if (typeof value !== "string" || value.length === 0) return "INVALID";
  return value.startsWith("#/") ? "LOCAL" : "EXTERNAL";
}

function collectReferences(
  value: unknown,
  location: string,
  result: DirectSwaggerPreservedReference[],
  selectedLimits: Limits,
  budget: ExtractionBudgetState,
): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      collectReferences(
        value[index],
        `${location}/${index}`,
        result,
        selectedLimits,
        budget,
      );
    }
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const childLocation = `${location}/${jsonLocationSegment(key)}`;
    if (key === "$ref") {
      addOutputReference(result, selectedLimits, budget, {
        location: childLocation,
        reference: typeof child === "string" ? child : null,
        kind: referenceKind(child),
      });
    }
    collectReferences(child, childLocation, result, selectedLimits, budget);
  }
}

function specVersion(document: Record<string, unknown>): DirectSwaggerSpecVersion {
  if (document.swagger === "2.0") return "SWAGGER_2";
  if (typeof document.openapi === "string" && /^3(?:\.|$)/u.test(document.openapi)) {
    return "OPENAPI_3";
  }
  throw new Error("DIRECT_SWAGGER_UNSUPPORTED_SPEC_VERSION");
}

function normalizationError(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("normalizationError must be a non-empty string when supplied");
  }
  if (Buffer.byteLength(value) > 16 * 1024) {
    throw new Error("DIRECT_SWAGGER_NORMALIZATION_ERROR_TOO_LARGE");
  }
  return value;
}

/**
 * Enumerates only operations directly present under `paths`. It deliberately
 * does not dereference any `$ref`; raw operation members and reference
 * locations are retained as evidence for a failed strict normalization pass.
 */
export function extractDirectSwaggerOperations(
  input: unknown,
  options: DirectSwaggerExtractionOptions = {},
): DirectSwaggerExtractionResult {
  const selectedLimits = limits(options);
  const document = strictRecord(input, "swagger/openapi document");
  const version = specVersion(document);
  const canonicalSha256 = canonicalDocumentSha256(document, selectedLimits);

  let documentSha256 = canonicalSha256;
  let hashBasis:
    | "SOURCE_BYTES"
    | "DECODED_TEXT_UTF8"
    | "CANONICAL_JSON" = "CANONICAL_JSON";
  if (options.documentSource !== undefined) {
    const decodedText = typeof options.documentSource === "string";
    const sourceBytes =
      typeof options.documentSource === "string"
        ? Buffer.from(options.documentSource, "utf8")
        : Buffer.from(options.documentSource);
    if (sourceBytes.byteLength > selectedLimits.maxDocumentBytes) {
      throw new Error(
        `DIRECT_SWAGGER_DOCUMENT_SOURCE_BYTE_BUDGET_EXCEEDED:${selectedLimits.maxDocumentBytes}`,
      );
    }
    documentSha256 = createHash("sha256").update(sourceBytes).digest("hex");
    // A string has already passed through the HTTP decoder; hashing its UTF-8
    // encoding is exact for the collector's decoded text, not for arbitrary
    // original wire bytes. Uint8Array callers can still assert SOURCE_BYTES.
    hashBasis = decodedText ? "DECODED_TEXT_UTF8" : "SOURCE_BYTES";
  }

  const paths = strictRecord(document.paths, "swagger/openapi paths");
  const pathEntries = Object.entries(paths).sort(([left], [right]) =>
    compareText(left, right),
  );
  if (pathEntries.length > selectedLimits.maxPaths) {
    throw new Error(`DIRECT_SWAGGER_PATH_BUDGET_EXCEEDED:${selectedLimits.maxPaths}`);
  }

  const suppliedNormalizationError = normalizationError(options.normalizationError);
  const budget: ExtractionBudgetState = {
    references: 0,
    diagnostics: 0,
    outputNodes: 0,
    outputBytes: 0,
  };
  const documentDiagnostics: DirectSwaggerDiagnostic[] = [];
  const operations: DirectSwaggerOperationObservation[] = [];
  const allowedPathMembers =
    version === "SWAGGER_2" ? SWAGGER_2_PATH_MEMBERS : OPENAPI_3_PATH_MEMBERS;

  for (const [path, rawPathItem] of pathEntries) {
    if (!path.startsWith("/")) {
      throw new Error(`DIRECT_SWAGGER_PATH_MUST_START_WITH_SLASH:${path}`);
    }
    const pathLocation = `#/paths/${jsonLocationSegment(path)}`;
    const pathItem = strictRecord(rawPathItem, `path item ${pathLocation}`);
    const pathDiagnostics: DirectSwaggerDiagnostic[] = [];
    if (Object.hasOwn(pathItem, "$ref")) {
      const reference = pathItem.$ref;
      addLocalDiagnostic(pathDiagnostics, selectedLimits, {
        code: "PATH_ITEM_REF_NOT_RESOLVED",
        location: `${pathLocation}/$ref`,
        message: "Path-item $ref was retained but was not resolved",
        ...(typeof reference === "string" ? { reference } : {}),
      });
    }

    for (const key of Object.keys(pathItem)) {
      if (
        !HTTP_METHODS.has(key) &&
        !allowedPathMembers.has(key) &&
        !key.startsWith("x-")
      ) {
        addLocalDiagnostic(pathDiagnostics, selectedLimits, {
          code: "NON_CANONICAL_PATH_ITEM_MEMBER",
          location: `${pathLocation}/${jsonLocationSegment(key)}`,
          message: `Unrecognized path-item member ${JSON.stringify(key)} was not treated as an HTTP operation`,
        });
      }
    }

    const pathItemParameters = Object.hasOwn(pathItem, "parameters")
      ? cloneJsonValue(pathItem.parameters)
      : null;
    for (const method of HTTP_METHODS) {
      if (!Object.hasOwn(pathItem, method)) continue;
      if (operations.length >= selectedLimits.maxOperations) {
        throw new Error(
          `DIRECT_SWAGGER_OPERATION_BUDGET_EXCEEDED:${selectedLimits.maxOperations}`,
        );
      }
      const operationLocation = `${pathLocation}/${method}`;
      const operation = strictRecord(
        pathItem[method],
        `operation ${operationLocation}`,
      );
      const operationDiagnostics: DirectSwaggerDiagnostic[] = [];
      for (const diagnostic of pathDiagnostics) {
        addOutputDiagnostic(
          operationDiagnostics,
          selectedLimits,
          budget,
          { ...diagnostic },
        );
      }
      if (Object.hasOwn(operation, "$ref")) {
        const reference = operation.$ref;
        addOutputDiagnostic(operationDiagnostics, selectedLimits, budget, {
          code: "OPERATION_REF_NOT_RESOLVED",
          location: `${operationLocation}/$ref`,
          message: "Operation $ref was retained but was not resolved",
          ...(typeof reference === "string" ? { reference } : {}),
        });
      }

      if (
        Object.hasOwn(operation, "parameters") &&
        !Array.isArray(operation.parameters)
      ) {
        addOutputDiagnostic(operationDiagnostics, selectedLimits, budget, {
          code: "MALFORMED_OPERATION_PARAMETERS",
          location: `${operationLocation}/parameters`,
          message: "parameters was retained but was not an array",
        });
      }
      if (
        Object.hasOwn(operation, "requestBody") &&
        !isRecord(operation.requestBody)
      ) {
        addOutputDiagnostic(operationDiagnostics, selectedLimits, budget, {
          code: "MALFORMED_OPERATION_REQUEST_BODY",
          location: `${operationLocation}/requestBody`,
          message: "requestBody was retained but was not an object",
        });
      }
      if (
        Object.hasOwn(operation, "responses") &&
        !isRecord(operation.responses)
      ) {
        addOutputDiagnostic(operationDiagnostics, selectedLimits, budget, {
          code: "MALFORMED_OPERATION_RESPONSES",
          location: `${operationLocation}/responses`,
          message: "responses was retained but was not an object",
        });
      } else if (!Object.hasOwn(operation, "responses")) {
        addOutputDiagnostic(operationDiagnostics, selectedLimits, budget, {
          code: "MISSING_OPERATION_RESPONSES",
          location: `${operationLocation}/responses`,
          message: "responses was absent from the directly declared operation",
        });
      }

      const rawParameters = Object.hasOwn(operation, "parameters")
        ? cloneJsonValue(operation.parameters)
        : null;
      const rawRequestBody = Object.hasOwn(operation, "requestBody")
        ? cloneJsonValue(operation.requestBody)
        : null;
      const rawResponses = Object.hasOwn(operation, "responses")
        ? cloneJsonValue(operation.responses)
        : null;
      const statusCodes = isRecord(operation.responses)
        ? Object.keys(operation.responses).sort(compareText)
        : [];
      const references: DirectSwaggerPreservedReference[] = [];
      collectReferences(
        pathItemParameters,
        `${pathLocation}/parameters`,
        references,
        selectedLimits,
        budget,
      );
      collectReferences(
        rawParameters,
        `${operationLocation}/parameters`,
        references,
        selectedLimits,
        budget,
      );
      collectReferences(
        rawRequestBody,
        `${operationLocation}/requestBody`,
        references,
        selectedLimits,
        budget,
      );
      collectReferences(
        rawResponses,
        `${operationLocation}/responses`,
        references,
        selectedLimits,
        budget,
      );
      if (Object.hasOwn(pathItem, "$ref")) {
        addOutputReference(references, selectedLimits, budget, {
          location: `${pathLocation}/$ref`,
          reference: typeof pathItem.$ref === "string" ? pathItem.$ref : null,
          kind: referenceKind(pathItem.$ref),
        });
      }
      if (Object.hasOwn(operation, "$ref")) {
        addOutputReference(references, selectedLimits, budget, {
          location: `${operationLocation}/$ref`,
          reference: typeof operation.$ref === "string" ? operation.$ref : null,
          kind: referenceKind(operation.$ref),
        });
      }

      const operationId = optionalText(
        operation.operationId,
        "operationId",
        operationLocation,
        operationDiagnostics,
        selectedLimits,
        budget,
      );
      const summary = optionalText(
        operation.summary,
        "summary",
        operationLocation,
        operationDiagnostics,
        selectedLimits,
        budget,
      );
      const description = optionalText(
        operation.description,
        "description",
        operationLocation,
        operationDiagnostics,
        selectedLimits,
        budget,
      );
      const partialComplete =
        suppliedNormalizationError === null && operationDiagnostics.length === 0;
      const observation: DirectSwaggerOperationObservation = {
        spec_version: version,
        method: method.toUpperCase(),
        path,
        operation_id: operationId,
        summary,
        description,
        path_item_parameters_raw: pathItemParameters,
        parameters_raw: rawParameters,
        request_body_raw: rawRequestBody,
        responses_raw: rawResponses,
        response_status_codes: statusCodes,
        document_sha256: documentSha256,
        document_hash_basis: hashBasis,
        partial_complete: partialComplete,
        normalization_error: suppliedNormalizationError,
        diagnostics: operationDiagnostics,
        preserved_references: references,
      };
      if (operations.length > 0) {
        accountOutputBytes(budget, selectedLimits, ",");
      }
      accountJsonOutput(
        observation,
        budget,
        selectedLimits,
        `#/operations/${operations.length}`,
      );
      operations.push(observation);
    }
    for (const diagnostic of pathDiagnostics) {
      addOutputDiagnostic(
        documentDiagnostics,
        selectedLimits,
        budget,
        { ...diagnostic },
      );
    }
  }

  const result: DirectSwaggerExtractionResult = {
    spec_version: version,
    document_sha256: documentSha256,
    document_hash_basis: hashBasis,
    partial_complete:
      suppliedNormalizationError === null &&
      documentDiagnostics.length === 0 &&
      operations.every((operation) => operation.partial_complete),
    normalization_error: suppliedNormalizationError,
    operations,
    diagnostics: documentDiagnostics,
  };
  accountJsonOutput(
    { ...result, operations: [] },
    budget,
    selectedLimits,
    "#",
  );
  return result;
}
