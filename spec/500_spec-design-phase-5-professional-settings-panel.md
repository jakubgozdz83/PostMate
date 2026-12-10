---
title: 'Phase 5: Professional Settings Panel'
date_created: 2026-12-09
---

# Phase 5: Professional Settings Panel

**Status:** TO-BE. This specification describes a planned upgrade to the existing local settings panel.

## 1. Purpose and scope

Make PostMate's local browser panel easy to set up, use daily, and troubleshoot. Build on the [Phase 2 configuration contract](202_spec-design-local-settings-ui.md) and the [Phase 3 embedded panel](300_spec-architecture-phase-3-in-process-settings-panel.md). [Phase 4](400_spec-design-phase-4-advanced-http-authentication.md) ships functional forms and sign-in controls; Phase 5 improves their presentation and usability. Conditional AWS SigV4 support does not block this phase.

Out of scope: remote hosting, multi-user administration, a new secret store, new authentication modes, connectivity tests or an API request console, and changes to the Model Context Protocol (MCP) tools or their contracts. Do not add profile import, export, or rename, or a UI for browsing or restoring history. OpenAPI, collections, and environments remain later phases.

## 2. Definitions

- **Saved settings:** The active configuration committed for one PostMate installation and used by new MCP calls.
- **Draft:** Unsaved form values in the current browser view. A draft does not change runtime behavior, is not shared between tabs, and is not restored after closing the tab. Do not persist it in browser storage.
- **Credential alias:** The non-secret identifier passed through `credentialAlias` to select a saved profile. The profile's credentials are entered locally.

## 3. Requirements and constraints

- **REQ-001 — Make common tasks easy to find.** Open the panel on Connection. Provide navigation to Connection, Credential Profiles, and HTTP Policies, identify the current section, and give each section its own heading and review flow. Show unsaved changes while editing and require an explicit decision before discarding them when switching sections in the panel. Do not autosave. Show a saved endpoint as configured, not connected or verified. Opening the panel, validating settings, and saving do not probe the API or token endpoints.
- **REQ-002 — Guide edits and show their effect.** Use field labels, examples, and actionable validation messages. Keep units and allowed ranges visible on policy fields. Review only the proposed change, distinguish saved and proposed non-secret values, and require a separate action to commit. After a confirmed save, identify what was saved and state that new calls in this installation use it without a restart. Handle invalid, stale, and uncertain saves as described in §4.1.
- **REQ-003 — Manage profiles and sign-in locally.** List alias, mode or grant, and trusted HTTPS origin without exposing credential values. Provide explicit add, edit, and remove actions. Use the [Phase 4 labels and field visibility rules](400_spec-design-phase-4-advanced-http-authentication.md#local-settings-panel-labels). Keep Authorization Code session status and actions separate from saved-profile state (§4.2). Do not contact the provider to render status or imply that local sign-out revokes provider access.
- **UX-001 — Accessible, responsive interface.** Target WCAG 2.2 AA. Support the complete workflow by keyboard with logical focus order, visible focus, meaningful labels, and status indicators that do not rely on color. On a validation failure, put keyboard focus on the error summary or first invalid field and associate field errors with their inputs. Make save feedback and status changes available to assistive technology. At 320 CSS pixels, including with long aliases or URLs, navigation, review pages, and forms remain usable without page-level horizontal scrolling.
- **UX-002 — Keep the editor interactive.** Use a consistent layout with visible section navigation, section status, and a clear primary action for each step. Update mode- and grant-specific fields, local validation hints, and the unsaved-change indicator in place, without reloading the page. On a mode or grant change, retain only applicable non-secret draft values. Keep the current section and safe draft values when moving between editing and review. Show when review or save is in progress and prevent duplicate submissions while it is pending. Show validation, conflict, and save feedback in the relevant section rather than sending users to a standalone status page. OAuth provider navigation and explicit credential reveal may use separate views.
- **SEC-001 — Preserve the local trust boundary.** Keep the panel loopback-only and preserve exact `Host` and `Origin` checks, confirmed writes, protected reveal behavior, and the block on API requests to the panel. Do not expose it through a proxy or change its startup, discovery, or recovery contract. `get_settings_ui_url` still returns only the verified local link on success.
- **SEC-002 — Keep secrets out of ordinary views.** Do not prefill saved secrets or put them in URLs, hidden form fields, browser storage, logs, or MCP results. If the existing explicit reveal action is used, show only the selected saved credential with the existing protections. Never display issued OAuth tokens, authorization codes, or PKCE verifiers. Serve panel assets locally; no content delivery network, third-party fonts, analytics, or embedded provider pages.
- **CON-001 — Preserve compatibility.** Reuse existing settings validation and persistence. Preserve settings keys, saved profiles, recovery, and the MCP tools and schemas. No migration or new UI framework is required by this specification. Any new dependency or change to the trust boundary requires separate review before implementation.

## 4. Interfaces and data contracts

| Panel section | Content and actions |
| --- | --- |
| Connection | Distinguish **Not configured**, **Configured** (show the saved endpoint), and **Settings unavailable**. Allow setting, replacing, or clearing the endpoint through review. Explain the HTTP(S) syntax: no login information, query, or fragment; do not put secrets in the path. Managed credentials require the profile's exact HTTPS origin. Point to the existing [private CA instructions](../README.md#https-and-private-certificates); TLS launch settings are not editable here. |
| Credential Profiles | Show a useful empty state: omitting `credentialAlias` means No Auth; there is no No Auth profile to add. From each saved profile, offer only applicable actions and explain how to use its alias in `http_request`. |
| HTTP Policies | Show saved values, built-in defaults and ranges from [202](202_spec-design-local-settings-ui.md#settings-file-fields), and distinguish saved values from per-call overrides (§4.3). Preserve a deliberately empty response-header allowlist. |

### 4.1 Review, save, and recovery

- **Review and go back:** Show which fields change, identifying removals and changes to what MCP can see. Leaving review to edit again keeps validated non-secret draft values without writing settings. Reviews and errors must not echo secret inputs or rejected URL components that can contain credentials.
- **Invalid form:** Show field-specific guidance where possible. Preserve safe draft values but leave credential fields blank; prompt for re-entry when needed. Do not write the active file or history.
- **Stale or expired form:** Explain that the settings changed or the form expired. Offer to load the latest saved state and review any re-entered changes. Never merge a draft into newer settings, reapply it automatically, or reuse the submitted credential.
- **Unavailable or uncertain save:** If settings cannot be read, do not show defaults as saved values or offer edits against an unknown revision. Point the user to reopening the panel after checking `dist/local-data/` and the existing recovery paths in [202](202_spec-design-local-settings-ui.md). If the result of a save cannot be confirmed, ask the user to reopen and check the committed state before retrying; do not assert that the save succeeded or that it definitely rolled back. If a save committed but old history could not be cleaned up, show success with a distinct cleanup warning. Browsing and validation do not trigger settings recovery.

### 4.2 Profile and session workflows

- **Add versus edit:** Adding requires an unused alias. Editing starts from a selected existing alias, which is fixed for that edit. Prefill only safe, non-secret metadata, never saved credentials. Follow the existing replacement contract: enter the credentials required by the resulting mode at confirmation. A blank optional secret follows the selected mode's rules; it never means to retain the old value. Explain the existing plaintext-storage and retained-history behavior before submission. Removing a profile requires explicit confirmation naming the alias and does not erase old history.
- **Reveal:** Offer the existing protected **Show** action only where there is a saved credential to reveal. It opens a view for the selected credential and does not fill the editor or affect the saved configuration.
- **OAuth Authorization Code:** In the embedded panel identify the owning MCP instance context and distinguish **Signed out**, **Sign-in pending**, and **Signed in**. Offer confirmed sign-in when signed out, cancel while pending, and sign-in again or local sign-out when signed in. Provide a way to return to the profile and read its current state after callback, denial, or cancellation without a provider request. In standalone mode show that the profile is configured, not that it is signed out, and direct the user to open the owning instance's panel via `get_settings_ui_url`. Other OAuth grants and Digest profiles have no interactive sign-in controls. Replacing or removing a profile invalidates its existing session under Phase 4; local sign-out alone does not change the profile or affect other instances.

### 4.3 HTTP policy help

| Setting | Explain in the panel |
| --- | --- |
| Request timeout | Milliseconds. `timeoutMs` can override the saved timeout for one call. |
| HTTP body limit | Bytes, with the default and maximum also shown in MiB. The saved limit caps the encoded request and defaults the response limit after decompression. `maxResponseBodyBytes` may only lower the response limit; it does not change the request limit. |
| Response header visibility | `returnResponseHeaderValues` can override the saved visibility for one call. Turning visibility off omits values, not header names, subject to the existing response filtering. |
| Response header allowlist | Applies only to response header values, is not overridable per call, and is not an allowlist for requests or destinations. An empty list allows no values, even if visibility is on. Protected values remain omitted. |

Use the same navigation and saved-setting workflows in embedded and standalone panels; only instance-specific actions differ. The UI enhances editing and feedback; the server remains responsible for validation, review, confirmation, and persistence. Local assets are required. The choice of UI framework and the exact visual treatment are implementation decisions subject to CON-001.

## 5. Acceptance criteria

- **AC-001:** From `get_settings_ui_url`, set, replace, and clear the endpoint. Review shows the old and proposed state; going back or discarding makes no save. Update HTTP Policies separately, including an intentionally empty allowlist. The next calls on two existing MCP connections in the same installation use the saved changes. Opening, reviewing, and confirming these changes make no requests to the API or token endpoints.
- **AC-002:** Add, edit, reveal, and remove a profile from Credential Profiles. Check applicable fields and the two legacy warnings (OAuth Password Credentials and Digest MD5), and reject a duplicate alias in Add. Editing a profile does not prefill or silently reuse a saved secret. Using an Authorization Code fixture, check signed-out, pending, and signed-in states, and cancel or deny an attempt with no prior session. Verify that signing out changes the local status to signed out without ending a session in a second MCP instance. Standalone offers no sign-in or sign-out. Ordinary views, reviews, and errors contain no synthetic credential values or protocol secrets.
- **AC-003:** Exercise a stale tab, invalid form, unavailable settings, an unconfirmed save, and a successful save with a cleanup warning. A stale or invalid form does not overwrite active settings or add history; a read-only visit does not recover settings. Verify accurate feedback and recovery actions, no automatic retry, and cleared secret fields on re-entry.
- **AC-004:** In a supported browser, use only the keyboard to navigate, review or discard edits, correct an invalid field, confirm saving, and reach profile actions. Verify visible focus, perceivable validation and save feedback with assistive technology, and contrast. At 320 CSS pixels, check forms and review screens with long aliases and URLs, without page-level horizontal scrolling.
- **AC-005:** Verify exact panel Host and Origin restrictions, protected reveal, no external asset requests, and destination blocking. Both MCP revisions expose the same tools, schemas, and results as before the UI upgrade. Existing installations use their saved settings without migration, and standalone retains its existing lifetime.
- **AC-006:** In a browser, switch authentication modes and grants without a page reload. Verify that irrelevant fields disappear and their values are not submitted, while applicable non-secret draft values remain. Return from review to edit and verify that the safe draft and section are preserved. With a deliberately delayed save, verify visible progress, one submission despite repeated activation, and in-place feedback after completion.

## 6. Test automation strategy

Use the existing Node.js smoke suite and isolated loopback fixtures for section navigation, review and save, stale edits, settings compatibility, request counts, secret non-disclosure, and MCP regressions. Use synthetic credentials only. Verify the user-facing workflow, focus and assistive technology feedback, contrast, and narrow-width layout in a local browser. Record browser and assistive technology versions and separate manual results from automated results. Automated form tests are not a substitute for the browser checks.

**Automated acceptance:** Type checking, the build, and the full smoke suite passed on Windows with Node.js 24.14.0. The suite covers the local routes and MCP behavior. It also verifies that reading the panel does not recover invalid settings, an unconfirmed save responds with reload guidance and cannot be replayed with the same ticket, and a committed save reports a cleanup warning separately. The suite does not exercise the browser interaction or assistive technology in the checklist below.

### 6.1 Browser acceptance checklist

Use a disposable build so test saves do not change real settings or history. After `npm run build`, copy the files directly under `dist/` into a new sibling directory such as `dist-acceptance/`, **without** copying `local-data/`. Start it with `node dist-acceptance/index.js --settings`. For an embedded panel, use that same test entry point in a separate MCP connection and call `get_settings_ui_url`. Use synthetic aliases, credentials, and `https://example.test` destinations. Do not record credentials, panel URLs, or OAuth handoff links in the results.

| Check | What to verify |
| --- | --- |
| Keyboard and announcements (AC-004) | With only Tab, Shift+Tab, Enter, and Space, visit all three sections, correct an invalid field, go back from review, and confirm a save. Reach **Show** for a saved profile. Check visible focus and contrast; with a screen reader, listen for validation and save messages. |
| Narrow layout (AC-004) | At 320 CSS pixels, check the editors and review screens with a long URL and a 64-character alias. Action buttons and text remain usable without page-level horizontal scrolling. |
| Mode switching and draft (AC-002, AC-006) | In Credential Profiles, switch modes and OAuth grants. Irrelevant fields disappear and are not sent in the review request; shared metadata remains. Back to edit keeps the safe draft. Editing a saved profile never pre-fills a credential. Check both legacy warnings. |
| Delayed save (AC-006) | With network throttling enabled in the browser, confirm a save and try to activate confirmation again before it returns. Check visible progress, exactly one POST to the section's save route, and a result message in the same section. |
| Stale tab and local assets (AC-003, AC-005) | Review a change in one tab, save a different change in another, then confirm the stale review. The panel asks to reload and does not overwrite the newer change. Check that regular panel views load resources only from the panel origin. |

Record the date, browser and version, assistive technology and version, and a result for each check (pass, fail, or not run). Keep browser acceptance pending until the checks pass.

## 7. Rationale and trade-offs

Phase 4 establishes authentication behavior and field names before Phase 5 reorganizes the interface. This lets the panel show meaningful status and guidance without copying configuration rules or introducing another API. Keeping assets and secrets local avoids adding external dependencies to the operator's workflow.

## 8. Dependencies and external integrations

Reuse the embedded browser panel, settings store, and Phase 4 profile and OAuth capabilities. No external service is required to load the panel or edit settings. Of the panel actions, only an explicit OAuth sign-in contacts the configured provider.

## 9. Examples and edge cases

- On first run, Connection explains how to configure the endpoint; an empty credential list is not an error and No Auth requires no profile.
- If a second tab saves a newer version, the first tab reports that its draft is stale and offers to reload the current settings. It does not merge credentials or silently retry the save.
- If the panel cannot confirm a save, reopening it may show either the previous or the new committed revision. The user checks the saved state before deciding whether to repeat the edit.

## 10. Validation and delivery order

1. Deliver section navigation, Connection and HTTP Policies forms, and shared review, validation, and save feedback.
2. Apply the same workflow to Credential Profiles and integrate the existing instance-local OAuth session actions.
3. Verify interaction, accessibility, local security controls, and compatibility against AC-001–AC-006 before closing the phase. Record the automated and manual results separately.
4. After accepting the panel under the existing tool names, follow up separately on a clearer name for `get_settings_ui_url`, which returns the local settings panel URL. Agree on the name and a compatibility plan before changing MCP discovery. The rename is not part of the panel acceptance criteria and does not affect `http_request`.

## 11. Related specifications

- [202 — Local settings UI](202_spec-design-local-settings-ui.md)
- [300 — In-Process Settings Panel](300_spec-architecture-phase-3-in-process-settings-panel.md)
- [400 — Advanced HTTP Authentication](400_spec-design-phase-4-advanced-http-authentication.md)
- [102 — Trust boundaries](102_spec-architecture-trust-boundaries.md)
