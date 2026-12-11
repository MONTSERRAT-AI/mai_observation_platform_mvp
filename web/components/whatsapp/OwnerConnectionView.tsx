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
 */
import type { ReactNode } from "react";
import Link from "next/link";
import { buttonClass, CARD } from "@/components/ui/controls";
import { MaiMascot } from "@/components/inbox/MaiMascot";
import type { OwnerConnectionDTO, SignupLaunchDTO } from "@worker/connections/types.js";
import { BusinessProfile, QualityRow, SidePanel, StatusLine, supportHref } from "./connectionKit";
import { ConnectWhatsappButton } from "./ConnectWhatsappButton";

const MSG = {
  ready: "Hola, ya compartí mi cuenta de WhatsApp con MAI y agregué un método de pago en Meta. ¿Me ayudan a conectar el número?",
  question: "Hola, tengo una pregunta sobre la conexión de mi WhatsApp con MAI.",
  attention: "Hola, MAI dice que mi WhatsApp requiere atención. ¿Me ayudan a revisarlo?",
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
    title: "Un método de pago en Meta",
    why: "Meta cobra los recordatorios que MAI envía a tus clientes. Puedes agregarlo al terminar.",
  },
] as const;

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

function ConnectionCard({ c, support, inboxHref, timeZone }: { c: OwnerConnectionDTO; support: string | null; inboxHref: string | null; timeZone: string }) {
  return (
    <section className={`${CARD} flex flex-col gap-6 p-5 sm:p-7`} data-testid="wa-owner-card" data-phase={c.phase}>
      <BusinessProfile name={c.verifiedName} phone={c.displayPhone} />

      {c.phase === "setting_up" ? (
        <div className="flex flex-col gap-3">
          <StatusLine tone="muted">En proceso</StatusLine>
          <h2 className="text-[1.0625rem] font-semibold tracking-[-0.01em] text-foreground">Estamos terminando de conectar tu número</h2>
          <p className="max-w-prose text-[0.875rem] text-muted">
            Ya tenemos acceso a tu cuenta de WhatsApp. Falta una prueba de nuestro lado; cuando termine, MAI empieza a atender a tus clientes por este número. No tienes que hacer nada.
          </p>
          <div className="mt-1">
            <ContactButton href={supportHref(support, MSG.question)} primary={false}>Escribir al equipo de MAI</ContactButton>
          </div>
        </div>
      ) : c.phase === "connected" ? (
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <MaiMascot size={36} animated label="MAI" />
            <div className="min-w-0">
              <StatusLine tone="ok">Conectado</StatusLine>
              <h2 className="mt-0.5 text-[1.0625rem] font-semibold tracking-[-0.01em] text-foreground">MAI está atendiendo por este número</h2>
            </div>
          </div>
          <p className="max-w-prose text-[0.875rem] text-muted">MAI responde a tus clientes y les envía los recordatorios de sus citas. Tú ves cada conversación y puedes contestar cuando quieras.</p>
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
          <div className="mt-1 flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
            <ContactButton href={supportHref(support, MSG.attention)} primary>Escribir al equipo de MAI</ContactButton>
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

export function OwnerConnectionView({ clientId, signup = null, connections, support, inboxHref, timeZone }: {
  clientId: string;
  /** saas-ES: non-null only when Embedded Signup is on and this business has no WhatsApp connection. */
  signup?: SignupLaunchDTO | null;
  connections: OwnerConnectionDTO[];
  support: string | null;
  inboxHref: string | null;
  timeZone: string;
}) {
  return (
    <div className="grid items-start gap-[var(--content-pad)] lg:grid-cols-[minmax(0,1fr)_320px]" data-viewer="owner">
      <div className="flex min-w-0 flex-col gap-[var(--content-pad)]">
        {connections.length === 0 ? (
          signup ? <SignupCard clientId={clientId} signup={signup} support={support} /> : <NotConnected support={support} />
        ) : (
          connections.map((c) => <ConnectionCard key={c.id} c={c} support={support} inboxHref={inboxHref} timeZone={timeZone} />)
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
