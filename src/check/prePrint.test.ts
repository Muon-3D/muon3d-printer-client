// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluatePrePrint, firstUnchecked, prePrintFacts, prePrintRequirements, type PrePrintFacts, type PrePrintRequirements } from './prePrint.ts';

const requirements: PrePrintRequirements = { material: 'PLA', nozzleMm: 0.4, bed: [0, 0, 200, 180], grams: 20 };
const facts: PrePrintFacts = {
  online: true, printerReady: true, state: 'standby', loaded: true, material: 'pla', nozzleMm: 0.4,
  bed: [0, 0, 220, 220], grams: 40, spoolId: 6,
};
const good = evaluatePrePrint(requirements, facts);
const plate = good.find(check => check.id === 'plate')!;

test('reads job dimensions, material, nozzle and grams from sliced bytes', () => {
  const bytes = new TextEncoder().encode([
    '; filament_type = PLA', '; nozzle_diameter = 0.4', '; printable_area = 0x0,200x0,200x180,0x180',
    '; total filament used [g] = 20',
  ].join('\n'));
  assert.deepEqual(prePrintRequirements(bytes), requirements);
  assert.equal(prePrintRequirements(new TextEncoder().encode('; nozzle_diameter = 0.4,0.6')).nozzleMm, null);
});

test('all telemetry can pass but a plate still needs explicit confirmation', () => {
  assert.equal(firstUnchecked(good, {})?.id, 'plate');
  assert.equal(firstUnchecked(good, { plate: plate.evidence }), undefined);
});

for (const [id, data] of [
  ['online', { online: false }],
  ['idle', { state: 'printing' }],
  ['material', { material: 'ABS' }],
  ['material', { loaded: false }],
  ['nozzle', { nozzleMm: 0.6 }],
  ['bed', { bed: [0, 0, 190, 180] }],
  ['amount', { grams: 0 }],
] satisfies Array<[string, Partial<PrePrintFacts>]>) {
  test(`blocks ${id} with ${Object.keys(data).join(', ')} from the printer`, () => {
    const checks = evaluatePrePrint(requirements, { ...facts, ...data });
    const blocked = firstUnchecked(checks, { plate: plate.evidence });
    assert.equal(blocked?.id, id);
    assert.equal(blocked?.state, 'block');
    assert.ok(blocked?.evidence);
    assert.ok(blocked?.fix);
  });
}

test('missing material or spool weight needs evidence-specific manual confirmation', () => {
  const checks = evaluatePrePrint(requirements, { ...facts, material: null, grams: null });
  const material = firstUnchecked(checks, { plate: plate.evidence });
  assert.equal(material?.id, 'material');
  assert.equal(material?.state, 'confirm');
  const amount = firstUnchecked(checks, { plate: plate.evidence, material: material?.evidence });
  assert.equal(amount?.id, 'amount');
  assert.equal(amount?.state, 'confirm');
  assert.equal(firstUnchecked(checks, { plate: plate.evidence, material: material?.evidence, amount: amount?.evidence }), undefined);
  assert.equal(firstUnchecked(checks, { plate: plate.evidence, material: material?.evidence, amount: 'another file' })?.id, 'amount');
});

test('a printer with no bed or nozzle report cannot pass those checks', () => {
  const checks = evaluatePrePrint(requirements, prePrintFacts({ webhooks: { state: 'ready' }, print_stats: { state: 'standby' } }, null, true));
  assert.equal(checks.find(check => check.id === 'nozzle')?.state, 'block');
  assert.equal(checks.find(check => check.id === 'bed')?.state, 'block');
});
