"use client";

import { useMemo, useState } from "react";
import type { NewAppointmentView } from "@/lib/ficha/model";
import { NewAppointmentFicha } from "../NewAppointmentFicha";
import type { FichaIntent } from "../sections";

const norm = (s: string) => s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase("es");

/**
 * /dev/fichas only: drives the controlled «Nueva cita» ficha with the review's real data, in
 * memory. Nothing is searched, booked or saved — «Agendar» only reports what it would do.
 */
export function NewAppointmentDemo({ view, onIntent, onClose }: { view: NewAppointmentView; onIntent?: (i: FichaIntent) => void; onClose?: () => void }) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [clientQ, setClientQ] = useState("");
  const [serviceQ, setServiceQ] = useState("");
  const [clientId, setClientId] = useState<string | null>(null);
  const [serviceId, setServiceId] = useState<string | null>(null);
  const [staffId, setStaffId] = useState("");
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

  return (
    <NewAppointmentFicha
      presentation="embedded"
      onClose={onClose}
      title="Nueva cita"
      subtitle={`${view.siteName} · ${view.dayLabel}`}
      step={step}
      client={{
        selected: client,
        onChange: () => setClientId(null),
        query: clientQ,
        onQuery: setClientQ,
        listLabel: clientQ.trim().length < 2 ? "Recientes" : `${clients.length} ${clients.length === 1 ? "resultado" : "resultados"}`,
        list: clients,
        loading: false,
        empty: clients.length === 0 ? `Sin resultados para «${clientQ.trim()}».` : null,
        onPick: setClientId,
        links: [
          { label: "Nuevo cliente", onClick: () => onIntent?.({ type: "new_appointment", action: "create" }) },
          { label: "¿Llegó sin cita? Registrar ahora", onClick: () => onIntent?.({ type: "new_appointment", action: "create" }) },
        ],
      }}
      services={{ query: serviceQ, onQuery: setServiceQ, list: services, selectedId: serviceId, onPick: setServiceId }}
      staff={{ options: [{ id: "", label: "Cualquiera", staff: null }, ...view.staff.map((s) => ({ id: s.id, label: s.staff.name.split(" ")[0], staff: s.staff }))], selectedId: staffId, onPick: setStaffId }}
      days={{ label: view.dayLabel, list: [], selected: "", onPick: () => {}, onPrev: () => {}, onNext: () => {}, prevDisabled: true }}
      times={{
        heading: service ? `Hora libre · ${service.durationLabel}` : "Hora libre",
        loading: false,
        list: view.slots.map((t) => ({ key: t, label: t })),
        selected: slot,
        onPick: setSlot,
        empty: { text: "Ningún profesional tiene horas libres este día." },
        timezoneLabel: view.timezoneLabel,
      }}
      summary={[
        { label: "Cliente", value: client?.name ?? "—" },
        ...(client?.identityLine ? [{ label: "Contacto", value: client.identityLine }] : []),
        { label: "Servicio", value: service ? `${service.name}${service.price ? ` · ${service.price}` : ""}` : "—" },
        { label: "Fecha y hora", value: `${view.dayLabel} · ${slot ?? "—"}` },
        { label: "Profesional", value: staff ? staff.staff.name : "Cualquiera" },
        { label: "Sede", value: view.siteName },
      ]}
      summaryNotes={["Nada se guarda hasta que confirmes. No se avisa al cliente automáticamente."]}
      footer={{
        secondary: step === 1 ? { label: "Cancelar", onClick: () => onClose?.() } : { label: "Volver", onClick: () => setStep((s) => (s - 1) as 1 | 2) },
        primary:
          step < 3
            ? { label: "Continuar", onClick: () => setStep((s) => (s + 1) as 2 | 3), disabled: step === 1 ? !client || !service : !slot }
            : { label: "Agendar", onClick: () => onIntent?.({ type: "new_appointment", action: "create" }) },
      }}
    />
  );
}
