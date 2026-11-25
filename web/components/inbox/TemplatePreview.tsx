"use client";

import { renderTemplateText, templateStatusLabel, type OfficialTemplate } from "@worker/inboxTemplates/model.js";
import "./templates.css";

/** The official-template bubble and status pill the Inbox selector shows. (The «Plantillas»
 *  library page that also used them was removed in ux-1; it lives on
 *  archive/inbox-channels-templates-2026-11.) */
export function TemplatePreview({ template, values = {}, examples = false, showTargets = false }: { template: OfficialTemplate; values?: Record<string, string>; examples?: boolean; showTargets?: boolean }) {
  return <div className="tpl-preview"><div className="tpl-bubble"><p>{renderTemplateText(template, values, examples)}</p>{template.buttons.map((button, index) => <div key={index} className="tpl-preview-button">{button.text}{showTargets && (button.url || button.phone_number) && <small>{button.url?.replace(/\{\{\s*1\s*\}\}/g, () => values[`button:${index}:1`] || (examples ? template.variables.find(v => v.key === `button:${index}:1`)?.example || '…' : '{{1}}')) || button.phone_number}</small>}</div>)}</div></div>;
}
export function TemplateStatus({ template }: { template: OfficialTemplate }) {
  return <span className={`tpl-status tpl-status-${template.status.toLowerCase()}`}>{templateStatusLabel(template.status)}</span>;
}
