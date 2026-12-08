---
title: Build and run
date_created: 2026-11-30
---

# Build and run

**Status:** Implemented (AS-IS)

## Purpose and scope

Specify how to build and start the local PostMate Model Context Protocol (MCP) server skeleton. This specification covers the executable and its startup; [trust boundaries](102_spec-architecture-trust-boundaries.md) and [host discovery](103_spec-process-verify-target-mcp-host.md) define the externally observable behavior.

## Runtime and dependencies

| Component | Requirement |
| --- | --- |
| Node.js | Support `>=22.12.0`. Pin development and routine testing to `26.13.1` in [`.node-version`](../.node-version). |
| TypeScript | Use `5.9.3` as a development dependency. Build with `tsc`. |
| MCP SDK | Use `@modelcontextprotocol/server` `2.4.0` as a runtime dependency. |
| Validation | Use Zod `4.6.7` as a runtime dependency. |
| Dependency installation | Use npm and install the committed dependency tree with `npm ci`. Keep the lockfile consistent with the manifest. |

## Build contract

- Use an ECMAScript module (ESM) package with `"type": "module"` and `dist/index.js` as the entry point.
- Compile `src/**/*.ts` and `src/**/*.mjs` from `src/` into `dist/`. Target ES2022 with the ES2022 library and TypeScript's `NodeNext` module mode. Enable JavaScript and JSON imports so the `.mjs` runtime helper and the package metadata import work in the build.
- Enable strict TypeScript checking, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, and consistent file-name casing. Skip checking declaration files and do not emit on compilation errors.
- The output includes `dist/index.js`, `dist/schemas.js`, and `dist/node-runtime.mjs`. It is not a standalone bundle; launch it with the package manifest and installed dependencies in place.

## Startup contract

1. Import the package manifest as JSON. Pass only `name` and `version` to the strict `serverConfigSchema`. Require `name` to be exactly `postmate` and `version` to be a nonempty string. If validation fails, do not start serving MCP.
2. Create `McpServer` with the validated identity and the `tools` capability. Start it using `serveStdio` and `StdioServerTransport`, with `legacy: "serve"` and `reportMcpError` as the SDK error callback. Tool discovery does not require a configured endpoint; sending HTTP does. See the [prototype](104_spec-tool-end-to-end-read.md) and [HTTP request](201_spec-tool-read-only-http-requests.md) contracts.
3. Serve MCP `2026-07-28` over `stdio`, with `2025-11-25` initialization compatibility. Credential profile metadata and alias-only tool input schemas exist, but they are not wired into server startup or any tool. Startup does not load credential values or issue HTTP requests.

## Commands and acceptance checks

Run from the repository root. The smoke suite uses compiled output and does not build it first.

| Command | Expected behavior |
| --- | --- |
| `npm ci` | Install the locked dependency tree. |
| `npm run typecheck` | Run `tsc --project tsconfig.json --noEmit` without producing artifacts. |
| `npm run build` | Run `tsc --project tsconfig.json` and emit the runnable files in `dist/`. |
| `npm run test:smoke` | Run `node --test test/build-and-run.test.mjs` against the built entry point and schemas, without needing a real API or an installed MCP host. |
| `npm start` | Start the compiled server locally with `node dist/index.js`. An MCP host launches the entry point directly instead. |

The smoke tests verify the compiled server and schemas. Running the full baseline on both Node.js versions is tracked separately in [Verify the baseline](105_spec-process-verify-baseline.md).

## Implementation references

[`package.json`](../package.json), [`package-lock.json`](../package-lock.json), [`tsconfig.json`](../tsconfig.json), [`src/index.ts`](../src/index.ts), [`src/schemas.ts`](../src/schemas.ts), and [`test/build-and-run.test.mjs`](../test/build-and-run.test.mjs).
