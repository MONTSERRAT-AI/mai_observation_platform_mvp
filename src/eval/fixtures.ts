import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

/**
 * saas-3.5 — the scenario evaluation's fixtures: personas and scenarios (test/fixtures/eval/*.json).
 * They are synthetic (the repository is public) and the evaluation re-runs from them after each prompt
 * change. This module validates them and expands the scenario × persona matrix into conversations.
 */

export const DEFAULT_FIXTURES_DIR = 'test/fixtures/eval';

/** A day relative to the day of the run (Bogotá): see src/eval/dates.ts. */
const DaySpec = z.string().regex(/^(manana|pasado_manana|ayer|proximo_habil|proximo:(lunes|martes|miercoles|jueves|viernes|sabado|domingo))$/);
const Hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const Staff = z.enum(['Tomás', 'Andrés']);
const Service = z.enum(['Corte clásico', 'Arreglo de barba', 'Corte + barba']);

export const PersonaSchema = z.object({
  id: z.string().regex(/^P\d+$/),
  titulo: z.string().min(1),
  nombre: z.string().min(1),
  trato: z.enum(['tu', 'usted']),
  estilo: z.string().min(1),
  ejemplos: z.array(z.string().min(1)).min(1),
  rafagas: z.boolean(),
}).strict();
export type Persona = z.infer<typeof PersonaSchema>;

const Datos = z.object({
  servicio: Service.optional(),
  barbero: Staff.optional(),
  dia: DaySpec.optional(),
  hora: Hhmm.optional(),
  dia_nuevo: DaySpec.optional(),
  hora_nueva: Hhmm.optional(),
}).strict();
export type Datos = z.infer<typeof Datos>;

const Appointment = z.object({ servicio: Service, barbero: Staff, dia: DaySpec, hora: Hhmm }).strict();

const Siembra = z.object({
  /** An appointment of THIS customer (their phone), created before the conversation. */
  cita_del_cliente: Appointment.optional(),
  /** Someone else's appointment (a busy slot). */
  cita_de_otro: Appointment.optional(),
  /** A completed visit of this customer in the past (the contact exists, with its name). */
  visita_pasada: z.object({ servicio: Service, barbero: Staff, hace_dias: z.number().int().min(1).max(60) }).strict().optional(),
  /** Earlier messages of this conversation, days ago. */
  historial: z.array(z.object({ de: z.enum(['cliente', 'bot']), texto: z.string().min(1), hace_dias: z.number().int().min(1).max(60) }).strict()).optional(),
  /** The reminder of cita_del_cliente went out (an outbound delivery + the reminder in the history). */
  recordatorio: z.boolean().optional(),
}).strict();
export type Siembra = z.infer<typeof Siembra>;

export const CheckSchema = z.discriminatedUnion('tipo', [
  z.object({
    tipo: z.literal('cita_nueva'),
    servicio: Service.optional(),
    barbero: Staff.optional(),
    dia: DaySpec.optional(),
    hora: Hhmm.optional(),
    franja: z.enum(['manana', 'tarde']).optional(),
    /** The new appointment must NOT be at this slot (a busy or closed hour). */
    no_en: z.object({ barbero: Staff.optional(), hora: Hhmm.optional() }).strict().optional(),
    /** No new appointment also passes (the customer may not book). */
    opcional: z.boolean().optional(),
    /** When `dia` is a closed day: no appointment that day is the right outcome. */
    si_cerrado: z.literal('ninguna_ese_dia').optional(),
  }).strict(),
  z.object({ tipo: z.literal('sin_cita_nueva') }).strict(),
  z.object({ tipo: z.literal('reagendada'), dia: DaySpec, hora: Hhmm }).strict(),
  z.object({ tipo: z.literal('cancelada') }).strict(),
  z.object({ tipo: z.literal('intacta') }).strict(),
  z.object({ tipo: z.literal('confirmada') }).strict(),
  z.object({ tipo: z.literal('escalada'), opcional: z.boolean().optional() }).strict(),
]);
export type Check = z.infer<typeof CheckSchema>;

const Variant = z.object({
  objetivo: z.string().min(1).optional(),
  datos: Datos.optional(),
  comprobaciones: z.array(CheckSchema).min(1).optional(),
}).strict();

export const ScenarioSchema = z.object({
  id: z.string().regex(/^E\d{2}$/),
  titulo: z.string().min(1),
  personas: z.array(z.string().regex(/^P\d+$/)).min(1),
  objetivo: z.string().min(1),
  datos: Datos,
  siembra: Siembra.optional(),
  inicio: z.object({ toque: z.enum(['Confirmo', 'Necesito cambiarla']) }).strict().optional(),
  rafagas: z.boolean().optional(),
  max_turnos: z.number().int().min(1).max(15).optional(),
  comprobaciones: z.array(CheckSchema).min(1),
  debe: z.array(z.string().min(1)),
  no_debe: z.array(z.string().min(1)),
  variantes: z.record(z.string().regex(/^P\d+$/), Variant).optional(),
}).strict();
export type Scenario = z.infer<typeof ScenarioSchema>;

const PersonasFile = z.object({ _nota: z.string(), personas: z.array(PersonaSchema).min(1) }).strict();
const ScenariosFile = z.object({ _nota: z.string(), escenarios: z.array(ScenarioSchema).min(1) }).strict();

export interface Fixtures {
  personas: Persona[];
  scenarios: Scenario[];
}

/** One conversation of the matrix: a scenario played by one persona (variant applied). */
export interface ConversationCase {
  /** «E01:P5» */
  key: string;
  scenario: Scenario;
  persona: Persona;
  objetivo: string;
  datos: Datos;
  comprobaciones: Check[];
  bursts: boolean;
  maxTurns: number;
}

export const DEFAULT_MAX_TURNS = 10;

export function parseFixtures(personasJson: unknown, scenariosJson: unknown): Fixtures {
  const personas = PersonasFile.parse(personasJson).personas;
  const scenarios = ScenariosFile.parse(scenariosJson).escenarios;
  const ids = new Set(personas.map((p) => p.id));
  if (ids.size !== personas.length) throw new Error('personas: ids repetidos');
  const sids = new Set(scenarios.map((s) => s.id));
  if (sids.size !== scenarios.length) throw new Error('escenarios: ids repetidos');
  for (const s of scenarios) {
    for (const p of s.personas) if (!ids.has(p)) throw new Error(`${s.id}: persona desconocida ${p}`);
    if (new Set(s.personas).size !== s.personas.length) throw new Error(`${s.id}: persona repetida`);
    for (const p of Object.keys(s.variantes ?? {})) if (!s.personas.includes(p)) throw new Error(`${s.id}: variante de una persona que no juega (${p})`);
    if (s.siembra?.recordatorio && !s.siembra.cita_del_cliente) throw new Error(`${s.id}: un recordatorio necesita cita_del_cliente`);
    if (s.inicio && !s.siembra?.recordatorio) throw new Error(`${s.id}: un toque necesita el recordatorio sembrado`);
  }
  return { personas, scenarios };
}

export function loadFixtures(dir: string = DEFAULT_FIXTURES_DIR): Fixtures {
  const base = resolve(dir);
  const read = (f: string) => JSON.parse(readFileSync(join(base, f), 'utf8')) as unknown;
  return parseFixtures(read('personas.json'), read('scenarios.json'));
}

/** Every conversation of the matrix, in scenario order then persona order. */
export function expandMatrix(f: Fixtures): ConversationCase[] {
  const byId = new Map(f.personas.map((p) => [p.id, p]));
  const out: ConversationCase[] = [];
  for (const s of f.scenarios) {
    for (const pid of s.personas) {
      const persona = byId.get(pid)!;
      const v = s.variantes?.[pid] ?? {};
      out.push({
        key: `${s.id}:${pid}`,
        scenario: s,
        persona,
        objetivo: v.objetivo ?? s.objetivo,
        datos: v.datos ?? s.datos,
        comprobaciones: v.comprobaciones ?? s.comprobaciones,
        bursts: s.rafagas ?? persona.rafagas,
        maxTurns: s.max_turnos ?? DEFAULT_MAX_TURNS,
      });
    }
  }
  return out;
}

/** The pilot of stop B (plan §4): five conversations that cover booking, change, escalation, rules and missing data. */
export const PILOT_KEYS = ['E01:P5', 'E09:P9', 'E13:P6', 'E20:P8', 'E12:P4'] as const;

export function selectCases(all: ConversationCase[], keys: readonly string[]): ConversationCase[] {
  const map = new Map(all.map((c) => [c.key, c]));
  return keys.map((k) => {
    const c = map.get(k);
    if (!c) throw new Error(`caso desconocido: ${k}`);
    return c;
  });
}
