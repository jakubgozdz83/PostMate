---
title: 'HTTP requests'
date_created: 2026-12-01
---

# HTTP requests

**Status:** Implemented and verified in Phase 2; configuration and prototype references below describe the original milestone.

`http_request` is a Model Context Protocol (MCP) tool for sending HTTP requests to a path on the selected profile's API. See [Phase 9 profile-based HTTP destinations](900_spec-design-phase-9-operation-discovery-and-local-http-history.md#profile-based-http-destinations) for the current destination, migration, and alias rules. Older startup configuration requirements and acceptance criteria below are historical.

[202 — Local settings UI](202_spec-design-local-settings-ui.md) supersedes the original startup settings and discovery behavior here. It retires `prototype_http_get`, rejects configured queries, reads saved settings for each call, and applies the transport formula below to the fixed 16 MiB ceiling. The current HTTP body default is 1 MiB, independent of the transport budget. The HTTP methods, body formats, and response handling still apply.

[400 — Advanced HTTP Authentication](400_spec-design-phase-4-advanced-http-authentication.md#digest-auth) adds one exception to REQ-003: a Digest read may send one authenticated follow-up to a usable `401` challenge. Writes are never retried.

[Phase 7](700_spec-tool-phase-7-origin-agnostic-credential-profiles.md) lets a selected credential profile use the currently saved HTTPS endpoint without an origin match. It does not change the request schema or give callers control over the destination.

## 1. Purpose & scope

This specification covers the entire **Build and inspect requests** item in Phase 2: `GET`, `HEAD`, `OPTIONS`, `POST`, `PUT`, `PATCH`, and `DELETE`, plus query parameters, non-secret custom request headers, request bodies, and structured responses. Reuse the prototype's HTTP behavior where applicable without changing `prototype_http_get` or its configuration. Credential loading and destination selection are out of scope.

## 2. Definitions

- **HTTP**: Hypertext Transfer Protocol. **HTTPS** is HTTP over Transport Layer Security (TLS).
- **MCP**: Model Context Protocol, the interface through which a host lists and calls PostMate tools.
- **URL**: Uniform Resource Locator. An **origin** is its scheme, hostname, and effective port; it does not include a path, query, or fragment.

## 3. Requirements, constraints & guidelines

- **REQ-001 — Methods:** Send exactly the requested method. `GET`, `HEAD`, and `OPTIONS` do not send a request body. `POST`, `PUT`, and `PATCH` accept an optional body. `DELETE` is supported without a body because HTTP defines no generally applicable semantics for a `DELETE` body. Reject `body` on a method that does not support it, even if the supplied body would encode to zero bytes.
- **REQ-002 — Destination:** Use the endpoint from `POSTMATE_READ_URL`. The caller cannot supply or replace the initial URL, scheme, host, port, or path. The optional `query` argument only appends query parameters for the current call; it does not modify the configured URL for later calls.
- **REQ-003 — No redirects or retries:** Make at most one HTTP request per call, as in the [prototype](104_spec-tool-end-to-end-read.md#redirect-policy). Treat every `3xx` as the final response; do not interpret `Location` as a destination. Do not automatically retry any method, including after a timeout or connection failure.
- **REQ-004 — Request headers:** Reuse the [prototype's request header rules](104_spec-tool-end-to-end-read.md#request-headers). Reject `Host`, `Content-Length`, `Transfer-Encoding`, `Trailer`, `Connection`, `Keep-Alive`, `TE`, `Upgrade`, and `Expect` case-insensitively; the HTTP client controls these fields. Reject malformed headers and names that differ only in casing, even when their values match. Return `invalid_arguments` before sending a request. Send all other valid values without rewriting or applying the response header policy.
- **SEC-001 — Secret values:** MCP tool arguments are visible to the calling side; they are not a private credential channel. Do not put secrets in the endpoint or in `query`, `headers`, or `body` arguments. The [authentication contract](203_spec-tool-http-authentication.md) defines selection by non-secret alias and prevents caller headers from overriding managed credentials.
- **SEC-002 — Result visibility:** Share response header values with the AI agent only through the MCP tool result and only when enabled and allowlisted in [202](202_spec-design-local-settings-ui.md#settings-file-fields). `Set-Cookie` values are always omitted. Disabling sharing omits values, not names, subject to response filtering. Do not copy outgoing headers or request bodies into the result or diagnostics. Apply [203's credential redaction](203_spec-tool-http-authentication.md#responses-with-a-managed-credential) with or without an alias.
- **REQ-005 — Deadline and cancellation:** Apply one deadline to the HTTP exchange, including sending the request body and reading the response. Apply the response body limit in REQ-006. Use the [existing cancellation and transport-closure behavior](104_spec-tool-end-to-end-read.md#cancellation-and-transport-closure): stop the upload or response read without sending a late reply. For `HEAD`, complete after the final headers without applying the response body limit to the advertised `Content-Length` or decoding a body. A timeout, connection failure, or cancellation does not prove that a write had no effect.
- **REQ-006 — HTTP body size:** Apply the configured HTTP body limit separately to the request and response, regardless of method. The built-in default is 1 MiB (1,048,576 bytes). The saved `httpBodyLimitBytes` setting can raise or lower it within 1 byte to 16 MiB. Count actual body bytes, not characters, HTTP headers, transfer framing, or the MCP message size. A body exactly at its effective limit is within the limit.
- **SEC-003 — Write availability:** Once the endpoint is configured, all seven methods are available. PostMate does not require a separate write enablement setting or per-request approval. The MCP host may apply its own controls. Do not advertise `http_request` as read-only. Configure it only where writes from the calling MCP host are acceptable; a fixed URL restricts the destination, not what the API does with the request.

### What counts toward the body limit

- **Request:** Validate and encode supported bodies before sending any HTTP request. Count the bytes that will be sent as the HTTP body. For a raw Base64 input, count the decoded bytes, not the Base64 text. For multipart, count the complete multipart body, including its part headers and boundaries. Apply the saved limit. An invalid or oversized request body returns `invalid_arguments` without sending a request.
- **Response:** Count the bytes actually received after HTTP decompression and before text decoding. Do not use the advertised `Content-Length` as a substitute for measuring the body. Use the saved limit unless the call specifies a lower `maxResponseBodyBytes`. Exceeding the effective limit returns `body_limit_exceeded` under the existing response rules. `GET` has no request body; its response uses the same counting rule as a `POST` response.

## 4. Interfaces & data contracts

### Startup configuration and discovery

The original milestone read `POSTMATE_READ_URL` at startup and advertised both `prototype_http_get` and `http_request`. The current settings and discovery rules are defined in [202](202_spec-design-local-settings-ui.md#stable-mcp-tool-discovery).

The original milestone reused the [prototype's defaults and overrides](104_spec-tool-end-to-end-read.md#defaults-and-overrides) for timeout and response header visibility. [202](202_spec-design-local-settings-ui.md#settings-file-fields) replaces the startup settings, including `POSTMATE_HTTP_MAX_BODY_BYTES`, with saved settings used by new calls.

### MCP stdio message limit

The SDK's `maxBufferSize` bounds the **serialized bytes buffered on input**. That includes JSON-RPC fields, Base64 text, JSON escaping, and the line delimiter. It is distinct from the HTTP body limit in REQ-006 and is not a separate user setting.

- Set the SDK's `StdioServerTransport` `maxBufferSize` using `max(10485760, 6 * (L + 1) + 65536)` bytes. The original rule used the configured HTTP limit for `L`; [202](202_spec-design-local-settings-ui.md#stable-mcp-tool-discovery) fixes `L` at the 16 MiB ceiling independently of the saved limit or endpoint. The factor of six covers worst-case JSON string escaping, which can be larger than Base64. The extra body byte lets the boundary test reach tool validation, and the 64 KiB allowance covers JSON-RPC framing and other arguments. The 10 MiB floor is part of the transport formula, not the default HTTP body limit.
- The allowance is part of the total input budget, not a separate limit on headers or query arguments. A compact call with a body at the configured limit and up to 64 KiB of other serialized bytes must fit. A per-call response limit does not change the transport budget. This option controls PostMate's input buffer, not limits imposed by an MCP host.
- Return `invalid_arguments` for an oversized HTTP request body only when the call reaches tool validation. If the serialized input exceeds the SDK buffer, let the SDK report a transport error and close the transport. Do not send an HTTP request or a structured tool result. Keep diagnostics fixed and do not echo the input.

### MCP tool input

Advertise a strict input object and validate calls without coercion or partial overrides. `method` and `path` are required; all other fields are optional. Reject unknown fields, including `url` and `followRedirects`.

| Field | Contract |
| --- | --- |
| `method` | Exactly `GET`, `HEAD`, `OPTIONS`, `POST`, `PUT`, `PATCH`, or `DELETE`, in uppercase. |
| `path` | Required path starting with one `/` on the profile's origin. Absolute URLs, queries, fragments, and paths that resolve to a different origin are invalid. |
| `credentialAlias` | Non-secret alias of the saved profile for this call, selecting the destination and authentication. Omit to use this instance's active alias. Select a No Auth profile for calls without managed credentials; `null` is not accepted. |
| `query` | Array of two-element `[name, value]` string pairs, appended in order using `application/x-www-form-urlencoded` encoding. If omitted or empty, the request has no query. |
| `headers` | Object mapping HTTP field names to string values. When omitted or empty, send no custom headers. Apply REQ-004 and the body-specific `Content-Type` rules below. |
| `body` | A strict object selected by `type`. Allowed only for `POST`, `PUT`, and `PATCH`. When omitted, send no body and add no default `Content-Type`. |
| `timeoutMs` | Integer `1`–`1800000`; built-in default `30000`. |
| `maxResponseBodyBytes` | Positive integer no higher than the saved HTTP body limit. When omitted, use the saved limit. A larger value is `invalid_arguments`. This argument does not affect the request limit. |
| `returnResponseHeaderValues` | Boolean; when omitted, use the saved value (built-in default `true`). Only allowlisted, non-protected values may be returned. The call cannot override the allowlist. |

The MCP server instructions, tool description, and `maxResponseBodyBytes` schema description tell agents to omit the argument by default. Set it only when the user explicitly requests a response body limit or asks to retry a call that returned `body_limit_exceeded`. This is guidance for callers; server-side validation still enforces the saved ceiling and does not infer user intent.

When appending non-empty `query`, add `?` if the startup URL has no query delimiter. If the query delimiter is the last character (an empty query), or the existing query ends in `&`, reuse that separator; otherwise append `&`. When `query` is omitted or empty, preserve the existing request target, including any trailing `?` or `&`.

Preserve repeated query names, including when a supplied pair has the same name as a configured parameter. PostMate does not replace, merge, or deduplicate values. The target API decides how it interprets repeated names.

### Request body encoding

| `body.type` | Other fields | Bytes sent | Default `Content-Type` |
| --- | --- | --- | --- |
| `json` | `value`: any JSON value, including `null` | Serialize once as JSON and encode as UTF-8. A string value is a JSON string, not pre-serialized JSON. | `application/json` |
| `urlencoded` | `fields`: array of two-element `[name, value]` string pairs | Apply `application/x-www-form-urlencoded` encoding in pair order, including repeated names. | `application/x-www-form-urlencoded` |
| `multipart` | `parts`: non-empty array of text or file part objects as defined below | Encode as `multipart/form-data` per RFC 7578, preserving part order and repeated names. | `multipart/form-data` with a boundary generated by PostMate |
| `raw` | `encoding`: `utf8` or `base64`; `data`: string | Encode the string as UTF-8 or decode it as bytes, respectively. Do not parse or reformat the content. | `text/plain; charset=utf-8` for `utf8`; `application/octet-stream` for `base64` |

- Reject unknown body and multipart part properties. For Base64 inputs, accept the standard RFC 4648 alphabet with canonical padding, without whitespace or a data URL prefix. The empty string represents zero bytes.
- A multipart text part has `type: "text"`, `name`, and a string `value` encoded as UTF-8. Send `Content-Type: text/plain; charset=utf-8` in each text part so the API knows how to decode it; see [RFC 7578 §4.5](https://www.rfc-editor.org/rfc/rfc7578.html#section-4.5).
- A multipart file part has `type: "file"`, `name`, `filename`, and `data` containing Base64 bytes. It may include `contentType`, a media type in `type/subtype` form without parameters; otherwise use `application/octet-stream`. In either part type, `name` and any `filename` must be non-empty printable ASCII strings without `"` or `\`; reject path separators in `filename`. Use the file name only in part metadata. Do not open a local file or fetch a remote resource.
- For `multipart`, reject a caller-supplied top-level `Content-Type` (any casing); the HTTP client sets it with the same boundary it uses to encode the body. Choose a boundary that does not occur within any part. For the other formats, use the default only when no custom `Content-Type` is given; otherwise pass the validated caller value unchanged. The caller is responsible for choosing a type that matches the encoded bytes, such as `application/json-patch+json` for a JSON Patch document.
- When a `body` is present, set `Content-Length` from the encoded byte length, including `0` for an empty body. If `body` is omitted for `POST`, `PUT`, or `PATCH`, send `Content-Length: 0` with no request body and no default `Content-Type`, in line with [RFC 9110 §8.6](https://www.rfc-editor.org/rfc/rfc9110.html#section-8.6). A caller cannot set the length or substitute transfer framing.

### MCP tool output

Reuse the [eight-field structured result](104_spec-tool-end-to-end-read.md#result): `code`, `headers`, `headerPolicy`, `body`, `bodyPolicy`, `responseTimeMs`, `responseTimeoutPolicy`, and `error`. Return it in `structuredContent` with `content: []`. A completed `HEAD` returns `body: ""`. Other responses use the existing text decoding and partial-read rules, except that [calls with saved credentials](203_spec-tool-http-authentication.md#responses-with-a-managed-credential) omit incomplete bodies. Do not parse or reformat JSON or XML. A completed HTTP response is not a PostMate error solely because of its HTTP status, including `3xx`, `4xx`, and `5xx`.

For `http_request`, `bodyPolicy.limitBytes` reports the effective response limit. Its `hint` describes the saved `httpBodyLimitBytes`, the 1 MiB (1,048,576 bytes) built-in default, and when to use a per-call override. The `body_limit_exceeded` message adds retry guidance: do not retry automatically, because a write may already have changed state. On a user-requested retry, prefer dropping an earlier lower override. If the previous call already used the saved ceiling, ask the user to request less data or change the saved limit.

Keep [MCP protocol errors separate from structured tool failures](104_spec-tool-end-to-end-read.md#request-and-argument-validation) and reuse the [prototype's failure contract](104_spec-tool-end-to-end-read.md#failed-results). If an argument fails validation, send no HTTP request and return `invalid_arguments`, with `isError: true`, startup defaults in the policy fields, and `code`, `headers`, `body`, and `responseTimeMs` set to `null`. Use the message `Invalid arguments for http_request. Check the tool input schema.` Do not echo the URL, supplied headers, request body, or raw exception details in diagnostics or failure messages.

#### Transport and response diagnostics

`error` is `null` for a completed HTTP response, even when the API returns `4xx` or `5xx`. Otherwise, use `error.kind` for the PostMate failure, `error.message` for fixed human-readable guidance, and optional `error.causeCode` for an exact Node.js error code selected from a fixed allowlist. An unrecognized cause gets a phase-specific failure without `causeCode`. Never copy raw exception messages, URLs, certificate details, stacks, or parser packets into tool results or PostMate diagnostics.

| `error.kind` | Meaning and examples |
| --- | --- |
| `dns_lookup_failed` | Hostname resolution failed, e.g. `ENOTFOUND` or `EAI_AGAIN`. |
| `connection_refused`, `connection_unreachable`, `connection_failed` | TCP could not connect; distinguish refusal (`ECONNREFUSED`), an unreachable peer or network, and other connection failures. |
| `tls_certificate_untrusted` | Node could not establish trust in the certificate chain, e.g. `UNABLE_TO_VERIFY_LEAF_SIGNATURE`. Direct users to **Extra CA Certificates** in the TLS panel or `NODE_EXTRA_CA_CERTS` in the MCP launch environment. |
| `tls_ca_file_invalid` | PostMate could not load the saved local CA file or replace the launch bundle on this runtime. Do not expose paths or raw filesystem errors in the tool result. |
| `tls_hostname_mismatch` | Certificate does not cover the configured name or IP (`ERR_TLS_CERT_ALTNAME_INVALID`). |
| `tls_certificate_expired`, `tls_certificate_not_yet_valid`, `tls_certificate_invalid` | The certificate is expired, not valid yet, or invalid for another recognized reason, such as revocation. |
| `tls_handshake_failed` | Other failure during TLS negotiation. An HTTPS request sent to a plaintext HTTP port can produce `ERR_SSL_WRONG_VERSION_NUMBER` or `ERR_SSL_PACKET_LENGTH_TOO_LONG`, depending on OpenSSL. |
| `http_exchange_failed` | Connection or HTTP parser failed before final response headers. |
| `response_read_failed`, `response_decompression_failed` | Headers arrived but the body transfer or decompression failed. |
| `unsupported_content_encoding` | `Content-Encoding` is malformed or specifies an unsupported coding. Check before the charset. |

Keep the existing timeout, body-limit, text-decoding, and preflight failures, including cancellation and deadline precedence. For connection failures without final headers, `code`, `headers`, and `body` are `null`; do not put PostMate or Node diagnostic codes in `code`. After final headers, retain the received status and apply the ordinary header visibility rules and [credential redaction](203_spec-tool-http-authentication.md#responses-with-a-managed-credential). Keep a valid decoded partial prefix for transfer, decompression, timeout, or body-limit failures only if the settings snapshot contains no saved credentials. Unsupported content encoding and decoding failures return `body: null`.

#### TLS launch policy

Verify HTTPS certificates and hostnames by default. For new PostMate connections, saved TLS overrides take priority over the MCP server's launch variables. `tlsExtraCaCerts` replaces the launch `NODE_EXTRA_CA_CERTS` bundle, retaining Node's base roots; an invalid saved bundle fails the connection. An unset override inherits Node's startup behavior, so changing a launch variable still requires a restart. The panel override requires Node 22.15+ and a Node-managed trust store.

For local development only, `tlsRejectUnauthorized: false` (or launch `NODE_TLS_REJECT_UNAUTHORIZED=0` when inherited) disables verification for No Auth, Bearer, Basic and header API key requests. A peer could impersonate the configured server and obtain credentials. Setting `tlsRejectUnauthorized: true` requires verification even if the launch variable is `0`. OAuth and Digest always verify TLS. Neither setting is an MCP tool argument. The managed credential rules in [203](203_spec-tool-http-authentication.md#requirements-and-constraints) still apply.

#### Early final responses

If a final HTTP response arrives before the request body has finished sending, read it without waiting for the upload to finish. Apply the same deadline, cancellation, header filtering, and response body rules as for any other response.

- If the response is fully read and successfully decoded, return its status, filtered headers, and body with `error: null`. Unsent request bytes or a write error must not turn that completed response into a tool failure.
- If the response cannot be fully read, retain the received status and filtered headers. Report the applicable [response failure](#transport-and-response-diagnostics), such as `response_read_failed` or `timeout`, with any valid partial body allowed by that contract.
- Release the remaining upload resources without delaying the result. Do not retry or send a follow-up request. Host cancellation still aborts the exchange without a tool result.

## 5. Acceptance criteria

- **AC-001 — Startup and discovery:** On both supported MCP revisions, list both tools with identical schemas whether `POSTMATE_READ_URL` is unset or valid, with other settings unchanged. With no endpoint, both calls return `endpoint_not_configured`, even for a write, and send no HTTP. An invalid configured URL prevents startup without being echoed. `http_request` is not advertised as read-only. With a configured endpoint, a valid write to the fixture succeeds without a write flag or approval exchange on both revisions.
- **AC-002 — Methods and wire behavior:** The configured loopback fixture observes each of the seven methods, the configured path, and the unchanged value of a synthetic custom header. Each method works with `body` omitted and sends zero body bytes in that case. For `POST`, `PUT`, and `PATCH` without a body, assert that the fixture receives `Content-Length: 0` and no default `Content-Type`. `HEAD` succeeds with an empty result body even when the advertised `Content-Length` exceeds the response body limit.
- **AC-003 — Argument validation:** Run the [tool argument test matrix](#tool-argument-test-matrix). Verify the advertised schema and distinguish malformed MCP calls from invalid tool arguments. For each rejected argument set that reaches tool validation, assert `invalid_arguments`, `isError: true`, no HTTP request, `null` for `code`, `headers`, `body`, and `responseTimeMs`, and startup policies without partial overrides. Errors and diagnostics must not include supplied values.
- **AC-004 — No redirects or retries:** For each supported method, return a `3xx` and its normally filtered headers and body (`""` for `HEAD`) without another request, even when `Location` is reachable. Include a `307` or `308` for a write with a body. For a write that times out or loses its connection after the fixture observes it, assert that no retry is sent.
- **AC-005 — Response and cancellation:** Verify that the response header policy applies independently of the outgoing custom headers. Check a complete text response, an HTTP error status with no tool error when fully read, a decompressed response-body limit failure, a timeout, and host cancellation. Verify that a stalled upload or response read is aborted without a late reply on host cancellation. Keep regression coverage for `prototype_http_get`.
- **AC-006 — Query serialization:** Assert these exact raw request targets at the fixture:
  - Startup target `/items?q=a%20b` with `query: [["page", "2"], ["q", "c d"], ["q", "e+f"]]` sends `/items?q=a%20b&page=2&q=c+d&q=e%2Bf`.
  - Startup target `/items?` with `query: [["page", "2"]]` sends `/items?page=2`.
  - Startup target `/items?q=a%20b&` with `query: [["page", "2"]]` sends `/items?q=a%20b&page=2`.
  - For each startup target above, both omitting `query` and passing `query: []` send that exact startup target unchanged.
- **AC-007 — Request body encoding:** Exercise a body on each of `POST`, `PUT`, and `PATCH`. Compare fixture bytes and header values for JSON with non-ASCII text, URL-encoded fields with repeated names, multipart text and binary file parts, and both raw encodings. Include a multipart text part with value `Zażółć gęślą jaźń` and assert its exact UTF-8 bytes and per-part `Content-Type: text/plain; charset=utf-8`. Check the default media types, a caller-supplied JSON Patch media type, and the generated multipart boundary. Confirm that `Content-Length` counts HTTP body bytes.
- **AC-008 — Default HTTP body limit:** With no saved limit or per-call override, send a raw Base64 `POST` through MCP over `stdio` and assert that the fixture receives all 1,048,576 decoded bytes. Send one additional decoded byte and expect `invalid_arguments` without an HTTP request. Verify that both `GET` and `POST` accept responses with exactly 1 MiB of valid text bytes and report `body_limit_exceeded` for one additional byte. Use a compressed response to verify that the limit counts decompressed bytes.
- **AC-009 — Configured HTTP body limit:** Use a saved `httpBodyLimitBytes` below 1 MiB and verify both limits use the saved value. Then set it above 1 MiB and verify that a request and a response larger than 1 MiB succeed within the saved limit. Verify that a smaller `maxResponseBodyBytes` changes only the response limit and a larger override returns `invalid_arguments` before sending. Run the [HTTP body-limit edge cases](#http-body-limit-edge-cases) at small configured limits as well as the real default boundary in AC-008.
- **AC-010 — MCP transport buffer:** Save a 16 MiB HTTP body limit. Send a raw UTF-8 body at that limit whose control characters expand to six bytes each in JSON-RPC and verify that the fixture receives only the original 16 MiB of body bytes. Separately, exceed the fixed MCP input buffer and verify a fixed transport diagnostic, no tool result, and no HTTP request. See [202](202_spec-design-local-settings-ui.md#stable-mcp-tool-discovery).
- **AC-011 — Early final responses:** Send a `POST` whose upload is still in progress when the fixture returns a complete `413` with a short text body. Verify that PostMate returns `code: 413`, that body, and `error: null` without waiting for the fixture to consume the rest of the upload. Repeat with the fixture flushing the `413` headers, sending only part of its declared response body, then closing the connection. Verify that PostMate retains `code: 413` and the filtered headers and returns `response_read_failed`. Assert that neither case triggers a second HTTP request.
- **AC-012 — Transport diagnostics:** Check that a refused TCP connection, wrong HTTPS port, untrusted certificate, certificate name mismatch, and expired or not-yet-valid certificates have distinct diagnostic kinds and recognized cause codes. A malformed HTTP response must not expose raw parser data. Exercise malformed `Content-Encoding` and decompression failures and verify that received status and filtered headers remain available. Use local fixtures, not live APIs.

## 6. Test automation strategy

Add focused `node:test` cases against the compiled server. Use local fixtures that record the method, raw request target before query parsing, request body bytes, request count, and selected synthetic headers. Use a second fixture on a different port to verify that PostMate does not follow a `Location` pointing there. Do not require public APIs, real credentials, or an installed MCP host for the automated suite. Use table-driven cases with one invalid condition at a time. Exercise the relevant combinations of method, body format, and limit rather than taking the Cartesian product of all arguments. Check schema discovery and MCP protocol errors on both revisions; the detailed matrix exercises the shared tool handler.

### Tool argument test matrix

| Input | Accepted cases and assertions | Rejected cases |
| --- | --- | --- |
| Call and advertised schema | An argument object containing only `method` works. Verify that `method` is the only required field, that the schema advertises the seven methods and all optional fields, and that the outer object rejects extra fields. | Omitted `arguments` or `{}` lacks the required method and produces `invalid_arguments`. Unknown fields such as `url` and `followRedirects` do the same. `arguments` explicitly set to `null`, an array, or a scalar is a malformed MCP request: expect JSON-RPC `Invalid params`, not a structured tool error. None sends HTTP. |
| `method` | Verify the HTTP method sent for all seven uppercase values. | Reject unsupported, lowercase, and empty strings, and non-string values. |
| `query` | Omitted and `[]`; empty names and values; repeated names in order; Unicode, spaces, and literal `+` and `&`. Check the raw request target, including AC-006. | Reject a non-array, a non-array entry, entries with fewer or more than two elements, and a non-string name or value. |
| `headers` | Omitted and `{}`; pass valid names and unchanged string values, including an empty value. | Reject non-objects or arrays, non-string values, malformed names or values, every reserved name in REQ-004 including mixed casing, and case-insensitive duplicates even with identical values. Reject top-level `Content-Type` for multipart. |
| `body` and method | Omitted on all seven methods; at least one non-empty body on each of `POST`, `PUT`, and `PATCH`. | Reject a supplied body on each of `GET`, `HEAD`, `OPTIONS`, and `DELETE`, including a body that would encode to zero bytes. On a body-capable method, reject `null`, arrays, scalars, unknown or missing `type`, and wrong or extra fields in the chosen variant. |
| `body.type: json` | Test an object, an array, a number, a boolean, a string, and explicit `value: null`. Compare serialized bytes; a string must be sent as a JSON string. | Reject missing `value` and extra properties of the body wrapper. |
| `body.type: urlencoded` | Empty `fields`, empty names and values, and repeated names with Unicode or reserved characters. Compare encoded bytes and order. | Reject missing `fields`, non-arrays, malformed tuples, or non-string elements. |
| `body.type: multipart` | Text and binary file parts in order, repeated names, and a file with and without `contentType`. Check bytes, part headers, and the generated boundary. | Reject missing or empty `parts`, invalid part objects, missing required or extra fields, empty or invalid `name` or `filename`, path separators in `filename`, malformed file media types or parameters, and invalid file Base64. |
| `body.type: raw` | UTF-8 text and decoded Base64 bytes, including empty `data` for both encodings and Base64 with and without required padding. | Reject missing or unsupported `encoding`, missing or non-string `data`, and Base64 with URL-safe characters, invalid length or padding, whitespace, or a data URL prefix. |
| `timeoutMs` | Omitted, a valid startup default, and per-call values `1` and `1800000`. Check the effective policy, not whether a 1 ms request necessarily completes. | Reject `0`, negative values, `1800001`, fractions, numeric strings, `null`, and other non-number types. |
| `maxResponseBodyBytes` | Omitted, `1`, an intermediate value, and exactly the saved limit. Check the effective policy and that the request limit is unchanged. | Reject `0`, negative values, one byte above the saved limit, fractions, numeric strings, `null`, and other non-number types. |
| `returnResponseHeaderValues` | Omitted with either saved value, and both boolean overrides. Verify the effective flag and that names stay visible subject to response filtering. With values disabled, all values are omitted; with values enabled, only allowlisted, non-protected values are returned. | Reject non-booleans, including `0`, `"false"`, and `null`. |

Include a mixed case with valid per-call timeout, response limit, and header-visibility overrides plus an unrelated invalid argument. Verify that none of the overrides takes effect. After a rejected tool call, a subsequent valid call must still work.

### HTTP body-limit edge cases

- **Request bytes:** For JSON, URL-encoded data, multipart, and both raw encodings, verify that an encoded body of one byte below or exactly at a small configured limit is sent with the correct `Content-Length`. A body one byte above the limit returns `invalid_arguments` and is not sent. A fixture may reuse the same encoded body and vary the configured limit around its byte length. Control the multipart boundary length for this test; include a case where the field or file bytes fit alone but its multipart headers and delimiters push the full body over the limit. For UTF-8 and Base64, assert the byte count rather than the input string length.
- **Response bytes:** On both `GET` and `POST`, verify that a response one byte below or exactly at the effective limit completes. One byte above returns `body_limit_exceeded` with the upstream status, filtered headers, effective `bodyPolicy.limitBytes`, and only the valid text prefix within the limit. Include an empty response, a response with no `Content-Length`, a compressed response whose compressed bytes fit but decompressed bytes exceed the limit, and a cut inside a multibyte UTF-8 character. The result must not include a partial character or a replacement character.
- **Minimum and precedence:** At a saved limit of `1`, cover bodies of zero, one, and two bytes. Lower the response limit for one call and send a request body larger than that lower limit but within the saved limit. Verify that the fixture receives the full request and only the response is limited. Verify that omitting the override on the next call restores the saved limit. A response override above the saved limit is an argument error, not a response read failure.
- **Settings validation:** Verify the omitted default, valid saved limits up to 16 MiB, and rejection of invalid limits such as zero, fractions, or 16 MiB plus one byte. Follow [202](202_spec-design-local-settings-ui.md#settings-file-fields) for persistence and recovery.

## 7. Rationale & context

A single startup endpoint keeps destination selection outside MCP tool arguments, as in `prototype_http_get`. It does not make writes read-only or guarantee which effects the API will have. Reusing the response and transport behavior keeps both tools consistent without changing prototype calls.

Later increments will introduce a server-managed destination catalog and associate credentials with catalog entries. This increment does not introduce a catalog, destination selection, or credential loading.

## 8. Dependencies & external integrations

Use the existing full-ICU Node.js runtime, MCP SDK, and schema validation stack. Configure the existing SDK transport using the [MCP stdio message limit](#mcp-stdio-message-limit) contract; no SDK upgrade, new dependency, or external service is required. For automated tests, all HTTP destinations are loopback fixtures.

## 9. Examples & edge cases

- With `POSTMATE_READ_URL=https://api.example.test/items?q=a%20b`, a call with `method: "GET"` and `query: [["page", "2"]]` targets `/items?q=a%20b&page=2`, not `/items?q=a+b&page=2`.
- With a configured `lang=pl`, supplying `["lang", "en"]` as a query pair sends both values as `?lang=pl&lang=en`. The API may use the first, last, or both values.
- With `POSTMATE_HTTP_MAX_BODY_BYTES=1048576`, a `HEAD` response advertising `Content-Length: 2097152` can succeed because no response body is read.
- Sending `Accept: application/json` as a request header works even if `returnResponseHeaderValues: false` is set. That flag affects only the headers returned in the MCP result.
- A `POST` with `body: {"type":"json","value":{"name":"sample"}}` sends `{"name":"sample"}` with the default `Content-Type: application/json`. A `DELETE` targets the configured resource without a request body.
- A `POST` times out after the fixture receives the request. PostMate reports `timeout` and does not repeat the request; the record may already have been created.

## 10. Validation criteria

Run `npm ci`, `npm run typecheck`, `npm run build`, and `npm run test:smoke` on both [supported verification versions](105_spec-process-verify-baseline.md). The following results were confirmed on Windows using the official Node.js x64 distributions:

| Node.js | `npm ci` | `npm run typecheck` | `npm run build` | `npm run test:smoke` |
| --- | --- | --- | --- | --- |
| `22.12.0` (minimum) | Passed | Passed | Passed | 146/146 passed |
| `26.13.1` (development) | Passed | Passed | Passed | 146/146 passed |

These results complete **Build and inspect requests**. Authentication is a separate Phase 2 item.

## 11. Related specifications

- [Phase 2 — General HTTP Client](200_spec-design-phase-2-general-http-client-and-user-approval.md)
- [Phase 1 — End-to-end read and response contract](104_spec-tool-end-to-end-read.md)
- [Phase 1 — Trust boundaries](102_spec-architecture-trust-boundaries.md)
