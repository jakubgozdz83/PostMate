import { useCallback, useEffect, useRef, useState } from "react";

export type Issue = { message: string; field?: string; reload?: boolean };
type Review<Value, Previous> = { previous: Previous; proposed: Value; ticket: string };
type Config<State, Value, Draft> = {
  route: string;
  toDraft: (state: State) => Draft;
  fromReview: (value: Value) => Draft;
  toFields: (draft: Draft) => Record<string, string>;
  validate?: (draft: Draft) => Issue | undefined;
};

export class RequestFailure extends Error {
  constructor(readonly status: number, message: string, readonly field?: string) { super(message); }
}

export async function request<T>(path: string, fields?: Record<string, string>, signal?: AbortSignal, file?: File): Promise<T> {
  const dataFields = fields && new URLSearchParams(fields);
  const reply = await fetch(path, {
    cache: "no-store", redirect: "error", signal,
    ...(dataFields && { method: "POST", body: file ?? dataFields,
      headers: file && { "Content-Type": "application/octet-stream", "X-PostMate-OpenAPI": dataFields.toString() } }),
  });
  const data = await reply.json() as T & { error?: string; field?: string };
  if (!reply.ok) throw new RequestFailure(reply.status, data.error ?? "The local panel could not complete the request.", data.field);
  return data;
}

export function useSettingsSection<State, Value, Draft, Previous = Value>(config: Config<State, Value, Draft>) {
  const [saved, setSaved] = useState<(State & { ticket: string }) | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [review, setReview] = useState<Review<Value, Previous> | null>(null);
  const [issue, setIssue] = useState<Issue | null>(null);
  const [notice, setNotice] = useState<{ warning: boolean } | null>(null);
  const [busy, setBusy] = useState<"loading" | "reviewing" | "saving" | null>("loading");
  const submitting = useRef(false);
  const dirty = saved !== null && draft !== null && JSON.stringify(draft) !== JSON.stringify(config.toDraft(saved));

  const readSaved = useCallback(async (signal?: AbortSignal) => {
    try {
      const snapshot = await request<State & { ticket: string }>(`${config.route}/state`, undefined, signal);
      if (signal?.aborted) return;
      setSaved(snapshot);
      setDraft(config.toDraft(snapshot));
    } catch (error) {
      if (signal?.aborted) return;
      setSaved(null);
      setIssue({ message: error instanceof RequestFailure ? error.message : "Could not load settings. Check that the local panel is still open." });
    }
  }, [config]);

  const reload = useCallback(async (signal?: AbortSignal) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy("loading");
    setReview(null);
    setIssue(null);
    setNotice(null);
    try { await readSaved(signal); } finally {
      submitting.current = false;
      if (!signal?.aborted) setBusy(null);
    }
  }, [readSaved]);

  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal);
    return () => controller.abort();
  }, [reload]);

  function change<Key extends keyof Draft>(key: Key, value: Draft[Key]) {
    if (!draft) return;
    setDraft({ ...draft, [key]: value });
    if (issue && !issue.reload) setIssue(null);
    setNotice(null);
  }

  function back() {
    setReview(null);
    if (!issue?.reload) setIssue(null);
  }

  function discard() {
    back();
    setDraft(saved && config.toDraft(saved));
  }

  async function persist(ticket: string) {
    const result = await request<{ cleanupWarning: boolean }>(`${config.route}/save`, { ticket });
    setReview(null);
    setNotice({ warning: result.cleanupWarning });
    await readSaved();
  }

  function reportSaveFailure(error: unknown) {
    const blocked = error instanceof RequestFailure && error.status === 400;
    setReview(null);
    setIssue({ field: blocked ? error.field : undefined, reload: !blocked, message: error instanceof RequestFailure ? error.message :
      "Could not confirm the save. Reload saved settings to check what was committed." });
  }

  async function submitChanges(saveImmediately: boolean) {
    if (!saved || !draft || !dirty || issue?.reload || submitting.current) return;
    const invalid = config.validate?.(draft);
    if (invalid) { setIssue(invalid); return; }
    submitting.current = true;
    setBusy(saveImmediately ? "saving" : "reviewing");
    setIssue(null);
    let writing = false;
    try {
      const reviewed = await request<Review<Value, Previous>>(`${config.route}/review`, { ...config.toFields(draft), ticket: saved.ticket });
      if (saveImmediately) {
        writing = true;
        await persist(reviewed.ticket);
      } else {
        setDraft(config.fromReview(reviewed.proposed));
        setReview(reviewed);
      }
    } catch (error) {
      if (writing) reportSaveFailure(error);
      else setIssue(error instanceof RequestFailure ? { message: error.message, field: error.field,
        reload: error.status === 409 || error.status === 503 } : { message: "Could not validate this change. Your draft was not saved." });
    } finally {
      submitting.current = false;
      setBusy(null);
    }
  }

  async function save() {
    if (!review || issue?.reload || submitting.current) return;
    submitting.current = true;
    setBusy("saving");
    setIssue(null);
    try {
      await persist(review.ticket);
    } catch (error) {
      reportSaveFailure(error);
    } finally {
      submitting.current = false;
      setBusy(null);
    }
  }

  return { saved, draft, review, issue, notice, busy, dirty, reload, change, back, discard,
    reviewChanges: () => submitChanges(false), saveChanges: () => submitChanges(true), save };
}