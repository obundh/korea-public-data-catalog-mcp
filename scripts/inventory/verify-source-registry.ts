import { relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { defaultDatabasePath, repositoryRoot } from "./db.js";
import { inspectEntireSourceRegistry } from "./source-registry-sync-lib.js";

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${name} requires a path`);
  }
  return value;
}

function displayPath(path: string): string {
  const withinRepository = relative(repositoryRoot, path).replaceAll("\\", "/");
  return withinRepository.startsWith("../") ? path : withinRepository;
}

export function main(): void {
  const databasePath = resolve(option("--database") ?? defaultDatabasePath);
  const registryPath = resolve(
    option("--registry") ?? resolve(repositoryRoot, "inventory/source-registry.json"),
  );
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    database.exec("PRAGMA query_only = ON");
    const inspection = inspectEntireSourceRegistry(database, registryPath);
    const drift = inspection.entries
      .filter((entry) => !entry.aligned)
      .map((entry) => ({
        source_id: entry.source_id,
        differing_fields: entry.differing_fields,
        json_row_sha256: entry.json_row_sha256,
        database_row_sha256: entry.database_row_sha256,
        differences: Object.fromEntries(
          entry.differing_fields.map((field) => [
            field,
            {
              json: (entry.json_row as unknown as Record<string, unknown>)[field],
              sqlite: (
                entry.database_row as unknown as Record<string, unknown>
              )[field],
            },
          ]),
        ),
      }));
    const result = {
      version: "source-registry-verification-v1",
      passed: drift.length === 0,
      comparison_policy: {
        fields: "all source registry fields",
        enabled_normalization: "JSON boolean equals SQLite 0/1",
        excluded_database_only_fields: ["last_checked_at"],
      },
      database_path: displayPath(databasePath),
      registry_path: displayPath(registryPath),
      source_count: inspection.source_count,
      registry_sha256: inspection.registry_sha256,
      database_registry_sha256: inspection.database_registry_sha256,
      drift_count: drift.length,
      drift,
    };
    console.log(JSON.stringify(result, null, 2));
    if (!result.passed) process.exitCode = 2;
  } finally {
    database.close();
  }
}

main();
