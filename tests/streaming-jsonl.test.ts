import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import {
  scanSealedJsonl,
  type StreamableJsonlProjectionSeal,
} from "../src/source-mcp/streaming-jsonl.js";

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function seal(
  bytes: Uint8Array,
  overrides: Partial<StreamableJsonlProjectionSeal> = {},
): StreamableJsonlProjectionSeal {
  const lineCount = [...bytes].filter((byte) => byte === 0x0a).length;
  return {
    format: "JSONL",
    schema_version: "test-record-v1",
    relative_asset_path: "assets/catalogs/test.jsonl",
    sha256: sha256(bytes),
    byte_length: bytes.byteLength,
    line_count: lineCount,
    max_line_bytes: 1_024,
    ...overrides,
  };
}

async function withAsset(
  bytes: Uint8Array,
  run: (url: URL, path: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "streaming-jsonl-test-"));
  const path = join(directory, "catalog.jsonl");
  try {
    await writeFile(path, bytes);
    await run(pathToFileURL(path), path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function rejectsInvalidAsset(action: () => Promise<unknown>): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal((error as Error & { code?: string }).code, "UPSTREAM_RESPONSE_INVALID");
    return true;
  });
}

test("sealed JSONL scanner accepts exact bytes and visits every record once", async () => {
  const bytes = Buffer.from('{"id":"a"}\n{"id":"b"}\n', "utf8");
  await withAsset(bytes, async (url) => {
    const visited: unknown[] = [];
    const result = await scanSealedJsonl(url, seal(bytes), (record) => {
      visited.push(record);
    });
    assert.deepEqual(visited, [{ id: "a" }, { id: "b" }]);
    assert.deepEqual(result, {
      sha256: sha256(bytes),
      byte_length: bytes.byteLength,
      line_count: 2,
    });
  });
});

test("scanner fails closed on same-length content tampering", async () => {
  const original = Buffer.from('{"id":"a"}\n', "utf8");
  const tampered = Buffer.from('{"id":"b"}\n', "utf8");
  await withAsset(tampered, async (url) => {
    await rejectsInvalidAsset(() => scanSealedJsonl(url, seal(original), () => {}));
  });
});

test("scanner rejects a truncated asset even when the supplied seal matches its bytes", async () => {
  const bytes = Buffer.from('{"id":"a"}', "utf8");
  await withAsset(bytes, async (url) => {
    await rejectsInvalidAsset(() =>
      scanSealedJsonl(
        url,
        seal(bytes, { line_count: 1 }),
        () => {},
      ),
    );
  });
});

test("scanner rejects invalid UTF-8 and invalid JSON under otherwise exact seals", async () => {
  const invalidUtf8 = Buffer.from([0xff, 0x0a]);
  await withAsset(invalidUtf8, async (url) => {
    await rejectsInvalidAsset(() =>
      scanSealedJsonl(url, seal(invalidUtf8, { max_line_bytes: 2 }), () => {}),
    );
  });

  const invalidJson = Buffer.from("not-json\n", "utf8");
  await withAsset(invalidJson, async (url) => {
    await rejectsInvalidAsset(() =>
      scanSealedJsonl(url, seal(invalidJson), () => {}),
    );
  });
});

test("scanner enforces per-line and total-byte bounds before accepting content", async () => {
  const bytes = Buffer.from('{"long":true}\n', "utf8");
  await withAsset(bytes, async (url) => {
    await rejectsInvalidAsset(() =>
      scanSealedJsonl(url, seal(bytes, { max_line_bytes: 2 }), () => {}),
    );
    await rejectsInvalidAsset(() =>
      scanSealedJsonl(
        url,
        seal(bytes, { byte_length: bytes.byteLength - 1 }),
        () => {},
      ),
    );
  });
});

test("scanner rejects non-file URLs and unsafe or malformed seal paths", async () => {
  const bytes = Buffer.from("{}\n", "utf8");
  await rejectsInvalidAsset(() =>
    scanSealedJsonl(new URL("https://example.com/catalog.jsonl"), seal(bytes), () => {}),
  );

  await withAsset(bytes, async (url, path) => {
    const onDisk = await readFile(path);
    assert.equal(sha256(onDisk), sha256(bytes));
    await rejectsInvalidAsset(() =>
      scanSealedJsonl(
        url,
        seal(bytes, { relative_asset_path: "assets/../secret.jsonl" }),
        () => {},
      ),
    );
    await rejectsInvalidAsset(() =>
      scanSealedJsonl(
        url,
        seal(bytes, { sha256: "not-a-sha" }),
        () => {},
      ),
    );
  });
});
