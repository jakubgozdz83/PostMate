---
title: 'Phase 4: Advanced HTTP Authentication'
date_created: 2026-12-09
---

# Phase 4: Advanced HTTP Authentication

**Status:** Core phase implemented. OAuth 2.0 Client Credentials, Authorization Code with PKCE, opt-in legacy Password Credentials, and Digest Auth are available through `http_request`. AWS SigV4 remains a conditional follow-up.

## 1. Purpose and scope

Extend the authentication that PostMate applies to outbound API requests. Keep No Auth, pre-issued Bearer Token, Basic Auth, and header API key unchanged. Add provider-neutral OAuth 2.0 Client Credentials for service access, Authorization Code with PKCE for user access, an opt-in Password Credentials grant for legacy providers, and HTTP Digest Auth. Specify AWS Signature Version 4 as the next authentication increment when a concrete AWS integration needs it; it does not block the core phase or OpenAPI work.

This is not authentication of the MCP client to PostMate. Deliver the required profile forms and sign-in controls in the [embedded panel from Phase 3](300_spec-architecture-phase-3-in-process-settings-panel.md). The [Phase 5 panel upgrade](500_spec-design-phase-5-professional-settings-panel.md) builds on those workflows, not the other way around. OpenAPI discovery, collections, request chaining, and GraphQL remain in later phases.

## 2. Definitions

- **MCP:** Model Context Protocol, through which the host calls `http_request`.
- **Credential alias:** Non-secret name of a locally configured profile. [Phase 7](700_spec-tool-phase-7-origin-agnostic-credential-profiles.md) removes the original profile binding to a resource origin; the API request uses the currently saved HTTPS endpoint.
- **Grant:** The OAuth flow the client uses to obtain an access token from a token endpoint.
- **PKCE:** Proof Key for Code Exchange. `S256` uses a SHA-256 challenge to bind an authorization code to the client that started the flow.
- **State:** An unpredictable, single-use value that binds the browser callback to the authorization attempt.
- **Digest / SigV4:** HTTP Digest proves knowledge of a password using a server challenge. AWS SigV4 signs a canonical representation of an HTTP request using AWS credentials.

## 3. Requirements and constraints

- **REQ-001 — Keep one request tool.** Use the existing `credentialAlias` in `http_request`. No alias still means no managed authentication. Keep its input schema, eight-field result, configured API endpoint, and case-insensitive checks for headers controlled by the selected profile. Do not add a tool to return tokens, start browser authorization, or configure profiles via MCP.
- **REQ-002 — Configure locally.** The local settings panel is the only configuration and browser-authorization interface. Use the existing review/confirm flow for profile changes. Saving or listing a profile does not contact a provider. A call with an explicit alias can acquire a token for a non-interactive grant or refresh a session in its own instance, but cannot launch a browser or change a profile. Only a deliberate action in that instance's embedded panel starts interactive sign-in or signs out locally. The standalone panel can edit profiles but cannot sign in or out on behalf of an MCP instance.
- **SEC-001 — Validate destinations.** Resolve and validate the profile, require a saved HTTPS API endpoint, and reject conflicting headers before any authentication traffic. Token requests use the separately confirmed, exact token URL, never a caller override or a URL supplied by an API response. Send API credentials only on the intended leg. The HTTPS requirement in SEC-002 excludes plain HTTP settings panel and callback URLs from server-side API and token requests in the new modes. Do not follow redirects on a server-side request.
- **SEC-002 — Require verified HTTPS.** Verify certificates and hostnames for all server-side API and token exchanges in the new modes, even if `NODE_TLS_REJECT_UNAUTHORIZED=0` is set. Support a trusted private CA through `NODE_EXTRA_CA_CERTS`. Existing modes retain [Phase 2's TLS policy](201_spec-tool-read-only-http-requests.md#tls-launch-policy). The browser callback is the only plain HTTP exception and binds only to an explicit loopback IP address.
- **SEC-003 — Protect secrets and session state.** Use the existing local configuration boundary for configured credentials. Issued access and refresh tokens, authorization codes, PKCE verifiers, and pending authorization transactions stay out of persistent settings, settings history, MCP outputs, and diagnostics. Do not expose token endpoint response bodies or headers. For resource responses, apply the [existing managed response policy](203_spec-tool-http-authentication.md#responses-with-a-managed-credential) to known sensitive values and generated authorization/signature headers for the call, including AWS session tokens and literal reflections in header names. This is not a general-purpose sensitive-data filter.
- **CON-001 — Bounded work.** Use the effective call deadline and cancellation for token acquisition and the API exchange together. Bound token endpoint response size and parse only the expected token fields. No retries of a submitted write or automatic fallback to a different authentication mode. The only extra API attempt is the read-only Digest challenge flow defined below.

## 4. Interfaces and data contracts

### Local profile fields

Every new profile uses the existing alias. The fields below extend the local profile model; they are not MCP inputs. Fields from other modes are rejected rather than silently ignored.

| Mode | Required fields | Optional fields and defaults |
| --- | --- | --- |
| OAuth 2.0 — Client Credentials | Access token URL, client ID, client secret | Scope; token endpoint client authentication method (`client_secret_basic` by default or explicitly `client_secret_post`) |
| OAuth 2.0 — Authorization Code | Authorization URL, access token URL, callback URL, client ID | Scope; client secret for confidential clients only; client authentication method (`none` for a public client, `client_secret_basic` by default for a confidential client, or explicitly `client_secret_post`); optional non-secret state context kept locally; PKCE `S256` always enabled |
| OAuth 2.0 — Password Credentials / Direct Access | Access token URL, username, password, client ID, explicit legacy opt-in | Scope; client secret for confidential clients only; same token endpoint authentication choices as Authorization Code |
| Digest Auth | Username, password | Per-profile opt-in for legacy MD5 algorithms; disabled by default |
| AWS SigV4 | Service, region, and exactly one credential source: explicit access key ID and secret access key **or** named local AWS profile | Session token with explicit keys; when using a named profile, read its session token from that profile if present |

### Local settings panel labels

Use the following English labels with the exact spelling and capitalization shown. Under `OAuth 2.0`, use a `Grant Type` selector with the three values listed below. Show only the authentication-specific fields for the selected mode and grant. Shared profile fields and additional PostMate controls, such as legacy opt-ins and token endpoint client authentication, are separate. These labels do not rename stored keys or add MCP arguments.

| Mode | Grant Type | Authentication-specific field labels |
| --- | --- | --- |
| `No Auth` | — | None. This is the behavior when no alias is supplied; do not save a credential profile for it. |
| `OAuth 2.0` | `Authorization Code` | `Callback URL`, `Authorization URL`, `Access Token URL`, `Client ID`, `Client Secret`, `Scope`, `State`, `Use PKCE` |
| `OAuth 2.0` | `Password Credentials` | `Access Token URL`, `Username`, `Password`, `Client ID`, `Client Secret`, `Scope` |
| `OAuth 2.0` | `Client Credentials` | `Access Token URL`, `Client ID`, `Client Secret`, `Scope` |
| `Digest Auth` | — | `Username`, `Password` |
| `Bearer Token` | — | `Token` |
| `Basic Auth` | — | `Username`, `Password` |
| `Header API key` | — | Keep the existing `Header name (API key only)` and `API key` labels. |
| `AWS Sig v4` | — | `Access Key ID`, `Secret Access Key`, `Session Token`, `Service`, `Region`, `Profile Name` |

- `State` is optional local context only. Explain this next to the field; PostMate generates protocol `state` for each attempt and never replaces it with the entered value.
- Show `Use PKCE` as checked and non-editable. The server always enforces `S256` for Authorization Code.
- When the conditional `AWS Sig v4` mode ships, show `Profile Name` for a named credential source, or `Access Key ID`, `Secret Access Key`, and `Session Token` for explicit credentials. `Service` and `Region` apply to both sources.

### OAuth 2.0

- **OAuth-001 — Provider-neutral endpoints.** Configure absolute HTTPS authorization and token URLs explicitly, with no user information or fragment. Allow approved fixed query parameters only if they do not conflict with OAuth parameters PostMate sets. The two URLs and API may use different origins. PostMate sends form-encoded token requests and applies the configured client authentication method exactly once; it does not try a second method on failure. Provider metadata discovery and OpenID Connect sign-in are out of scope for this phase; no Keycloak-specific endpoints are required.
- **OAuth-002 — Client Credentials.** Submit `grant_type=client_credentials` and the configured scope if present. Validate a non-empty header-safe access token of type Bearer and its expiry if supplied. Reacquire with the configured grant after expiry; do not use a refresh token for this mode.
- **OAuth-003 — Authorization Code.** Start authorization in the local browser from a confirmed panel action. Accept an exact registered loopback callback URL with explicit port and path, no query or fragment (for example `http://127.0.0.1:49152/oauth/callback`). Use distinct callback URLs for distinct configured authorization servers to prevent provider mix-up. Bind only the configured IP and port and fail before navigation if unavailable. Use a fresh, unpredictable `state` and PKCE verifier for each attempt; a configured state context is local metadata, not a replacement for protocol `state`. Use the exact callback URL in the authorization and token exchanges. Accept callbacks only on the matching listener and path, for the matching unexpired attempt, and consume a valid attempt once. Reject mismatched or duplicate parameters; denial, cancellation, expiry, or replacement clears pending state. Exchange only the accepted code at the saved token URL using the verifier. Do not log the callback query, reflect it in HTML, or load external content on the callback page. Respond with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.
- **OAuth-004 — Legacy Password Credentials.** Use `grant_type=password` only after a per-profile opt-in with a panel warning, and only at the confirmed token endpoint. Never use it as a fallback. Direct Access Grant is Keycloak's name for this grant, not a provider requirement. [RFC 9700 §2.4](https://www.rfc-editor.org/rfc/rfc9700.html#section-2.4) says this grant MUST NOT be used; this mode is a deliberate legacy compatibility exception, not a current security best practice. Do not recommend it for new integrations.
- **OAuth-005 — Token lifecycle.** Reuse a token only while its validated expiry permits it. If no expiry is supplied, use a non-interactive token only for the request that acquired it. For Authorization Code, where exchange and API call are separate, allow one API call within 60 seconds of acquisition. Refresh on demand for Authorization Code when a refresh token is present, using the same token endpoint and updating rotated tokens atomically. Otherwise require local sign-in when no usable session exists. For the legacy grant, reacquire with the explicitly configured grant; do not try another grant. Send only the access token as `Authorization: Bearer …` to the resource API. Never retry an API call automatically because of `401` or `403`.
- **OAuth-006 — Session ownership.** Keep issued tokens and pending attempts only in the owning MCP process, keyed by alias and profile revision within that instance. The embedded panel and request handler use the same in-memory state. Never share it across instances, even when they use the same installation, alias, and profile. Reuse and coalesce acquisition or refresh only within one instance without cancelling other callers that still need it. Before reusing or publishing authorization state, check that the profile revision is still current. Profile replacement or deletion invalidates affected sessions across instances; restoring settings does not restore a session. Local sign-out clears only the owning instance's session and prevents stale in-flight work from restoring it. Calls already authorized may complete. Closing a browser tab does not end the session; exiting or restarting its MCP process does. Local sign-out does not imply provider-side revocation.

### Digest Auth

- **Digest-001 — Challenge handling.** Process valid `WWW-Authenticate: Digest` challenges under [RFC 7616](https://www.rfc-editor.org/rfc/rfc7616.html). Support `qop=auth` and `auth-int` using the prepared entity bytes; prefer the stronger supported algorithm. Support SHA-256 and SHA-512/256, including session variants. Allow MD5 variants only with explicit legacy opt-in. Reject malformed or unsupported challenges; do not fall back to Basic or send the password in plaintext.
- **Digest-002 — Prevent write replay.** For `GET`, `HEAD`, and `OPTIONS`, allow one authenticated follow-up after a usable `401` challenge from the exact configured HTTPS origin. For `POST`, `PUT`, `PATCH`, and `DELETE`, require a usable cached challenge learned through a successful read authenticated with the same profile. [Phase 6](600_spec-tool-phase-6-active-credential-profiles.md#43-http-credential-selection) allows that read to use an active profile or an explicit alias. Fail before sending a write if no matching challenge exists; do not probe or retry the write. Scope cached challenges to the profile revision, origin, realm, and approved URI protection space. An invalid or stale challenge invalidates the applicable cached state without replaying a write.

### AWS Signature Version 4 (conditional follow-up)

- **AWS-001 — Explicit credential source.** Use either the saved key pair with an optional session token or one explicitly named profile from the local AWS shared credentials store. Read only supported credential fields from that profile, from the operator's standard local AWS configuration location, not from the workspace. A profile name is not a file path. Do not fall back to the default AWS credential chain, environment credentials, instance metadata, SSO, role assumption, or `credential_process` in this increment.
- **AWS-002 — Sign the actual request.** Bind signing to the confirmed HTTPS endpoint, configured service and region. Sign the final method, path, query, relevant headers, and exact outgoing body bytes per the target service's SigV4 rules. Include the security token when temporary credentials are selected. Reject caller overrides of signer-controlled headers. A failed signature is not a reason to retry or send an unsigned request. Presigned URLs and SigV4a are out of scope.

### MCP failures

Preserve ordinary validation and the [existing error precedence](203_spec-tool-http-authentication.md#structured-tool-failures-before-sending). Keep the response fields reserved for the resource API, not OAuth or an internal probe. Before a resource response exists, use fixed structured failures such as `authorization_required` (sign in in the panel), `token_acquisition_failed` (check the profile and provider), `digest_challenge_required` (perform a compatible read first), or `credential_unusable` (configuration, unavailable credentials, or unsupported mode). After an actual resource response, preserve ordinary status and response filtering. Never include provider error bodies, raw URLs, or exception messages in a tool failure.

## 5. Acceptance criteria

- **AC-001:** Both MCP revisions advertise the existing tools and schemas. No Auth, API key, Bearer, and Basic calls retain their wire behavior, response policy, and TLS behavior. Invalid aliases, managed requests to HTTP, and conflicting headers produce no API or token request.
- **AC-002:** Local HTTPS fixtures verify Client Credentials with both client authentication methods, scope, token reuse and expiry, bounded responses, timeout and cancellation. A legacy profile cannot exchange credentials until opted in; after opt-in only its selected token endpoint receives its username and password.
- **AC-003:** Tests verify public and confidential Code flows, `S256`, exact callback matching, distinct provider callbacks, unpredictable one-time state, denial and expiry, and no token exchange for a wrong state or replay. With two MCP instances using the same settings and alias, signing in through the first panel authorizes only the first instance; the second returns `authorization_required` without refreshing or sending a request to the API. After an independent sign-in on the second, signing out or restarting the first does not end the second's session. Check the one-use limit for no-expiry tokens, rotated refresh tokens, concurrent calls, and rejection of stale results after sign-out or profile changes.
- **AC-004:** The new modes reject untrusted certs even with the Node TLS exception set, do not follow HTTP redirects, reject plain HTTP API and token URLs (including settings panel and callback URLs), and do not disclose credentials, codes, or tokens in MCP responses, diagnostics, or history. Fixtures reflect synthetic sensitive values through headers and bodies to verify the resource response policy.
- **AC-005:** Digest fixtures verify each supported algorithm class, `auth` and `auth-int`, the MD5 opt-in, and at most one authenticated follow-up for an eligible read. A write without a valid cached challenge sends zero requests; a write with a valid challenge sends at most one, including on `401`.
- **AC-006 (AWS follow-up):** Verify official fixed-clock signing vectors and a local HTTP-over-TLS fixture for the integration's target service, including query encoding, body bytes, session tokens, both credential sources, and rejection of signer-controlled header conflicts or credential fallback.
- **AC-007:** Check the panel labels and field visibility for each implemented mode and grant. `No Auth` has no saved profile, `Use PKCE` cannot be disabled, and the value entered in `State` never becomes the protocol `state`. Check the `AWS Sig v4` labels and credential-source-specific fields when that follow-up ships.

## 6. Test automation strategy

- Use repository type checking, builds, and Node.js tests. Test canonicalization and validation with fixed vectors and drive end-to-end MCP and panel flows with isolated loopback fixtures and temporary storage. Check browser callback behavior locally; never use real accounts, passwords, or cloud credentials for automated tests.
- Validate on both supported MCP revisions. Test invalid destinations, cancellation, and non-disclosure by construction; use distinct synthetic markers to check output and diagnostics without printing real values.

## 7. Rationale and trade-offs

Reuse aliases to avoid a second request API or placing credentials in model context. Prefer Client Credentials for machine access and Authorization Code with PKCE for delegated user access. Require a loopback callback and use an opaque state value for the authorization flow. Digest write preflight avoids a speculative write before authentication. AWS signing is deferred until a target service supplies real canonicalization and compatibility requirements.

## 8. Dependencies and external integrations

- Reuse the embedded settings panel, settings store, HTTP request validation, HTTPS trust configuration, and request transport. The interactive flow requires a local browser and an available loopback port. No inter-process session broker is required. Select and review any new OAuth, Digest, or signing library separately before implementation.
- OAuth uses standards-compatible authorization and token endpoints. Digest requires an API that supports a compatible challenge. AWS requires a named target service and its SigV4 signing rules; no AWS-specific dependency is required by the core phase.

## 9. Examples and edge cases

- `credentialAlias: "service-staging"` selects an OAuth Client Credentials profile. PostMate obtains a token from its configured token URL and sends it to the currently saved HTTPS API endpoint. Changing the API origin does not change provider requests, and a usable token can be reused at the new destination.
- `credentialAlias: "user-staging"` without a local browser session returns `authorization_required`; the user starts sign-in in the panel, not in chat. A request with Digest to modify data requires a valid cached challenge first.

## 10. Validation and delivery order

1. Deliver shared profile and token handling with Client Credentials (AC-001 and the relevant parts of AC-002/004).
2. Deliver local browser sign-in with Authorization Code and PKCE (AC-003/004), then the explicitly enabled legacy password compatibility mode (remaining AC-002/004).
3. Deliver Digest (AC-005) and confirm all core criteria before closing the phase.
4. Deliver SigV4 only when a specific AWS integration is identified (AC-006); it is not a core exit criterion.

## 11. Related specifications and standards

- [201 — HTTP requests](201_spec-tool-read-only-http-requests.md), [202 — Local settings UI](202_spec-design-local-settings-ui.md), [203 — Existing HTTP authentication](203_spec-tool-http-authentication.md), [300 — In-Process Settings Panel](300_spec-architecture-phase-3-in-process-settings-panel.md)
- [OAuth 2.0 (RFC 6749)](https://www.rfc-editor.org/rfc/rfc6749.html), [PKCE (RFC 7636)](https://www.rfc-editor.org/rfc/rfc7636.html), [OAuth for native apps (RFC 8252)](https://www.rfc-editor.org/rfc/rfc8252.html), [OAuth security BCP (RFC 9700)](https://www.rfc-editor.org/rfc/rfc9700.html)
- [HTTP Digest (RFC 7616)](https://www.rfc-editor.org/rfc/rfc7616.html), [AWS SigV4 request signing](https://docs.aws.amazon.com/IAM/latest/UserGuide/create-signed-request.html)
