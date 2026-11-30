---
title: Deliver one end-to-end read
date_created: 2026-11-30
---

# Deliver one end-to-end read

**Status:** Implemented (AS-IS)

## Scope and endpoint

Expose one read-only Model Context Protocol (MCP) tool that sends an HTTP `GET` to a single initial endpoint configured at startup. Do not send authentication, cookies, or custom request headers. The agent cannot supply or override the URL, HTTP method, or request headers.

- Read `POSTMATE_READ_URL` once from the launch environment. Accept an absolute `http` or `https` URL without embedded credentials or a fragment. If set but invalid, fail startup without echoing the value.
- If `POSTMATE_READ_URL` is unset after launch configuration is applied, start normally without registering the read tool. Do not use a default endpoint.

### Initialize the local data directory

Before serving MCP, ensure that `dist/local-data/` exists beside the compiled entry point (`dist/index.js`), regardless of whether `POSTMATE_READ_URL` is set. Resolve the path relative to the entry point, not the working directory. Create the directory if missing; leave existing contents untouched. If a non-directory occupies the path or directory creation fails, stop startup with a sanitized diagnostic on `stderr`.

This milestone creates only the directory, not any default files. As later features need more local data, extend startup to create missing required subdirectories and configuration files with their documented defaults. Never overwrite existing files or user settings.

### Temporary local configuration

For a local run using a configuration file, create an untracked file under `dist/local-data/`, such as `dist/local-data/read.env`, with one setting: `POSTMATE_READ_URL=<url>`. The trusted launcher creates the file and its parent directory if necessary before startup, then supplies the file's absolute path to Node using [`--env-file`](https://nodejs.org/learn/command-line/how-to-read-environment-variables-from-nodejs) before the entry point. Node reads the file before PostMate initializes the directory. PostMate still reads the endpoint from `POSTMATE_READ_URL`; it does not look for a file in the working directory or load one automatically. An existing process environment value takes precedence over the file.

Use only a trusted file created for that run, with no credentials or other environment settings. Treat `dist/local-data/` as temporary build output, not durable storage. Production or local launch configuration can set the variable directly without a file.

## MCP tool contract

- **Name:** `prototype_http_get`.
- **Description:** Prototype: send a GET request to the endpoint configured at server startup. The caller cannot change the URL.
- List the tool in `tools/list` only when the startup endpoint is configured, and use this name in `tools/call`.
- Advertise a strict input object schema with exactly four optional properties: `followRedirects`, `timeoutMs`, `maxResponseBodyBytes`, and `returnResponseHeaderValues`. Set `additionalProperties: false`. Generate this JSON Schema from the same strict Zod schema that PostMate uses to validate tool arguments.
- Use the same [result shape](#result) in `structuredContent` for every tool result on both supported MCP revisions. Set `isError: true` on the MCP tool result itself when `structuredContent.error` is not `null`; otherwise omit `isError` or set it to `false`. When no text copy is provided, include `content: []`. [Host cancellation and transport closure](#cancellation-and-transport-closure) do not produce tool results.

### Request and argument validation

Keep `serveStdio` and let the SDK handle JSON-RPC framing, revision-specific MCP request validation, and response encoding. Register the `tools/list` and `tools/call` handlers on the underlying SDK `Server` via `mcpServer.server.setRequestHandler` before connecting. Do not use the default input validation path of `McpServer.registerTool` for this tool: SDK 2.4.0 rejects invalid arguments before the tool handler runs and returns a text-only error without `structuredContent`.

1. **Validate the MCP request.** A `tools/call` request must have a string `params.name`. If supplied, `params.arguments` must be a JSON object, not `null`, an array, or a primitive. Let the SDK return a JSON-RPC error for malformed requests; do not turn them into tool results.
2. **Resolve the tool name.** For a well-formed request naming an unknown or unregistered tool, return a JSON-RPC `Invalid params` error (`-32602`), not a tool result.
3. **Validate the tool arguments.** For a call to the registered tool, validate only `params.arguments` with PostMate's strict schema. Treat omitted `arguments` as `{}` and accept both forms. Reject unknown properties, wrong types, and out-of-range values without coercion or partial overrides. Return the [eight-field tool result](#failed-results) with `isError: true` and `structuredContent.error.kind: "invalid_arguments"`, using the fixed message without exposing validation details or input values. Do not send an HTTP request for invalid arguments.

## Defaults and overrides

Read server-wide settings from the server's launch environment. For settings with a tool argument, use the argument if supplied (including an explicit `false`), otherwise use the environment value if set, otherwise use the built-in default. An override applies only to the current call and cannot bypass the limits or header policy below. The response header allowlist is set only at startup and cannot be supplied or expanded through MCP.

Reject invalid environment values at startup without echoing them.

| Environment variable | Tool argument | Accepted values | Built-in default |
| --- | --- | --- | --- |
| `POSTMATE_FOLLOW_REDIRECTS` | `followRedirects` | `true` or `false` in the environment; a boolean in MCP | `false` |
| `POSTMATE_MAX_REDIRECTS` | None | A string of decimal digits representing a non-negative safe integer. `0` permits no follow-up requests. | `6` redirects |
| `POSTMATE_REQUEST_TIMEOUT_MS` | `timeoutMs` | An integer from `1` to `1800000` milliseconds inclusive (30 minutes maximum); a decimal string in the environment, a number in MCP. | `30000` (30 s) |
| `POSTMATE_MAX_RESPONSE_BODY_BYTES` | `maxResponseBodyBytes` | An integer from `1` to `10485760` bytes inclusive (10 MiB maximum); a decimal string in the environment, a number in MCP. | `1048576` (1 MiB) |
| `POSTMATE_RETURN_RESPONSE_HEADER_VALUES` | `returnResponseHeaderValues` | `true` or `false` in the environment; a boolean in MCP | `true` |
| `POSTMATE_ALLOWED_RESPONSE_HEADERS` | None | Comma-separated exact HTTP field names. An explicitly empty value allows no header values. | `Content-Type,Retry-After,Date` |

## Response header policy

- Parse the allowlist at startup. Trim whitespace, compare names case-insensitively, and deduplicate lowercase names in order of first occurrence. A value that is empty after trimming represents an empty list. Otherwise, reject empty entries, invalid HTTP field names, and wildcard patterns. An empty list prevents all values from being returned, even with `returnResponseHeaderValues: true`.
- Include every distinct header name available to the HTTP client from the final response, using lowercase keys. Do not synthesize keys for headers that were not received. Return `{}` if the final response has no headers. The flag controls values, not the presence of header names.
- If `Content-Type` or `Location` occurs in multiple field lines, use only its first field value in received order, both for HTTP processing and when returning an allowlisted value. Ignore later occurrences even when the first is empty or invalid. Read the separate field values before the HTTP client combines them; do not split a comma-joined string to reconstruct the field lines.
- For each header, apply the first matching rule below. If no rule matches, return the header value as a string as provided by the HTTP client (the first field value for `Content-Type` and `Location`), without rewriting it.

| Condition | Placeholder `reason` | Placeholder `message` |
| --- | --- | --- |
| The name is `set-cookie`, even if listed in the allowlist | `protected_header` | Value omitted by the MCP server: this header may contain credentials and is always protected. |
| The effective value-return flag is `false` | `values_disabled` | Value omitted by the MCP server: response header values are disabled for this call. See headerPolicy for details. |
| The name is not on the allowlist | `not_allowlisted` | Value omitted by the MCP server: this header is not on the configured allowlist. |

Use a JSON object with `omitted: true`, `reason`, and `message` for each omitted value. The message is the corresponding English text in the table. Never put the original value in the placeholder. Keep configuration instructions in `headerPolicy.hint`, once per result, rather than repeating them under each header name.

## Request and response limits

- Apply one deadline to the entire operation, including redirects and reading the response body. Abort when the deadline expires.
- Count response body bytes while reading, after any decompression and before text decoding. If the body exceeds the effective limit, abort the read and return a [failed result](#failed-results). Do not return text from source bytes beyond the limit. The limit does not count characters or the size of the serialized MCP result. The hard maximum is 10 MiB (10,485,760 bytes) for both the startup default and the per-call override. Reject larger settings rather than reducing them silently.

### Cancellation and transport closure

Bind each call's HTTP work to the SDK request cancellation signal (`ctx.mcpReq.signal`) as well as to the PostMate deadline. An MCP `notifications/cancelled` notification for an in-flight `tools/call` cancels only the request identified by `params.requestId`. Closing the `stdio` transport, including when `stdin` reaches EOF, cancels all in-flight calls.

If the request is already cancelled, do not start HTTP work. Otherwise, on cancellation, promptly abort the active HTTP request and any response body read, stop following redirects, and release the per-call response streams and deadline timer without waiting for the deadline to expire.

When host cancellation or transport closure is observed before a response is sent, send no JSON-RPC response for the cancelled call, even if the PostMate deadline has also expired. Do not return a tool result with `timeout` or `network_error` for such an abort. `timeout` reports expiry of PostMate's own deadline while the MCP request is still active, subject to the [encoding error precedence](#response-body-decoding).

### Redirect policy

Do not let the HTTP client follow redirects automatically. Apply these rules before sending each follow-up `GET`:

1. When `followRedirects` is `false`, treat the received response as final. When it is `true`, only status codes `301`, `302`, `303`, `307`, and `308` with a `Location` header are candidates for following. A response without `Location` or with any other status (such as `304`) is final.
2. Resolve only the first `Location` field value against the URL of the request that produced the response, not the startup URL. Do not fall back to a later `Location` field. Reject a blank or unparseable value, a target with a scheme other than `http` or `https`, or a target with embedded credentials. The target must have the same origin (scheme, host, and effective port) as the **startup URL**. A rejected target produces `redirect_blocked` without a follow-up request.
3. For a permitted target, check the startup-only `POSTMATE_MAX_REDIRECTS` limit before sending the follow-up `GET`. Count only redirects followed, not the initial request. The default of six permits at most seven HTTP requests in one call. If following the redirect would exceed the configured limit, return `redirect_blocked` without sending the next request. A limit of `0` blocks every otherwise permitted redirect even with `followRedirects: true`.

Discard the body of any followed or blocked redirect without adding it to the result. Keep the original request deadline across all steps.

## Response body decoding

- Require a [full-ICU Node.js build](https://nodejs.org/api/intl.html#embed-the-entire-icu-full-icu) meeting the [supported runtime versions](101_spec-infrastructure-build-and-run.md#runtime-and-dependencies). Accept all encodings and aliases supported by the built-in [`TextDecoder`](https://nodejs.org/docs/v22.12.0/api/util.html#class-utiltextdecoder) on that build, including UTF-8 and Windows-1250. Use the official Node.js distributions for acceptance tests; reduced-ICU builds are not supported for this tool.
- A response known from its status or HTTP framing to have no body returns `""` without checking encoding declarations. Otherwise, validate the final response's encoding headers before reading the body, even if their values are omitted from the MCP result.
- Check `Content-Encoding` first. An absent header or `identity` alone needs no decompression. Match content coding names case-insensitively. The HTTP client must support at least `gzip`, `deflate`, and `br`. Accept a coding list only if the client can decode the entire list. Treat a malformed declaration or unsupported coding as `network_error`; never pass still-encoded bytes to the text decoder.
- Use the **first** `charset` parameter in the final response's **first** `Content-Type` field. Match the parameter name and label case-insensitively and accept quoted values. Ignore later `charset` parameters and later `Content-Type` fields, even if they disagree. An empty, malformed, or unsupported first `charset` declaration is `unsupported_charset`; do not fall back to another declaration. If `Content-Type` is absent or its first field does not declare a `charset`, use UTF-8, including for JSON. Do not guess the charset from the body.
- If either header check fails, abort the upstream HTTP request and body stream immediately without waiting for the body or the deadline. Return the encoding error, not `timeout`, if the final headers are already available when determining the outcome. If both checks would fail, the `Content-Encoding` error takes precedence. If the deadline expires before final headers are available, return `timeout`. [Host cancellation and transport closure](#cancellation-and-transport-closure) still suppress the result.
- Decode strictly after any decompression: do not replace invalid byte sequences with replacement characters. Use the default BOM handling of `TextDecoder`: omit an initial BOM for UTF-8 or UTF-16, do not use it to select a charset, and preserve `U+FEFF` elsewhere in the text. For a fully read body that cannot be decoded, use `invalid_utf8` when UTF-8 was selected (including by alias) and `invalid_body_encoding` otherwise. Return the decoded text as a string without parsing or reserializing JSON. A successfully read and decoded stream with no text returns `""`. Apply the same decoding rules to any prefix returned after an interrupted read.

## End-to-end acceptance checks

Run the compiled PostMate server over MCP `stdio`. Use only loopback HTTP fixtures for the automated checks and the required Auggie compatibility check. Do not call an external API in those checks; the optional public API smoke check below is separate.

**Recorded automated result:** All 25 [smoke tests](../test/build-and-run.test.mjs) passed on the official full-ICU Windows x64 builds of Node.js `22.12.0` and `26.13.1`, including both MCP revisions and the loopback decoding checks. Type-check and build passed on `26.13.1`.

- Start an isolated build from an unrelated working directory outside the build tree, with no `dist/local-data/` directory and no effective `POSTMATE_READ_URL`. Verify that startup creates `local-data/` beside `dist/index.js`, not relative to the working directory, without creating configuration files. Verify that the tool is not listed. Start it again with a test-owned file inside that directory and verify that the file is unchanged.
- In a separate isolated build, put a test-owned regular file at the `dist/local-data` path. Verify that startup exits unsuccessfully with a sanitized `stderr` diagnostic, emits no MCP output on `stdout`, and leaves the file unchanged.
- Set `POSTMATE_READ_URL` to a malformed value containing a unique synthetic marker. Verify that startup fails before serving MCP, that `stdout` stays empty, and that the `stderr` diagnostic contains neither the marker nor a stack trace.
- With an endpoint configured, exercise MCP `2026-07-28` discovery and MCP `2025-11-25` initialization as described in [Verify the target MCP host](103_spec-process-verify-target-mcp-host.md#discovery-contract). Include the required MCP `_meta` on each `2026-07-28` request, including `tools/call`. On each revision, verify that `tools/list` advertises `prototype_http_get` with exactly four optional properties and `additionalProperties: false`. Invoke it once with `arguments` omitted and once with `arguments: {}`. Verify that each call sends `GET` to the configured URL and returns the expected JSON object in `structuredContent`.
- On each revision, send the following `tools/call` requests and verify that none sends an HTTP request:
  - Call `prototype_http_get` with an unknown argument such as `url` alongside a valid `timeoutMs` override, and separately with a wrong argument type such as the string `"1234"` for `timeoutMs`. Expect a JSON-RPC `result` with `isError: true`, all eight fields in `structuredContent`, and `structuredContent.error.kind: "invalid_arguments"`. Verify that the fixed message does not echo input or validation details, the policy and limit objects report server defaults, and `code`, `headers`, `body`, and `responseTimeMs` are `null`.
  - Send a malformed call, such as one with `arguments: []` or with no `params.name`. Expect a top-level JSON-RPC `error` and no `result`.
  - Send a well-formed call to an unknown tool name. Expect a top-level JSON-RPC error with `code: -32602` and no `result`.
- Verify that a fully read HTTP `404` returns the same eight fields as a fully read HTTP `200`, with `code: 404`, `error: null`, and no tool error.
- Launch with a test-owned environment file in `dist/local-data/` passed via `--env-file` and no inherited `POSTMATE_READ_URL`. Call `prototype_http_get` and verify that the fixture receives `GET` at the file's configured path. Assert that the result contains the fixture's status code and unmodified body, a non-negative `responseTimeMs`, and the received `Content-Type` value under the default header policy. Relaunch with the same file and a process environment `POSTMATE_READ_URL` pointing to a different loopback path. After a new call, verify that only the process-configured path received a request during that run. Remove the test-owned file after the test.
- With the default allowlist, use a fixture that sends `Content-Type`, `Retry-After`, `Date`, `X-Test-Id`, and a synthetic `Set-Cookie`. Leave `POSTMATE_RETURN_RESPONSE_HEADER_VALUES` unset and omit the argument. Verify the values of `Content-Type`, `Retry-After`, and `Date`, `not_allowlisted` for `X-Test-Id`, and `protected_header` for `Set-Cookie`. Restart with `POSTMATE_RETURN_RESPONSE_HEADER_VALUES=false` and confirm that all five names remain visible, with `values_disabled` for ordinary headers and `protected_header` for `Set-Cookie`. Call with `returnResponseHeaderValues: true` and verify that the result uses the same header policy as the built-in default. Check the placeholder messages and that `headerPolicy` reports the effective flag, allowlist, and configuration hint.
- Set `POSTMATE_ALLOWED_RESPONSE_HEADERS` to `X-Test-Id, SET-COOKIE` and call with `returnResponseHeaderValues: true`. Verify that the custom name is matched case-insensitively, the `Set-Cookie` value remains protected, and default allowlist names are not implicitly added. Restart with an explicitly empty allowlist and verify that no values are returned even with `returnResponseHeaderValues: true`.
- With a small response, verify that `bodyPolicy.limitBytes` reports `1048576` when neither the environment variable nor the tool argument is set. Then set `POSTMATE_MAX_RESPONSE_BODY_BYTES=2097152` and use the same response larger than 2 MiB but no larger than 3 MiB for both calls. Without an override, verify `body_limit_exceeded` and `bodyPolicy.limitBytes: 2097152`. With `maxResponseBodyBytes: 3145728`, verify that the call returns the full body and reports `bodyPolicy.limitBytes: 3145728`. Check that `bodyPolicy.hint` explains both ways to configure the limit and the hard maximum.
- Verify that both `POSTMATE_MAX_RESPONSE_BODY_BYTES` and `maxResponseBodyBytes` accept `10485760`. Verify that `POSTMATE_MAX_RESPONSE_BODY_BYTES=10485761` prevents startup without echoing the configured value, and that `maxResponseBodyBytes: 10485761` returns `invalid_arguments` without sending an HTTP request.
- Verify that the result reports `responseTimeoutPolicy.limitMs` as `30000` with neither a timeout environment value nor a tool argument. Set `POSTMATE_REQUEST_TIMEOUT_MS=45000` and verify that a call uses `45000` without an override and `1800000` with `timeoutMs: 1800000`. Check that `responseTimeoutPolicy.hint` explains both ways to configure the timeout and the maximum.
- Run the decoding checks on official full-ICU builds of the minimum supported and development Node.js versions. Verify that UTF-8 JSON containing `ż` is returned unchanged as a string when the response has `Content-Type: application/json` without a charset. Verify that `ż` also comes through when the fixture sends Windows-1250 bytes with `Content-Type: text/plain; Charset="Windows-1250"`, even with response header values disabled. Append `; charset=UTF-8` to that header and verify that the first declaration still wins. Check that the byte limit counts the original body bytes after decompression, not the UTF-8 bytes of the decoded string.
- Send two separate `Content-Type` fields declaring Windows-1250 and UTF-8, in that order, with Windows-1250 body bytes. Verify that decoding uses the first field and, with values enabled, `headers` contains only that first field value for `content-type`. Also verify that a first field without a `charset` defaults to UTF-8 and that a first field with an unsupported `charset` returns `unsupported_charset`, regardless of the valid declaration in the second field.
- Verify that an initial UTF-8 BOM is omitted but a `U+FEFF` between text characters remains. Verify that a `204` without a body returns `body: ""` and `error: null` even if an encoding declaration is unsupported.
- Verify that a UTF-8 response whose body is exactly the effective byte limit after decompression is returned in full without a tool error.
- Verify that a response one byte over the effective limit after decompression aborts with `isError: true` and `error.kind: "body_limit_exceeded"`. Use a per-call limit different from the server default. Check that the result retains the upstream status and applies the same header policy and placeholders as a completed result, returns only the prefix within the effective byte limit, and includes that limit and `bodyPolicy.hint` in the error message. Cover a limit that cuts through a multibyte character in both UTF-8 and a declared multibyte charset (for example, UTF-16LE); the result must not contain an incomplete character or a replacement character.
- Verify that `POSTMATE_REQUEST_TIMEOUT_MS=1800001` prevents startup and that `timeoutMs: 1800001` is rejected before sending an HTTP request.
- Have the fixture send headers and an initial body chunk, then stall. With a per-call timeout different from the server default, verify that the read is aborted and returns `isError: true` with `error.kind: "timeout"`, the HTTP status, headers subject to the same policy, and the body prefix already read. Check that the error message includes the effective timeout and `responseTimeoutPolicy.hint`.
- When the request times out before receiving final response headers, verify that the incomplete result still contains `headerPolicy`, `bodyPolicy`, and `responseTimeoutPolicy` and reports `code`, `headers`, and `body` as `null`.
- On both supported MCP revisions, start a call with a long timeout and have the fixture send response headers and a body chunk, then stall. Send `notifications/cancelled` with the call's request ID while keeping `stdio` open. Verify that the fixture sees the response close well before the configured deadline, that PostMate sends no JSON-RPC response for the cancelled call, and that a subsequent `tools/list` still succeeds.
- On both supported MCP revisions, start a call with a long timeout and wait until the fixture receives the request, without having it send response headers. Close PostMate's `stdin`. Verify that the fixture sees the request aborted and PostMate exits cleanly within a test bound much shorter than the configured deadline, with no JSON-RPC response for the in-flight call.
- With redirects disabled, return a `302` with a reachable `Location` and verify that PostMate returns that response as final without contacting the target. With redirects enabled, verify that a `302` without `Location` and a `304` with `Location` both remain final. Verify that a present but blank or unparseable `Location` on a `302` returns `redirect_blocked` without sending another request.
- Return a `302` with two separate `Location` fields pointing to different reachable paths on the same origin. With redirects enabled, verify that only the first path is requested. Repeat with a blank first field and a reachable second field and verify `redirect_blocked` and no follow-up request. With redirects disabled and `Location` allowlisted and enabled, verify that the returned `location` value is the first field value only.
- Enable redirects and follow a same-origin chain whose first `Location` changes the directory and whose second `Location` is a relative filename. Verify that the filename resolves against the URL of the second request, that every request uses `GET`, and that only the final response data appears in `structuredContent`.
- With `POSTMATE_MAX_REDIRECTS` unset and redirects enabled, verify that exactly six same-origin redirects followed by a final `200` succeed after seven HTTP requests. Then use a chain that requires a seventh redirect. Verify `redirect_blocked`, a message reporting the limit of six, no intermediate response data, and no eighth HTTP request.
- With `POSTMATE_MAX_REDIRECTS=1`, verify that only the initial request and one follow-up are sent and that a second redirect produces `redirect_blocked` with the configured limit. With `POSTMATE_MAX_REDIRECTS=0` and `followRedirects: true`, verify that no follow-up is sent. Verify that `POSTMATE_MAX_REDIRECTS=-1` prevents startup without echoing its value.
- Enable redirects and have the fixture redirect to a second reachable local fixture with a different hostname. Verify `error.kind: "redirect_blocked"`, no intermediate redirect data in `structuredContent`, and zero requests to the target.
- Have the fixture close the connection before sending headers. Verify that `isError: true` accompanies the same eight fields, with `error.kind: "network_error"` and `code`, `headers`, and `body` set to `null`.
- With a long PostMate timeout, have the fixture flush final headers for a response with a body, then stall before sending any body bytes. Test a first unsupported `charset` followed by a supported one (`unsupported_charset`), an unsupported `Content-Encoding` (`network_error`), and a response with both problems (`network_error`). In each case, verify that the upstream HTTP exchange is aborted and PostMate returns well before the deadline, with `isError: true`, the actual HTTP status, filtered headers, and `body: null`.
- Verify `invalid_utf8` for a fully received body with invalid UTF-8 and `invalid_body_encoding` for invalid bytes in a supported declared charset other than UTF-8. In each case, expect `isError: true`, the actual HTTP status and filtered headers, and `body: null`.

### Auggie compatibility check

**Recorded result:** Auggie CLI `1.2.3` on Windows passed both checks against loopback fixtures, with PostMate running on Node.js `26.13.1`. Each run made one `GET`; the agent reported values not supplied in the prompt:

| Scenario | Observed in the agent's final answer |
| --- | --- |
| Successful read | HTTP `207` and the complete fixture body. |
| Partial read (`isError: true`) | HTTP `203`, the exact 16-byte text prefix, `body_limit_exceeded`, and the hint identifying the startup setting, per-call override, and hard maximum. |

No text copy was needed. PostMate returns the canonical `structuredContent` with `content: []`.

Call `prototype_http_get` from Auggie against local fixtures in both scenarios below. Use fixture values not included in the prompt so that the agent must obtain them from the tool result. A protocol trace alone does not demonstrate that the fields reach the agent.

- **Successful read:** verify that the agent can report the actual HTTP `code` and complete `body`.
- **Partial read with `isError: true`:** trigger a limit error after the fixture sends headers and part of the body. Verify that the agent can report the actual HTTP `code`, partial `body`, and relevant configuration hints.

`structuredContent` remains the canonical result. If Auggie cannot see the required fields in either scenario, add a single text block in `content` containing the same JSON object serialized from the already-filtered result, as recommended for backwards compatibility by [MCP `2026-07-28`](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#structured-content) and [MCP `2025-11-25`](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#structured-content). Verify that parsing the text copy gives the same object as `structuredContent`, and repeat both Auggie checks. Record the Auggie version, the observed behavior, and whether the text copy was needed. If the agent still cannot see the required fields in either scenario, acceptance fails.

### Optional public REST API smoke check

**Recorded result:** Manual calls through the configured PostMate MCP tool passed for all three public APIs below. Each returned HTTP `200`, `error: null`, and JSON as text with the expected marker. The latest JSONPlaceholder call also confirmed that `Date` was returned and that the result used `bodyPolicy` and `responseTimeoutPolicy`.

After the required local checks, optionally verify a basic HTTPS read from Auggie against one of the public endpoints below. Set `POSTMATE_READ_URL` in the trusted launch environment and start PostMate. Restart PostMate if you choose a different URL. Invoke `prototype_http_get` without arguments, credentials, or custom request headers. Expect `code: 200`, `error: null`, and `body` containing JSON **as text** with the indicated marker. Do not assert exact formatted JSON or changing values.

| Public API | `POSTMATE_READ_URL` | Expected marker in `body` |
| --- | --- | --- |
| [JSONPlaceholder](https://jsonplaceholder.typicode.com/) | <https://jsonplaceholder.typicode.com/todos/1> | Todo with `id: 1` |
| [PokéAPI](https://pokeapi.co/docs/v2) | <https://pokeapi.co/api/v2/pokemon/ditto> | Pokémon with `name: "ditto"` |
| [Open-Meteo](https://open-meteo.com/en/docs) (non-commercial use) | <https://api.open-meteo.com/v1/forecast?latitude=52.23&longitude=21.01&current=temperature_2m> | A numeric `current.temperature_2m`, with no fixed temperature |

Record the chosen endpoint and outcome. Keep this manual check out of CI. If the external service or public network is unavailable, record it as skipped; it does not gate acceptance or replace the local checks.

## Result

Every tool result contains the same eight fields in `structuredContent` as a JSON object, not a JSON string. Keep every field present even when its value is `null`. A response read in full and successfully decoded has `error: null` even if the server returned HTTP `404` or `500`. `code` reports what the HTTP server answered; `error.kind` identifies why PostMate could not complete the read. Clients do not need to infer the failure from missing data or from the configured limits.

| Field | Value |
| --- | --- |
| `code` | HTTP status code of the final response as an integer, or `null` if its headers did not arrive. Do not substitute a PostMate error code. |
| `headers` | Object keyed by lowercase header name, with string values or omission placeholders under the response header policy. Use `{}` if the final response has no headers, and `null` if its headers did not arrive. |
| `headerPolicy` | Object with `valuesEnabled` (the effective boolean for the call), `allowedNames` (the normalized allowlist as an array of strings, excluding protected names), and `hint` (the configuration guidance below). |
| `body` | For a completed read, the full body decoded to text according to [response body decoding](#response-body-decoding). Do not parse, reformat, redact, or truncate it. Use `""` for an empty body. See [failed results](#failed-results) for partial text and `null`. |
| `bodyPolicy` | Object with `limitBytes`, the effective limit on the response body after decompression as an integer in bytes, and `hint`, the configuration guidance below. |
| `responseTimeMs` | Non-negative elapsed time in milliseconds from just before the initial HTTP request until the body is fully read or the operation stops, including any followed redirects. Use `null` if no HTTP request was attempted. |
| `responseTimeoutPolicy` | Object with `limitMs`, the effective timeout for the call as an integer in milliseconds, and `hint`, the configuration guidance below. |
| `error` | `null` for a completed read; otherwise an object with exactly `kind` and `message` as defined below. |

Use this string for `headerPolicy.hint`: `Allowlisted response header values are included by default. To omit all response header values by default, set POSTMATE_RETURN_RESPONSE_HEADER_VALUES=false before starting PostMate. For a single call, pass returnResponseHeaderValues: true to enable allowlisted values or returnResponseHeaderValues: false to omit all values. To change the allowlist, set POSTMATE_ALLOWED_RESPONSE_HEADERS to a comma-separated list of header names before starting PostMate. Setting POSTMATE_ALLOWED_RESPONSE_HEADERS to an empty string blocks all values; leaving it unset uses the built-in allowlist (Content-Type,Retry-After,Date). Each placeholder explains why the MCP server omitted the value. Protected header values are never returned.`

Use this string for `bodyPolicy.hint`: `To change the default response body limit, set POSTMATE_MAX_RESPONSE_BODY_BYTES=<bytes> before starting PostMate. For a single call, pass maxResponseBodyBytes: <bytes>. Use an integer from 1 to 10485760 bytes (10 MiB maximum). The limit counts the response body bytes PostMate reads after any HTTP decompression and before decoding them into text. It does not count characters or the size of the MCP result. The built-in default is 1048576 bytes (1 MiB).`

Use this string for `responseTimeoutPolicy.hint`: `To change the default timeout, set POSTMATE_REQUEST_TIMEOUT_MS=<ms> before starting PostMate. For a single call, pass timeoutMs: <ms>. Use an integer from 1 to 1800000 ms (30 minutes maximum). The built-in default is 30000 ms.`

Only configure an endpoint whose header names and response body are intended to be visible to the MCP client. Header names remain visible even when values are disabled. The header policy does not conceal data in the body.

### Failed results

Keep the same eight fields and set `isError: true` on the MCP tool result, even if the upstream HTTP status was `200`. Keep `headerPolicy`, `bodyPolicy`, and `responseTimeoutPolicy` populated. For `invalid_arguments`, no per-call overrides take effect: these objects report the server defaults, and `code`, `headers`, `body`, and `responseTimeMs` are `null`.

- Retain the final status and filtered headers if available. Do not return status, headers, or body from an intermediate redirect that was followed or blocked.
- For `timeout`, `body_limit_exceeded`, or `network_error`, decode only the longest valid prefix of the final response bytes already read after decompression, using the selected charset and staying within `bodyPolicy.limitBytes`. Drop any incomplete trailing sequence; do not add replacements or a truncation marker. Use `body: null` if no complete text can be decoded. Do not continue reading to fill the result.
- Use `body: null` for an invalid or unsupported `Content-Encoding`, `unsupported_charset`, `invalid_utf8`, and `invalid_body_encoding`. Keep the final `code` and filtered `headers`.

`error.kind` is the stable string for the failure and `error.message` is the corresponding English message below. Substitute the effective limit where shown and, when a hint is listed, append a space and the hint verbatim. Do not include raw inputs, redirect targets, or exception details in the error message.

| Failure | `error.kind` | Message | Append hint |
| --- | --- | --- | --- |
| PostMate's HTTP deadline expires while the MCP request is still active and no encoding declaration error takes precedence | `timeout` | `Request timed out (effective timeout: <limitMs> ms).` | `responseTimeoutPolicy.hint` |
| The response body exceeds the byte limit after decompression | `body_limit_exceeded` | `Response body exceeded the effective limit of <limitBytes> bytes.` | `bodyPolicy.hint` |
| The HTTP request fails, the response transfer or decompression fails, or `Content-Encoding` is malformed or unsupported | `network_error` | `The HTTP request or response read failed.` | — |
| The redirect target is invalid or disallowed | `redirect_blocked` | `The redirect was blocked by PostMate's redirect policy.` | — |
| Following a permitted redirect would exceed the configured count | `redirect_blocked` | `Following the redirect would exceed the effective limit of <maxRedirects> redirects. To change the limit, set POSTMATE_MAX_REDIRECTS before starting PostMate.` | — |
| The response declares a charset that cannot be used | `unsupported_charset` | `The response declares a charset that PostMate cannot use.` | — |
| The fully received response body cannot be decoded as UTF-8 when UTF-8 was selected | `invalid_utf8` | `The response body is not valid UTF-8.` | — |
| The fully received response body cannot be decoded as its supported declared charset other than UTF-8 | `invalid_body_encoding` | `The response body cannot be decoded using the declared charset.` | — |
| The call supplies unknown or invalid tool arguments | `invalid_arguments` | `Invalid arguments for prototype_http_get. Check the tool input schema.` | — |
