import { LabError } from '../contracts/check.js';
import type { Experiment, Pattern, Stage } from '../contracts/experiment.js';
import { fill, Field, product } from '../grid/field.js';
import { energy, Readout } from '../grid/readout.js';
import { CandidateOperator } from './candidate.js';
import { compareFields, type FieldError } from './metrics.js';

export interface Mode {
  binX: number;
  binY: number;
  re: number;
  im: number;
}

interface StageMode {
  stage: string;
  mode: Mode;
  expectedEnergy: number;
  actualEnergy: number;
  variance: FieldError;
}

export function wrapBin(value: number, length: number): number {
  const half = length / 2;
  const modulo = ((value + half) % length + length) % length;
  return modulo - half;
}

function advance(mode: Mode, stage: Stage, spec: Experiment): Mode {
  const { width, height, pitchX, pitchY } = spec.grid;
  switch (stage.kind) {
    case 'aperture':
      if (stage.left !== 0 || stage.top !== 0 || stage.right !== width || stage.bottom !== height) {
        throw new LabError('mode_aperture', '空间裁切产生多频分量，不能用单频模式作解析对照');
      }
      return mode;
    case 'gain': {
      const [re, im] = product(mode.re, mode.im, stage.amplitude * Math.cos(stage.phase), stage.amplitude * Math.sin(stage.phase));
      return { ...mode, re, im };
    }
    case 'tilt':
      return {
        ...mode,
        binX: wrapBin(mode.binX + stage.binX, width),
        binY: wrapBin(mode.binY + stage.binY, height),
      };
    case 'propagate': {
      const u = spec.wavelength * mode.binX / (width * pitchX);
      const v = spec.wavelength * mode.binY / (height * pitchY);
      const radius = u * u + v * v;
      if (radius > stage.cutoff * stage.cutoff) {
        return { ...mode, re: 0, im: 0 };
      }
      const delay = -stage.distance / spec.wavelength * radius / (1 + Math.sqrt(1 - radius));
      const theta = 2 * Math.PI * delay;
      const [re, im] = product(mode.re, mode.im, Math.cos(theta), Math.sin(theta));
      return { ...mode, re, im };
    }
  }
}

function analyticField(mode: Mode, output: Field): void {
  for (let y = 0; y < output.height; y++) {
    for (let x = 0; x < output.width; x++) {
      const angle = 2 * Math.PI * (x * mode.binX / output.width + y * mode.binY / output.height);
      const [re, im] = product(mode.re, mode.im, Math.cos(angle), Math.sin(angle));
      const index = output.index(x, y);
      output.re[index] = re;
      output.im[index] = im;
    }
  }
}

function initial(pattern: Extract<Pattern, { kind: 'plane' }>): Mode {
  return {
    binX: pattern.binX,
    binY: pattern.binY,
    re: pattern.amplitude * Math.cos(pattern.phase),
    im: pattern.amplitude * Math.sin(pattern.phase),
  };
}

export function probeMode(spec: Experiment, id: string) {
  const index = spec.frames.findIndex(frame => frame.id === id);
  const pattern = spec.frames[index]?.pattern;
  if (!pattern || pattern.kind !== 'plane') {
    throw new LabError('mode_input', '解析对照需要指定一帧单频平面波');
  }
  let mode = initial(pattern);
  const predicted = spec.stages.map(stage => {
    mode = advance(mode, stage, spec);
    return mode;
  });
  const candidate = new CandidateOperator({ ...spec, focus: spec.stages.map(stage => stage.id) });
  const expected = Field.allocate(spec.grid, 'float64');
  const measures: StageMode[] = [];
  const progress = candidate.observe(index);
  let item = progress.next();
  for (const [n, stage] of spec.stages.entries()) {
    if (item.done || item.value.id !== stage.id) {
      throw new LabError('mode_trace', '候选阶段与解析对照次序不符');
    }
    const state = predicted[n]!;
    analyticField(state, expected);
    const variance = compareFields(item.value.field, expected, spec.settings.tolerances);
    measures.push({
      stage: stage.id,
      mode: state,
      expectedEnergy: energy(expected),
      actualEnergy: energy(item.value.field),
      variance,
    });
    item = progress.next();
  }
  if (!item.done) {
    throw new LabError('mode_trace', '候选阶段没有结束');
  }
  const output = new Readout(spec.grid, spec.regions).measure(item.value);
  fill(expected, pattern);
  const inputEnergy = energy(expected);
  return {
    frame: id,
    inputEnergy,
    measures,
    output,
    passed: measures.every(value => value.variance.failing === 0),
  };
}
