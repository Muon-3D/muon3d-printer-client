// SPDX-License-Identifier: Apache-2.0

export type BedBounds = readonly [minX: number, minY: number, maxX: number, maxY: number];

export interface PrePrintRequirements {
  material: string | null;
  nozzleMm: number | null;
  bed: BedBounds | null;
  grams: number | null;
}

export interface PrePrintFacts {
  online: boolean;
  printerReady: boolean;
  state: string | null;
  loaded: boolean | null;
  material: string | null;
  nozzleMm: number | null;
  bed: BedBounds | null;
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

const RANGE_TOLERANCE_MM = 0.05;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const positive = (value: unknown): number | null => {
  const num = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
  return Number.isFinite(num) && num > 0 ? num : null;
};

function bounds(x0: unknown, y0: unknown, x1: unknown, y1: unknown): BedBounds | null {
  if (typeof x0 !== 'number' || typeof y0 !== 'number' || typeof x1 !== 'number' || typeof y1 !== 'number') return null;
  if (![x0, y0, x1, y1].every(Number.isFinite) || x0 >= x1 || y0 >= y1) return null;
  return [x0, y0, x1, y1];
}

function area(value: string | undefined): BedBounds | null {
  if (!value) return null;
  const points = value.split(',').map(point => /^\s*(-?\d+(?:\.\d+)?)x(-?\d+(?:\.\d+)?)\s*$/.exec(point));
  const valid = (point: RegExpExecArray | null): point is RegExpExecArray => point !== null;
  if (points.length < 3 || points.length > 64 || !points.every(valid)) return null;
  const x = points.map(point => Number(point[1]));
  const y = points.map(point => Number(point[2]));
  return bounds(Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y));
}

/** Read requirements from the same bytes that will be uploaded. A multi-tool nozzle/material list is unsupported. */
export function prePrintRequirements(bytes: Uint8Array): PrePrintRequirements {
  const decoder = new TextDecoder();
  const head = decoder.decode(bytes.subarray(0, 64 * 1024));
  const tail = decoder.decode(bytes.subarray(Math.max(0, bytes.length - 512 * 1024)));
  const entries = new Map(
    [...tail.matchAll(/^;\s*(filament_type|nozzle_diameter|printable_area)\s*=\s*([^\r\n]+)$/gm)]
      .map(match => [match[1], match[2].trim()]),
  );
  const material = entries.get('filament_type')?.replace(/^"(.*)"$/, '$1').trim();
  const mass = /^;\s*(?:total )?filament used \[g\]\s*=\s*([0-9.]+)\s*$/im;
  const grams = positive(mass.exec(tail)?.[1] ?? mass.exec(head)?.[1]);
  return {
    material: material && material.length <= 64 && !/[,;]/.test(material) ? material : null,
    nozzleMm: positive(entries.get('nozzle_diameter')),
    bed: area(entries.get('printable_area')),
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
    bed: bounds(min[0], min[1], max[0], max[1]),
    grams: typeof remaining === 'number' && remaining >= 0 && Number.isFinite(remaining) ? remaining : null,
    spoolId: positive(spool.id),
  };
}

const textBed = (bed: BedBounds) => `X ${bed[0]}–${bed[2]}, Y ${bed[1]}–${bed[3]} mm`;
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

  const needed = requirements.bed;
  const bed = facts.bed;
  const fits = needed !== null && bed !== null &&
    needed[0] >= bed[0] - RANGE_TOLERANCE_MM && needed[1] >= bed[1] - RANGE_TOLERANCE_MM &&
    needed[2] <= bed[2] + RANGE_TOLERANCE_MM && needed[3] <= bed[3] + RANGE_TOLERANCE_MM;
  add('bed', 'Bed dimensions', fits ? 'pass' : 'block',
    `Job profile: ${needed ? textBed(needed) : 'unknown'}. Printer: ${bed ? textBed(bed) : 'unknown'}.`,
    fits ? '' : 'Select the correct bed and re-slice, or choose a compatible printer.');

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
