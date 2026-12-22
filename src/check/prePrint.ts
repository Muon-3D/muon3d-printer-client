// SPDX-License-Identifier: Apache-2.0
import { printExtents, type Extents, type PrintExtents } from './extents.ts';

export type { Extents, PrintExtents };

export interface PrePrintRequirements {
  material: string | null;
  nozzleMm: number | null;
  /** Read from the moves (extents.ts), never from the profile's declared bed. */
  extents: PrintExtents;
  grams: number | null;
}

export interface PrePrintFacts {
  online: boolean;
  printerReady: boolean;
  state: string | null;
  loaded: boolean | null;
  material: string | null;
  nozzleMm: number | null;
  /** How far the nozzle can go, in the file's coordinates; null when the printer does not say. */
  reach: Extents | null;
  grams: number | null;
  spoolId: number | null;
}

export interface PrePrintCheck {
  id: 'online' | 'idle' | 'plate' | 'material' | 'nozzle' | 'bed' | 'amount';
  label: string;
  state: 'pass' | 'block' | 'confirm';
  evidence: string;
  fix: string;
}

/**
 * Half the last decimal of a slicer's XY words. A file that writes 174.101 for a printer that reaches 174.1 is
 * refused (the firmware would stop there too); only the rounding of sums of relative moves and arcs is forgiven.
 */
const TOLERANCE_MM = 0.0005;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const positive = (value: unknown): number | null => {
  const num = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
  return Number.isFinite(num) && num > 0 ? num : null;
};

function bounds(x0: unknown, y0: unknown, x1: unknown, y1: unknown): Extents | null {
  if (typeof x0 !== 'number' || typeof y0 !== 'number' || typeof x1 !== 'number' || typeof y1 !== 'number') return null;
  if (![x0, y0, x1, y1].every(Number.isFinite) || x0 >= x1 || y0 >= y1) return null;
  return [x0, y0, x1, y1];
}

/** Read requirements from the same bytes that will be uploaded. A multi-tool nozzle/material list is unsupported. */
export async function prePrintRequirements(bytes: Uint8Array): Promise<PrePrintRequirements> {
  const decoder = new TextDecoder();
  const head = decoder.decode(bytes.subarray(0, 64 * 1024));
  const tail = decoder.decode(bytes.subarray(Math.max(0, bytes.length - 512 * 1024)));
  const entries = new Map(
    [...tail.matchAll(/^;\s*(filament_type|nozzle_diameter)\s*=\s*([^\r\n]+)$/gm)]
      .map(match => [match[1], match[2].trim()]),
  );
  const material = entries.get('filament_type')?.replace(/^"(.*)"$/, '$1').trim();
  const mass = /^;\s*(?:total )?filament used \[g\]\s*=\s*([0-9.]+)\s*$/im;
  const grams = positive(mass.exec(tail)?.[1] ?? mass.exec(head)?.[1]);
  return {
    material: material && material.length <= 64 && !/[,;]/.test(material) ? material : null,
    nozzleMm: positive(entries.get('nozzle_diameter')),
    extents: await printExtents(bytes),
    grams,
  };
}

export function prePrintFacts(statusValue: unknown, spoolValue: unknown, online: boolean): PrePrintFacts {
  const status = record(statusValue);
  const webhook = record(status.webhooks);
  const stats = record(status.print_stats);
  const toolhead = record(status.toolhead);
  const config = record(status.configfile);
  const extruder = record(record(config.settings ?? config.config).extruder);
  const sensor = record(status['filament_switch_sensor filament_sensor_toolhead']);
  const min = Array.isArray(toolhead.axis_minimum) ? toolhead.axis_minimum : [];
  const max = Array.isArray(toolhead.axis_maximum) ? toolhead.axis_maximum : [];
  // A G-code offset the printer holds moves every number in the file by as much.
  const origin = record(status.gcode_move).homing_origin;
  const shift = (axis: number) => Array.isArray(origin) && typeof origin[axis] === 'number' ? origin[axis] as number : 0;
  const less = (value: unknown, axis: number) => typeof value === 'number' ? value - shift(axis) : value;
  const spool = record(spoolValue);
  const material = record(spool.filament).material;
  const remaining = spool.remaining_weight;
  return {
    online,
    printerReady: webhook.state === 'ready',
    state: typeof stats.state === 'string' ? stats.state : null,
    loaded: typeof sensor.filament_detected === 'boolean' ? sensor.filament_detected : null,
    material: typeof material === 'string' && material.trim() ? material.trim() : null,
    nozzleMm: positive(extruder.nozzle_diameter),
    reach: bounds(less(min[0], 0), less(min[1], 1), less(max[0], 0), less(max[1], 1)),
    grams: typeof remaining === 'number' && remaining >= 0 && Number.isFinite(remaining) ? remaining : null,
    spoolId: positive(spool.id),
  };
}

const tidy = (mm: number) => Math.round(mm * 1000) / 1000;
const textBox = (box: Extents) => `X ${tidy(box[0])} to ${tidy(box[2])}, Y ${tidy(box[1])} to ${tidy(box[3])} mm`;

/** How far `box` passes `reach` on each side (left, right, front, back), and which of its four values does. */
function overhangs(box: Extents, reach: Extents) {
  return ([
    { over: reach[0] - box[0], at: 0, side: 'left', wide: 'wide' }, { over: box[2] - reach[2], at: 2, side: 'right', wide: 'wide' },
    { over: reach[1] - box[1], at: 1, side: 'front', wide: 'long' }, { over: box[3] - reach[3], at: 3, side: 'back', wide: 'long' },
  ] as const).filter(({ over }) => over > TOLERANCE_MM);
}

/** Rounded up, so a message never says 0 mm. */
const distance = (mm: number) => Math.ceil((mm - 1e-6) * 10) / 10;

function fitCheck({ bounds: print, travel, unread }: PrintExtents, reach: Extents | null): Omit<PrePrintCheck, 'id' | 'label'> {
  const reached = reach ? `The printer reaches ${textBox(reach)}.` : 'This printer does not report how far it can reach.';
  const over = print && reach
    ? overhangs(print, reach).map(({ over, side, wide }) => `${distance(over)} mm too ${wide} at the ${side}`) : [];
  if (print && over.length) {
    const listed = over.length > 1 ? `${over.slice(0, -1).join(', ')} and ${over[over.length - 1]}` : over[0];
    return {
      state: 'block', evidence: `The print is ${listed} for this printer. The print covers ${textBox(print)}. ${reached}`,
      fix: 'Move or shrink the print and slice again, or choose a printer that reaches further.',
    };
  }
  // A travel puts nothing on the bed, so it warns: the printer stops the print at a move it cannot make.
  const outside = travel && reach ? overhangs(travel.bounds, reach).map(({ over, at, side }) =>
    `Line ${travel.lines[at]} moves the head ${distance(over)} mm past the ${side} of the reach; the printer would stop the print there.`) : [];
  const covered = unread ? `Could not work out how far this print reaches: ${unread}.` : `The print covers ${textBox(print!)}.`;
  const evidence = [...outside, covered, reached].join(' ');
  return !unread && reach && !outside.length ? { state: 'pass', evidence, fix: '' }
    : { state: 'confirm', evidence, fix: 'Check that the print fits this printer, then confirm.' };
}

const materialName = (name: string) => name.trim().toUpperCase();

export function evaluatePrePrint(requirements: PrePrintRequirements, facts: PrePrintFacts): PrePrintCheck[] {
  const result: PrePrintCheck[] = [];
  const add = (id: PrePrintCheck['id'], label: string, state: PrePrintCheck['state'], evidence: string, fix = '') =>
    result.push({ id, label, state, evidence, fix });

  const online = facts.online && facts.printerReady;
  add('online', 'Printer online', online ? 'pass' : 'block',
    online ? 'Printer answered and firmware is ready.' : 'No ready response from the printer.',
    online ? '' : 'Reconnect to the printer and wait for it to become ready.');
  const idle = facts.state === 'standby' || facts.state === 'complete' || facts.state === 'cancelled';
  add('idle', 'Printer idle', idle ? 'pass' : 'block', facts.state ?? 'Job state unavailable.',
    idle ? '' : 'Wait for the current job or clear the printer fault.');

  add('plate', 'Plate clear', 'confirm', 'The printer cannot confirm the plate is empty.', 'Remove any parts and debris, then confirm.');
  const matches = !!(requirements.material && facts.material && materialName(requirements.material) === materialName(facts.material));
  const materialEvidence = `Job: ${requirements.material ?? 'unknown'}. Loaded: ${facts.material ?? 'unknown'}.`;
  if (facts.loaded === false) {
    add('material', 'Filament loaded and matching', 'block', 'The filament sensor is empty.', 'Load the material required by this job.');
  } else if (!requirements.material || (facts.material && !matches)) {
    add('material', 'Filament loaded and matching', 'block', materialEvidence, 'Load the matching filament or re-slice for the installed material.');
  } else {
    add('material', 'Filament loaded and matching', matches && facts.loaded === true ? 'pass' : 'confirm', materialEvidence,
      matches && facts.loaded === true ? '' : `Check that ${requirements.material} is loaded, then confirm.`);
  }

  const nozzleMatches = requirements.nozzleMm !== null && facts.nozzleMm !== null &&
    Math.abs(requirements.nozzleMm - facts.nozzleMm) <= 0.001;
  add('nozzle', 'Nozzle diameter', nozzleMatches ? 'pass' : 'block',
    `Job: ${requirements.nozzleMm ?? 'unknown'} mm. Printer: ${facts.nozzleMm ?? 'unknown'} mm.`,
    nozzleMatches ? '' : 'Check the installed nozzle and printer configuration, then re-slice for that nozzle.');

  const fit = fitCheck(requirements.extents, facts.reach);
  add('bed', 'Fits the printer', fit.state, fit.evidence, fit.fix);

  const amount = `Job: ${requirements.grams ?? 'unknown'} g. Recorded remaining: ${facts.grams ?? 'unknown'} g.`;
  if (requirements.grams === null || facts.grams === null) {
    add('amount', 'Enough filament', 'confirm', amount, 'Verify the slice estimate and available filament, then confirm.');
  } else if (facts.grams < requirements.grams) {
    add('amount', 'Enough filament', 'block', amount, 'Load a spool with enough material for the job.');
  } else {
    add('amount', 'Enough filament', 'pass', amount);
  }
  return result;
}

/** Confirmation is portable only between identical manual checks for the same device and output. */
export function firstUnchecked(checks: readonly PrePrintCheck[], confirmations: Readonly<Partial<Record<PrePrintCheck['id'], string>>>): PrePrintCheck | undefined {
  return checks.find(check => check.state === 'block' ||
    (check.state === 'confirm' && confirmations[check.id] !== check.evidence));
}
