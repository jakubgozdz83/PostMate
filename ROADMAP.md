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
*Make the local browser panel easy to set up, use, and troubleshoot. Keep the HTTP request contract unchanged.*

[Phase 5 specification](spec/500_spec-design-phase-5-professional-settings-panel.md)

- [x] Organize endpoint and HTTP policy settings into accessible, responsive forms with clear validation and save feedback
- [x] Improve credential profile management and OAuth sign-in status using the Phase 4 field labels
- [ ] Verify browser usability, local security controls, and compatibility with existing settings and MCP clients
- [x] Rename the settings-link tool to `settings`. Keep the same input and result, update direct callers to the new name, and reconnect clients after upgrading.

**Progress:** Connection, HTTP Policies, Credential Profiles, and TLS have separate review and confirmation flows. The classic panel remains available. Browser accessibility and usability checks are still pending.

**Exit criterion:** Users can configure an endpoint, manage profiles, and update HTTP policies in the local browser. Saved changes apply without an MCP restart, and existing security boundaries remain in place.

### Phase 6: Active Credential Profiles 🔑
*Let users and AI agents discover saved profiles and explicitly choose a default for one MCP instance without exposing credentials.*

[Phase 6 specification](spec/600_spec-tool-phase-6-active-credential-profiles.md)

- [x] Add `list_credential_profiles` and `set_active_credential_profile` on both supported MCP revisions, with an in-memory default that starts unset
- [x] Apply the instance default and per-call overrides in `http_request`; verify isolation, restart, profile removal, and credential protection
- [x] Document the request behavior in MCP discovery, the README, and the changelog

**Exit criterion:** Each MCP instance can explicitly set or clear its own default without changing settings or another instance. Startup and restart leave it unset, the panel continues to manage saved profiles only, and existing credential and destination safeguards remain in place.

### Phase 7: Origin-Agnostic Credential Profiles
*Allow saved profiles to be reused after changing the API endpoint without binding them to a specific HTTPS origin.*

[Phase 7 specification](spec/700_spec-tool-phase-7-origin-agnostic-credential-profiles.md)

- [x] Remove the profile origin field and support legacy settings and recovery
- [x] Remove the per-profile origin check; keep HTTPS mandatory and preserve OAuth and Digest safeguards
- [ ] Finish [manual browser verification](spec/700_spec-tool-phase-7-origin-agnostic-credential-profiles.md#7-manual-browser-verification-pending) of both updated panels; automated panel coverage and documentation are in place

**Exit criterion:** The same saved profile can be used with a different allowed HTTPS endpoint without editing the profile. Managed HTTP requests remain blocked, and a Digest write still requires an authenticated read at its own origin.

### Phase 8: OpenAPI Discovery 🧠
*Build a local collection hierarchy first, then use API descriptions to organize operations and prepare requests, not to grant access.*

[Phase 8 specification](spec/800_spec-tool-phase-8-openapi-discovery.md)

- [ ] Create and browse persistent root collections and nested folders in the local settings panel
- [ ] Import and validate local specs into a selected collection or folder
- [ ] Prepare payloads and parameters
- [ ] Extend import after the local flow is working (follow-up; does not block Phase 9)

### Phase 9: Local-First Collections, Environments & Export 📂
*Make API requests reusable without making project files a source of permissions or secrets.*

[Phase 9 specification](spec/900_spec-data-phase-9-local-first-collections-environments-and-export.md)

- [ ] Extend the Phase 8 collection hierarchy with project-local files and environments
- [ ] Expose discoverable metadata
- [ ] Export collections and requests
- [ ] Add in-memory history and caching

### Phase 10: Request Chaining, Assertions & Session State ⚡
*Support multi-step API workflows without returning server-side session values to the model.*

[Phase 10 specification](spec/1000_spec-design-phase-10-request-chaining-assertions-and-session-state.md)

- [ ] Add response assertions
- [ ] Chain requests with scoped state
- [ ] Keep cookie-based sessions across tool calls

### Phase 11: GraphQL Support
*Build on the HTTP client to support GraphQL.*

[Phase 11 specification](spec/1100_spec-tool-phase-11-graphql-support.md)

- [ ] Support queries, mutations, and schema introspection
