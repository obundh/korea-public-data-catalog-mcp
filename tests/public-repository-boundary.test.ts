import assert from "node:assert/strict";
import test from "node:test";

import { isForbiddenPublicRepositoryPath } from "../scripts/inventory/public-repository-boundary-lib.js";

test("public repository boundary rejects internal evidence, databases, secrets, and legacy catalogs", () => {
  for (const path of [
    ".env",
    ".env.production",
    "release.pem",
    "inventory/census.sqlite3",
    "inventory/census.sqlite3-wal",
    "inventory/raw/source/page.html",
    "inventory/quarantine/request.json",
    "inventory/evidence/terms.html",
    "inventory/exports/canonical.jsonl",
    "inventory/snapshots/current.json",
    "inventory/legal-releases/current-legal.json",
    "inventory/keyrings/rights-approvers.json",
    "src/source-mcp/assets/catalogs/catalog.jsonl",
    "src/source-mcp/generated/seoul-open-data-catalog.json",
    "dist-legacy/source-mcp/index.js",
  ]) {
    assert.equal(isForbiddenPublicRepositoryPath(path), true, path);
  }
  for (const path of [
    ".env.example",
    "inventory/README.md",
    "inventory/schema.sql",
    "inventory/raw/DO-NOT-PUBLISH.md",
    "src/public-data-inventory.ts",
    "catalog/data-go-kr-public-catalog-2026-06-30.json.gz",
  ]) {
    assert.equal(isForbiddenPublicRepositoryPath(path), false, path);
  }
});
