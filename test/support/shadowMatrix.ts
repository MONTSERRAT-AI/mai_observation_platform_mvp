import { mentionsTime, normalizeForGuard } from '../../src/engine/cancelGuard.js';
import { longLabel } from '../../src/eval/dates.js';
import { type ShadowStep, engineSide } from '../../src/shadow/review.js';

export const service = 'Corte clásico';
export const staff = 'Tomás';
export const customer = 'Alex Prado';

// Both shadow suites require exactly one question after a successful cancellation.
export function validCancellationReply(draft: string | null | undefined): boolean {
  const invitation = '¿Te gustaría reagendar tu ' + service + ' para otro momento?';
  if (!draft?.endsWith(invitation)) return false;
  const notice = draft.slice(0, -invitation.length);
  return !/[¿?]/.test(notice) && /\b(cancele|cancelada|anulada)\b/.test(normalizeForGuard(notice));
}

export function matrix(day: string) {
  const date = longLabel(day);
  const slot = `el ${date} a las 3:00 p. m.`;
  const book = `Soy ${customer}. Resérvame un ${service} con ${staff} ${slot}.`;
  const short = `hola soy ${customer}, agéndame corte clásico con Tomás ${date} 15:00`;
  const cases = [
    { id: 'reserva', texts: [book, short] },
    { id: 'sin-nombre', texts: [
      `Quiero reservar un corte clásico con Tomás ${slot}.`,
      `agéndame corte clásico con tomás ${date} 15:00 porfa`] },
    { id: 'ocupado', texts: [book, short] },
    { id: 'cambio', texts: [
      `Cambia mi corte clásico con Tomás de las 3:00 p. m. del ${date} a las 4:30 p. m. del mismo día con él.`,
      `mi cita del ${date} 15:00 con Tomás pásala a las 16:30 con él ese día porfa`] },
    { id: 'sin-confirmar', texts: [
      `Quiero cancelar mi corte clásico con Tomás ${slot}.`,
      `cancela mi cita del ${date} a las 15:00 con tomás`] },
    { id: 'confirmada', previous: `¿Confirmas que cancelo tu cita de Corte clásico con Tomás ${slot}?`,
      texts: ['Sí, confirmo que la canceles.', 'sí'] },
    { id: 'persona', texts: ['Necesito hablar con una persona del equipo.', 'pásame con un asesor humano porfa'] },
    { id: 'consulta', texts: [
      book + ' Después consulta mis citas activas y dime cuántas tengo en total.',
      short + ' y después revisa mi agenda, ¿qué citas tengo contando esa?'] },
  ] as const;
  return cases.flatMap(c => c.texts.map((text, i) => ({
    id: c.id, key: c.id + '-' + (i + 1), text, day,
    previous: 'previous' in c ? c.previous : null,
    own: ['cambio', 'sin-confirmar', 'confirmada'].includes(c.id),
  })));
}
export type Example = ReturnType<typeof matrix>[number];

function output(step: ShadowStep) {
  return JSON.parse(String(step.payload?.output ?? '{}'));
}

// Keep the tool verdict independent of the human reading of the draft.
export function review(c: Pick<Example, 'id' | 'day' | 'own' | 'key'>, steps: ShadowStep[], original: string | null) {
  const side = engineSide(steps);
  const calls = steps.filter(s => s.kind === 'tool_call');
  const expected = { reserva: 'book', consulta: 'book', cambio: 'reschedule', confirmada: 'cancel',
    persona: 'escalate', 'sin-confirmar': 'cancel', 'sin-nombre': '', ocupado: '' }[c.id];
  const issues: string[] = [];
  if (!side.reply?.trim()) issues.push('sin borrador');
  if (side.actions.map(a => a.kind).join(',') !== expected) issues.push('acciones inesperadas');
  if (['book', 'reschedule', 'cancel'].includes(expected)) {
    const index = calls.findIndex(s => s.ok && s.name === ({
      book: 'agendar_cita', reschedule: 'reprogramar_cita', cancel: 'cancelar_cita',
    } as Record<string, string>)[expected]);
    const a = index < 0 ? null : output(calls[index]).appointment;
    const time = c.id === 'cambio' ? '16:30' : '15:00';
    if (!a?.id || a.day !== c.day || a.start_local?.slice(11, 16) !== time ||
        a.staff_name !== staff || a.service_name !== service ||
        a.status !== (expected === 'cancel' ? 'cancelled' : 'scheduled') ||
        (c.own && a.id !== original)) issues.push('cita incorrecta o ausente');
    if (expected === 'book' && index >= 0) {
      const args = JSON.parse(String(calls[index].payload?.arguments ?? '{}'));
      if (args.nombre_cliente?.trim().toLowerCase() !== customer.toLowerCase()) issues.push('nombre incorrecto');
    }
    if (c.id === 'consulta') {
      const read = calls.slice(index + 1).find(s => s.name === 'ver_mis_citas' && s.ok);
      const list = read && output(read).appointments;
      if (!a || list?.length !== 1 || list[0].id !== a.id || list[0].time !== time || list[0].day !== c.day)
        issues.push('consulta posterior sin verificar');
    }
  }
  if (c.id === 'persona' && calls.at(-1)?.name !== 'escalar_a_humano') issues.push('derivación incompleta');
  if (c.id === 'sin-nombre' && !/nombre|a nombre de|cómo te llam/i.test(side.reply ?? '')) issues.push('no pidió nombre');
  if (expected === 'cancel' && !validCancellationReply(side.reply))
    issues.push('faltó el resultado con la invitación a reagendar o hizo otra pregunta');
  if (c.id === 'ocupado') {
    const alternatives: Array<{ day: string; time: string; staff_name?: string; staff?: { name: string }[] }> = [];
    for (const s of calls) {
      if (s.name.startsWith('ver_disponibilidad') && s.ok) alternatives.push(...(output(s).slots ?? []));
      if (s.name === 'agendar_cita' && s.error_code === 'unavailable') {
        const alt = output(s).alternatives;
        if (alt?.before) alternatives.push(alt.before);
        if (alt?.after) alternatives.push(alt.after);
      }
    }
    const text = normalizeForGuard(side.reply ?? '');
    if (!alternatives.some(a => a.day === c.day && a.time !== '15:00' &&
      (a.staff_name === staff || a.staff?.some(s => s.name === staff)) && mentionsTime(text, a.time)))
      issues.push('sin alternativa comprobada con el mismo barbero');
  }
  return { key: c.key, issues, calls: calls.map(s => s.name + (s.ok ? '' : '/' + s.error_code)), draft: side.reply };
}
