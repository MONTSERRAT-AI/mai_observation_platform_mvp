"use client";

import { cloudHost } from "@worker/n8n/cloudHost.js";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { addConnectionAction, retireConnectionAction, setConnectionActiveAction } from "@/lib/connectionActions";

export interface ConnectionView {
  id: string;
  name: string;
  n8n_base_url: string;
  is_active: boolean;
}

export function ConnectionsManager({ connections }: { connections: ConnectionView[] }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);

  async function onAdd(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setOk(false);
    try {
      const res = await addConnectionAction({ name, baseUrl, apiKey });
      if (!res.ok) {
        setError(res.error ?? "No se pudo agregar la conexión.");
        return;
      }
      // Clear inputs — especially the key — from client state on success.
      setName("");
      setBaseUrl("");
      setApiKey("");
      setOk(true);
      router.refresh();
    } catch {
      setError("Algo salió mal. Inténtalo de nuevo.");
    } finally {
      setBusy(false);
    }
  }

  const [notice, setNotice] = useState<string | null>(null);

  async function retire(c: ConnectionView) {
    if (!window.confirm(`¿Retirar de MAI la instancia ${c.name}? Se detendrán la sincronización, las solicitudes de esa instancia y las salidas a su dominio para todos los negocios de la cuenta. Se conservará el historial. Las salidas quedarán pausadas aunque vuelvas a activar la conexión.`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await retireConnectionAction(c.id);
      if (!result.ok) return setNotice(result.error);
      setNotice(`Conexión retirada. Se pausaron ${result.destinations} destinos y ${result.webhooks} salidas del Inbox. El historial sigue disponible.`);
      router.refresh();
    } catch {
      setNotice("No se pudo confirmar el retiro. Verifica el estado antes de volver a intentarlo.");
    } finally {
      setBusy(false);
    }
  }

  async function toggle(id: string, isActive: boolean) {
    setNotice(null);
    setBusy(true);
    try {
      const result = await setConnectionActiveAction({ id, isActive });
      if (!result.ok) setNotice("Revisa el estado de la conexión y vuelve a intentarlo.");
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {connections.length > 0 ? (
        <ul className="divide-y divide-black/5 overflow-hidden rounded-xl border border-black/10 dark:divide-white/5 dark:border-line">
          {connections.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{c.name}</span>
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] uppercase tracking-wider ${
                      c.is_active
                        ? "bg-green-500/15 text-success"
                        : "bg-subtle text-neutral-500"
                    }`}
                  >
                    {c.is_active ? "activa" : "inactiva"}
                  </span>
                </div>
                <div className="mt-0.5 truncate font-mono text-xs text-neutral-500">
                  {c.n8n_base_url} · clave ••••••••
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {cloudHost(c.n8n_base_url) && c.is_active ? (
                  <button type="button" disabled={busy} onClick={() => retire(c)}
                    className="rounded-lg border border-line px-3 py-1.5 text-sm hover:bg-subtle disabled:opacity-50">
                    Retirar de MAI
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (!c.is_active && cloudHost(c.n8n_base_url) &&
                          !window.confirm("¿Reactivar las consultas y el acceso de esta instancia? Las salidas pausadas no se reactivarán.")) return;
                      void toggle(c.id, !c.is_active);
                    }}
                    className="rounded-lg border border-line px-3 py-1.5 text-sm hover:bg-subtle disabled:opacity-50"
                  >
                    {c.is_active ? "Desactivar" : "Activar"}
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      <form
        onSubmit={onAdd}
        className="flex flex-col gap-3 rounded-xl border border-black/10 p-4 dark:border-line"
      >
        <h3 className="text-sm font-semibold">Agregar una conexión</h3>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted">Nombre</span>
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="n8n de producción"
            className="rounded-lg border border-line bg-transparent px-3 py-2 outline-none focus:border-line-strong"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted">URL base de n8n</span>
          <input
            required
            type="url"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://tu-n8n.ejemplo.com"
            className="rounded-lg border border-line bg-transparent px-3 py-2 outline-none focus:border-line-strong"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted">Clave de API de n8n</span>
          <input
            required
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="n8n_api_…"
            className="rounded-lg border border-line bg-transparent px-3 py-2 font-mono outline-none focus:border-line-strong"
          />
          <span className="text-xs text-faint">
            Se guarda cifrada; comprobamos que funcione antes de guardarla y no se vuelve a mostrar.
          </span>
        </label>

        {error ? (
          <p className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-danger">
            {error}
          </p>
        ) : null}
        {ok ? (
          <p className="rounded-lg border border-green-500/30 bg-green-500/10 px-3 py-2 text-sm text-success">
            Conexión agregada: la importación de ejecuciones empezará en breve.
          </p>
        ) : null}

        <button
          type="submit"
          disabled={busy}
          className="self-start rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
        >
          {busy ? "Verificando…" : "Agregar conexión"}
        </button>
      </form>
    </div>
  );
}
