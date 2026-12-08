# Technology stack (AS-IS)

[Documentation index](README.md) · [Architecture](architecture.md)

## Runtime and dependencies

| Area | Technology | Role and source of truth |
| --- | --- | --- |
| Runtime | Full-ICU Node.js `>=22.12.0`; development pinned to `26.13.1` | [`package.json`](../package.json) declares the supported minimum; [`.node-version`](../.node-version) pins development. |
| Language and compiler | TypeScript `5.9.3` (`tsc`) and JavaScript `.mjs` modules using Node's built-in APIs | [`tsconfig.json`](../tsconfig.json) compiles `src/` to `dist/`, targeting ES2022 with `NodeNext` module resolution and strict type checking. The package uses ES modules. |
| MCP SDK | `@modelcontextprotocol/server` `2.4.0` | Provides `McpServer`, `serveStdio`, and `StdioServerTransport`. The [entry point](../src/index.ts) enables the legacy handshake alongside modern discovery. |
| MCP protocol | `2026-07-28` discovery; `2025-11-25` initialization compatibility | JSON-RPC over `stdio`. Both revisions are covered by the [smoke tests](../test/build-and-run.test.mjs). |
| Validation | Zod `4.6.7` | Validates [server identity and credential schemas](../src/schemas.ts) and generates both input JSON Schemas from the [prototype schema](../src/read-config.ts) and the [HTTP request schema](../src/http-request-config.ts) used to validate arguments. |
| HTTP and decoding | Node `http`, `https`, `buffer`, `crypto`, `stream`, `zlib`, and `TextDecoder` | Encode request bodies, send one request without following redirects, read individual response header fields, and limit bytes after decompression. Require full ICU for the supported text encodings. |
| Packages | npm with a committed [`package-lock.json`](../package-lock.json) | Use `npm ci` to install the locked dependency tree. [`package.json`](../package.json) lists the direct dependencies and scripts. |
| Tests | Built-in `node:test` and `node:assert/strict` | Imports compiled schemas and starts the compiled entry point as a child process for protocol and HTTP checks. HTTP fixtures listen only on loopback; no external API or installed MCP host is required for the automated suite. |

## Build and verification

Run these commands from the repository root with the pinned development version of Node.js:

| Command | Purpose |
| --- | --- |
| `npm ci` | Install the locked dependencies. |
| `npm run typecheck` | Check TypeScript without emitting files. |
| `npm run build` | Compile the entry point and supporting modules into `dist/`. |
| `npm run test:smoke` | Validate schemas and run the protocol and loopback HTTP tests against fresh build output. Run the build first; this script does not build. |

`dist/index.js` is the executable entry point, not a standalone bundle: it uses the package manifest and installed dependencies. `npm start` is the local launch script. An MCP host should run `node` and pass the absolute path to `dist/index.js` directly, as described in the [project README](../README.md).

The [host discovery specification](../spec/103_spec-process-verify-target-mcp-host.md) records manual discovery checks without an endpoint. The [read tool specification](../spec/104_spec-tool-end-to-end-read.md#auggie-compatibility-check) defines separate host checks with the tool enabled.

## Outside the current stack

The application has no destination catalog, OpenAPI importer, persistent store, or credential-loading backend.
