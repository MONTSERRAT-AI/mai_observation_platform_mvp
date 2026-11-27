"use client";

import { useMemo, useState } from "react";
import type { NewAppointmentView } from "@/lib/ficha/model";
import { PersonAvatar, StaffAvatar } from "./Avatars";
import { FichaFooter, FichaRow, FichaRows, FichaSection, FichaShell, type FichaPresentation } from "./FichaShell";
import { IconCheck, IconSearch } from "./icons";
import type { FichaIntent } from "./sections";

/**
 * «Nueva cita» in the ficha shell — the same three steps as today, lighter:
 *   1 Cliente y servicio   recent clients as compact rows with the shared identity line;
 *                          services as a compact searchable list (name · duration · price)
 *   2 Profesional y hora   professionals with their photo; free times as a grid
 *   3 Confirmar            the summary rows; nothing is saved until «Crear cita»
 */

const STEPS = ["Cliente y servicio", "Profesional y hora", "Confirmar"] as const;

const norm = (s: string) => s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase("es");

export function NewAppointmentFicha({
  view,
  presentation = "docked",
  onClose,
  onIntent,
}: {
  view: NewAppointmentView;
  presentation?: FichaPresentation;
  onClose?: () => void;
  onIntent?: (i: FichaIntent) => void;
}) {
  const [step, setStep] = useState(0);
  const [clientQ, setClientQ] = useState("");
  const [serviceQ, setServiceQ] = useState("");
  const [clientId, setClientId] = useState<string | null>(null);
  const [serviceId, setServiceId] = useState<string | null>(null);
  const [staffId, setStaffId] = useState<string>("any");
  const [slot, setSlot] = useState<string | null>(null);

  const clients = useMemo(() => {
    const q = norm(clientQ.trim());
    return q.length < 2 ? view.recentClients : view.recentClients.filter((c) => norm(`${c.name} ${c.identityLine ?? ""}`).includes(q));
  }, [clientQ, view.recentClients]);
  const services = useMemo(() => {
    const q = norm(serviceQ.trim());
    return q ? view.services.filter((s) => norm(s.name).includes(q)) : view.services;
  }, [serviceQ, view.services]);

  const client = view.recentClients.find((c) => c.id === clientId) ?? null;
  const service = view.services.find((s) => s.id === serviceId) ?? null;
  const staff = view.staff.find((s) => s.id === staffId) ?? null;
  const canContinue = step === 0 ? !!client && !!service : step === 1 ? !!slot : true;

  return (
    <FichaShell
      label="Nueva cita"
      presentation={presentation}
      onClose={onClose}
      header={
        <div>
          <div className={onClose ? "pr-9" : ""}>
            <h2 className="text-[1rem] font-semibold leading-6">Nueva cita</h2>
            <p className="truncate text-[0.8125rem] leading-5 text-muted">
              {view.siteName} · {view.dayLabel}
            </p>
          </div>
          <div className="mt-3" aria-label={`Paso ${step + 1} de 3: ${STEPS[step]}`} role="group">
            <ol className="grid grid-cols-3 gap-1" aria-hidden>
              {STEPS.map((s, i) => (
                <li key={s} className={`h-1 rounded-full ${i <= step ? "bg-foreground" : "bg-line"}`} />
              ))}
            </ol>
            <p className="mt-1.5 text-[0.75rem] leading-4 text-muted">
              Paso {step + 1} de 3 · <span className="font-medium text-foreground">{STEPS[step]}</span>
            </p>
          </div>
        </div>
      }
      footer={
        <FichaFooter
          secondary={step === 0 ? { label: "Cancelar", onClick: () => onClose?.() } : { label: "Volver", onClick: () => setStep((s) => s - 1) }}
          primary={
            step < 2
              ? { label: "Continuar", onClick: () => setStep((s) => s + 1), disabled: !canContinue }
              : { label: "Crear cita", onClick: () => onIntent?.({ type: "new_appointment", action: "create" }) }
          }
        />
      }
    >
      {step === 0 ? (
        <>
          <FichaSection title="Cliente" testId="new-client">
            <SearchField label="Buscar cliente" placeholder="Nombre o teléfono" value={clientQ} onChange={setClientQ} />
            <p className="mb-1 mt-2 text-[0.75rem] text-faint">{clientQ.trim().length < 2 ? "Recientes" : `${clients.length} ${clients.length === 1 ? "resultado" : "resultados"}`}</p>
            <ul role="radiogroup" aria-label="Cliente" className="-mx-2 flex flex-col">
              {clients.map((c) => (
                <li key={c.id}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={c.id === clientId}
                    onClick={() => setClientId(c.id)}
                    className={`u-focus flex h-11 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left transition-colors motion-reduce:transition-none ${
                      c.id === clientId ? "bg-subtle" : "hover:bg-subtle"
                    }`}
                  >
                    <PersonAvatar initials={c.initials} seed={c.avatarSeed} size="sm" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[0.8125rem] font-medium leading-5" title={c.name}>
                        {c.name}
                      </span>
                      {c.identityLine ? <span className="block truncate text-[0.75rem] leading-4 text-muted tabular-nums">{c.identityLine}</span> : null}
                    </span>
                    {c.hint ? <span className="shrink-0 text-[0.75rem] text-faint">{c.hint}</span> : null}
                    {c.id === clientId ? <IconCheck /> : null}
                  </button>
                </li>
              ))}
              {clients.length === 0 ? <li className="px-2 py-2 text-[0.8125rem] text-faint">Sin resultados para «{clientQ.trim()}».</li> : null}
            </ul>
          </FichaSection>
          <FichaSection title="Servicio" testId="new-service">
            <SearchField label="Buscar servicio" placeholder="Buscar servicio" value={serviceQ} onChange={setServiceQ} />
            <ul role="radiogroup" aria-label="Servicio" className="-mx-2 mt-2 flex flex-col">
              {services.map((s) => (
                <li key={s.id}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={s.id === serviceId}
                    onClick={() => setServiceId(s.id)}
                    className={`u-focus flex h-9 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-[0.8125rem] transition-colors motion-reduce:transition-none ${
                      s.id === serviceId ? "bg-subtle" : "hover:bg-subtle"
                    }`}
                  >
                    <span aria-hidden className={`size-3.5 shrink-0 rounded-full border ${s.id === serviceId ? "border-[4px] border-foreground" : "border-line-strong"}`} />
                    <span className="min-w-0 flex-1 truncate" title={s.name}>
                      {s.name}
                    </span>
                    <span className="shrink-0 text-muted tabular-nums">{s.durationLabel}</span>
                    <span className="w-[4.75rem] shrink-0 text-right tabular-nums">{s.price ?? <span className="text-faint">A consultar</span>}</span>
                  </button>
                </li>
              ))}
              {services.length === 0 ? <li className="px-2 py-2 text-[0.8125rem] text-faint">Ningún servicio coincide con «{serviceQ.trim()}».</li> : null}
            </ul>
          </FichaSection>
        </>
      ) : null}

      {step === 1 ? (
        <>
          <FichaSection title="Profesional" testId="new-staff">
            <div role="radiogroup" aria-label="Profesional" className="flex flex-wrap gap-1.5">
              <Pill selected={staffId === "any"} onClick={() => setStaffId("any")}>
                Cualquiera
              </Pill>
              {view.staff.map((s) => (
                <Pill key={s.id} selected={staffId === s.id} onClick={() => setStaffId(s.id)} withAvatar>
                  <StaffAvatar staff={s.staff} size="sm" />
                  <span className="truncate">{s.staff.name.split(" ")[0]}</span>
                </Pill>
              ))}
            </div>
          </FichaSection>
          <FichaSection title={`Hora libre · ${view.dayLabel}`} testId="new-slots">
            {view.slots.length === 0 ? (
              <p className="text-[0.8125rem] text-faint">No quedan horas libres este día.</p>
            ) : (
              <div role="radiogroup" aria-label="Hora" className="grid grid-cols-4 gap-1.5">
                {view.slots.map((t) => (
                  <button
                    key={t}
                    type="button"
                    role="radio"
                    aria-checked={slot === t}
                    onClick={() => setSlot(t)}
                    className={`u-focus h-9 rounded-lg border text-[0.8125rem] tabular-nums transition-colors motion-reduce:transition-none ${
                      slot === t ? "border-foreground bg-foreground text-background" : "border-line hover:bg-subtle"
                    }`}
                  >
                    {t}
                  </button>
                ))}
              </div>
            )}
            <p className="mt-2 text-[0.75rem] text-faint">{view.timezoneLabel}</p>
          </FichaSection>
        </>
      ) : null}

      {step === 2 ? (
        <FichaSection title="Revisa la cita" testId="new-confirm">
          <FichaRows>
            <FichaRow label="Cliente">
              <span className="truncate">{client?.name}</span>
            </FichaRow>
            {client?.identityLine ? (
              <FichaRow label="Contacto">
                <span className="tabular-nums">{client.identityLine}</span>
              </FichaRow>
            ) : null}
            <FichaRow label="Servicio">
              <span className="truncate">{service?.name}</span>
            </FichaRow>
            <FichaRow label="Fecha y hora">
              <span className="tabular-nums">
                {view.dayLabel} · {slot}
              </span>
            </FichaRow>
            <FichaRow label="Duración">{service?.durationLabel}</FichaRow>
            <FichaRow label="Precio">
              <span className="tabular-nums">{service?.price ?? "A consultar"}</span>
            </FichaRow>
            <FichaRow label="Profesional">{staff ? staff.staff.name : "Cualquiera"}</FichaRow>
            <FichaRow label="Sede">{view.siteName}</FichaRow>
          </FichaRows>
          <p className="mt-2 text-[0.75rem] leading-4 text-faint">Nada se guarda hasta que confirmes. No se avisa al cliente automáticamente.</p>
        </FichaSection>
      ) : null}
    </FichaShell>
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

function Pill({ selected, onClick, children, withAvatar = false }: { selected: boolean; onClick: () => void; children: React.ReactNode; withAvatar?: boolean }) {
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
