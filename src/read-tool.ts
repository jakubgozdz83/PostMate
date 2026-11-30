import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { Server, Tool } from "@modelcontextprotocol/server";
import { z } from "zod";
import { readHttp } from "./http-read.mjs";
import { defaultAllowedResponseHeaders, readArguments } from "./read-config.js";
import type { ReadOptions, readStartupConfig } from "./read-config.js";

const tool: Tool = {
  name: "prototype_http_get",
  description: "Prototype: send a GET request to the endpoint configured at server startup. The caller cannot change the URL.",
  // Zod types general JSON Schemas; this strict object generates only JSON-valued keywords.
  inputSchema: z.toJSONSchema(readArguments, { io: "input" }) as Tool["inputSchema"],
};

const headerHint = `Allowlisted response header values are included by default. To omit all response header values by default, set POSTMATE_RETURN_RESPONSE_HEADER_VALUES=false before starting PostMate. For a single call, pass returnResponseHeaderValues: true to enable allowlisted values or returnResponseHeaderValues: false to omit all values. To change the allowlist, set POSTMATE_ALLOWED_RESPONSE_HEADERS to a comma-separated list of header names before starting PostMate. Setting POSTMATE_ALLOWED_RESPONSE_HEADERS to an empty string blocks all values; leaving it unset uses the built-in allowlist (${defaultAllowedResponseHeaders}). Each placeholder explains why the MCP server omitted the value. Protected header values are never returned.`;
const bodyHint = "To change the default response body limit, set POSTMATE_MAX_RESPONSE_BODY_BYTES=<bytes> before starting PostMate. For a single call, pass maxResponseBodyBytes: <bytes>. Use an integer from 1 to 10485760 bytes (10 MiB maximum). The limit counts the response body bytes PostMate reads after any HTTP decompression and before decoding them into text. It does not count characters or the size of the MCP result. The built-in default is 1048576 bytes (1 MiB).";
const timeoutHint = "To change the default timeout, set POSTMATE_REQUEST_TIMEOUT_MS=<ms> before starting PostMate. For a single call, pass timeoutMs: <ms>. Use an integer from 1 to 1800000 ms (30 minutes maximum). The built-in default is 30000 ms.";

const omissionMessages = {
  protected_header: "Value omitted by the MCP server: this header may contain credentials and is always protected.",
  values_disabled: "Value omitted by the MCP server: response header values are disabled for this call. See headerPolicy for details.",
  not_allowlisted: "Value omitted by the MCP server: this header is not on the configured allowlist.",
};

function publicHeaders(values: [string, string][], enabled: boolean, allowed: Set<string>) {
  return Object.fromEntries(values.map(([name, value]) => {
    const reason = name === "set-cookie" ? "protected_header" : !enabled ? "values_disabled" :
      !allowed.has(name) ? "not_allowlisted" : null;
    return [name, reason ? { omitted: true, reason, message: omissionMessages[reason] } : value] as const;
  }));
}

type HttpResult = Awaited<ReturnType<typeof readHttp>>;
type Failure = NonNullable<HttpResult["failure"]> | "invalid_arguments";

function toolError(failure: Failure, options: ReadOptions, maxRedirects: number) {
  const messages = {
    timeout: `Request timed out (effective timeout: ${options.timeoutMs} ms). ${timeoutHint}`,
    body_limit_exceeded: `Response body exceeded the effective limit of ${options.maxResponseBodyBytes} bytes. ${bodyHint}`,
    network_error: "The HTTP request or response read failed.",
    redirect_blocked: "The redirect was blocked by PostMate's redirect policy.",
    redirect_limit_exceeded: `Following the redirect would exceed the effective limit of ${maxRedirects} redirects. To change the limit, set POSTMATE_MAX_REDIRECTS before starting PostMate.`,
    unsupported_charset: "The response declares a charset that PostMate cannot use.",
    invalid_utf8: "The response body is not valid UTF-8.",
    invalid_body_encoding: "The response body cannot be decoded using the declared charset.",
    invalid_arguments: "Invalid arguments for prototype_http_get. Check the tool input schema.",
  } satisfies Record<Failure, string>;
  return {
    kind: failure === "redirect_limit_exceeded" ? "redirect_blocked" : failure,
    message: messages[failure],
  };
}

function toolResult(options: ReadOptions, config: ReturnType<typeof readStartupConfig>, http?: HttpResult) {
  const failure = http ? http.failure : "invalid_arguments";
  const structuredContent = {
    code: http?.code ?? null,
    headers: http?.headerValues ? publicHeaders(http.headerValues, options.returnResponseHeaderValues, config.allowedHeaders) : null,
    headerPolicy: {
      valuesEnabled: options.returnResponseHeaderValues,
      allowedNames: [...config.allowedHeaders],
      hint: headerHint,
    },
    body: http?.body ?? null,
    bodyPolicy: { limitBytes: options.maxResponseBodyBytes, hint: bodyHint },
    responseTimeMs: http?.responseTimeMs ?? null,
    responseTimeoutPolicy: { limitMs: options.timeoutMs, hint: timeoutHint },
    error: failure ? toolError(failure, options, config.maxRedirects) : null,
  };
  return { structuredContent, content: [], ...(failure && { isError: true }) };
}

export function registerReadHandlers(server: Server, config: ReturnType<typeof readStartupConfig>) {
  const { endpoint, defaults } = config;
  server.setRequestHandler("tools/list", () => ({ tools: endpoint === undefined ? [] : [tool] }));
  // Let the SDK validate the MCP envelope. Validate tool arguments here so the
  // validation failure uses the same structured result as any other tool failure.
  server.setRequestHandler("tools/call", async (request, ctx) => {
    ctx.mcpReq.signal.throwIfAborted();
    if (endpoint === undefined || request.params.name !== tool.name) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown tool");
    }
    const args = readArguments.safeParse(request.params.arguments ?? {});
    if (!args.success) return toolResult(defaults, config);
    const options = { ...defaults, ...args.data };
    const response = await readHttp(endpoint, options, config.maxRedirects, ctx.mcpReq.signal);
    return toolResult(options, config, response);
  });
}
