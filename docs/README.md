# PostMate documentation

This directory describes PostMate **as implemented**. PostMate runs as a local Model Context Protocol (MCP) server with `http_request` for a path on a selected profile's API, `settings` for the local settings link, and tools to list credential profiles and choose an instance-local default. A profile supplies both the API base URL and its authentication mode. Changes saved in the panel apply to new calls without restarting MCP.

| Document | What it covers |
| --- | --- |
| [Architecture (AS-IS)](architecture.md) | System boundary, module responsibilities, startup and discovery, and trust boundaries. |
| [Technology stack (AS-IS)](technology-stack.md) | Runtime and dependencies, build artifacts, and automated checks. |

See the [project README](../README.md) for setup, [private CA certificates and local TLS settings](../README.md#https-and-private-certificates), and the [changelog](../CHANGELOG.md) for notable changes.

## Features and planned work

The interactive settings panel can organize local root collections and folders, import local Swagger or OpenAPI documents offline, and browse summaries of imported operations. The [read-only MCP catalog](../README.md#find-a-documented-api-operation) exposes the saved operation metadata on both protocol revisions. See the [Phase 8 specification](../spec/800_spec-tool-phase-8-openapi-discovery.md) for import limits.

[Local HTTP history](../README.md#keep-local-http-history) is optional and has no MCP read interface. The local panel can enable or clear it without changing API destinations or credentials.

Read and write methods, request formats, and the input buffer are described in the [`http_request` contract](../spec/201_spec-tool-read-only-http-requests.md). The [authentication specification](../spec/203_spec-tool-http-authentication.md) covers pre-send checks and literal response redaction. The [advanced authentication specification](../spec/400_spec-design-phase-4-advanced-http-authentication.md) covers OAuth and Digest. [Phase 9's profile destination contract](../spec/900_spec-design-phase-9-operation-discovery-and-local-http-history.md#profile-based-http-destinations) supersedes earlier descriptions of global destinations and `http_request` alias selection. See the [roadmap](../ROADMAP.md) for upcoming work.

## Keeping the documentation current

Update the affected pages in the same change as the implementation. Routine fixes do not need a documentation change if the documented behavior is unchanged.

| If a change affects… | Review… |
| --- | --- |
| Module boundaries, data or control flow, startup, MCP behavior, or trust boundaries | [Architecture](architecture.md), including its diagram. |
| Supported runtime or protocol versions, direct dependencies, build artifacts, or test commands | [Technology stack](technology-stack.md) against the manifest, lockfile, build configuration, and relevant tests. |

Verify claims against code and tests. Keep proposed behavior in the roadmap and record manual compatibility checks as such. Before finishing, check changed links, diagram consistency, and any commands affected by the change. Use synthetic examples and never include secrets or private launch configuration.
