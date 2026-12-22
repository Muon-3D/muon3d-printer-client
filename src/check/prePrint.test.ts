// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluatePrePrint, firstUnchecked, prePrintFacts, prePrintRequirements, type PrePrintFacts, type PrePrintRequirements } from './prePrint.ts';
import { printExtents } from './extents.ts';

const requirements: PrePrintRequirements = { material: 'PLA', nozzleMm: 0.4, extents: { bounds: [50, 40, 150, 140], travel: null, unread: null }, grams: 20 };
const facts: PrePrintFacts = {
  online: true, printerReady: true, state: 'standby', loaded: true, material: 'pla', nozzleMm: 0.4,
  reach: [0, 0, 220, 220], grams: 40, spoolId: 6,
};
const good = evaluatePrePrint(requirements, facts);
const plate = good.find(check => check.id === 'plate')!;

const encode = (lines: string[]) => new TextEncoder().encode(lines.join('\n'));
/** A sliced file: the slicer's settings lines, a travel, then the outline of a rectangle. `declared` is the profile's bed. */
const square = (x0: number, y0: number, x1: number, y1: number, declared = '0x0,200x0,200x180,0x180') => encode([
  'G90', 'M83', `G0 X${x0} Y${y0}`, `G1 X${x1} E1`, `G1 Y${y1} E1`, `G1 X${x0} E1`, `G1 Y${y0} E1`,
  '; filament_type = PLA', '; nozzle_diameter = 0.4', `; printable_area = ${declared}`, '; total filament used [g] = 20',
]);
const extentsOf = async (...lines: string[]) => (await prePrintRequirements(encode(lines))).extents;
const bedCheck = async (bytes: Uint8Array, reach: PrePrintFacts['reach']) =>
  evaluatePrePrint(await prePrintRequirements(bytes), { ...facts, reach }).find(check => check.id === 'bed')!;

test('reads material, nozzle, grams and the real extents from sliced bytes', async () => {
  const { extents, ...read } = await prePrintRequirements(square(50, 40, 150, 140));
  assert.deepEqual({ ...read, extents: { bounds: extents.bounds, unread: extents.unread } }, { ...requirements, extents: { bounds: [50, 40, 150, 140], unread: null } });
  assert.equal((await prePrintRequirements(encode(['; nozzle_diameter = 0.4,0.6']))).nozzleMm, null);
});

/** A B0 board: it reaches X 0..200.1, Y -10..174.1. */
const B0: PrePrintFacts['reach'] = [0, -10, 200.1, 174.1];

test('a 100 mm part sliced for a 180 mm bed prints on a printer that reaches 174.1 mm', async () => {
  assert.equal((await bedCheck(square(50, 40, 150, 140), B0)).state, 'pass');
});

test('a 176 mm part is refused there with the distance, and passes where the printer reaches 180.1 mm', async () => {
  const refused = await bedCheck(square(50, 0, 150, 176), B0);
  assert.equal(refused.state, 'block');
  assert.equal(refused.evidence.split('. ')[0], 'The print is 1.9 mm too long at the back for this printer');
  assert.equal((await bedCheck(square(50, 0, 150, 176), [0, -1.5, 200.1, 180.1])).state, 'pass');
});

test('every side that does not fit is named', async () => {
  const check = await bedCheck(square(-2, -11, 201, 100), B0);
  assert.match(check.evidence, /2 mm too wide at the left, 0\.9 mm too wide at the right and 1 mm too long at the front/);
});

test('the declared bed never refuses, and is not needed', async () => {
  assert.equal((await bedCheck(square(50, 40, 150, 140, '0x0,999x0,999x999,0x999'), B0)).state, 'pass');
  assert.equal((await bedCheck(encode(['G90', 'M83', 'G0 X1 Y1', 'G1 X20 Y20 E1']), B0)).state, 'pass');
});

test('a brim that pushes a fitting part over the edge is refused', async () => {
  const part = ['G90', 'M83', ';TYPE:Outer wall', 'G0 X50 Y20', 'G1 X150 Y170 E5'];
  assert.equal((await bedCheck(encode(part), B0)).state, 'pass');
  const brim = [...part, ';TYPE:Brim', 'G0 X45 Y175', 'G1 X155 E3'];
  assert.match((await bedCheck(encode(brim), B0)).evidence, /0\.9 mm too long at the back/);
});

test('the tolerance is below the last decimal a slicer writes', async () => {
  assert.equal((await bedCheck(square(0, -10, 200.1, 174.1), B0)).state, 'pass');
  assert.equal((await bedCheck(square(0, 0, 200.1, 174.101), B0)).state, 'block');
});

test('travels and retractions are not the print; purge lines in custom start G-code are', async () => {
  assert.deepEqual((await extentsOf('G90', 'M83', 'G0 X-50 Y900', 'G1 X-40 E-1', ';TYPE:Custom', 'G0 X130 Y-1.5',
    'G1 X199.5 E20', 'G1 E2', 'G0 X500')).bounds, [130, -1.5, 199.5, -1.5]);
});

test('relative moves, absolute and relative extrusion, and G92 offsets are followed', async () => {
  assert.deepEqual((await extentsOf('G90', 'G0 X10 Y10', 'G91', 'G1 X5 Y6 E1', 'G1 X5 E1')).bounds, [10, 10, 20, 16]);
  // M82: E is a position; going back is a retraction, and G92 E0 restarts it.
  assert.deepEqual((await extentsOf('G90', 'M82', 'G92 E0', 'G0 X10 Y10', 'G1 X20 E2', 'G1 X90 E1', 'G92 E0',
    'G1 X95 E0.5')).bounds, [10, 10, 95, 10]);
  // G92 moves the numbers, not the head: the head is at 100 when the file calls it 0.
  assert.deepEqual((await extentsOf('G90', 'M83', 'G0 X100 Y50', 'G92 X0', 'G1 X10 E1')).bounds, [100, 50, 110, 50]);
});

test('arcs count the whole curve, not only their ends', async () => {
  // Counter-clockwise from the bottom of a circle of radius 10 to its top: it bulges to the right.
  assert.deepEqual((await extentsOf('G90', 'M83', 'G0 X50 Y40', 'G3 X50 Y60 I0 J10 E1')).bounds, [50, 40, 60, 60]);
  assert.deepEqual((await extentsOf('G90', 'M83', 'G0 X50 Y40', 'G2 X50 Y60 I0 J10 E1')).bounds, [40, 40, 50, 60]);
  // No X or Y: a full turn.
  assert.deepEqual((await extentsOf('G90', 'M83', 'G0 X50 Y40', 'G3 I0 J10 E1')).bounds, [40, 40, 60, 60]);
});

test('comments, line endings, line numbers, lower case and packed words are read', async () => {
  const bytes = new TextEncoder().encode('G90\r\nM83 ; relative\r\n; G1 X900 E1\r\n  g0x10y10 ; X900\r\nN4 G01 X 20 E.5;X900\r\n');
  const { bounds, unread } = (await prePrintRequirements(bytes)).extents;
  assert.deepEqual({ bounds, unread }, { bounds: [10, 10, 20, 10], unread: null });
});

for (const [name, lines] of [
  ['no printing moves', ['; nothing']],
  ['a binary file', ['GCDE\u0001\u0000\u0007']],
  ['a print before the position is known', ['M83', 'G1 X10 E1']],
  ['a relative move after homing', ['G90', 'M83', 'G0 X1 Y1', 'G28', 'G91', 'G1 X5 Y5 E1']],
  ['a shifted G-code origin', ['SET_GCODE_OFFSET X=5', 'G90', 'M83', 'G0 X1 Y1', 'G1 X5 E1']],
  ['a restored state', ['G90', 'M83', 'G0 X1 Y1', 'RESTORE_GCODE_STATE NAME=a', 'G1 X5 E1']],
  ['inches', ['G20', 'G90', 'M83', 'G0 X1 Y1', 'G1 X5 E1']],
  ['an arc by radius', ['G90', 'M83', 'G0 X1 Y1', 'G2 X5 Y5 R4 E1']],
  ['a relative arc', ['G90', 'M83', 'G0 X1 Y1', 'G91', 'G2 X5 Y5 I2 J2 E1']],
  ['an arc out of the XY plane', ['G90', 'M83', 'G0 X1 Y1', 'G18', 'G2 X5 Y5 I2 J2 E1']],
  ['a word with no number', ['G90', 'M83', 'G0 X1 Y1', 'G1 X E1']],
] satisfies Array<[string, string[]]>) {
  test(`${name} is a warning to confirm, not a pass or a refusal`, async () => {
    const check = await bedCheck(encode(lines), B0);
    assert.equal(check.state, 'confirm');
    assert.match(check.evidence, /Could not work out how far this print reaches/);
    assert.ok(check.fix);
  });
}

test('a Z offset in the file does not make the extents unreadable', async () => {
  assert.equal((await extentsOf('SET_GCODE_OFFSET Z_ADJUST=0.02', 'SET_GCODE_OFFSET X_ADJUST=0 Y_ADJUST=0.0', 'G90', 'M83', 'G0 X1 Y1', 'G1 X5 E1')).unread, null);
});

test('homing one axis keeps the other, whatever the comment says', async () => {
  assert.equal((await extentsOf('G90', 'M83', 'G0 X1 Y1', 'G28 Y ; not x', 'G0 Y5', 'G1 Y9 E1')).unread, null);
  assert.ok((await extentsOf('G90', 'M83', 'G0 X1 Y1', 'G28 ; home x', 'G0 X5', 'G1 X9 E1')).unread);
});

test('a print already known not to fit is refused even when the rest cannot be read', async () => {
  const check = await bedCheck(encode(['G90', 'M83', 'G0 X1 Y1', 'G1 Y178 E1', 'G20']), B0);
  assert.equal(check.state, 'block');
});

const PRINT = ['G90', 'M83', 'G0 X50 Y50', 'G1 X100 E2'];

test('a travel past the reach is a warning with the line and the distance, not a refusal', async () => {
  const check = await bedCheck(encode([...PRINT, 'G0 X10 Y900']), B0);
  assert.equal(check.state, 'confirm');
  assert.match(check.evidence, /Line 5 moves the head 725\.9 mm past the back of the reach/);
});

test('a travel arc that bulges past the reach is a warning too', async () => {
  const check = await bedCheck(encode([...PRINT, 'G0 X199 Y50', 'G3 X199 Y60 I0 J5']), B0);
  assert.equal(check.state, 'confirm');
  assert.match(check.evidence, /Line 6 moves the head 3\.9 mm past the right/);
});

test('E is followed through relative moves, so it cannot hide extrusion', async () => {
  assert.equal((await extentsOf('G90', 'M82', 'G92 E0', 'G0 X10 Y10', 'G1 X20 E100', 'M83', 'G1 E-5', 'M82', 'G1 X300 E98')).bounds?.[2], 300);
});

for (const [name, move] of [['extruding', 'G1 X50 E1'], ['travel', 'G0 X50']]) {
  test(`a relative ${name} move after a macro that may move is a warning`, async () => {
    const check = await bedCheck(encode([...PRINT, 'PARK_RIGHT', 'G91', move]), B0);
    assert.equal(check.state, 'confirm');
    assert.match(check.evidence, /Could not work out/);
  });
}

test('an arc straight after a macro that may move is a warning; after a setting it is not', async () => {
  assert.ok((await extentsOf(...PRINT, 'PARK_RIGHT', 'G3 I0 J2')).unread);
  assert.equal((await extentsOf(...PRINT, 'SET_VELOCITY_LIMIT ACCEL=1000', 'EXCLUDE_OBJECT_START NAME=a', 'G3 I0 J2')).unread, null);
});

for (const command of ['SET_GCODE_OFFSET X=0', 'SET_GCODE_OFFSET Y=0.0', 'SET_GCODE_OFFSET X_ADJUST=0.5']) {
  test(`${command} changes the XY offset the reach was shifted by, so it is a warning`, async () => {
    const check = await bedCheck(encode([command, ...PRINT]), B0);
    assert.equal(check.state, 'confirm');
    assert.match(check.evidence, /G-code origin/);
  });
}

test('a printer that does not report its reach gives a warning to confirm', async () => {
  const check = await bedCheck(square(50, 40, 150, 140), null);
  assert.equal(check.state, 'confirm');
  assert.match(check.evidence, /does not report how far it can reach/);
});

test('the reach is shifted by a G-code offset the printer holds', () => {
  const status = { toolhead: { axis_minimum: [0, -10], axis_maximum: [200, 174] }, gcode_move: { homing_origin: [1, -2, 0.1, 0] } };
  assert.deepEqual(prePrintFacts(status, null, true).reach, [-1, -8, 199, 176]);
});

test('a scan in steps gives the same extents and gives the page its turn', async () => {
  const bytes = square(50, 40, 150, 140);
  let turns = 0;
  const found = await printExtents(bytes, { chunkBytes: 7, pause: async () => { turns++; } });
  assert.deepEqual([found.bounds, found.unread], [[50, 40, 150, 140], null]);
  assert.ok(turns > 5);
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
  ['bed', { reach: [0, 0, 140, 180] }],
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

test('a printer with no reach or nozzle report cannot pass those checks', () => {
  const checks = evaluatePrePrint(requirements, prePrintFacts({ webhooks: { state: 'ready' }, print_stats: { state: 'standby' } }, null, true));
  assert.equal(checks.find(check => check.id === 'nozzle')?.state, 'block');
  assert.equal(checks.find(check => check.id === 'bed')?.state, 'confirm');
});
