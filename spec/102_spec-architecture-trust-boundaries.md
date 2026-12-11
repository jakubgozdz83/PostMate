---
title: Define trust boundaries
date_created: 2026-11-30
---

# Define trust boundaries

**Status:** Implemented (AS-IS)

## Purpose and scope

Define the baseline rules for what can enter or leave the local Model Context Protocol (MCP) server and which credential metadata shapes it validates. [HTTP requests](201_spec-tool-read-only-http-requests.md) and [managed authentication](203_spec-tool-http-authentication.md) define the outbound API path.

## Runtime trust boundaries

| Boundary | Requirement |
| --- | --- |
| Application configuration | Use the package manifest for server identity as specified in [Build and run](101_spec-infrastructure-build-and-run.md). Do not load application configuration from the working directory or other workspace files, and do not accept it through MCP. |
| TLS launch environment | The local operator can extend Node's trust with `NODE_EXTRA_CA_CERTS`. The `NODE_TLS_REJECT_UNAUTHORIZED=0` development exception disables server identity verification even for requests with saved credentials; an impersonating peer could capture them. Neither setting is writable over MCP. See [201](201_spec-tool-read-only-http-requests.md#tls-launch-policy). |
| Protocol I/O | Receive MCP traffic on `stdin`. Reserve `stdout` for MCP messages; do not write diagnostics or launch banners there. |
| SDK diagnostics | Route MCP protocol and transport errors to `stderr`. For each invocation of `reportMcpError`, write `PostMate: MCP protocol or transport error.` followed by a newline. Do not include the error object, stack trace, raw input, or credential data. This is the SDK error callback, not a general handler for every process error. |
| HTTP tool failures | Return the [structured diagnostic](201_spec-tool-read-only-http-requests.md#transport-and-response-diagnostics) with fixed guidance and an allowlisted Node cause code if recognized. Do not forward exception messages, stacks, or raw network details. |
| Credentials | Configure values through the local panel, not MCP. `http_request` selects credentials by non-secret alias and requires a configured HTTPS endpoint even when the local operator disables TLS verification. [Phase 7](700_spec-tool-phase-7-origin-agnostic-credential-profiles.md) removes the per-profile origin binding. Review the destination before saving it. The tool filters literal reflections under [203](203_spec-tool-http-authentication.md#responses-with-a-managed-credential). This boundary is not an operating-system sandbox: it does not isolate credentials from other processes running with the same permissions. |

## Historical prototype credential metadata contracts

These original metadata schemas can be validated independently. They are not live MCP inputs or a credential store, and validation does not look up any alias or read an environment variable. The prototype retains its original alias syntax below. [202](202_spec-design-local-settings-ui.md#settings-file-fields) and [203](203_spec-tool-http-authentication.md#interfaces-and-data-contracts) describe the live settings and tool contracts.

### `credentialProfilesSchema`

Accept a record keyed by credential alias. An alias matches `^[a-z][a-z0-9-]{0,63}$`: 1–64 characters, starting with a lowercase ASCII letter and containing only lowercase ASCII letters, digits, or hyphens.

Each value is a strict object with exactly these fields:

| Field | Accepted value |
| --- | --- |
| `type` | The literal `bearer`. |
| `origin` | A lowercase `https://` scheme followed by an authority, optionally ending in `/`. Reject paths (including `/.`), queries, fragments, user information, backslashes, whitespace, and ASCII control characters in the original text before URL normalization. Use Zod's URL validation and normalization, require HTTPS, and remove the trailing slash from the normalized result. For example, `https://API.example.test:443/` normalizes to `https://api.example.test`. |
| `tokenEnv` | An environment variable name matching `^[A-Za-z_][A-Za-z0-9_]*$`. This is metadata, not the value of the variable. |

Reject additional fields, including an inline `token` field.

### `credentialAliasInputSchema`

Accept a strict object with only `credentialAlias`, using the alias pattern above. Reject extra fields such as `token`, `tokenEnv`, or `origin`. The schema validates syntax only; it does not resolve the alias or authorize a request.

## Acceptance checks

- A malformed MCP message followed by a valid discovery request leaves `stdout` usable for JSON-RPC. `stderr` contains only the fixed diagnostic, without echoing the malformed input.
- A valid synthetic profile normalizes its HTTPS origin. An inline token or an origin with HTTP, a path, user information, or a query is rejected by the smoke tests.
- A valid alias-only input is accepted by the schema tests. Adding `token`, `tokenEnv`, or `origin` is rejected.

## Implementation references

[`src/index.ts`](../src/index.ts), [`src/node-runtime.mjs`](../src/node-runtime.mjs), [`src/schemas.ts`](../src/schemas.ts), and [`test/build-and-run.test.mjs`](../test/build-and-run.test.mjs).
