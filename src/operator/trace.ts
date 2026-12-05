import type { Experiment } from '../contracts/experiment.js';
import { LabError } from '../contracts/check.js';
import { Field, fill } from '../grid/field.js';
import { energy, Readout, type Measurement } from '../grid/readout.js';
import { Reference } from '../kernels/reference.js';
import { CandidateOperator } from './candidate.js';
import { compareFields, type FieldError } from './metrics.js';

interface TracePoint {
  stage: string;
  type: Experiment['stages'][number]['kind'];
  before: number;
  after: number;
  delta: number;
  fraction: number | null;
  bound: number;
  respected: boolean;
  error: FieldError;
}

function upperEnergy(before: number, stage: Experiment['stages'][number]): number {
  return stage.kind === 'gain' ? before * stage.amplitude * stage.amplitude : before;
}

function invariant(spec: Experiment, index: number, before: number, after: number) {
  const stage = spec.stages[index]!;
  const limit = upperEnergy(before, stage);
  const wiggle = spec.settings.tolerances.energy * Math.max(limit, spec.settings.tolerances.denominator);
  if (stage.kind === 'tilt' || stage.kind === 'gain') {
    return { bound: limit, respected: Math.abs(after - limit) <= wiggle };
  }
  return { bound: limit, respected: after <= limit + wiggle };
}

export interface TraceResult {
  name: string;
  frame: string;
  focus: TracePoint[];
  final: Measurement;
  firstFailure: string | null;
  comparedAgainst: string;
}

export function isolate(spec: Experiment, id: string): TraceResult {
  const index = spec.frames.findIndex(item => item.id === id);
  if (index < 0) {
    throw new LabError('frame', '实验不含指定观测帧');
  }
  const traced = { ...spec, focus: spec.stages.map(stage => stage.id) };
  const candidate = new CandidateOperator(traced);
  const reference = new Reference(spec);
  const truth = Field.allocate(spec.grid, 'float64');
  fill(truth, spec.frames[index]!.pattern);
  let before = energy(truth);
  const results: TracePoint[] = [];
  const steps = candidate.observe(index);
  let current = steps.next();
  for (const [n, stage] of spec.stages.entries()) {
    if (current.done || current.value.id !== stage.id) {
      throw new LabError('trace', '无法收集与阶段一致的候选快照');
    }
    reference.apply(truth, stage);
    const after = energy(current.value.field);
    const diff = compareFields(current.value.field, truth, spec.settings.tolerances);
    const expected = invariant(spec, n, before, after);
    results.push({
      stage: stage.id,
      type: stage.kind,
      before,
      after,
      delta: after - before,
      fraction: before === 0 ? null : after / before,
      ...expected,
      error: diff,
    });
    before = after;
    current = steps.next();
  }
  if (!current.done) {
    throw new LabError('trace', '阶段数与候选执行记录不符');
  }
  const readout = new Readout(spec.grid, spec.regions);
  return {
    name: spec.name,
    frame: id,
    focus: results,
    final: readout.measure(current.value),
    firstFailure: results.find(item => !item.respected || item.error.failing)?.stage ?? null,
    comparedAgainst: spec.settings.reference,
  };
}
