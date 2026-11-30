# PostMate
PostMate is a local-first Model Context Protocol (MCP) server that turns your AI agent into a full-featured HTTP & API client directly inside your chat workflow.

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

- PostMate does not load application configuration from the working directory or accept it through MCP.
- `stdout` carries only MCP messages. PostMate reports MCP protocol and transport errors on `stderr` without including raw inputs or exception details.

See the [AS-IS documentation](docs/README.md) for the architecture and technology stack, [CHANGELOG.md](CHANGELOG.md) for notable changes, and [ROADMAP.md](ROADMAP.md) for upcoming work.
