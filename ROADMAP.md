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
- [ ] Export individual requests to cURL

**Exit criterion:** Integration tests verify the supported HTTP methods and request formats.

**Later, outside Phase 2:** Provider-neutral OAuth 2.0: Client Credentials for service access, Authorization Code with PKCE for user access, and an opt-in password grant (called Direct Access Grant in Keycloak) for legacy deployments. AWS SigV4 follows when an AWS integration needs it. See [authentication priorities](spec/203_spec-tool-http-authentication.md#supported-and-anticipated-modes).

### Phase 3: OpenAPI Discovery 🧠
*Use API descriptions to discover operations and prepare requests, not to grant access.*

[Phase 3 specification](spec/300_spec-tool-phase-3-openapi-discovery.md)

- [ ] Import and validate local specs
- [ ] Prepare payloads and parameters
- [ ] Extend import after the local flow is working (follow-up; does not block Phase 4)

### Phase 4: Local-First Collections, Environments & Export 📂
*Make API requests reusable without making project files a source of permissions or secrets.*

[Phase 4 specification](spec/400_spec-data-phase-4-local-first-collections-environments-and-export.md)

- [ ] Add project-local collections and environments
- [ ] Expose discoverable metadata
- [ ] Export collections and requests
- [ ] Add in-memory history and caching

### Phase 5: Request Chaining, Assertions & Session State ⚡
*Support multi-step API workflows without returning server-side session values to the model.*

[Phase 5 specification](spec/500_spec-design-phase-5-request-chaining-assertions-and-session-state.md)

- [ ] Add response assertions
- [ ] Chain requests with scoped state
- [ ] Keep cookie-based sessions across tool calls

### Phase 6: GraphQL Support
*Build on the HTTP client to support GraphQL.*

[Phase 6 specification](spec/600_spec-tool-phase-6-graphql-support.md)

- [ ] Support queries, mutations, and schema introspection
