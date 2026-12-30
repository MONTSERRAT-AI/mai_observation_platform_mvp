"use client";

import { useEffect, useState } from "react";

/**
 * «Nuevo negocio» (agency home). saas-C1: no n8n involved — the business is created with its
 * modules, an inactive site and the assistant's draft (createClientAction → createNewBusiness),
 * then, optionally, its logo and its Dueño's invitation, whose link is always shown to copy
 * (staging sends no email). Pure UI: every server step comes in as a callback, so the dialog is
 * testable without Next (test/unit/newBusinessUi.test.ts). Also home to the small pieces the other
 * business dialogs share (backdrop, input style, logo picker).
 */

export const inputClass =
  "w-full rounded-lg border border-black/10 bg-white/60 px-3 py-2 text-sm outline-none focus:border-black/30 dark:border-line-strong dark:bg-subtle dark:text-foreground dark:focus:border-line-strong";

/** MIME types accepted client-side (UX gate). The server re-validates by magic
 * bytes — this is only to give fast feedback and set the file picker's filter. */
export const ALLOWED_LOGO_MIME = ["image/png", "image/jpeg", "image/webp"];
export const MAX_LOGO_MB = 2;

/**
 * File picker for a logo: a square preview (object URL) + a "Choose image"
 * button. Pre-checks the picked file's type/size for fast feedback (the server
 * is the authoritative validator). Calls onPick(file, error).
 */
export function LogoPicker({
  file,
  onPick,
}: {
  file: File | null;
  onPick: (file: File | null, error: string | null) => void;
}) {
  const [preview, setPreview] = useState<string | null>(null);

  useEffect(() => {
    // Sync a preview object-URL to the picked file (an external resource that must be
    // created + revoked here); the setPreview calls are intentional for that sync.
    /* eslint-disable react-hooks/set-state-in-effect */
    if (!file) {
      setPreview(null);
      return;
    }
    const url = URL.createObjectURL(file);
    setPreview(url);
    /* eslint-enable react-hooks/set-state-in-effect */
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const onChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0] ?? null;
    e.target.value = ""; // allow re-picking the same file later
    if (!f) {
      onPick(null, null);
      return;
    }
    if (!ALLOWED_LOGO_MIME.includes(f.type)) {
      onPick(null, "Usa una imagen PNG, JPEG o WebP.");
      return;
    }
    if (f.size > MAX_LOGO_MB * 1024 * 1024) {
      onPick(null, `Imagen demasiado grande (máximo ${MAX_LOGO_MB} MB).`);
      return;
    }
    onPick(f, null);
  };

  return (
    <div className="flex items-center gap-3">
      <span className="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-line bg-subtle">
        {preview ? (
          // eslint-disable-next-line @next/next/no-img-element -- local object-URL preview
          <img src={preview} alt="" className="size-full object-cover" />
        ) : (
          <span aria-hidden className="text-lg text-faint">
            🖼
          </span>
        )}
      </span>
      <label className="cursor-pointer rounded-lg border border-black/10 px-3 py-1.5 text-sm transition-colors hover:bg-black/[0.04] dark:border-line-strong dark:hover:bg-subtle">
        {file ? "Elegir otra imagen" : "Elegir imagen"}
        <input
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={onChange}
        />
      </label>
      {file ? (
        <button
          type="button"
          onClick={() => onPick(null, null)}
          className="text-xs text-neutral-500 transition-colors hover:text-foreground"
        >
          Quitar
        </button>
      ) : null}
    </div>
  );
}

export type OwnerInviteResult = { ok: true; acceptUrl: string; line: string } | { ok: false; error: string };

export const NEW_BUSINESS_COPY = {
  ownerLabel: "Correo del Dueño (opcional)",
  ownerHelp: "Le crearemos una invitación como Dueño. Podrás copiar el enlace para enviárselo.",
  created: "Negocio creado.",
  next: "Ya tiene CRM, Inbox y Agenda. Su sede quedó inactiva: el Dueño pone los horarios y la activa en Agenda › Configuración. Después conecta su WhatsApp en Ajustes.",
  inviteFor: (email: string) => `Invitación para ${email} como Dueño`,
  copy: "Copiar enlace",
  copied: "Enlace copiado",
  inviteFailed: (error: string) => `El negocio quedó creado, pero la invitación no: ${error} Invita al Dueño desde Equipo.`,
} as const;

/**
 * Name (required), the Dueño's email and a logo (both optional). Creates the business, then uploads
 * the logo and invites the Dueño in later steps. If a later step fails the business still exists:
 * the dialog says so and offers a retry — no duplicate business is ever created. It ends on a
 * summary with what comes next and the invitation link to copy.
 */
export function NewBusinessDialog({
  r2Enabled,
  busy,
  onCancel,
  onDone,
  onCreate,
  onUploadLogo,
  onInviteOwner,
}: {
  r2Enabled: boolean;
  busy: boolean;
  onCancel: () => void;
  onDone: () => void;
  onCreate: (name: string) => Promise<{ ok: boolean; error?: string; clientId?: string }>;
  onUploadLogo: (clientId: string, file: File) => Promise<{ ok: boolean; error?: string }>;
  onInviteOwner: (clientId: string, email: string) => Promise<OwnerInviteResult>;
}) {
  const [name, setName] = useState("");
  const [ownerEmail, setOwnerEmail] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [logoDone, setLogoDone] = useState(false);
  const [invite, setInvite] = useState<(OwnerInviteResult & { email: string }) | null>(null);
  const [copied, setCopied] = useState(false);
  const [finished, setFinished] = useState(false);

  const email = ownerEmail.trim();
  const emailInvalid = email !== "" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

  const afterCreate = async (clientId: string) => {
    if (file && !logoDone) {
      const up = await onUploadLogo(clientId, file);
      if (!up.ok) {
        return setError(`Negocio creado, pero no se pudo subir el logo: ${up.error}. Agrégalo luego desde el menú ⋯.`);
      }
      setLogoDone(true);
    }
    if (email && !invite) {
      const r = await onInviteOwner(clientId, email);
      setInvite({ ...r, email });
    }
    setFinished(true);
  };

  const submit = async () => {
    setError(null);
    // Retry path: the business already exists, only the logo (or the invitation) is left.
    if (createdId) return afterCreate(createdId);
    if (!name.trim()) return setError("Escribe el nombre del negocio.");
    if (emailInvalid) return setError("Escribe un correo válido para el Dueño, o déjalo vacío.");
    const res = await onCreate(name);
    if (!res.ok || !res.clientId) return setError(res.error ?? "No se pudo crear el negocio.");
    setCreatedId(res.clientId);
    await afterCreate(res.clientId);
  };

  if (finished) {
    return (
      <Backdrop onClose={onDone}>
        <h3 className="mb-2 text-sm font-medium">{NEW_BUSINESS_COPY.created}</h3>
        <p className="text-sm text-muted" data-testid="new-business-next">{NEW_BUSINESS_COPY.next}</p>
        {invite?.ok ? (
          <div className="mt-3 rounded-lg border border-line p-3" data-testid="new-business-invite">
            <p className="text-xs font-medium">{NEW_BUSINESS_COPY.inviteFor(invite.email)}</p>
            <p className="mt-1 text-xs text-faint">{invite.line}</p>
            <div className="mt-2 flex items-center gap-2">
              <input readOnly value={invite.acceptUrl} aria-label="Enlace de invitación" className={inputClass} onFocus={(e) => e.currentTarget.select()} />
              <button
                type="button"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(invite.acceptUrl);
                    setCopied(true);
                  } catch {
                    setCopied(false);
                  }
                }}
                className="shrink-0 rounded-lg border border-line px-3 py-1.5 text-sm hover:bg-surface"
              >
                {copied ? NEW_BUSINESS_COPY.copied : NEW_BUSINESS_COPY.copy}
              </button>
            </div>
          </div>
        ) : invite && !invite.ok ? (
          <p className="mt-3 text-xs text-danger" data-testid="new-business-invite-error">{NEW_BUSINESS_COPY.inviteFailed(invite.error)}</p>
        ) : null}
        <div className="mt-4 flex justify-end">
          <button
            type="button"
            onClick={onDone}
            className="rounded-lg bg-emerald-600 px-4 py-1.5 text-sm font-medium text-white transition-colors hover:bg-emerald-500"
          >
            Listo
          </button>
        </div>
      </Backdrop>
    );
  }

  return (
    <Backdrop onClose={createdId ? onDone : onCancel}>
      <h3 className="mb-3 text-sm font-medium">Nuevo negocio</h3>
      <input
        type="text"
        autoFocus
        value={name}
        placeholder="Nombre del negocio"
        disabled={!!createdId}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && name.trim() && !busy) submit();
        }}
        className={inputClass}
      />
      <div className="mt-3">
        <label className="mb-1.5 block text-xs font-medium text-muted" htmlFor="new-business-owner">
          {NEW_BUSINESS_COPY.ownerLabel}
        </label>
        <input
          id="new-business-owner"
          type="email"
          value={ownerEmail}
          placeholder="dueno@ejemplo.com"
          disabled={!!createdId}
          onChange={(e) => setOwnerEmail(e.target.value)}
          className={inputClass}
        />
        <p className="mt-1.5 text-[11px] text-faint">{NEW_BUSINESS_COPY.ownerHelp}</p>
      </div>
      <div className="mt-3">
        <p className="mb-1.5 text-xs font-medium text-muted">Logo (opcional)</p>
        {r2Enabled ? (
          <>
            <LogoPicker
              file={file}
              onPick={(f, err) => {
                setFile(f);
                setFileError(err);
              }}
            />
            <p className="mt-1.5 text-[11px] text-faint">PNG, JPEG, or WebP · max {MAX_LOGO_MB} MB.</p>
            {fileError ? <p className="mt-1 text-xs text-danger">{fileError}</p> : null}
          </>
        ) : (
          <p className="text-xs text-faint">
            Subir logos no está disponible (falta configurar el almacenamiento).
          </p>
        )}
      </div>
      {error ? <p className="mt-2 text-xs text-danger">{error}</p> : null}
      <div className="mt-4 flex justify-end gap-2">
        <button
          type="button"
          onClick={createdId ? onDone : onCancel}
          className="rounded-lg px-3 py-1.5 text-sm text-neutral-500 hover:text-foreground"
        >
          {createdId ? "Listo" : "Cancelar"}
        </button>
        <button
          type="button"
          onClick={submit}
          disabled={busy || (!createdId && name.trim() === "") || !!fileError || emailInvalid}
          className="rounded-lg bg-emerald-600 px-4 py-1.5 text-sm font-medium text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
        >
          {busy ? "Guardando…" : createdId ? "Reintentar logo" : "Crear negocio"}
        </button>
      </div>
    </Backdrop>
  );
}

export function Backdrop({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-black/10 bg-white p-4 shadow-xl dark:border-line-strong dark:bg-neutral-900"
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
