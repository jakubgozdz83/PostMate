import { mkdirSync } from "node:fs";
import process from "node:process";
import { TextDecoder } from "node:util";

/** @param {string} entryUrl */
export function initializeLocalData(entryUrl) {
  mkdirSync(new URL("./local-data/", entryUrl), { recursive: true });
}

/** @param {string} name @returns {string | undefined} */
export function readEnvironment(name) {
  return process.env[name];
}

/** @param {string} input @returns {string | undefined} */
export function parseReadEndpoint(input) {
  if (!/^https?:\/\/[^/?#@\\]+(?:[/?]|$)/i.test(input) || /[#\\\s\x00-\x1f\x7f]/u.test(input)) {
    return undefined;
  }
  return URL.parse(input)?.href;
}

export function supportsReadEncodings() {
  try {
    new TextDecoder("windows-1250");
    return Intl.DateTimeFormat.supportedLocalesOf(["pl"]).length === 1;
  } catch {
    return false;
  }
}

/** @param {string} message Only pass fixed, non-sensitive diagnostics. */
export function reportStartupError(message) {
  process.stderr.write(`PostMate: ${message}; server not started.\n`);
  process.exitCode = 1;
}

export function reportMcpError() {
  process.stderr.write("PostMate: MCP protocol or transport error.\n");
}