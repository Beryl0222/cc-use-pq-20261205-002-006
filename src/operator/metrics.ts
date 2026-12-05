import type { Tolerance } from '../contracts/experiment.js';
import { Field } from '../grid/field.js';
import { type Measurement, Sum } from '../grid/readout.js';

export interface ErrorAt {
  x: number;
  y: number;
  absolute: number;
  tolerance: number;
  actual: [number, number];
  reference: [number, number];
  score: number;
}

export interface FieldError {
  failing: number;
  total: number;
  maxAbsolute: number;
  rms: number;
  normalizedL2: number;
  worst: ErrorAt;
}

export function compareFields(candidate: Field, reference: Field, tolerance: Tolerance): FieldError {
  const total = candidate.width * candidate.height;
  const squared = new Sum();
  const norm = new Sum();
  let failing = 0;
  let maxAbsolute = 0;
  let worst: ErrorAt | undefined;
  for (let y = 0; y < candidate.height; y++) {
    for (let x = 0; x < candidate.width; x++) {
      const a = candidate.index(x, y);
      const b = reference.index(x, y);
      const actual: [number, number] = [candidate.re[a]!, candidate.im[a]!];
      const target: [number, number] = [reference.re[b]!, reference.im[b]!];
      const absolute = Math.hypot(actual[0] - target[0], actual[1] - target[1]);
      const magnitude = Math.hypot(target[0], target[1]);
      const allowed = tolerance.abs + tolerance.rel * magnitude;
      const score = absolute / Math.max(allowed, tolerance.denominator);
      squared.add(absolute * absolute);
      norm.add(magnitude * magnitude);
      maxAbsolute = Math.max(absolute, maxAbsolute);
      if (absolute > allowed) {
        failing++;
      }
      if (!worst || score > worst.score || (score === worst.score && absolute > worst.absolute)) {
        worst = { x, y, absolute, tolerance: allowed, actual, reference: target, score };
      }
    }
  }
  return {
    failing,
    total,
    maxAbsolute,
    rms: Math.sqrt(squared.total / total),
    normalizedL2: Math.sqrt(squared.total) / Math.max(Math.sqrt(norm.total), tolerance.denominator),
    worst: worst!,
  };
}

export interface EnergyError {
  id: string;
  absolute: number;
  permitted: number;
  passed: boolean;
}

function change(id: string, measured: number, expected: number, scale: number, tolerance: Tolerance): EnergyError {
  const absolute = Math.abs(measured - expected);
  const permitted = tolerance.energy * Math.max(scale, tolerance.denominator);
  return {
    id,
    absolute,
    permitted,
    passed: absolute <= permitted,
  };
}

export function compareEnergy(actual: Measurement, expected: Measurement, tolerance: Tolerance): EnergyError[] {
  const scale = expected.energy;
  return [
    change('total', actual.energy, scale, scale, tolerance),
    change('unobserved', actual.unobservedEnergy, expected.unobservedEnergy, scale, tolerance),
    ...actual.regions.map((row, i) => change('region:' + row.id, row.energy, expected.regions[i]!.energy, scale, tolerance)),
  ];
}
