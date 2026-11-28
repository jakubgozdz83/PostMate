# PostMate
PostMate is a local-first Model Context Protocol (MCP) server that turns your AI agent into a secure, full-featured HTTP & API client directly inside your chat workflow.

## Development

Use Node.js 26.13.1 for development (see `.node-version`). The minimum supported version is Node.js 22.12.0.

```sh
npm ci
npm run typecheck
npm run build
npm run test:smoke
npm start
```

The current skeleton serves MCP `2026-07-28` and accepts the MCP `2025-11-25` `initialize` handshake over `stdio`. It returns an empty tool list, makes no HTTP requests, and does not load credential values.

Configure `node` as the command and the absolute path to `dist/index.js` as its argument. Launch the compiled entry point directly so npm's startup banner does not appear on the protocol stream. On Windows, Auggie CLI `1.2.3` discovers the server and reports `0 tools available`, which is expected.

## Trust boundaries

- Set `POSTMATE_TRUSTED_CONFIG` only in launch settings you control. Its value is JSON, for example `{"allowedOrigins":["https://api.example.com"]}`. Entries are exact HTTP(S) origins (scheme, host, and port), not URLs with paths or query strings. An unset variable grants no destinations; an invalid value prevents startup. This setting does not enable HTTP requests yet.
- MCP tool input, project collections, and imported API specs are request data, not sources of destination permissions or credential bindings. PostMate does not auto-load configuration from the working directory. Credential bindings will come from a user-controlled profile file; tools will accept aliases, never credential values or environment-variable names. Do not put secret values in `POSTMATE_TRUSTED_CONFIG`.
- `stdout` carries only MCP messages. PostMate reports protocol and startup diagnostics on `stderr` without including raw inputs or exception details.
- Keeping credentials out of MCP does not isolate them from other processes with the same OS permissions. Use launch settings and a PostMate installation that untrusted workspace automation cannot modify.

See [CHANGELOG.md](CHANGELOG.md) for notable changes and [ROADMAP.md](ROADMAP.md) for upcoming work.
