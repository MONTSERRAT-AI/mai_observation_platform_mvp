/** Browser-local reply recovery. The existing draft key is preserved; attempts have their
 * own key so a late rejection can never replace a newer draft. No automatic retries and
 * no guessing whether two equal texts represent the same server message. */
export const REPLY_WAIT_MS = 20_000;
export type ReplyOutcome = { kind: "saved" } | { kind: "rejected"; error: string } | { kind: "unknown" };
export interface RecoverableReply {
  id: string;
  text: string;
  state: "sending" | "rejected" | "unknown";
  error?: string;
}
export interface ReplyDraft { text: string; replies: RecoverableReply[] }
const EMPTY: ReplyDraft = { text: "", replies: [] };
const cache = new Map<string, ReplyDraft>();
const listeners = new Set<() => void>();
export const draftKey = (clientId: string, conversationId: string) => `inbox-draft:${clientId}:${conversationId}`;
const attemptsKey = (key: string) => `${key}:recovery`;
export const serverDraft = () => EMPTY;
export function subscribeDraft(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function readReplyDraft(key: string): ReplyDraft {
  const cached = cache.get(key);
  if (cached) return cached;
  let text = "";
  try { text = window.sessionStorage.getItem(key) ?? ""; } catch { /* restricted storage */ }
  let draft: ReplyDraft = { text, replies: [] };
  try {
    const parsed: unknown = JSON.parse(window.sessionStorage.getItem(attemptsKey(key)) ?? "[]");
    const replies: RecoverableReply[] = Array.isArray(parsed) ? parsed.filter((r): r is RecoverableReply =>
      r && typeof r.id === "string" && typeof r.text === "string" &&
      ["sending", "rejected", "unknown"].includes(r.state) && (r.error === undefined || typeof r.error === "string")
    ).map(r => ({ ...r, state: r.state === "sending" ? "unknown" : r.state })) : [];
    // After a reload the previous request's result is unknown, never safe to resend.
    draft = { text, replies };
  } catch { /* Memory fallback for restricted storage. */ }
  cache.set(key, draft);
  return draft;
}
function write(key: string, draft: ReplyDraft) {
  cache.set(key, draft);
  try {
    // Persist recovery BEFORE clearing the editor's existing draft key.
    if (draft.replies.length) window.sessionStorage.setItem(attemptsKey(key), JSON.stringify(draft.replies));
    else window.sessionStorage.removeItem(attemptsKey(key));
    if (draft.text) window.sessionStorage.setItem(key, draft.text);
    else window.sessionStorage.removeItem(key);
  } catch { /* Still recoverable in memory for this tab. */ }
  listeners.forEach(listener => listener());
}
export function updateReplyDraft(key: string, text: string) {
  write(key, { ...readReplyDraft(key), text });
}
/** Insert at a caret without removing a selected range or any later writing. */
export function insertQuickReply(key: string, text: string, caret?: number): number {
  const draft = readReplyDraft(key);
  const at = Math.max(0, Math.min(caret ?? draft.text.length, draft.text.length));
  const before = draft.text.slice(0, at), after = draft.text.slice(at);
  const insertion = `${before && !/\s$/.test(before) ? " " : ""}${text}${after && !/^\s/.test(after) ? " " : ""}`;
  write(key, { ...draft, text: before + insertion + after });
  return at + insertion.length;
}
/** Navigation helpers (e.g. Pipeline's Recordar) use the same live store as Composer.
 * Inserting again preserves both newer writing and every unresolved send attempt. */
const insertions = new Map<string, Record<string, string>>();
export function appendReplyDraft(key: string, text: string, sourceId: string) {
  if (!text.trim()) return;
  const draft = readReplyDraft(key);
  let seen = insertions.get(key);
  if (!seen) {
    try { seen = JSON.parse(window.sessionStorage.getItem(`${key}:insertions`) ?? '{}'); } catch { /* memory fallback */ }
    if (!seen || typeof seen !== 'object' || Array.isArray(seen)) seen = {};
    insertions.set(key, seen);
  }
  if (draft.text.includes(text) || (seen[sourceId] && draft.text.includes(seen[sourceId]))) return;
  write(key, { ...draft, text: draft.text ? `${draft.text}\n\n${text}` : text });
  seen[sourceId] = text;
  try { window.sessionStorage.setItem(`${key}:insertions`, JSON.stringify(seen)); } catch { /* memory fallback */ }
}
export function beginReply(key: string): RecoverableReply | null {
  const draft = readReplyDraft(key);
  if (!draft.text.trim() || draft.replies.some(r => r.state === "sending")) return null;
  const reply: RecoverableReply = { id: crypto.randomUUID(), text: draft.text, state: "sending" };
  write(key, { text: "", replies: [...draft.replies, reply] });
  return reply;
}
export function finishReply(key: string, id: string, outcome: ReplyOutcome) {
  const draft = readReplyDraft(key);
  write(key, { ...draft, replies: outcome.kind === "saved" ? draft.replies.filter(r => r.id !== id) :
    draft.replies.map(r => r.id !== id ? r : { ...r, state: outcome.kind, error: outcome.kind === "rejected" ? outcome.error : undefined }) });
}
/** Explicit recovery appends to anything typed since sending; it never overwrites it. */
export function recoverReply(key: string, id: string) {
  const draft = readReplyDraft(key);
  const reply = draft.replies.find(r => r.id === id && r.state === "rejected");
  if (!reply) return; // Unknown outcomes may be copied, never offered as a fresh send.
  write(key, { text: draft.text ? `${draft.text}\n\n${reply.text}` : reply.text, replies: draft.replies.filter(r => r.id !== id) });
}
/** Bound the UI wait, without cancelling or retrying a possibly accepted server action. */
export async function replyWithDeadline<T>(request: Promise<T>, ms = REPLY_WAIT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("reply_result_unknown")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
