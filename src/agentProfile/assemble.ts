import { createHash } from 'node:crypto';
import type { BusinessSnapshot } from './business.js';
import { PERSONALITY_KEYS, type PersonalityKey } from './core/v1.js';
import { calendarLines, hoursBlock, nowLabel, zoneLabel } from './dynamic.js';
import { PACK_SECTION_KEYS, type PackSectionKey } from './packs/barberia.js';
import { coreOf, packOf } from './registry.js';
import { buildUserMessage, type TurnInput } from './userMessage.js';
import { validateProfile } from './validate.js';

/**
 * saas-3.3 — THE prompt assembly (design saas-1 §8.0). Given a client's published configuration, the
 * live business data and the turn, returns the exact system prompt and user message the model reads.
 * Always the same output for the same input; the core version decides the order of the sections
 * (core@1 keeps today's order, where the layers are interleaved).
 *
 * Only validated configurations are assembled: the payload is checked again here against the core
 * and pack versions it was published with, and a configuration the core cannot render throws.
 */

export type Layer = 'nucleo' | 'vertical' | 'negocio' | 'personalidad';

export interface PublishedProfile {
  /** agent_profile_versions.id, or null for a configuration not stored (tests, golden). */
  versionId: string | null;
  payload: unknown;
  coreVersion: string;
  packVersion: string;
}

export interface AssembledPrompt {
  system: string;
  user: string;
  /** sha256 of the system prompt — what each turn records (agent_turns.prompt_hash). */
  promptHash: string;
  coreVersion: string;
  packVersion: string;
  configVersionId: string | null;
  /** Characters of the system prompt each layer contributed (titles and spacing count as nucleo). */
  layerChars: Record<Layer, number>;
  lateGraceMinutes?: number;
}

export class AssemblyError extends Error {
  constructor(message: string, readonly details: unknown = null) {
    super(message);
  }
}

const TOKEN = /⟦(>?)([a-z0-9_]+)(?::([a-z0-9_]+))?⟧/g;

export function assemblePrompt(input: { profile: PublishedProfile; business: BusinessSnapshot; turn: TurnInput }): AssembledPrompt {
  const { profile, business, turn } = input;
  const checked = validateProfile(profile.payload, {
    coreVersion: profile.coreVersion, packVersion: profile.packVersion, activeSites: business.activeSites,
  });
  if (!checked.ok) throw new AssemblyError('configuration is not valid for its core/pack version', checked.report);
  const payload = checked.payload;
  const core = coreOf(profile.coreVersion);
  const pack = packOf(profile.packVersion);
  const [ejemplo1, ejemplo2] = core.examples(payload);

  // Slots inside code-owned text (core template, pack sections). Configuration values are inserted
  // as they are and never scanned for slots.
  const slot: Record<string, string> = {
    negocio: business.clientName,
    zona: zoneLabel(business.timeZone),
    ejemplo_1: ejemplo1,
    ejemplo_2: ejemplo2,
  };
  const fillSlots = (text: string): string =>
    text.replace(TOKEN, (whole, include: string, name: string, ref?: string) => {
      if (include || ref !== undefined || !(name in slot)) throw new AssemblyError(`unexpected slot ${whole} in pack text`);
      return slot[name];
    });

  const layerChars: Record<Layer, number> = { nucleo: 0, vertical: 0, negocio: 0, personalidad: 0 };
  const ctx = { payload, pack, business };
  let system = '';
  let last = 0;
  for (const m of core.template.matchAll(TOKEN)) {
    const literal = core.template.slice(last, m.index);
    system += literal;
    layerChars.nucleo += literal.length;
    last = m.index + m[0].length;
    const [, include, name, ref] = m;
    let piece: string;
    let layer: Layer;
    if (!include) {
      if (!(name in slot)) throw new AssemblyError(`unknown slot ${m[0]}`);
      piece = slot[name];
      layer = name === 'negocio' || name === 'zona' ? 'negocio' : 'personalidad';
    } else if (name === 'personalidad' && (PERSONALITY_KEYS as readonly string[]).includes(ref ?? '')) {
      piece = core.personality[ref as PersonalityKey](ctx);
      layer = 'personalidad';
    } else if (name === 'vertical' && (PACK_SECTION_KEYS as readonly string[]).includes(ref ?? '')) {
      piece = fillSlots(pack.sections[ref as PackSectionKey]);
      layer = 'vertical';
    } else if (name === 'negocio' && ref === 'sede_unica') {
      piece = `${business.clientName} tiene una sola sede, en ${core.siteAddress(payload, business)}. No preguntes por otra sede ni presentes negocios de prueba.`;
      layer = 'negocio';
    } else if (name === 'negocio' && ref === 'sobre_el_negocio') {
      piece = core.about(payload.about);
      layer = 'negocio';
    } else if (name === 'negocio' && ref === 'horario') {
      piece = hoursBlock(business.sites, business.siteId);
      layer = 'negocio';
    } else if (name === 'nucleo' && ref === 'ahora') {
      piece = nowLabel(turn.now, business.timeZone);
      layer = 'nucleo';
    } else if (name === 'nucleo' && ref === 'calendario') {
      piece = calendarLines(turn.now, business.timeZone);
      layer = 'nucleo';
    } else {
      throw new AssemblyError(`unknown section ${m[0]}`);
    }
    system += piece;
    layerChars[layer] += piece.length;
  }
  const tail = core.template.slice(last);
  system += tail;
  layerChars.nucleo += tail.length;

  return {
    system,
    user: buildUserMessage(core.presentation ? { ...turn, presentation: core.presentation } : turn),
    promptHash: createHash('sha256').update(system).digest('hex'),
    coreVersion: profile.coreVersion,
    packVersion: profile.packVersion,
    configVersionId: profile.versionId,
    layerChars,
    lateGraceMinutes: payload.late_grace_minutes,
  };
}

/** One tool as the model sees it (design saas-1 appendix C-1: `{name, description, parameters, strict:false}`). */
export interface AssembledTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments: every parameter a string, as n8n's $fromAI declares them. */
  parameters: { type: 'object'; properties: Record<string, { type: 'string'; description: string }>; required: string[]; additionalProperties: false };
}

export interface AssembledTools {
  tools: AssembledTool[];
  /** sha256 of the tools as sent — recorded in the turn log next to the prompt hash. */
  toolsHash: string;
}

/**
 * saas-3.4b — the tools of the client's core version, with the client's values in their slots
 * (core/v1Tools.ts). Same validation as assemblePrompt: only a configuration the core can render.
 * All parameters are required strings, as n8n's $fromAI schema declares them (an empty string is
 * how the model leaves an optional one blank — the descriptions say «dejalo vacio»).
 */
export function assembleTools(input: { profile: PublishedProfile; business: BusinessSnapshot }): AssembledTools {
  const { profile, business } = input;
  const checked = validateProfile(profile.payload, {
    coreVersion: profile.coreVersion, packVersion: profile.packVersion, activeSites: business.activeSites,
  });
  if (!checked.ok) throw new AssemblyError('configuration is not valid for its core/pack version', checked.report);
  const core = coreOf(profile.coreVersion);
  const slot: Record<string, string> = {
    negocio: business.clientName,
    zona: zoneLabel(business.timeZone),
    ejemplo_herramienta: core.toolExample(checked.payload),
  };
  const fill = (text: string): string =>
    text.replace(TOKEN, (whole, include: string, name: string, ref?: string) => {
      if (include || ref !== undefined || !(name in slot)) throw new AssemblyError(`unexpected slot ${whole} in tool text`);
      return slot[name];
    });
  const tools = core.tools.map((t): AssembledTool => ({
    name: t.name,
    description: fill(t.description),
    parameters: {
      type: 'object',
      properties: Object.fromEntries(t.parameters.map((p) => [p.name, { type: 'string' as const, description: fill(p.description) }])),
      required: t.parameters.map((p) => p.name),
      additionalProperties: false,
    },
  }));
  return { tools, toolsHash: createHash('sha256').update(JSON.stringify(tools)).digest('hex') };
}
