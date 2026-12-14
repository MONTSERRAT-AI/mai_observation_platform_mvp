/**
 * saas-3.6 — a new core or pack version is written as EDITS of the previous one: each edit names the
 * exact text it replaces, so the change is reviewable in plain words (the list below each version)
 * and the old version stays byte-identical. An edit that does not match exactly once throws at load.
 */
export interface TextEdit {
  /** Short name of the change (what the operator reads). */
  name: string;
  /** Why: the finding of the scenario evaluation it fixes. */
  why: string;
  old: string;
  new: string;
}

export function applyEdits(base: string, edits: readonly TextEdit[]): string {
  let out = base;
  for (const e of edits) {
    const at = out.indexOf(e.old);
    if (at < 0 || out.indexOf(e.old, at + 1) >= 0) throw new Error(`edit «${e.name}» must match exactly once`);
    out = out.slice(0, at) + e.new + out.slice(at + e.old.length);
  }
  return out;
}
