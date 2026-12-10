import { useEffect, useRef } from "react";
import { ResponseHeaderAllowlist } from "./response-header-allowlist";
import { headerListIssue } from "./response-header-options";
import { CardHeading, FieldHelp, SaveFeedback, SettingsLayout } from "./settings-layout";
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
const headerSharingLabel = "Share allowlisted response header values with the AI agent";
const format = (number: number) => number.toLocaleString("en-US");
const mib = (bytes: number) => `${format(bytes / 1_048_576)} MiB`;

function describe(policies: Policies, field: Field) {
  switch (field) {
    case "timeoutMs": return `${format(policies.timeoutMs)} ms`;
    case "httpBodyLimitBytes": return `${format(policies.httpBodyLimitBytes)} bytes`;
    case "returnResponseHeaderValues": return policies.returnResponseHeaderValues ? "Share allowlisted values with the AI agent" : "Omit values";
    case "allowedResponseHeaders": return policies.allowedResponseHeaders.join(", ") || "Empty — no values allowed";
  }
}

function toDraft(values: Policies) {
  return {
    timeoutMs: String(values.timeoutMs), httpBodyLimitBytes: String(values.httpBodyLimitBytes),
    returnResponseHeaderValues: String(values.returnResponseHeaderValues),
    allowedResponseHeaders: values.allowedResponseHeaders,
  };
}

const config = {
  route: "/http-policies", toDraft: (saved: PolicyState) => toDraft(saved), fromReview: toDraft,
  toFields: ({ allowedResponseHeaders, ...rest }: ReturnType<typeof toDraft>) => ({ ...rest, allowedResponseHeaders: allowedResponseHeaders.join(",") }),
  validate: ({ allowedResponseHeaders }: ReturnType<typeof toDraft>) => {
    const issue = headerListIssue(allowedResponseHeaders);
    if (issue) return { field: "allowedResponseHeaders", message: issue.message };
  },
};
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
    if (p.issue?.field === "allowedResponseHeaders") return; // The editor focuses the affected row.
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
    <SaveFeedback state={p} savedLabel="HTTP policies saved." message={message} />
    {saved && draft && (review ? <section className="pm-card" aria-labelledby="review-policies" aria-busy={p.busy === "saving"}>
      <CardHeading title="Review HTTP policy changes" id="review-policies" heading={reviewHeading} />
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
    </section> : <form className="pm-policy-editor" aria-label="Edit HTTP policies" onSubmit={event => { event.preventDefault(); void p.reviewChanges(); }}>
      {numericFields.map(field => {
        const [min, max] = saved.limits[field];
        const heading = `${fieldId(field)}-title`;
        const title = field === "timeoutMs" ? "Timeout (ms)" : "Body limit (bytes)";
        return <section className="pm-card" key={field} aria-labelledby={heading}>
          <h2 id={heading}>{labels[field]}</h2>
          <FieldHelp title={title} id={`${fieldId(field)}-hint`}
            help={field === "timeoutMs" ? <>
              <span>How long PostMate waits for a request to finish, including receiving the response.</span>
              <span><strong>Default:</strong> {format(saved.defaults.timeoutMs / 1_000)} seconds ({describe(saved.defaults, field)}). Enter {format(min)}–{format(max)} milliseconds.</span>
            </> : <>
              <span>Limits how much data PostMate can send or receive. The limit applies separately to the request and response. Compressed responses are measured after unpacking.</span>
              <span><strong>Default:</strong> {mib(saved.defaults[field])} ({describe(saved.defaults, field)}). Enter {format(min)}–{format(max)} bytes (up to {mib(max)}).</span>
            </>}>
            <label htmlFor={fieldId(field)}>{title}</label>
          </FieldHelp>
          <input {...control(field)} inputMode="numeric" autoComplete="off" readOnly={locked} value={draft[field]}
            onChange={event => p.change(field, event.target.value)} />
          {error(field)}
        </section>;
      })}
      <section className="pm-card" aria-labelledby="policy-response-headers-title">
        <h2 id="policy-response-headers-title">Response headers</h2>
        <div className="pm-policy-field">
          <FieldHelp title={headerSharingLabel} id={`${fieldId("returnResponseHeaderValues")}-hint`}
            help={<><span>When on, the AI agent can see values only for headers you list below. Protected values, such as those in <code>Set-Cookie</code>, are never shared.</span>
              <span>When off, the agent may still see header names, but not their values. <strong>Default:</strong> {saved.defaults.returnResponseHeaderValues ? "on" : "off"}. A single request can use a different choice.</span></>}>
            <label className="pm-checkbox" htmlFor={fieldId("returnResponseHeaderValues")}>
              <input {...control("returnResponseHeaderValues")} type="checkbox" disabled={locked} checked={draft.returnResponseHeaderValues === "true"}
                onChange={event => p.change("returnResponseHeaderValues", String(event.target.checked))} /> {headerSharingLabel}
            </label>
          </FieldHelp>
          {error("returnResponseHeaderValues")}
        </div>
        <ResponseHeaderAllowlist id={fieldId("allowedResponseHeaders")} names={draft.allowedResponseHeaders} disabled={locked}
          defaultList={describe(saved.defaults, "allowedResponseHeaders")}
          error={p.issue?.field === "allowedResponseHeaders" ? p.issue.message : undefined}
          onChange={names => p.change("allowedResponseHeaders", names)} />
      </section>
      <div className="pm-actions">
        <button type="submit" disabled={!p.dirty || locked}>{p.busy === "reviewing" ? "Checking settings…" : "Review changes"}</button>
        {p.dirty && <button type="button" className="pm-secondary" disabled={!!p.busy} onClick={p.discard}>Discard changes</button>}
        {p.dirty && <span className="pm-status">Unsaved changes</span>}
      </div>
    </form>)}
  </SettingsLayout>;
}