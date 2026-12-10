import type { ReactNode, Ref } from "react";
import type { useSettingsSection } from "./settings-section";

const sections = [
  { title: "Connection", path: "/" },
  { title: "Credential Profiles", path: "/credential-profiles" },
  { title: "HTTP Policies", path: "/http-policies" },
] as const;

export function SettingsLayout({ title, dirty, saving, children }: {
  title: (typeof sections)[number]["title"]; dirty: boolean; saving: boolean; children: ReactNode;
}) {
  return <div className="pm-shell">
    <header className="pm-top">
      <span className="pm-brand"><span aria-hidden="true" className="pm-mark">P</span>PostMate</span>
      <span className="pm-local">Local settings</span>
    </header>
    <div className="pm-layout">
      <nav aria-label="Settings sections" className="pm-nav">
        <span className="pm-nav-title">Settings</span>
        {sections.map(({ title: label, path }) => <a key={path} href={path} aria-current={label === title ? "page" : undefined}
          onClick={event => {
            if (label === title || saving || (dirty && !window.confirm(`Leave ${title} and discard the unsaved changes?`))) event.preventDefault();
          }}>{label}</a>)}
      </nav>
      <section className="pm-content" aria-labelledby="section-title">
        <h1 id="section-title">{title}</h1>
        {children}
        <p className="pm-foot">Keep this panel on your machine. Local processes that can reach it can manage settings.</p>
      </section>
    </div>
  </div>;
}

type FeedbackState = Pick<ReturnType<typeof useSettingsSection>, "notice" | "issue" | "saved" | "busy" | "reload">;

export function SaveFeedback({ state, savedLabel, message, settingsChange = true }: {
  state: FeedbackState; savedLabel: string; message: Ref<HTMLDivElement>; settingsChange?: boolean;
}) {
  return <>
    {state.notice && <div className="pm-message pm-success" ref={state.issue ? undefined : message} tabIndex={-1} role="status">
      <strong>{savedLabel}</strong>{settingsChange && " New calls in this installation use the saved settings without a restart."}
      {state.notice.warning && <p className="pm-warning">Older revisions could not be cleaned up. They are not eligible for recovery.</p>}
    </div>}
    {state.issue && !state.issue.field && <div className="pm-message pm-error" ref={message} tabIndex={-1} role="alert">{state.issue.message}</div>}
    {state.busy === "loading" && <p className="pm-muted" role="status">Loading saved settings…</p>}
    {(!state.saved || state.issue?.reload) && state.busy !== "loading" && <div className="pm-actions">
      <button type="button" className="pm-secondary" disabled={!!state.busy} onClick={() => void state.reload()}>Reload saved settings</button>
    </div>}
  </>;
}