import type { Experiment, Stage } from '../contracts/experiment.js';
import { Field, fill, product } from '../grid/field.js';
import { power, Sum } from '../grid/readout.js';
import { FFT, fftBytes } from './fft.js';
import { response, spatial, type Propagation } from './transfer.js';
import { LabError } from '../contracts/check.js';
import { CandidateOperator } from '../operator/candidate.js';

export interface InnerProduct {
  real: number;
  imag: number;
}

function dot(a: Field, b: Field): InnerProduct {
  const real = new Sum();
  const imag = new Sum();
  for (let y = 0; y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      const i = a.index(x, y);
      const j = b.index(x, y);
      const ar = a.re[i]!;
      const ai = a.im[i]!;
      const br = b.re[j]!;
      const bi = b.im[j]!;
      real.add(ar * br + ai * bi);
      imag.add(ar * bi - ai * br);
    }
  }
  return { real: real.total, imag: imag.total };
}

function spectralAdjoint(fft: FFT, result: Field, spec: Experiment, stage: Propagation): void {
  fft.transform(result, false);
  for (let y = 0; y < result.height; y++) {
    for (let x = 0; x < result.width; x++) {
      const cell = result.index(x, y);
      const [re, im] = response(spec.grid, spec.wavelength, stage, x, y);
      const [ar, ai] = product(result.re[cell]!, result.im[cell]!, re, -im);
      result.re[cell] = ar;
      result.im[cell] = ai;
    }
  }
  fft.transform(result, true);
}

function reversed(stage: Exclude<Stage, Propagation>): Exclude<Stage, Propagation> {
  switch (stage.kind) {
    case 'gain':
      return { ...stage, phase: -stage.phase };
    case 'tilt':
      return { ...stage, binX: -stage.binX, binY: -stage.binY };
    case 'aperture':
      return stage;
  }
}

export interface AdjointCheck {
  input: string;
  probe: string;
  forwardPair: InnerProduct;
  adjointPair: InnerProduct;
  delta: number;
  allowed: number;
  additionalProbeBytes: number;
  passed: boolean;
}

function norm(field: Field): number {
  const result = new Sum();
  for (let y = 0; y < field.height; y++) {
    for (let x = 0; x < field.width; x++) {
      const cell = field.index(x, y);
      result.add(power(field.re[cell]!, field.im[cell]!));
    }
  }
  return Math.sqrt(result.total);
}

function frameIndex(spec: Experiment, id: string): number {
  const index = spec.frames.findIndex(frame => frame.id === id);
  if (index < 0) {
    throw new LabError('frame', '实验没有指定的测试场 ' + id);
  }
  return index;
}

export function verifyAdjoint(spec: Experiment, input: string, probe: string): AdjointCheck {
  const i = frameIndex(spec, input);
  const j = frameIndex(spec, probe);
  const forward = new CandidateOperator(spec);
  const src = Field.allocate(spec.grid, spec.settings.precision);
  const target = Field.allocate(spec.grid, spec.settings.precision);
  const needsFft = spec.stages.some(stage => stage.kind === 'propagate');
  const adjointFft = needsFft ? fftBytes(spec.grid, spec.settings.precision) : 0;
  fill(src, spec.frames[i]!.pattern);
  fill(target, spec.frames[j]!.pattern);
  const targetNorm = norm(target);
  const srcNorm = norm(src);
  const steps = forward.observe(i);
  let propagation = steps.next();
  while (!propagation.done) {
    propagation = steps.next();
  }
  const forwardPair = dot(propagation.value, target);
  const imageNorm = norm(propagation.value);
  const fft = needsFft ? new FFT(spec.grid, spec.settings.precision) : undefined;
  for (const stage of [...spec.stages].reverse()) {
    if (stage.kind === 'propagate') {
      spectralAdjoint(fft!, target, spec, stage);
    } else {
      spatial(target, spec.grid, [reversed(stage)]);
    }
    target.requireFinite('伴随 ' + stage.id);
  }
  const adjointPair = dot(src, target);
  const delta = Math.hypot(forwardPair.real - adjointPair.real, forwardPair.imag - adjointPair.imag);
  const { abs, rel } = spec.settings.tolerances;
  const allowed = abs + rel * Math.max(imageNorm * targetNorm, srcNorm * norm(target));
  return {
    input,
    probe,
    forwardPair,
    adjointPair,
    delta,
    allowed,
    additionalProbeBytes: src.bytes + target.bytes + adjointFft,
    passed: delta <= allowed,
  };
}
