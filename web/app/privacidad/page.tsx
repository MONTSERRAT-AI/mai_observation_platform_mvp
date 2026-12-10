import type { Metadata, Viewport } from "next";

/**
 * PUBLIC privacy policy /privacidad — no session, no data, no cookies read.
 *
 * Meta requires a reachable privacy policy URL to keep the «MontserratAI Demos» app (Tech
 * Provider, WhatsApp) Live; the old marketing site that hosted it is gone. The page is
 * public in web/middleware.ts (PUBLIC_PREFIXES) and has no app chrome (web/lib/shellChrome.ts).
 *
 * Company facts live in COMPANY so a legal review changes one place. The text describes
 * what the platform actually does; when a provider or a data flow changes, update it here.
 */
const COMPANY = {
  name: "Montserrat AI",
  country: "Colombia",
  contactEmail: "support@montserratai.com.co",
  updated: "10 de diciembre de 2026",
} as const;

export const metadata: Metadata = {
  title: "Política de privacidad · MAI",
  description: `Cómo ${COMPANY.name} trata los datos personales en la plataforma MAI.`,
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#f4f5f7" };

const SHELL = "-m-[var(--content-pad)] flex min-h-[calc(100%_+_var(--content-pad)_*_2)] flex-none flex-col bg-background px-5 py-10 text-foreground lg:py-16";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="m-0 text-[19px] font-semibold leading-tight">{title}</h2>
      <div className="flex flex-col gap-3 text-[15px] leading-[1.6] text-muted">{children}</div>
    </section>
  );
}

function List({ items }: { items: readonly React.ReactNode[] }) {
  return (
    <ul className="m-0 flex list-disc flex-col gap-1.5 pl-5">
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  );
}

export default function PrivacyPolicyPage() {
  const mail = <a className="font-medium text-foreground underline underline-offset-2" href={`mailto:${COMPANY.contactEmail}`}>{COMPANY.contactEmail}</a>;
  return (
    <main lang="es" className={SHELL}>
      <article className="mx-auto flex w-full max-w-[720px] flex-col gap-9">
        <header className="flex flex-col gap-2">
          <p className="m-0 text-[13px] font-medium uppercase tracking-[0.08em] text-muted">MAI · {COMPANY.name}</p>
          <h1 className="m-0 text-[32px] font-semibold leading-[1.1]">Política de privacidad</h1>
          <p className="m-0 text-[14px] text-muted">Última actualización: {COMPANY.updated}</p>
        </header>

        <Section title="1. Quiénes somos">
          <p className="m-0">
            {COMPANY.name} ({COMPANY.country}) opera MAI, una plataforma que ayuda a los negocios a atender a sus clientes por
            WhatsApp y otros canales de mensajería, con un asistente automático, una bandeja de conversaciones, agenda de citas y
            registro de clientes. Esta política explica qué datos personales tratamos, para qué y cuáles son tus derechos.
          </p>
          <p className="m-0">
            Para los datos de los clientes de cada negocio, el negocio es el responsable del tratamiento y {COMPANY.name} actúa
            como encargado: los tratamos por cuenta del negocio y solo para prestarle el servicio.
          </p>
        </Section>

        <Section title="2. Qué datos tratamos">
          <List
            items={[
              <>
                <strong className="text-foreground">Usuarios de los negocios:</strong> nombre, correo electrónico, rol, contraseña
                (guardada cifrada) o inicio de sesión con Google, y registros de acceso.
              </>,
              <>
                <strong className="text-foreground">Clientes de los negocios:</strong> nombre, número de teléfono, los mensajes que
                intercambian con el negocio por WhatsApp, Instagram o Messenger, citas, reseñas y las notas o etiquetas que el
                negocio agregue.
              </>,
              <>
                <strong className="text-foreground">Cuentas de WhatsApp Business:</strong> los identificadores de la cuenta y de los
                números conectados, el estado de la conexión y las plantillas de mensajes, que recibimos de Meta cuando el negocio
                conecta su cuenta.
              </>,
              <>
                <strong className="text-foreground">Datos técnicos:</strong> registros de funcionamiento y de errores necesarios
                para mantener el servicio seguro y estable.
              </>,
            ]}
          />
        </Section>

        <Section title="3. Para qué los usamos">
          <List
            items={[
              "Recibir, mostrar y responder los mensajes de los clientes del negocio, de forma manual o con el asistente automático.",
              "Agendar citas, enviar confirmaciones y recordatorios, y gestionar reseñas.",
              "Mostrar al negocio el historial de cada cliente y métricas de su atención.",
              "Dar soporte, proteger la plataforma contra abusos y cumplir obligaciones legales.",
            ]}
          />
          <p className="m-0">No vendemos datos personales ni los usamos para publicidad.</p>
        </Section>

        <Section title="4. Datos de Meta y WhatsApp">
          <p className="m-0">
            Cuando un negocio conecta su cuenta de WhatsApp Business, usamos los permisos que Meta concede únicamente para
            gestionar esa cuenta en nombre del negocio: enviar y recibir mensajes, administrar sus números y sus plantillas. No
            usamos estos datos para otros fines ni los compartimos con terceros, salvo con los proveedores que necesitamos para
            prestar el servicio. El negocio puede desconectar su cuenta en cualquier momento.
          </p>
        </Section>

        <Section title="5. Con quién los compartimos">
          <p className="m-0">Solo con proveedores que nos ayudan a prestar el servicio, bajo acuerdos de confidencialidad:</p>
          <List
            items={[
              "Meta Platforms (WhatsApp, Instagram y Messenger), para enviar y recibir mensajes.",
              "Railway, para alojar la plataforma y su base de datos.",
              "Cloudflare, para guardar archivos.",
              "OpenAI, para generar las respuestas del asistente automático.",
              "n8n, para ejecutar las automatizaciones de cada negocio.",
              "Resend, para enviar correos de la plataforma.",
              "Google, si el usuario elige iniciar sesión con su cuenta de Google.",
              "Sentry, para detectar errores técnicos.",
            ]}
          />
          <p className="m-0">
            Algunos de estos proveedores están fuera de Colombia, por lo que los datos pueden transferirse a otros países con las
            garantías que exige la ley. También compartiremos datos si una autoridad competente lo exige.
          </p>
        </Section>

        <Section title="6. Cuánto tiempo los guardamos">
          <p className="m-0">
            Mientras el negocio tenga su cuenta activa. Cuando la cuenta termina, o cuando el negocio o el titular lo piden,
            eliminamos o anonimizamos los datos, salvo los que la ley nos obligue a conservar.
          </p>
        </Section>

        <Section title="7. Tus derechos">
          <p className="m-0">
            De acuerdo con la Ley 1581 de 2012 y el Decreto 1377 de 2013, puedes conocer, actualizar, rectificar y pedir que se
            eliminen tus datos, revocar la autorización que diste, pedir prueba de ella y presentar quejas ante la
            Superintendencia de Industria y Comercio.
          </p>
          <p className="m-0">
            Si eres cliente de un negocio que usa MAI, puedes dirigirte al negocio o escribirnos a {mail}. Respondemos las
            consultas en un máximo de 10 días hábiles y los reclamos en un máximo de 15 días hábiles.
          </p>
        </Section>

        <Section title="8. Cómo pedir que eliminemos tus datos">
          <p className="m-0">
            Escríbenos a {mail} con el asunto «Eliminación de datos», indicando tu nombre y el número de teléfono o el correo con
            el que te contactaste. Confirmaremos la eliminación cuando termine. Un negocio también puede desconectar su cuenta de
            WhatsApp desde MAI y pedirnos que eliminemos su información.
          </p>
        </Section>

        <Section title="9. Seguridad">
          <p className="m-0">
            Usamos conexiones cifradas, guardamos cifradas las credenciales de acceso a las cuentas conectadas y limitamos el
            acceso a los datos según el rol de cada usuario. Ningún sistema es infalible; si ocurre un incidente que afecte tus
            datos, te avisaremos según lo exige la ley.
          </p>
        </Section>

        <Section title="10. Menores de edad">
          <p className="m-0">MAI está dirigida a negocios y no recoge a sabiendas datos de menores de edad.</p>
        </Section>

        <Section title="11. Cambios a esta política">
          <p className="m-0">
            Si cambiamos esta política, publicaremos la nueva versión en esta página con su fecha de actualización.
          </p>
        </Section>

        <Section title="12. Contacto">
          <p className="m-0">
            Para cualquier pregunta sobre privacidad: {mail}.
          </p>
        </Section>
      </article>
    </main>
  );
}
