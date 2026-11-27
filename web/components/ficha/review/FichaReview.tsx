"use client";

import { useEffect, useRef, useState } from "react";
import type { ReviewCase, ReviewData } from "@/lib/ficha/review";
import { AppointmentFicha } from "../AppointmentFicha";
import { NewAppointmentFicha } from "../NewAppointmentFicha";
import { PersonFicha, PersonFichaLoading, UnlinkedPersonFicha } from "../PersonFicha";
import { PersonRecord } from "../PersonRecord";
import type { FichaIntent } from "../sections";

/**
 * The /dev/fichas board: every review case in a frame of the real drawer size (440px desktop,
 * 390px phone), a light/dark switch and a width switch. Links inside the fichas are real
 * (they open the current screens); buttons are inert and say what they would do.
 *
 * The theme switch flips the SAME class the app's theme uses (`.dark` on <html>) for the time
 * this page is open and puts it back on leave — it is a preview, not a saved preference, and it
 * never reads the theme to decide what to render (test/unit/themeParity).
 */

type Width = "desktop" | "phone";
type Theme = "light" | "dark";

const INTENT_LABEL = (i: FichaIntent): string => {
  switch (i.type) {
    case "add_note":
      return "Guardar nota";
    case "add_tag":
      return "Agregar etiqueta";
    case "remove_tag":
      return "Quitar etiqueta";
    case "merge":
      return "Fusionar contactos";
    case "dismiss_duplicate":
      return "No es la misma persona";
    case "delete_contact":
      return "Eliminar contacto";
    case "link_contact":
      return "Vincular contacto";
    case "retry":
      return "Reintentar";
    case "consent":
      return "Registrar el consentimiento";
    case "edit_contact":
      return "Editar contacto";
    case "sale":
      return { qualify: "Calificar", unqualify: "Quitar calificación", lose: "Marcar perdida", reopen: "Reabrir venta" }[i.action];
    case "appointment":
      return i.action === "status" ? `Cambiar el estado a «${i.value === "confirmed" ? "Confirmada" : i.value === "completed" ? "Completada" : "Sin confirmar"}»` : ({ confirm: "Confirmar cita", complete: "Marcar completada", charge: "Registrar cobro", book_again: "Reservar de nuevo", cancel: "Cancelar cita", no_show: "Marcar inasistencia" } as Record<string, string>)[i.action] ?? i.action;
    case "edit_row":
      return { when: "Cambiar fecha y hora", service: "Cambiar servicio", staff: "Cambiar profesional" }[i.row];
    case "new_appointment":
      return "Crear cita";
  }
};

function Seg<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Array<[T, string]>; onChange: (v: T) => void }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-lg bg-chip p-0.5">
      {options.map(([k, text]) => (
        <button
          key={k}
          type="button"
          role="radio"
          aria-checked={value === k}
          onClick={() => onChange(k)}
          className={`u-focus h-8 rounded-md px-3 text-[0.8125rem] font-medium ${value === k ? "bg-surface text-foreground shadow-[var(--shadow-card)]" : "text-muted hover:text-foreground"}`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

export function FichaReview({ data, clients }: { data: ReviewData; clients: Array<{ id: string; name: string }> }) {
  const [width, setWidth] = useState<Width>("desktop");
  const [theme, setTheme] = useState<Theme | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const original = useRef<boolean | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Start on whatever the app is showing; put it back when leaving the page.
  useEffect(() => {
    const html = document.documentElement;
    original.current = html.classList.contains("dark");
    setTheme(original.current ? "dark" : "light");
    return () => {
      html.classList.toggle("dark", !!original.current);
      html.style.colorScheme = original.current ? "dark" : "light";
    };
  }, []);
  const applyTheme = (t: Theme) => {
    const html = document.documentElement;
    html.classList.toggle("dark", t === "dark");
    html.style.colorScheme = t;
    setTheme(t);
  };

  const notify = (what: string) => {
    setToast(`Revisión: «${what}» no se ejecuta en esta página.`);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setToast(null), 3200);
  };
  const onIntent = (i: FichaIntent) => notify(INTENT_LABEL(i));
  const onClose = () => notify("Cerrar");

  const groups = [...new Set(data.cases.map((c) => c.group))];
  const frameW = width === "desktop" ? "w-[var(--contact-panel-w)]" : "w-[390px]";
  const frameH = width === "desktop" ? "h-[760px]" : "h-[844px]";

  return (
    <div className="min-h-full bg-background px-4 pb-16 pt-6 text-foreground sm:px-6">
      <header className="mx-auto max-w-[1400px]">
        <h1 className="text-[1.25rem] font-semibold">Revisión de fichas</h1>
        <p className="mt-1 max-w-[70ch] text-[0.875rem] leading-6 text-muted">
          Las fichas nuevas con datos reales de <span className="font-medium text-foreground">{data.clientName}</span>. Contactos, Inbox, Pipeline y la ficha completa ya usan estas fichas. Los
          enlaces abren las pantallas actuales; los botones no hacen nada aquí.
        </p>
        <div className="sticky top-0 z-30 -mx-4 mt-4 flex flex-wrap items-center gap-3 border-b border-line bg-background/95 px-4 py-3 sm:-mx-6 sm:px-6">
          <form method="get" className="flex items-center gap-2">
            <label htmlFor="review-client" className="text-[0.8125rem] text-muted">
              Negocio
            </label>
            <select
              id="review-client"
              name="client"
              defaultValue={data.clientId}
              onChange={(e) => e.currentTarget.form?.submit()}
              className="u-focus h-8 max-w-[14rem] rounded-lg border border-line-strong bg-surface px-2 text-[0.8125rem]"
            >
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </form>
          {theme ? <Seg label="Tema" value={theme} options={[["light", "Claro"], ["dark", "Oscuro"]]} onChange={applyTheme} /> : null}
          <Seg label="Ancho" value={width} options={[["desktop", "Escritorio · panel acoplado"], ["phone", "Teléfono · 390 px"]]} onChange={setWidth} />
        </div>
        {data.notes.length > 0 ? (
          <ul className="mt-4 flex flex-col gap-1 text-[0.8125rem] text-muted">
            {data.notes.map((n) => (
              <li key={n}>· {n}</li>
            ))}
          </ul>
        ) : null}
        <nav aria-label="Casos" className="mt-4 flex flex-wrap gap-x-5 gap-y-1 text-[0.8125rem]">
          {data.cases.map((c) => (
            <a key={c.id} href={`#${c.id}`} className="u-focus rounded text-muted underline-offset-2 hover:text-foreground hover:underline">
              {c.title}
            </a>
          ))}
        </nav>
      </header>

      {groups.map((g) => (
        <section key={g} aria-labelledby={`g-${g}`} className="mx-auto mt-10 max-w-[1400px]">
          <h2 id={`g-${g}`} className="text-[1rem] font-semibold">
            {g}
          </h2>
          <div className="mt-4 flex flex-wrap gap-8">
            {data.cases
              .filter((c) => c.group === g)
              .map((c) => (
                <figure key={c.id} id={c.id} className={`flex max-w-full scroll-mt-20 flex-col gap-2 ${c.kind === "record" ? (width === "desktop" ? "w-full" : "w-[390px]") : frameW}`}>
                  <figcaption className="min-h-[4.5rem]">
                    <p className="flex flex-wrap items-center gap-2 text-[0.875rem] font-semibold">
                      {c.title}
                      <span className="rounded-full bg-chip px-2 py-0.5 text-[0.6875rem] font-medium text-muted">{c.viewerLabel}</span>
                      {c.forced ? <span className="rounded-full bg-warn-soft px-2 py-0.5 text-[0.6875rem] font-medium text-warn">Caso forzado</span> : null}
                    </p>
                    <p className="mt-0.5 text-[0.8125rem] leading-5 text-muted">{c.look}</p>
                  </figcaption>
                  <div className={c.kind === "record" ? "max-w-full bg-background p-4" : `relative max-w-full overflow-hidden border border-line bg-surface ${frameH} ${width === "desktop" ? "rounded-xl shadow-[var(--shadow-card)]" : "rounded-[2rem]"}`}>
                    <CaseFicha c={c} onIntent={onIntent} onClose={onClose} />
                  </div>
                </figure>
              ))}
          </div>
        </section>
      ))}

      <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center px-4">
        {toast ? <p className="rounded-full bg-ink px-4 py-2 text-[0.8125rem] font-medium text-ink-fg shadow-[var(--shadow-float)]">{toast}</p> : null}
      </div>
    </div>
  );
}

function CaseFicha({ c, onIntent, onClose }: { c: ReviewCase; onIntent: (i: FichaIntent) => void; onClose: () => void }) {
  if (c.kind === "person") return <PersonFicha view={c.view} presentation="embedded" onIntent={onIntent} onClose={onClose} />;
  if (c.kind === "record")
    return <PersonRecord view={c.view} onIntent={onIntent} slots={{ activity: <p className="text-[0.8125rem] text-muted">Aquí va la línea de tiempo del contacto (conversaciones, citas, notas y actividad).</p> }} />;
  if (c.kind === "loading") return <PersonFichaLoading presentation="embedded" error={c.view.error} onRetry={() => onIntent({ type: "retry" })} onClose={onClose} />;
  if (c.kind === "unlinked") return <UnlinkedPersonFicha presentation="embedded" {...c.view} onLink={() => onIntent({ type: "link_contact" })} onClose={onClose} />;
  if (c.kind === "appointment") return <AppointmentFicha view={c.view} presentation="embedded" onIntent={onIntent} onClose={onClose} />;
  return <NewAppointmentFicha view={c.view} presentation="embedded" onIntent={onIntent} onClose={onClose} />;
}
