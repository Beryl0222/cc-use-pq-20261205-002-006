import { performance } from 'node:perf_hooks';
import { LabError } from '../contracts/check.js';
import type { Experiment } from '../contracts/experiment.js';
import { power } from '../grid/readout.js';
import { CandidateOperator, type Counters } from './candidate.js';
import { costProfile } from '../planner/cost.js';
import { verify } from './verify.js';

export interface Latencies {
  samples: number;
  minMs: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
}

function quantile(times: number[], p: number): number {
  const index = Math.ceil(p * times.length) - 1;
  return times[Math.max(0, index)]!;
}

function distribution(values: number[]): Latencies {
  const times = values.sort((a, b) => a - b);
  return {
    samples: times.length,
    minMs: times[0]!,
    medianMs: quantile(times, 0.5),
    p95Ms: quantile(times, 0.95),
    maxMs: times.at(-1)!,
  };
}

function elapsed(start: number): number {
  return Math.max(0, performance.now() - start);
}

function diff(before: Counters, after: Counters): Counters {
  return {
    transforms: after.transforms - before.transforms,
    tableBuilds: after.tableBuilds - before.tableBuilds,
    tableHits: after.tableHits - before.tableHits,
    calculatedWeights: after.calculatedWeights - before.calculatedWeights,
    fieldPasses: after.fieldPasses - before.fieldPasses,
  };
}

function aPass(candidate: CandidateOperator): number[] {
  const values: number[] = [];
  for (let index = 0; index < candidate.experiment.frames.length; index++) {
    const stages = candidate.observe(index);
    let state = stages.next();
    while (!state.done) {
      state = stages.next();
    }
    const cell = state.value.index(0, 0);
    values.push(power(state.value.re[cell]!, state.value.im[cell]!));
  }
  return values;
}

export function benchmark(spec: Experiment, samples: number, warmups: number) {
  if (!Number.isInteger(samples) || samples < 3 || samples > 30
      || !Number.isInteger(warmups) || warmups < 0 || warmups > 10) {
    throw new LabError('benchmark', '采样次数须为 3 至 30，预热须为 0 至 10');
  }
  const accuracy = verify(spec);
  if (!accuracy.passed) {
    throw new LabError('benchmark_accuracy', '候选精度未通过，不能登记为可比较的性能样本');
  }
  const start = performance.now();
  const candidate = new CandidateOperator(spec);
  const setupMs = elapsed(start);
  for (let i = 0; i < warmups; i++) {
    aPass(candidate);
  }
  const before = candidate.profile();
  const times: number[] = [];
  let repeat: number[] | undefined;
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    const witness = aPass(candidate);
    times.push(elapsed(start));
    if (repeat && witness.some((item, index) => item !== repeat![index])) {
      throw new LabError('benchmark_repeat', '多次回放的抽样输出不相符');
    }
    repeat = witness;
  }
  const costs = costProfile(spec);
  return {
    name: spec.name,
    precision: spec.settings.precision,
    fused: spec.settings.fuse,
    peakBytes: candidate.plan.peakBytes,
    setupMs,
    warmups,
    times: distribution(times),
    counters: diff(before, candidate.profile()),
    referenceRunExcluded: true,
    perPass: costs.total,
    repeatedWitness: repeat!,
    platform: { node: process.version, architecture: process.arch, os: process.platform },
  };
}
