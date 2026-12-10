import { useEffect, useRef } from "react";
import { CardHeading, FieldHelp, SaveFeedback, SettingsLayout } from "./settings-layout";
import { useSettingsSection } from "./settings-section";

type Values = { tlsExtraCaCerts: string | null; tlsRejectUnauthorized: boolean | null };
type State = Values & { canOverrideExtraCa: boolean; maxCaPathLength: number };
type Field = keyof Values;
const labels = { tlsExtraCaCerts: "Extra CA Certificates", tlsRejectUnauthorized: "TLS Certificate Verification" } as const;
const modes = { "": "Inherit launch environment", "1": "Verify", "0": "Do not verify (local development only)" };
type Draft = { tlsExtraCaCerts: string; tlsRejectUnauthorized: keyof typeof modes };
const toDraft = ({ tlsExtraCaCerts, tlsRejectUnauthorized }: Values): Draft => ({
  tlsExtraCaCerts: tlsExtraCaCerts ?? "", tlsRejectUnauthorized: tlsRejectUnauthorized === null ? "" : tlsRejectUnauthorized ? "1" : "0",
});
const config = { route: "/tls", toDraft: (state: State) => toDraft(state), fromReview: toDraft, toFields: (draft: Draft) => draft };
const id = (field: string) => `tls-${field}`;
const description = (values: Values, field: Field) => {
  const draft = toDraft(values);
  return field === "tlsExtraCaCerts" ? draft[field] || modes[""] : modes[draft[field]];
};

export function TlsSettings() {
  const s = useSettingsSection(config);
  const message = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { draft, saved, review } = s;
  const locked = !!s.busy || !!s.issue?.reload;

  useEffect(() => {
    if (s.issue?.field) document.getElementById(id(s.issue.field))?.focus();
    else if (s.issue || s.notice) message.current?.focus();
    else if (review) heading.current?.focus();
  }, [s.issue, s.notice, review]);

  const control = (field: Field) => ({ id: id(field), "aria-invalid": s.issue?.field === field,
    "aria-describedby": `${id(field)}-hint${s.issue?.field === field ? ` ${id(field)}-error` : ""}` });
  const error = (field: Field) => s.issue?.field === field && <p id={`${id(field)}-error`} className="pm-field-error" role="alert">{s.issue.message}</p>;
  const warning = <p className="pm-warning">Without verification, an impersonated server can read your data or credentials. Use this mode only with disposable credentials and test data. OAuth and Digest always verify TLS.</p>;

  return <SettingsLayout title="TLS" dirty={s.dirty} saving={s.busy === "saving"}>
    <SaveFeedback state={s} savedLabel="TLS settings saved." message={message} />
    {draft && saved && (review ? <section className="pm-card" aria-labelledby="review-tls" aria-busy={s.busy === "saving"}>
      <CardHeading title="Review TLS changes" id="review-tls" heading={heading} />
      {(Object.keys(labels) as Field[]).filter(field => review.previous[field] !== review.proposed[field]).map(field =>
        <div className="pm-policy-field" key={field}><h3 className="pm-wrap">{labels[field]}</h3><dl className="pm-diff">
          <div><dt>Currently saved</dt><dd>{description(review.previous, field)}</dd></div>
          <div className="pm-proposed"><dt>After saving</dt><dd>{description(review.proposed, field)}</dd></div>
        </dl></div>)}
      <p className="pm-muted">Overrides take precedence over the MCP launch environment on new connections. Recovery can restore earlier settings.</p>
      {review.proposed.tlsRejectUnauthorized === false && warning}
      {review.previous.tlsRejectUnauthorized !== null && review.proposed.tlsRejectUnauthorized === null &&
        <p className="pm-warning">Verification will follow the launch environment. If it sets this variable to 0, No Auth, Bearer, Basic and header API key calls will not verify TLS.</p>}
      <div className="pm-actions">
        <button type="button" onClick={() => void s.save()} disabled={locked}>{s.busy === "saving" ? "Saving…" : "Confirm and save"}</button>
        <button type="button" className="pm-secondary" disabled={!!s.busy} onClick={() => {
          s.back(); requestAnimationFrame(() => document.getElementById(id("tlsExtraCaCerts"))?.focus());
        }}>Back to edit</button>
      </div>
    </section> : <form className="pm-card" aria-labelledby="edit-tls" onSubmit={event => { event.preventDefault(); void s.reviewChanges(); }}>
      <CardHeading title="Edit TLS settings" id="edit-tls" status={s.dirty && <span className="pm-status">Unsaved changes</span>} />
      {!saved.canOverrideExtraCa && <p className="pm-warning">This Node runtime cannot replace the launch CA bundle. Use the launch environment or a newer Node runtime with the default CA trust mode.</p>}
      <FieldHelp title={labels.tlsExtraCaCerts} id={`${id("tlsExtraCaCerts")}-hint`}
        help={<><span>If API uses a private certificate authority, enter the absolute path to the trusted certificate file. Use a PEM file containing only certificates, up to 1 MiB.</span>
          <span>This replaces the extra certificates from <code>NODE_EXTRA_CA_CERTS</code>, not the standard trusted certificates. Leave blank to keep the startup setting.</span></>}>
        <label htmlFor={id("tlsExtraCaCerts")}>{labels.tlsExtraCaCerts}</label>
      </FieldHelp>
      <input {...control("tlsExtraCaCerts")} autoComplete="off" spellCheck={false} maxLength={saved.maxCaPathLength}
        readOnly={locked || (!saved.canOverrideExtraCa && !draft.tlsExtraCaCerts)} placeholder="Inherit launch environment"
        value={draft.tlsExtraCaCerts} onChange={event => s.change("tlsExtraCaCerts", event.target.value)} />
      {error("tlsExtraCaCerts")}
      <FieldHelp title={labels.tlsRejectUnauthorized} id={`${id("tlsRejectUnauthorized")}-hint`}
        help={<><span><strong>Verify</strong> is recommended. It checks that the certificate is trusted and belongs to the server you requested.</span>
          <span><strong>Inherit launch environment</strong> follows <code>NODE_TLS_REJECT_UNAUTHORIZED</code> at startup.</span>
          <span><strong>Do not verify</strong> skips these checks for local testing only. OAuth and Digest always verify the server.</span></>}>
        <label htmlFor={id("tlsRejectUnauthorized")}>{labels.tlsRejectUnauthorized}</label>
      </FieldHelp>
      <select {...control("tlsRejectUnauthorized")} disabled={locked} value={draft.tlsRejectUnauthorized}
        onChange={event => s.change("tlsRejectUnauthorized", event.target.value as keyof typeof modes)}>
        {(["", "1", "0"] as const).map(key => <option key={key} value={key}>{modes[key]}</option>)}
      </select>
      {error("tlsRejectUnauthorized")}
      {draft.tlsRejectUnauthorized === "0" && warning}
      <div className="pm-actions">
        <button type="submit" disabled={!s.dirty || locked}>{s.busy === "reviewing" ? "Checking settings…" : "Review changes"}</button>
        {s.dirty && <button type="button" className="pm-secondary" disabled={!!s.busy} onClick={s.discard}>Discard changes</button>}
      </div>
    </form>)}
  </SettingsLayout>;
}