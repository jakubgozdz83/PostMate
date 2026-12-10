---
title: 'Phase 3: In-Process Settings Panel'
date_created: 2026-12-09
---

# Phase 3: In-Process Settings Panel

**Status:** Implemented. This phase replaces the shared settings-panel process with a local panel inside each Model Context Protocol (MCP) server process.

## 1. Purpose and scope

Co-locate the settings panel and `http_request` so future browser authorization and API requests can use the same process memory. Move the existing panel without redesigning its forms, adding authentication modes, or changing tool schemas. This specification supersedes the single-panel discovery and lifetime rules in [202 — Local settings UI](202_spec-design-local-settings-ui.md). Preserve the browser and configuration rules, including protection against `http_request` reaching a settings panel from the same installation.

## 2. Definitions

- **MCP instance:** One running PostMate server process serving an MCP host over standard input and output (`stdio`).
- **Installation:** The files associated with one installed entry point. Instances of the same installation share saved settings and history, not runtime sessions.
- **Embedded panel:** The loopback HTTP listener and settings UI hosted by an MCP instance. The browser tab is a client, not the panel or session owner.
- **Session:** Temporary authorization state, including future OAuth tokens and pending browser authorization attempts. It belongs to the MCP instance, not the installation.

## 3. Requirements and constraints

- **REQ-001 — One panel per instance.** Start one embedded panel asynchronously on MCP startup. Each instance binds its own `127.0.0.1` listener using port `0` and has at most one live panel. Do not launch a child panel process, reuse another instance's listener, or elect a shared owner. Tie the embedded panel's lifetime to its own MCP transport as described in §3.1.
- **REQ-002 — Isolate availability.** A panel startup failure must not block MCP initialization, tool discovery, or otherwise safe HTTP requests. The link tool may start or recover only its own listener, with a bounded wait and one shared startup attempt for concurrent link calls. Never return another process's URL or restart another process. Starting or opening the embedded panel must not trigger settings recovery.
- **REQ-003 — Keep saved settings shared.** Preserve the existing file format, storage locations, locking, stale-edit detection, and history rules. A successful save through any panel takes effect for subsequent calls on all MCP instances of the same installation, without a restart. A call already in progress retains its captured request configuration under 202 and 203.
- **REQ-004 — Preserve standalone configuration.** `--settings` starts its own standalone panel for editing the same saved settings without MCP. It binds a separate loopback listener, retains the five-minute lifetime, and does not reuse or keep alive an embedded panel. It does not create or transfer sessions to any MCP instance.
- **SEC-001 — Keep the browser boundary.** Enforce the exact `Host` and, for writes and credential reveal, the exact `Origin` of the serving panel, including its port. Retain confirmed writes, protected reveals, cache and framing protections, and the local-only link. Two panels on the same machine have different browser origins.
- **SEC-002 — Block this installation's panel destinations.** Use an installation-local listener registry for both embedded and standalone panels. Reject panel destinations during form review and confirmation. For `http_request`, compare the actual connected peer against the registry before sending HTTP or TLS bytes, including IPv4-mapped loopback addresses. Block direct edits and restored settings that target a live panel; do not modify or recover settings solely because a destination is blocked. Use normal endpoint policy for unrelated APIs.
- **SEC-003 — Do not share sessions.** Any later feature that creates authorization state must keep it in the owning MCP instance's memory. No inter-process token transfer, persisted sessions, shared session store, or token-returning route or tool. Closing a browser tab or restarting only the embedded listener does not transfer or end an established session; exiting or restarting the MCP instance discards its sessions. Phase 3 establishes ownership and lifetime rules but does not implement OAuth.

### 3.1 Embedded panel lifecycle and link readiness

- **Ready:** Return the URL only when the calling instance's own server has bound and published its binding to the registry. Determine link readiness from that server's in-process state, not by reading registry records or probing `/health`. Concurrent link calls share the same pending startup. If readiness cannot be confirmed within the link tool's bounded wait, return its existing failure shape.
- **Recover after listener failure:** If a ready listener stops serving while the MCP transport remains open, immediately clear its readiness and invalidate its link. Do not return that link based on the old listener's state. Recover only on demand: a subsequent `get_settings_ui_url` call may start one replacement, shared by concurrent link calls, but only after the previous listener is fully closed. If cleanup or replacement readiness exceeds the link tool's bounded wait, return the existing failure shape. Publish a link only after the replacement is ready.
- **Stopping:** When the MCP transport closes, including on end of `stdio` input, immediately mark the embedded panel as stopping. Cancel any pending startup and reject further starts or link publication. If a bind already in progress completes after shutdown begins, close the listener without publishing a link or serving settings routes. Close the listener and all open panel connections, including idle browser connections; cleanup must not wait for the browser to disconnect. Shutdown is idempotent and affects only that instance's panel.
- **Remove Phase 2 panel keep-alive:** Remove cross-process heartbeat files, periodic renewals, and the managed panel's post-disconnect grace period. The embedded panel needs no lifetime renewal from MCP or the browser. This does not change HTTP connection reuse or the standalone panel's independent five-minute lifetime from binding.

### 3.2 Listener registry

Use one uniquely named record per listener under `dist/local-data/runtime/panels/`. The filename identifies the process and a unique listener record; the contents are either a pending marker or the assigned port. Create the pending record before binding. Publish the port atomically before serving settings routes and keep the record until the listener and all its sockets have closed. Ignore records whose process has exited and remove them on later registration. Do not store secrets, session state, or links for discovery in the registry.

Read the registry without a cross-process lock. Briefly retry loopback requests when a binding is pending or uncertain, and block if it remains uncertain. Non-matching destinations are not blocked once the bindings are known. The registry is a local control for direct connections within one installation, not an authorization system for other local processes, other installations, or network intermediaries. Stop old MCP and standalone panel processes before upgrading so the previous panel protocol does not run side by side with this one.

## 4. Interfaces and data contracts

| Interface | Phase 3 behavior |
| --- | --- |
| `get_settings_ui_url` | Same input and result contract on both MCP revisions. Return only the calling instance's ready loopback panel link as defined in §3.1, or the existing failure shape if readiness cannot be confirmed. Never forward or proxy the link. |
| `http_request` | Same schema, response shape, settings snapshot, and existing authentication modes. Keep `endpoint_not_allowed` for blocked local panel destinations. |
| `--settings` | Start the standalone settings panel and publish its own bound URL locally. Keep the existing standalone settings recovery rules. No OAuth sign-in on behalf of an MCP instance. |
| Settings and history | Same installation-wide file contract. No migration or new settings fields. Lifecycle and session state stay in the owning process; only the binding needed for destination checks is shared. |

## 5. Acceptance criteria

- **AC-001:** Start two MCP instances for one installation. Both expose the same existing tools and schemas on the supported revisions. Each link tool returns its own working panel URL with a different port; concurrent link calls on one instance never create a second listener. Closing one instance does not close the other panel; the stopped instance's listener is unavailable after shutdown.
- **AC-002:** While the instance's own listener is bound but not ready, concurrent link calls do not publish its URL. With a simulated startup failure, MCP remains usable and the link tool returns a bounded failure without borrowing another instance's URL. Recovering the link after the failure clears does not create or recover the settings file.
- **AC-003:** A confirmed save through either embedded panel or the standalone panel is visible to subsequent calls in both MCP instances. A stale draft does not overwrite the newer save. Opening the embedded panel does not change settings or history.
- **AC-004:** Verify exact host and origin checks, including rejection of writes and credential reveals sent from another panel's origin. Confirm that the form rejects this installation's embedded and standalone panel URLs, and that the HTTP guard sends no bytes to a matching connected peer. Verify that ordinary loopback APIs continue working after a failed start or once a pending binding is published; an unresolved binding must fail closed.
- **AC-005:** Start `--settings` with and without MCP running. It has its own listener and expires independently. In Phase 4, verify actual OAuth session isolation with two MCP instances; no OAuth functionality is required to close Phase 3.
- **AC-006:** Close the MCP subprocess's standard input to deliver end-of-input (`stdio` EOF), without sending a termination signal. Exercise this during panel startup, including after bind but before readiness, and separately while the ready panel still has an open browser connection. Verify that shutdown leaves no listener behind, closes the browser connection, and prevents late startup from publishing a link or restarting the panel. With no unrelated work pending, verify that the MCP process exits on its own without waiting for the browser or a keep-alive deadline, and that other instances' panels remain available.
- **AC-007:** After obtaining a working link, simulate listener failure without closing MCP. Verify that link calls do not return the previous listener's URL from cached state and do not start a replacement while the old listener is closing. Once it has closed, verify that concurrent link calls share one replacement attempt and return its working link only when ready.

## 6. Test automation strategy

Extend the existing Node.js smoke suite with live MCP subprocesses sharing isolated temporary settings, a standalone launch, and loopback HTTP fixtures. Use synthetic credentials. Pause startup at a known point and verify that listener cleanup precedes replacement. Hold an open browser-side connection during the `stdio` EOF test and observe the subprocess exiting on its own. Inject listener failures before and after readiness, and use controlled time for the standalone lifetime check. Run the settings and HTTP regressions, including discovery on both MCP revisions. Replace the Phase 2 keep-alive tests and extend the destination tests to cover all registered listeners.

## 7. Rationale and trade-offs

Co-locating the panel and request handler avoids sending session secrets between processes. The trade-off is that parallel MCP hosts have separate browser links and will sign in separately when OAuth ships. This changes session ownership, not how installations share saved configuration.

Keep the pre-send destination guard rather than relying on [response redaction](203_spec-tool-http-authentication.md#responses-with-a-managed-credential). Redaction does not authorize writes and cannot assume a response only contains credentials from the call's settings snapshot. Exact `Host` and `Origin` checks still protect the browser boundary; they do not authenticate local HTTP clients.

## 8. Dependencies and external integrations

Reuse the Node.js HTTP server, MCP stdio transport, and settings store. No new runtime package, external service, or provider integration is required for this phase.

## 9. Examples and edge cases

- An IDE and a terminal running PostMate from the same installation receive different panel URLs. Saving a new endpoint in the IDE panel affects new requests from both. A later OAuth sign-in in the IDE panel authorizes only the IDE's MCP instance.
- A standalone panel may be open alongside both embedded panels. Its lifetime and browser origin are independent; its saves still use the shared configuration.

## 10. Validation and delivery order

1. Deliver the in-process panel with instance-local link readiness and shutdown. Retire the Phase 2 keep-alive and replace its single-listener destination check with an installation-local registry.
2. Verify shared settings and standalone compatibility.
3. Close the phase after AC-001–AC-007 pass. Add actual authorization sessions only in Phase 4.

## 11. Related specifications

- [202 — Local settings UI](202_spec-design-local-settings-ui.md)
- [203 — HTTP authentication](203_spec-tool-http-authentication.md)
- [Phase 4 — Advanced HTTP Authentication](400_spec-design-phase-4-advanced-http-authentication.md)
- [Phase 5 — Professional Settings Panel](500_spec-design-phase-5-professional-settings-panel.md)
