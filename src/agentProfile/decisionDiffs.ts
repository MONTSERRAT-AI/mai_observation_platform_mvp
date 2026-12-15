/**
 * saas-3.3 — the ONLY differences between the prompt core@1 assembles and the one n8n sends today,
 * each one decided (design saas-1 §8.0; plan maestro, «Sobre el negocio» en Gallery v1: the knowledge
 * base is removed and its real facts move to «Sobre el negocio»). The golden test undoes them and then
 * requires the prompt to be identical; anything left over is a failure.
 *
 * Not a difference: the site id. n8n hard-codes Gallery's site in the hours expression; the assembly
 * takes it from the data (the conversation's site), which yields the same site for Gallery.
 * Not in the prompt: the knowledge-base TOOL itself, which leaves the tool list in the engine (3.4).
 */

export interface DecisionDiff {
  key: string;
  reason: string;
  today: string;
  v1: string;
}

export const GALLERY_V1_DECISION_DIFFS: readonly DecisionDiff[] = [
  {
    key: 'kb_fuentes',
    reason: 'La base de conocimiento se retira: concepto, ubicación y políticas remiten a «Sobre el negocio».',
    today: 'Concepto, ubicación y políticas comerciales: base de conocimiento confirmada.',
    v1: 'Concepto, ubicación y políticas comerciales: sección «Sobre el negocio».',
  },
  {
    key: 'kb_promociones',
    reason: 'La base de conocimiento se retira: la otra fuente válida de promociones pasa a ser «Sobre el negocio».',
    today: '(la única válida además de la base de conocimiento es la que venga en origen_anuncio)',
    v1: '(la única válida además de «Sobre el negocio» es la que venga en origen_anuncio)',
  },
  {
    key: 'kb_inclusiones',
    reason: 'La base de conocimiento se retira: las inclusiones se leen de la descripción o de «Sobre el negocio».',
    today: 'que no aparecen en la descripción o base de conocimiento.',
    v1: 'que no aparecen en la descripción o en «Sobre el negocio».',
  },
];

export const ABOUT_SECTION_DIFF = {
  key: 'sobre_el_negocio',
  reason: 'Los hechos reales de la base de conocimiento (concepto, lema, Instagram, sede única) se escriben en «Sobre el negocio», antes del calendario.',
} as const;

const ABOUT_SECTION = /\n## Sobre el negocio\n(?:- [^\n]*\n)+\n(?=## Calendario para nuevas reservas\n)/;

/** Undo the decided differences of an assembled Gallery v1 prompt; returns which ones were found. */
export function revertDecisionDiffs(system: string): { text: string; applied: string[] } {
  let text = system;
  const applied: string[] = [];
  for (const d of GALLERY_V1_DECISION_DIFFS) {
    if (text.split(d.v1).length === 2) {
      text = text.replace(d.v1, d.today);
      applied.push(d.key);
    }
  }
  if (ABOUT_SECTION.test(text)) {
    text = text.replace(ABOUT_SECTION, '\n');
    applied.push(ABOUT_SECTION_DIFF.key);
  }
  return { text, applied };
}
