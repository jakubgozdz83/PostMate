import process, { env, stderr } from "node:process";

/** @returns {string | undefined} */
export function readTrustedConfigInput() {
  return env.POSTMATE_TRUSTED_CONFIG;
}

export function reportInvalidTrustedConfig() {
  stderr.write("PostMate: invalid POSTMATE_TRUSTED_CONFIG; server not started.\n");
  process.exitCode = 1;
}

export function reportMcpError() {
  stderr.write("PostMate: MCP protocol or transport error.\n");
}