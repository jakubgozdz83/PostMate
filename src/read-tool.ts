import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { Server, Tool } from "@modelcontextprotocol/server";
import { z } from "zod";
import { catalogTools, collectionCatalogTools } from "./collection-catalog-tools.js";
import type { collectionsStore } from "./collections-store.mjs";
import { credentialProfileTools, listProfilesTool, selectProfileTool } from "./credential-profile-tools.js";
import { digestRequests } from "./digest-requests.js";
import { credentialRedaction, managedCredential } from "./http-authentication.js";
import type { CredentialRedaction } from "./http-authentication.js";
import { historyEntry } from "./http-history-entry.js";
import type { httpHistory } from "./http-history.mjs";
import { readHttp } from "./http-read.mjs";
import { httpRequestSchema, parseHttpRequestArguments, responseLimitInstructions } from "./http-request-config.js";
import { prepareHttpRequest } from "./http-request.mjs";
import { defaultAllowedResponseHeaders, defaultHttpBodyBytes, defaultSettings, isOAuthProfile, protectedResponseHeaders } from "./local-settings.js";
import { URL as NodeURL, verifyTlsAtStartup } from "./node-runtime.mjs";
import type { oauthSessions } from "./oauth-client.mjs";
import { validRequestHeaders } from "./read-config.js";
import type { ReadOptions } from "./read-config.js";
import { manualSettings } from "./local-settings-panel.mjs";
import type { createSettingsPanel } from "./local-settings-panel.mjs";
import type { panelDestinationGuard } from "./panel-registry.mjs";
import type { settingsStore } from "./settings-store.mjs";

const settingsToolName = "settings";
const panelInstructions = `When the user needs to configure the API endpoint, change saved settings, or manage saved credentials, call ${settingsToolName} and share the returned local link. Never ask for credentials in the conversation. Do not forward the panel or expose it on another interface.`;
const settingsInstructions = `${panelInstructions} Use ${listProfilesTool.name} to discover saved profile aliases. Use ${selectProfileTool.name} only when the user explicitly asks to set or clear the default for this MCP instance.`;
export const serverInstructions = `${settingsInstructions} For http_request: ${responseLimitInstructions}`;
const headerHint = `Change returnResponseHeaderValues or allowedResponseHeaders in the PostMate settings panel for new calls. The default allowlist is ${defaultAllowedResponseHeaders.join(", ")}; an empty list omits all values. For a single call, returnResponseHeaderValues can enable allowlisted values or omit all values. Each placeholder explains why its value was omitted. Protected header values are never returned.`;
const bodyHint = `Change httpBodyLimitBytes in the PostMate settings panel for new calls. The built-in default is ${defaultHttpBodyBytes} bytes (${defaultHttpBodyBytes / 1_048_576} MiB). ${responseLimitInstructions} The response limit counts bytes after HTTP decompression and before text decoding.`;
const bodyLimitRetryHint = "Do not retry automatically; a write may already have changed state. On a user-requested retry, prefer omitting an earlier lower override to use the saved limit. If the call already used the saved limit, ask the user to request less data (for example, with pagination) or change the saved limit.";
const timeoutHint = "Change timeoutMs in the PostMate settings panel for new calls, or pass timeoutMs for a single call (1 to 1800000 ms). The built-in default is 30000 ms.";
const httpTool: Tool = {
  name: "http_request",
  description: `Send an HTTP request to a path on the selected saved profile's API. Writes may change state. Omitting credentialAlias uses this MCP instance's active profile for both destination and authentication, including for writes. Use a saved No Auth profile for public APIs. Do not include secrets in tool arguments. ${responseLimitInstructions} ${settingsInstructions}`,
  annotations: { readOnlyHint: false },
  inputSchema: z.toJSONSchema(httpRequestSchema, { io: "input" }) as Tool["inputSchema"],
};
const linkTool: Tool = {
  name: settingsToolName,
  description: "Get a verified settings panel link, starting the panel if needed. Share the link with the user; it only works in a browser on the same machine as PostMate.",
  annotations: { readOnlyHint: false },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

const omissionMessages = {
  protected_header: "Value omitted by the MCP server: this header may contain credentials and is always protected.",
  values_disabled: "Value omitted by the MCP server: response header values are disabled for this call. See headerPolicy for details.",
  not_allowlisted: "Value omitted by the MCP server: this header is not on the configured allowlist.",
};

const digestProtectedHeaders = new Set([...protectedResponseHeaders, "www-authenticate", "authentication-info"]);

function publicHeaders(values: [string, string][], enabled: boolean, allowed: Set<string>, protectedNames: Set<string>, redaction?: CredentialRedaction) {
  const entries = [];
  for (const [name, value] of values) {
    const reason = protectedNames.has(name) ? "protected_header" : !enabled ? "values_disabled" :
      !allowed.has(name) ? "not_allowlisted" : null;
    if (reason) {
      entries.push([name, { omitted: true, reason, message: omissionMessages[reason] }] as const);
    } else {
      const visible = redaction ? redaction.redact(value) : value;
      if (visible !== null) entries.push([name, visible] as const);
    }
  }
  return Object.fromEntries(entries);
}

type HttpResult = Awaited<ReturnType<typeof readHttp>>;
type PreflightFailure = "invalid_arguments" | "profile_required" | "endpoint_not_configured" | "settings_unavailable" | "endpoint_not_allowed" |
  "credential_not_found" | "credential_https_required" | "credential_header_conflict" | "credential_unusable" |
  "authorization_required" | "token_acquisition_failed" | "digest_challenge_required";
type Failure = NonNullable<HttpResult["failure"]> | PreflightFailure;
type ResultOptions = Omit<ReadOptions, "headers">;

function toolError(failure: Failure, options: ResultOptions, causeCode?: string) {
  const messages = {
    timeout: `Request timed out (effective timeout: ${options.timeoutMs} ms). ${timeoutHint}`,
    body_limit_exceeded: `Response body exceeded the effective limit of ${options.maxResponseBodyBytes} bytes. ${bodyHint} ${bodyLimitRetryHint}`,
    dns_lookup_failed: "PostMate could not resolve the API hostname. Check the configured hostname, DNS, or VPN connection.",
    connection_refused: "The API server refused the connection. Check that the service is running and listening on the configured port.",
    connection_unreachable: "The API server could not be reached. Check the network, VPN, and firewall.",
    connection_failed: "PostMate could not establish a TCP connection to the API. Check the endpoint, port, and network access from the MCP host.",
    tls_certificate_untrusted: "Node.js does not trust the API server's certificate chain. Check the server's certificate chain. For a private CA, enter the PEM certificate path under TLS → Extra CA Certificates. To use NODE_EXTRA_CA_CERTS in the MCP launch environment instead, clear the panel override and restart PostMate after changing the environment.",
    tls_ca_file_invalid: "PostMate could not use the private CA bundle. Check the PEM file saved under TLS → Extra CA Certificates and the Node trust mode.",
    tls_hostname_mismatch: "The API server's certificate does not match the configured hostname or IP address. Use an endpoint covered by the certificate or replace the certificate.",
    tls_certificate_expired: "A certificate in the API server's TLS chain has expired. Renew the expired certificate and check the system clock.",
    tls_certificate_not_yet_valid: "A certificate in the API server's TLS chain is not valid yet. Check the certificate dates and the system clock.",
    tls_certificate_invalid: "The API server's TLS certificate is invalid. Ask the API administrator to check the certificate and its chain.",
    tls_handshake_failed: "PostMate could not complete the TLS handshake. Check the endpoint scheme and port and the server's TLS configuration.",
    http_exchange_failed: "The HTTP connection failed before PostMate received final response headers. Check the API server or its proxy.",
    response_read_failed: "PostMate received the HTTP status and headers but could not finish reading the response. Check the API server or its proxy.",
    response_decompression_failed: "PostMate could not decompress the response. Check that the body matches the API's Content-Encoding header.",
    unsupported_content_encoding: "The response declares a malformed or unsupported Content-Encoding. PostMate supports gzip, deflate, and br.",
    unsupported_charset: "The response declares a charset that PostMate cannot use.",
    invalid_utf8: "The response body is not valid UTF-8.",
    invalid_body_encoding: "The response body cannot be decoded using the declared charset.",
    invalid_arguments: "Invalid arguments for http_request. Check the tool input schema.",
    profile_required: "Select a saved profile by alias for this request or set this MCP instance's active profile.",
    endpoint_not_configured: "This profile has no API base URL. Review and save it in the PostMate settings panel.",
    settings_unavailable: "PostMate could not read or recover its settings. Open the PostMate settings panel or check access to dist/local-data/.",
    endpoint_not_allowed: "The API endpoint cannot be the PostMate settings panel. Set a different API endpoint in the PostMate settings panel.",
    credential_not_found: "No saved credential matches the selected alias. Check the PostMate settings panel.",
    credential_https_required: "The saved API endpoint must use HTTPS when sending a managed credential.",
    credential_header_conflict: "A caller-supplied header conflicts with the selected credential. Remove the conflicting header.",
    credential_unusable: "The selected credential cannot be used for this request. Check the PostMate settings panel.",
    authorization_required: "Sign in for the selected OAuth 2.0 credential in this MCP instance's PostMate settings panel.",
    token_acquisition_failed: "PostMate could not obtain an OAuth 2.0 access token. Check the saved profile and token provider.",
    digest_challenge_required: "No usable HTTP Digest challenge is cached for this request. Make a compatible authenticated read with this alias in this MCP instance first.",
  } satisfies Record<Failure, string>;
  return { kind: failure, message: messages[failure], ...(causeCode && { causeCode }) };
}

function toolResult(
  options: ResultOptions, allowedHeaders: Set<string>,
  outcome: HttpResult | PreflightFailure | "timeout" = "invalid_arguments",
  redaction?: CredentialRedaction, protectedNames = protectedResponseHeaders,
) {
  const http = typeof outcome === "string" ? undefined : outcome;
  const failure = typeof outcome === "string" ? outcome : outcome.failure;
  const body = http?.body;
  const structuredContent = {
    code: http?.code ?? null,
    headers: http?.headerValues ? publicHeaders(http.headerValues, options.returnResponseHeaderValues, allowedHeaders, protectedNames, redaction) : null,
    headerPolicy: {
      valuesEnabled: options.returnResponseHeaderValues,
      allowedNames: [...allowedHeaders].filter((name) => !redaction?.matches(name)),
      hint: headerHint,
    },
    body: body == null ? null : redaction ? redaction.redact(body) : body,
    bodyPolicy: { limitBytes: options.maxResponseBodyBytes, hint: bodyHint },
    responseTimeMs: http?.responseTimeMs ?? null,
    responseTimeoutPolicy: { limitMs: options.timeoutMs, hint: timeoutHint },
    error: failure ? toolError(failure, options, http?.causeCode) : null,
  };
  return { structuredContent, content: [], ...(failure && { isError: true }) };
}

export function registerHttpHandlers(
  server: Server,
  store: ReturnType<typeof settingsStore>,
  panel: ReturnType<typeof createSettingsPanel>,
  allowDestination: ReturnType<typeof panelDestinationGuard>,
  oauth: ReturnType<typeof oauthSessions>,
  collections: Pick<ReturnType<typeof collectionsStore>, "read">,
  history?: ReturnType<typeof httpHistory>,
) {
  const profiles = credentialProfileTools(store);
  const digest = digestRequests(store, allowDestination);
  const catalog = collectionCatalogTools(collections, store);
  server.setRequestHandler("tools/list", () => ({ tools: [httpTool, linkTool, listProfilesTool, selectProfileTool, ...catalogTools] }));
  // The SDK validates the MCP envelope; this handler returns structured argument failures.
  server.setRequestHandler("tools/call", async (request, ctx) => {
    const { signal } = ctx.mcpReq;
    signal.throwIfAborted();
    const { name } = request.params;
    const input = request.params.arguments ?? {};
    if (name === linkTool.name) {
      if (Object.keys(input).length) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "This tool takes no arguments");
      const url = await panel.url();
      signal.throwIfAborted();
      const message = url ?? `Could not verify the local settings panel. Check access to dist/local-data/ and launch it manually with ${manualSettings}.`;
      return { ...(url ? { structuredContent: { url } } : { isError: true }), content: [{ type: "text", text: message }] };
    }
    if (name === listProfilesTool.name) return profiles.list(input, signal);
    if (name === selectProfileTool.name) return profiles.select(input, signal);
    const readCatalog = catalog.get(name);
    if (readCatalog) return readCatalog(input, signal);
    if (name !== httpTool.name) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown tool");
    }
    const activeAlias = profiles.activeAlias();
    const loaded = await store.recover();
    signal.throwIfAborted();
    const settings = loaded.kind === "ok" ? loaded.settings : defaultSettings();
    const { httpBodyLimitBytes, timeoutMs, returnResponseHeaderValues, tlsExtraCaCerts, tlsRejectUnauthorized } = settings;
    const httpDefaults = { timeoutMs, returnResponseHeaderValues, maxResponseBodyBytes: httpBodyLimitBytes };
    const allowedHeaders = new Set<string>(settings.allowedResponseHeaders);
    if (loaded.kind !== "ok") return toolResult(httpDefaults, allowedHeaders, "settings_unavailable");
    oauth.prune(loaded);
    digest.prune(loaded.credentialRevisions);
    let redaction = credentialRedaction(settings.credentials);
    const fail = (kind: PreflightFailure) => toolResult(httpDefaults, allowedHeaders, kind, redaction);
    const args = parseHttpRequestArguments(input, httpBodyLimitBytes);
    if (!args) return fail("invalid_arguments");
    const alias = args.credentialAlias ?? activeAlias;
    if (alias === null) return fail("profile_required");
    const profile = Object.hasOwn(settings.credentials, alias) ? settings.credentials[alias] : undefined;
    if (!profile) return fail("credential_not_found");
    if (!profile.baseUrl) return fail("endpoint_not_configured");
    const target = new NodeURL(args.path, profile.baseUrl);
    if (target.origin !== profile.baseUrl || target.pathname.startsWith("//")) return fail("invalid_arguments");
    const endpoint = target.href;
    const outgoing = prepareHttpRequest(target.pathname, args, httpBodyLimitBytes);
    if (!outgoing) return fail("invalid_arguments");
    const historyState = await history?.state();
    signal.throwIfAborted();
    const recording = history && historyState?.kind === "ok" && historyState.enabled && historyState.revision
      ? historyEntry(history, historyState.revision, settings.credentials, () => oauth.credentialLiterals()) : undefined;
    const exchange = <T>(request: () => Promise<T>) => recording ? recording.run(request) : request();

    const options = {
      headers: outgoing.headers,
      timeoutMs: args.timeoutMs ?? httpDefaults.timeoutMs,
      maxResponseBodyBytes: args.maxResponseBodyBytes ?? httpDefaults.maxResponseBodyBytes,
      returnResponseHeaderValues: args.returnResponseHeaderValues ?? httpDefaults.returnResponseHeaderValues,
    };
    let expiresAt: number | undefined;
    let authorizedUntil: number | undefined;
    let runtimeLiterals: string[] | undefined;
    if (profile.mode !== "none") {
      if (target.protocol !== "https:") return fail("credential_https_required");
      const name = profile.mode === "apiKey" ? profile.headerName : "Authorization";
      const containsHeader = (headers: Record<string, string> = {}) => Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase());
      if (containsHeader(args.headers)) return fail("credential_header_conflict");
      if (containsHeader(outgoing.headers)) return fail("credential_unusable");
      if (profile.mode === "digest") {
        const result = await exchange(() => digest.request(alias, loaded.credentialRevisions[alias], profile, endpoint, options, signal, outgoing.wire,
          (literals) => literals.length ? credentialRedaction(settings.credentials, literals) : redaction, tlsExtraCaCerts, recording?.capture));
        const { response } = result;
        if (typeof response === "string") return fail(response);
        if (response.failure === "endpoint_not_allowed" || response.failure === "digest_challenge_required") return fail(response.failure);
        return toolResult(options, allowedHeaders, response, result.redaction, digestProtectedHeaders);
      } else if (isOAuthProfile(profile)) {
        const authorization = await oauth.acquire(alias, loaded.credentialRevisions[alias], profile, endpoint, options.timeoutMs, signal);
        if (authorization === "timeout") return toolResult(options, allowedHeaders, "timeout", redaction);
        if (typeof authorization === "string") return fail(authorization);
        options.headers = { ...outgoing.headers, [name]: authorization.value };
        expiresAt = authorization.deadline;
        authorizedUntil = authorization.expiresAt;
        runtimeLiterals = authorization.literals;
        redaction = credentialRedaction(settings.credentials, authorization.literals);
      } else {
        const { value } = managedCredential(profile);
        if (!validRequestHeaders({ [name]: value })) return fail("credential_unusable");
        options.headers = { ...outgoing.headers, [name]: value };
      }
    }
    const response = await exchange(() => readHttp(endpoint, options, signal, outgoing.wire, allowDestination, {
      matchesCredential: redaction?.matches, verifyTls: expiresAt !== undefined || (tlsRejectUnauthorized ?? verifyTlsAtStartup),
      extraCaPath: tlsExtraCaCerts,
      requireHttps: profile.mode !== "none", expiresAt, authorizedUntil,
      onExchange: recording && ((captured) => recording.capture(captured, runtimeLiterals)),
    }));
    if (response.failure === "endpoint_not_allowed" || response.failure === "token_acquisition_failed") return fail(response.failure);
    return toolResult(options, allowedHeaders, response, redaction);
  });
}
