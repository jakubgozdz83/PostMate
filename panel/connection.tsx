import { useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { useConnection } from "./connection-state";
import { CredentialProfiles } from "./credential-profiles";
import { HttpPolicies } from "./http-policies";
import { CardHeading, FieldHelp, SaveFeedback, SettingsLayout } from "./settings-layout";
import { TlsSettings } from "./tls-settings";
import "./connection.css";

const display = (endpoint: string | null) => endpoint ?? "No endpoint configured";

function Connection() {
  const c = useConnection();
  const input = useRef<HTMLInputElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const message = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (c.issue?.field) input.current?.focus();
    else if (c.issue || c.notice) message.current?.focus();
    else if (c.review) reviewHeading.current?.focus();
  }, [c.issue, c.notice, c.review]);

  function editAgain() {
    c.back();
    // The editor mounts again when the reviewed values are dismissed.
    requestAnimationFrame(() => input.current?.focus());
  }

  return <SettingsLayout title="Connection" dirty={c.dirty} saving={c.busy === "saving"}>
        <section className="pm-card pm-snapshot" aria-labelledby="saved-title">
          <CardHeading title="Saved endpoint" id="saved-title"
            status={<span className="pm-status" data-ready={!!c.saved?.endpoint}>
              {c.saved ? c.saved.endpoint ? "Configured" : "Not configured" : c.busy ? "Loading" : "Settings unavailable"}
            </span>} />
          <p className="pm-value">{c.saved ? display(c.saved.endpoint) : "—"}</p>
        </section>

        <SaveFeedback state={c} savedLabel="Endpoint saved." message={message} />

        {c.saved && (c.review ? <section className="pm-card" aria-labelledby="review-title" aria-busy={c.busy === "saving"}>
          <CardHeading title="Review endpoint change" id="review-title" heading={reviewHeading} />
          <dl className="pm-diff">
            <div><dt>Currently saved</dt><dd>{display(c.review.previous)}</dd></div>
            <div className="pm-proposed"><dt>After saving</dt><dd>{display(c.review.proposed)}</dd></div>
          </dl>
          {c.review.proposed?.startsWith("https:") && <p className="pm-warning">
            Future requests can send a managed credential or access token to this HTTPS endpoint, even when the caller omits the alias and its MCP instance has an active profile.
            Certificate verification checks the server’s identity, not whether it should receive your credential. Review the destination before saving.
            Pass <code>credentialAlias: null</code> for one call without managed credentials, or clear the active profile for calls that omit the alias.
          </p>}
          <p className="pm-muted">This applies to new calls in every MCP instance using this installation, including writes. Recovery can restore earlier settings.</p>
          <div className="pm-actions">
            <button type="button" onClick={() => void c.save()} disabled={!!c.busy || c.issue?.reload}>
              {c.busy === "saving" ? "Saving…" : "Confirm and save"}
            </button>
            <button type="button" className="pm-secondary" onClick={editAgain} disabled={!!c.busy}>Back to edit</button>
          </div>
        </section> : <form className="pm-card" onSubmit={event => { event.preventDefault(); void c.reviewChanges(); }} aria-labelledby="editor-title">
          <CardHeading title="Edit endpoint" id="editor-title" status={c.dirty && <span className="pm-status">Unsaved changes</span>} />
          <FieldHelp title="API endpoint" id="endpoint-hint"
            help={<><span>Enter the full address PostMate should send requests to, such as <code>https://api.example.com/items</code>. Leave out login details, secrets, and anything starting with <code>?</code> or <code>#</code>.</span>
              <span>Leave this field blank to remove the saved address. Saving does not contact the API. If your API uses private certificates, see the TLS section.</span></>}>
            <label htmlFor="api-endpoint">API endpoint</label>
          </FieldHelp>
          <input ref={input} id="api-endpoint" inputMode="url" autoComplete="off" spellCheck={false} maxLength={8192}
            value={c.draft?.endpoint ?? ""} placeholder="https://api.example.com/items" onChange={event => c.change("endpoint", event.target.value)}
            readOnly={!!c.busy || c.issue?.reload} aria-invalid={!!c.issue?.field}
            aria-describedby={`endpoint-hint${c.issue?.field ? " endpoint-error" : ""}`} />
          {c.issue?.field && <p id="endpoint-error" className="pm-field-error" role="alert">{c.issue.message}</p>}
          <div className="pm-actions">
            <button type="submit" disabled={!c.dirty || !!c.busy || c.issue?.reload}>
              {c.busy === "reviewing" ? "Checking settings…" : "Review change"}
            </button>
            {c.dirty && <button type="button" className="pm-secondary" disabled={!!c.busy} onClick={c.discard}>Discard changes</button>}
          </div>
        </form>)}
  </SettingsLayout>;
}

const mount = document.getElementById("connection-root");
if (mount) {
  const path = window.location.pathname;
  createRoot(mount).render(path === "/tls" ? <TlsSettings /> : path === "/http-policies" ? <HttpPolicies /> :
    path === "/credential-profiles" ? <CredentialProfiles /> : <Connection />);
}