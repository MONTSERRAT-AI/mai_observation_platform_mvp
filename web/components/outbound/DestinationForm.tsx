"use client";

/**
 * hooks-2 — name + URL for a destination, used inline in the stepper («¿A dónde?») and in the
 * Destinos tab (create and edit). The server validates the URL (https, no internal addresses…) and
 * its plain-Spanish message is shown under the field it is about. On create the caller receives the
 * one-time secret and must show <SecretPanel>.
 */
import { useState, type FormEvent } from "react";
import { Button, Field, INPUT } from "@/components/ui/controls";
import { InlineError } from "./kit";
import { useOutbound } from "./OutboundData";
import type { DestinationView, DestinationWithSecret } from "@/lib/outbound/types";

/** Which field a server message is about: anything mentioning the address/domain/port goes under URL. */
export function errorField(message: string): "name" | "url" | "form" {
  if (/nombre/i.test(message)) return "name";
  if (/direcci|dominio|https|puerto|URL|usuario ni contraseña/i.test(message)) return "url";
  return "form";
}

export function DestinationForm({
  initial,
  submitLabel,
  onCreated,
  onUpdated,
  onCancel,
  compact = false,
}: {
  /** Edit mode when present. */
  initial?: DestinationView;
  submitLabel?: string;
  onCreated?: (r: DestinationWithSecret) => void;
  onUpdated?: (d: DestinationView) => void;
  onCancel?: () => void;
  compact?: boolean;
}) {
  const { api, upsertDestination } = useOutbound();
  const [name, setName] = useState(initial?.name ?? "");
  const [url, setUrl] = useState(initial?.url ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ field: "name" | "url" | "form"; message: string } | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setErr(null);
    if (!name.trim()) return setErr({ field: "name", message: "Escribe un nombre (hasta 120 caracteres)." });
    if (!url.trim()) return setErr({ field: "url", message: "Pega la dirección de tu automatización." });
    setBusy(true);
    if (initial) {
      const patch: { name?: string; url?: string } = {};
      if (name.trim() !== initial.name) patch.name = name.trim();
      if (url.trim() !== initial.url) patch.url = url.trim();
      if (!patch.name && !patch.url) {
        setBusy(false);
        onCancel?.();
        return;
      }
      const r = await api.updateDestination(initial.id, patch);
      setBusy(false);
      if (!r.ok) return setErr({ field: errorField(r.error), message: r.error });
      upsertDestination(r.data);
      onUpdated?.(r.data);
      return;
    }
    const r = await api.createDestination({ name: name.trim(), url: url.trim() });
    setBusy(false);
    if (!r.ok) return setErr({ field: errorField(r.error), message: r.error });
    upsertDestination(r.data.destination);
    onCreated?.(r.data);
  }

  return (
    <form onSubmit={submit} noValidate className={`flex flex-col ${compact ? "gap-3" : "gap-4"}`}>
      <Field label="Nombre" hint="Para reconocerlo en MAI, por ejemplo «n8n» o «Make — ventas»." error={err?.field === "name" ? err.message : undefined}>
        <input
          className={INPUT}
          value={name}
          maxLength={120}
          onChange={(e) => setName(e.target.value)}
          aria-invalid={err?.field === "name" || undefined}
          autoComplete="off"
        />
      </Field>
      <Field
        label="Dirección (URL)"
        hint="La dirección de producción del webhook de tu automatización. Empieza con https://"
        error={err?.field === "url" ? err.message : undefined}
      >
        <input
          className={`${INPUT} u-mono`}
          value={url}
          inputMode="url"
          spellCheck={false}
          autoComplete="off"
          placeholder="https://"
          onChange={(e) => setUrl(e.target.value)}
          aria-invalid={err?.field === "url" || undefined}
        />
      </Field>
      {err?.field === "form" ? <InlineError>{err.message}</InlineError> : null}
      <div className="flex flex-wrap justify-end gap-2">
        {onCancel ? (
          <Button type="button" variant="secondary" onClick={onCancel} disabled={busy}>
            Cancelar
          </Button>
        ) : null}
        <Button type="submit" variant="primary" loading={busy} loadingLabel="Guardando…">
          {submitLabel ?? (initial ? "Guardar cambios" : "Crear destino")}
        </Button>
      </div>
    </form>
  );
}
