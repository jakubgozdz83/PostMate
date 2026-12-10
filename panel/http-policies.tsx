import { useEffect, useRef } from "react";
import { SaveFeedback, SettingsLayout } from "./settings-layout";
import { useSettingsSection } from "./settings-section";

type Policies = {
  timeoutMs: number;
  httpBodyLimitBytes: number;
  returnResponseHeaderValues: boolean;
  allowedResponseHeaders: string[];
};
type Range = [number, number];
type PolicyState = Policies & { defaults: Policies; limits: { timeoutMs: Range; httpBodyLimitBytes: Range } };
type Field = keyof Policies;
const labels = {
  timeoutMs: "Request timeout",
  httpBodyLimitBytes: "HTTP body limit",
  returnResponseHeaderValues: "Response header visibility",
  allowedResponseHeaders: "Response header allowlist",
} satisfies Record<Field, string>;
const fields = Object.keys(labels) as Field[];
const numericFields = ["timeoutMs", "httpBodyLimitBytes"] as const;
const format = (number: number) => number.toLocaleString("en-US");
const mib = (bytes: number) => `${format(bytes / 1_048_576)} MiB`;

function describe(policies: Policies, field: Field) {
  switch (field) {
    case "timeoutMs": return `${format(policies.timeoutMs)} ms`;
    case "httpBodyLimitBytes": return `${format(policies.httpBodyLimitBytes)} bytes`;
    case "returnResponseHeaderValues": return policies.returnResponseHeaderValues ? "Show allowed values" : "Omit values";
    case "allowedResponseHeaders": return policies.allowedResponseHeaders.join(", ") || "Empty — no values allowed";
  }
}

function toDraft(values: Policies) {
  return {
    timeoutMs: String(values.timeoutMs), httpBodyLimitBytes: String(values.httpBodyLimitBytes),
    returnResponseHeaderValues: String(values.returnResponseHeaderValues),
    allowedResponseHeaders: values.allowedResponseHeaders.join(", "),
  };
}

const config = { route: "/http-policies", toDraft: (saved: PolicyState) => toDraft(saved), fromReview: toDraft };
const fieldId = (field: string) => `policy-${field}`;

export function HttpPolicies() {
  const p = useSettingsSection(config);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const message = useRef<HTMLDivElement>(null);
  const locked = !!p.busy || !!p.issue?.reload;
  const saved = p.saved;
  const draft = p.draft;
  const review = p.review;

  useEffect(() => {
    if (p.issue?.field) document.getElementById(fieldId(p.issue.field))?.focus();
    else if (p.issue || p.notice) message.current?.focus();
    else if (review) reviewHeading.current?.focus();
  }, [p.issue, p.notice, review]);

  function control(field: Field) {
    const id = fieldId(field);
    const invalid = p.issue?.field === field;
    return { id, "aria-invalid": invalid, "aria-describedby": `${id}-hint${invalid ? ` ${id}-error` : ""}` };
  }

  function error(field: Field) {
    return p.issue?.field === field && <p id={`${fieldId(field)}-error`} role="alert" className="pm-field-error">{p.issue.message}</p>;
  }

  return <SettingsLayout title="HTTP Policies" dirty={p.dirty} saving={p.busy === "saving"}>
    <p className="pm-lead">Set defaults and limits for new HTTP requests. These settings do not test the API or change its address.</p>
    <SaveFeedback state={p} savedLabel="HTTP policies saved." message={message} />
    {saved && <section className="pm-card" aria-labelledby="saved-policies">
      <h2 id="saved-policies">Saved policies</h2>
      <dl className="pm-policy-values">{fields.map(field => <div key={field}><dt>{labels[field]}</dt><dd>{describe(saved, field)}</dd></div>)}</dl>
    </section>}
    {saved && draft && (review ? <section className="pm-card" aria-labelledby="review-policies" aria-busy={p.busy === "saving"}>
      <h2 id="review-policies" ref={reviewHeading} tabIndex={-1}>Review HTTP policy changes</h2>
      {fields.filter(field => JSON.stringify(review.previous[field]) !== JSON.stringify(review.proposed[field])).map(field =>
        <div className="pm-policy-field" key={field}>
          <h3>{labels[field]}</h3>
          <dl className="pm-diff">
            <div><dt>Currently saved</dt><dd>{describe(review.previous, field)}</dd></div>
            <div className="pm-proposed"><dt>After saving</dt><dd>{describe(review.proposed, field)}</dd></div>
          </dl>
        </div>)}
      <p className="pm-muted">These changes apply to new calls in every MCP instance using this installation. Recovery can restore earlier settings.</p>
      <div className="pm-actions">
        <button type="button" onClick={() => void p.save()} disabled={locked}>{p.busy === "saving" ? "Saving…" : "Confirm and save"}</button>
        <button type="button" className="pm-secondary" disabled={!!p.busy} onClick={() => {
          p.back(); requestAnimationFrame(() => document.getElementById(fieldId("timeoutMs"))?.focus());
        }}>Back to edit</button>
      </div>
    </section> : <form className="pm-card" aria-labelledby="edit-policies" onSubmit={event => { event.preventDefault(); void p.reviewChanges(); }}>
      <div className="pm-card-head"><h2 id="edit-policies">Edit HTTP policies</h2>{p.dirty && <span className="pm-status">Unsaved changes</span>}</div>
      {numericFields.map(field => {
        const [min, max] = saved.limits[field];
        return <div className="pm-policy-field" key={field}>
          <label htmlFor={fieldId(field)}>{labels[field]} ({field === "timeoutMs" ? "ms" : "bytes"})</label>
          <input {...control(field)} inputMode="numeric" autoComplete="off" readOnly={locked} value={draft[field]}
            onChange={event => p.change(field, event.target.value)} />
          <p id={`${fieldId(field)}-hint`} className="pm-muted">Range: {format(min)}–{format(max)}. Built-in default: {describe(saved.defaults, field)}.
            {field === "timeoutMs" ? <> Override the saved timeout for one call with <code>timeoutMs</code>.</> :
              <> That's {mib(saved.defaults[field])} by default, up to {mib(max)}. The saved limit caps the encoded request and defaults the response limit after decompression. <code>maxResponseBodyBytes</code> can only lower the response limit for one call.</>}</p>
          {error(field)}
        </div>;
      })}
      <div className="pm-policy-field">
        <label className="pm-checkbox" htmlFor={fieldId("returnResponseHeaderValues")}>
          <input {...control("returnResponseHeaderValues")} type="checkbox" disabled={locked} checked={draft.returnResponseHeaderValues === "true"}
            onChange={event => p.change("returnResponseHeaderValues", String(event.target.checked))} /> Show allowed response header values by default
        </label>
        <p id={`${fieldId("returnResponseHeaderValues")}-hint`} className="pm-muted">Built-in default: {describe(saved.defaults, "returnResponseHeaderValues")}.
          Turning this off omits values, not names, subject to response filtering. Override for one call with <code>returnResponseHeaderValues</code>.</p>
        {error("returnResponseHeaderValues")}
      </div>
      <div className="pm-policy-field">
        <label htmlFor={fieldId("allowedResponseHeaders")}>{labels.allowedResponseHeaders} (comma-separated)</label>
        <textarea {...control("allowedResponseHeaders")} rows={3} autoComplete="off" spellCheck={false} readOnly={locked}
          value={draft.allowedResponseHeaders} onChange={event => p.change("allowedResponseHeaders", event.target.value)} />
        <p id={`${fieldId("allowedResponseHeaders")}-hint`} className="pm-muted">Built-in default: {describe(saved.defaults, "allowedResponseHeaders")}.
          Leave blank to allow no values. This list applies only to response header values and cannot be overridden per call. Protected values remain omitted.</p>
        {error("allowedResponseHeaders")}
      </div>
      <div className="pm-actions">
        <button type="submit" disabled={!p.dirty || locked}>{p.busy === "reviewing" ? "Checking settings…" : "Review changes"}</button>
        {p.dirty && <button type="button" className="pm-secondary" disabled={!!p.busy} onClick={p.discard}>Discard changes</button>}
      </div>
    </form>)}
  </SettingsLayout>;
}