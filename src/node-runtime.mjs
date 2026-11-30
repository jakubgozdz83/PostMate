import { stderr } from "node:process";

export function reportMcpError() {
  stderr.write("PostMate: MCP protocol or transport error.\n");
}