## 🗺️ Roadmap

PostMate is a local-first Model Context Protocol (MCP) server that turns your AI agent into a secure, full-featured HTTP & API client directly inside your chat workflow.

### Phase 1: MCP Skeleton & Secure Read-Only MVP 🛡️
*Prove that the MCP host can run a real API request safely before exposing a general-purpose HTTP tool.*

- [ ] **Build and run:** Use Node.js 22.12+ as the minimum and Node.js 26.13.1 LTS for development and routine tests. Compile TypeScript 5.9.3 to ES2022 ESM with `tsc`; start the compiled server with `npm start`. Use MCP `2026-07-28` with `@modelcontextprotocol/server` 2.4.0 over `stdio`. Validate configuration, credential profiles, and MCP tool arguments with Zod 4.6.7.
- [ ] **Define trust boundaries:** Keep destination permissions and credential bindings in trusted user configuration, not in MCP tool arguments, collections, or imported specs. Keep `stdio` protocol output separate from sanitized diagnostics. Out-of-band credentials stay out of the MCP interface; this is not isolation from other processes running with the same OS permissions.
- [ ] **Secure outbound requests:** Use native `fetch()` behind one shared policy. Deny unapproved destinations, check the resolved address used by the connection, and block loopback, private, and link-local destinations unless explicitly allowed by trusted local policy. Reject redirects initially and enforce deadlines and a streaming response size limit. Verify that the transport can enforce these controls before enabling outbound requests.
- [ ] **Resolve credential aliases locally:** Read values from host-provided environment variables or a private `credentials.env` outside the workspace with restricted permissions. Keep alias mappings, authentication types, and approved origins (scheme, host, port) in `credential-profiles.json`, without secret values. The model provides only the alias; PostMate checks the exact origin and injects the configured header only over HTTPS.
- [ ] **Deliver one end-to-end read:** Expose an explicitly approved read-only operation against a configured API, with one credential type to prove the flow. Sanitize sensitive headers, known echoed secrets, and diagnostics before any result reaches MCP or logs. Withhold response content when it cannot be safely returned.
- [ ] **Verify the baseline:** Use `node:test` with `tsx` 4.23.15 for unit and integration tests. Check typechecking, build, and MCP startup on the minimum and development Node versions. Test the end-to-end flow with synthetic credentials, including rejection of unapproved destinations, redirects, and cross-origin alias use, and verify that errors, logs, and MCP results do not expose the test secrets.

**Exit criterion:** A supported MCP host can execute the configured read, and the security tests pass before arbitrary requests or writes are exposed. Keep extending these tests in every later phase.

### Phase 2: General HTTP Client & User Approval 🚀
*Expand the secure request path rather than giving new tools a separate way to access the network.*

- [ ] **Require human approval before exposing writes:** Bind confirmation to the specific request and obtain it through a trusted user interface supported by the target host or provided by PostMate. For generic HTTP requests, require confirmation for `POST`, `PUT`, `PATCH`, `DELETE`, and operations not known to be read-only. If approval is unavailable or the request changes, do not send it. Do not automatically retry writes.
- [ ] **Build and inspect requests:** Support `GET`, `HEAD`, `OPTIONS`, `POST`, `PUT`, `PATCH`, and `DELETE`; query parameters, allowed custom headers, JSON, multipart, URL-encoded, and raw bodies. Return status, latency, sanitized headers, and bounded JSON, XML, or text output. Do not let caller-supplied headers override the destination or server-managed credentials.
- [ ] **Support common authentication profiles:** Add Bearer, Basic Auth, and API keys in configured headers through the same alias mechanism. Evaluate OS credential storage as a later option behind the same profile interface.
- [ ] **Add local credential setup:** Provide a short-lived, loopback-only form outside the MCP channel with `Host`/`Origin` checks, CSRF protection, and no readback of saved values.
- [ ] **Export individual requests to cURL:** Produce copyable commands with placeholders for credentials and without sensitive values.

**Exit criterion:** All request formats use the same network and credential policies, and integration tests show that unapproved writes never reach the target.

### Phase 3: OpenAPI Discovery 🧠
*Use API descriptions to discover operations and prepare requests, not to grant access.*

- [ ] **Import and validate local specs:** Use `@scalar/openapi-parser` 0.29.29 for Swagger 2.0 and OpenAPI 3.0–3.2 in JSON/YAML. Read specs from `openapi-specs/` and resolve internal `$ref` references. List available operations and summarize their inputs.
- [ ] **Prepare payloads and parameters:** Prefer documented examples, then generate templates for a supported subset of schema features. Verify generated payloads against the applicable schema dialect before calling them valid; report unsupported constructs instead of guessing. Execution goes through the same HTTP and approval path as a manually prepared request.
- [ ] **Extend import after the local flow is working:** Add explicitly approved URL imports and external `$ref` references through controlled loaders. Restrict local reads to the approved directory and apply the outbound policy to remote reads without forwarding API credentials. This follow-up does not block completion of the local flow or the start of Phase 4.

### Phase 4: Local-First Collections, Environments & Export 📂
*Make approved API requests reusable without making project files a source of permissions or secrets.*

- [ ] **Add project-local collections and environments:** Store reusable requests, including those prepared from OpenAPI, as JSON/YAML under `collections/`, with locally resolved `dev`, `staging`, and `prod` variables. Keep files suitable for Git and use aliases rather than secret values. Switching environments does not bypass destination checks, credential scope, or user approval.
- [ ] **Expose discoverable metadata:** Publish collection names, endpoint summaries, and credential alias names through MCP Resources.
- [ ] **Export collections and requests:** Export saved requests and collections to cURL with the same sanitization as individual exports. Convert executed requests and saved collections into OpenAPI snippets without including secret values.
- [ ] **Add in-memory history and caching:** Retain sanitized session history with explicit bounds. Cache only eligible, sanitized read responses, honoring cache directives and isolating entries by environment and credential context. Set an expiry and size limits; keep authenticated response caching off by default. Do not persist raw responses or secrets. No database is required.

### Phase 5: Request Chaining, Assertions & Session State ⚡
*Support multi-step API workflows without returning server-side session values to the model.*

- [ ] **Add response assertions:** Check status, JSONPath expressions, and latency without copying sensitive response values into assertion failures.
- [ ] **Chain requests with scoped state:** Extract named IDs or tokens into bounded, expiring in-memory state scoped to the workflow and approved destination. Expose only references to the model. Apply network policy and any required approval to each step; clear chain state when the workflow ends or expires.
- [ ] **Keep cookie-based sessions across tool calls:** Start with an in-memory cookie jar isolated by profile and session; enforce cookie scope and expiry, and keep cookie values out of model-visible output and logs. Decide separately whether sessions should survive a restart. Choose a library and protected storage format before adding opt-in persistence.

### Phase 6: GraphQL Support
*Build on the secured HTTP client; GraphQL is not a prerequisite for OpenAPI or request chaining.*

- [ ] Support queries, mutations, and schema introspection with the same credential and destination policies. For the dedicated GraphQL path, confirm mutations and operations that cannot be established as read-only, regardless of HTTP method. The generic HTTP approval rules still apply to the generic tool.

---

💡 **Have an idea or security suggestion?** Feel free to [open an issue](../../issues) or start a discussion!