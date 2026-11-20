"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { Button, IconButton, INPUT } from "@/components/ui/controls";
import { useFocusTrap } from "@/components/ui/Overlay";
import { ChannelMark } from "./ChannelBadge";
import { loadTemplateCatalogAction, refreshTemplateCatalogAction } from "@/lib/templateActions";
import { renderTemplateText, templateCategoryLabel, templateDisabledReason, templateDisplayName, templateLanguageLabel, templateStatusLabel, type OfficialTemplate, type TemplateCatalog } from "@worker/inboxTemplates/model.js";
import "./templates.css";

export function TemplatePreview({ template, values = {}, examples = false, showTargets = false }: { template: OfficialTemplate; values?: Record<string, string>; examples?: boolean; showTargets?: boolean }) {
  return <div className="tpl-preview"><div className="tpl-bubble"><p>{renderTemplateText(template, values, examples)}</p>{template.buttons.map((button, index) => <div key={index} className="tpl-preview-button">{button.text}{showTargets && (button.url || button.phone_number) && <small>{button.url?.replace(/\{\{\s*1\s*\}\}/g, () => values[`button:${index}:1`] || (examples ? template.variables.find(v => v.key === `button:${index}:1`)?.example || '…' : '{{1}}')) || button.phone_number}</small>}</div>)}</div></div>;
}
export function TemplateStatus({ template }: { template: OfficialTemplate }) {
  return <span className={`tpl-status tpl-status-${template.status.toLowerCase()}`}>{templateStatusLabel(template.status)}</span>;
}
function TemplateDetail({ template, canSend, onClose }: { template: OfficialTemplate; canSend: boolean; onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  useFocusTrap(panel, { active: true, onClose });
  return <div className="tpl-layer"><button className="tpl-scrim" aria-label="Cerrar detalle de plantilla" onClick={onClose} /><div ref={panel} role="dialog" aria-modal="true" aria-labelledby="tpl-detail-title" tabIndex={-1} className="tpl-drawer tpl-detail">
    <header><div><p className="tpl-eyebrow">OFICIAL DE WHATSAPP</p><h2 id="tpl-detail-title">{templateDisplayName(template.name)}</h2></div><IconButton label="Cerrar detalle" onClick={onClose}><path d="m4 4 8 8m0-8-8 8" /></IconButton></header>
    <div className="tpl-drawer-body"><TemplateStatus template={template} /><p className="tpl-muted">{templateDisabledReason(template) ?? "Aprobada en Meta. Puede usarse en una conversación de esta cuenta al completar sus datos."}</p><TemplatePreview template={template} examples />
      <dl className="tpl-details"><div><dt>Idioma</dt><dd>{templateLanguageLabel(template.language)}</dd></div><div><dt>Categoría</dt><dd>{templateCategoryLabel(template.category)}</dd></div><div><dt>Datos a completar</dt><dd>{template.variables.length ? template.variables.map(v => v.label).join(", ") : "Ninguno"}</dd></div><div><dt>Nombre en Meta</dt><dd className="tpl-mono">{template.name}</dd></div></dl>
      {!canSend && <p className="tpl-notice">Tu permiso es de consulta: puedes ver las plantillas, pero no enviarlas.</p>}
      <p className="tpl-muted">Crear, editar o aprobar plantillas se hace en Meta; aquí solo se consultan. Para usar una aprobada, abre una conversación de esta cuenta.</p><a className="tpl-link" href="https://business.facebook.com/wa/manage/message-templates/" target="_blank" rel="noreferrer">Gestionar en Meta ↗</a>
    </div>
  </div></div>;
}

/** ONE «Estado» control (handoff P01): a menu with a dot and a count per state; it closes on
 *  choosing, on an outside click and on Escape (focus returns to the button). */
function StatusFilter({ value, onChange, counts, total }: { value: string; onChange: (v: string) => void; counts: Array<[string, number]>; total: number }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); button.current?.focus(); } };
    document.addEventListener("mousedown", down); document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", key, true); };
  }, [open]);
  const pick = (v: string) => { onChange(v); setOpen(false); button.current?.focus(); };
  const current = value === "all" ? ["Todas", total] as const : [`${templateStatusLabel(value)}s`, counts.find(([s]) => s === value)?.[1] ?? 0] as const;
  return <div ref={root} className="tpl-status-filter">
    <button ref={button} type="button" aria-haspopup="menu" aria-expanded={open} aria-label={`Estado de la plantilla: ${current[0]}, ${current[1]}`} onClick={() => setOpen(o => !o)}><span className="tpl-faint">Estado:</span> <strong>{current[0]}</strong> <span className="tpl-faint">{current[1]}</span><svg aria-hidden width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6" /></svg></button>
    {open && <div role="menu" aria-label="Estado de la plantilla" className="tpl-status-menu">
      {([["all", total], ...counts] as Array<[string, number]>).map(([s, n]) => <button key={s} type="button" role="menuitemradio" aria-checked={value === s} onClick={() => pick(s)}><span aria-hidden className={`tpl-dot tpl-dot-${s.toLowerCase()}`} /><span className="tpl-grow">{s === "all" ? "Todas" : `${templateStatusLabel(s)}s`}</span><span className="tpl-faint">{n}</span></button>)}
    </div>}
  </div>;
}

export function TemplatesPanel({ clientId, initialCatalog, quickRepliesContent }: { clientId: string; initialCatalog: TemplateCatalog; quickRepliesContent?: ReactNode }) {
  const [catalog, setCatalog] = useState(initialCatalog);
  const [tab, setTab] = useState<'official' | 'quick'>('official');
  const [search, setSearch] = useState(''); const [status, setStatus] = useState('all'); const [language, setLanguage] = useState('all');
  const [selected, setSelected] = useState<OfficialTemplate | null>(null); const [loading, setLoading] = useState(false); const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const load = async (accountId: string, refresh: boolean) => {
    if (pending.current) return; pending.current = true; setLoading(true); setError(null); setSelected(null);
    try { const result = await (refresh ? refreshTemplateCatalogAction(clientId, accountId) : loadTemplateCatalogAction(clientId, accountId)); if (result.ok) setCatalog(result.catalog); else setError(result.error); }
    catch { setError('No pudimos actualizar el catálogo. Los últimos datos verificados siguen aquí.'); }
    finally { pending.current = false; setLoading(false); }
  };
  const templates = catalog.templates.filter(t => (status === 'all' || t.status === status) && (language === 'all' || t.language === language) && `${t.name} ${t.body}`.toLocaleLowerCase('es').includes(search.toLocaleLowerCase('es')));
  const statuses = [...new Set(['APPROVED', 'PENDING', 'REJECTED', 'PAUSED', ...catalog.templates.map(t => t.status)])];
  return <section className="tpl-library" aria-label="Plantillas del negocio">
    <header className="tpl-library-header"><h1>Plantillas</h1><div className="tpl-tabs" role="group" aria-label="Tipo de texto guardado"><button type="button" aria-pressed={tab === 'official'} onClick={() => setTab('official')}>Oficiales de WhatsApp</button><button type="button" aria-pressed={tab === 'quick'} onClick={() => setTab('quick')}>Respuestas rápidas</button></div>
      {tab === 'official' && <div className="tpl-account"><ChannelMark kind="whatsapp" size={16} />{catalog.accounts.length > 1 ? <select aria-label="Cuenta de WhatsApp" value={catalog.account?.accountId ?? ''} onChange={e => void load(e.target.value, false)} disabled={loading}>{catalog.accounts.map(a => <option key={a.accountId} value={a.accountId}>{a.address || a.label}</option>)}</select> : <strong>{catalog.account?.address || catalog.account?.label || 'WhatsApp'}</strong>}<span>{catalog.verifiedAt ? `${catalog.unavailable ? 'Copia guardada el' : 'Verificado'} ${new Date(catalog.verifiedAt).toLocaleString('es-CO', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : 'Sin verificar'}</span><IconButton label="Actualizar catálogo desde Meta" disabled={loading || catalog.unavailable} onClick={() => { if (catalog.account) void load(catalog.account.accountId, true); }}><path d="M13 5a5 5 0 1 0 .5 5M13 2v4H9" /></IconButton></div>}
    </header>
    {tab === 'quick' ? <><p className="tpl-muted">Textos guardados por tu equipo. No pasan por Meta y solo se envían como mensajes normales cuando el canal lo permite.</p>{quickRepliesContent ?? <p className="tpl-empty">Aún no hay respuestas rápidas guardadas.</p>}</> : <>
      {(error || catalog.error) && <div className="tpl-notice tpl-error" role="alert"><div><strong>No pudimos actualizar el catálogo.</strong><p>{catalog.verifiedAt ? `Sigues viendo el último verificado el ${new Date(catalog.verifiedAt).toLocaleString('es-CO')}.` : error || catalog.error}</p></div>{catalog.account && !catalog.unavailable && <Button size="sm" onClick={() => void load(catalog.account!.accountId, true)} disabled={loading}>Reintentar</Button>}</div>}
      {catalog.unavailable && catalog.account && <p className="tpl-notice">Falta comprobar la autorización de lectura de esta cuenta. Ves la última copia guardada. <Link href={`/clients/${clientId}/inbox/canales`} className="tpl-link">Revisar en Canales</Link></p>}
      {!catalog.unavailable && catalog.account?.state==='verification_pending' && <p className="tpl-notice">El catálogo ya está autorizado. Para enviar, falta comprobar la recepción de un mensaje real en Canales.</p>}
      {!catalog.account ? <div className="tpl-empty"><ChannelMark kind="whatsapp" size={48} /><h2>Aún no hay un WhatsApp conectado</h2><p>Cuando conectes y verifiques una cuenta, podrás consultar sus plantillas oficiales.</p><Link className="tpl-primary-link" href={`/clients/${clientId}/inbox/canales`}>Ir a Canales</Link></div> : <>
        <div className="tpl-filters"><label className="tpl-search"><span className="sr-only">Buscar plantilla</span><input className={INPUT} value={search} onChange={e => setSearch(e.target.value)} placeholder="Buscar plantilla" /></label><StatusFilter value={status} onChange={setStatus} total={catalog.templates.length} counts={statuses.map(s => [s, catalog.templates.filter(t => t.status === s).length])} /><label><span className="sr-only">Idioma de la plantilla</span><select className={INPUT} value={language} onChange={e => setLanguage(e.target.value)}><option value="all">Idioma: todos</option>{[...new Set(catalog.templates.map(t => t.language))].map(l => <option key={l} value={l}>{templateLanguageLabel(l)}</option>)}</select></label></div>
        {loading ? <div role="status"><p className="tpl-muted">Actualizando el catálogo desde Meta…</p><div className="tpl-gallery">{[0, 1, 2].map(i => <div className="tpl-skeleton" key={i} />)}</div></div> : templates.length ? <div className="tpl-gallery">{templates.map(template => <button type="button" key={template.id} className={`tpl-card ${templateDisabledReason(template) ? 'tpl-card-unavailable' : ''}`} data-selected={selected?.id === template.id ? "" : undefined} onClick={() => setSelected(template)} aria-label={`Ver ${templateDisplayName(template.name)}, ${templateStatusLabel(template.status)}`}><div className="tpl-card-top"><TemplatePreview template={template} examples /><TemplateStatus template={template} /></div><div className="tpl-card-info"><strong>{templateDisplayName(template.name)}</strong><div><span className={`tpl-category tpl-category-${template.category.toLowerCase()}`}>{templateCategoryLabel(template.category)}</span><span>{templateLanguageLabel(template.language)}</span><span>{template.variables.length ? `pide ${template.variables.length} ${template.variables.length===1?"dato":"datos"}` : "sin datos"}</span></div></div></button>)}</div> : <div className="tpl-empty"><h2>{catalog.templates.length ? 'No hay plantillas que coincidan' : 'Aún no hay plantillas verificadas'}</h2><p>{catalog.templates.length ? 'Prueba otro nombre, estado o idioma.' : catalog.verifiedAt ? 'Meta no tiene plantillas disponibles para esta cuenta.' : 'Actualiza el catálogo desde Meta cuando la cuenta esté conectada.'}</p>{!catalog.templates.length && !catalog.unavailable && <Button onClick={() => void load(catalog.account!.accountId, true)}>Actualizar catálogo</Button>}</div>}
      </>}
    </>}
    {selected && <TemplateDetail template={selected} canSend={catalog.canReply ?? catalog.canSend} onClose={() => setSelected(null)} />}
  </section>;
}
