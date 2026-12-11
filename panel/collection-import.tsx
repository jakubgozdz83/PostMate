import { useEffect, useId, useRef, useState } from "react";
import { OpenApiFilePicker } from "./openapi-file-picker";
import { request, RequestFailure } from "./settings-section";

type Preview = { source: string; name: string; location: string[]; groups: { name: string; count: number }[]; count: number;
  warnings?: { missingResponseDescriptions: number; cyclicReferences: boolean; duplicateOperationIds?: number } };
type Review = { proposed: Preview; ticket: string };
type ReviewedFile = Review & { file: File };
const maxFiles = 10;
export type ImportActivity = "dirty" | "saving" | null;

function FileReview({ preview }: { preview: Preview }) {
  return <div className="pm-import-review">
    <dl className="pm-diff">
      <div><dt>Source file</dt><dd>{preview.source}</dd></div>
      <div><dt>New folder</dt><dd>{[...preview.location, preview.name].join(" › ")}</dd></div>
      <div><dt>Operations</dt><dd>{preview.count}</dd></div>
    </dl>
    <details><summary>Groups ({preview.groups.length})</summary>
      <ul className="pm-wrap">{preview.groups.map(group => <li key={group.name}>{group.name}: {group.count}</li>)}</ul>
    </details>
    {!!preview.warnings?.missingResponseDescriptions && <p className="pm-warning">
      Response definitions missing a description: {preview.warnings.missingResponseDescriptions}. The source file is unchanged.
    </p>}
    {preview.warnings?.cyclicReferences && <p className="pm-warning">
      The spec contains cyclic references. Operations are imported from the metadata available without expanding those cycles.
    </p>}
    {!!preview.warnings?.duplicateOperationIds && <p className="pm-warning">
      Repeated operation IDs ignored: {preview.warnings.duplicateOperationIds}. Operations are identified by method and path.
    </p>}
  </div>;
}

export function CollectionImport({ parentId, location, editTicket, onClose, onRefresh, onActivity }: {
  parentId: string; location: string; editTicket: string; onClose: () => void; onRefresh: () => void;
  onActivity: (activity: ImportActivity) => void;
}) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [reviews, setReviews] = useState<ReviewedFile[] | null>(null);
  const [busy, setBusy] = useState<"reviewing" | "saving" | null>(null);
  const [result, setResult] = useState<{ saved: number; total: number } | null>(null);
  const [error, setError] = useState("");

  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => { heading.current?.focus(); }, [reviews, result]);

  async function submit() {
    if (!files.length || pending.current || result) return;
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    setError(""); setBusy(reviews ? "saving" : "reviewing");
    let saved = 0;
    let current = "";
    try {
      if (reviews) {
        onActivity("saving");
        for (const { file, ticket } of reviews) {
          current = file.name;
          await request("/collections/import/save", { ticket }, signal, file);
          if (signal.aborted) return;
          saved++;
        }
      } else {
        const next: ReviewedFile[] = [];
        for (const file of files) {
          current = file.name;
          const after = next.map(review => review.ticket).join(",");
          const review = await request<Review>("/collections/import/review", {
            ticket: editTicket, source: current, parentId, ...(after && { after }),
          }, signal, file);
          if (signal.aborted) return;
          next.push({ ...review, file });
        }
        setReviews(next);
      }
    } catch (issue) {
      if (signal.aborted) return;
      const reason = issue instanceof RequestFailure ? issue.message : reviews
        ? "Could not confirm this import. Check collections before retrying." : "Could not review this file.";
      setError(`“${current}”: ${reason}${reviews ? "" : " Nothing was imported."}`);
    } finally {
      pending.current = null;
      if (!signal.aborted) {
        setBusy(null);
        if (reviews) {
          setResult({ saved, total: reviews.length });
          setFiles([]); setReviews(null); onActivity(null); onRefresh();
        }
      }
    }
  }

  return <section className="pm-card" aria-labelledby={id}>
    <h3 id={id} ref={heading} tabIndex={-1}>{result ? (error ? "OpenAPI import stopped" : "OpenAPI operations imported")
      : reviews ? "Review OpenAPI import" : "Import OpenAPI"}</h3>
    <p className="pm-wrap">Destination: <strong>{location}</strong></p>
    {error && <p className="pm-field-error" role="alert">{error}</p>}
    {result ? <p role="status">Saved {result.saved} of {result.total} {result.total === 1 ? "file" : "files"} as operation folders.
      {error && result.saved + 1 < result.total && " No later files were attempted."}</p>
    : <form aria-busy={!!busy} onSubmit={event => { event.preventDefault(); void submit(); }}>
      {reviews ? <>
        {reviews.map(review => <FileReview key={review.ticket} preview={review.proposed} />)}
        <p className="pm-muted">Each file adds a new folder. Source files are not saved, and no API requests are sent.</p>
        {reviews.length > 1 && <p className="pm-muted">Files are saved in this order. If a save fails, earlier folders are kept.</p>}
      </> : <OpenApiFilePicker files={files} maxFiles={maxFiles} disabled={!!busy} onSelect={(selection, message) => {
        setFiles(selection); setError(message ?? ""); onActivity(selection.length ? "dirty" : null);
      }} />}
      <div className="pm-actions">
        <button type="submit" disabled={!!busy || !files.length}>{busy === "saving" ? "Importing…" : busy === "reviewing" ? "Validating…"
          : reviews ? "Confirm import" : "Review import"}</button>
        {reviews && <button type="button" className="pm-secondary" disabled={!!busy} onClick={() => setReviews(null)}>Back to selection</button>}
      </div>
    </form>}
    <div className="pm-actions"><button type="button" className="pm-secondary" disabled={busy === "saving"}
      onClick={onClose}>{result ? "Done" : "Cancel import"}</button></div>
  </section>;
}