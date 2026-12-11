---
title: 'Phase 7: Origin-Agnostic Credential Profiles'
date_created: 2026-12-10
---

# Phase 7: Origin-Agnostic Credential Profiles

**Status:** Implemented; manual browser verification was reported complete for both panel variants (§7).

## 1. Purpose and scope

Remove the **Trusted HTTPS origin** field and the API-origin check attached to each saved credential profile. A single profile can be used with different API origins as the user changes the saved API endpoint. There is no replacement per-profile allowlist, implicit binding to the endpoint used at creation, or binding to the origin used on the previous request. This supersedes only the API-origin binding from [Phase 2 authentication](203_spec-tool-http-authentication.md) and [Phase 4](400_spec-design-phase-4-advanced-http-authentication.md).

This phase does not add a destination argument to `http_request`, change how a profile is selected, or grant the MCP client permission to edit settings.

## 2. Definitions

- **API endpoint:** The HTTP(S) URL saved through the local settings panel. All API calls use it as their destination.
- **Origin:** The normalized scheme, hostname, and port of a URL. The API origin is derived from the current request's endpoint wherever a protocol needs it; it is not a profile field.
- **Managed request:** An `http_request` for which an explicit or active alias selects a saved credential profile.

## 3. Requirements and security boundaries

- **REQ-001:** Remove the `origin` field from every stored credential mode and from profile create, edit, review, confirmation, and listing in both panel variants. Retain mode-specific fields, including OAuth provider URLs. Saving a profile still requires local review and confirmation.
- **REQ-002:** Preserve [Phase 6 alias selection](600_spec-tool-phase-6-active-credential-profiles.md#43-http-credential-selection). An explicit alias selects that profile for one call, omission uses the instance default if set, and `null` sends no managed credential. Saving a different endpoint does not change the instance default. A managed request uses the currently saved endpoint, even if it differs from the profile's former origin.
- **SEC-001:** All managed API requests still require HTTPS, including requests using the active profile. Reject HTTP before any outbound API request, Digest probe, or OAuth token exchange; never fall back to an unauthenticated request. Unmanaged HTTP calls remain supported under the existing rules. Retain the transport-level HTTPS check as a second guard.
- **SEC-002:** Keep existing destination blocking, no redirect following, TLS checks, header-conflict handling, and secret redaction. OAuth and Digest still require certificate and hostname verification. This phase does not broaden the existing local-development TLS exception for Bearer, Basic, and header API keys. Preserve the existing request snapshot and the stricter OAuth and Digest checks before authentication or sending.
- **SEC-003:** The panel's endpoint review must warn that future managed requests can send a credential or token to the new HTTPS endpoint, including when the request omits an alias and an instance has an active profile. The panel does not need to show which profile is active. Certificate verification checks server identity; it does not establish that the server is entitled to receive the selected credential. Review the destination before saving it. Use `credentialAlias: null` to exclude managed credentials for one call, or clear the active profile so calls that omit the alias no longer use it.

## 4. Interfaces and data contracts

### 4.1 MCP HTTP and profile tools

No schema change to `http_request`, `list_credential_profiles`, `set_active_credential_profile`, or `settings` on either supported MCP revision. Retire `credential_origin_mismatch`. For a configured but non-HTTPS endpoint and a known selected profile, return `credential_https_required` with the message “The saved API endpoint must use HTTPS when sending a managed credential.” Keep the existing result shape and the earlier checks for unavailable settings, missing endpoint, invalid arguments, and unknown alias.

### 4.2 Existing settings and recovery

Treat `origin` as a legacy field only when decoding persisted settings: normalize it away before strict validation of the current profile shape. Apply the same compatibility rule to active settings, retained history, and committed journal replay. Do not loosen validation for any other field. The panel and save validation use only the new shape. Do not rewrite a valid file solely because it was read or rewrite old history in bulk. The next confirmed save or recovery write emits the new shape. Preserve existing locking, history retention, file protections, and profile revision behavior; a settings save that only normalizes the legacy field is not a credential replacement. Document that older versions requiring `origin` cannot read profiles written in the new format and must not share the same settings directory with the upgraded version.

### 4.3 OAuth and Digest

- **OAuth 2.0:** Apply the change only to API resource requests carrying the access token. Authorization, token exchange, callback validation, sign-in, and refresh continue to use the existing provider configuration and checks. Token cache and sessions remain instance-local and tied to the alias and profile revision, not the API origin. An otherwise valid cached access token may be reused after an endpoint change; the new API may reject it because of audience, scope, or provider policy. Do not infer an audience or change provider requests from the resource endpoint.
- **HTTP Digest:** Derive the origin from the request endpoint and isolate cached challenges, learned protection spaces, and nonce counters by profile revision and origin. Bound the cache across origins and keep the existing expiry and invalidation behavior. A successful authenticated read at one origin must not prepare a write at another, even with the same paths, realm, and nonce. Keep the same-origin checks on challenge-provided protection spaces and the existing pre-send endpoint and revision recheck. For a new origin, a write returns `digest_challenge_required` before sending anything until a compatible authenticated read succeeds there. Do not introduce write retries.

## 5. Acceptance criteria

| ID | Verification |
| --- | --- |
| AC-001 | Save one profile without an origin, make an authenticated request to HTTPS endpoint A, save HTTPS endpoint B, and make another request with the same profile without editing it. Cover explicit and active alias selection and verify `null` sends no managed credential. Run against both MCP revisions. |
| AC-002 | With an HTTP endpoint, each managed mode fails with `credential_https_required`; neither the API nor the OAuth provider receives a request. An unmanaged call can still reach the allowed HTTP fixture. Verify TLS, destination blocking, redirect handling, header conflicts, and redaction still apply. |
| AC-003 | Legacy active settings load without reset or loss of credentials or OAuth provider fields. Recovery from retained history and replay of a committed write with legacy profiles work. A fresh save emits no profile `origin`. Unrelated invalid fields remain invalid, and normalization alone does not rotate an unchanged profile revision during an ordinary save. |
| AC-004 | OAuth Client Credentials, Authorization Code with PKCE, and Password Credentials keep their existing provider and session behavior as the API origin changes. Verify token reuse when permitted and no provider request caused solely by the resource-origin change. |
| AC-005 | For Digest, authenticate a read at origin A. At origin B, a write fails without reaching the fixture, even if both fixtures use the same paths, realm, and nonce. Authenticate a read at B and verify that a subsequent write works there without a write retry. |
| AC-006 | In both panels, create, review, and edit profiles without an origin, keeping OAuth URL validation and secret protection. Review an endpoint change and verify the credential-use warning appears before confirmation. |

## 6. Implementation and verification plan

1. In `src/local-settings.ts` and `src/settings-store.mjs`, separate the new strict shape from the legacy persistence decoder. Test active settings, history, journal replay, and revision preservation with synthetic profiles.
2. In `src/read-tool.ts` and `src/digest-requests.ts`, replace the profile comparison with HTTPS preflight and derive Digest state from the request origin. Verify the unchanged provider controls in `src/oauth-client.mjs` and exercise the endpoint-switch and rejection cases with local HTTP(S) fixtures.
3. In `panel/` and the classic panel in `src/settings-panel-web.mjs`, remove the input and obsolete summaries, update validation messages, and add the endpoint review warning. Verify both flows without logging secret values.
4. Update `README.md`, `docs/README.md`, `docs/architecture.md`, and `CHANGELOG.md`. Reconcile the settings, HTTP, authentication, panel, and active-profile specs (202, 201, 203, 400, 500, 600) and the trust-boundaries spec (102) where they describe origin binding or the retired error. Keep historical behavior clearly labeled; mark the roadmap complete only after verification.
5. Run `npm run typecheck`, `npm run build`, and `node --test test/build-and-run.test.mjs`. Record any browser checks still pending. No new dependencies or external services are required.

Automated verification on Windows with Node.js 24.14.0: typecheck, build, and all 200 tests passed on rerun. The first full run had one intermittent failure in the interrupted-save replay test; that test passed in isolation and on the full rerun.

## 7. Manual browser verification

Manual browser verification was reported complete for the interactive panel and `/classic` (AC-006). The checklist covers adding and replacing a profile without an origin field, checking applicable OAuth URLs and the absence of prefilled secrets in review, and seeing the credential-use warning before confirming a change to the saved HTTPS endpoint. Automated tests cover the panel routes, classic HTML, and the built interactive assets separately.