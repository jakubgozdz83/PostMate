import { useEffect, useId, useRef, useState } from "react";
import type { MouseEventHandler, ReactNode, Ref } from "react";
import type { useSettingsSection } from "./settings-section";

const sections = [
  { title: "Credential Profiles", path: "/credential-profiles" },
  { title: "Collections", path: "/collections" },
  { title: "HTTP Policies", path: "/http-policies" },
  { title: "HTTP History", path: "/http-history" },
  { title: "TLS", path: "/tls" },
] as const;

export function SettingsLayout({ title, dirty, saving, children }: {
  title: (typeof sections)[number]["title"]; dirty: boolean; saving: boolean; children: ReactNode;
}) {
  return <div className="pm-shell">
    <header className="pm-top">
      <span className="pm-brand"><span aria-hidden="true" className="pm-mark">P</span>PostMate</span>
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

export function CardHeading({ title, id, heading, status }: {
  title: string; id?: string; heading?: Ref<HTMLHeadingElement>; status?: ReactNode;
}) {
  return <div className="pm-card-head">
    <h2 id={id} ref={heading} tabIndex={heading ? -1 : undefined}>{title}</h2>
    {status}
  </div>;
}

export function FieldHelp({ title, id, help, children }: { title: string; id: string; help: ReactNode; children: ReactNode }) {
  return <div className="pm-field-help">
    {children}
    <TooltipButton id={id} label={`Help: ${title}`} tooltip={help}>?</TooltipButton>
  </div>;
}

export function TooltipButton({ id, label, tooltip, children, className = "pm-help-button", disabled, onClick }: {
  id?: string; label: string; tooltip: ReactNode; children: ReactNode; className?: string;
  disabled?: boolean; onClick?: MouseEventHandler<HTMLButtonElement>;
}) {
  const generatedId = useId();
  const tooltipId = id ?? generatedId;
  const trigger = useRef<HTMLSpanElement>(null);
  const [hovered, hover] = useState(false);
  const [focused, focus] = useState(false);
  const [pinned, pin] = useState(false);
  const [dismissed, dismiss] = useState(false);
  const open = !dismissed && (hovered || focused || pinned);

  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) { pin(false); dismiss(true); }
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !trigger.current?.contains(event.target)) { pin(false); dismiss(true); }
    };
    document.addEventListener("keydown", escape);
    document.addEventListener("pointerdown", outside);
    return () => {
      document.removeEventListener("keydown", escape);
      document.removeEventListener("pointerdown", outside);
    };
  }, [open]);

  return <span ref={trigger} className="pm-help-trigger"
    onPointerEnter={event => { if (event.pointerType !== "touch") { hover(true); dismiss(false); } }}
    onPointerLeave={() => hover(false)}>
    <button type="button" className={className} disabled={disabled} aria-label={label} aria-describedby={tooltipId}
      onFocus={() => { focus(true); dismiss(false); }} onBlur={() => { focus(false); pin(false); }}
      onClick={event => {
        if (onClick) { focus(false); dismiss(true); onClick(event); }
        else { dismiss(pinned); pin(!pinned); }
      }}>{children}</button>
    <span id={tooltipId} role="tooltip" className="pm-tooltip" hidden={!open}>{tooltip}</span>
  </span>;
}

type FeedbackState = Pick<ReturnType<typeof useSettingsSection>, "notice" | "issue" | "saved" | "busy" | "reload">;

export function SaveFeedback({ state, savedLabel, message, settingsChange = true, resource = "settings" }: {
  state: FeedbackState; savedLabel: string; message: Ref<HTMLDivElement>; settingsChange?: boolean; resource?: string;
}) {
  return <>
    {state.notice && <div className="pm-message pm-success" ref={state.issue ? undefined : message} tabIndex={-1} role="status">
      <strong>{savedLabel}</strong>{settingsChange && " New calls in this installation use the saved settings without a restart."}
      {state.notice.warning && <p className="pm-warning">Older revisions could not be cleaned up. They are not eligible for recovery.</p>}
    </div>}
    {state.issue && !state.issue.field && <div className="pm-message pm-error" ref={message} tabIndex={-1} role="alert">{state.issue.message}</div>}
    {state.busy === "loading" && <p className="pm-muted" role="status">Loading saved {resource}…</p>}
    {(!state.saved || state.issue?.reload) && state.busy !== "loading" && <div className="pm-actions">
      <button type="button" className="pm-secondary" disabled={!!state.busy} onClick={() => void state.reload()}>Reload saved {resource}</button>
    </div>}
  </>;
}