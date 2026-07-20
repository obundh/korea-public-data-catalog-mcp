import assert from "node:assert/strict";
import { exec } from "node:child_process";
import { access, readFile, readdir, stat } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const execAsync = promisify(exec);
const root = resolve(import.meta.dirname, "..");
const publicDist = resolve(root, "dist");
const maximumPublicPackageBytes = 10 * 1024 * 1024;
const expectedPublicTools = [
  "check_combination_feasibility",
  "design_public_data_product",
  "get_inventory_coverage_status",
  "get_public_dataset_details",
  "list_public_data_sources",
  "recommend_data_combination",
  "search_public_datasets",
];
const expectedPublicModules = [
  "beta-preview-inventory",
  "http-index",
  "http-server",
  "index",
  "legal-compliance",
  "legal-release-runtime",
  "public-catalog-inventory",
  "public-data-inventory",
  "public-data-tools",
  "server",
];

interface PackageManifest {
  private?: unknown;
  license?: unknown;
  bin?: Record<string, string>;
  files?: string[];
  scripts?: Record<string, string>;
}

interface PackReport {
  size: number;
  unpackedSize: number;
  entryCount: number;
  files: Array<{ path: string; size: number }>;
}

async function filesBelow(directory: string): Promise<string[]> {
  const result: string[] = [];
  const visit = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = resolve(current, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) result.push(path);
      else throw new Error(`Unexpected public build entry: ${path}`);
    }
  };
  await visit(directory);
  return result.sort();
}

test("public build contains only the static catalog MCP", async () => {
  await Promise.all([
    access(resolve(publicDist, "http-index.js")),
    access(resolve(publicDist, "index.js")),
    access(resolve(publicDist, "server.js")),
  ]);
  await Promise.all([
    assert.rejects(() => access(resolve(publicDist, "source-mcp")), {
      code: "ENOENT",
    }),
    assert.rejects(() => access(resolve(publicDist, "data/catalog.json")), {
      code: "ENOENT",
    }),
  ]);

  const files = await filesBelow(publicDist);
  const relativeFiles = files.map((path) => relative(publicDist, path).replaceAll("\\", "/"));
  assert.deepEqual(
    relativeFiles.filter((path) => path.endsWith(".js")),
    expectedPublicModules.map((name) => `${name}.js`),
  );
  assert.equal(relativeFiles.some((path) => path.startsWith("source-mcp/")), false);
  assert.equal(relativeFiles.some((path) => path.startsWith("data/")), false);
  assert.equal(relativeFiles.some((path) => path.endsWith(".jsonl")), false);

  let totalBytes = 0;
  const javascript: string[] = [];
  for (const path of files) {
    totalBytes += (await stat(path)).size;
    if (path.endsWith(".js")) javascript.push(await readFile(path, "utf8"));
  }
  assert.ok(
    totalBytes < maximumPublicPackageBytes,
    `public dist unexpectedly grew to ${totalBytes} bytes`,
  );
  assert.doesNotMatch(javascript.join("\n"), /registerTool\(\s*["']call_api["']/u);
});

test("package manifest exposes one public bin and keeps all source MCP commands legacy-only", async () => {
  const manifest = JSON.parse(
    await readFile(resolve(root, "package.json"), "utf8"),
  ) as PackageManifest;
  assert.equal(manifest.private, true);
  assert.equal(manifest.license, "MIT");
  assert.deepEqual(manifest.bin, {
    "korea-public-data-catalog-mcp": "dist/index.js",
  });
  assert.ok(manifest.files?.includes("dist/*.js"));
  assert.ok(manifest.files?.includes("LICENSE"));
  assert.ok(manifest.files?.includes("docs/BEGINNER-GUIDE.md"));
  assert.ok(
    manifest.files?.includes(
      "catalog/data-go-kr-public-catalog-2026-06-30.json.gz",
    ),
  );
  assert.equal(manifest.files?.includes("dist"), false);
  assert.equal(manifest.files?.some((path) => path.startsWith("dist/data/")), false);
  assert.equal(manifest.files?.some((path) => path.includes("source-mcp")), false);
  assert.doesNotMatch(manifest.scripts?.build ?? "", /copy-source-mcp-assets/u);
  assert.match(manifest.scripts?.["legacy:source:build"] ?? "", /dist-legacy/u);
  assert.match(manifest.scripts?.["legacy:source:test"] ?? "", /source-mcp/u);
  assert.doesNotMatch(manifest.scripts?.prepack ?? "", /legacy:|source:test/u);
  assert.equal(manifest.scripts?.prepublishOnly, "node scripts/block-publication.mjs");
  for (const name of Object.keys(manifest.scripts ?? {})) {
    assert.equal(/^source:/u.test(name), false, `${name} must be explicitly legacy-prefixed`);
  }
});

test("npm pack dry-run excludes legacy source MCP code, catalogs, and inventory artifacts", async () => {
  const { stdout } = await execAsync(
    "npm pack --dry-run --json --ignore-scripts",
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    },
  );
  const reports = JSON.parse(stdout.trim()) as PackReport[];
  assert.equal(reports.length, 1);
  const report = reports[0]!;
  const paths = report.files.map((file) => file.path.replaceAll("\\", "/"));
  for (const expected of [
    "dist/http-index.js",
    "dist/index.js",
    "dist/server.js",
    "CHANGELOG.md",
    "LEGAL-SAFETY.md",
    "NOTICE.md",
    "PRIVACY.md",
    "README.md",
    "TAKEDOWN.md",
    "LICENSE",
    "SECURITY.md",
    "docs/BEGINNER-GUIDE.md",
    "docs/CLAUDE-SETUP.md",
    "docs/REMOTE-DEPLOYMENT.md",
    "docs/PROMPT-EXAMPLES.md",
    "docs/IMAGE-ASSET.md",
    "docs/assets/korea-public-data-mcp-flow-v2.png",
    "catalog/data-go-kr-public-catalog-2026-06-30.json.gz",
    "catalog/data-go-kr-public-catalog-2026-06-30.manifest.json",
  ]) {
    assert.ok(paths.includes(expected), `missing public package file ${expected}`);
  }
  assert.equal(paths.includes("dist/data/catalog.json"), false);
  for (const path of paths) {
    assert.equal(path.startsWith("dist/source-mcp/"), false, path);
    assert.equal(path.startsWith("src/source-mcp/"), false, path);
    assert.equal(path.startsWith("inventory/"), false, path);
    assert.equal(path.includes("/raw/"), false, path);
    assert.equal(path.endsWith(".jsonl"), false, path);
  }
  assert.equal(paths.includes("dist/source-mcp/index.js"), false);
  assert.ok(
    report.unpackedSize < maximumPublicPackageBytes,
    `public package unexpectedly grew to ${report.unpackedSize} bytes`,
  );
  assert.equal(report.entryCount, report.files.length);
});

test("public package entrypoint exposes exactly the seven static metadata tools", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(publicDist, "index.js")],
    cwd: root,
    env: {},
    stderr: "pipe",
  });
  const client = new Client({
    name: "public-package-boundary-test",
    version: "0.2.0-beta.1",
  });

  await client.connect(transport);
  try {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      expectedPublicTools,
    );
    assert.equal(tools.tools.some((tool) => tool.name === "call_api"), false);
    const coverage = await client.callTool({
      name: "get_inventory_coverage_status",
      arguments: {},
    });
    assert.equal(coverage.isError, undefined);
    const value = coverage.structuredContent as {
      available: boolean;
      release_channel: string;
      record_count: number;
      is_national_total: boolean;
    };
    assert.equal(value.available, true);
    assert.equal(value.release_channel, "PUBLIC_CATALOG_BETA");
    assert.equal(value.record_count, 96_056);
    assert.equal(value.is_national_total, false);
  } finally {
    await client.close();
  }
});
