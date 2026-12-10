# PostMate documentation

This directory describes PostMate **as implemented**. PostMate runs as a local Model Context Protocol (MCP) server with `http_request` for a user-configured API, `settings` for the local settings link, and tools to list credential profiles and choose an instance-local default. Changes saved in the panel apply to new calls without restarting MCP. A selected Bearer, Basic, header API key, Digest, or OAuth 2.0 profile can be used with the currently saved HTTPS endpoint without a per-profile origin restriction. Review the destination before changing it.

| Document | What it covers |
| --- | --- |
| [Architecture (AS-IS)](architecture.md) | System boundary, module responsibilities, startup and discovery, and trust boundaries. |
| [Technology stack (AS-IS)](technology-stack.md) | Runtime and dependencies, build artifacts, and automated checks. |

See the [project README](../README.md) for setup, [private CA certificates and local TLS settings](../README.md#https-and-private-certificates), and the [changelog](../CHANGELOG.md) for notable changes.

## Features and planned work

Read and write methods, request formats, and the input buffer are described in the [`http_request` contract](../spec/201_spec-tool-read-only-http-requests.md). The [authentication specification](../spec/203_spec-tool-http-authentication.md) covers pre-send checks and literal response redaction. The [advanced authentication specification](../spec/400_spec-design-phase-4-advanced-http-authentication.md) covers OAuth and Digest. The [active profiles specification](../spec/600_spec-tool-phase-6-active-credential-profiles.md) defines instance-local selection and per-call overrides. [Phase 7](../spec/700_spec-tool-phase-7-origin-agnostic-credential-profiles.md) covers endpoint changes and legacy profile compatibility. See the [roadmap](../ROADMAP.md) for upcoming work.

## Keeping the documentation current

Update the affected pages in the same change as the implementation. Routine fixes do not need a documentation change if the documented behavior is unchanged.

| If a change affects… | Review… |
| --- | --- |
| Module boundaries, data or control flow, startup, MCP behavior, or trust boundaries | [Architecture](architecture.md), including its diagram. |
| Supported runtime or protocol versions, direct dependencies, build artifacts, or test commands | [Technology stack](technology-stack.md) against the manifest, lockfile, build configuration, and relevant tests. |

Verify claims against code and tests. Keep proposed behavior in the roadmap and record manual compatibility checks as such. Before finishing, check changed links, diagram consistency, and any commands affected by the change. Use synthetic examples and never include secrets or private launch configuration.
