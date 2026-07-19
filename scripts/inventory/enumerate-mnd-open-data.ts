import {
  buildMndInventoryRecords,
  collectMndOpenDataCatalog,
} from "./mnd-open-data-collector-lib.js";

function parseConcurrency(args: readonly string[]): number {
  const option = args.find((value) => value.startsWith("--concurrency="));
  if (option === undefined) return 4;
  const value = Number(option.slice("--concurrency=".length));
  if (!Number.isSafeInteger(value) || value < 1 || value > 8) {
    throw new Error("--concurrency must be an integer from 1 to 8");
  }
  return value;
}

if (process.argv.slice(2).some((value) => !/^--concurrency=\d+$/u.test(value))) {
  throw new Error("usage: enumerate-mnd-open-data.ts [--concurrency=1..8]");
}

const catalog = await collectMndOpenDataCatalog({
  concurrency: parseConcurrency(process.argv.slice(2)),
});
const records = buildMndInventoryRecords(catalog);

process.stdout.write(
  `${JSON.stringify(
    {
      source_id: "mnd-open-data",
      mode: "read-only-dry-run",
      operating_registry_written: false,
      database_written: false,
      snapshot_written: false,
      complete: catalog.audit.complete,
      counts: {
        datasets: catalog.datasets.length,
        apis: catalog.apiDetails.length,
        data_go_aliases: catalog.aliases.length,
        data_go_api_aliases: catalog.audit.coverage.dataGoApiAliases,
        current_data_go_api_aliases:
          catalog.audit.coverage.currentDataGoApiAliases,
        direct_only_apis: catalog.audit.coverage.directOnlyApis,
        minimum_direct_only_apis_from_alias_evidence:
          catalog.audit.coverage.minimumDirectOnlyApisFromAliasEvidence,
        documents: catalog.documents.length,
        inventory_records: records.length,
        actual_value_api_calls: 0,
      },
      observed_contract: catalog.audit.observedContract,
      collection_policy: catalog.collectionPolicy,
      record_counts: Object.fromEntries(
        [
          "MND_OPEN_DATA_DATASET",
          "MND_OPEN_DATA_API",
          "MND_OPEN_DATA_DATA_GO_ALIAS",
        ].map((recordType) => [
          recordType,
          records.filter((record) => record.recordType === recordType).length,
        ]),
      ),
    },
    null,
    2,
  )}\n`,
);
