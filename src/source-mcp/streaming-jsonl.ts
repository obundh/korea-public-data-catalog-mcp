import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { fileURLToPath } from "node:url";

import { SourceMcpError } from "./error.js";

export interface StreamableJsonlProjectionSeal {
  format: "JSONL";
  schema_version: string;
  relative_asset_path: string;
  sha256: string;
  byte_length: number;
  line_count: number;
  max_line_bytes: number;
}

export interface StreamableJsonlScanResult {
  sha256: string;
  byte_length: number;
  line_count: number;
}

function invalidAsset(message: string): SourceMcpError {
  return new SourceMcpError("UPSTREAM_RESPONSE_INVALID", message);
}

function validateSeal(seal: StreamableJsonlProjectionSeal): void {
  if (
    seal.format !== "JSONL" ||
    seal.schema_version.trim() === "" ||
    !/^assets\/[A-Za-z0-9._/-]+\.jsonl$/u.test(
      seal.relative_asset_path,
    ) ||
    seal.relative_asset_path.includes("..") ||
    !/^[0-9a-f]{64}$/u.test(seal.sha256) ||
    !Number.isSafeInteger(seal.byte_length) ||
    seal.byte_length < 1 ||
    !Number.isSafeInteger(seal.line_count) ||
    seal.line_count < 1 ||
    !Number.isSafeInteger(seal.max_line_bytes) ||
    seal.max_line_bytes < 2 ||
    seal.max_line_bytes > 4 * 1024 * 1024
  ) {
    throw invalidAsset("The static catalog JSONL seal is invalid.");
  }
}

/**
 * Scans one hash-sealed JSONL asset without retaining the catalog. The caller's
 * visitor may keep a bounded result page or one detail row, but this helper
 * never caches lines or parsed records. Results are returned only after the
 * exact byte hash, byte count, line count, final LF, and per-line bound pass.
 */
export async function scanSealedJsonl<T>(
  assetUrl: URL,
  seal: StreamableJsonlProjectionSeal,
  visit: (record: T, zeroBasedLine: number) => void,
): Promise<StreamableJsonlScanResult> {
  validateSeal(seal);
  if (assetUrl.protocol !== "file:") {
    throw invalidAsset("The static catalog asset must be a local file URL.");
  }
  const path = fileURLToPath(assetUrl);
  const hash = createHash("sha256");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let byteLength = 0;
  let lineCount = 0;
  let pending = Buffer.alloc(0);
  try {
    const stream = createReadStream(path, { highWaterMark: 64 * 1024 });
    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(rawChunk);
      byteLength += chunk.byteLength;
      if (byteLength > seal.byte_length) {
        throw invalidAsset(
          `Static catalog asset exceeds sealed byte length ${seal.byte_length}.`,
        );
      }
      hash.update(chunk);
      const combined =
        pending.byteLength === 0 ? chunk : Buffer.concat([pending, chunk]);
      let start = 0;
      while (true) {
        const newline = combined.indexOf(0x0a, start);
        if (newline < 0) break;
        const line = combined.subarray(start, newline);
        if (
          line.byteLength === 0 ||
          line.byteLength > seal.max_line_bytes ||
          lineCount >= seal.line_count
        ) {
          throw invalidAsset(
            `Static catalog JSONL line ${lineCount + 1} violates its seal.`,
          );
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(decoder.decode(line));
        } catch (error) {
          throw invalidAsset(
            `Static catalog JSONL line ${lineCount + 1} is not valid UTF-8 JSON: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        visit(parsed as T, lineCount);
        lineCount += 1;
        start = newline + 1;
      }
      pending = Buffer.from(combined.subarray(start));
      if (pending.byteLength > seal.max_line_bytes) {
        throw invalidAsset(
          `Static catalog JSONL line ${lineCount + 1} exceeds ${seal.max_line_bytes} bytes.`,
        );
      }
    }
  } catch (error) {
    if (error instanceof SourceMcpError) throw error;
    throw invalidAsset(
      `Static catalog asset could not be scanned: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (pending.byteLength !== 0) {
    throw invalidAsset("Static catalog JSONL asset must end with a final LF.");
  }
  const digest = hash.digest("hex");
  if (
    byteLength !== seal.byte_length ||
    lineCount !== seal.line_count ||
    digest !== seal.sha256
  ) {
    throw invalidAsset(
      "Static catalog JSONL byte, line, or SHA-256 seal did not match.",
    );
  }
  return { sha256: digest, byte_length: byteLength, line_count: lineCount };
}
