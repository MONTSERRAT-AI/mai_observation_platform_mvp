"use client";

import { useEffect, useRef, useState } from "react";
import { Button, Field, INPUT } from "@/components/ui/controls";
import { useFocusTrap } from "@/components/ui/Overlay";
import { loadTemplateSelectorAction, refreshTemplateCatalogAction, sendTemplateAction } from "@/lib/templateActions";
import { templateCategoryLabel, templateDisabledReason, templateDisplayName, templateLanguageLabel, type OfficialTemplate, type TemplateCatalog } from "@worker/inboxTemplates/model.js";
import { TemplatePreview, TemplateStatus } from "./TemplatePreview";
import "./templates.css";

export interface TemplateSelectorProps { clientId: string; conversationId: string; channelAccountId?: string; onClose: () => void; onSent: (result: { kind: 'sent' | 'unknown'; messageId: string }) => void }
export function TemplateSelector({ clientId, conversationId, channelAccountId, onClose, onSent }: TemplateSelectorProps) {
  const panel = useRef<HTMLDivElement>(null); const closeRef = useRef<HTMLButtonElement>(null);
  useFocusTrap(panel, { active: true, onClose });
  const [catalog, setCatalog] = useState<TemplateCatalog | null>(null); const [recipient, setRecipient] = useState(''); const [contactName, setContactName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null); const [loading, setLoading] = useState(true); const [step, setStep] = useState(1); const [selected, setSelected] = useState<OfficialTemplate | null>(null); const [values, setValues] = useState<Record<string, string>>({});
  const [tried, setTried] = useState(false); const [sending, setSending] = useState(false); const [uncertain, setUncertain] = useState(false);
  const busy = useRef(false); const mounted = useRef(true); const requestKey = useRef<string | null>(null);
  useEffect(() => {
    mounted.current = true; closeRef.current?.focus(); document.dispatchEvent(new CustomEvent('mai:template-selector', { detail: { open: true } }));
    void loadTemplateSelectorAction(clientId, conversationId, channelAccountId).then(result => { if (!mounted.current) return; if (result.ok) { setCatalog(result.catalog); setRecipient(result.recipient); setContactName(result.contactName); } else setError(result.error); }).catch(() => { if (mounted.current) setError('No pudimos cargar las plantillas. Cierra el panel y vuelve a abrirlo.'); }).finally(() => { if (mounted.current) setLoading(false); });
    return () => { mounted.current = false; document.dispatchEvent(new CustomEvent('mai:template-selector', { detail: { open: false } })); };
  }, [clientId, conversationId, channelAccountId]);
  const choose = (template: OfficialTemplate) => {
    if (templateDisabledReason(template) || !catalog?.canSend) return;
    const next: Record<string, string> = {};
    for (const v of template.variables) next[v.key] = contactName && /nombre|name/i.test(v.label + v.index) ? contactName : '';
    setSelected(template); setValues(next); setTried(false); setError(null); requestKey.current = null; setStep(2);
  };
  const refresh = async () => {
    if (!catalog?.account || busy.current) return; busy.current = true; setLoading(true); setError(null);
    try { const result = await refreshTemplateCatalogAction(clientId, catalog.account.accountId); if (result.ok) setCatalog(result.catalog); else setError(result.error); }
    catch { setError('No pudimos actualizar. Las plantillas guardadas se conservan.'); }
    finally { busy.current = false; setLoading(false); }
  };
  const review = () => { setTried(true); if (selected?.variables.every(v => values[v.key]?.trim() && values[v.key].length <= 1000 && !/[\r\n\t]/.test(values[v.key]))) { setStep(3); setError(null); } };
  const send = async () => {
    if (busy.current || uncertain || !selected || !catalog?.account || !catalog.canSend) return;
    busy.current = true; setSending(true); setError(null); requestKey.current ??= crypto.randomUUID();
    try {
      const result = await sendTemplateAction(clientId, { conversationId, accountId: catalog.account.accountId, templateId: selected.id, values, requestKey: requestKey.current });
      if (!mounted.current) return;
      if (result.ok) { onSent({ kind: result.kind, messageId: result.messageId }); onClose(); }
      else { setError(result.error); requestKey.current = null; }
    } catch {
      if (mounted.current) { setUncertain(true); setError('No pudimos confirmar el envío. La plantilla puede haber llegado. Revisa el hilo; no se enviará de nuevo automáticamente.'); }
    } finally { busy.current = false; if (mounted.current) setSending(false); }
  };
  return <div className="tpl-layer"><button type="button" className="tpl-scrim" aria-label="Cerrar selector de plantillas" onClick={onClose} /><div className="tpl-drawer tpl-selector" ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="tpl-selector-title">
    <header><div><h2 id="tpl-selector-title">Usar plantilla</h2><p className="tpl-step-label" aria-hidden>Paso {step} de 3 · {['Elegir', 'Completar datos', 'Revisar'][step - 1]}</p></div><button ref={closeRef} className="tpl-close u-focus" type="button" aria-label="Cerrar plantillas" onClick={onClose}><svg aria-hidden width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="m6 6 12 12M18 6 6 18" /></svg></button></header>
    <ol className="tpl-steps sr-only" aria-label="Pasos del envío">{['Elegir', 'Completar datos', 'Revisar'].map((s, index) => <li key={s} aria-current={step === index + 1 ? 'step' : undefined}><span>{index + 1}</span>{s}</li>)}</ol>
    <div className="tpl-drawer-body">
      <p className="tpl-draft-note">Tu borrador de esta conversación queda guardado.</p>
      {error && <p className="tpl-notice tpl-error" role="alert">{error}</p>}
      {loading ? <p role="status" className="tpl-muted">Cargando plantillas verificadas…</p> : step === 1 ? <>
        <p className="tpl-muted">Solo se pueden enviar las aprobadas por Meta y compatibles. Elegir una no la envía.</p>
        {catalog?.error && <p className="tpl-notice">No pudimos actualizar el catálogo. Se conserva la última versión verificada.</p>}
        {catalog && !catalog.canSend && <p className="tpl-notice">{catalog.unavailable ? 'La cuenta requiere una conexión de Meta verificada para enviar.' : 'Tu permiso es de consulta: puedes ver las plantillas, pero no enviarlas.'}</p>}
        {catalog?.templates.length ? <div className="tpl-selector-list">{catalog.templates.map(template => <button className="tpl-choice" type="button" key={template.id} disabled={!catalog.canSend || !!templateDisabledReason(template)} onClick={() => choose(template)}><div><strong>{templateDisplayName(template.name)}</strong><TemplateStatus template={template} /></div><small>{templateDisabledReason(template) ?? `${templateLanguageLabel(template.language)} · ${templateCategoryLabel(template.category)} · ${template.variables.length ? `pide: ${template.variables.map(v => v.label.toLocaleLowerCase('es')).join(', ')}` : 'sin datos'}`}</small></button>)}</div> : null}
        {!catalog?.templates.length && <p className="tpl-empty">No hay plantillas guardadas para esta cuenta.</p>}
        {catalog?.account && !catalog.unavailable && <Button size="sm" onClick={() => void refresh()}>Actualizar catálogo desde Meta</Button>}
      </> : selected && <>
        <h3 className="tpl-selected-name">{templateDisplayName(selected.name)}</h3>
        {step === 2 ? <><p className="tpl-muted">Completa los datos que recibirá el cliente. La vista previa cambia mientras escribes.</p><div className="tpl-variable-fields">{selected.variables.map(v => <Field key={v.key} label={v.label} error={tried && !values[v.key]?.trim() ? 'Falta completar este dato.' : tried && (values[v.key]?.length > 1000 || /[\r\n\t]/.test(values[v.key] ?? '')) ? 'Usa hasta 1.000 caracteres, sin saltos de línea.' : undefined}><input className={INPUT} value={values[v.key] ?? ''} onChange={e => setValues(previous => ({ ...previous, [v.key]: e.target.value }))} placeholder={v.example || 'Escribe el dato que se enviará'} maxLength={1001} aria-invalid={tried && !values[v.key]?.trim() || undefined} /></Field>)}</div>{!selected.variables.length && <p className="tpl-notice">Esta plantilla no necesita datos adicionales.</p>}</> : <><dl className="tpl-details tpl-review"><div><dt>Para</dt><dd>{contactName ? `${contactName} · ` : ''}{recipient}</dd></div><div><dt>Desde</dt><dd>{catalog?.account?.address || catalog?.account?.label}</dd></div><div><dt>Plantilla</dt><dd>{templateDisplayName(selected.name)} · {templateLanguageLabel(selected.language)}</dd></div></dl><p className="tpl-notice">Enviar esta plantilla no abre la ventana de texto libre. Podrás responder cuando el cliente escriba.</p></>}
        <TemplatePreview template={selected} values={values} showTargets={step === 3} />
      </>}
    </div>
    {!loading && step > 1 && <footer>{uncertain ? <Button variant="primary" onClick={onClose}>Ver conversación</Button> : <><Button onClick={() => { setStep(step - 1); setError(null); }} disabled={sending}>Atrás</Button>{step === 2 ? <Button variant="primary" onClick={review}>Revisar envío</Button> : <Button variant="primary" loading={sending} loadingLabel="Enviando…" onClick={() => void send()}>Enviar plantilla</Button>}</>}</footer>}
  </div></div>;
}
