/** Late arrivals: only an explicit choice of an offered start can authorize a move. */
const minute = 60_000;
const clean = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[¿?¡!.,]/g, ' ').trim().replace(/\s+/g, ' ');

const delays = [
  /\bme (?:voy a |estoy )?(?:demoro|demorar|demorando|demore|retrase|retraso|retrasar|retrasando)\b/,
  /\b(?:voy|estoy|vengo|ando) (?:un poco |algo )?(?:tarde|retrasad[oa]|atrasad[oa])\b/,
  /\b(?:llego|llegare|llegaria|llegamos|llegar) (?:un poco |algo |mas )?tarde\b/,
  /\b(?:llevo|tengo) (?:un )?retraso\b|\bno (?:alcanzo a llegar|llego a tiempo)\b|\bvoy en trancon\b/,
  /\b(?:\d+|cinco|diez|quince|veinte|treinta)\s*(?:minutos?|mins?) (?:mas )?(?:tarde|de retraso|de demora)\b/,
  /\b(?:llego|llegare|voy a llegar) en (?:\d+\s*(?:minutos?|mins?)|media hora)\b/,
  /\b(?:llego|llegare|voy a llegar) (?:con )?(?:unos )?(?:\d+|cinco|diez|quince|veinte|treinta)\s*(?:minutos?|mins?) (?:despues|tarde)\b/,
];

export function reportsDelay(text: string): boolean {
  const s = clean(text);
  if (/\bno (?:voy a llegar tarde|me voy a demorar|me demoro|llego tarde)\b/.test(s)) return false;
  return delays.some(re => re.test(s));
}

export function asksException(text: string): boolean {
  return /\b(?:excepcion|esperarme mas|me pueden esperar mas|hablar con|una persona|cancelar|cancela|queja|ya llegue|estoy afuera|manana|otro dia)\b/.test(clean(text));
}

export function arrivalWindow(text: string, start: number, now: number, grace: number) {
  const s = clean(text);
  const words: Record<string, number> = { cinco: 5, diez: 10, quince: 15, veinte: 20, treinta: 30 };
  const m = s.match(/\b(\d{1,3}|cinco|diez|quince|veinte|treinta)\s*(?:minutos?|mins?)\b/);
  const delay = m ? (words[m[1]] ?? Number(m[1])) : /\bmedia hora\b/.test(s) ? 30 : null;
  // "En 15 minutos" is travel from now. "15 minutos tarde" is relative to the original start.
  const relative = /\b(?:en |me demoro |me voy a demorar |me faltan )/.test(s) && !/\b(?:tarde|de retraso)\b/.test(s);
  const eta = delay === null ? now : Math.max(now, (relative ? now : start) + delay * minute);
  const cutoff = start + grace * minute;
  return { cutoff, eta, within: eta <= cutoff, known: delay !== null };
}

export function choice(text: string, labels: string[]): number | 'keep' | 'clarify' {
  const s = clean(text).replace(/([ap]) m\b/g, '$1m');
  if (/^(?:no|no gracias|dejala asi|dejar igual|la misma|no la cambies|si alcanzo|llego a tiempo)$/.test(s)) return 'keep';
  if (/[¿?]/.test(text)) return 'clarify';
  const pick = s.replace(/^(?:si |dale |perfecto )/, '').replace(/(?: por favor| gracias| porfa)$/, '');
  if (/^(?:(?:la )?opcion )?(?:1|la primera|primera)$/.test(pick)) return 0;
  if (labels.length > 1 && /^(?:(?:la )?opcion )?(?:2|la segunda|segunda)$/.test(pick)) return 1;
  if (labels.length === 1 && /^(?:si|dale|acepto|confirmo)$/.test(s)) return 0;
  const hour = pick.match(/^(?:(?:cambiala |reprogramala )?a )?(?:la |las )?(\d{1,2})(?::([0-5]\d))? ?(am|pm)?$/);
  if (hour && (hour[2] !== undefined || /(?:las? |am|pm)/.test(pick))) {
    const matches = labels.map((label, i) => {
      const [h, m] = label.split(':').map(Number);
      const requested = Number(hour[1]);
      const sameHour = hour[3] ? ((h % 12 || 12) === requested && (h < 12 ? 'am' : 'pm') === hour[3])
        : h === requested || (h % 12 || 12) === requested;
      return sameHour && m === Number(hour[2] ?? 0) ? i : -1;
    }).filter(i => i >= 0);
    if (matches.length === 1) return matches[0];
  }
  return 'clarify';
}
