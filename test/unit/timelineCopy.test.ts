import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { timelineCopy, TIMELINE_FILTERS } from '../../web/lib/timelineCopy.js';
import { contactDisplayName, agendaDateKey } from '../../web/lib/contactShared.js';

/**
 * The C-4 unified-timeline COPY module + shared pure helpers. These are the one place
 * timeline wording + the source-bucketing live; a wrong bucket would break the API
 * filter push-down (a "Notes" filter must request only the 'note' source).
 */

test('timelineCopy maps every kind to its source bucket + a factual title', () => {
  assert.equal(timelineCopy('conversation').source, 'conversation');
  assert.equal(timelineCopy('note').source, 'note');
  for (const k of ['appointment_created', 'appointment_completed', 'appointment_no_show', 'appointment_cancelled']) {
    assert.equal(timelineCopy(k).source, 'appointment', `${k} → appointment source`);
  }
  // The CRM facts all live in the single 'activity' API source. (§5 retired task_* / owner_changed.)
  for (const k of ['tag_added', 'tag_removed', 'stage_changed', 'contact_merged', 'consent_changed', 'origin_set', 'attribution_touch']) {
    assert.equal(timelineCopy(k).source, 'activity', `${k} → activity source`);
  }
  // Factual titles, in the product's language (Spanish). The stored `kind` stays
  // English because it is storage; the words a human reads are not.
  assert.equal(timelineCopy('appointment_created').title, 'Cita agendada');
  assert.equal(timelineCopy('appointment_no_show').title, 'No asistió');
  assert.equal(timelineCopy('stage_changed').title, 'Cambio de etapa', 'Spanish, no «stage»');
});

test('timelineCopy: every kind is really mapped — no raw key leaks to the screen', () => {
  // The fallback exists for kinds the platform has not seen yet. A KNOWN kind resolving
  // to it (or to its own key) means an entry renders as storage in the timeline.
  const known = [
    'conversation', 'note',
    'appointment_created', 'appointment_rescheduled', 'appointment_confirmed',
    'appointment_completed', 'appointment_cancelled', 'appointment_no_show',
    'tag_added', 'tag_removed', 'stage_changed', 'contact_merged', 'consent_changed',
    'origin_set', 'attribution_touch',
  ];
  const fallbackTitle = timelineCopy('__definitely_not_a_kind__').title;
  for (const k of known) {
    const t = timelineCopy(k).title;
    assert.ok(t.length > 0, `${k} has a title`);
    assert.notEqual(t, k, `${k} does not render its own key`);
    assert.notEqual(t, fallbackTitle, `${k} is mapped, not falling back`);
  }
  // Titles are short — they sit on one line beside a timestamp.
  for (const k of known) assert.ok(timelineCopy(k).title.length <= 30, `${k} title stays short`);
});

test('timelineCopy weight: appointments/conversations/notes substantive; CRM facts quiet', () => {
  for (const k of ['conversation', 'note', 'appointment_created']) {
    assert.equal(timelineCopy(k).weight, 'substantive', `${k} substantive`);
  }
  for (const k of ['tag_added', 'consent_changed']) {
    assert.equal(timelineCopy(k).weight, 'quiet', `${k} quiet`);
  }
});

test('timelineCopy falls back safely for an unknown kind (never throws)', () => {
  const c = timelineCopy('something_new_from_the_future');
  assert.equal(c.source, 'activity');
  assert.ok(c.title.length > 0);
});

test('TIMELINE_FILTERS: All is null; each other chip pushes exactly one valid source', () => {
  const valid = new Set(['conversation', 'appointment', 'note', 'activity']);
  assert.equal(TIMELINE_FILTERS[0].label, 'Todo');
  assert.equal(TIMELINE_FILTERS[0].sources, null);
  const covered = new Set<string>();
  for (const f of TIMELINE_FILTERS.slice(1)) {
    assert.ok(Array.isArray(f.sources) && f.sources.length === 1, `${f.label} pushes exactly one source`);
    assert.ok(valid.has(f.sources![0]), `${f.label} → a real TimelineSource`);
    covered.add(f.sources![0]);
  }
  // Every API source is reachable from some chip.
  assert.deepEqual([...covered].sort(), ['activity', 'appointment', 'conversation', 'note']);
});

test('contactDisplayName: a real name, else @usuario, else «Sin nombre» — never a phone or a channel id', () => {
  assert.equal(contactDisplayName({ name: 'Ana', whatsappUsername: 'ana.g' }), 'Ana');
  assert.equal(contactDisplayName({ name: '  ', whatsappUsername: 'ana.g' }), '@ana.g', 'blank name → the handle');
  assert.equal(contactDisplayName({ name: '+573001112233', whatsappUsername: null }), 'Sin nombre', 'a phone is never the title');
  assert.equal(contactDisplayName({ name: 'CO.STGC1A2B3C4D', whatsappUsername: null }), 'Sin nombre', 'a BSUID stored as the name is never the title');
  assert.equal(contactDisplayName({ name: null, whatsappUsername: null }), 'Sin nombre');
});

test('agendaDateKey returns the YYYY-MM-DD of an ISO instant', () => {
  assert.equal(agendaDateKey('2026-08-05T14:30:00.000Z'), '2026-08-05');
});
