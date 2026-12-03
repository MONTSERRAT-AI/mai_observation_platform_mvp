/**
 * «Sin cerrar» (decision D3) in TypeScript — the twin of `isUnclosedSql` (src/metrics/sql.ts) for
 * the screens that already hold the appointment row (the Agenda grid, the appointment ficha, the
 * Pipeline card). A scheduled/confirmed appointment whose service already ENDED is «sin cerrar»:
 * nobody marked whether the person came. It is a reading — the row is never auto-closed.
 * docs/data/metrics.md, `sin_cerrar`.
 */

export const UNCLOSED_LABEL = 'Sin cerrar';

export function isUnclosedAppointment(status: string, serviceEndAt: string | Date | null | undefined, nowMs: number): boolean {
  if (status !== 'scheduled' && status !== 'confirmed') return false;
  if (!serviceEndAt) return false;
  const end = typeof serviceEndAt === 'string' ? Date.parse(serviceEndAt) : serviceEndAt.getTime();
  return Number.isFinite(end) && end <= nowMs;
}
