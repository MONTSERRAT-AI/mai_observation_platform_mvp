"use client";

import type { ReactNode } from "react";
import type { NewApptClient, NewApptService, StaffView } from "@/lib/ficha/model";
import { PersonAvatar, StaffAvatar } from "./Avatars";
import { FichaFooter, FichaNotice, FichaRow, FichaRows, FichaSection, FichaShell, SECTION_ACTION_CLS, type FichaPresentation, type FooterButton } from "./FichaShell";
import { IconCheck, IconSearch } from "./icons";

/**
 * «Nueva cita» in the ficha shell — the same three steps as before, lighter (docs/ux/ficha-system.md):
 *   1 Cliente y servicio   recent clients and search results as compact rows with the shared
 *                          identity line; «Nuevo cliente» and «¿Llegó sin cita? Registrar ahora» as
 *                          quiet links; services as a compact searchable list, one line each
 *                          (colour dot · name · duration · price)
 *   2 Profesional y hora   professionals with their photo; free times from the REAL availability
 *                          engine as a grid — only valid ones — and, when there are none, why
 *   3 Confirmar            the summary in the appointment ficha's row style, then «Agendar»
 *
 * CONTROLLED: it draws what the host gives it and reports choices back. The Agenda owns the state,
 * the searches, the availability and the booking (the existing chokepoint); the review page drives
 * it with fixtures. It never fetches and never decides a permission.
 */

export const NEW_APPOINTMENT_STEPS = ["Cliente y servicio", "Profesional y hora", "Confirmar"] as const;

export interface NewApptServiceRow extends NewApptService {
  /** The service family's colour class for the dot (the agenda's palette). */
  dotClass?: string;
  /** A short tag after the name («Cabe» when a dragged range fits it). */
  tag?: { text: string; tone: "ok" | "warn" } | null;
}

export interface NewApptDay {
  key: string;
  weekday: string;
  day: number;
  /** "ok" has free times; "full"/"closed" say why not; "past" cannot be picked. */
  state: "ok" | "full" | "closed" | "past" | "unknown";
  ariaLabel: string;
}

export interface NewAppointmentFichaProps {
  presentation?: FichaPresentation;
  onClose?: () => void;
  title: string;
  subtitle: string;
  step: 1 | 2 | 3;
  error?: string | null;
  /** Something said above step 1 (the range painted on the grid). */
  intro?: ReactNode;
  /** Step 1 — who. */
  client: {
    /** The chosen person (a deep link locks it: no «Cambiar»). */
    selected: NewApptClient | null;
    onChange?: (() => void) | null;
    /** «Ya tiene cita el …» */
    warning?: string | null;
    /** The inline «Nuevo cliente» form, when it is open (replaces the search). */
    form?: ReactNode;
    query: string;
    onQuery: (q: string) => void;
    /** «Recientes» / «3 resultados». */
    listLabel: string | null;
    list: NewApptClient[];
    loading: boolean;
    empty: string | null;
    onPick: (id: string) => void;
    /** «Nuevo cliente», «¿Llegó sin cita? Registrar ahora». */
    links: Array<{ label: string; onClick: () => void }>;
    /** An existing contact already has that phone/email: offer to link it. */
    matches?: ReactNode;
  };
  /** Step 1 — what. */
  services: {
    query: string;
    onQuery: (q: string) => void;
    list: NewApptServiceRow[];
    selectedId: string | null;
    onPick: (id: string) => void;
  };
  /** Step 2. */
  staff: { options: Array<{ id: string; label: string; staff: StaffView | null }>; selectedId: string; onPick: (id: string) => void };
  days: { label: string; list: NewApptDay[]; selected: string; onPick: (key: string) => void; onPrev: () => void; onNext: () => void; prevDisabled?: boolean };
  times: {
    heading: string;
    loading: boolean;
    list: Array<{ key: string; label: string }>;
    selected: string | null;
    onPick: (key: string) => void;
    /** Why there is nothing to pick, and the next day with free times. */
    empty: { text: string; next?: { label: string; onClick: () => void } | null } | null;
    warning?: string | null;
    timezoneLabel: string;
  };
  /** Step 3. */
  summary: Array<{ label: string; value: ReactNode }>;
  summaryNotes: string[];
  footer: { primary: FooterButton; secondary: FooterButton };
  /** Drawn over the body (the discard question). */
  overlay?: ReactNode;
}

export function NewAppointmentFicha(p: NewAppointmentFichaProps) {
  const { step } = p;
  return (
    <FichaShell
      label={p.title}
      presentation={p.presentation}
      onClose={p.onClose}
      overlay={p.overlay}
      header={
        <div>
          <div className={p.onClose ? "pr-9" : ""}>
            <h2 className="text-[1rem] font-semibold leading-6">{p.title}</h2>
            <p className="truncate text-[0.8125rem] leading-5 text-muted">{p.subtitle}</p>
          </div>
          <div className="mt-3" aria-label={`Paso ${step} de 3: ${NEW_APPOINTMENT_STEPS[step - 1]}`} role="group">
            <ol className="grid grid-cols-3 gap-1" aria-hidden>
              {NEW_APPOINTMENT_STEPS.map((s, i) => (
                <li key={s} className={`h-1 rounded-full ${i < step ? "bg-foreground" : "bg-line"}`} />
              ))}
            </ol>
            <p className="mt-1.5 text-[0.75rem] leading-4 text-muted" aria-live="polite">
              Paso {step} de 3 · <span className="font-medium text-foreground">{NEW_APPOINTMENT_STEPS[step - 1]}</span>
            </p>
          </div>
        </div>
      }
      footer={<FichaFooter secondary={p.footer.secondary} primary={p.footer.primary} />}
    >
      {p.error ? (
        <div className="px-5 pt-3.5">
          <FichaNotice tone="warn">{p.error}</FichaNotice>
        </div>
      ) : null}
      {step === 1 ? <StepOne {...p} /> : null}
      {step === 2 ? <StepTwo {...p} /> : null}
      {step === 3 ? (
        <FichaSection title="Revisa la cita" testId="new-confirm">
          <FichaRows>
            {p.summary.map((r) => (
              <FichaRow key={r.label} label={r.label}>
                {r.value}
              </FichaRow>
            ))}
          </FichaRows>
          {p.summaryNotes.map((n) => (
            <p key={n} className="mt-2 text-[0.75rem] leading-4 text-faint">
              {n}
            </p>
          ))}
        </FichaSection>
      ) : null}
    </FichaShell>
  );
}

function StepOne({ intro, client: c, services: sv }: NewAppointmentFichaProps) {
  return (
    <>
      {intro ? <div className="px-5 pt-3.5">{intro}</div> : null}
      <FichaSection title="Cliente" testId="new-client" action={c.selected && c.onChange ? <button type="button" onClick={c.onChange} className={SECTION_ACTION_CLS}>Cambiar</button> : undefined}>
        {c.selected ? (
          <>
            <ClientLine client={c.selected} selected />
            {c.warning ? (
              <div className="mt-2">
                <FichaNotice tone="warn">{c.warning}</FichaNotice>
              </div>
            ) : null}
          </>
        ) : c.form ? (
          c.form
        ) : (
          <>
            <SearchField label="Buscar cliente" placeholder="Nombre, teléfono o @usuario" value={c.query} onChange={c.onQuery} />
            {c.listLabel ? <p className="mb-1 mt-2 text-[0.75rem] text-faint">{c.listLabel}</p> : null}
            {c.loading ? <div aria-busy="true" aria-label="Cargando" className="mt-2 h-11 animate-pulse rounded-lg bg-chip motion-reduce:animate-none" /> : null}
            <ul role="radiogroup" aria-label="Cliente" className="-mx-2 flex flex-col">
              {c.list.map((x) => (
                <li key={x.id}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={false}
                    onClick={() => c.onPick(x.id)}
                    className="u-focus flex h-11 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left transition-colors hover:bg-subtle motion-reduce:transition-none"
                  >
                    <ClientLine client={x} />
                  </button>
                </li>
              ))}
              {c.empty ? <li className="px-2 py-2 text-[0.8125rem] text-faint">{c.empty}</li> : null}
            </ul>
          </>
        )}
        {c.matches}
        {!c.selected && c.links.length > 0 ? (
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
            {c.links.map((l) => (
              <button key={l.label} type="button" onClick={l.onClick} className="u-focus rounded text-[0.8125rem] text-muted underline-offset-2 hover:text-foreground hover:underline">
                {l.label}
              </button>
            ))}
          </p>
        ) : null}
      </FichaSection>
      <FichaSection title="Servicio" testId="new-service">
        <SearchField label="Buscar servicio" placeholder="Buscar servicio" value={sv.query} onChange={sv.onQuery} />
        <ul role="radiogroup" aria-label="Servicio" className="-mx-2 mt-2 flex flex-col">
          {sv.list.map((s) => {
            const on = s.id === sv.selectedId;
            return (
              <li key={s.id}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => sv.onPick(s.id)}
                  className={`u-focus flex h-9 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-[0.8125rem] transition-colors motion-reduce:transition-none ${on ? "bg-subtle font-medium" : "hover:bg-subtle"}`}
                >
                  <span aria-hidden className={`size-2 shrink-0 rounded-full ${s.dotClass ?? "bg-line-strong"}`} />
                  <span className="min-w-0 flex-1 truncate" title={s.name}>
                    {s.name}
                  </span>
                  {s.tag ? <span className={`shrink-0 text-[0.75rem] ${s.tag.tone === "ok" ? "text-success" : "text-warn"}`}>{s.tag.text}</span> : null}
                  <span className="shrink-0 text-muted tabular-nums">{s.durationLabel}</span>
                  <span className="w-[4.75rem] shrink-0 text-right tabular-nums">{s.price ?? <span className="text-faint">A consultar</span>}</span>
                  {on ? <IconCheck /> : <span aria-hidden className="w-4 shrink-0" />}
                </button>
              </li>
            );
          })}
          {sv.list.length === 0 ? <li className="px-2 py-2 text-[0.8125rem] text-faint">Ningún servicio coincide con «{sv.query.trim()}».</li> : null}
        </ul>
      </FichaSection>
    </>
  );
}

function StepTwo({ staff, days, times }: NewAppointmentFichaProps) {
  return (
    <>
      <FichaSection title="Profesional" testId="new-staff">
        <div role="radiogroup" aria-label="Profesional" className="flex flex-wrap gap-1.5">
          {staff.options.map((o) => (
            <Pill key={o.id || "any"} selected={staff.selectedId === o.id} onClick={() => staff.onPick(o.id)} withAvatar={!!o.staff}>
              {o.staff ? <StaffAvatar staff={o.staff} size="sm" /> : null}
              <span className="truncate">{o.label}</span>
            </Pill>
          ))}
        </div>
      </FichaSection>
      <FichaSection
        title="Día"
        testId="new-day"
        action={
          <span className="flex items-center gap-1">
            <span className="mr-1 text-[0.75rem] text-muted">{days.label}</span>
            <button type="button" aria-label="Semana anterior" disabled={days.prevDisabled} onClick={days.onPrev} className="u-focus inline-flex size-7 items-center justify-center rounded-md text-muted hover:bg-subtle disabled:opacity-40">
              ‹
            </button>
            <button type="button" aria-label="Semana siguiente" onClick={days.onNext} className="u-focus inline-flex size-7 items-center justify-center rounded-md text-muted hover:bg-subtle">
              ›
            </button>
          </span>
        }
      >
        <div role="group" aria-label="Día" className="grid grid-cols-7 gap-1">
          {days.list.map((d) => {
            const on = d.key === days.selected;
            return (
              <button
                key={d.key}
                type="button"
                aria-pressed={on}
                aria-label={d.ariaLabel}
                disabled={d.state === "past"}
                onClick={() => days.onPick(d.key)}
                className={`u-focus flex h-12 flex-col items-center justify-center rounded-lg text-[0.8125rem] transition-colors motion-reduce:transition-none disabled:opacity-40 ${
                  on ? "bg-foreground text-background" : d.state === "ok" || d.state === "unknown" ? "bg-chip text-foreground hover:bg-subtle" : "text-faint"
                }`}
              >
                <span className="text-[0.6875rem] opacity-80">{d.weekday}</span>
                <span className={`font-semibold tabular-nums ${d.state === "closed" ? "line-through" : ""}`}>{d.day}</span>
              </button>
            );
          })}
        </div>
      </FichaSection>
      <FichaSection title={times.heading} testId="new-time">
        {times.warning ? (
          <div className="mb-2">
            <FichaNotice tone="warn">{times.warning}</FichaNotice>
          </div>
        ) : null}
        {times.loading ? (
          <div role="status" className="grid grid-cols-4 gap-1.5" aria-label="Buscando horas libres">
            {Array.from({ length: 8 }, (_, i) => (
              <span key={i} aria-hidden className="h-9 animate-pulse rounded-lg bg-chip motion-reduce:animate-none" />
            ))}
          </div>
        ) : times.list.length === 0 ? (
          <div className="flex flex-col items-start gap-2" data-new-appt-empty>
            <p className="text-[0.8125rem] leading-5 text-muted">{times.empty?.text ?? "No quedan horas libres este día."}</p>
            {times.empty?.next ? (
              <button type="button" onClick={times.empty.next.onClick} className={SECTION_ACTION_CLS}>
                {times.empty.next.label}
              </button>
            ) : null}
          </div>
        ) : (
          <div role="radiogroup" aria-label="Hora" className="grid grid-cols-4 gap-1.5">
            {times.list.map((t) => (
              <button
                key={t.key}
                type="button"
                role="radio"
                aria-checked={times.selected === t.key}
                onClick={() => times.onPick(t.key)}
                className={`u-focus h-9 rounded-lg border text-[0.8125rem] tabular-nums transition-colors motion-reduce:transition-none ${
                  times.selected === t.key ? "border-foreground bg-foreground text-background" : "border-line hover:bg-subtle"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}
        <p className="mt-2 text-[0.75rem] text-faint">{times.timezoneLabel}</p>
      </FichaSection>
    </>
  );
}

/** The shared identity line of a person in a list: avatar, name, formatted phone or @usuario. */
function ClientLine({ client, selected = false }: { client: NewApptClient; selected?: boolean }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2.5">
      <PersonAvatar initials={client.initials} seed={client.avatarSeed} size="sm" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[0.8125rem] font-medium leading-5" title={client.name}>
          {client.name}
        </span>
        {client.identityLine ? <span className="block truncate text-[0.75rem] leading-4 text-muted tabular-nums">{client.identityLine}</span> : null}
      </span>
      {client.hint ? <span className="shrink-0 text-[0.75rem] text-faint">{client.hint}</span> : null}
      {selected ? <IconCheck /> : null}
    </span>
  );
}

function SearchField({ label, placeholder, value, onChange }: { label: string; placeholder: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="u-focus flex h-9 items-center gap-2 rounded-lg border border-line-strong bg-surface px-2.5 text-muted">
      <IconSearch />
      <span className="sr-only">{label}</span>
      <input
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="min-w-0 flex-1 bg-transparent text-[0.8125rem] text-foreground outline-none placeholder:text-faint"
      />
    </label>
  );
}

function Pill({ selected, onClick, children, withAvatar = false }: { selected: boolean; onClick: () => void; children: ReactNode; withAvatar?: boolean }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onClick}
      className={`u-focus inline-flex h-9 max-w-[10rem] items-center gap-1.5 rounded-full border pr-3 text-[0.8125rem] ${withAvatar ? "pl-1.5" : "pl-3"} transition-colors motion-reduce:transition-none ${
        selected ? "border-foreground bg-subtle font-medium" : "border-line hover:bg-subtle"
      }`}
    >
      {children}
    </button>
  );
}
