import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { computeAnchoredPosition, type AnchorRect } from '../../web/lib/popoverPosition.js';

const VIEWPORT = { width: 1200, height: 800 };
const rect = (left: number, top: number, w = 90, h = 30): AnchorRect => ({ left, top, right: left + w, bottom: top + h });

test('JP-9b popover: a right-aligned card near the right edge stays fully inside the viewport', () => {
  // Trigger flush against the right edge — the "Más filtros" clipping bug.
  const pos = computeAnchoredPosition({
    trigger: rect(1180, 100),
    content: { width: 256, naturalHeight: 200 },
    viewport: VIEWPORT,
    align: 'right',
    margin: 8,
  });
  assert.ok(pos.left >= 8, `left ${pos.left} ≥ margin`);
  assert.ok(pos.left + 256 <= VIEWPORT.width - 8, `right edge ${pos.left + 256} ≤ viewport - margin`);
  assert.equal(pos.placement, 'below', 'plenty of room below → opens below');
  assert.equal(pos.top, 130 + 6, 'top = trigger bottom + gap');
});

test('JP-9b popover: a card near the left edge is clamped to the left margin', () => {
  const pos = computeAnchoredPosition({
    trigger: rect(2, 100),
    content: { width: 256, naturalHeight: 200 },
    viewport: VIEWPORT,
    align: 'left',
    margin: 8,
  });
  assert.ok(pos.left >= 8, 'never crosses the left edge');
  assert.ok(pos.left + 256 <= VIEWPORT.width - 8);
});

test('JP-9b popover: flips above when there is no room below but room above', () => {
  // Trigger near the bottom: little room below, lots above → flip up.
  const pos = computeAnchoredPosition({
    trigger: rect(100, 740, 90, 30), // bottom = 770, viewport 800 → only 30px - margin below
    content: { width: 256, naturalHeight: 300 },
    viewport: VIEWPORT,
    align: 'right',
    margin: 8,
  });
  assert.equal(pos.placement, 'above');
  assert.ok(pos.top >= 8, `top ${pos.top} ≥ margin`);
  assert.ok(pos.top < 740, 'opens above the trigger');
});

test('JP-9b popover: a tall card gets a maxHeight so it scrolls instead of overflowing', () => {
  const pos = computeAnchoredPosition({
    trigger: rect(100, 100, 90, 30),
    content: { width: 256, naturalHeight: 5000 }, // taller than the viewport
    viewport: VIEWPORT,
    align: 'right',
    margin: 8,
  });
  assert.ok(pos.maxHeight <= VIEWPORT.height, 'bounded by the viewport');
  assert.ok(pos.maxHeight > 0);
});
