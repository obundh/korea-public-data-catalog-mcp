import { createServer as createHttpServer } from "node:http";

import { createRemoteMcpApplication } from "../dist/http-server.js";
import { PublicCatalogInventory } from "../dist/public-catalog-inventory.js";
import { smokeRemoteEndpoint } from "./smoke-remote-http.mjs";

const inventory = new PublicCatalogInventory();
const runtime = createRemoteMcpApplication({
  inventory,
  logger: () => undefined,
});
const httpServer = createHttpServer(runtime.app);

try {
  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const address = httpServer.address();
  if (address === null || typeof address === "string") {
    throw new Error("local smoke server did not expose a TCP address");
  }
  await smokeRemoteEndpoint(`http://127.0.0.1:${address.port}/mcp`);
} finally {
  runtime.beginShutdown();
  await runtime.waitForIdle(10_000);
  await new Promise((resolve) => httpServer.close(() => resolve()));
  inventory.close();
}
