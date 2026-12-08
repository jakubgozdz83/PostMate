import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { Server, Tool } from "@modelcontextprotocol/server";
import { z } from "zod";
import { readHttp } from "./http-read.mjs";
import { parseHttpRequestArguments } from "./http-request-config.js";
import type { readHttpRequestConfig } from "./http-request-config.js";
import { prepareHttpRequest } from "./http-request.mjs";
import { defaultAllowedResponseHeaders, parseReadArguments, readArguments } from "./read-config.js";
import type { ReadOptions, readStartupConfig } from "./read-config.js";

const prototypeTool: Tool = {
  name: "prototype_http_get",
  description: "Prototype: send a GET request to the endpoint configured at server startup. The caller cannot change the URL.",
  // Zod types general JSON Schemas; this strict object generates only JSON-valued keywords.
  inputSchema: z.toJSONSchema(readArguments, { io: "input" }) as Tool["inputSchema"],
};

const headerHint = `Allowlisted response header values are included by default. To omit all response header values by default, set POSTMATE_RETURN_RESPONSE_HEADER_VALUES=false before starting PostMate. For a single call, pass returnResponseHeaderValues: true to enable allowlisted values or returnResponseHeaderValues: false to omit all values. To change the allowlist, set POSTMATE_ALLOWED_RESPONSE_HEADERS to a comma-separated list of header names before starting PostMate. Setting POSTMATE_ALLOWED_RESPONSE_HEADERS to an empty string blocks all values; leaving it unset uses the built-in allowlist (${defaultAllowedResponseHeaders}). Each placeholder explains why the MCP server omitted the value. Protected header values are never returned.`;
const prototypePolicy = {
  name: prototypeTool.name,
  bodyHint: "To change the default response body limit, set POSTMATE_MAX_RESPONSE_BODY_BYTES=<bytes> before starting PostMate. For a single call, pass maxResponseBodyBytes: <bytes>. Use an integer from 1 to 10485760 bytes (10 MiB maximum). The limit counts the response body bytes PostMate reads after any HTTP decompression and before decoding them into text. It does not count characters or the size of the MCP result. The built-in default is 1048576 bytes (1 MiB).",
};
const httpPolicy = {
  name: "http_request",
  bodyHint: "Set POSTMATE_HTTP_MAX_BODY_BYTES=<bytes> before starting PostMate to change the request and default response body limits. The built-in default is 10485760 bytes (10 MiB). For a single call, maxResponseBodyBytes can only lower the response limit. This limit counts response body bytes after HTTP decompression and before text decoding.",
};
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
type PreflightFailure = "invalid_arguments" | "endpoint_not_configured";
type Failure = NonNullable<HttpResult["failure"]> | PreflightFailure;
type ResultPolicy = typeof prototypePolicy;
type ResultOptions = Omit<ReadOptions, "headers">;

function toolError(failure: Failure, options: ResultOptions, policy: ResultPolicy) {
  const messages = {
    timeout: `Request timed out (effective timeout: ${options.timeoutMs} ms). ${timeoutHint}`,
    body_limit_exceeded: `Response body exceeded the effective limit of ${options.maxResponseBodyBytes} bytes. ${policy.bodyHint}`,
    network_error: "The HTTP request or response read failed.",
    unsupported_charset: "The response declares a charset that PostMate cannot use.",
    invalid_utf8: "The response body is not valid UTF-8.",
    invalid_body_encoding: "The response body cannot be decoded using the declared charset.",
    invalid_arguments: `Invalid arguments for ${policy.name}. Check the tool input schema.`,
    endpoint_not_configured: "No HTTP endpoint is configured. Set POSTMATE_READ_URL before starting PostMate.",
  } satisfies Record<Failure, string>;
  return { kind: failure, message: messages[failure] };
}

function toolResult(
  options: ResultOptions, allowedHeaders: Set<string>, policy: ResultPolicy,
  outcome: HttpResult | PreflightFailure = "invalid_arguments",
) {
  const http = typeof outcome === "string" ? undefined : outcome;
  const failure = typeof outcome === "string" ? outcome : outcome.failure;
  const structuredContent = {
    code: http?.code ?? null,
    headers: http?.headerValues ? publicHeaders(http.headerValues, options.returnResponseHeaderValues, allowedHeaders) : null,
    headerPolicy: {
      valuesEnabled: options.returnResponseHeaderValues,
      allowedNames: [...allowedHeaders],
      hint: headerHint,
    },
    body: http?.body ?? null,
    bodyPolicy: { limitBytes: options.maxResponseBodyBytes, hint: policy.bodyHint },
    responseTimeMs: http?.responseTimeMs ?? null,
    responseTimeoutPolicy: { limitMs: options.timeoutMs, hint: timeoutHint },
    error: failure ? toolError(failure, options, policy) : null,
  };
  return { structuredContent, content: [], ...(failure && { isError: true }) };
}

export function registerHttpHandlers(
  server: Server, config: ReturnType<typeof readStartupConfig>, httpConfig: ReturnType<typeof readHttpRequestConfig>,
) {
  const { endpoint, defaults, allowedHeaders } = config;
  const httpDefaults = { ...defaults, maxResponseBodyBytes: httpConfig.bodyLimit };
  const httpTool: Tool = {
    name: httpPolicy.name,
    description: "Send one HTTP request to the endpoint configured at startup. Writes may change state. Do not include secrets in tool arguments.",
    annotations: { readOnlyHint: false },
    inputSchema: z.toJSONSchema(httpConfig.schema, { io: "input" }) as Tool["inputSchema"],
  };
  server.setRequestHandler("tools/list", () => ({ tools: [prototypeTool, httpTool] }));
  // The SDK validates the MCP envelope; this handler returns structured argument failures.
  server.setRequestHandler("tools/call", async (request, ctx) => {
    const { signal } = ctx.mcpReq;
    signal.throwIfAborted();
    const { name } = request.params;
    const input = request.params.arguments ?? {};
    if (name !== prototypeTool.name && name !== httpTool.name) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown tool");
    }
    if (endpoint === undefined) {
      return name === prototypeTool.name
        ? toolResult(defaults, allowedHeaders, prototypePolicy, "endpoint_not_configured")
        : toolResult(httpDefaults, allowedHeaders, httpPolicy, "endpoint_not_configured");
    }
    if (name === prototypeTool.name) {
      const args = parseReadArguments(input);
      if (!args) return toolResult(defaults, allowedHeaders, prototypePolicy);
      const options = { ...defaults, ...args };
      const response = await readHttp(endpoint, options, signal);
      return toolResult(options, allowedHeaders, prototypePolicy, response);
    }

    const args = parseHttpRequestArguments(httpConfig.schema, input);
    const outgoing = args && prepareHttpRequest(endpoint, args, httpConfig.bodyLimit);
    if (!args || !outgoing) return toolResult(httpDefaults, allowedHeaders, httpPolicy);
    const options = {
      headers: outgoing.headers,
      timeoutMs: args.timeoutMs ?? httpDefaults.timeoutMs,
      maxResponseBodyBytes: args.maxResponseBodyBytes ?? httpDefaults.maxResponseBodyBytes,
      returnResponseHeaderValues: args.returnResponseHeaderValues ?? httpDefaults.returnResponseHeaderValues,
    };
    const response = await readHttp(endpoint, options, signal, outgoing.wire);
    return toolResult(options, allowedHeaders, httpPolicy, response);
  });
}
