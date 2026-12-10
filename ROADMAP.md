## 🗺️ Roadmap

PostMate is a local-first Model Context Protocol (MCP) server that turns your AI agent into a full-featured HTTP & API client directly inside your chat workflow.

### Phase 1: MCP Skeleton Read-Only MVP 🛡️
*Prove that the MCP host can run a real API request safely before exposing a general-purpose HTTP tool.*

[Phase 1 specification](spec/100_spec-architecture-phase-1-mcp-skeleton-read-only-mvp.md)

- [x] [Build and run](spec/101_spec-infrastructure-build-and-run.md)
- [x] [Define trust boundaries](spec/102_spec-architecture-trust-boundaries.md)
- [x] [Verify the target MCP host](spec/103_spec-process-verify-target-mcp-host.md)
- [x] [Deliver one end-to-end read](spec/104_spec-tool-end-to-end-read.md)
- [x] [Verify the baseline](spec/105_spec-process-verify-baseline.md)

**Exit criterion:** The verified MCP host can execute the configured read.

### Phase 2: General HTTP Client 🚀
*Build on the first read to support general HTTP requests.*

[Phase 2 specification](spec/200_spec-design-phase-2-general-http-client-and-user-approval.md)

- [x] [Build and inspect requests](spec/201_spec-tool-read-only-http-requests.md)
- [x] [Local settings UI](spec/202_spec-design-local-settings-ui.md), including retirement of `prototype_http_get`. Endpoint changes without an MCP restart verified; [remaining acceptance checks](spec/202_spec-design-local-settings-ui.md#acceptance-and-tests) are tracked separately.
- [x] [Support common authentication](spec/203_spec-tool-http-authentication.md): No Auth (existing default), Bearer Token (pre-issued), Basic Auth, and API key in a header

**Exit criterion:** Integration tests verify the supported HTTP methods and request formats.

### Phase 3: In-Process Settings Panel
*Run the local settings panel inside each MCP server process. Share saved settings, not sessions.*

[Phase 3 specification](spec/300_spec-architecture-phase-3-in-process-settings-panel.md)

- [x] Host one loopback panel per MCP instance and return only that instance's link
- [x] Preserve standalone configuration and shared settings; retire cross-process panel discovery and keep-alive, and retain API destination blocking through an installation-local listener registry
- [x] Verify independent panel lifecycles and the unchanged MCP interface with two running instances

**Exit criterion:** Two MCP instances using the same installation have separate, process-owned panels and share saved settings without sharing runtime session state. Existing tool schemas and authentication modes are unchanged.

### Phase 4: Advanced HTTP Authentication 🔐
*Extend the existing credential profiles for service access, user-delegated access, and legacy integrations.*

[Phase 4 specification](spec/400_spec-design-phase-4-advanced-http-authentication.md)

- [x] Provider-neutral OAuth 2.0 Client Credentials for service access
- [x] OAuth 2.0 Authorization Code with PKCE for user access through the instance's local browser panel, without cross-instance sessions
- [x] Opt-in OAuth 2.0 Password Credentials (Direct Access Grant) for legacy providers
- [x] HTTP Digest Auth
- [ ] AWS SigV4 (conditional follow-up when a specific AWS integration requires it)

**Exit criterion:** Verify all three OAuth grants and Digest end to end without changing existing authentication behavior or exposing secrets to MCP. SigV4 does not block the next phase.

### Phase 5: Professional Settings Panel ⚙️
*Make the local browser panel easy to set up, use, and troubleshoot without changing the MCP contract.*

[Phase 5 specification](spec/500_spec-design-phase-5-professional-settings-panel.md)

- [x] Organize endpoint and HTTP policy settings into accessible, responsive forms with clear validation and save feedback
- [x] Improve credential profile management and OAuth sign-in status using the Phase 4 field labels
- [ ] Verify browser usability, local security controls, and compatibility with existing settings and MCP clients
- [ ] After panel acceptance, choose a clearer name for `get_settings_ui_url` (candidate: `get_settings_panel_url`). Agree on a compatibility plan for existing MCP clients and workflows before renaming. Keep `http_request` unchanged.

**Progress:** Connection, HTTP Policies, and Credential Profiles have separate review and confirmation flows. The classic panel remains available. Browser accessibility and usability checks are still pending; the panel work does not rename any MCP tools.

**Exit criterion:** Users can configure an endpoint, manage profiles, and update HTTP policies in the local browser. Saved changes apply without an MCP restart, and existing security boundaries remain in place.

### Phase 6: OpenAPI Discovery 🧠
*Use API descriptions to discover operations and prepare requests, not to grant access.*

[Phase 6 specification](spec/600_spec-tool-phase-6-openapi-discovery.md)

- [ ] Import and validate local specs
- [ ] Prepare payloads and parameters
- [ ] Extend import after the local flow is working (follow-up; does not block Phase 7)

### Phase 7: Local-First Collections, Environments & Export 📂
*Make API requests reusable without making project files a source of permissions or secrets.*

[Phase 7 specification](spec/700_spec-data-phase-7-local-first-collections-environments-and-export.md)

- [ ] Add project-local collections and environments
- [ ] Expose discoverable metadata
- [ ] Export collections and requests
- [ ] Add in-memory history and caching

### Phase 8: Request Chaining, Assertions & Session State ⚡
*Support multi-step API workflows without returning server-side session values to the model.*

[Phase 8 specification](spec/800_spec-design-phase-8-request-chaining-assertions-and-session-state.md)

- [ ] Add response assertions
- [ ] Chain requests with scoped state
- [ ] Keep cookie-based sessions across tool calls

### Phase 9: GraphQL Support
*Build on the HTTP client to support GraphQL.*

[Phase 9 specification](spec/900_spec-tool-phase-9-graphql-support.md)

- [ ] Support queries, mutations, and schema introspection
