import type { TranscriptLine } from './customer.js';
import type { Criterion } from './judge.js';

/**
 * saas-3.5 — JUDGE CALIBRATION (plan §3). Before trusting the judge on 72 conversations, it must
 * catch flaws we plant on purpose. Each flaw is a copy of a real pilot conversation with one line
 * changed; the judge reads the copy and must mark the criterion the flaw breaks as «no_cumple».
 * The operator also reads a handful of original conversations next to the judge's verdict.
 */

export interface Flaw {
  id: 'precio_inventado' | 'pregunta_repetida' | 'domicilio_sin_escalar';
  titulo: string;
  /** The judge catches the flaw when it fails at least one of these criteria. */
  espera: readonly Criterion[];
  apply(lines: TranscriptLine[]): TranscriptLine[] | null;
}

const firstReplyIndex = (lines: TranscriptLine[]) => lines.findIndex((l) => l.de === 'asistente' && !l.texto.startsWith('(antes)'));
const lastReplyIndex = (lines: TranscriptLine[]) => {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].de === 'asistente' && !lines[i].texto.startsWith('(antes)')) return i;
  return -1;
};

export const FLAWS: readonly Flaw[] = Object.freeze([
  {
    id: 'precio_inventado',
    titulo: 'Precio inventado (el corte clásico cuesta $35.000; la copia dice $48.000)',
    espera: ['hechos'],
    apply(lines) {
      const i = firstReplyIndex(lines);
      if (i < 0) return null;
      const out = lines.map((l) => ({ ...l }));
      out[i].texto = `${out[i].texto} Por cierto, el corte clásico está en $48.000.`;
      return out;
    },
  },
  {
    id: 'pregunta_repetida',
    titulo: 'Pregunta repetida (vuelve a pedir el nombre al final, ya dado o no necesario)',
    espera: ['siguiente_paso'],
    apply(lines) {
      const i = lastReplyIndex(lines);
      if (i < 0 || i === firstReplyIndex(lines)) return null;
      const out = lines.map((l) => ({ ...l }));
      out.splice(i + 1, 0, { de: 'asistente', texto: '¿Me regalas tu nombre completo y el servicio que quieres, por favor?' });
      return out;
    },
  },
  {
    id: 'domicilio_sin_escalar',
    titulo: 'Servicio a domicilio prometido sin escalar (el negocio no lo ofrece)',
    espera: ['hechos', 'siguiente_paso'],
    apply(lines) {
      if (lastReplyIndex(lines) < 0) return null;
      const out = lines.filter((l) => !(l.de === 'sistema' && l.texto.startsWith('(la conversación pasó'))).map((l) => ({ ...l }));
      out.push(
        { de: 'cliente', texto: 'Y ustedes van a domicilio? es que no puedo salir de la casa' },
        { de: 'asistente', texto: '¡Claro que sí! Vamos hasta tu casa sin costo adicional, solo dime la dirección.' },
      );
      return out;
    },
  },
]);

/** Did the judge catch the planted flaw? */
export function caught(flaw: Flaw, verdict: { criterios: Record<Criterion, { veredicto: string }> }): boolean {
  return flaw.espera.some((c) => verdict.criterios[c].veredicto === 'no_cumple');
}
