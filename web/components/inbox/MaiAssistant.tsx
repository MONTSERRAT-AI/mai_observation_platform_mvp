"use client";

import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { useFocusTrap } from '../ui/Overlay';
import type { MaiFeed, MaiTask, MaiTaskKind } from '@worker/db/repositories/maiTasks.js';

export interface MaiAssistantProps {
  clientId: string;
  conversationOpen?: boolean;
  templateSelectorOpen?: boolean;
  /** Keep navigation in the Inbox workspace so its normal draft protection applies. */
  onNavigate?: (href: string) => void;
}

/** MAI observes real state. Neither opening a task nor snoozing it resolves anything. */
export function MaiAssistant({ clientId, conversationOpen = false, templateSelectorOpen = false, onNavigate }: MaiAssistantProps) {
  const [feed, setFeed] = useState<MaiFeed | null>(null);
  const [loading, setLoading] = useState(true);
  const [stale, setStale] = useState(false);
  const [open, setOpen] = useState(false);
  const [selectorOpen, setSelectorOpen] = useState(false);
  const [quickRepliesOpen, setQuickRepliesOpen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [bottom, setBottom] = useState(12);
  const [top, setTop] = useState(12);
  const [pulse, setPulse] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const mutation = useRef(false);
  const generation = useRef(0);
  const knownTasks = useRef<Set<string> | null>(null);
  const wasOpen = useRef(false);
  const id = useId();
  const hidden = templateSelectorOpen || selectorOpen || quickRepliesOpen || keyboardOpen;
  const visibleOpen = open && !hidden;
  const endpoint = `/api/inbox/${encodeURIComponent(clientId)}/mai`;

  const apply = useCallback((next: MaiFeed) => {
    const tasks = [...next.conversations, ...next.sendProblems, ...next.appointments];
    const keys = new Set(tasks.map((t) => `${t.kind}:${t.id}`));
    if (knownTasks.current && tasks.some((t) => !t.snoozedUntil && !knownTasks.current!.has(`${t.kind}:${t.id}`))) {
      setPulse(true);
    }
    knownTasks.current = keys;
    setFeed(next);
    setStale(false);
  }, []);

  const load = useCallback(async () => {
    if (mutation.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const version = ++generation.current;
    const timeout = window.setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch(endpoint, { cache: 'no-store', signal: controller.signal });
      if (!response.ok) throw new Error('refresh');
      const next = await response.json() as MaiFeed;
      if (version === generation.current) apply(next);
    } catch {
      if (version === generation.current) setStale(true);
    } finally {
      window.clearTimeout(timeout);
      if (version === generation.current) setLoading(false);
    }
  }, [endpoint, apply]);

  useEffect(() => {
    // This effect owns an external polling subscription. Reset its previous client's
    // payload immediately when the endpoint changes, before accepting fresh results.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setFeed(null); setLoading(true); setStale(false); setNotice(''); setOpen(false);
    mutation.current = false; setBusyId(null);
    knownTasks.current = null;
    void load();
    const timer = window.setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, 15_000);
    const onVisibility = () => { if (document.visibilityState !== 'hidden') void load(); };
    window.addEventListener('online', onVisibility);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      // This is a monotonically increasing request generation, not a DOM node:
      // invalidate whichever requests are current at cleanup, including a snooze.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      ++generation.current;
      request.current?.abort();
      window.clearInterval(timer);
      window.removeEventListener('online', onVisibility);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [load]);

  useEffect(() => {
    if (!pulse) return;
    const timer = window.setTimeout(() => setPulse(false), 850);
    return () => window.clearTimeout(timer);
  }, [pulse]);

  useEffect(() => {
    let mounted = true;
    const updateSelector = (event: Event) => {
      const isOpen = (event as CustomEvent<{ open?: boolean }>).detail?.open === true;
      setSelectorOpen(isOpen);
      if (isOpen) setOpen(false);
    };
    const updateQuickReplies = (event: Event) => {
      const isOpen = (event as CustomEvent<{ open?: boolean }>).detail?.open === true;
      setQuickRepliesOpen(isOpen);
      if (isOpen) setOpen(false);
    };
    const updateFocus = () => {
      if (!mounted) return;
      const active = document.activeElement;
      setKeyboardOpen(window.innerWidth < 820 && active instanceof HTMLTextAreaElement && !!active.closest('[data-mai-composer]'));
    };
    const afterBlur = () => queueMicrotask(updateFocus);
    document.addEventListener('mai:template-selector', updateSelector);
    document.addEventListener('mai:quick-replies', updateQuickReplies);
    document.addEventListener('focusin', updateFocus);
    document.addEventListener('focusout', afterBlur);
    window.addEventListener('resize', updateFocus);
    updateFocus();
    return () => {
      mounted = false;
      document.removeEventListener('mai:template-selector', updateSelector);
      document.removeEventListener('mai:quick-replies', updateQuickReplies);
      document.removeEventListener('focusin', updateFocus);
      document.removeEventListener('focusout', afterBlur);
      window.removeEventListener('resize', updateFocus);
    };
  }, []);

  // Measure the whole editor region (window chip and limitations included) and
  // the thread header, keeping MAI between those controls as their size changes.
  useEffect(() => {
    let node: HTMLElement | null = null;
    let header: HTMLElement | null = null;
    const measure = () => {
      const rect = node?.getBoundingClientRect();
      const headerRect = header?.getBoundingClientRect();
      setBottom(rect && rect.height > 0 ? Math.max(12, window.innerHeight - rect.top + 12) : conversationOpen ? 128 : 12);
      setTop(headerRect && headerRect.height > 0 ? Math.max(12, headerRect.bottom + 8) : 12);
    };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    const findComposer = () => {
      const next = conversationOpen ? document.querySelector<HTMLElement>('[data-mai-composer]') : null;
      const nextHeader = conversationOpen ? document.querySelector<HTMLElement>('[data-ib-thread-head]') : null;
      if (node === next && header === nextHeader) return;
      observer?.disconnect(); node = next; header = nextHeader;
      if (node) observer?.observe(node);
      if (header) observer?.observe(header);
      measure();
    };
    findComposer(); measure();
    const mutations = conversationOpen ? new MutationObserver(findComposer) : null;
    mutations?.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      mutations?.disconnect();
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
    };
  }, [conversationOpen, hidden]);

  const close = useCallback(() => { setOpen(false); }, []);
  useFocusTrap(panel, { active: visibleOpen, onClose: close });
  useEffect(() => {
    if (visibleOpen) panel.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    else if (wasOpen.current && !hidden) button.current?.focus({ preventScroll: true });
    wasOpen.current = visibleOpen;
  }, [visibleOpen, hidden]);

  async function snooze(task: MaiTask) {
    if (task.kind === 'send_problem' || mutation.current) return;
    mutation.current = true;
    setBusyId(`${task.kind}:${task.id}`); setNotice('');
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    const version = ++generation.current;
    const timeout = window.setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({ kind: task.kind, taskId: task.id }),
      });
      if (!response.ok) throw new Error('snooze');
      const next = await response.json() as MaiFeed;
      if (version === generation.current) { apply(next); setNotice('Pospuesto 1 h. Sigue en el contador.'); }
    } catch {
      if (version === generation.current) setNotice('No pudimos posponer el aviso. Inténtalo de nuevo.');
    } finally {
      window.clearTimeout(timeout);
      if (version === generation.current) { mutation.current = false; setBusyId(null); }
    }
  }

  function follow(event: React.MouseEvent<HTMLAnchorElement>, href: string) {
    if (onNavigate && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault(); onNavigate(href);
    }
    setOpen(false);
  }

  const pendingHref = `/clients/${encodeURIComponent(clientId)}/inbox?tab=pending`;
  const countLabel = feed ? `${feed.total} ${feed.total === 1 ? 'pendiente' : 'pendientes'}${stale ? ', últimos datos disponibles' : ''}` : loading ? 'Cargando pendientes' : 'Pendientes sin actualizar';
  const groups: { kind: MaiTaskKind; tasks: MaiTask[]; title: string; help: string; action: string }[] = feed ? [
    { kind: 'conversation', tasks: feed.conversations,
      title: feed.pendingConversations === 1 ? '1 cliente espera que alguien del equipo le responda' : `${feed.pendingConversations} clientes esperan que alguien del equipo les responda`,
      help: 'Es la misma cifra de conversaciones pendientes de Inbox. Abrirlas o posponerlas no cambia su estado.', action: 'Ver pendientes' },
    { kind: 'send_problem', tasks: feed.sendProblems,
      title: feed.sendProblems.some((t) => t.sendState === 'unknown') ? 'Hay envíos sin confirmar' : feed.sendProblems.length === 1 ? 'Un mensaje no se pudo enviar' : `${feed.sendProblems.length} mensajes no se pudieron enviar`,
      help: 'Revisa el resultado antes de volver a escribir. MAI no reenvía mensajes.', action: 'Revisar mensaje' },
    { kind: 'appointment', tasks: feed.appointments,
      title: `Tienes ${feed.appointments.length} ${feed.appointments.length === 1 ? 'cita de hoy sin confirmar' : 'citas de hoy sin confirmar'}`,
      help: 'Solo citas que aún no han empezado, según la hora de su sede. Abrirlas no confirma ni envía nada.', action: 'Revisar cita' },
  ] : [];

  return <div className="mai-assistant" hidden={hidden} style={{ '--mai-bottom': `${bottom}px`, '--mai-top': `${top}px` } as CSSProperties}>
    <style>{STYLES}</style>
    {visibleOpen && <>
      <button className="mai-scrim" aria-label="Cerrar bandeja de MAI" tabIndex={-1} onClick={close} />
      <div ref={panel} id={id} className="mai-panel" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} tabIndex={-1}>
        <header className="mai-header">
          <span aria-hidden="true" className="mai-body mai-mini"><span className="mai-eye" /><span className="mai-eye" /></span>
          <div className="mai-heading"><h2 id={`${id}-title`}>{feed ? `${feed.total} ${feed.total === 1 ? 'pendiente' : 'pendientes'}` : 'Pendientes con MAI'}</h2><p>{feed ? summary(feed) : loading ? 'Consultando pendientes…' : 'Sin actualizar'}</p></div>
          <button type="button" className="mai-close" aria-label="Cerrar MAI" onClick={close}><svg aria-hidden width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="m6 6 12 12M18 6 6 18" /></svg></button>
        </header>
        <div className="mai-scroll" aria-busy={loading}>
          {loading && !feed && <p className="mai-state" role="status">Cargando pendientes…</p>}
          {stale && <div className="mai-state mai-error" role="status"><strong>No pudimos actualizar los pendientes.</strong><p>{feed ? 'Sigues viendo los últimos datos. Pueden estar desactualizados.' : 'No podemos saber si hay pendientes en este momento.'}</p><button type="button" className="mai-action" onClick={() => void load()}>Reintentar</button></div>}
          {feed && feed.total === 0 && <div className="mai-state"><strong>Sin pendientes</strong><p>Te avisamos aquí cuando algo necesite al equipo.</p></div>}
          {groups.filter((g) => g.tasks.length > 0).map((group) => <section className="mai-group" key={group.kind} aria-label={group.title}>
            <h3>{group.title}</h3><p>{group.help}</p>
            {group.kind === 'conversation' && <div className="mai-actions"><a className="mai-action mai-primary" href={pendingHref} onClick={(e) => follow(e, pendingHref)}>Ver pendientes</a></div>}
            <ul>{group.tasks.slice(0, VISIBLE_TASKS).map((task) => <li key={task.id} className={task.snoozedUntil ? 'mai-snoozed' : undefined}>
              <div className="mai-task"><strong>{task.title}</strong><span>{task.snoozedUntil ? 'Pospuesto 1 h · sigue en el contador' : task.detail}</span>{task.sendState === 'unknown' && <b className="mai-unknown">No pudimos confirmar el envío</b>}</div>
              <div className="mai-actions">
                <a className="mai-action" href={task.href} onClick={(e) => follow(e, task.href)}>{group.kind === 'conversation' ? 'Abrir' : group.action}</a>
                {task.kind !== 'send_problem' && !task.snoozedUntil && <button type="button" className="mai-snooze" disabled={busyId !== null} onClick={() => void snooze(task)}>{busyId === `${task.kind}:${task.id}` ? 'Posponiendo…' : 'Posponer 1 h'}</button>}
              </div>
            </li>)}</ul>
            {group.tasks.length > VISIBLE_TASKS && <p className="mai-more">y {group.tasks.length - VISIBLE_TASKS} más{group.kind === 'conversation' ? ' en «Escalado»' : ''}. Siguen en el contador.</p>}
          </section>)}
          {notice && <p className="mai-notice" role="status">{notice}</p>}
        </div>
        <footer className="mai-footer">Abrir o posponer no resuelve un pendiente.</footer>
      </div>
    </>}
    <button ref={button} type="button" className={`mai-trigger${pulse ? ' mai-pulse' : ''}`} aria-label={`MAI. ${countLabel}. ${visibleOpen ? 'Cerrar' : 'Abrir'} bandeja`} aria-controls={id} aria-expanded={visibleOpen} aria-haspopup="dialog" onClick={() => visibleOpen ? close() : setOpen(true)}>
      <span aria-hidden="true" className="mai-body"><span className="mai-eye" /><span className="mai-eye" /></span>
      <span aria-hidden="true" className="mai-badge">{feed ? feed.total > 99 ? '99+' : feed.total : loading ? '…' : '!'}</span>
    </button>
  </div>;
}

/** Each group lists its first tasks; the rest stay counted (and reachable in Inbox). */
const VISIBLE_TASKS = 3;
function summary(feed: MaiFeed): string {
  const parts = [
    feed.conversations.length ? `${feed.conversations.length} ${feed.conversations.length === 1 ? 'conversación' : 'conversaciones'}` : '',
    feed.sendProblems.length ? `${feed.sendProblems.length} ${feed.sendProblems.length === 1 ? 'envío' : 'envíos'}` : '',
    feed.appointments.length ? `${feed.appointments.length} ${feed.appointments.length === 1 ? 'cita' : 'citas'}` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(' + ') : 'Nada espera al equipo';
}

// Shape and eyes follow the landing's MaiDemo; all motion here is purely decorative.
const STYLES = `
.mai-assistant { position:fixed; right:14px; bottom:var(--mai-bottom,12px); z-index:45; color:var(--foreground,#12151b); font-size:13px; }
.mai-assistant[hidden] { display:none; }
.mai-assistant button, .mai-assistant a { -webkit-tap-highlight-color:transparent; }
.mai-assistant :is(button,a):focus-visible { outline:2px solid var(--foreground,#12151b); outline-offset:3px; }
.mai-trigger { position:relative; display:flex; width:48px; height:48px; padding:0; border:0; background:transparent; cursor:pointer; filter:drop-shadow(0 6px 10px rgba(230,10,47,.28)); }
.mai-body { display:flex; align-items:center; justify-content:center; gap:6px; width:48px; height:48px; background:#e60a2f; border-radius:50%; animation:mai-shape 12s ease-in-out infinite; }
.mai-eye { display:block; width:5px; height:9px; border-radius:5px; background:white; }
.mai-badge { position:absolute; top:-6px; right:-5px; display:flex; min-width:22px; height:22px; align-items:center; justify-content:center; padding:0 4px; border:2px solid var(--surface,#fff); border-radius:20px; background:#12151b; color:white; font-size:11px; font-weight:700; }
.mai-pulse { animation:mai-pulse .8s ease-out 1; }
.mai-scrim { position:fixed; inset:0; background:rgba(0,0,0,.22); border:0; z-index:-1; cursor:default; }
.mai-panel { position:absolute; right:0; bottom:60px; width:360px; max-width:calc(100vw - 28px); max-height:calc(100dvh - var(--mai-bottom) - 60px - var(--mai-top)); display:flex; flex-direction:column; overflow:hidden; border:1px solid var(--line,#e1e4e9); border-radius:14px; background:var(--surface,#fff); box-shadow:0 12px 36px rgba(18,21,27,.2); }
.mai-header { display:flex; flex:none; align-items:center; gap:12px; padding:14px 12px 14px 14px; border-bottom:1px solid var(--line,#e1e4e9); }
.mai-heading { flex:1; min-width:0; }
.mai-mini { flex:none; width:32px; height:32px; gap:4px; }.mai-mini .mai-eye { width:3.5px; height:6px; }
.mai-header h2 { margin:0; font-size:15px; font-weight:600; letter-spacing:-.02em; }
.mai-header p,.mai-group p,.mai-state p { margin:4px 0 0; color:var(--muted,#6e7075); font-size:12px; line-height:1.5; }
.mai-close { display:inline-flex; flex:none; align-items:center; justify-content:center; width:32px; height:32px; border:0; border-radius:8px; background:transparent; color:var(--muted,#6e7075); cursor:pointer; }
.mai-close:hover,.mai-snooze:hover { background:var(--subtle,#f1f2f4); }
.mai-scroll { overflow:auto; overscroll-behavior:contain; }
.mai-state { padding:22px 16px; line-height:1.5; }
.mai-error { background:var(--subtle,#f1f2f4); }
.mai-error .mai-action { margin-top:10px; }
.mai-group { padding:14px 14px 16px; border-bottom:1px solid var(--line,#e1e4e9); }
.mai-primary { font-weight:500; }
.mai-more { padding-top:10px; }
.mai-group h3 { margin:0; font-size:13px; font-weight:600; line-height:1.5; }
.mai-group ul { list-style:none; margin:10px 0 0; padding:0; }
.mai-group li { display:flex; align-items:center; gap:10px; }
.mai-group li .mai-task { flex:1; min-width:0; }
.mai-group li .mai-actions { margin-top:0; flex:none; }
.mai-group li + li { margin-top:10px; padding-top:10px; border-top:1px solid var(--line,#e1e4e9); }
.mai-task { display:flex; flex-direction:column; gap:3px; line-height:1.5; overflow-wrap:anywhere; }
.mai-task strong { font-size:12.5px; font-weight:500; }
.mai-task span { font-size:12px; color:var(--muted,#6e7075); }
.mai-task .mai-unknown { font-weight:500; font-size:12px; }
.mai-snoozed .mai-task { border-left:2px solid var(--line-strong,#d5d8de); padding-left:8px; }
.mai-actions { display:flex; align-items:center; flex-wrap:wrap; gap:6px; margin-top:8px; }
.mai-action,.mai-snooze { display:inline-flex; align-items:center; justify-content:center; min-height:34px; padding:6px 10px; border:1px solid var(--line-strong,#d5d8de); border-radius:8px; background:var(--surface,#fff); color:inherit; font-size:12px; line-height:1.4; text-decoration:none; cursor:pointer; }
.mai-action:hover { background:var(--subtle,#f1f2f4); }
.mai-snooze { border-color:transparent; background:transparent; color:var(--muted,#6e7075); }
.mai-snooze:disabled { opacity:.55; cursor:wait; }
.mai-footer { flex:none; padding:10px 16px; color:var(--muted,#6e7075); font-size:11px; background:var(--subtle,#f1f2f4); line-height:1.5; }
.mai-notice { padding:0 16px 12px; font-size:12px; }
@keyframes mai-shape { 0%,25%,100% { border-radius:50%; } 45%,60% { border-radius:44% 56% 54% 46% / 55% 43% 57% 45%; } 80% { border-radius:34%; } }
@keyframes mai-pulse { 0%,100% { transform:scale(1); } 35% { transform:scale(1.14); } }
@media (max-width:819px) { .mai-group li { flex-wrap:wrap; } .mai-panel { position:fixed; width:auto; right:8px; left:8px; bottom:calc(var(--mai-bottom) + 60px); max-width:none; max-height:min(80dvh,calc(100dvh - var(--mai-bottom) - 60px - var(--mai-top))); } .mai-close { width:44px; height:44px; margin-right:-4px; } .mai-action,.mai-snooze { min-height:44px; } }
@media (prefers-reduced-motion:reduce) { .mai-body,.mai-pulse { animation:none; } }
`;
