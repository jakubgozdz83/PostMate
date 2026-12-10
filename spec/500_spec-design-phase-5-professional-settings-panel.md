---
title: 'Phase 5: Professional Settings Panel'
date_created: 2026-12-09
---

# Phase 5: Professional Settings Panel

**Status:** TO-BE. This specification describes a planned upgrade to the existing local settings panel.

## 1. Purpose and scope

Make PostMate's local browser panel easy to set up, use daily, and troubleshoot. Build on the [Phase 2 configuration contract](202_spec-design-local-settings-ui.md) and the [Phase 3 embedded panel](300_spec-architecture-phase-3-in-process-settings-panel.md). [Phase 4](400_spec-design-phase-4-advanced-http-authentication.md) ships functional forms and sign-in controls; Phase 5 improves their presentation and usability. Conditional AWS SigV4 support does not block this phase.

Out of scope: remote hosting, multi-user administration, a new secret store, new authentication modes, an API request console, and changes to the Model Context Protocol (MCP) tools or their contracts. OpenAPI, collections, and environments remain later phases.

## 2. Definitions

- **Saved settings:** The active configuration committed for one PostMate installation and used by new MCP calls.
- **Draft:** Unsaved browser form values. A draft does not change runtime behavior and must not be stored in browser storage.
- **Credential alias:** The non-secret identifier passed through `credentialAlias` to select a saved profile. The profile's credentials are entered locally.

## 3. Requirements and constraints

- **REQ-001 — Make common tasks easy to find.** Provide clear navigation between Connection, Credential Profiles, and HTTP Policies. Show whether an endpoint is configured, whether settings are unavailable, and whether the form has unsaved changes. A saved endpoint is not proof that it is reachable; opening the panel, validating settings, and saving do not probe the API or token endpoints.
- **REQ-002 — Guide edits and show their effect.** Use field labels, examples, and actionable validation messages. Keep units and allowed ranges visible on policy fields. Before committing, show the non-secret changes and confirm them explicitly. On success, state that new calls on the same installation use the saved configuration without a restart. On a stale edit or save failure, do not claim success or overwrite newer settings. Preserve safe draft values where possible and ask the user to re-enter any secret that was not saved.
- **REQ-003 — Manage profiles and sign-in locally.** List alias, mode, and trusted HTTPS origin without exposing credential values. Make add, edit, and remove workflows discoverable. Use the [Phase 4 labels and field visibility rules](400_spec-design-phase-4-advanced-http-authentication.md#local-settings-panel-labels). For Authorization Code profiles, show this instance's sign-in status and offer explicit sign-in and sign-out actions in its embedded panel only. Make clear that other MCP instances have independent sessions. Do not contact the provider merely to render status or imply that local sign-out revokes provider access.
- **UX-001 — Accessible, responsive interface.** Support the complete workflow by keyboard with visible focus, meaningful labels, associated error messages, and non-color status indicators. Ensure status and validation updates are announced to assistive technology. Target WCAG 2.2 AA for the panel. At a viewport width of 320 CSS pixels, forms and navigation remain usable without horizontal scrolling.
- **SEC-001 — Preserve the local trust boundary.** Keep the panel loopback-only and preserve exact `Host` and `Origin` checks, confirmed writes, protected reveal behavior, and the block on API requests to the panel. Do not expose it through a proxy or change its startup, discovery, or recovery contract. `get_settings_ui_url` still returns only the verified local link on success.
- **SEC-002 — Keep secrets out of ordinary views.** Do not prefill saved secrets or put them in URLs, hidden form fields, browser storage, logs, or MCP results. If the existing explicit reveal action is used, show only the selected saved credential with the existing protections. Never display issued OAuth tokens, authorization codes, or PKCE verifiers. Serve panel assets locally; no content delivery network, third-party fonts, analytics, or embedded provider pages.
- **CON-001 — Preserve compatibility.** Reuse existing settings validation and persistence. Preserve settings keys, saved profiles, recovery, and the MCP tools and schemas. No migration or new UI framework is required by this specification. Any new dependency or change to the trust boundary requires separate review before implementation.

## 4. Interfaces and data contracts

| Panel section | Content and actions |
| --- | --- |
| Connection | Configured API endpoint, setup guidance, and a review-and-save flow for endpoint changes. |
| Credential Profiles | Profile list with non-secret metadata, mode-specific editor, confirmed removal, protected reveal where supported, and local OAuth sign-in status and actions. |
| HTTP Policies | Saved timeout, body size limit, response header visibility, and allowlist. Explain defaults and which values an individual MCP call can override. |

Browser navigation, validation, and error states must work with an unconfigured endpoint, missing or unreadable settings, and no saved profiles. Unavailable settings must not be presented as successfully loaded defaults. Merely browsing the panel does not start settings recovery. The exact visual layout and implementation technology can be chosen during design without changing these contracts.

## 5. Acceptance criteria

- **AC-001:** A user can open the panel from `get_settings_ui_url`, locate Connection, review an endpoint change, and save it. The next call on an existing MCP connection uses the new endpoint. Opening, validating, and saving the form make no requests to that API.
- **AC-002:** A user can add, edit, and remove profiles using only the fields for the selected mode. A user can sign in and sign out for Authorization Code through the panel. Ordinary views and errors contain no synthetic credential values or protocol secrets.
- **AC-003:** A stale draft in a second browser tab does not overwrite a newer save. An invalid or failed save keeps the prior committed configuration intact and provides a recovery action without disclosing secrets.
- **AC-004:** Verify keyboard-only use, focus and error announcements, contrast, and narrow-width layout in a supported browser. A user can complete setup without relying on color or a pointer.
- **AC-005:** Verify that panel origin and host restrictions, credential reveal, and destination blocking still work. Both MCP revisions expose the same tools, schemas, and results as before the UI upgrade. Existing installations use their saved settings without migration.

## 6. Test automation strategy

Use the existing Node.js smoke suite and isolated loopback fixtures for form handling, settings compatibility, and MCP regressions. Use synthetic credentials only. Check the core workflows in a local browser, including keyboard navigation, focus after validation errors, and a narrow viewport. Record automated checks separately from manual browser checks.

## 7. Rationale and trade-offs

Phase 4 establishes authentication behavior and field names before Phase 5 reorganizes the interface. This lets the panel show meaningful status and guidance without copying configuration rules or introducing another API. Keeping assets and secrets local avoids adding external dependencies to the operator's workflow.

## 8. Dependencies and external integrations

Reuse the embedded browser panel, settings store, and Phase 4 profile and OAuth capabilities. No external service is required to load the panel or edit settings. Of the panel actions, only an explicit OAuth sign-in contacts the configured provider.

## 9. Examples and edge cases

- On first run, Connection explains how to configure the endpoint; an empty credential list is not an error and No Auth requires no profile.
- If a second tab saves a newer version, the first tab reports that its draft is stale and offers to reload the current settings. It does not merge credentials or silently retry the save.

## 10. Validation and delivery order

1. Deliver navigation and consistent, responsive settings forms.
2. Add profile management and OAuth session status to the new interface.
3. Verify accessibility, local security controls, and compatibility against AC-001–AC-005 before closing the phase.

## 11. Related specifications

- [202 — Local settings UI](202_spec-design-local-settings-ui.md)
- [300 — In-Process Settings Panel](300_spec-architecture-phase-3-in-process-settings-panel.md)
- [400 — Advanced HTTP Authentication](400_spec-design-phase-4-advanced-http-authentication.md)
- [102 — Trust boundaries](102_spec-architecture-trust-boundaries.md)
