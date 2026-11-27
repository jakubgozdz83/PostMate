## 🗺️ Roadmap

PostMate is a local-first Model Context Protocol (MCP) server that turns your AI agent into a secure, full-featured HTTP & API client directly inside your chat workflow.

### Phase 1: Security Foundation, Tech Stack & Core Skeleton 🛡️
*Zero-trust credential handling (bypassing the LLM context) and core MCP server architecture.*
- [ ] **Out-of-band credential injection:** Pass secrets via MCP host `env` configuration, local `.env` files, or OS Keychain without ever exposing raw values to the AI agent
- [ ] **Variable aliasing & response redaction:** Allow the AI to reference secret placeholders (e.g., `{{POSTMATE_SECRET_KEY}}`) while scrubbing sensitive headers (`Authorization`, `X-API-Key`, `Set-Cookie`) and echoed tokens from logs and tool outputs
- [ ] **Automated security test suite:** Unit and integration tests (`node:test` + `tsx`) verifying zero credential leakage into LLM-readable responses, error stack traces, or debug dumps
- [ ] **Tech stack & MCP server skeleton:** Core TypeScript (Node.js 22+) implementation using `@modelcontextprotocol/sdk` (`stdio` transport), `zod` schema validation, and native `fetch`
- [ ] **Human-in-the-loop (HITL) & SSRF guardrails:** Domain allowlisting (blocking unauthorized internal/private network access) and confirmation prompts for state-changing methods (`POST`, `PUT`, `DELETE`)

### Phase 2: Core HTTP Client & Response Inspection 🚀
*Essential capabilities for executing and debugging API requests from chat.*
- [ ] Support for all standard HTTP methods (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`)
- [ ] Flexible payload and parameter builder (Query params, custom headers, JSON, `multipart/form-data`, URL-encoded, and raw text)
- [ ] Structured response inspection (HTTP status codes, latency metrics, response headers, and formatted JSON/XML/text bodies)
- [ ] Authentication helpers (`Bearer Token`, `Basic Auth`, `API Key`, custom header injection) backed by isolated secret aliases

### Phase 3: Local-First Collections & Environments 📂
*Git-friendly API workflows stored directly in your project repository.*
- [ ] Multi-environment variable switching (`dev`, `staging`, `prod`) resolved locally by the MCP server
- [ ] Plain-text local request collections (`JSON` / `YAML`) designed for clean Git diffs and version control
- [ ] MCP Resources exposing available collection names, endpoint summaries, and secret alias keys (names only, never values) to the AI agent
- [ ] Session request history & response caching in the local MCP process

### Phase 4: OpenAPI Discovery & Spec Interoperability 🧠
*Automatic API comprehension and portability.*
- [ ] Import and parse `OpenAPI 3.x` / `Swagger` specifications from local files or remote URLs
- [ ] Auto-generate valid request payloads and parameter templates from JSON Schema definitions
- [ ] Export executed chat requests and collections to standard `cURL` commands or `OpenAPI` snippets

### Phase 5: Request Chaining & Automated Assertions ⚡
*Multi-step API workflows and verification.*
- [ ] Request chaining (extract tokens or IDs from a `POST /auth/login` response into isolated server memory and inject them into subsequent calls without exposing them to the LLM)
- [ ] Lightweight response assertions (status code checks, JSON path validation, latency thresholds)
- [ ] GraphQL query, mutation, and schema introspection support
- [ ] Local cookie jar & stateful session persistence across tool calls

---

💡 **Have an idea or security suggestion?** Feel free to [open an issue](../../issues) or start a discussion!