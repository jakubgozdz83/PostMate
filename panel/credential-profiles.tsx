import { useEffect, useRef, useState } from "react";
import { CredentialInputs, LegacyGrantWarning, metadataFields, modeName, ProfileDiff, profileDraft, profileFieldId, ProfileFields } from "./profile-fields";
import type { Draft, Metadata } from "./profile-fields";
import { CardHeading, SaveFeedback, SettingsLayout } from "./settings-layout";
import { request, RequestFailure } from "./settings-section";
import type { Issue } from "./settings-section";

type Session = "standalone" | "signed-in" | "signed-out" | "pending";
type Profile = { alias: string; metadata: Metadata; reveal: boolean; session?: Session };
type Snapshot = { profiles: Profile[]; ticket: string };
type Editor = { kind: "add" | "edit"; draft: Draft; changed: boolean };
type ProfileReview = { kind: "add" | "edit"; proposed: Metadata; previous: Metadata | null } | { kind: "remove"; previous: Metadata } |
  { kind: "sign-in"; provider: string; callbackUrl: string } | { kind: "cancel-sign-in" | "sign-out" };
type Review = ProfileReview & { ticket: string; alias: string };
type Intent = Exclude<Review["kind"], "add" | "edit">;
const route = "/credential-profiles";
const statusLabels = { "signed-in": "Signed in", "signed-out": "Signed out", pending: "Sign-in pending" };
const outcome = { add: "Profile added", edit: "Profile replaced", remove: "Profile removed",
  "cancel-sign-in": "Sign-in canceled in this instance", "sign-out": "Signed out in this instance" };
const displayedAlias = (alias: string) => `“${alias}”`;

export function CredentialProfiles() {
  const [saved, setSaved] = useState<Snapshot | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [issue, setIssue] = useState<Issue | null>(null);
  const [notice, setNotice] = useState<{ label: string; warning: boolean; settings: boolean } | null>(null);
  const [busy, setBusy] = useState<"loading" | "reviewing" | "saving" | null>("loading");
  const submitting = useRef(false);
  const editorForm = useRef<HTMLFormElement>(null);
  const message = useRef<HTMLDivElement>(null);
  const editorHeading = useRef<HTMLHeadingElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const editorKind = editor?.kind;
  const locked = !!busy || !!issue?.reload;

  useEffect(() => {
    const controller = new AbortController();
    void readSaved(controller.signal).finally(() => { if (!controller.signal.aborted) setBusy(null); });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (issue?.field) document.getElementById(profileFieldId(issue.field))?.focus();
    else if (issue || notice) message.current?.focus();
    else if (review) reviewHeading.current?.focus();
    else if (editorKind) editorHeading.current?.focus();
  }, [issue, notice, review, editorKind]);

  async function readSaved(signal?: AbortSignal) {
    try {
      const snapshot = await request<Snapshot>(`${route}/state`, undefined, signal);
      if (!signal?.aborted) setSaved(snapshot);
    } catch (error) {
      if (signal?.aborted) return;
      setSaved(null);
      setIssue({ message: error instanceof RequestFailure ? error.message : "Could not load saved profiles. Check that the local panel is still open." });
    }
  }

  async function run(phase: "loading" | "reviewing" | "saving", action: () => Promise<void>) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(phase);
    setIssue(null);
    setNotice(null);
    try { await action(); }
    catch (error) {
      const rejected = error instanceof RequestFailure;
      if (phase === "saving") setReview(null);
      if (phase === "reviewing") clearCredentialInputs();
      setIssue(rejected ? { message: error.message, field: error.field, reload: error.status === 409 || error.status === 503 } :
        phase === "saving" ? { message: "Could not confirm the action. Reload to check the saved profile or session status.", reload: true } :
          { message: "Could not review this action. No change was saved." });
    } finally { submitting.current = false; setBusy(null); }
  }

  function clearCredentialInputs() {
    editorForm.current?.querySelectorAll<HTMLInputElement>("input[data-credential-input]").forEach(input => { input.value = ""; });
  }

  const reload = () => run("loading", async () => { setEditor(null); setReview(null); await readSaved(); });
  const begin = (profile?: Profile) => {
    setIssue(null);
    setNotice(null);
    setEditor(profile ? { kind: "edit", draft: profileDraft(profile.alias, profile.metadata.mode, profile.metadata), changed: false } :
      { kind: "add", draft: profileDraft("", "bearer"), changed: false });
  };
  function discard() {
    if ((editor?.changed || review?.kind === "add" || review?.kind === "edit") && !window.confirm("Discard the unsaved profile changes?")) return;
    setEditor(null);
    setReview(null);
    setIssue(null);
    requestAnimationFrame(() => addButton.current?.focus());
  }

  function reviewAction(kind: Review["kind"], values: Record<string, string>) {
    if (!saved || locked) return;
    void run("reviewing", async () => {
      const details = await request<Review>(`${route}/review`, { ...values, kind, ticket: saved.ticket });
      if (editor && (details.kind === "add" || details.kind === "edit")) {
        setEditor({ ...editor, draft: profileDraft(details.alias, details.proposed.mode, details.proposed) });
      }
      setReview(details);
    });
  }

  function confirm() {
    if (!review || review.kind === "sign-in" || locked || submitting.current) return;
    const operation = review;
    const replacing = operation.kind === "add" || operation.kind === "edit";
    const form = editorForm.current;
    if (replacing && !form) return;
    const values = replacing && form ? new FormData(form) : null;
    const fields: Record<string, string> = {};
    for (const key of ["username", "password", "value"]) {
      const value = values?.get(key);
      if (typeof value === "string") fields[key] = value;
    }
    // These values are only used for the confirmed POST, never for review or in React state.
    clearCredentialInputs();
    void run("saving", async () => {
      const result = await request<{ cleanupWarning: boolean }>(`${route}/save`, { ...fields, ticket: operation.ticket });
      setReview(null);
      setEditor(null);
      setNotice({ label: `${outcome[operation.kind]}: ${displayedAlias(operation.alias)}.`, warning: result.cleanupWarning,
        settings: operation.kind !== "sign-out" && operation.kind !== "cancel-sign-in" });
      await readSaved();
    });
  }

  const panelDirty = !!editor?.changed || !!review && review.kind !== "sign-in";
  return <SettingsLayout title="Credential Profiles" dirty={panelDirty} saving={busy === "saving"}>
    <SaveFeedback state={{ saved, issue, notice, busy, reload }} savedLabel={notice?.label ?? ""} message={message} settingsChange={notice?.settings} />
    {saved && <>
    {editor && <div hidden={!!review}>
      <form ref={editorForm} className="pm-card" method="post" aria-labelledby="profile-editor"
        onSubmit={event => { event.preventDefault(); if (!review) reviewAction(editor.kind, metadataFields(editor.draft)); }}>
        <CardHeading title={editorKind === "add" ? "Add profile" : "Edit profile"} id="profile-editor" heading={editorHeading}
          status={editor.changed && <span className="pm-status">Unsaved changes</span>} />
        <ProfileFields draft={editor.draft} editing={editorKind === "edit"} disabled={locked} issue={issue}
          change={draft => { setEditor({ ...editor, draft, changed: true }); setIssue(null); }} />
        {editor.draft.mode !== "none" && <p className="pm-warning">Enter new credentials. They are stored in plaintext in local settings and retained history.</p>}
        <CredentialInputs key={editor.draft.mode} metadata={editor.draft} disabled={locked}
          change={() => { if (!editor.changed) setEditor({ ...editor, changed: true }); setIssue(null); }} />
        <div className="pm-actions"><button disabled={locked}>{busy === "reviewing" ? "Checking profile…" : "Review profile"}</button>
          <button disabled={!!busy} type="button" className="pm-secondary" onClick={discard}>Back to profiles</button></div>
      </form>
    </div>}
    {review ? review.kind === "sign-in" ? <form className="pm-card" method="post" action="/oauth" target="_blank" rel="noopener"
      aria-labelledby="profile-review" onSubmit={event => {
        if (locked || submitting.current) { event.preventDefault(); return; }
        submitting.current = true;
        // Let the native POST open the provider handoff before unmounting the form.
        window.setTimeout(() => {
          submitting.current = false;
          setReview(null);
          setNotice({ label: "Continue in the new tab, then return here and refresh session status.", warning: false, settings: false });
        }, 0);
      }}>
      <CardHeading title={`Review sign in: ${displayedAlias(review.alias)}`} id="profile-review" heading={reviewHeading} />
      <p className="pm-wrap">Authorize this profile at {review.provider} with the registered callback {review.callbackUrl}.</p>
      <p className="pm-muted">The session belongs to this MCP instance. Authorization opens in a new tab.</p>
      <input type="hidden" name="ticket" value={review.ticket} />
      <div className="pm-actions"><button disabled={locked}>Confirm and sign in</button><button type="button" className="pm-secondary" onClick={discard}>Cancel</button></div>
    </form> : <form className="pm-card" method="post" aria-labelledby="profile-review" aria-busy={busy === "saving"}
      onSubmit={event => { event.preventDefault(); confirm(); }}>
      <CardHeading id="profile-review" heading={reviewHeading} title={`${review.kind === "add" ? "Add profile" : review.kind === "edit" ? "Replace profile" :
        review.kind === "remove" ? "Remove profile" : review.kind === "sign-out" ? "Sign out locally" : "Cancel sign-in"}: ${displayedAlias(review.alias)}`} />
      {(review.kind === "add" || review.kind === "edit") && <>
        <ProfileDiff previous={review.previous} proposed={review.proposed} />
        {review.proposed.mode === "oauthPasswordCredentials" && <LegacyGrantWarning />}
        {review.proposed.mode === "digest" && review.proposed.allowLegacyMd5 && <p className="pm-warning">Legacy MD5 is enabled for this profile.</p>}
        {review.proposed.mode !== "none" && <p className="pm-warning">Calls using this profile can send credentials or access tokens to this API base URL. Verify the destination before saving. Credentials are stored in plaintext in local settings and retained history.</p>}
      </>}
      {review.kind === "remove" && <p>This removes the selected {modeName(review.previous.mode)} profile from active settings. Its credentials may remain in retained history.</p>}
      <p className="pm-muted">{review.kind === "sign-out" || review.kind === "cancel-sign-in"
        ? "This only affects this MCP instance and does not revoke access at the provider."
        : "This affects new calls in all MCP instances using this installation. Recovery can restore a previous profile."}</p>
      <div className="pm-actions"><button disabled={locked}>{busy === "saving" ? "Applying…" : review.kind === "remove" ? "Confirm removal" :
        review.kind === "sign-out" ? "Confirm sign out" : review.kind === "cancel-sign-in" ? "Cancel sign-in attempt" : "Confirm and save"}</button>
        {editor ? <button disabled={!!busy} type="button" className="pm-secondary" onClick={() => { setReview(null); setIssue(null); }}>Back to edit</button> :
          <button disabled={!!busy} type="button" className="pm-secondary" onClick={discard}>Back to profiles</button>}</div>
    </form> : !editor && <section className="pm-card" aria-labelledby="saved-profiles">
      <h2 id="saved-profiles">Saved profiles</h2>
      <p className="pm-muted">Pass a saved alias as <code>credentialAlias</code> in <code>http_request</code>. If omitted, the calling MCP instance uses its active profile, if set. Pass <code>null</code> to use No Auth for one request.</p>
      {saved.profiles.some(({ session }) => session === "standalone") && <p className="pm-muted">To sign in or out, ask the AI agent that will use this profile to open the PostMate panel with the <code>settings</code> tool.</p>}
      {!saved.profiles.length && <p>No profiles saved.</p>}
      {saved.profiles.map(profile => <article key={profile.alias} className="pm-profile">
        <h3>{displayedAlias(profile.alias)}</h3><p>{modeName(profile.metadata.mode)}</p>
        <p className="pm-wrap">{profile.metadata.baseUrl ?? "API base URL not configured. Edit this profile before use."}</p>
        {profile.session === "standalone" ? <p className="pm-muted">Configured. Session controls are unavailable in this panel.</p> :
          profile.session && <p className="pm-status">{statusLabels[profile.session]} in this MCP instance</p>}
        <div className="pm-actions">
          <button disabled={locked} type="button" className="pm-secondary" onClick={() => begin(profile)}>Edit</button>
          {profile.reveal && <form action="/reveal" method="post" target="_blank" rel="noopener">
            <input type="hidden" name="alias" value={profile.alias} /><button type="submit" disabled={locked} className="pm-secondary">Show</button></form>}
          <button disabled={locked} type="button" className="pm-secondary" onClick={() => reviewAction("remove", { alias: profile.alias })}>Remove</button>
          {profile.session && profile.session !== "standalone" && <SessionActions session={profile.session} disabled={locked}
            select={kind => reviewAction(kind, { alias: profile.alias })} />}
        </div>
      </article>)}
      <div className="pm-actions"><button ref={addButton} disabled={locked} type="button" onClick={() => begin()}>Add profile</button>
        {saved.profiles.some(({ session }) => session && session !== "standalone") &&
          <button disabled={locked} type="button" className="pm-secondary" onClick={() => void reload()}>Refresh session status</button>}</div>
    </section>}
    </>}
  </SettingsLayout>;
}

function SessionActions({ session, disabled, select }: {
  session: Exclude<Session, "standalone">; disabled: boolean; select: (kind: Intent) => void;
}) {
  const action = (kind: Intent, label: string) => <button type="button" className="pm-secondary" disabled={disabled} onClick={() => select(kind)}>{label}</button>;
  if (session === "pending") return action("cancel-sign-in", "Cancel sign-in");
  if (session === "signed-out") return action("sign-in", "Sign in");
  return <>{action("sign-in", "Sign in again")}{action("sign-out", "Sign out")}</>;
}