import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { createGunzip } from "node:zlib";

import {
  assertDataOneWindowLatestRunOrder,
  generateDataOneWindowSourceContracts,
} from "../scripts/inventory/export-data-one-window-source-contracts.js";
import { repositoryRoot } from "../scripts/inventory/db.js";

const runtimeSealPath = resolve(
  repositoryRoot,
  "src/source-mcp/generated/data-one-window-runtime-seal.json",
);
const runtimeAssetPath = resolve(
  repositoryRoot,
  "src/source-mcp/assets/catalogs/data-one-window.jsonl",
);
const evidencePath = resolve(
  repositoryRoot,
  "inventory/exports/data-one-window-evidence-8e1efe81c0719b48e3196bb9e12fccef8496b73994d176d3662e90696ac78534.jsonl.gz",
);

function fileSha256(path: string): string {
  const hash = createHash("sha256");
  const descriptor = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    while (true) {
      const bytesRead = readSync(
        descriptor,
        buffer,
        0,
        buffer.byteLength,
        null,
      );
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(descriptor);
  }
  return hash.digest("hex");
}

async function streamEvidence(): Promise<{
  raw_sha256: string;
  raw_byte_length: number;
  line_count: number;
  final_lf: boolean;
  header: Record<string, any>;
}> {
  const hash = createHash("sha256");
  let rawByteLength = 0;
  let lineCount = 0;
  let lastByte = -1;
  let headerBytes = Buffer.alloc(0);
  let headerComplete = false;
  const gunzip = createReadStream(evidencePath).pipe(createGunzip());
  for await (const rawChunk of gunzip) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    hash.update(chunk);
    rawByteLength += chunk.byteLength;
    for (const byte of chunk) {
      if (byte === 0x0a) lineCount += 1;
    }
    lastByte = chunk[chunk.byteLength - 1] ?? lastByte;
    if (!headerComplete) {
      const newline = chunk.indexOf(0x0a);
      if (newline >= 0) {
        headerBytes = Buffer.concat([headerBytes, chunk.subarray(0, newline)]);
        headerComplete = true;
      } else {
        headerBytes = Buffer.concat([headerBytes, chunk]);
      }
      assert.ok(headerBytes.byteLength < 64 * 1024);
    }
  }
  assert.equal(headerComplete, true);
  return {
    raw_sha256: hash.digest("hex"),
    raw_byte_length: rawByteLength,
    line_count: lineCount,
    final_lf: lastByte === 0x0a,
    header: JSON.parse(headerBytes.toString("utf8")) as Record<string, any>,
  };
}

test("Data One-window seal, compact runtime, and content-addressed full evidence are byte exact", async () => {
  assert.equal(
    fileSha256(runtimeSealPath),
    "ce5b0ca234c7a1fb0e3d0ffecd59db26a8debf03784746ee2fbf3a39ad6b82fd",
  );
  assert.equal(statSync(runtimeSealPath).size, 5_818);
  assert.equal(
    fileSha256(runtimeAssetPath),
    "3675a7c588e7dc8ec9d2243627c6d5e18f5df0de36f03cf32302b4d5ebbb9b6f",
  );
  assert.equal(statSync(runtimeAssetPath).size, 138_586_813);
  assert.ok(statSync(runtimeAssetPath).size < 150_000_000);
  assert.equal(
    fileSha256(evidencePath),
    "8e1efe81c0719b48e3196bb9e12fccef8496b73994d176d3662e90696ac78534",
  );
  assert.equal(statSync(evidencePath).size, 49_774_411);

  const streamed = await streamEvidence();
  assert.deepEqual(
    {
      raw_sha256: streamed.raw_sha256,
      raw_byte_length: streamed.raw_byte_length,
      line_count: streamed.line_count,
      final_lf: streamed.final_lf,
    },
    {
      raw_sha256:
        "57ee0fd6654a0c5d22bd92194c200293e64dff7f300b2c7f61090f40d10c3a04",
      raw_byte_length: 338_772_358,
      line_count: 133_340,
      final_lf: true,
    },
  );
  assert.equal(
    streamed.header.schema_version,
    "data-one-window-content-evidence-header-v1",
  );
  assert.equal(streamed.header.official_source_id, "data-one-window");
  assert.equal(
    streamed.header.provenance.snapshot_run_id,
    "data-one-window-catalog-20260718172228821",
  );
  assert.equal(streamed.header.counts.datasets, 133_339);
  assert.deepEqual(streamed.header.operations, []);
  assert.deepEqual(streamed.header.credentials, []);
});

test("Data One-window runtime imports only the small seal and streams without catalog arrays or maps", () => {
  const manifestSource = readFileSync(
    resolve(repositoryRoot, "src/source-mcp/manifests/data-one-window.ts"),
    "utf8",
  );
  const adapterSource = readFileSync(
    resolve(repositoryRoot, "src/source-mcp/adapters/data-one-window.ts"),
    "utf8",
  );
  assert.match(manifestSource, /data-one-window-runtime-seal\.json/u);
  assert.equal(manifestSource.includes("data-one-window-evidence-"), true);
  assert.equal(adapterSource.includes("inventory/exports"), false);
  assert.equal(adapterSource.includes("readFileSync"), false);
  assert.equal(adapterSource.includes("new Map("), false);
  assert.equal(adapterSource.includes("scanSealedJsonl"), true);
  assert.equal(adapterSource.includes("data-one-window.jsonl"), true);
});

test("Data One-window fresh import stays small and three complete scans stay bounded", () => {
  const script = `
    import { performance } from 'node:perf_hooks';
    global.gc();
    const beforeImport = process.memoryUsage();
    const { dataOneWindowAdapter } = await import('./src/source-mcp/adapters/data-one-window.ts');
    const { dataOneWindowManifest } = await import('./src/source-mcp/manifests/data-one-window.ts');
    global.gc();
    const afterImport = process.memoryUsage();
    let peakHeap = afterImport.heapUsed;
    let peakRss = afterImport.rss;
    const sampler = setInterval(() => {
      const usage = process.memoryUsage();
      peakHeap = Math.max(peakHeap, usage.heapUsed);
      peakRss = Math.max(peakRss, usage.rss);
    }, 5);
    const context = {
      manifest: dataOneWindowManifest,
      env: {},
      async callOperation() { throw new Error('network forbidden'); }
    };
    const times = [];
    const matched = [];
    for (const query of [undefined, 'PUBLIC', '100143788']) {
      const started = performance.now();
      const result = await dataOneWindowAdapter.searchDatasets(
        { query, cursor: 0, limit: 1, includePackages: false },
        context,
      );
      times.push(performance.now() - started);
      matched.push(result.matched_total);
    }
    clearInterval(sampler);
    global.gc();
    const afterScans = process.memoryUsage();
    process.stdout.write(JSON.stringify({
      import_heap_delta: afterImport.heapUsed - beforeImport.heapUsed,
      import_rss_delta: afterImport.rss - beforeImport.rss,
      scan_peak_heap_delta: peakHeap - afterImport.heapUsed,
      scan_peak_rss_delta: peakRss - afterImport.rss,
      retained_heap_delta: afterScans.heapUsed - afterImport.heapUsed,
      retained_rss_delta: afterScans.rss - afterImport.rss,
      scan_ms: times,
      matched,
    }));
  `;
  const measured = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--expose-gc",
        "--disable-warning=ExperimentalWarning",
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        script,
      ],
      { cwd: repositoryRoot, encoding: "utf8", timeout: 120_000 },
    ),
  ) as {
    import_heap_delta: number;
    import_rss_delta: number;
    scan_peak_heap_delta: number;
    scan_peak_rss_delta: number;
    retained_heap_delta: number;
    retained_rss_delta: number;
    scan_ms: number[];
    matched: number[];
  };
  console.log(`Data One-window perf ${JSON.stringify(measured)}`);
  assert.ok(measured.import_heap_delta < 24 * 1024 * 1024, JSON.stringify(measured));
  assert.ok(measured.import_rss_delta < 64 * 1024 * 1024, JSON.stringify(measured));
  assert.ok(
    measured.scan_peak_heap_delta < 64 * 1024 * 1024,
    JSON.stringify(measured),
  );
  assert.ok(
    measured.scan_peak_rss_delta < 128 * 1024 * 1024,
    JSON.stringify(measured),
  );
  assert.ok(
    measured.scan_ms.every((milliseconds) => milliseconds < 20_000),
    JSON.stringify(measured),
  );
  assert.deepEqual(measured.matched, [133_339, 109_299, 1]);
});

test("Data One-window latest-run drift guard rejects a newer mutable run", () => {
  const stable = [
    { run_id: "data-one-window-catalog-20260718172228821" },
    { run_id: "data-one-window-catalog-20260718171908936" },
    { run_id: "data-one-window-catalog-20260718171542444" },
    { run_id: "data-one-window-catalog-20260718162258927" },
    { run_id: "data-one-window-catalog-20260718161955001" },
    { run_id: "data-one-window-catalog-20260718161600510" },
  ];
  assert.doesNotThrow(() => assertDataOneWindowLatestRunOrder(stable));
  assert.throws(
    () =>
      assertDataOneWindowLatestRunOrder([
        { run_id: "data-one-window-catalog-future-mutable-run" },
        ...stable,
      ]),
    /latest FULL snapshot run drifted/u,
  );
});

test("Data One-window exporter is byte deterministic across two full evidence/runtime loops", async () => {
  const temporaryDirectory = mkdtempSync(
    resolve(tmpdir(), "data-one-window-source-contracts-"),
  );
  const evidenceDirectory = resolve(temporaryDirectory, "evidence");
  const sealPath = resolve(temporaryDirectory, "runtime-seal.json");
  const assetPath = resolve(temporaryDirectory, "runtime.jsonl");
  try {
    const first = await generateDataOneWindowSourceContracts({
      evidenceDirectory,
      runtimeSealPath: sealPath,
      runtimeAssetPath: assetPath,
    });
    const firstHashes = [first.evidence_path, sealPath, assetPath].map(fileSha256);
    const second = await generateDataOneWindowSourceContracts({
      evidenceDirectory,
      runtimeSealPath: sealPath,
      runtimeAssetPath: assetPath,
    });
    const secondHashes = [second.evidence_path, sealPath, assetPath].map(fileSha256);
    assert.deepEqual(second, first);
    assert.deepEqual(secondHashes, firstHashes);
    assert.equal(
      secondHashes[0],
      "8e1efe81c0719b48e3196bb9e12fccef8496b73994d176d3662e90696ac78534",
    );
    assert.match(secondHashes[1] ?? "", /^[0-9a-f]{64}$/u);
    assert.equal(
      secondHashes[2],
      "3675a7c588e7dc8ec9d2243627c6d5e18f5df0de36f03cf32302b4d5ebbb9b6f",
    );
    const temporarySeal = JSON.parse(readFileSync(sealPath, "utf8")) as Record<
      string,
      any
    >;
    assert.equal(
      temporarySeal.content_addressed_evidence.gzip_sha256,
      "8e1efe81c0719b48e3196bb9e12fccef8496b73994d176d3662e90696ac78534",
    );
    assert.equal(
      temporarySeal.content_addressed_evidence.raw_sha256,
      "57ee0fd6654a0c5d22bd92194c200293e64dff7f300b2c7f61090f40d10c3a04",
    );
    assert.equal(
      temporarySeal.projection.sha256,
      "3675a7c588e7dc8ec9d2243627c6d5e18f5df0de36f03cf32302b4d5ebbb9b6f",
    );
    assert.equal(statSync(assetPath).size, statSync(runtimeAssetPath).size);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});
