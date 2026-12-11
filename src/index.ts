import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import packageMetadata from "../package.json" with { type: "json" };
import { collectionsStore } from "./collections-store.mjs";
import { httpHistory } from "./http-history.mjs";
import { httpInputBufferSize } from "./http-request.mjs";
import { localData } from "./local-files.mjs";
import { createSettingsPanel, runStandaloneSettings, standaloneSettingsRequested, warnSettings } from "./local-settings-panel.mjs";
import { maxHttpBodyBytes } from "./local-settings.js";
import { reportMcpError, reportStartupError } from "./node-runtime.mjs";
import { oauthSessions } from "./oauth-client.mjs";
import { panelDestinationGuard, panelFormDestinationGuard } from "./panel-registry.mjs";
import { registerHttpHandlers, serverInstructions } from "./read-tool.js";
import { serverConfigSchema } from "./schemas.js";
import { settingsStore } from "./settings-store.mjs";
import { stdioInput } from "./stdio-input.mjs";

async function start() {
  // Node provides import.meta.url; the TypeScript ES-only lib does not declare it.
  const entryUrl = (import.meta as { url: string }).url;
  const directory = localData(entryUrl);
  if (standaloneSettingsRequested()) return runStandaloneSettings(directory);

  try {
    const maxBufferSize = httpInputBufferSize(maxHttpBodyBytes);
    if (maxBufferSize === undefined) return reportStartupError("startup failed");
    const store = settingsStore(directory, warnSettings);
    const history = httpHistory(directory, warnSettings);
    const allowDestination = panelDestinationGuard(directory);
    const oauth = oauthSessions(store, allowDestination, panelFormDestinationGuard(directory));
    const panel = createSettingsPanel(directory, store, undefined, oauth);
    const initial = await store.recover();
    if (initial.kind !== "ok") warnSettings("Settings could not be read or recovered.");
    const serverInfo = serverConfigSchema.parse({
      name: packageMetadata.name,
      version: packageMetadata.version,
    });
    const input = stdioInput(maxBufferSize);
    const transport = new StdioServerTransport(input.stream, undefined, { maxBufferSize });
    serveStdio(() => {
      const server = new McpServer(serverInfo, { capabilities: { tools: {} }, instructions: serverInstructions });
      registerHttpHandlers(server.server, store, panel, allowDestination, oauth, collectionsStore(directory), history);
      return server;
    }, {
      transport,
      legacy: "serve",
      onerror: reportMcpError,
    });
    const close = transport.onclose;
    const stopMaintenance = history.startMaintenance();
    transport.onclose = () => { stopMaintenance(); oauth.close(); void panel.close(); input.close(); close?.(); };
    input.start();
    void panel.url();
  } catch {
    reportStartupError("startup failed");
  }
}

void start();