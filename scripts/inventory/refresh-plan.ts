import type { InventoryRefreshTask } from "./refresh-runner-lib.js";

export interface InventoryRefreshPostStage {
  task_id: string;
  script_path: string;
  timeout_ms: number;
  environment?: NodeJS.ProcessEnv;
}

const both = ["FULL", "INCREMENTAL"] as const;

export const inventoryRefreshTasks: InventoryRefreshTask[] = [
  ["ai-hub", "ai-hub", "scripts/inventory/crawl-ai-hub.ts", 3_600_000],
  ["busan-data", "busan-data", "scripts/inventory/crawl-busan-data.ts", 3_600_000],
  ["data-go-api-contracts", "data-go-kr-api-contracts", "scripts/inventory/crawl-data-go-kr-api-contracts.ts", 21_600_000],
  ["data-go-live", "data-go-kr-live-catalog", "scripts/inventory/crawl-data-go-kr-ui.ts", 3_600_000],
  ["data-go-standard-members", "data-go-kr-standard-members", "scripts/inventory/crawl-data-go-kr-standard-members.ts", 7_200_000],
  ["data-one-window", "data-one-window", "scripts/inventory/crawl-data-one-window.ts", 10_800_000],
  ["ecos", "ecos", "scripts/inventory/crawl-ecos.ts", 3_600_000],
  ["gyeonggi", "gyeonggi-data-dream", "scripts/inventory/crawl-gyeonggi-data-dream.ts", 3_600_000],
  ["kosis", "kosis", "scripts/inventory/crawl-kosis-statistics-list.ts", 3_600_000],
  ["kma-api-hub", "kma-api-hub", "scripts/inventory/crawl-kma-api-hub.ts", 900_000],
  ["law-openapi", "law-openapi", "scripts/inventory/crawl-law-openapi.ts", 3_600_000],
  ["localdata", "localdata", "scripts/inventory/crawl-localdata-manifest.ts", 3_600_000],
  ["open-dart", "open-dart", "scripts/inventory/crawl-open-dart.ts", 3_600_000],
  ["seoul-open-data", "seoul-open-data", "scripts/inventory/crawl-seoul-open-data.ts", 3_600_000],
  ["vworld", "vworld", "scripts/inventory/crawl-vworld.ts", 3_600_000],
].map(([taskId, sourceId, scriptPath, timeoutMs]) => ({
  task_id: taskId as string,
  source_id: sourceId as string,
  script_path: scriptPath as string,
  modes: [...both],
  timeout_ms: timeoutMs as number,
  maximum_attempts: 2,
}));

export const inventoryRefreshPostStages: InventoryRefreshPostStage[] = [
  {
    task_id: "export-canonical-snapshot",
    script_path: "scripts/inventory/export-canonical-metadata-snapshot.ts",
    timeout_ms: 21_600_000,
  },
  {
    task_id: "verify-canonical-snapshot",
    script_path: "scripts/inventory/verify-canonical-metadata-snapshot.ts",
    timeout_ms: 21_600_000,
    environment: { INVENTORY_VERIFY_PUBLISHED: "0" },
  },
  {
    task_id: "build-search-index",
    script_path: "scripts/inventory/build-canonical-search-index.ts",
    timeout_ms: 21_600_000,
  },
  {
    task_id: "publish-canonical-snapshot",
    script_path: "scripts/inventory/publish-canonical-metadata-snapshot.ts",
    timeout_ms: 21_600_000,
  },
];

export const inventoryPublishedVerificationStage: InventoryRefreshPostStage = {
  task_id: "verify-published-snapshot-after-publish",
  script_path: "scripts/inventory/verify-canonical-metadata-snapshot.ts",
  timeout_ms: 7_200_000,
  environment: { INVENTORY_VERIFY_PUBLISHED: "1" },
};
