import type { GridConfig, Stage } from '../contracts/experiment.js';
import { Field, product, unit, type Complex } from '../grid/field.js';

export type Propagation = Extract<Stage, { kind: 'propagate' }>;
export type Local = Exclude<Stage, Propagation>;

export function signedBin(index: number, size: number): number {
  return index < size / 2 ? index : index - size;
}

export function response(grid: GridConfig, wave: number, stage: Propagation, x: number, y: number): Complex {
  const sx = signedBin(x, grid.width) * wave / (grid.width * grid.pitchX);
  const sy = signedBin(y, grid.height) * wave / (grid.height * grid.pitchY);
  const q = sx * sx + sy * sy;
  if (q > stage.cutoff * stage.cutoff) {
    return [0, 0];
  }
  // Remove the common axial phase and rationalize sqrt(1-q) - 1.
  const difference = -q / (1 + Math.sqrt(Math.max(0, 1 - q)));
  return unit(2 * Math.PI * stage.distance / wave * difference);
}

export function responseKey(stages: readonly Propagation[]): string {
  return JSON.stringify(stages.map(stage => [stage.distance, stage.cutoff]));
}

export function composeResponse(
  grid: GridConfig,
  wave: number,
  stages: readonly Propagation[],
  x: number,
  y: number,
): Complex {
  let re = 1;
  let im = 0;
  for (const stage of stages) {
    const [sr, si] = response(grid, wave, stage, x, y);
    if (sr === 0 && si === 0) {
      return [0, 0];
    }
    [re, im] = product(re, im, sr, si);
  }
  return [re, im];
}

export function prepareResponse(grid: GridConfig, wave: number, stages: readonly Propagation[], result: Field): void {
  for (let y = 0; y < grid.height; y++) {
    for (let x = 0; x < grid.width; x++) {
      const [re, im] = composeResponse(grid, wave, stages, x, y);
      const index = result.index(x, y);
      result.re[index] = re;
      result.im[index] = im;
    }
  }
}

type LocalRule = (x: number, y: number) => Complex;

function compileLocal(shape: GridConfig, stage: Local): LocalRule {
  switch (stage.kind) {
    case 'gain': {
      const [a, b] = unit(stage.phase);
      const weight: Complex = [stage.amplitude * a, stage.amplitude * b];
      return () => weight;
    }
    case 'tilt': {
      const rateX = 2 * Math.PI * stage.binX / shape.width;
      const rateY = 2 * Math.PI * stage.binY / shape.height;
      return (x, y) => unit(x * rateX + y * rateY);
    }
    case 'aperture':
      return (x, y) => x >= stage.left && x < stage.right && y >= stage.top && y < stage.bottom ? [1, 0] : [0, 0];
  }
}

function apply(field: Field, coefficient: LocalRule): void {
  for (let y = 0; y < field.height; y++) {
    for (let x = 0; x < field.width; x++) {
      const cell = field.index(x, y);
      const [cr, ci] = coefficient(x, y);
      const [re, im] = product(field.re[cell]!, field.im[cell]!, cr, ci);
      field.re[cell] = re;
      field.im[cell] = im;
    }
  }
}

export function multiply(field: Field, weight: Field): void {
  apply(field, (x, y) => {
    const cell = weight.index(x, y);
    return [weight.re[cell]!, weight.im[cell]!];
  });
}

export function spectral(field: Field, grid: GridConfig, wave: number, stages: readonly Propagation[]): void {
  apply(field, (x, y) => composeResponse(grid, wave, stages, x, y));
}

export function spatial(field: Field, grid: GridConfig, stages: readonly Local[]): void {
  const rules = stages.map(stage => compileLocal(grid, stage));
  apply(field, (x, y) => {
    let ar = 1;
    let ai = 0;
    for (const rule of rules) {
      const [br, bi] = rule(x, y);
      [ar, ai] = product(ar, ai, br, bi);
    }
    return [ar, ai];
  });
}
