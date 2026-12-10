import { Buffer } from "node:buffer";
import { validateHeaderName, validateHeaderValue } from "node:http";
import process from "node:process";
import { TextDecoder } from "node:util";

// This is a Node launch setting, not a PostMate setting or an MCP argument.
export const verifyTlsAtStartup = process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0";

export const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]);

/**
 * @param {string} input
 * @returns {string | undefined}
 */
export function parseReadEndpoint(input) {
  if (!/^https?:\/\/[^/?#@\\]+(?:[/?]|$)/i.test(input) || /[#\\\s\x00-\x1f\x7f]/u.test(input)) {
    return undefined;
  }
  return URL.parse(input)?.href;
}

/**
 * @param {string} endpoint
 * @param {string} origin
 */
export function matchesHttpsOrigin(endpoint, origin) {
  const url = new URL(endpoint);
  return url.protocol === "https:" && url.origin === origin;
}

/** @param {URL} url A parsed URL. Node socket APIs expect IPv6 addresses without brackets. */
export function socketHostname(url) {
  const host = url.hostname;
  return host.startsWith("[") ? host.slice(1, -1) : host;
}

/** @param {string} value */
export function utf8Base64(value) {
  return Buffer.from(value, "utf8").toString("base64");
}

/**
 * @param {string} name
 * @param {string} value
 */
export function isValidHttpHeader(name, value) {
  try {
    validateHeaderName(name);
    validateHeaderValue(name, value);
    return true;
  } catch {
    return false;
  }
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