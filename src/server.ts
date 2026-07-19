import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { registerPublicDataTools } from "./public-data-tools.js";

export function createServer(): McpServer {
  const server = new McpServer(
    {
      name: "korea-public-data-catalog-mcp",
      version: "0.2.0-beta.1",
    },
    {
      instructions:
        "사용자가 만들고 싶은 서비스·분석을 설명하면 recommend_data_combination 또는 design_public_data_product를 우선 호출하세요. 먼저 get_inventory_coverage_status로 BETA_PREVIEW인지 production 서명 릴리스인지 확인하세요. 기본 베타는 소수의 정적 메타데이터 예시만 제공하며 대한민국 전체 목록이 아닙니다. 데이터명·기관·공식 링크와 조합 아이디어는 참고용으로만 제시하고, 외부 공공 API나 실제 데이터 값을 조회했다고 말하지 마세요. 이용조건·현재성·스키마·결합 키·지역 적용 가능성은 공식 페이지와 원자료로 다시 확인해야 하며 법률 자문·이용 승인·정부 인증·정확성·완전성을 보증하면 안 됩니다.",
    },
  );

  registerPublicDataTools(server);

  return server;
}
