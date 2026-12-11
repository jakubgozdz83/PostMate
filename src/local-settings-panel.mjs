import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import process from "node:process";
import { collectionsStore } from "./collections-store.mjs";
import { embeddedPanelLifecycle } from "./embedded-panel-lifecycle.mjs";
import { httpHistory } from "./http-history.mjs";
import { openApiSpecs } from "./openapi-specs.mjs";
import { panelFormDestinationGuard, reservePanel } from "./panel-registry.mjs";
import { settingsPanelHandler } from "./settings-panel-web.mjs";
import { settingsStore } from "./settings-store.mjs";

export const manualSettings = "node dist/index.js --settings";
export const standaloneLifetimeMs = 5 * 60_000;

/** @param {string} message */
export function warnSettings(message) {
  process.stderr.write(`PostMate: ${message}\n`);
}

export function standaloneSettingsRequested() {
  return process.argv[2] === "--settings";
}

/**
 * @param {string} directory
 * @param {ReturnType<typeof settingsStore>} store
 * @param {() => void} [onListening]
 * @param {ReturnType<typeof import('./oauth-client.mjs').oauthSessions>} [oauth]
 */
export function createSettingsPanel(directory, store, onListening, oauth) {
  const destinationAllowed = panelFormDestinationGuard(directory);
  const collections = collectionsStore(directory);
  const specs = openApiSpecs(directory);
  const history = httpHistory(directory);
  return embeddedPanelLifecycle((readyUrl) => {
    const instanceId = randomUUID();
    const state = { get url() { return readyUrl(); }, instanceId };
    const handler = settingsPanelHandler({ state, store, collections, specs, destinationAllowed, oauth, history });
    const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, connectionsCheckingInterval: 1_000 }, handler);
    server.on("checkContinue", (_req, res) => res.writeHead(417, { Connection: "close", "Cache-Control": "no-store" }).end());
    if (onListening) server.once("listening", onListening);
    return server;
  }, undefined, () => reservePanel(directory));
}

/** @param {string} directory */
export async function runStandaloneSettings(directory) {
  const store = settingsStore(directory, warnSettings);
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let stopping = false;
  const panel = createSettingsPanel(directory, store, () => {
    if (!stopping) timer = setTimeout(stop, standaloneLifetimeMs).unref();
  });
  function stop() {
    stopping = true;
    clearTimeout(timer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    void panel.close();
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    if ((await store.recover()).kind !== "ok") warnSettings("Settings could not be read or recovered.");
    void httpHistory(directory, warnSettings).maintain();
    const url = await panel.url();
    if (stopping) return;
    if (url) {
      process.stdout.write(`${url}\n`);
      return;
    }
  } catch { /* Keep local diagnostics fixed, even if files are inaccessible. */ }
  if (stopping) return;
  stop();
  warnSettings(`Could not start the local settings panel. Check access to dist/local-data/ and try ${manualSettings}.`);
  process.exitCode = 1;
}