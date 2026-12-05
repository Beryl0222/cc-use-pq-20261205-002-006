import assert from 'node:assert/strict';
import test from 'node:test';
import { readExperiment } from '../dist/contracts/experiment.js';
import { Field } from '../dist/grid/field.js';
import { compile } from '../dist/planner/compile.js';
import { costProfile } from '../dist/planner/cost.js';
import { verifyAdjoint } from '../dist/kernels/adjoint.js';
import { verify } from '../dist/operator/verify.js';
import { inspect } from '../dist/operator/inspect.js';
import { compareFields } from '../dist/operator/metrics.js';
import { isolate } from '../dist/operator/trace.js';
import { probeMode, wrapBin } from '../dist/operator/modes.js';
import { compareVariants, readVariants } from '../dist/operator/variants.js';
import { benchmark } from '../dist/operator/timing.js';
import { close, fixture, spec } from './support.mjs';

test('fused schedule preserves order across domains and does not cross focus', () => {
  const exp = spec();
  const plan = compile(exp);
  assert.deepEqual(plan.groups.map(group => [group.kind, group.items.map(stage => stage.id), group.checkpoint]), [
    ['spectral', ['gap-a', 'gap-b'], null],
    ['spatial', ['phase'], 'phase'],
    ['spatial', ['steer'], null],
    ['spectral', ['gap-c', 'gap-d'], null],
  ]);
  assert.equal(plan.transformsPerFrame, 4);
  assert.equal(plan.unfusedTransformsPerFrame, 8);
  assert.equal(plan.resident.length, 1);
  assert.equal(plan.tableBytes, 512);
});

test('cache allocation is admitted by exact typed-array budgets', () => {
  const raw = fixture();
  const rich = compile(readExperiment(raw));
  const bytes = rich.fieldBytes + rich.fftBytes;
  raw.settings.memoryBytes = bytes - 1;
  assert.throws(() => compile(readExperiment(raw)), { code: 'budget' });
  raw.settings.memoryBytes = bytes;
  const minimal = compile(readExperiment(raw));
  assert.equal(minimal.peakBytes, minimal.limit);
  assert.deepEqual(minimal.resident, []);
  raw.settings.memoryBytes += rich.fieldBytes;
  const table = compile(readExperiment(raw));
  assert.deepEqual(table.resident, rich.resident);
  assert.equal(table.peakBytes, table.limit);
});

test('cached and uncached fusion pass the same DFT reference and count reuse', () => {
  const rich = spec();
  const cached = verify(rich);
  const raw = fixture();
  raw.settings.memoryBytes = cached.plan.fieldBytes + cached.plan.fftBytes;
  const streamed = verify(readExperiment(raw));
  assert.ok(cached.passed);
  assert.ok(streamed.passed);
  assert.equal(cached.counters.transforms, 12);
  assert.equal(cached.counters.tableHits, 6);
  assert.equal(cached.counters.tableBuilds, 1);
  assert.equal(streamed.counters.tableHits, 0);
  assert.equal(streamed.counters.tableBuilds, 0);
  assert.equal(streamed.counters.calculatedWeights, 384);
  for (const [i, result] of cached.frames.entries()) {
    close(result.output.energy, streamed.frames[i].output.energy);
    close(result.reference.energy, streamed.frames[i].reference.energy);
    assert.equal(result.focus[0].id, 'phase');
    assert.ok(result.focus[0].passed);
  }
});

test('changing order of cutoff and frequency tilt changes measured energy', () => {
  const first = fixture();
  first.frames = [{ id: 'near', kind: 'plane', binX: 1, binY: 0 }];
  const filter = { id: 'cut', kind: 'propagate', distance: 0.25, cutoff: 0.16 };
  const tilt = { id: 'tilt', kind: 'tilt', binX: 2, binY: 0 };
  first.focus = [];
  first.stages = [filter, tilt];
  const preserved = verify(readExperiment(first));
  first.stages = [tilt, filter];
  const rejected = verify(readExperiment(first));
  assert.ok(preserved.passed && rejected.passed);
  close(preserved.frames[0].output.energy, 32);
  close(rejected.frames[0].output.energy, 0);
});

test('validates each stage at its configured original position', () => {
  const candidate = spec(raw => {
    raw.focus = ['gap-d', 'gap-a', 'gap-c'];
    raw.settings.precision = 'float32'; delete raw.settings.tolerances;
  });
  const output = verify(candidate);
  assert.ok(output.passed);
  assert.deepEqual(output.frames[0].focus.map(row => row.id), ['gap-a', 'gap-c', 'gap-d']);
  assert.equal(output.plan.transformsPerFrame, 8);
  assert.ok(output.frames[0].focus.every(row => row.error.failing === 0));
  assert.ok(output.frames[0].output.regions.every(row => row.fraction <= 1));
});

test('pointwise error distinguishes zero-valued oracle and high-energy tolerance', () => {
  const actual = Field.allocate({ width: 2, height: 2 }, 'float64');
  const oracle = actual.copy();
  actual.re.set([0.1, 100.25, 0, 0]);
  actual.im.set([0, 2, 0, 0.25]);
  oracle.re[1] = 100;
  oracle.im[1] = 2;
  const error = compareFields(actual, oracle, { abs: 0.04, rel: 0.003, denominator: 1e-9, energy: 0 });
  assert.equal(error.total, 4);
  assert.equal(error.failing, 2);
  assert.equal(error.maxAbsolute, 0.25);
  assert.equal(error.worst.x, 1);
  assert.equal(error.worst.y, 1);
  assert.equal(error.worst.reference[1], 0);
  assert.ok(error.normalizedL2 > 0);
});

test('zero tolerance detects FFT rounding while positive tolerance passes', () => {
  const strict = spec(raw => {
    raw.settings.precision = 'float32';
    raw.settings.tolerances = { abs: 0, rel: 0, energy: 0 };
  });
  const bad = verify(strict);
  assert.equal(bad.passed, false);
  assert.ok(bad.frames.some(row => row.error.failing > 0));
  const mild = spec(raw => {
    raw.settings.precision = 'float32';
    raw.settings.tolerances = { abs: 0.00001, rel: 0.00001, energy: 0.00001 };
  });
  assert.equal(verify(mild).passed, true);
});

test('mode detector follows wrapped negative frequencies and recognizes exact cutout', () => {
  const raw = fixture();
  raw.frames = [{ id: 'edge', kind: 'plane', binX: 3, binY: 0, amplitude: 0.5 }];
  raw.stages = [
    { id: 'wrap', kind: 'tilt', binX: 2, binY: 0 },
    { id: 'cut', kind: 'propagate', distance: 0.2, cutoff: 0.05 },
  ];
  raw.focus = [];
  const result = probeMode(readExperiment(raw), 'edge');
  assert.ok(result.passed);
  assert.equal(wrapBin(5, 8), -3);
  assert.equal(result.measures[0].mode.binX, -3);
  close(result.inputEnergy, 8);
  close(result.measures[0].expectedEnergy, 8);
  assert.equal(result.measures[1].expectedEnergy, 0);
  close(result.output.energy, 0);
});

test('mode verification rejects spatial cropping and input with more than one frequency', () => {
  const cropped = spec(raw => {
    raw.focus = [];
    raw.stages.push({ id: 'window', kind: 'aperture', left: 0, top: 0, right: 4, bottom: 2 });
  });
  assert.throws(() => probeMode(cropped, 'tone'), { code: 'mode_aperture' });
  assert.throws(() => probeMode(cropped, 'pulse'), { code: 'mode_input' });
  const open = spec(raw => {
    raw.stages.push({ id: 'window', kind: 'aperture', left: 0, top: 0, right: 8, bottom: 4 });
  });
  assert.equal(probeMode(open, 'tone').passed, true);
});

test('adjoint uses conjugation and reverses propagation, spatial phase and clipping', () => {
  const experiment = spec(raw => {
    raw.stages.splice(3, 0, { id: 'clip', kind: 'aperture', left: 2, top: 1, right: 8, bottom: 4 });
    raw.stages.push({ id: 'phase2', kind: 'gain', phase: -0.58 });
  });
  const result = verifyAdjoint(experiment, 'pulse', 'window');
  assert.ok(result.passed);
  assert.ok(Math.hypot(result.forwardPair.real, result.forwardPair.imag) > 0.001);
  close(result.forwardPair.real, result.adjointPair.real);
  close(result.forwardPair.imag, result.adjointPair.imag);
  assert.ok(result.additionalProbeBytes > 1024);
  assert.throws(() => verifyAdjoint(experiment, 'none', 'window'), { code: 'frame' });
});

test('stage trace identifies energy rejection without pretending it is a numerical failure', () => {
  const experiment = spec(raw => {
    raw.stages = [
      { id: 'block', kind: 'aperture', left: 0, top: 0, right: 1, bottom: 1 },
      { id: 'scale', kind: 'gain', amplitude: 2 },
    ];
    raw.focus = [];
  });
  const result = isolate(experiment, 'pulse');
  assert.equal(result.firstFailure, null);
  assert.equal(result.focus[0].respected, true);
  close(result.focus[0].before, 2.25);
  assert.equal(result.focus[0].after, 0);
  assert.equal(result.focus[1].fraction, null);
  assert.equal(result.final.energy, 0);
  assert.equal(compile(experiment).fftBytes, 0);
});

test('cost profile accounts for one shared transfer table and repeated transforms', () => {
  const experiment = spec();
  const plan = costProfile(experiment);
  assert.equal(plan.rows.length, 4);
  assert.equal(plan.total.transformPairs, 6);
  assert.equal(plan.total.butterflyOperations, 960);
  assert.equal(plan.total.intermediateBuffers, 1);
  assert.equal(plan.rows[0].coefficientEvaluations, 64);
  assert.equal(plan.rows[3].coefficientEvaluations, 0);
  const stats = inspect(experiment).retained;
  assert.deepEqual(stats.map(row => row.retained + row.removed), [32, 32]);
  assert.ok(stats.every(row => row.minGain > 0.999999));
});

test('variant picker admits only passing candidates and keeps work-memory tradeoffs', () => {
  const parsed = readVariants([
    { id: 'robust', precision: 'float64', fuse: true, memoryBytes: 4096 },
    { id: 'small', precision: 'float64', fuse: true, memoryBytes: 720 },
    { id: 'unfused', precision: 'float64', fuse: false, memoryBytes: 4096 },
    { id: 'too-small', precision: 'float32', fuse: true, memoryBytes: 64 },
    { id: 'bad-accuracy', precision: 'float32', fuse: true, memoryBytes: 4096 },
  ]);
  const output = compareVariants(spec(), parsed);
  assert.equal(output.preferred, 'robust');
  assert.deepEqual(output.pareto, ['robust', 'small']);
  assert.deepEqual(output.order.map(row => row.verdict), ['pass', 'pass', 'pass', 'memory', 'accuracy']);
  assert.ok(output.order[4].failedFrames.length > 0);
  assert.throws(() => readVariants([parsed[0], parsed[0]]), { code: 'duplicate' });
});

test('benchmark excludes warmup and reference work from measured counters', () => {
  const experiment = spec();
  const result = benchmark(experiment, 3, 1);
  assert.equal(result.times.samples, 3);
  assert.ok(result.times.minMs <= result.times.medianMs);
  assert.ok(result.times.p95Ms <= result.times.maxMs);
  assert.equal(result.counters.transforms, 36);
  assert.equal(result.counters.tableBuilds, 0);
  assert.equal(result.counters.tableHits, 18);
  assert.equal(result.repeatedWitness.length, 3);
  assert.throws(() => benchmark(experiment, 2, 0), { code: 'benchmark' });
});
