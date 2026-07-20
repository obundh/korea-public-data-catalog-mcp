const connectorName = process.argv[3] ?? "Korea Public Data Catalog";
const endpoint = new URL(process.argv[2] ?? "");

if (endpoint.protocol !== "https:") {
  throw new Error("Claude public connector endpoint must use HTTPS");
}
if (endpoint.pathname !== "/mcp") {
  throw new Error("Claude connector endpoint path must be /mcp");
}
if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
  throw new Error("connector endpoint must not contain credentials, query, or fragment");
}

const installUrl = new URL("https://claude.ai/customize/connectors");
installUrl.searchParams.set("modal", "add-custom-connector");
installUrl.searchParams.set("connectorName", connectorName);
installUrl.searchParams.set("connectorUrl", endpoint.href);

process.stdout.write(`${installUrl.href}\n`);
