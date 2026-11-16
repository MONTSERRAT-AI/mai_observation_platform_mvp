import type { Schedule } from './schedule.js';
import type { BodyParam } from './whatsapp.js';

/**
 * READY-MADE TEMPLATES (hooks-3) — «Plantillas listas». PURE. Each preset prefills the stepper; the
 * business still picks its destination and pastes its own approved WhatsApp template name + text
 * (MAI cannot read templates from Meta). A trigger created from one keeps `template_key`.
 *
 * `whatsapp.body_params` are DEFAULT MAPPINGS BY INDEX: the stepper applies them to the {{n}} it
 * detects in the pasted text (a preset cannot know how many variables the business's text has).
 */

export interface PresetWhatsapp {
  language: string;
  body_params: BodyParam[];
  quick_reply_payloads: string[];
}

export interface OutboundPreset {
  key: string;
  label: string;
  description: string;
  kind: 'scheduled';
  name: string;
  schedule: Schedule;
  fields: string[];
  whatsapp: PresetWhatsapp;
}

export const OUTBOUND_PRESETS: readonly OutboundPreset[] = [
  {
    key: 'appointment_reminder',
    label: 'Recordatorio de cita',
    description: 'Un mensaje 60 minutos antes de cada cita, con botones para confirmar o cambiar.',
    kind: 'scheduled',
    name: 'Recordatorio de cita',
    schedule: { anchor: 'appointment.starts_at', offset_minutes: -60, skip_if_created_after_fire: true, quiet_hours: null },
    fields: [
      'contact.first_name',
      'contact.phone',
      'appointment.id',
      'appointment.starts_at_local_date',
      'appointment.starts_at_local_time',
      'service.name',
      'staff.name',
      'site.name',
    ],
    whatsapp: {
      language: 'es_CO',
      body_params: [
        { index: 1, field: 'contact.first_name', fallback: 'cliente' },
        { index: 2, field: 'service.name', fallback: 'tu servicio' },
        { index: 3, field: 'appointment.starts_at_local_time', fallback: null },
        { index: 4, field: 'staff.name', fallback: 'nuestro equipo' },
      ],
      quick_reply_payloads: ['confirm:{appointment.id}', 'change:{appointment.id}'],
    },
  },
  {
    key: 'review_request',
    label: 'Pedir reseña',
    description: 'Dos horas después de que la cita se completa, sin escribir de noche.',
    kind: 'scheduled',
    name: 'Pedir reseña',
    schedule: { anchor: 'appointment.completed_at', offset_minutes: 120, skip_if_created_after_fire: false, quiet_hours: { start: '21:00', end: '08:00', mode: 'defer' } },
    fields: ['contact.first_name', 'contact.phone', 'appointment.id', 'service.name', 'staff.name', 'site.name'],
    whatsapp: {
      language: 'es_CO',
      body_params: [{ index: 1, field: 'contact.first_name', fallback: 'cliente' }],
      quick_reply_payloads: [],
    },
  },
];

export const presetByKey = (key: unknown): OutboundPreset | null =>
  typeof key === 'string' ? (OUTBOUND_PRESETS.find((p) => p.key === key) ?? null) : null;
