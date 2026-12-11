---
title: 'Phase 5: Professional Settings Panel'
date_created: 2026-12-09
---

# Phase 5: Professional Settings Panel

**Status:** Implemented; the Phase 5 roadmap verification was reported complete (§6.1).

## 1. Purpose and scope

Make PostMate's local browser panel easy to set up, use daily, and troubleshoot. Build on the [Phase 2 configuration contract](202_spec-design-local-settings-ui.md) and the [Phase 3 embedded panel](300_spec-architecture-phase-3-in-process-settings-panel.md). [Phase 4](400_spec-design-phase-4-advanced-http-authentication.md) ships functional forms and sign-in controls; Phase 5 improves their presentation and usability. Conditional AWS SigV4 support does not block this phase.

Out of scope: remote hosting, multi-user administration, a new secret store, new authentication modes, connectivity tests or an API request console, and changes to the `http_request` contract. Do not add profile import, export, or rename, or a UI for browsing or restoring history. OpenAPI, collections, and environments remain later phases.

## 2. Definitions

- **Saved settings:** The active configuration committed for one PostMate installation and used by new MCP calls.
- **Draft:** Unsaved form values in the current browser view. A draft does not change runtime behavior, is not shared between tabs, and is not restored after closing the tab. Do not persist it in browser storage.
- **Credential alias:** The non-secret identifier passed through `credentialAlias` to select a saved profile. The profile's credentials are entered locally.

## 3. Requirements and constraints

- **REQ-001 — Make common tasks easy to find.** Open the panel on Connection. Brand the top bar with **PostMate** only; identify the current section in navigation and its heading. Provide navigation to Connection, Credential Profiles, HTTP Policies, and TLS, each with its own review flow. Show unsaved changes while editing and require an explicit decision before discarding them when switching sections in the panel. Do not autosave. Show a saved endpoint as configured, not connected or verified. Opening the panel, validating settings, and saving do not probe the API or token endpoints.
- **REQ-002 — Guide edits and show their effect.** Use field labels, examples, and actionable validation messages. Keep units in field labels and put ranges, defaults, and other contextual help on a `?` button next to the relevant field label, not in the card heading. Open help on hover, keyboard focus, or tap; dismiss it with Escape. Keep errors, warnings, and result messages visible. Review only the proposed change, distinguish saved and proposed non-secret values, and require a separate action to commit. After a confirmed save, identify what was saved and state that new calls in this installation use it without a restart. Handle invalid, stale, and uncertain saves as described in §4.1.
- **REQ-003 — Manage profiles and sign-in locally.** List alias and mode or grant without exposing credential values. Provide explicit add, edit, and remove actions. Use the [Phase 4 labels and field visibility rules](400_spec-design-phase-4-advanced-http-authentication.md#local-settings-panel-labels). [Phase 7](700_spec-tool-phase-7-origin-agnostic-credential-profiles.md) removes the former profile origin field from both panels. Keep Authorization Code session status and actions separate from saved-profile state (§4.2). Do not contact the provider to render status or imply that local sign-out revokes provider access.
- **UX-001 — Accessible, responsive interface.** Target WCAG 2.2 AA. Support the complete workflow by keyboard with logical focus order, visible focus, meaningful labels, and status indicators that do not rely on color. On a validation failure, put keyboard focus on the error summary or first invalid field and associate field errors with their inputs. Make save feedback and status changes available to assistive technology. At 320 CSS pixels, including with long aliases or URLs, navigation, review pages, and forms remain usable without page-level horizontal scrolling.
- **UX-002 — Keep the editor interactive.** Use a consistent layout with visible section navigation, section status, and a clear primary action for each step. Update mode- and grant-specific fields, local validation hints, and the unsaved-change indicator in place, without reloading the page. On a mode or grant change, retain only applicable non-secret draft values. Keep the current section and safe draft values when moving between editing and review. Show when review or save is in progress and prevent duplicate submissions while it is pending. Show validation, conflict, and save feedback in the relevant section rather than sending users to a standalone status page. OAuth provider navigation and explicit credential reveal may use separate views.
- **SEC-001 — Preserve the local trust boundary.** Keep the panel loopback-only and preserve exact `Host` and `Origin` checks, confirmed writes, protected reveal behavior, and the block on API requests to the panel. Do not expose it through a proxy. Preserve panel startup and recovery behavior. `settings` still returns only the verified local link on success.
- **SEC-002 — Keep secrets out of ordinary views.** Do not prefill saved secrets or put them in URLs, hidden form fields, browser storage, logs, or MCP results. If the existing explicit reveal action is used, show only the selected saved credential with the existing protections. Never display issued OAuth tokens, authorization codes, or PKCE verifiers. Serve panel assets locally; no content delivery network, third-party fonts, analytics, or embedded provider pages.
- **CON-001 — Preserve compatibility.** Reuse existing settings validation and persistence. Preserve existing settings keys and values, saved profiles, recovery, and MCP input and result shapes. Unset settings may use new built-in defaults; do not rewrite existing values to apply a new default. Any new dependency or change to the trust boundary requires separate review before implementation.
- **CON-002 — Use the shorter settings tool name.** Advertise and accept `settings` on both supported MCP revisions instead of `get_settings_ui_url`, without a compatibility alias. Update direct callers and reconnect clients after upgrading. The local URL and its result shape are unchanged.

## 4. Interfaces and data contracts

| Panel section | Content and actions |
| --- | --- |
| Connection | Distinguish **Not configured**, **Configured** (show the saved endpoint), and **Settings unavailable**. Allow setting, replacing, or clearing the endpoint through review. Explain the HTTP(S) syntax: no login information, query, or fragment; do not put secrets in the path. Managed credentials require HTTPS. Before confirming a new HTTPS endpoint in either panel, warn that managed credentials can be sent there, including when an instance has an active profile and the alias is omitted. Point to the TLS section for private CA settings. |
| Credential Profiles | Show a useful empty state: there is no No Auth profile to add. From each saved profile, offer only applicable actions and explain how to use its alias in `http_request`. Refer to [Phase 6](600_spec-tool-phase-6-active-credential-profiles.md#43-http-credential-selection) for omission and `null`; the panel does not control the active profile. |
| HTTP Policies | Show saved values directly in three editor cards: Request timeout, HTTP body limit, and Response headers. Show built-in defaults and ranges from [202](202_spec-design-local-settings-ui.md#settings-file-fields), and distinguish saved values from per-call overrides (§4.3). Use one review and confirmation for all three cards. |
| TLS | Use **Extra CA Certificates** for the local PEM bundle and **TLS Certificate Verification** for the verification mode. Each field has its own help; show the corresponding launch variable (`NODE_EXTRA_CA_CERTS` or `NODE_TLS_REJECT_UNAUTHORIZED`) there. Validate CA files locally without contacting endpoints. Offer **Inherit launch environment**, **Verify**, and **Do not verify (local development only)**. Warn when turning verification off. A confirmed override takes precedence for new connections without a restart; OAuth and Digest always verify TLS. See the [TLS launch policy](201_spec-tool-read-only-http-requests.md#tls-launch-policy). |

### 4.1 Review, save, and recovery

- **Review and go back:** Show which fields change, identifying removals and changes to what MCP can see. Leaving review to edit again keeps validated non-secret draft values without writing settings. In the interactive profile editor, also retain newly typed credentials in the browser form while reviewing so **Back to edit** restores them for correction. Reviews and errors must not echo secret inputs or rejected URL components that can contain credentials.
- **Invalid form:** Show field-specific guidance where possible. Preserve safe draft values but leave credential fields blank; prompt for re-entry when needed. Do not write the active file or history.
- **Stale or expired form:** Explain that the settings changed or the form expired. Offer to load the latest saved state and review any re-entered changes. Never merge a draft into newer settings, reapply it automatically, or reuse the submitted credential.
- **Unavailable or uncertain save:** If settings cannot be read, do not show defaults as saved values or offer edits against an unknown revision. Point the user to reopening the panel after checking `dist/local-data/` and the existing recovery paths in [202](202_spec-design-local-settings-ui.md). If the result of a save cannot be confirmed, ask the user to reopen and check the committed state before retrying; do not assert that the save succeeded or that it definitely rolled back. If a save committed but old history could not be cleaned up, show success with a distinct cleanup warning. Browsing and validation do not trigger settings recovery.

### 4.2 Profile and session workflows

- **Add versus edit:** Adding requires an unused alias. Editing starts from a selected existing alias, which is fixed for that edit. Prefill only safe, non-secret metadata, never saved credentials. Show the credential inputs for the selected mode in Add or Edit before **Review profile**. The review request contains only metadata; the save request sends the new values only after confirmation. Clear credential inputs when switching modes or grants, discarding the form, after a rejected review, and when submitting a confirmed save. A blank optional secret follows the selected mode's rules; it never means to retain the old value. Explain the existing plaintext-storage and retained-history behavior before submission. Removing a profile requires explicit confirmation naming the alias and does not erase old history. The `/classic` fallback still collects credential values on its confirmation screen.
- **Reveal:** Offer the existing protected **Show** action only where there is a saved credential to reveal. It opens a view for the selected credential and does not fill the editor or affect the saved configuration.
- **OAuth Authorization Code:** In the embedded panel identify the owning MCP instance context and distinguish **Signed out**, **Sign-in pending**, and **Signed in**. Offer confirmed sign-in when signed out, cancel while pending, and sign-in again or local sign-out when signed in. Provide a way to return to the profile and read its current state after callback, denial, or cancellation without a provider request. In standalone mode show that the profile is configured, not that it is signed out, and direct the user to open the owning instance's panel via `settings`. Other OAuth grants and Digest profiles have no interactive sign-in controls. Replacing or removing a profile invalidates its existing session under Phase 4; local sign-out alone does not change the profile or affect other instances.

### 4.3 HTTP policy help

In tooltips, lead with what the setting does and show defaults, limits, or a short example where useful. Use plain language; keep technical parameter names in the tool documentation unless a name is needed to configure the field. Use locally available Segoe UI with a system sans-serif fallback and readable spacing, without loading fonts over the network.

| Setting | Explain in the panel |
| --- | --- |
| Request timeout | Milliseconds. `timeoutMs` can override the saved timeout for one call. |
| HTTP body limit | Show the built-in default of 1 MiB (1,048,576 bytes) and the maximum of 16 MiB (16,777,216 bytes). The saved limit caps the encoded request and defaults the response limit after decompression. `maxResponseBodyBytes` may only lower the response limit; it does not change the request limit. |
| Share allowlisted response header values with the AI agent | On by default. This controls whether tool results include values; it does not share unlisted or protected values. Turning it off omits values, not names, subject to response filtering. `returnResponseHeaderValues` can override the saved flag for one call, not the allowlist. |
| Response header allowlist | Add or remove one row per header. Each row offers searchable suggestions from a bundled [IANA HTTP Field Name Registry](https://www.iana.org/assignments/http-fields/) snapshot and common extensions, or accepts a custom name. The allowlist applies only to response header values and cannot be overridden per call. An empty list allows no values, even if visibility is on. Protected values remain omitted. |

Use the same navigation and saved-setting workflows in embedded and standalone panels; only instance-specific actions differ. React and TypeScript implement the interactive views; Vite builds the bundle served locally by the existing panel server. The server remains responsible for validation, review, confirmation, and persistence. Keep the server-rendered fallback at `/classic`.

## 5. Acceptance criteria

- **AC-001:** From `settings`, set, replace, and clear the endpoint. Review shows the old and proposed state; going back or discarding makes no save. Update HTTP Policies separately, including an intentionally empty allowlist. The next calls on two existing MCP connections in the same installation use the saved changes. Opening, reviewing, and confirming these changes make no requests to the API or token endpoints.
- **AC-002:** Add, edit, reveal, and remove a profile from Credential Profiles. Check applicable fields and the two legacy warnings (OAuth Password Credentials and Digest MD5), and reject a duplicate alias in Add. Editing a profile does not prefill or silently reuse a saved secret. Using an Authorization Code fixture, check signed-out, pending, and signed-in states, and cancel or deny an attempt with no prior session. Verify that signing out changes the local status to signed out without ending a session in a second MCP instance. Standalone offers no sign-in or sign-out. Ordinary views, reviews, and errors contain no synthetic credential values or protocol secrets.
- **AC-003:** Exercise a stale tab, invalid form, unavailable settings, an unconfirmed save, and a successful save with a cleanup warning. A stale or invalid form does not overwrite active settings or add history; a read-only visit does not recover settings. Verify accurate feedback and recovery actions, no automatic retry, and cleared secret fields on re-entry.
- **AC-004:** In a supported browser, use only the keyboard to navigate, review or discard edits, correct an invalid field, confirm saving, and reach profile actions. Verify visible focus, perceivable validation and save feedback with assistive technology, and contrast. At 320 CSS pixels, check forms and review screens with long aliases and URLs, without page-level horizontal scrolling.
- **AC-005:** Verify exact panel Host and Origin restrictions, protected reveal, no external asset requests, and destination blocking. Both MCP revisions list `http_request` and `settings`, return a working local link for `settings`, and reject direct calls to the retired settings-link name. Both use the same saved policy values when supplied and the 1 MiB built-in default if no body limit is saved. Existing installations use their saved settings without migration, and standalone retains its existing lifetime.
- **AC-006:** In a browser, switch authentication modes and grants without a page reload. Verify that irrelevant fields disappear and their values are not submitted, while applicable non-secret draft values remain. Return from review to edit and verify that the safe draft and section are preserved. With a deliberately delayed save, verify visible progress, one submission despite repeated activation, and in-place feedback after completion.

## 6. Test automation strategy

Use the existing Node.js smoke suite and isolated loopback fixtures for section navigation, review and save, stale edits, settings compatibility, request counts, secret non-disclosure, and MCP regressions. Use synthetic credentials only. Verify the user-facing workflow, focus and assistive technology feedback, contrast, and narrow-width layout in a local browser. Record browser and assistive technology versions and separate manual results from automated results. Automated form tests are not a substitute for the browser checks.

**Automated acceptance:** Type checking, the build, and the full smoke suite passed on Windows with Node.js 24.14.0. The suite covers the local routes and MCP behavior. It also verifies that reading the panel does not recover invalid settings, an unconfirmed save responds with reload guidance and cannot be replayed with the same ticket, and a committed save reports a cleanup warning separately. The suite does not exercise the browser interaction or assistive technology in the checklist below.

### 6.1 Browser acceptance checklist

**Verification status:** Browser usability, local security controls, and compatibility with existing settings and MCP clients were reported verified. Browser and assistive technology versions and individual checklist results are not recorded here.

Use a disposable build so test saves do not change real settings or history. After `npm run build`, copy the files directly under `dist/` into a new sibling directory such as `dist-acceptance/`, **without** copying `local-data/`. Start it with `node dist-acceptance/index.js --settings`. For an embedded panel, use that same test entry point in a separate MCP connection and call `settings`. Use synthetic aliases, credentials, and `https://example.test` destinations. Do not record credentials, panel URLs, or OAuth handoff links in the results.

| Check | What to verify |
| --- | --- |
| Keyboard and announcements (AC-004) | With only Tab, Shift+Tab, Enter, and Space, visit all four sections, correct an invalid field, go back from review, and confirm a save. Reach **Show** for a saved profile. Check visible focus and contrast; with a screen reader, listen for validation and save messages. |
| Narrow layout (AC-004) | At 320 CSS pixels, check the editors and review screens with a long URL and a 255-character alias. Action buttons and text remain usable without page-level horizontal scrolling. |
| Header picker (AC-001, AC-004) | In HTTP Policies, add a row, search for a standard header and select it with the arrow keys and Enter. Add a custom name, then remove all rows. Check that the preview shows an empty allowlist and there is no page-level horizontal scrolling when the dropdown is open at 320 CSS pixels. |
| TLS settings | Verify that each field names its launch variable in its own help. Review a verification change and check the warning for **Do not verify (local development only)**. Go back without saving, then confirm a valid override and clear it to return to inheritance. |
| Field help (UX-001) | In Response headers and TLS, verify that each `?` button is next to its own field and shows only that field's help. Opening help next to the header visibility checkbox must not toggle it. Hover or focus `?` and move the pointer onto the tooltip. Verify it stays readable, can be dismissed with Escape, and does not cause horizontal scrolling at 320 CSS pixels. Test tapping on a touch screen. Errors and warnings must remain visible. |
| Mode switching and draft (AC-002, AC-006) | In Credential Profiles, verify the applicable credential inputs appear before Review profile. Check that the review request omits all credential inputs and that Back to edit keeps values typed in that edit. Switch modes or OAuth grants: credential inputs are cleared and shared metadata remains. Only Confirm and save sends the new values. Editing a saved profile never pre-fills a credential. Check both legacy warnings. |
| Delayed save (AC-006) | With network throttling enabled in the browser, confirm a save and try to activate confirmation again before it returns. Check visible progress, exactly one POST to the section's save route, and a result message in the same section. |
| Stale tab and local assets (AC-003, AC-005) | Review a change in one tab, save a different change in another, then confirm the stale review. The panel asks to reload and does not overwrite the newer change. Check that regular panel views load resources only from the panel origin. |

For a detailed acceptance record, capture the date, browser and version, assistive technology and version, and a result for each check (pass, fail, or not run).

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
4. Verify the `settings` rename on both MCP revisions without changing the `http_request` contract. After upgrading, reconnect existing clients so they discover the new name.

## 11. Related specifications

- [202 — Local settings UI](202_spec-design-local-settings-ui.md)
- [300 — In-Process Settings Panel](300_spec-architecture-phase-3-in-process-settings-panel.md)
- [400 — Advanced HTTP Authentication](400_spec-design-phase-4-advanced-http-authentication.md)
- [102 — Trust boundaries](102_spec-architecture-trust-boundaries.md)
- [600 — Active Credential Profiles (planned follow-up)](600_spec-tool-phase-6-active-credential-profiles.md)
