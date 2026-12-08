---
title: 'HTTP authentication'
date_created: 2026-12-08
---

# HTTP authentication

**Status:** TO-BE. No Auth is already the default; managed credentials are not yet implemented.

This specification defines the scope of the **Support common authentication** roadmap item for `http_request`. It distinguishes attaching an existing credential from obtaining one automatically.

## Purpose and scope

Preserve unauthenticated requests and add three ways to attach locally configured credentials to the HTTP endpoint selected from the settings at the start of each call. This applies only to `http_request`. Token acquisition, request signing, credential setup and storage tooling, and cURL export are separate work.

Implement [202 — Local settings UI](202_spec-design-local-settings-ui.md) first. It defines how the user configures profiles and stores secrets independently of MCP. This specification governs how `http_request` later resolves an alias and uses the credential on the wire.

## Supported and anticipated modes

| Mode | Behavior | Priority |
| --- | --- | --- |
| No Auth | PostMate does not add a managed credential. | Phase 2; existing default to preserve. |
| Bearer Token | Add a pre-issued token in `Authorization: Bearer …`. PostMate does not obtain or renew it. | Phase 2; implement first. |
| Basic Auth | Add the Base64-encoded username and password in `Authorization: Basic …` over HTTPS. Base64 is not encryption. | Phase 2; after Bearer. |
| API key | Add a pre-issued key in a configured request header, not in the URL. | Phase 2; after Basic Auth. |
| OAuth 2.0: Client Credentials | Obtain an access token for the application without signing in a user. | Follow-up; first choice for automatic token acquisition between services. |
| OAuth 2.0: Authorization Code | Obtain a token on behalf of a user after browser sign-in, with Proof Key for Code Exchange (PKCE). | Follow-up when user-delegated access is needed. |
| AWS Signature Version 4 (SigV4) | Sign each request as required by the target AWS service. | Follow-up when an AWS integration needs it. |

## Definitions

- **Credential alias:** A non-secret identifier for a locally configured credential profile, such as `staging-api`.
- **Credential profile:** An entry in the installation's `settings.json` that stores the authentication mode, allowed HTTPS origin, and credential value. The value is not supplied through Model Context Protocol (MCP) arguments.
- **Origin:** The URL scheme, host, and port. Reuse the HTTPS origin normalization from the [existing Bearer metadata contract](102_spec-architecture-trust-boundaries.md#credential-metadata-contracts), not its environment-variable reference for the token.

## Requirements and constraints

- **REQ-001:** Omitting a credential alias preserves the existing `http_request` behavior. No separate No Auth flag is required.
- **REQ-002:** When a valid alias is selected, add only the credential header specified by that profile. Reject a caller-supplied header with the same name (case-insensitive) instead of overriding it or sending both.
- **SEC-001:** Keep managed secret values out of MCP arguments, returned data, and diagnostics. Before enabling a managed mode, define and test how its response policy handles credentials reflected by the origin in response headers or the body. The current response-header policy alone does not protect the body.
- **SEC-002:** Read the endpoint, selected profile, and credential value from the same validated configuration snapshot at the start of the call, as defined in [202](202_spec-design-local-settings-ui.md#stable-mcp-tool-discovery). Compare the normalized origin of that exact HTTPS endpoint with the profile's allowed origin before sending. Use that same endpoint and credential for the request without reloading either mid-call. A later panel save affects subsequent calls, not the one in progress. Preserve the existing no-redirect and no-retry behavior.
- **SEC-003:** An unknown alias, unavailable credential, origin mismatch, or header conflict must fail before any HTTP request is sent. Do not fall back to No Auth.

## Interfaces and data contracts

The intended MCP input is an optional `credentialAlias` on `http_request`. For example, `credentialAlias: "staging-api"` selects a Bearer profile from the same `settings.json` snapshot as the endpoint. The caller cannot change the credential source or destination, and PostMate does not resolve credentials from environment variables. Preserve 202's `settings_unavailable` and `endpoint_not_configured` failures without sending a request. Define the authentication-specific error contract and the policy for reflected credentials before implementing HTTP authentication. Do not add a public token-fetching tool in this phase.

## Acceptance and validation

- **AC-001:** Without an alias, no managed credential header is added and existing requests behave as before.
- **AC-002:** With a valid profile for each managed mode, a matching HTTPS fixture receives the expected header. For an API key, the fixture also verifies that the key is absent from the URL.
- **AC-003:** For each invalid case in **SEC-003**, the fixture receives no request and MCP returns a failure without secret values.
- **AC-004:** An HTTPS fixture that reflects a synthetic credential in a response header or body cannot cause that credential to appear in the MCP result or diagnostics.
- **AC-005:** Pause a managed call after it captures its settings snapshot but before it sends HTTP. Save a different HTTPS endpoint and replace the selected alias's profile and credential. Resume the call and verify it uses the original endpoint and credential. Make another call on the same MCP connection and verify it uses the new endpoint and credential. Neither endpoint receives the other endpoint's credential.

Use synthetic credentials and local fixtures in the existing Node.js smoke suite. Do not use live API accounts, token issuers, or cloud services to validate the initial scope.

## Rationale and dependencies

Using pre-issued credentials covers the initial use cases without adding a token endpoint, browser flow, or request signer. This work builds on the existing MCP tool and HTTPS transport. None of the three follow-ups is required to complete this roadmap item.

## Related specifications

- [200 — Phase 2: General HTTP Client](200_spec-design-phase-2-general-http-client-and-user-approval.md)
- [201 — HTTP requests](201_spec-tool-read-only-http-requests.md)
- [202 — Local settings UI](202_spec-design-local-settings-ui.md)
- [102 — Trust boundaries](102_spec-architecture-trust-boundaries.md)