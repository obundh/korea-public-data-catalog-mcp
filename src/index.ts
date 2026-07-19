#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createServer } from "./server.js";

async function main(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  console.error(
    "korea-public-data-catalog-mcp가 stdio에서 실행 중입니다 (기본: 2026-06-30 정적 공공데이터 목록, 네트워크 미사용).",
  );
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`MCP 서버 시작 실패: ${message}`);
  process.exit(1);
});
