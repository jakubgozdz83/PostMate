## 🗺️ Roadmap

PostMate is a local-first Model Context Protocol (MCP) server that turns your AI agent into a secure, full-featured HTTP & API client directly inside your chat workflow.

### Phase 1: MCP Skeleton & Secure Read-Only MVP 🛡️
*Prove that the MCP host can run a real API request safely before exposing a general-purpose HTTP tool.*

- [x] **Build and run:** Use Node.js 22.12+ as the minimum and Node.js 26.13.1 LTS for development and routine tests. Compile TypeScript 5.9.3 to ES2022 ESM with `tsc`; start the compiled server with `npm start`. Use MCP `2026-07-28` with `@modelcontextprotocol/server` 2.4.0 over `stdio`. Validate configuration, credential profiles, and MCP tool arguments with Zod 4.6.7.
- [x] **Define trust boundaries:** Keep destination permissions and credential bindings in trusted user configuration, not in MCP tool arguments, collections, or imported specs. Keep `stdio` protocol output separate from sanitized diagnostics. Out-of-band credentials stay out of the MCP interface; this is not isolation from other processes running with the same OS permissions.
- [x] **Verify the target MCP host:** Auggie CLI `1.2.3` on Windows discovered PostMate over `stdio` when configured to launch `node` with the absolute path to the standard `dist/index.js`. Auggie reported `0 tools available`, as expected for the skeleton.
  - PostMate retains MCP `2026-07-28` and supports the `2025-11-25` `initialize` flow used by Auggie. Smoke tests cover discovery and an empty `tools/list` response on both revisions.
  - A manual check with the Augment plugin for IntelliJ IDEA also discovered PostMate and reported `No tools are available for this MCP server`, as expected for the skeleton.
  - In a manual check with GitHub Copilot, `MCP: List Servers` showed PostMate as `Running`, and the startup log reported `Discovered 0 tools`.
- [ ] **Secure outbound requests:** Use one shared policy. Prefer native `fetch()` if the transport can enforce the policy on the minimum and development Node versions. Deny unapproved origins, check the IP address actually used by the connection (not just a separate DNS lookup), and block loopback, private, and link-local destinations unless explicitly allowed by trusted local policy. Reject redirects initially and enforce deadlines and a streaming response size limit. Do not enable outbound requests until these controls are verified.
- [ ] **Resolve credential aliases locally:** For the MVP, load one Bearer profile from a `credential-profiles.json` file selected in trusted launch settings, without auto-loading it from the workspace. Store only metadata in the profile, including the alias, the exact HTTPS origin, and the environment variable name. Read the credential value only from the host-provided environment; defer `credentials.env`. The model provides only the alias. PostMate checks the exact origin before attaching the credential.
- [ ] **Deliver one end-to-end read:** Expose one explicitly approved read-only operation whose method and endpoint are fixed in trusted user configuration. Return the status and only explicitly approved response fields. Keep raw headers, raw bodies, and exception details out of MCP results and logs. Remove known echoed secrets from returned fields and withhold response content when it cannot be safely returned.
- [ ] **Verify the baseline:** Add regression tests alongside each implementation step using `node:test` against the compiled output. Run typechecking, build, MCP startup, and the regression suite on the minimum and development Node versions. Cover rejection of unapproved destinations and redirects, enforcement of address checks and request limits, and rejection of cross-origin alias use. Use synthetic credentials to verify that errors, logs, and MCP results do not expose them.

**Exit criterion:** The verified MCP host can execute the configured read, and the security tests pass before arbitrary requests or writes are exposed. Keep extending these tests in every later phase.

### Phase 2: General HTTP Client & User Approval 🚀
*Expand the secure request path rather than giving new tools a separate way to access the network.*

- [ ] **Require human approval before exposing writes:** Bind confirmation to the specific request and obtain it through a trusted user interface supported by the target host or provided by PostMate. For generic HTTP requests, require confirmation for `POST`, `PUT`, `PATCH`, `DELETE`, and operations not known to be read-only. If approval is unavailable or the request changes, do not send it. Do not automatically retry writes.
- [ ] **Build and inspect requests:** Support `GET`, `HEAD`, `OPTIONS`, `POST`, `PUT`, `PATCH`, and `DELETE`; query parameters, allowed custom headers, JSON, multipart, URL-encoded, and raw bodies. Return status, latency, sanitized headers, and bounded JSON, XML, or text output. Do not let caller-supplied headers override the destination or server-managed credentials.
- [ ] **Support common authentication profiles:** Add Bearer, Basic Auth, and API keys in configured headers through the same alias mechanism. Evaluate OS credential storage as a later option behind the same profile interface.
- [ ] **Export individual requests to cURL:** Produce copyable commands with placeholders for credentials and without sensitive values.

**Exit criterion:** All request formats use the same network and credential policies, and integration tests show that unapproved writes never reach the target.

- [ ] **Add local credential setup (follow-up):** After choosing protected credential storage, provide a short-lived, loopback-only form outside the MCP channel with `Host`/`Origin` checks, CSRF protection, and no readback of saved values. This does not block Phase 2 completion.

### Phase 3: OpenAPI Discovery 🧠
*Use API descriptions to discover operations and prepare requests, not to grant access.*

- [ ] **Import and validate local specs:** Use `@scalar/openapi-parser` 0.29.29 for Swagger 2.0 and OpenAPI 3.0–3.2 in JSON/YAML. Read specs from `openapi-specs/` and resolve only `$ref` references within the same document. Verify that external references are rejected without reading additional files or making network requests. List available operations and summarize their inputs.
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
