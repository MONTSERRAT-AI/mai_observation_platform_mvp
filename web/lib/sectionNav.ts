import type { AssistantMode } from "@worker/assistant/mode.js";
/**
 * THE client navigation model behind the sidebar (proposal "Mismo sidebar, tres bloques",
 * approved 2026-10-20). PURE — no next/*, no DB — so the rail and its tests share ONE
 * definition of what each person sees.
 *
 *   Trabajo diario  Inbox (Conversaciones, Canales, Plantillas)
 *                   Clientes (Contactos, Pipeline)
 *                   Agenda (Calendario, Profesionales, Horarios y ausencias)
 *   Gestión         Catálogo (Servicios, Productos, Promociones)
 *                   Marketing (Página de reservas, Reseñas, Campañas)
 *                   Resultados (Valor de la automatización, Ocupación, Ventas,
 *                   Costos — the AI spend of THIS business)
 *   Bottom          Herramientas (Reuniones, Actividad de automatizaciones, Envíos a otras
 *                   apps) · Ajustes (Sedes, Reglas de reserva, Métodos de pago, Campos
 *                   personalizados, Usuarios y permisos, Integraciones)
 *   Agency          Administración de MAI (Módulos del negocio; Costos globales is added by
 *                   the rail, it is tenant-wide) — agency only.
 * (Reorganised 2026-11-19 for non-technical owners and staff; every URL is unchanged.)
 *
 * A section with ONE visible page is a direct link (recepción sees «Productos», never a
 * «Catálogo» with one child); a section with none is not rendered. There is no second
 * navigation on the page: the sidebar is the only menu.
 *
 * THIS IS NOT THE GATE. Visibility mirrors each page's server check so nobody is shown a
 * link that 404s, but every page still enforces its own gate (requireClientModulePage +
 * the page's permission). Every page reads the PERMISSION its gate checks
 * (web/lib/permissions/catalog.ts), never a role name — so a custom role sees exactly the
 * pages it was given:
 *   p(key)     — the login holds `key` on THIS client (a member: only its own client)
 *   sched(key) — p(key) + the scheduling module + not the default client
 *   agency     — agency only, never on the default client       (Módulos)
 */

export type SectionId = "inbox" | "contacts" | "agenda" | "catalog" | "presence" | "results" | "tools" | "settings" | "agency";
export type PageId =
  | "inbox"
  | "inbox-channels"
  | "inbox-templates"
  | "contacts"
  | "pipeline"
  | "calendar"
  | "occupancy"
  | "sales"
  | "my-day"
  | "performance"
  | "team"
  | "hours"
  | "services"
  | "products"
  | "promotions"
  | "booking-page"
  | "reviews"
  | "campaigns"
  | "value"
  | "payment-methods"
  | "sites"
  | "rules"
  | "fields"
  | "users"
  | "workflows"
  | "assistant-turns"
  | "ai-costs"
  | "meetings"
  | "webhooks"
  | "integrations"
  | "whatsapp"
  | "modules";

export interface NavContext {
  clientId: string;
  /** Enabled module keys of THIS client (none for the default client). */
  modules: readonly string[];
  /** owner/admin of the tenant (memberClientId === null). */
  isAgency: boolean;
  /** The login's permission keys (web/lib/permissions/catalog.ts) — on memberClientId for
   *  a member, on every client for the agency. The rail never reads a role's name. */
  permissions: readonly string[];
  /** A professional login (bound to one staff resource): only its own agenda. */
  staffBound: boolean;
  /** The member's own client (null for the agency). */
  memberClientId: string | null;
  /** The tenant's default/"Unassigned" client id, when known. */
  defaultClientId: string | null;
  /** The workflow scope for the Automatizaciones pages ("all" = every workflow). */
  workflowScope?: string | "all";
  /** The base Meta variables are set on this server (readMetaBaseConfiguration). Until they are,
   *  a business's Dueño does not see «Conexión de WhatsApp» (MAI staff still do). */
  metaConfigured?: boolean;
  /** saas-C1: false = this business has no n8n workflow, so «Actividad de automatizaciones» has
   *  nothing to show and is hidden. Absent = it has (today's behavior). */
  hasWorkflows?: boolean;
  /** saas-5a: who answers this business's WhatsApp (the assistant switch). Absent = n8n. */
  assistantMode?: AssistantMode;
  /** saas-5a: the engine has turns for this business (its history stays reachable after going back to n8n). */
  hasAssistantTurns?: boolean;
}

export interface NavPage {
  id: PageId;
  label: string;
  href: string;
  /** Former or everyday names the rail search also matches («Equipo» → Profesionales). */
  aliases?: readonly string[];
}
export interface NavSection {
  id: SectionId;
  /** The rail label: the section's name, or the page's when it is the only one left. */
  label: string;
  /** 1 = Trabajo diario, 2 = Gestión, 3 = the bottom (Herramientas, Ajustes); 4 = agency. */
  block: 1 | 2 | 3 | 4;
  /** Where the section's own row goes: its lone page, or (a group with a home) that home. */
  href: string;
  pages: NavPage[];
  /** `group` = 2+ pages that unfold under the row; `link` = a direct link (one page). */
  kind: "group" | "link";
  /** Former names of the SECTION itself, for the rail search. */
  aliases: readonly string[];
  /** A group whose row ALSO navigates (Agenda → Calendario); its chevron unfolds it. */
  homeHref: string | null;
}

const SECTION_LABEL: Record<SectionId, string> = {
  inbox: "Inbox",
  contacts: "Clientes",
  agenda: "Agenda",
  catalog: "Catálogo",
  presence: "Marketing",
  results: "Resultados",
  tools: "Herramientas",
  settings: "Ajustes",
  agency: "Administración de MAI",
};
/** The names these sections had before, so the rail search still finds them. */
const SECTION_ALIASES: Partial<Record<SectionId, readonly string[]>> = {
  contacts: ["Contactos", "Clientes"],
  presence: ["Presencia y marketing"],
  results: ["Dashboard", "Reportes", "Informes"],
  tools: ["Automatizaciones"],
  settings: ["Configuración"],
  agency: ["Agencia", "Módulos"],
};
const BLOCK: Record<SectionId, NavSection["block"]> = {
  inbox: 1, contacts: 1, agenda: 1, catalog: 2, presence: 2, results: 2, tools: 3, settings: 3, agency: 4,
};
/** The page a section is named after: when it is the only visible one, the rail keeps
 *  the section's name («Inbox», «Agenda»); any other lone page lends its own
 *  («Contactos», «Valor de la automatización»), so a lone link never says more than it opens. */
const HOME_PAGE: Partial<Record<SectionId, PageId>> = {
  inbox: "inbox", agenda: "calendar",
};
/** Groups whose row is ALSO a link to that page (pressing «Agenda» opens the calendar). */
const ROW_NAVIGATES: Partial<Record<SectionId, PageId>> = { agenda: "calendar" };

export function workflowScopeHrefs(clientId: string, scope: string | "all" = "all") {
  const c = `/clients/${clientId}/workflows`;
  return { executions: scope === "all" ? c : `${c}/${encodeURIComponent(scope)}/executions` };
}

export function buildSections(ctx: NavContext): NavSection[] {
  const { clientId, modules, isAgency, permissions, staffBound, memberClientId, defaultClientId, metaConfigured = false } = ctx;
  const c = (p: string) => `/clients/${clientId}${p}`;
  const has = (m: string) => modules.includes(m);
  const forOwnClient = isAgency || (memberClientId !== null && clientId === memberClientId);
  const isDefault = defaultClientId !== null && clientId === defaultClientId;
  /** May this login use `key` on the client in view? (A member, only on its own.) */
  const p = (key: string) => forOwnClient && permissions.includes(key);

  // A PROFESSIONAL login: «Mi día» (fase-4b, their home — today; «Mi rendimiento», the month, is one
  // tap away from it and marks the same item) and their own agenda.
  if (staffBound) {
    if (!(forOwnClient && has("scheduling") && p("agenda.view"))) return [];
    const performance: NavSection[] = p("performance.own")
      ? [{
          id: "results",
          label: "Mi día",
          block: 1,
          href: c("/scheduling/mi-dia"),
          kind: "link",
          aliases: ["Hoy", "Mi rendimiento", "Rendimiento", "Lo que cobré"],
          homeHref: null,
          pages: [
            { id: "my-day", label: "Mi día", href: c("/scheduling/mi-dia") },
            { id: "performance", label: "Mi rendimiento", href: c("/scheduling/rendimiento") },
          ],
        }]
      : [];
    return [
      ...performance,
      {
          id: "agenda",
          label: "Agenda",
          block: 1,
          href: c("/scheduling/agenda"),
          kind: "group",
          aliases: [],
          homeHref: c("/scheduling/agenda"),
          pages: [
            { id: "calendar", label: "Mi agenda", href: c("/scheduling/agenda") },
            // JP-8: a professional reaches their OWN occupancy (the loader shows only their row).
            { id: "occupancy", label: "Mi ocupación", href: c("/scheduling/ocupacion") },
            // PHASE 4 §3: their OWN services (the loader returns only their rows, no money).
            { id: "sales", label: "Mi actividad", href: c("/scheduling/ventas"), aliases: ["Lo que hago"] },
          ],
        },
    ];
  }

  // A scheduling settings page exists only with the module on, never on the default client.
  const sched = (key: string) => p(key) && has("scheduling") && !isDefault;
  const wf = workflowScopeHrefs(clientId, ctx.workflowScope ?? "all");

  const pages: Record<SectionId, Array<NavPage | false>> = {
    // Each page is shown exactly when its own server gate would admit the login: the
    // module (when it has one) + the permission that page checks.
    inbox: [
      p("inbox.view") && has("inbox") && { id: "inbox", label: "Conversaciones", href: c("/inbox") },
      // Read-only views over the business's WhatsApp connection and its templates (restored so the
      // Inbox matches the Meta App Review instructions). Connecting stays in Ajustes.
      p("inbox.view") && has("inbox") && { id: "inbox-channels", label: "Canales", href: c("/inbox/canales") },
      p("inbox.view") && has("inbox") && { id: "inbox-templates", label: "Plantillas", href: c("/inbox/plantillas") },
    ],
    contacts: [
      p("contacts.view") && has("crm") && { id: "contacts", label: "Contactos", href: c("/contacts") },
      p("pipeline.view") && has("crm") && { id: "pipeline", label: "Pipeline", href: c("/pipeline") },
    ],
    agenda: [
      p("agenda.view") && has("scheduling") && { id: "calendar", label: "Calendario", href: c("/scheduling/agenda"), aliases: ["Agenda", "Citas"] },
      // The people who attend appointments (not the logins of MAI: those are «Usuarios y permisos»).
      sched("team.manage") && { id: "team", label: "Profesionales", href: c("/scheduling/staff"), aliases: ["Equipo", "Personal"] },
      sched("hours.manage") && { id: "hours", label: "Horarios y ausencias", href: c("/scheduling/hours"), aliases: ["Disponibilidad"] },
    ],
    catalog: [
      sched("services.manage") && { id: "services", label: "Servicios", href: c("/scheduling/services") },
      p("products.view") && has("catalog") && { id: "products", label: "Productos", href: c("/catalog") },
      sched("promotions.manage") && { id: "promotions", label: "Promociones", href: c("/scheduling/promotions") },
    ],
    presence: [
      sched("booking_page.manage") && { id: "booking-page", label: "Página de reservas", href: c("/scheduling/booking-page") },
      sched("reviews.moderate") && { id: "reviews", label: "Reseñas", href: c("/scheduling/reviews") },
      p("campaigns.view") && has("campaigns") && { id: "campaigns", label: "Campañas", href: c("/campaigns"), aliases: ["Resultados de campañas", "Anuncios"] },
    ],
    // Reports, grouped only: each screen keeps its own dates, filters and definitions.
    results: [
      // Its real scope: what the automation is worth — not a summary of the whole business.
      p("analytics.view") && { id: "value", label: "Valor de la automatización", href: c("/analytics"), aliases: ["Dashboard de valor"] },
      p("agenda.view") && has("scheduling") && !isDefault && { id: "occupancy", label: "Ocupación", href: c("/scheduling/ocupacion") },
      p("agenda.view") && has("scheduling") && !isDefault && { id: "sales", label: "Ventas", href: c("/scheduling/ventas"), aliases: ["Qué se vende"] },
      // fase-4: every professional's numbers + the team comparison (web/lib/performanceAccess.ts).
      p("analytics.view") && has("scheduling") && !isDefault && { id: "performance", label: "Rendimiento por profesional", href: c("/scheduling/rendimiento"), aliases: ["Rendimiento", "Profesionales", "Equipo"] },
      // What THIS business's bots spend in AI (same gate as the value dashboard). The
      // cross-business view is «Costos globales», agency only.
      p("analytics.view") && !isDefault && { id: "ai-costs", label: "Costos", href: c("/costos-ia"), aliases: ["Costos de IA", "IA"] },
    ],
    tools: [
      p("meetings.view") && has("meetings") && { id: "meetings", label: "Reuniones", href: c("/reuniones") },
      // Workflows = the scope's executions (the production rail item, list + per-workflow
      // pages); there is no separate all-workflows execution screen to duplicate it with.
      // saas-5a: the engine's own turn log, MAI staff only (mirrors resolveTurnsAccess), for a business
      // the engine serves («sombra» / «mai») or has served (its turns stay readable).
      isAgency && !isDefault && (ctx.assistantMode === "shadow" || ctx.assistantMode === "mai" || ctx.hasAssistantTurns === true)
        && { id: "assistant-turns", label: "Turnos del asistente", href: c("/asistente/turnos"), aliases: ["Turnos", "Asistente", "Ejecuciones del asistente"] },
      // With MAI answering, n8n's executions stay as history under their one name (UI audit: one name
      // for the workflows module in rail, H1, breadcrumb and tab).
      p("automations.view") && { id: "workflows", label: "Actividad de automatizaciones", href: wf.executions, aliases: ["Flujos", "Automatizaciones", "Ejecuciones"] },
      // Outbound webhooks (hooks-2): mirrors resolveOutboundAccess (web/lib/outboundApi.ts) exactly —
      // the owner-only key, never the default client, no module. The label is PAGE_LABEL
      // (web/lib/outbound/labels.ts), inlined to keep this module dependency-free; a test pins it.
      p("automations.outbound.manage") && !isDefault && { id: "webhooks", label: "Envíos a otras apps", href: c("/webhooks"), aliases: ["Webhooks"] },
    ],
    settings: [
      sched("settings.sites") && { id: "sites", label: "Sedes", href: c("/scheduling/sites") },
      sched("settings.rules") && { id: "rules", label: "Reglas de reserva", href: c("/scheduling/rules") },
      sched("payments.settings") && { id: "payment-methods", label: "Métodos de pago", href: c("/scheduling/payment-methods") },
      p("contacts.fields") && has("crm") && { id: "fields", label: "Campos personalizados", href: c("/contacts/fields") },
      p("access.users.view") && { id: "users", label: "Usuarios y permisos", href: c("/team"), aliases: ["Usuarios y accesos", "Accesos", "Roles"] },
      // WA-1: the read-only WhatsApp (Meta) template connection — same gate as «Envíos a otras apps»
      // (resolveOutboundAccess: the owner-only key, never the default client, no module).
      p("automations.outbound.manage") && !isDefault && { id: "integrations", label: "Integraciones", href: c("/integraciones"), aliases: ["WhatsApp (Meta)", "Conexiones"] },
      // saas-2.4: the client's WhatsApp connection — mirrors resolveWhatsappConnectionAccess
      // (web/lib/whatsappConnectionAccess.ts): the owner-only key (Dueño + agency), never the default
      // client, no module. The manual form inside is MAI staff only. Hidden from the Dueño while this
      // server has no Meta configuration: today the page would tell a business already connected
      // through n8n (Gallery) that it is not connected.
      p("inbox.channels.manage") && !isDefault && (isAgency || metaConfigured) && { id: "whatsapp", label: "Conexión de WhatsApp", href: c("/whatsapp"), aliases: ["WhatsApp", "Número de WhatsApp"] },
    ],
    agency: [isAgency && !isDefault && { id: "modules", label: "Módulos del negocio", href: c("/modules"), aliases: ["Módulos"] }],
  };

  return (Object.keys(pages) as SectionId[])
    .map((id) => {
      // saas-C1: a business without n8n workflows has no «Actividad de automatizaciones» to show
      // (the page itself redirects to the business's landing).
      const visible = pages[id]
        .filter((p): p is NavPage => Boolean(p))
        .filter((p) => !(p.id === "workflows" && ctx.hasWorkflows === false));
      if (visible.length === 0) return null;
      const lone = visible.length === 1 ? visible[0] : null;
      const label = lone && lone.id !== HOME_PAGE[id] ? lone.label : SECTION_LABEL[id];
      const home = ROW_NAVIGATES[id] ? visible.find((p) => p.id === ROW_NAVIGATES[id]) ?? null : null;
      return {
        id,
        label,
        block: BLOCK[id],
        href: (home ?? visible[0]).href,
        pages: visible,
        kind: lone ? "link" : "group",
        aliases: SECTION_ALIASES[id] ?? [],
        homeHref: !lone && home ? home.href : null,
      } satisfies NavSection;
    })
    .filter((s): s is NavSection => s !== null);
}

/**
 * Which section/page a pathname belongs to — so the rail marks the section and the tabs
 * mark the page even when the person arrived through a direct link. First match wins.
 */
const ROUTES: Array<{ re: RegExp; section: SectionId; page: PageId }> = [
  { re: /^\/inbox\/canales(?:\/|$)/, section: "inbox", page: "inbox-channels" },
  { re: /^\/inbox\/plantillas(?:\/|$)/, section: "inbox", page: "inbox-templates" },
  { re: /^\/inbox(?:\/|$)/, section: "inbox", page: "inbox" },
  { re: /^\/contacts\/fields(?:\/|$)/, section: "settings", page: "fields" },
  { re: /^\/pipeline(?:\/|$)/, section: "contacts", page: "pipeline" },
  { re: /^\/contacts(?:\/|$)/, section: "contacts", page: "contacts" },
  { re: /^\/scheduling\/ocupacion(?:\/|$)/, section: "results", page: "occupancy" },
  { re: /^\/scheduling\/ventas(?:\/|$)/, section: "results", page: "sales" },
  { re: /^\/scheduling\/rendimiento(?:\/|$)/, section: "results", page: "performance" },
  { re: /^\/scheduling\/mi-dia(?:\/|$)/, section: "results", page: "my-day" },
  { re: /^\/scheduling\/agenda(?:\/|$)/, section: "agenda", page: "calendar" },
  { re: /^\/scheduling\/staff(?:\/|$)/, section: "agenda", page: "team" },
  { re: /^\/scheduling\/(?:hours|exceptions|availability)(?:\/|$)/, section: "agenda", page: "hours" },
  { re: /^\/scheduling\/services(?:\/|$)/, section: "catalog", page: "services" },
  { re: /^\/catalog(?:\/|$)/, section: "catalog", page: "products" },
  { re: /^\/scheduling\/promotions(?:\/|$)/, section: "catalog", page: "promotions" },
  { re: /^\/scheduling\/booking-page(?:\/|$)/, section: "presence", page: "booking-page" },
  { re: /^\/scheduling\/reviews(?:\/|$)/, section: "presence", page: "reviews" },
  { re: /^\/campaigns(?:\/|$)/, section: "presence", page: "campaigns" },
  { re: /^\/analytics(?:\/|$)/, section: "results", page: "value" },
  { re: /^\/scheduling\/(?:sites|admin)(?:\/|$)/, section: "settings", page: "sites" },
  { re: /^\/scheduling\/rules(?:\/|$)/, section: "settings", page: "rules" },
  { re: /^\/scheduling\/payment-methods(?:\/|$)/, section: "settings", page: "payment-methods" },
  { re: /^\/team(?:\/|$)/, section: "settings", page: "users" },
  { re: /^\/integraciones(?:\/|$)/, section: "settings", page: "integrations" },
  { re: /^\/whatsapp(?:\/|$)/, section: "settings", page: "whatsapp" },
  { re: /^\/workflows(?:\/|$)/, section: "tools", page: "workflows" },
  { re: /^\/asistente\/turnos(?:\/|$)/, section: "tools", page: "assistant-turns" },
  { re: /^\/reuniones(?:\/|$)/, section: "tools", page: "meetings" },
  { re: /^\/costos-ia(?:\/|$)/, section: "results", page: "ai-costs" },
  { re: /^\/webhooks(?:\/|$)/, section: "tools", page: "webhooks" },
  { re: /^\/modules(?:\/|$)/, section: "agency", page: "modules" },
];

export function locate(clientId: string, pathname: string): { section: SectionId; page: PageId } | null {
  const prefix = `/clients/${clientId}`;
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length) || "/";
  const hit = ROUTES.find((r) => r.re.test(rest));
  return hit ? { section: hit.section, page: hit.page } : null;
}
