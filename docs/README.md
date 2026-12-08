# PostMate documentation

This directory describes PostMate **as implemented**. PostMate runs as a local Model Context Protocol (MCP) server that always lists two HTTP tools: the GET prototype and `http_request`, which also supports writes. Both require a configured endpoint to send a request.

| Document | What it covers |
| --- | --- |
| [Architecture (AS-IS)](architecture.md) | System boundary, module responsibilities, startup and discovery, and trust boundaries. |
| [Technology stack (AS-IS)](technology-stack.md) | Runtime and dependencies, build artifacts, and automated checks. |

See the [project README](../README.md) for setup and the [changelog](../CHANGELOG.md) for notable changes.

## Planned work

Read and write methods, request formats, and the input buffer are described in the [`http_request` contract](../spec/201_spec-tool-read-only-http-requests.md). Authentication and cURL export are separate items in [Phase 2: General HTTP Client](../spec/200_spec-design-phase-2-general-http-client-and-user-approval.md). See the [roadmap](../ROADMAP.md) for progress.

## Keeping the documentation current

Update the affected pages in the same change as the implementation. Routine fixes do not need a documentation change if the documented behavior is unchanged.

| If a change affects… | Review… |
| --- | --- |
| Module boundaries, data or control flow, startup, MCP behavior, or trust boundaries | [Architecture](architecture.md), including its diagram. |
| Supported runtime or protocol versions, direct dependencies, build artifacts, or test commands | [Technology stack](technology-stack.md) against the manifest, lockfile, build configuration, and relevant tests. |

Verify claims against code and tests. Keep proposed behavior in the roadmap and record manual compatibility checks as such. Before finishing, check changed links, diagram consistency, and any commands affected by the change. Use synthetic examples and never include secrets or private launch configuration.
