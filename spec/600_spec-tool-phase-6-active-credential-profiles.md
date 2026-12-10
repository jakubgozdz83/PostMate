---
title: 'Phase 6: Active Credential Profiles'
date_created: 2027-02-09
---

# Phase 6: Active Credential Profiles

**Status:** Implemented. Active selection is instance-local and requires an explicit MCP call.

## 1. Purpose and scope

Let users and AI agents find saved Credential Profiles and select one as the default for future API requests in the current Model Context Protocol (MCP) instance. Add two MCP tools to list profiles and set or clear the default. Keep profile creation, editing, removal, credential reveal, and OAuth sign-in in the local settings panel. Do not add active-selection controls or status to the panel, authentication modes, API destinations, or remote administration.

## 2. Definitions

- **Credential profile:** A saved authentication configuration identified by a non-secret `alias`.
- **Active profile:** The saved credential selected by alias as the default for one running MCP instance. An active alias does not imply that the profile still exists, is signed in, or is valid for the current API endpoint.
- **No Auth:** No managed credential is attached for that request. Existing request-header validation and response redaction still apply.

## 3. Requirements and constraints

- **REQ-001 — One selection per MCP instance.** Keep the selected alias only in that running instance's memory, even when other instances use the same settings directory. Changing or clearing the selection does not edit either profile, change credential revisions, or start or end an OAuth session or invalidate Digest challenge state.
- **REQ-002 — No automatic selection.** Start and restart with no active alias, even if saved profiles exist. Creating, editing, or removing profiles (including the first or last one) never sets, changes, or clears the instance's selection. If the active alias no longer names a saved profile, keep the alias and fail requests that rely on it; never choose another profile or silently use No Auth.
- **REQ-003 — List, set, and clear through MCP.** Expose both tools on both supported MCP revisions, even without an endpoint. List only the metadata defined below. Neither tool contacts the API or identity provider. Only use the selection tool when the user explicitly asks to set or clear the default. Its description must state that it affects future requests in the current instance only and may affect authenticated writes. This instruction does not replace host approval controls.
- **REQ-004 — Panel unchanged.** The interactive and classic panel views continue to manage saved profiles and sign-in status under their existing rules. They neither display nor control which alias is active.
- **SEC-001 — Protect credentials and destinations.** Never return secret values, endpoint URLs, private profile configuration, OAuth session details, authorization codes, or Digest challenge data from the new tools. Use fixed error messages and do not echo rejected arguments. Do not ask for secrets in chat. The HTTPS requirement, TLS policy, header-conflict checks, and response redaction apply equally to explicit and active profiles. Do not change the endpoint or silently fall back to No Auth when a selected profile cannot be used.
- **CON-001 — No persistent changes from selection tools.** Use the existing read-only settings path for listing and for validating a requested alias. Do not recover, migrate, or write settings or history from either tool. Existing settings transactions and recovery for other operations are unchanged.

## 4. Interfaces and data contracts

### 4.1 Runtime state

Store only the selected alias in memory, not a copy of the profile or credential. `null` means no active alias. Do not add `activeCredentialAlias` to the settings schema or any other file. Resolve profiles from current settings using the existing [alias syntax](202_spec-design-local-settings-ui.md#settings-file-fields); if an alias is reused after removal, it refers to the currently saved profile, just as it does with an explicit per-call alias.

### 4.2 MCP tools

Both inputs are strict objects: reject unknown fields and malformed arguments as MCP `Invalid params`. Successful results have a structured object and a matching text representation. Do not cache tool results containing the active selection.

| Tool | Input | Structured success result | MCP annotation |
| --- | --- | --- | --- |
| `list_credential_profiles` | `{}` | `profiles`: array of `{ alias, mode }` in ascending ASCII alias order, using the saved authentication mode identifiers. `activeCredentialAlias`: the instance's current selection or `null`. A selected alias can be absent from `profiles`, including when the array is empty. | `readOnlyHint: true` |
| `set_active_credential_profile` | `{ credentialAlias }`, required; a string matching the existing alias syntax, or `null` to clear the selection | `activeCredentialAlias`: the resulting alias or `null`; `changed`: boolean, `false` if the selection was already the requested value. | `readOnlyHint: false` |

Validate a string alias against one readable settings snapshot before changing the selection, even when it is the already selected alias. Return `credential_not_found` for an unknown alias without changing the selection. Listing and string selection return `settings_unavailable` for missing, invalid, or unreadable settings; clearing does not require reading settings. Tool errors set `isError: true` and return `{ error: { kind, message } }` in structured content and as matching JSON text. Use fixed messages. The successful `changed` result compares the previous and next values in the instance when the selection is updated.

### 4.3 HTTP credential selection

Capture the instance's active alias at the start of the call, before asynchronous settings reads. Resolve the applicable profile from the same settings snapshot as the endpoint, before sending HTTP bytes. Changing only the active selection does not change the profile for a call already in progress. Return its result normally, without cancellation, retry, or additional response metadata due to the selection change. Calls started after the change use the new default when no alias is supplied. Existing checks for profile revisions and session validity still apply.

Keep the optional parameter named `credentialAlias` so existing explicit calls remain valid. The string value is the saved profile's alias (its name), not a profile object or a credential value. A per-call override does not change the instance's selection, even if the call fails.

| `http_request` input | Effective behavior |
| --- | --- |
| `credentialAlias` is a string | Use the profile with that exact alias instead of the active profile. An unknown alias returns `credential_not_found`; do not fall back to the active profile. |
| `credentialAlias` is `null` | Use No Auth for this call only, even when an active profile exists. |
| `credentialAlias` is omitted | If no alias is active, use No Auth, even when profiles are saved. Otherwise use the active alias; if it no longer identifies a saved profile, return `credential_not_found` before sending HTTP. |

Apply the existing [pre-send error precedence](203_spec-tool-http-authentication.md#structured-tool-failures-before-sending) to the effective alias, regardless of how it was selected. [Phase 7](700_spec-tool-phase-7-origin-agnostic-credential-profiles.md) removes the original origin binding. If the configured endpoint is not HTTPS, return `credential_https_required` for a known selected profile and send no HTTP. Do not choose another profile based on the destination. If the selected OAuth profile requires sign-in, keep the existing failure and guidance. The `http_request` result shape does not change.

**Digest writes.** Under [Digest-002](400_spec-design-phase-4-advanced-http-authentication.md#digest-auth), a usable challenge for a write must come from a successful (`2xx`) read actually authenticated with the same Digest profile in the same MCP instance. The read qualifies whether it used an explicit `credentialAlias` or the active default; a No Auth read does not qualify. Keep the existing checks for profile revision, origin, realm, URI protection space, and challenge validity. Switching the active alias neither transfers nor clears a cached challenge. If the profile selected for a write has no matching usable challenge, return `digest_challenge_required` before sending the write. Never probe or retry a write to obtain a challenge.

## 5. Acceptance criteria

- **AC-001 — Lifecycle:** Start with no profiles and create the first profile through the panel. Verify that it is listed but not selected. Repeat startup with several existing profiles and verify that none is selected. Set a profile, restart the instance, and verify that the profiles remain available but the selection is `null`.
- **AC-002 — Discovery and privacy:** On both MCP revisions, verify the tool schemas and annotations, sorted results, unknown alias, no-op set and clear, and unavailable settings behavior. Verify that clearing works with unreadable settings and that failed string selections leave the selection unchanged. Check successful and failed results for absence of private metadata and synthetic secret values. Neither tool makes a request to the API or identity provider.
- **AC-003 — Isolation and no disk writes:** Start two instances on the same settings directory. Set different active aliases and clear one; verify that each instance observes only its own choice. Verify that list, set, and clear leave the settings file, history, OAuth and Digest profile revisions, and local session state unchanged.
- **AC-004 — Request selection:** Against local HTTPS fixtures, verify active default, explicit alias, explicit `null`, and the no-selection default. With saved profiles but no active choice, verify that a `POST` without an alias still sends no managed credential. Verify that HTTP endpoints for managed calls and unknown aliases fail before an HTTP request. Pause a call's settings read, switch the active alias, and verify that the call still uses its original alias when the read resumes. Also hold an HTTP response during a switch; verify that it returns normally without a retry and that the next call without an alias uses the new default.
- **AC-004a — Per-call override:** With `dev` active and a saved `staging` profile, call `http_request` with `credentialAlias: "staging"`. Verify that the HTTPS fixture receives the `staging` credential and that the next call without an alias uses `dev`. Verify that a successful override, an explicit `null`, and an unknown alias each leave the active selection unchanged.
- **AC-005 — Profile changes:** Edit or remove an inactive profile through the panel without affecting the selection. Remove the active profile while another remains, then remove the last remaining profile. In both cases, verify that listing retains the active alias but no longer lists its profile and that an alias-less request fails with `credential_not_found` without sending HTTP. Recreate a profile with the selected alias and verify that the next alias-less request resolves the currently saved profile, not the removed one. Clear the selection and verify that an alias-less request uses No Auth again.
- **AC-006 — Digest writes:** In one instance with two Digest profiles for the same HTTPS endpoint, set `dev` as active. Verify that a No Auth `GET` does not prepare a write. Complete a Digest-authenticated `GET` without an alias and verify that a `POST` without an alias succeeds as `dev`. Switch to `staging`, which has no cached challenge. Verify that the same `POST` now returns `digest_challenge_required` without sending HTTP, while a `POST` explicitly selecting `dev` still succeeds with its usable challenge.

## 6. Test automation strategy

Extend the compiled-server Node.js smoke suite with isolated settings directories and loopback HTTP/HTTPS fixtures. Exercise both MCP revisions, two instances sharing one settings directory, restart, and profile creation and removal through the existing panel routes. Use synthetic credentials and verify that listing and selection do not change settings or history. Run type checking, the build, and the full smoke suite before completing the phase.

## 7. Rationale and compatibility

An instance-local selection lets agents reuse one default without changing another instance's behavior or rewriting settings. Listing only aliases and modes is enough to choose a profile without exposing provider configuration.

**No settings migration.** Existing explicit aliases keep their behavior. Existing calls that omit `credentialAlias` continue to use No Auth unless someone explicitly sets an active alias in that instance. After selection, omission uses the active alias, including for writes. Use `credentialAlias: null` for a single No Auth call, or clear the instance default to restore No Auth for omitted aliases. Document these rules and restart behavior in MCP discovery, the README, and the changelog when implementing the phase.

## 8. Dependencies and integrations

Reuse the [local settings store](202_spec-design-local-settings-ui.md), [HTTP authentication contract](203_spec-tool-http-authentication.md), [advanced authentication behavior](400_spec-design-phase-4-advanced-http-authentication.md), and [Credential Profiles panel](500_spec-design-phase-5-professional-settings-panel.md). No new dependencies or external services are required.

## 9. Examples and edge cases

- Saved settings contain `staging` and `dev`: a fresh instance lists both and reports `activeCredentialAlias: null`. Selecting `dev` affects only that instance until it is cleared or restarted.
- `dev` is active: `{ "method": "GET", "credentialAlias": "staging" }` uses `staging` for that request only. The next call without an alias still uses `dev`.
- `staging` is active after the user saves a new HTTPS endpoint: a call that omits the alias still uses `staging`. If the user saves an HTTP endpoint, the same call fails with `credential_https_required` without sending a request or trying another alias.
- A user wants a one-off call without managed authentication: `{ "method": "GET", "credentialAlias": null }` leaves the instance's selection unchanged. Passing `{ "credentialAlias": null }` to `set_active_credential_profile` clears it instead.

## 10. Validation and delivery order

1. Add instance-local selection and both MCP tools; verify lifecycle, isolation, and privacy.
2. Apply the `http_request` selection contract; verify overrides, removal, and in-flight behavior.
3. Document the tools and compatibility in discovery, the README, and the changelog; run the final checks.

## 11. Related specifications

- [Phase 5 — Professional Settings Panel](500_spec-design-phase-5-professional-settings-panel.md)
- [Phase 7 — Origin-Agnostic Credential Profiles](700_spec-tool-phase-7-origin-agnostic-credential-profiles.md)