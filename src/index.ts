import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import packageMetadata from "../package.json" with { type: "json" };
import { initializeLocalData, reportMcpError, reportStartupError } from "./node-runtime.mjs";
import { ReadConfigError, readStartupConfig } from "./read-config.js";
import { readHttpRequestConfig } from "./http-request-config.js";
import { registerHttpHandlers } from "./read-tool.js";
import { serverConfigSchema } from "./schemas.js";

function start() {
  try {
    // Node provides import.meta.url; the TypeScript ES-only lib does not declare it.
    initializeLocalData((import.meta as { url: string }).url);
  } catch {
    reportStartupError("could not initialize the local-data directory");
    return;
  }

  try {
    const config = readStartupConfig();
    const httpConfig = readHttpRequestConfig();
    const transportOptions = config.endpoint === undefined ? undefined : { maxBufferSize: httpConfig.maxBufferSize };
    const serverInfo = serverConfigSchema.parse({
      name: packageMetadata.name,
      version: packageMetadata.version,
    });
    serveStdio(() => {
      const server = new McpServer(serverInfo, { capabilities: { tools: {} } });
      registerHttpHandlers(server.server, config, httpConfig);
      return server;
    }, {
      transport: new StdioServerTransport(undefined, undefined, transportOptions),
      legacy: "serve",
      onerror: reportMcpError,
    });
  } catch (error) {
    reportStartupError(error instanceof ReadConfigError ? error.message : "startup failed");
  }
}

start();