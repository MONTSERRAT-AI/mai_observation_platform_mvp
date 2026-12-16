"use client";

/**
 * saas-ES — the Dueño's «Conectar WhatsApp» (Embedded Signup v4), restored from the archived Inbox
 * «Canales» wizard (69acdd6^, ChannelsPanel) and reduced to one button:
 *
 *  - Meta's JavaScript SDK is loaded when the button appears (never on a page without it), so the
 *    click opens Meta's window directly from the person's gesture (no popup blocker, no second click).
 *  - On click, in parallel: the server opens a one-attempt session (/signup/begin) and FB.login opens
 *    Meta's window with the signup configuration (response_type code, v4 extras without coexistence).
 *  - Meta's popup reports the chosen account + number in a `WA_EMBEDDED_SIGNUP` message (read only from
 *    facebook.com origins, parsed by src/connections/signupMessage.ts); the one-time code arrives in the
 *    FB.login callback. Both go to /signup/complete; the browser never sees or keeps a token.
 *  - Closing the window, a Meta error, or the phone's WhatsApp Business app (coexistence, off in this
 *    piece) end the attempt with plain words and /signup/cancel. Nothing changes in the business's
 *    WhatsApp in any of those cases.
 * No timer runs while Meta's window is open (the person may take minutes there); after the window
 * returns a code, the account/number message gets FINISH_GRACE_MS to arrive.
 */
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/controls";
import type { SignupLaunchDTO } from "@worker/connections/types.js";
import { parseSignupEvent, type SignupEvent } from "@worker/connections/signupMessage.js";

type FbLoginResponse = { authResponse?: { code?: string } | null };
type MetaSDK = {
  init: (options: Record<string, unknown>) => void;
  login: (callback: (response: FbLoginResponse) => void, options: Record<string, unknown>) => void;
};

export const SDK_SRC = "https://connect.facebook.net/es_LA/sdk.js";
const SDK_TIMEOUT_MS = 15_000;
export const FINISH_GRACE_MS = 10_000;

export const BUTTON_COPY = {
  closed: "Cerraste la ventana de Meta antes de terminar. No se conectó nada; puedes intentarlo otra vez.",
  metaError: "Meta no pudo terminar la conexión. No se cambió nada; vuelve a intentarlo en unos minutos.",
  coexistence: "Ese número está en la app WhatsApp Business de tu celular. Por ahora MAI conecta números que no estén en esa app. No se cambió nada.",
  noNumber: "Meta no nos dijo qué número elegiste. No se cambió nada; vuelve a intentarlo.",
  sdk: "No pudimos abrir la ventana de Meta. Revisa que tu navegador permita ventanas emergentes y vuelve a intentarlo.",
  preparing: "Estamos preparando la ventana de Meta. Vuelve a pulsar en unos segundos.",
  network: "No pudimos hablar con MAI. No se cambió nada; revisa tu conexión y vuelve a intentarlo.",
  // saas-ES (staging, 2026-12-16): Meta's last screen («Conectando número de teléfono…») stays open;
  // MAI finishes only when that window is closed, so the Dueño is told to close it.
  waiting: "Cuando Meta diga que tu cuenta está conectada, cierra esa ventana para terminar.",
  finishing: "Terminando la conexión…",
} as const;

const sdk = () => (window as unknown as { FB?: MetaSDK }).FB;

async function loadMetaSDK(): Promise<MetaSDK> {
  if (sdk()) return sdk()!;
  await new Promise<void>((resolve, reject) => {
    let script = document.querySelector<HTMLScriptElement>("script[data-wa-signup-sdk]");
    const timeout = window.setTimeout(() => reject(new Error("sdk_timeout")), SDK_TIMEOUT_MS);
    const finish = () => { window.clearTimeout(timeout); if (sdk()) resolve(); else reject(new Error("sdk_unavailable")); };
    if (!script) {
      script = document.createElement("script");
      script.src = SDK_SRC;
      script.async = true;
      script.defer = true;
      script.crossOrigin = "anonymous";
      script.dataset.waSignupSdk = "true";
      document.head.appendChild(script);
    }
    script.addEventListener("load", finish, { once: true });
    script.addEventListener("error", () => { window.clearTimeout(timeout); script?.remove(); reject(new Error("sdk_error")); }, { once: true });
  });
  return sdk()!;
}

async function post(clientId: string, step: "begin" | "complete" | "cancel", body: Record<string, unknown>): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const r = await fetch(`/api/whatsapp-connection/${clientId}/signup/${step}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), cache: "no-store",
  });
  let data: Record<string, unknown> = {};
  try { data = (await r.json()) as Record<string, unknown>; } catch { data = {}; }
  return { ok: r.ok, data };
}

type Notice = { tone: "info" | "fail"; text: string } | null;

export function ConnectWhatsappButton({ clientId, launch, onConnected, label = "Conectar WhatsApp" }: {
  clientId: string;
  launch: SignupLaunchDTO;
  /** «Volver a conectar» when an earlier signup of this business did not finish. */
  label?: string;
  /** After a finished signup. Default: reload the page so the server-built view shows the connection. */
  onConnected?: () => void;
}) {
  const [ready, setReady] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const cleanup = useRef<(() => void) | null>(null);

  useEffect(() => {
    let active = true;
    loadMetaSDK()
      .then((fb) => {
        if (!active) return;
        fb.init({ appId: launch.appId, cookie: true, xfbml: false, autoLogAppEvents: false, version: launch.graphVersion });
        setReady(true);
      })
      .catch(() => { if (active) setReady(false); });
    return () => { active = false; cleanup.current?.(); };
  }, [launch.appId, launch.graphVersion]);

  const start = () => {
    const fb = sdk();
    if (!ready || !fb) {
      setNotice({ tone: ready === false ? "fail" : "info", text: ready === false ? BUTTON_COPY.sdk : BUTTON_COPY.preparing });
      return;
    }
    setBusy(true);
    setNotice({ tone: "info", text: BUTTON_COPY.waiting });

    let event: SignupEvent | null = null;
    let done = false;
    let graceTimer: number | undefined;
    let onEvent: (() => void) | null = null;
    const session = post(clientId, "begin", {}).catch(() => null);

    const receive = (e: MessageEvent) => {
      const parsed = parseSignupEvent(e.origin, e.data);
      if (!parsed) return;
      // The first meaningful event wins; a later message cannot change a finish into something else.
      if (!event) event = parsed;
      onEvent?.();
    };
    const stop = () => { window.removeEventListener("message", receive); window.clearTimeout(graceTimer); cleanup.current = null; };
    cleanup.current = () => { done = true; stop(); };
    window.addEventListener("message", receive);

    const end = async (text: string, cancel: boolean) => {
      if (done) return;
      done = true;
      stop();
      setBusy(false);
      setNotice({ tone: "fail", text });
      if (cancel) {
        const s = await session;
        const state = s?.ok ? s.data.state : undefined;
        if (typeof state === "string") void post(clientId, "cancel", { state }).catch(() => undefined);
      }
    };

    const finish = async (code: string) => {
      const e = event;
      if (done) return;
      if (!e) return void end(BUTTON_COPY.noNumber, true);
      if (e.kind === "cancel") return void end(BUTTON_COPY.closed, true);
      if (e.kind === "error") return void end(BUTTON_COPY.metaError, true);
      if (e.kind === "coexistence") return void end(BUTTON_COPY.coexistence, true);
      done = true;
      stop();
      setNotice({ tone: "info", text: BUTTON_COPY.finishing });
      try {
        const s = await session;
        if (!s) { setNotice({ tone: "fail", text: BUTTON_COPY.network }); return; }
        if (!s.ok || typeof s.data.state !== "string") { setNotice({ tone: "fail", text: typeof s.data.error === "string" ? s.data.error : BUTTON_COPY.network }); return; }
        const r = await post(clientId, "complete", { state: s.data.state, code, waba_id: e.wabaId, phone_number_id: e.phoneNumberId });
        if (r.ok) { setNotice(null); (onConnected ?? (() => window.location.reload()))(); return; }
        setNotice({ tone: "fail", text: typeof r.data.error === "string" ? r.data.error : BUTTON_COPY.network });
      } catch {
        setNotice({ tone: "fail", text: BUTTON_COPY.network });
      } finally {
        setBusy(false);
      }
    };

    try {
      fb.login((response) => {
        const code = response?.authResponse?.code;
        if (!code) {
          // Closed without finishing. A CANCEL/ERROR message, if Meta sent one, says which.
          const e = event as SignupEvent | null;
          void end(e?.kind === "error" ? BUTTON_COPY.metaError : e?.kind === "coexistence" ? BUTTON_COPY.coexistence : BUTTON_COPY.closed, true);
          return;
        }
        if (event) { void finish(code); return; }
        // The account/number message normally arrives before the window closes; give it a moment.
        onEvent = () => { onEvent = null; void finish(code); };
        graceTimer = window.setTimeout(() => { onEvent = null; void finish(code); }, FINISH_GRACE_MS);
      }, { config_id: launch.configId, response_type: "code", override_default_response_type: true, extras: launch.extras });
    } catch {
      void end(BUTTON_COPY.sdk, true);
    }
  };

  return (
    <div className="flex flex-col gap-2" data-testid="wa-signup">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
        <Button variant="primary" onClick={start} loading={busy} disabled={busy} data-testid="wa-signup-button">
          {label}
        </Button>
        <p className="text-[0.8125rem] text-muted">Se abre una ventana de Meta. Ahí eliges tu negocio y tu número; MAI nunca ve tu contraseña.</p>
      </div>
      {notice ? (
        <p role={notice.tone === "fail" ? "alert" : "status"} data-testid="wa-signup-notice" data-tone={notice.tone}
          className={notice.tone === "fail" ? "max-w-prose text-[0.8125rem] font-medium text-foreground" : "max-w-prose text-[0.8125rem] text-muted"}>
          {notice.text}
        </p>
      ) : null}
    </div>
  );
}
