import type { Experiment } from '../contracts/experiment.js';
import { LabError } from '../contracts/check.js';
import { Field, fill } from '../grid/field.js';
import { energy, Readout, type Measurement } from '../grid/readout.js';
import { Reference } from '../kernels/reference.js';
import type { Plan } from '../planner/compile.js';
import { CandidateOperator, type Counters, type Observation } from './candidate.js';
import { compareEnergy, compareFields, type EnergyError, type FieldError } from './metrics.js';

export interface Checkpoint {
  id: string;
  error: FieldError;
  candidateEnergy: number;
  referenceEnergy: number;
  passed: boolean;
}

export interface FrameReport {
  id: string;
  inputEnergy: number;
  output: Measurement;
  reference: Measurement;
  error: FieldError;
  regions: EnergyError[];
  focus: Checkpoint[];
  passed: boolean;
}

export interface Verification {
  schema: 1;
  name: string;
  width: number;
  height: number;
  precision: Experiment['settings']['precision'];
  reference: Experiment['settings']['reference'];
  plan: Plan;
  counters: Counters;
  frames: FrameReport[];
  passed: boolean;
}

function *baseline(spec: Experiment, reference: Reference, field: Field, index: number): Generator<Observation, Field> {
  fill(field, spec.frames[index]!.pattern);
  const focus = new Set(spec.focus);
  for (const stage of spec.stages) {
    reference.apply(field, stage);
    field.requireFinite(stage.id + ' 参照');
    if (focus.has(stage.id)) {
      yield { id: stage.id, field };
    }
  }
  return field;
}

export function verify(spec: Experiment): Verification {
  const candidate = new CandidateOperator(spec);
  const reference = new Reference(spec);
  const truth = Field.allocate(spec.grid, 'float64');
  const readout = new Readout(spec.grid, spec.regions);
  const tolerance = spec.settings.tolerances;
  const frames: FrameReport[] = [];
  for (let index = 0; index < spec.frames.length; index++) {
    const frame = spec.frames[index]!;
    fill(truth, frame.pattern);
    const inputEnergy = energy(truth);
    const focus: Checkpoint[] = [];
    const actual = candidate.observe(index);
    const expected = baseline(spec, reference, truth, index);
    let a = actual.next();
    let b = expected.next();
    while (!a.done && !b.done) {
      if (a.value.id !== b.value.id) {
        throw new LabError('checkpoint', '候选算子与参照的中间状态次序不符');
      }
      const error = compareFields(a.value.field, b.value.field, tolerance);
      const candidateEnergy = energy(a.value.field);
      const referenceEnergy = energy(b.value.field);
      const passed = !error.failing
        && Math.abs(candidateEnergy - referenceEnergy) <= tolerance.energy * Math.max(referenceEnergy, tolerance.denominator);
      focus.push({ id: a.value.id, error, candidateEnergy, referenceEnergy, passed });
      a = actual.next();
      b = expected.next();
    }
    if (!a.done || !b.done) {
      throw new LabError('checkpoint', '候选算子与参照的中间核对点数量不同');
    }
    const output = readout.measure(a.value);
    const oracle = readout.measure(b.value);
    const error = compareFields(a.value, b.value, tolerance);
    const regions = compareEnergy(output, oracle, tolerance);
    frames.push({
      id: frame.id,
      inputEnergy,
      output,
      reference: oracle,
      focus,
      error,
      regions,
      passed: error.failing === 0 && regions.every(item => item.passed) && focus.every(item => item.passed),
    });
  }
  return {
    schema: 1,
    name: spec.name,
    width: spec.grid.width,
    height: spec.grid.height,
    precision: spec.settings.precision,
    reference: spec.settings.reference,
    plan: candidate.plan,
    counters: candidate.profile(),
    frames,
    passed: frames.every(frame => frame.passed),
  };
}
