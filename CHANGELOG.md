# Changelog

Notable changes to PostMate are recorded here.

## [Unreleased]

### Added

- Add opt-in local HTTP history with seven-day and 200 MiB retention. Save bounded request and response bytes with known saved and runtime secrets masked before writing. The local panel can enable recording or clear entries after confirmation; MCP cannot read the history.
- Add `list_collections`, `list_operations`, and `get_operation_details` on both MCP revisions. Browse compact, paginated metadata and inspect inputs by saved operation ID without selecting a profile or sending HTTP. New OpenAPI imports retain bounded summaries and tags; existing collections remain readable.
- Add a Collections view to the interactive local settings panel. Save new root collections and nested folders in one click and browse the hierarchy across restarts without changing the saved endpoint or credentials.
- Delete a collection or folder and its contents after confirming the location and affected items. If the subtree changes before confirmation, nothing is deleted.
- Import local Swagger 2.0 and OpenAPI 3.0–3.2 JSON or YAML directly from each collection or folder using a file picker or drag and drop. Review grouped operations before confirming, then browse their input summaries. Imports add new folders without storing the source file, overwriting earlier entries, resolving external references, or sending requests.
- Select or drop up to 10 OpenAPI files in one import. Review each file before one confirmation. Each file gets its own folder; if saving stops partway through, the panel reports how many files were saved.
- Support up to 100 distinct parameters per imported operation. Warn about missing response descriptions, cyclic local references, and repeated operation IDs when operations are still readable. Keep operations distinct by method and path without modifying the source or guessing missing metadata.
- Add `list_credential_profiles` and `set_active_credential_profile` on both MCP revisions. The default is instance-local, starts unset, and is never written to settings. `http_request` uses it when the alias is omitted; an explicit alias or `null` overrides it for one call. Digest reads authenticated through the active profile can prepare writes for that same profile.
- Add separate Connection, HTTP Policies, and Credential Profiles views to the local settings panel. Review changes before saving without probing the API. HTTP Policies puts saved values directly in three editor cards and offers searchable response header suggestions, custom names, and a deliberately empty allowlist. Credential Profiles adds mode-specific forms, explicit credential reveal, and instance-local OAuth session controls. The classic forms remain available.
- Add a TLS settings view with reviewed overrides for Node's extra CA bundle and verification mode, without a restart. OAuth and Digest still require verified HTTPS. Move contextual help to tooltips next to individual settings and simplify the top bar.
- Add HTTP Digest Auth profiles with verified HTTPS, SHA-256 and SHA-512/256 (including session variants), and opt-in legacy MD5. A Digest read can answer one challenge; a write requires a matching challenge from a successful read in the same MCP instance and is never retried.
- Add opt-in OAuth 2.0 Password Credentials for legacy integrations. The confirmed token endpoint alone receives the username and password; `http_request` sends only the access token to the API and never falls back to another grant.
- Add OAuth 2.0 Authorization Code with S256 PKCE for public and confidential clients. The embedded panel signs in through a one-time loopback callback; on-demand refresh and local sign-out are isolated to the MCP instance.
- Support OAuth 2.0 Client Credentials for `http_request` aliases. Confirm the token endpoint in the local panel, verify HTTPS for both requests, and reuse an unexpired access token only within the same MCP process and profile revision.
- Add a loopback-only settings panel for confirmed configuration changes and local management of plaintext credential profiles. Keep five committed revisions for automatic recovery. MCP can return a verified panel link without exposing saved credentials.
- Let `http_request` select saved Bearer, Basic, or header API key credentials by alias for HTTPS requests. Verify TLS by default, redact literal credential reflections in results, and omit incomplete authenticated response bodies.
- Add `http_request` for seven HTTP methods against the fixed startup endpoint, with ordered query parameters, custom headers, and JSON, form, multipart, or raw request bodies. It reuses structured responses and cancellation, never follows redirects or retries, and derives the MCP input buffer from a separately configurable HTTP body limit.
- Opt-in `prototype_http_get` reads one startup-configured endpoint without loading credentials. It returns structured results, including safe header placeholders and partial text for interrupted reads, and stops HTTP work if the MCP host cancels or disconnects.
- Add per-call request headers to `prototype_http_get` for API options such as response format. Accepted values are sent unchanged; malformed fields, case-insensitive duplicates, and HTTP client-controlled fields are rejected before the request.
- Create `dist/local-data/` beside the compiled entry point at startup, without overwriting or creating configuration files.
- MCP `2026-07-28` bootstrap over `stdio`, using `@modelcontextprotocol/server` 2.4.0.
- TypeScript 5.9.3 build targeting ES2022 ESM, with Node.js 22.12.0 as the minimum and 26.13.1 pinned for development.
- Zod 4.6.7 schemas for server identity, Bearer credential profile metadata, and alias-only tool input.
- Smoke checks for compiled MCP discovery and credential schema validation.
- Fixed-message diagnostics on `stderr`, separate from MCP `stdout`, with a test that checks malformed MCP input does not leak into diagnostics.
- Auggie CLI 1.2.3 compatibility on Windows: PostMate accepts MCP `2025-11-25` initialization alongside `2026-07-28` over `stdio` and returns an empty tool list so Auggie can discover the skeleton before the first tool is added.
- AS-IS architecture and technology stack documentation in `docs/`, with a maintenance workflow to keep it aligned with the implementation.

### Changed

- **Breaking:** Replace global Connection settings with a reviewed API base URL on each credential profile. `http_request` requires a `path` and uses an explicit or active profile for both destination and authentication. Save a No Auth profile instead of passing `credentialAlias: null` to HTTP calls. Upgrades retain existing credentials but do not assign them the old destination.

- Show Add folder, Import OpenAPI, and Delete as compact icon buttons with tooltips beside collection and folder names. Import uses the primary color, and Delete uses red. Add a matching Add collection icon by Saved collections to create a top-level collection.
- Tell AI agents to leave the configured HTTP response body limit in place unless the user requests a per-call limit or a retry after a body-limit failure. Per-call overrides still cannot exceed the saved limit.
- Allow credential profile aliases of 1–255 ASCII letters, digits, spaces, hyphens, or underscores in the settings panels and MCP tools. Existing aliases remain valid; case and spaces are preserved exactly.
- Let users enter credentials directly in the interactive Add or Edit profile form. Review still shows only non-secret metadata, and credentials are submitted only on confirmation. Saved credentials are never prefilled.
- Reuse saved credential profiles at a newly configured HTTPS API endpoint without replacing them. Both panels warn about sending credentials to the new destination, including via an active profile. Managed HTTP calls now return `credential_https_required`; Digest keeps separate challenge state for each origin, and OAuth provider settings are unchanged. Existing profiles load without migration, but older builds that require `origin` cannot read profiles written in the new format and must not share the settings directory.
- **Breaking:** Rename the MCP settings-link tool from `get_settings_ui_url` to `settings` on both supported protocol versions. Update direct calls and reconnect the client after upgrading. The input, result, saved settings, and `http_request` contract are unchanged.
- Rewrite settings tooltips in plain language and use a locally available UI font with more generous line spacing. No external fonts are loaded.
- Default the HTTP request and response body limits to 1 MiB when no limit is saved. Preserve existing saved limits, the 16 MiB ceiling, and the separate MCP input budget. Clarify that the response header sharing checkbox controls which values reach the AI agent through tool results.
- Run an independent loopback settings panel inside each MCP process and close it on stdio shutdown. Standalone mode has its own five-minute listener. Keep settings shared and block direct API requests to all registered panel listeners from the same installation.
- Redact known saved credential values in `http_request` responses even without an alias, including the HTML- and JSON-escaped forms. Omit incomplete response bodies when saved credentials are present.
- Report actionable DNS, connection, TLS, and HTTP response failures from `http_request`, with an allowlisted Node.js `error.causeCode` when available. Preserve the status and filtered response data rather than exposing raw exceptions.
- Document `NODE_EXTRA_CA_CERTS` for trusting a private CA in the MCP launch environment. Honor `NODE_TLS_REJECT_UNAUTHORIZED=0` for local development, including calls with managed credentials. Keep the HTTPS requirement and response redaction in that mode.
- Rename the settings revision directory to `settings-history/` and migrate existing revisions without changing their order.
- Read `http_request` settings for each call, so saves apply without reconnecting. Keep discovery and the MCP input budget fixed while allowing the HTTP body limit to change between 1 byte and 16 MiB. Block the settings panel as an API destination before sending HTTP bytes.
- Always list both HTTP tools. When no endpoint is configured, calls report `endpoint_not_configured` without sending a request, so tool discovery no longer depends on the endpoint setting.
- Add `Date` to the default response header allowlist.
- Rename the top-level MCP result fields `bodyLimit` to `bodyPolicy` and `timeout` to `responseTimeoutPolicy`.
- Return allowlisted response header values by default. Set `POSTMATE_RETURN_RESPONSE_HEADER_VALUES=false` to omit values by default; `Set-Cookie` values remain protected.

### Removed

- Remove **Prepare request** from Collections. Imported operations still show parameters and request body types, but the panel no longer suggests example or generated values.
- Remove `prototype_http_get` and environment-based PostMate configuration. Use `http_request` with `method: "GET"` and configure the endpoint in the local panel.
- Remove redirect following from `prototype_http_get`. A `3xx` response is now final, so PostMate never contacts a second URL.

### Fixed

- Avoid rejecting unrelated local API calls because the panel's startup lock is busy. Still block a matching listener or a potentially matching listener whose binding cannot be established.
- Let already running MCP instances verify and renew a replacement settings panel without requiring another link lookup or launching a panel in the background.
- Point callers to `headerPolicy` when response header values are disabled for a call.
- Use the SDK's tool listing instead of an always-empty override, so registered tools will appear in MCP discovery.

### Verified

- Recorded completion of the Phase 7 manual browser checks in the interactive and classic settings panels.
- Recorded completion of the Phase 5 roadmap checks for browser usability, local security controls, and compatibility with existing settings and MCP clients.
- Verified HTTPS launch options and structured HTTP diagnostics on Windows with Node.js 24.14.0: type checking, build, and all 168 smoke tests passed using local fixtures.
- Verified HTTP authentication on Windows with Node.js 24.14.0: type checking, build, and all 165 smoke tests passed. Local HTTPS tests cover verified TLS, origin binding, literal response redaction, and a settings change during an in-flight handshake.
- Verified local settings on Windows with Node.js 24.14.0: type checking, build, and all 159 smoke tests passed, including local API calls during panel startup, keep-alive after panel replacement, and a worst-case JSON-escaped 16 MiB request. After making panel verification cancellable on MCP shutdown, type checking, build, and six focused tests passed. A manual endpoint change took effect on the next GET without restarting MCP; remaining browser and target-host checks are pending.
- Completed the Phase 2 request-building checks on Node.js 22.12.0 and 26.13.1: clean install, type-check, build, and all 146 smoke tests passed on both versions.
- Completed the Phase 1 baseline on full-ICU Node.js 22.12.0 and 26.13.1: clean install, type-check, build, and all 25 smoke tests passed on both versions.