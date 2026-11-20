"use client";

import Link from "next/link";
import { Button, INPUT, buttonClass } from "@/components/ui/controls";

type Option = { value: string; label: string };

/** The «Historial de escalados» filters, drawn with the shared controls (a client module:
 *  `buttonClass` and `INPUT` live in one). A plain GET form, so the page stays a server page. */
export function EscalationFilters({ clearHref, from, to, outcome, person, outcomes, people }: {
  clearHref: string;
  from?: string;
  to?: string;
  outcome: string;
  person: string;
  outcomes: Option[];
  people: Option[];
}) {
  return (
    <form method="get" className="flex flex-wrap items-end gap-3 rounded-xl border border-line p-4">
      <label className="flex flex-col gap-1 text-[13px]">
        <span className="font-medium">Desde</span>
        <input type="date" name="from" defaultValue={from} className={INPUT} />
      </label>
      <label className="flex flex-col gap-1 text-[13px]">
        <span className="font-medium">Hasta</span>
        <input type="date" name="to" defaultValue={to} className={INPUT} />
      </label>
      <label className="flex flex-col gap-1 text-[13px]">
        <span className="font-medium">Resultado</span>
        <select name="outcome" defaultValue={outcome} className={INPUT}>
          <option value="">Todos</option>
          {outcomes.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-[13px]">
        <span className="font-medium">Persona</span>
        <select name="person" defaultValue={person} className={INPUT}>
          <option value="">Todas</option>
          {people.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
        </select>
      </label>
      <Button type="submit" variant="primary">Filtrar</Button>
      <Link href={clearHref} className={buttonClass({ variant: "tertiary" })}>Limpiar filtros</Link>
    </form>
  );
}
