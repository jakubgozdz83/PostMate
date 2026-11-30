# Changelog

Notable changes to PostMate are recorded here.

## [Unreleased]

### Added

- Opt-in `prototype_http_get` reads one startup-configured endpoint without authentication or caller-controlled request headers. It returns structured results, including safe header placeholders and partial text for interrupted reads, and stops HTTP work if the MCP host cancels or disconnects.
- Create `dist/local-data/` beside the compiled entry point at startup, without overwriting or creating configuration files.
- MCP `2026-07-28` bootstrap over `stdio`, using `@modelcontextprotocol/server` 2.4.0.
- TypeScript 5.9.3 build targeting ES2022 ESM, with Node.js 22.12.0 as the minimum and 26.13.1 pinned for development.
- Zod 4.6.7 schemas for server identity, Bearer credential profile metadata, and alias-only tool input.
- Smoke checks for compiled MCP discovery and credential schema validation.
- Fixed-message diagnostics on `stderr`, separate from MCP `stdout`, with a test that checks malformed MCP input does not leak into diagnostics.
- Auggie CLI 1.2.3 compatibility on Windows: PostMate accepts MCP `2025-11-25` initialization alongside `2026-07-28` over `stdio` and returns an empty tool list so Auggie can discover the skeleton before the first tool is added.
- AS-IS architecture and technology stack documentation in `docs/`, with a maintenance workflow to keep it aligned with the implementation.

### Changed

- Add `Date` to the default response header allowlist.
- Rename the top-level MCP result fields `bodyLimit` to `bodyPolicy` and `timeout` to `responseTimeoutPolicy`. Tool arguments and error kinds are unchanged.
- Return allowlisted response header values by default. Set `POSTMATE_RETURN_RESPONSE_HEADER_VALUES=false` to omit values by default; `Set-Cookie` values remain protected.

### Fixed

- Point callers to `headerPolicy` when response header values are disabled for a call.
- Reject non-HTTP(S) redirect targets before sending a follow-up request, even if the URL reports the same origin as the configured endpoint.
- Use the SDK's tool listing instead of an always-empty override, so registered tools will appear in MCP discovery.

### Verified

- Completed the Phase 1 baseline on full-ICU Node.js 22.12.0 and 26.13.1: clean install, type-check, build, and all 25 smoke tests passed on both versions.