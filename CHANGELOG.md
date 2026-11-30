# Changelog

Notable changes to PostMate are recorded here.

## [Unreleased]

### Added

- MCP `2026-07-28` server skeleton over `stdio`, using `@modelcontextprotocol/server` 2.4.0. No HTTP tools or credential loading are enabled yet.
- TypeScript 5.9.3 build targeting ES2022 ESM, with Node.js 22.12.0 as the minimum and 26.13.1 pinned for development.
- Zod 4.6.7 schemas for server identity, Bearer credential profile metadata, and alias-only tool input.
- Smoke checks for compiled MCP discovery and credential schema validation.
- Fixed-message diagnostics on `stderr`, separate from MCP `stdout`, with a test that checks malformed MCP input does not leak into diagnostics.
- Auggie CLI 1.2.3 compatibility on Windows: PostMate accepts MCP `2025-11-25` initialization alongside `2026-07-28` over `stdio` and returns an empty tool list so Auggie can discover the skeleton before the first tool is added.
- AS-IS architecture and technology stack documentation in `docs/`, with a maintenance workflow to keep it aligned with the implementation.

### Fixed

- Use the SDK's tool listing instead of an always-empty override, so registered tools will appear in MCP discovery.