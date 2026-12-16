"use client";

/**
 * saas-2.4 — «Conexión de WhatsApp», the Dueño's view. One status card in plain Spanish with exactly
 * ONE next action per phase, the number as a WhatsApp business profile, quality in three words, and
 * a help panel beside it. The Dueño never sees an internal state, a Meta value, a code, or the words
 * token / WABA / API (the server already words everything: OwnerConnectionDTO).
 *
 * saas-ES: with Embedded Signup switched on (the server sends `signup`), the not-connected card leads
 * with «Conectar WhatsApp» (ConnectWhatsappButton) and keeps «el equipo de MAI lo hace por ti» as the
 * second way. Switched off, the card is the 2.4 one, with the button drawn inactive in the
 * `embedded-signup` slot («Muy pronto podrás conectarlo tú mismo»).
 * An unfinished signup (`signupResume`) shows its card with «Volver a conectar»: choosing the same
 * account and number completes it on the same connection. Once the checks pass, the Dueño sends the
 * test message here and answers «¿Te llegó?» (operator decision 4; MAI staff can do it too).
 * saas-ES follow-up: when Meta blocks the messages the business starts (no payment method, or
 * another notice on the account), the card leads with SendNotice — what happened, what it means for
 * their customers and the steps to fix it — and «Ya lo agregué» re-reads Meta right away.
 */
import { useState, type ReactNode } from "react";
import Link from "next/link";
import { Button, buttonClass, CARD, INPUT } from "@/components/ui/controls";
import { MaiMascot } from "@/components/inbox/MaiMascot";
import type { OwnerConnectionDTO, OwnerSendNotice, SignupLaunchDTO } from "@worker/connections/types.js";
import type { AnsweredBy } from "@worker/assistant/types.js";
import { BusinessProfile, post, QualityRow, SidePanel, StatusLine, supportHref } from "./connectionKit";
import { ConnectWhatsappButton } from "./ConnectWhatsappButton";

const MSG = {
  ready: "Hola, ya compartí mi cuenta de WhatsApp con MAI y agregué un método de pago en Meta. ¿Me ayudan a conectar el número?",
  question: "Hola, tengo una pregunta sobre la conexión de mi WhatsApp con MAI.",
  attention: "Hola, MAI dice que mi WhatsApp requiere atención. ¿Me ayudan a revisarlo?",
  sendBlocked: "Hola, MAI dice que mi WhatsApp no puede iniciar conversaciones. ¿Me ayudan a revisarlo?",
};

function ContactButton({ href, primary, children }: { href: string | null; primary: boolean; children: ReactNode }) {
  if (!href) {
    return <p className="text-[0.8125rem] text-muted" data-testid="wa-contact">Escríbele a tu contacto en el equipo de MAI.</p>;
  }
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" data-testid="wa-contact" className={buttonClass({ variant: primary ? "primary" : "secondary" })}>
      {children}
    </a>
  );
}

const STEPS = [
  {
    title: "Comparte tu cuenta de WhatsApp con MAI",
    how: "En Meta: Configuración del negocio → Cuentas → Cuentas de WhatsApp → Socios → Asignar socio. Usa el identificador de empresa que te dio el equipo de MAI.",
    why: "Así MAI puede responder desde tu número sin que compartas tu contraseña.",
  },
  {
    title: "Ten un método de pago en Meta",
    how: "En el Administrador de WhatsApp: Configuración de pagos → Agregar método de pago.",
    why: "Meta cobra los recordatorios que MAI envía a tus clientes; sin un método de pago, no los entrega.",
  },
] as const;

const SIGNUP_NEEDS = [
  {
    title: "Un número que no esté en WhatsApp",
    why: "Ni en la app de WhatsApp ni en WhatsApp Business. Meta le envía un código para confirmar que es tuyo.",
  },
  {
    title: "Acceso de administrador a tu negocio en Meta",
    why: "Si todavía no tienes un negocio en Meta, la misma ventana te deja crearlo.",
  },
  {
    title: "Una tarjeta para el método de pago",
    why: "Meta cobra los recordatorios que MAI envía a tus clientes, y te pide la tarjeta en la misma ventana.",
  },
] as const;

/** saas-ES follow-up: said right before Meta's window opens, because the window lets the Dueño skip
 *  it — and without it Meta blocks the reminders (the staging sandbox, 2026-12-16). */
export const SIGNUP_PAYMENT_NOTE = {
  title: "Cuando Meta te pida un método de pago, agrégalo ahí mismo",
  text: "No lo omitas: sin un método de pago, WhatsApp no deja enviar los recordatorios de citas a tus clientes.",
} as const;

function SignupCard({ clientId, signup, support }: { clientId: string; signup: SignupLaunchDTO; support: string | null }) {
  return (
    <section className={`${CARD} flex flex-col gap-6 p-5 sm:p-7`} data-testid="wa-owner-card" data-phase="not_connected" data-signup="on">
      <div className="flex items-start gap-4">
        <MaiMascot size={44} label="MAI" />
        <div className="min-w-0">
          <h2 className="text-[1.0625rem] font-semibold tracking-[-0.01em] text-foreground">Conecta tu WhatsApp a MAI</h2>
          <p className="mt-1 max-w-prose text-[0.875rem] text-muted">Hazlo tú mismo en unos minutos, desde la ventana oficial de Meta.</p>
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <p className="text-[0.8125rem] font-semibold text-foreground">Ten a mano</p>
        <ul className="flex flex-col gap-3" data-testid="wa-signup-needs">
          {SIGNUP_NEEDS.map((n) => (
            <li key={n.title} className="flex gap-3">
              <span aria-hidden className="mt-[0.45rem] size-1.5 shrink-0 rounded-full bg-foreground/60" />
              <div className="min-w-0">
                <p className="text-[0.9375rem] font-medium text-foreground">{n.title}</p>
                <p className="mt-0.5 max-w-prose text-[0.8125rem] text-muted">{n.why}</p>
              </div>
            </li>
          ))}
        </ul>
      </div>

      <div className="flex gap-3 rounded-sch-control border border-line px-4 py-3" data-testid="wa-signup-payment-note">
        <span aria-hidden className="mt-[0.4rem] size-2 shrink-0 rounded-full bg-warn" />
        <div className="min-w-0">
          <p className="text-[0.875rem] font-semibold text-foreground">{SIGNUP_PAYMENT_NOTE.title}</p>
          <p className="mt-0.5 max-w-prose text-[0.8125rem] text-muted">{SIGNUP_PAYMENT_NOTE.text}</p>
        </div>
      </div>

      <div data-slot="embedded-signup">
        <ConnectWhatsappButton clientId={clientId} launch={signup} />
      </div>

      <div className="flex flex-col gap-2 border-t border-line pt-5 sm:flex-row sm:items-center sm:gap-4">
        <p className="text-[0.8125rem] text-muted">¿Prefieres que lo haga el equipo de MAI?</p>
        <ContactButton href={supportHref(support, MSG.question)} primary={false}>Escribir al equipo de MAI</ContactButton>
      </div>
    </section>
  );
}

function NotConnected({ support }: { support: string | null }) {
  return (
    <section className={`${CARD} flex flex-col gap-6 p-5 sm:p-7`} data-testid="wa-owner-card" data-phase="not_connected">
      <div className="flex items-start gap-4">
        <MaiMascot size={44} label="MAI" />
        <div className="min-w-0">
          <h2 className="text-[1.0625rem] font-semibold tracking-[-0.01em] text-foreground">Conecta tu WhatsApp a MAI</h2>
          <p className="mt-1 max-w-prose text-[0.875rem] text-muted">Haz estos dos pasos en Meta. Después, el equipo de MAI conecta tu número y lo prueba por ti.</p>
        </div>
      </div>

      <ol className="flex flex-col gap-5" data-testid="wa-owner-checklist">
        {STEPS.map((s, i) => (
          <li key={s.title} className="flex gap-3.5">
            <span aria-hidden className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-line-strong text-[0.8125rem] font-semibold text-foreground">
              {i + 1}
            </span>
            <div className="min-w-0 pt-0.5">
              <p className="text-[0.9375rem] font-semibold text-foreground">{s.title}</p>
              <p className="mt-1 max-w-prose text-[0.8125rem] text-foreground/80">{s.how}</p>
              <p className="mt-1 max-w-prose text-[0.8125rem] text-muted">{s.why}</p>
            </div>
          </li>
        ))}
      </ol>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
        <ContactButton href={supportHref(support, MSG.ready)} primary>Avisar al equipo de MAI</ContactButton>
        <p className="text-[0.8125rem] text-muted">Avísanos cuando termines los dos pasos.</p>
      </div>

      <div className="flex flex-col gap-2 border-t border-line pt-5 sm:flex-row sm:items-center sm:gap-4" data-slot="embedded-signup">
        <button type="button" disabled aria-describedby="wa-signup-soon" className={buttonClass({ variant: "secondary" })}>
          Conectar WhatsApp
        </button>
        <p id="wa-signup-soon" className="text-[0.8125rem] text-muted">Muy pronto podrás conectarlo tú mismo, sin pasos en Meta.</p>
      </div>
    </section>
  );
}

/** Meta blocks what the business starts: what happened, what it means, and the steps. */
function SendNotice({ clientId, c, notice, support, onChange }: {
  clientId: string; c: OwnerConnectionDTO; notice: OwnerSendNotice; support: string | null; onChange: (c: OwnerConnectionDTO) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  async function recheck() {
    setBusy(true); setMessage(null);
    const r = await post(`/api/whatsapp-connection/${clientId}/send-capacity`, { account_id: c.id });
    setBusy(false);
    setMessage(String(r.data.reason ?? r.data.error ?? "No se pudo revisar."));
    if (r.ok && r.data.connection) onChange(r.data.connection as OwnerConnectionDTO);
  }
  return (
    <div className="flex flex-col gap-3 rounded-sch-control border border-line px-4 py-4 sm:px-5" role="status" data-testid="wa-owner-send-notice" data-kind={notice.kind}>
      <StatusLine tone="warn">Aviso de Meta</StatusLine>
      <h2 className="text-[1.0625rem] font-semibold tracking-[-0.01em] text-foreground">{notice.title}</h2>
      <p className="max-w-prose text-[0.875rem] text-foreground/80">{notice.what}</p>
      <ol className="flex flex-col gap-2.5" data-testid="wa-owner-send-steps">
        {notice.steps.map((step, i) => (
          <li key={step} className="flex gap-3">
            <span aria-hidden className="inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-line-strong text-[0.75rem] font-semibold text-foreground">{i + 1}</span>
            <p className="max-w-prose pt-0.5 text-[0.8125rem] text-foreground/80">{step}</p>
          </li>
        ))}
      </ol>
      <p className="max-w-prose text-[0.8125rem] text-muted">{notice.impact}</p>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
        {notice.selfService ? (
          <Button variant="primary" onClick={() => void recheck()} loading={busy} disabled={busy} data-testid="wa-owner-send-recheck">Ya lo agregué</Button>
        ) : null}
        <ContactButton href={supportHref(support, MSG.sendBlocked)} primary={!notice.selfService}>Escribir al equipo de MAI</ContactButton>
      </div>
      {message ? <p role="status" data-testid="wa-owner-send-message" className="max-w-prose text-[0.8125rem] font-medium text-foreground">{message}</p> : null}
    </div>
  );
}

/**
 * saas-ES — the Dueño reads what really happens with their customers' messages: a bot answers
 * («bot»), or nobody does and their team answers from the Inbox («team», e.g. a business without n8n
 * and without MAI's engine). Found in staging (2026-12-16): «MAI responde a tus clientes» was shown
 * to a business with no bot at all.
 */
export const OWNER_ANSWER_COPY: Record<AnsweredBy, { connectedTitle: string; connectedText: string; settingUpText: string }> = {
  bot: {
    connectedTitle: "MAI está atendiendo por este número",
    connectedText: "MAI responde a tus clientes y les envía los recordatorios de sus citas. Tú ves cada conversación y puedes contestar cuando quieras.",
    settingUpText: "Ya tenemos acceso a tu cuenta de WhatsApp. Falta una prueba de nuestro lado; cuando termine, MAI empieza a atender a tus clientes por este número. No tienes que hacer nada.",
  },
  team: {
    connectedTitle: "Tu equipo responde desde el Inbox",
    connectedText: "Los mensajes de tus clientes llegan al Inbox de MAI y tu equipo los contesta desde ahí. Nadie contesta automáticamente.",
    settingUpText: "Ya tenemos acceso a tu cuenta de WhatsApp. Falta una prueba de nuestro lado; cuando termine, los mensajes de tus clientes llegan al Inbox de MAI. No tienes que hacer nada.",
  },
};

export const OWNER_TEST_UI = {
  title: "Último paso: envíate un mensaje de prueba",
  how: "Escribe el número de tu celular personal (con el indicativo del país). MAI le envía un mensaje desde el WhatsApp de tu negocio.",
  tip: "Si no te llega, escríbele «hola» al WhatsApp de tu negocio desde ese celular y vuelve a probar.",
  invalid: "Escribe el número con el indicativo del país, solo números (por ejemplo 573001234567).",
  ask: "¿Te llegó el mensaje de prueba?",
  readyTitle: "Tu número ya puede enviar mensajes desde MAI",
  readyText: "El equipo de MAI activa la atención de tus clientes por este número y te avisa. No tienes que hacer nada más.",
} as const;

function OwnerTestSend({ clientId, c, onChange }: { clientId: string; c: OwnerConnectionDTO; onChange: (c: OwnerConnectionDTO) => void }) {
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState<"send" | "confirm" | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "info" | "fail"; text: string } | null>(null);

  async function send() {
    const digits = to.replace(/[\s()+.-]/g, "");
    if (!/^[1-9]\d{7,14}$/.test(digits)) { setMessage({ tone: "fail", text: OWNER_TEST_UI.invalid }); return; }
    setBusy("send"); setMessage(null);
    const r = await post(`/api/whatsapp-connection/${clientId}/test-send`, { account_id: c.id, to: digits });
    setBusy(null);
    if (r.ok && r.data.connection) onChange(r.data.connection as OwnerConnectionDTO);
    if (r.ok && r.data.outcome === "accepted" && typeof r.data.log_id === "string") {
      // The question itself is the next step; no notice repeating it.
      setPending(r.data.log_id);
      setMessage(null);
      return;
    }
    // Nothing was sent: the next step is the Dueño's «hola» (said before a test that could only fail).
    if (r.ok && r.data.outcome === "needs_hello") { setMessage({ tone: "info", text: String(r.data.reason) }); return; }
    setMessage({ tone: "fail", text: String(r.data.reason ?? r.data.error ?? "No se pudo enviar la prueba.") });
  }
  async function confirm(received: boolean) {
    if (!pending) return;
    setBusy("confirm");
    const r = await post(`/api/whatsapp-connection/${clientId}/test-send/confirm`, { account_id: c.id, log_id: pending, received });
    setBusy(null);
    setPending(null);
    if (r.ok && r.data.connection) onChange(r.data.connection as OwnerConnectionDTO);
    // The server words the outcome (Meta's own reason when it already said the test was not delivered).
    const arrived = r.ok && (r.data.connection as OwnerConnectionDTO | undefined)?.nextStep !== "test_send";
    setMessage(r.ok
      ? { tone: arrived ? "info" : "fail", text: String(r.data.reason ?? (received ? "Listo: tu WhatsApp ya puede enviar mensajes desde MAI." : OWNER_TEST_UI.tip)) }
      : { tone: "fail", text: String(r.data.error ?? "No se pudo guardar.") });
  }

  return (
    <div className="flex flex-col gap-3" data-testid="wa-owner-test">
      <StatusLine tone="muted">Falta un paso</StatusLine>
      <h2 className="text-[1.0625rem] font-semibold tracking-[-0.01em] text-foreground">{OWNER_TEST_UI.title}</h2>
      <p className="max-w-prose text-[0.875rem] text-muted">{OWNER_TEST_UI.how}</p>
      {pending ? (
        <div className="flex flex-col gap-2" data-testid="wa-owner-confirm">
          <p className="text-[0.9375rem] font-medium text-foreground">{OWNER_TEST_UI.ask}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" onClick={() => void confirm(true)} loading={busy === "confirm"} disabled={busy !== null}>Sí, me llegó</Button>
            <Button variant="secondary" onClick={() => void confirm(false)} disabled={busy !== null}>No me llegó</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <label className="sr-only" htmlFor={`wa-owner-test-${c.id}`}>Número de tu celular</label>
          <input id={`wa-owner-test-${c.id}`} inputMode="tel" autoComplete="tel" placeholder="573001234567" value={to}
            onChange={(e) => setTo(e.target.value)} className={`${INPUT} sm:max-w-[16rem]`} data-testid="wa-owner-test-to" />
          <Button variant="primary" onClick={() => void send()} loading={busy === "send"} disabled={busy !== null} data-testid="wa-owner-test-send">Enviar prueba</Button>
        </div>
      )}
      {message ? (
        <p role={message.tone === "fail" ? "alert" : "status"} data-testid="wa-owner-test-notice" data-tone={message.tone}
          className={message.tone === "fail" ? "max-w-prose text-[0.8125rem] font-medium text-foreground" : "max-w-prose text-[0.8125rem] text-muted"}>
          {message.text}
        </p>
      ) : null}
    </div>
  );
}

function ConnectionCard({ clientId, c: initial, support, inboxHref, timeZone, resume, answeredBy }: {
  clientId: string; c: OwnerConnectionDTO; support: string | null; inboxHref: string | null; timeZone: string; answeredBy: AnsweredBy;
  /** saas-ES: this business has an unfinished signup — offer to finish it from this card. */
  resume: SignupLaunchDTO | null;
}) {
  const [c, setC] = useState(initial);
  const retry = resume && c.phase !== "connected" && c.nextStep === null ? (
    <div className="mt-1" data-slot="embedded-signup" data-testid="wa-signup-resume">
      <ConnectWhatsappButton clientId={clientId} launch={resume} label="Volver a conectar" />
    </div>
  ) : null;
  return (
    <section className={`${CARD} flex flex-col gap-6 p-5 sm:p-7`} data-testid="wa-owner-card" data-phase={c.phase}>
      <BusinessProfile name={c.verifiedName} phone={c.displayPhone} />

      {c.sendNotice ? <SendNotice clientId={clientId} c={c} notice={c.sendNotice} support={support} onChange={setC} /> : null}

      {c.phase === "setting_up" && c.nextStep === "test_send" ? (
        <OwnerTestSend clientId={clientId} c={c} onChange={setC} />
      ) : c.phase === "setting_up" && c.nextStep === "mai_activation" ? (
        <div className="flex flex-col gap-3" data-testid="wa-owner-ready">
          <StatusLine tone="ok">Lista para enviar</StatusLine>
          <h2 className="text-[1.0625rem] font-semibold tracking-[-0.01em] text-foreground">{OWNER_TEST_UI.readyTitle}</h2>
          <p className="max-w-prose text-[0.875rem] text-muted">{OWNER_TEST_UI.readyText}</p>
        </div>
      ) : c.phase === "setting_up" ? (
        <div className="flex flex-col gap-3">
          <StatusLine tone="muted">En proceso</StatusLine>
          <h2 className="text-[1.0625rem] font-semibold tracking-[-0.01em] text-foreground">Estamos terminando de conectar tu número</h2>
          <p className="max-w-prose text-[0.875rem] text-muted">{OWNER_ANSWER_COPY[answeredBy].settingUpText}</p>
          {retry}
          <div className="mt-1">
            <ContactButton href={supportHref(support, MSG.question)} primary={false}>Escribir al equipo de MAI</ContactButton>
          </div>
        </div>
      ) : c.phase === "connected" ? (
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-3">
            {answeredBy === "bot" ? <MaiMascot size={36} animated label="MAI" /> : null}
            <div className="min-w-0">
              <StatusLine tone="ok">Conectado</StatusLine>
              <h2 className="mt-0.5 text-[1.0625rem] font-semibold tracking-[-0.01em] text-foreground" data-testid="wa-owner-answers" data-answered-by={answeredBy}>{OWNER_ANSWER_COPY[answeredBy].connectedTitle}</h2>
            </div>
          </div>
          <p className="max-w-prose text-[0.875rem] text-muted">{OWNER_ANSWER_COPY[answeredBy].connectedText}</p>
          {inboxHref ? (
            <div className="mt-1">
              <Link href={inboxHref} className={buttonClass({ variant: "primary" })}>Ver conversaciones</Link>
            </div>
          ) : null}
        </div>
      ) : c.attention ? (
        <div className="flex flex-col gap-3" role="status">
          <StatusLine tone="fail">Requiere atención</StatusLine>
          <h2 className="text-[1.0625rem] font-semibold tracking-[-0.01em] text-foreground">{c.attention.title}</h2>
          <p className="max-w-prose text-[0.875rem] text-foreground/80">{c.attention.what}</p>
          <p className="max-w-prose text-[0.875rem] font-medium text-foreground">{c.attention.impact}</p>
          {retry}
          <div className="mt-1 flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
            <ContactButton href={supportHref(support, MSG.attention)} primary={!retry}>Escribir al equipo de MAI</ContactButton>
            <p className="text-[0.8125rem] text-muted">Te ayudamos a volver a conectarlo.</p>
          </div>
        </div>
      ) : null}

      <div className="border-t border-line pt-5">
        <QualityRow quality={c.quality} checkedAt={c.healthCheckedAt} timeZone={timeZone} />
      </div>
    </section>
  );
}

const HELP = [
  {
    q: "¿Puedo seguir usando el número en mi celular?",
    a: "No en la app de WhatsApp. Un número conectado a MAI se atiende desde MAI: ahí ves cada conversación y puedes responder tú.",
  },
  {
    q: "¿Cuánto cobra Meta?",
    a: "Responder a un cliente que te escribió es gratis. Meta cobra los mensajes que inicia el negocio, como los recordatorios, al método de pago de tu cuenta.",
  },
  {
    q: "¿Mis clientes notan el cambio?",
    a: "No. Te siguen escribiendo al mismo número, con el mismo nombre de tu negocio.",
  },
  {
    q: "¿Quién ve esta página?",
    a: "Solo el dueño del negocio y el equipo de MAI.",
  },
] as const;

export function OwnerConnectionView({ clientId, signup = null, signupResume = false, connections, support, inboxHref, timeZone, answeredBy = "bot" }: {
  clientId: string;
  /** saas-ES: non-null only when Embedded Signup is on and this business has no WhatsApp connection
   *  (or, with `signupResume`, an unfinished signup). */
  signup?: SignupLaunchDTO | null;
  signupResume?: boolean;
  connections: OwnerConnectionDTO[];
  support: string | null;
  inboxHref: string | null;
  timeZone: string;
  /** saas-ES — who answers the customers (the page reads it on the server). */
  answeredBy?: AnsweredBy;
}) {
  return (
    <div className="grid items-start gap-[var(--content-pad)] lg:grid-cols-[minmax(0,1fr)_320px]" data-viewer="owner">
      <div className="flex min-w-0 flex-col gap-[var(--content-pad)]">
        {connections.length === 0 ? (
          signup ? <SignupCard clientId={clientId} signup={signup} support={support} /> : <NotConnected support={support} />
        ) : (
          connections.map((c) => <ConnectionCard key={c.id} clientId={clientId} c={c} support={support} inboxHref={inboxHref} timeZone={timeZone} resume={signupResume ? signup : null} answeredBy={answeredBy} />)
        )}
      </div>
      <SidePanel title="Preguntas frecuentes" testId="wa-owner-help">
        <dl className="flex flex-col gap-4">
          {HELP.map((h) => (
            <div key={h.q}>
              <dt className="text-[0.8125rem] font-semibold text-foreground">{h.q}</dt>
              <dd className="mt-1 text-[0.8125rem] text-muted">{h.a}</dd>
            </div>
          ))}
        </dl>
      </SidePanel>
    </div>
  );
}
