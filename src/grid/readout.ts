import type { Region, Shape } from '../contracts/experiment.js';
import { Field } from './field.js';

export class Sum {
  private accum = 0;
  private correction = 0;

  add(value: number): void {
    const next = value - this.correction;
    const combined = this.accum + next;
    this.correction = (combined - this.accum) - next;
    this.accum = combined;
  }

  get total(): number {
    return this.accum;
  }
}

export interface WindowEnergy {
  id: string;
  energy: number;
  fraction: number;
  centroid: { x: number; y: number } | null;
  peak: { x: number; y: number; energy: number } | null;
}

export interface Measurement {
  energy: number;
  regions: WindowEnergy[];
  unobservedEnergy: number;
}

interface Partial {
  region: Region;
  sum: Sum;
  weightedX: Sum;
  weightedY: Sum;
  peak: WindowEnergy['peak'];
}

export function power(re: number, im: number): number {
  return re * re + im * im;
}

export function energy(field: Field): number {
  const result = new Sum();
  for (let y = 0; y < field.height; y++) {
    for (let x = 0; x < field.width; x++) {
      const cell = field.index(x, y);
      result.add(power(field.re[cell]!, field.im[cell]!));
    }
  }
  return result.total;
}

export class Readout {
  private readonly coverage: number[][];

  constructor(readonly shape: Shape, private readonly regions: readonly Region[]) {
    this.coverage = Array.from({ length: shape.height }, (_, y) =>
      regions.map((region, index) => ({ region, index }))
        .filter(({ region }) => region.top <= y && y < region.bottom)
        .map(({ index }) => index));
  }

  measure(field: Field): Measurement {
    const partials: Partial[] = this.regions.map(region => ({
      region,
      sum: new Sum(),
      weightedX: new Sum(),
      weightedY: new Sum(),
      peak: null,
    }));
    const total = new Sum();
    const outside = new Sum();
    for (let y = 0; y < field.height; y++) {
      const group = this.coverage[y]!;
      for (let x = 0; x < field.width; x++) {
        const pos = field.index(x, y);
        const value = power(field.re[pos]!, field.im[pos]!);
        total.add(value);
        let observed = false;
        for (const i of group) {
          const item = partials[i]!;
          if (x < item.region.left || x >= item.region.right) {
            continue;
          }
          observed = true;
          item.sum.add(value);
          item.weightedX.add(value * (x + 0.5));
          item.weightedY.add(value * (y + 0.5));
          if (value > 0 && (item.peak === null || value > item.peak.energy)) {
            item.peak = { x, y, energy: value };
          }
        }
        if (!observed) {
          outside.add(value);
        }
      }
    }
    return {
      energy: total.total,
      unobservedEnergy: outside.total,
      regions: partials.map(item => {
        const value = item.sum.total;
        return {
          id: item.region.id,
          energy: value,
          fraction: total.total === 0 ? 0 : value / total.total,
          centroid: value === 0 ? null : { x: item.weightedX.total / value, y: item.weightedY.total / value },
          peak: item.peak,
        };
      }),
    };
  }
}
