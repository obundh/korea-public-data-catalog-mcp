import { SourceMcpError } from "../error.js";
import type { SourceAdapter } from "../types.js";
import { aiHubAdapter } from "./ai-hub.js";
import { busanAdapter } from "./busan.js";
import { dataGoApiContractCatalogAdapter } from "./data-go-kr-api-contract-catalog.js";
import { dataGoKrLiveCatalogAdapter } from "./data-go-kr-live-catalog.js";
import { dataGoKrStandardMembersAdapter } from "./data-go-kr-standard-members.js";
import { dataOneWindowAdapter } from "./data-one-window.js";
import { ecosAdapter } from "./ecos.js";
import { gyeonggiDataDreamAdapter } from "./gyeonggi-data-dream.js";
import { kosisAdapter } from "./kosis.js";
import { lawOpenApiAdapter } from "./law-openapi.js";
import { localdataAdapter } from "./localdata.js";
import { openDartAdapter } from "./open-dart.js";
import { seoulOpenDataAdapter } from "./seoul-open-data.js";
import { vworldAdapter } from "./vworld.js";

const adapters = new Map<string, SourceAdapter>([
  [aiHubAdapter.manifest.sourceId, aiHubAdapter],
  [busanAdapter.manifest.sourceId, busanAdapter],
  [dataGoApiContractCatalogAdapter.manifest.sourceId, dataGoApiContractCatalogAdapter],
  [dataGoKrLiveCatalogAdapter.manifest.sourceId, dataGoKrLiveCatalogAdapter],
  [dataGoKrStandardMembersAdapter.manifest.sourceId, dataGoKrStandardMembersAdapter],
  [dataOneWindowAdapter.manifest.sourceId, dataOneWindowAdapter],
  [ecosAdapter.manifest.sourceId, ecosAdapter],
  [gyeonggiDataDreamAdapter.manifest.sourceId, gyeonggiDataDreamAdapter],
  [kosisAdapter.manifest.sourceId, kosisAdapter],
  [lawOpenApiAdapter.manifest.sourceId, lawOpenApiAdapter],
  [localdataAdapter.manifest.sourceId, localdataAdapter],
  [openDartAdapter.manifest.sourceId, openDartAdapter],
  [seoulOpenDataAdapter.manifest.sourceId, seoulOpenDataAdapter],
  [vworldAdapter.manifest.sourceId, vworldAdapter],
]);

export function getSourceAdapter(sourceId: string): SourceAdapter {
  const adapter = adapters.get(sourceId);
  if (!adapter) {
    throw new SourceMcpError(
      "UNKNOWN_SOURCE",
      `구현된 source adapter가 없습니다: ${sourceId}`,
    );
  }
  return adapter;
}
