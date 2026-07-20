import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import {
  registerPublicDataTools,
  type PublicDataToolOptions,
} from "./public-data-tools.js";

export const SERVER_NAME = "korea-public-data-catalog-mcp";
export const SERVER_VERSION = "0.4.0-beta.1";

export function createServer(options: PublicDataToolOptions = {}): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      instructions:
        "사용자가 만들고 싶은 서비스·분석을 설명하면 recommend_data_combination 또는 design_public_data_product를 우선 호출하세요. 기본 PUBLIC_CATALOG_BETA는 2026-06-30 공공데이터포털 월간 CSV의 96,056개 고유 목록 행을 정적으로 검색합니다. 포털 표시 수 87,581과 차이가 있으므로 대한민국 전체 현재 총량이라고 말하지 마세요. 데이터 종류·기관·분류·형식·키워드·공식 링크와 조합 아이디어까지만 안내하며 외부 API나 실제 데이터 값을 조회했다고 말하지 마세요. 실제 내용·최신성·이용조건·스키마·결합 키는 연결된 공식 페이지에서 확인해야 합니다.",
    },
  );

  registerPublicDataTools(server, options);

  return server;
}
