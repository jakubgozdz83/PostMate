import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import packageMetadata from "../package.json" with { type: "json" };
import { reportMcpError } from "./node-runtime.mjs";
import { serverConfigSchema } from "./schemas.js";

const serverInfo = serverConfigSchema.parse({
  name: packageMetadata.name,
  version: packageMetadata.version,
});

// Declaring the tools capability makes the SDK answer tools/list even when empty.
serveStdio(() => new McpServer(serverInfo, { capabilities: { tools: {} } }), {
  transport: new StdioServerTransport(),
  legacy: "serve",
  onerror: reportMcpError,
});