import { useEffect, useId, useMemo, useRef, useState } from "react";
import { CollectionImport } from "./collection-import";
import type { ImportActivity } from "./collection-import";
import { CardHeading, SaveFeedback, SettingsLayout, TooltipButton } from "./settings-layout";
import { request, RequestFailure, useSettingsSection } from "./settings-section";

type Operation = { method: string; path: string; parameters: { name: string; in: string; required: boolean }[];
  body: { required: boolean; contentTypes: string[] } | null };
type Item = { id: string; parentId: string | null } & ({ name: string } | { operation: Operation });
type State = { nodes: Item[]; maxNameLength: number };
type Draft = { name: string; parentId: string };
type Proposed = { name: string; parentId: string | null; location: string[] };
type RemovalReview = { ticket: string; proposed: { location: string[]; folders: number; operations: number } };
const config = {
  route: "/collections",
  toDraft: (): Draft => ({ name: "", parentId: "" }),
  fromReview: ({ name, parentId }: Proposed): Draft => ({ name, parentId: parentId ?? "" }),
  toFields: (draft: Draft) => draft,
};

function OperationDetails({ operation }: { operation: Operation }) {
  const { method, path, parameters, body } = operation;
  return <details className="pm-wrap">
    <summary><code>{method} {path}</code></summary>
    {parameters.length > 0 && <ul>{parameters.map(param => <li key={JSON.stringify([param.in, param.name])}>
      <code>{param.name}</code> ({param.in}{param.required ? ", required" : ""})</li>)}</ul>}
    {body && <p>Request body {body.required ? "(required)" : "(optional)"}{body.contentTypes.length ? `: ${body.contentTypes.join(", ")}` : ""}</p>}
    {!parameters.length && !body && <p className="pm-muted">No documented request parameters or body.</p>}
  </details>;
}

type ImportActions = { active: string | null; ticket: string; open: (id: string, button: HTMLButtonElement) => boolean;
  close: () => void; refresh: () => void; activity: (value: ImportActivity) => void };

type BranchActions = { locked: boolean; addFolder: (id: string) => void; remove: (id: string) => void;
  importer: ImportActions; path?: string[];
};

const addIconPath = "M12 5v14M5 12h14";

function ActionIcon({ path }: { path: string }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg>;
}

function Folder({ item, groups, locked, addFolder, remove, importer, path = [] }: BranchActions & {
  item: Extract<Item, { name: string }>; groups: Map<string | null, Item[]>;
}) {
  const [expanded, setExpanded] = useState(false);
  const contentsId = useId();
  const deleteLabel = item.parentId === null ? "Delete collection" : "Delete folder";
  const location = [...path, item.name];
  return <>
    <div className="pm-collection-row">
      <button type="button" className="pm-collection-toggle" aria-expanded={expanded} aria-controls={contentsId}
        onClick={() => setExpanded(!expanded)}><span>{item.name}</span></button>
      <div className="pm-collection-actions">
        <TooltipButton className="pm-collection-action" label={`Add folder to ${item.name}`} tooltip="Add folder"
          disabled={locked} onClick={() => addFolder(item.id)}><ActionIcon path={addIconPath} /></TooltipButton>
        <TooltipButton className="pm-collection-action pm-collection-import" label={`Import OpenAPI into ${item.name}`} tooltip="Import OpenAPI"
          disabled={locked} onClick={event => { if (importer.open(item.id, event.currentTarget)) setExpanded(true); }}>
          <ActionIcon path="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4" /></TooltipButton>
        <TooltipButton className="pm-collection-action pm-collection-delete" label={`${deleteLabel} ${item.name}`} tooltip={deleteLabel}
          disabled={locked} onClick={() => remove(item.id)}><ActionIcon path="M4 7h16m-10 0V4h4v3M7 7l1 13h8l1-13m-7 4v5m4-5v5" /></TooltipButton>
      </div>
    </div>
    <div id={contentsId} hidden={!expanded}>
      {importer.active === item.id && <CollectionImport parentId={item.id} location={location.join(" › ")}
        editTicket={importer.ticket} onClose={importer.close} onRefresh={importer.refresh} onActivity={importer.activity} />}
      <Branch parentId={item.id} groups={groups} locked={locked} addFolder={addFolder} remove={remove} importer={importer} path={location} />
    </div>
  </>;
}

function Branch({ parentId, groups, locked, addFolder, remove, importer, path = [] }: BranchActions & {
  parentId: string | null; groups: Map<string | null, Item[]>;
}) {
  const items = groups.get(parentId);
  if (!items?.length) return null;
  return <ul className="pm-collections">
    {items.map(item => <li key={item.id}>
      {"operation" in item ? <OperationDetails operation={item.operation} /> : <Folder item={item} groups={groups}
        locked={locked} addFolder={addFolder} remove={remove} importer={importer} path={path} />}
    </li>)}
  </ul>;
}

export function Collections() {
  const s = useSettingsSection<State, Proposed, Draft, null>(config);
  const { saved, draft } = s;
  const input = useRef<HTMLInputElement>(null);
  const message = useRef<HTMLDivElement>(null);
  const [importing, setImporting] = useState<string | null>(null);
  const [importActivity, setImportActivity] = useState<ImportActivity>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const removing = useRef(false);
  const [deleting, setDeleting] = useState(false);
  const [removalFeedback, setRemovalFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const removalMessage = useRef<HTMLParagraphElement>(null);
  const locked = !!s.busy || !!s.issue?.reload || deleting;
  const fieldIssue = s.issue?.field === "name" ? s.issue.message : undefined;
  const tree = useMemo(() => {
    const groups = new Map<string | null, Item[]>();
    const byId = new Map<string, Item>();
    for (const item of saved?.nodes ?? []) {
      const siblings = groups.get(item.parentId);
      if (siblings) siblings.push(item);
      else groups.set(item.parentId, [item]);
      byId.set(item.id, item);
    }
    return { groups, byId };
  }, [saved]);
  const location = [];
  for (let item = tree.byId.get(draft?.parentId ?? ""); item && "name" in item; item = tree.byId.get(item.parentId ?? "")) {
    location.unshift(item.name);
  }
  const target = (path: string[]) => path.length ? path.join(" › ") : "Collections (top level)";

  useEffect(() => {
    if (fieldIssue) input.current?.focus();
    else if (s.issue || s.notice) message.current?.focus();
  }, [fieldIssue, s.issue, s.notice]);
  useEffect(() => { if (removalFeedback) removalMessage.current?.focus(); }, [removalFeedback]);

  function choose(parentId: string) {
    s.change("parentId", parentId);
    input.current?.focus();
  }

  function openImport(id: string, button: HTMLButtonElement) {
    if (s.dirty && !window.confirm("Discard the unsaved collection change and open OpenAPI import?")) return false;
    importButton.current = button;
    s.discard(); setImporting(id);
    return true;
  }

  async function closeImport() {
    setImporting(null); setImportActivity(null);
    await s.reload();
    requestAnimationFrame(() => importButton.current?.focus());
  }

  async function remove(targetId: string) {
    if (!saved || locked || importing || removing.current) return;
    removing.current = true;
    setDeleting(true);
    setRemovalFeedback(null);
    let confirmed = false;
    try {
      const { proposed, ticket } = await request<RemovalReview>("/collections/delete/review", { ticket: saved.ticket, targetId });
      const location = target(proposed.location);
      const contents = proposed.folders || proposed.operations
        ? `\n\nAlso deletes ${proposed.folders} nested folder(s) and ${proposed.operations} imported operation(s).` : "";
      const draftWarning = s.dirty ? "\n\nYour unsaved collection change will be discarded." : "";
      if (!window.confirm(`Permanently delete “${location}”?${contents}${draftWarning}`)) return;
      confirmed = true;
      await request("/collections/delete/save", { ticket });
      await s.reload();
      setRemovalFeedback({ error: false, message: `Deleted ${location}.` });
    } catch (issue) {
      if (confirmed) await s.reload();
      setRemovalFeedback({ error: true, message: issue instanceof RequestFailure ? issue.message : confirmed
        ? "Could not confirm deletion. Check the reloaded collections before trying again." : "Could not check what would be deleted." });
    } finally {
      removing.current = false;
      setDeleting(false);
    }
  }

  return <SettingsLayout title="Collections" dirty={s.dirty || importActivity === "dirty"}
    saving={s.busy === "saving" || importActivity === "saving" || deleting}>
    <SaveFeedback state={s} savedLabel="Collection hierarchy saved." message={message} settingsChange={false} resource="collections" />
    {removalFeedback && <p ref={removalMessage} tabIndex={-1} role={removalFeedback.error ? "alert" : "status"}
      className={`pm-message ${removalFeedback.error ? "pm-error" : "pm-success"}`}>{removalFeedback.message}</p>}
    {saved && <section className="pm-card" aria-labelledby="saved-collections">
      <div className="pm-collection-row">
        <h2 id="saved-collections">Saved collections</h2>
        <div className="pm-collection-actions">
          <TooltipButton className="pm-collection-action" label="Add collection" tooltip="Add a root collection"
            disabled={locked || !!importing} onClick={() => choose("")}><ActionIcon path={addIconPath} /></TooltipButton>
        </div>
      </div>
      {saved.nodes.length ? <Branch parentId={null} groups={tree.groups} locked={locked || !!importing}
        addFolder={choose} remove={id => void remove(id)}
        importer={{ active: importing, ticket: saved.ticket, open: openImport, close: () => void closeImport(),
          refresh: () => void s.reload(), activity: setImportActivity }} /> :
        <p className="pm-muted">No collections yet. Choose Add collection to get started.</p>}
    </section>}
    {saved && draft && !importing && <form className="pm-card" aria-labelledby="edit-collection" aria-busy={s.busy === "saving"}
      onSubmit={event => { event.preventDefault(); if (!locked && draft.name.trim()) void s.saveChanges(); }}>
      <CardHeading title={draft.parentId ? "Add a folder" : "Add a root collection"} id="edit-collection" />
      <p className="pm-wrap">Location: {target(location)}</p>
      <label htmlFor="collection-name">Name</label>
      <input id="collection-name" ref={input} autoComplete="off" required maxLength={saved.maxNameLength}
        value={draft.name} readOnly={locked} aria-invalid={!!fieldIssue} aria-describedby={fieldIssue ? "collection-name-error" : undefined}
        onChange={event => s.change("name", event.target.value)} />
      {fieldIssue && <p id="collection-name-error" className="pm-field-error" role="alert">{fieldIssue}</p>}
      <div className="pm-actions">
        <button type="submit" disabled={locked || !draft.name.trim()}>{s.busy === "saving" ? "Saving…" : "Save"}</button>
        {draft.parentId && <button type="button" className="pm-secondary" disabled={locked} onClick={() => choose("")}>Add at top level instead</button>}
      </div>
    </form>}
  </SettingsLayout>;
}