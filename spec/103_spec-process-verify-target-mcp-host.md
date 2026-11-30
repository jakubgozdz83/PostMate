---
title: Verify the target MCP host
date_created: 2026-11-30
---

# Verify the target MCP host

**Status:** Implemented (AS-IS)

## Purpose and scope

Define how a host starts and discovers the compiled Model Context Protocol (MCP) skeleton. The target host is Auggie CLI `1.2.3` on Windows. The discovery checks below run without a configured read endpoint and expect an empty tool list. Discovery and execution with an endpoint are covered by [Deliver one end-to-end read](104_spec-tool-end-to-end-read.md).

## Host launch contract

- Set the host command to `node` and use the absolute path to the project's compiled `dist/index.js` as its argument. Build the entry point as described in [Build and run](101_spec-infrastructure-build-and-run.md).
- Use newline-delimited JSON-RPC 2.0 over `stdin` and `stdout`. Launch the entry point directly, not through `npm start`, to keep npm's startup banner off the protocol stream. Diagnostics go to `stderr` as specified in [Define trust boundaries](102_spec-architecture-trust-boundaries.md).

## Discovery contract

```mermaid
sequenceDiagram
    participant Host as MCP host
    participant Server as PostMate
    alt MCP 2026-07-28
        Host->>Server: server/discover
        Server-->>Host: Server identity and tools capability
        Host->>Server: tools/list
        Server-->>Host: Empty tool list
    else MCP 2025-11-25 compatibility
        Host->>Server: initialize
        Server-->>Host: Negotiated revision, identity, and tools capability
        Host->>Server: notifications/initialized
        Host->>Server: tools/list
        Server-->>Host: Empty tool list
    end
```

### MCP `2026-07-28`

1. Send `server/discover`. In the smoke-test requests, `params._meta` carries `io.modelcontextprotocol/protocolVersion` set to `2026-07-28` and `io.modelcontextprotocol/clientCapabilities` set to an empty object.
2. Expect `supportedVersions` to list only `2026-07-28`, the `tools` capability to be present, and `_meta["io.modelcontextprotocol/serverInfo"].name` to be `postmate`. The older initialization flow is supported separately from this advertised version list.
3. Call `tools/list` with the same protocol metadata and expect `tools: []`. For both responses, the SDK includes `resultType: "complete"`, a non-negative integer `ttlMs`, and a `cacheScope` of `private` or `public`.

### MCP `2025-11-25`

1. Send `initialize` with `protocolVersion: "2025-11-25"`, client capabilities, and client info. Expect the same protocol revision in the result, a `serverInfo.name` of `postmate`, and the `tools` capability.
2. Send `notifications/initialized`, then call `tools/list`. Expect `tools: []` and no protocol diagnostics for this valid exchange.

## Acceptance checks and recorded evidence

The [automated smoke tests](../test/build-and-run.test.mjs) start `dist/index.js` as a child process with piped streams and an empty environment. They verify both exchanges, including matching JSON-RPC response IDs. Closing `stdin` results in a clean exit with no trailing `stdout` messages. The modern test also verifies that a malformed message produces the fixed `stderr` diagnostic. The tests do not depend on a real host or external API.

Recorded manual results for the skeleton:

| Host | Observed result |
| --- | --- |
| Auggie CLI `1.2.3` on Windows | Discovered PostMate over `stdio` and reported `0 tools available`. |
| Augment plugin for IntelliJ IDEA | Discovered PostMate and reported `No tools are available for this MCP server`. |
| GitHub Copilot | `MCP: List Servers` showed PostMate as `Running`, and the startup log reported `Discovered 0 tools`. |

The [server entry point](../src/index.ts) enables the legacy flow alongside modern discovery. An empty tool list is the expected result on all three hosts for this skeleton.
