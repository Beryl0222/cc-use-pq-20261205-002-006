import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readExperiment } from '../dist/contracts/experiment.js';
import { Field } from '../dist/grid/field.js';
import { compile } from '../dist/planner/compile.js';
import { PrecisionTrack } from '../dist/operator/precision-track.js';
import { runStrategy } from '../dist/operator/strategy.js';
import { canonical, sha } from '../dist/report/identity.js';
import { run, scratch } from './support.mjs';

const fixturePath = new URL('../fixtures/cancellation.json', import.meta.url);

function cancellationRaw(mutate = () => {}) {
  const raw = JSON.parse(readFileSync(fixturePath, 'utf8'));
  mutate(raw);
  return raw;
}

function strategySpec(mutate = () => {}) {
  return readExperiment(cancellationRaw(mutate));
}

function statusOf(report, frameId, key) {
  const frame = report.frames.find(item => item.id === frameId);
  assert.ok(frame, '缺少帧 ' + frameId);
  return frame.observables.find(item => item.key === key);
}

test('cancellation fixture carries high-energy, weak-signal and phase-cancellation inputs', () => {
  const spec = strategySpec();
  assert.equal(spec.settings.precision, 'float32');
  assert.equal(spec.frames.length, 3);
  const report = runStrategy(spec);
  const classes = Object.fromEntries(report.frames.map(frame => [frame.id, frame.input.classes]));
  assert.ok(classes['high-energy'].includes('high-energy'));
  assert.ok(classes['weak-signal'].includes('weak-signal'));
  assert.ok(classes['cancel-pair'].includes('phase-cancellation'));
  assert.ok(report.frames.find(frame => frame.id === 'cancel-pair').input.peakMagnitude > 20);
});

test('adequate budget retains a Float64 checkpoint at the upgrade boundary and upgrades the dark readout', () => {
  const spec = strategySpec();
  const report = runStrategy(spec);

  assert.equal(report.passed, true);
  assert.equal(report.confirmation, 'complete');
  assert.equal(report.budget.mode, 'retain-checkpoint');
  assert.equal(report.budget.recheckFits, true);
  assert.ok(report.budget.peakBytes <= report.budget.limit);
  assert.equal(report.budget.peakBytes, report.budget.lowPlan.peakBytes + report.budget.highPrecisionBytes.peak);
  assert.equal(report.budget.highPrecisionBytes.retained, 512);

  const cancel = report.frames.find(frame => frame.id === 'cancel-pair');
  assert.equal(cancel.passed, true);
  assert.equal(cancel.decision.mode, 'retain-checkpoint');
  assert.equal(cancel.decision.boundaryStage, 'wave-b');
  assert.deepEqual(cancel.retained.map(item => ({ id: item.id, precision: item.precision, bytes: item.bytes, stage: item.boundaryStage })), [
    { id: 'checkpoint:wave-b', precision: 'float64', bytes: 512, stage: 'wave-b' },
  ]);
  assert.ok(cancel.boundary, '报告应保留升级边界的高精度结果');
  assert.equal(cancel.boundary.stage, 'wave-b');
  assert.equal(cancel.boundary.precision, 'float64');
  assert.equal(cancel.boundary.bytes, 512);
  const wavefront = cancel.segments.find(segment => segment.groupId === 'wave-a/wave-b');
  assert.ok(Math.abs(cancel.boundary.energy - wavefront.energyProbe) / wavefront.energyProbe < 1e-9);
  const boundaryGroups = cancel.decision.groups.map(row => [row.groupIndex, row.precision, row.action]);
  assert.deepEqual(boundaryGroups, [
    [0, 'float64', 'hp-checkpoint'],
    [1, 'float64', 'hp-suffix'],
    [2, 'float64', 'hp-suffix'],
    [3, 'float64', 'hp-suffix'],
  ]);

  // 暗区：Float32 产物超出暗区绝对判据，Float64 保留路径从可信检查点重算后确认。
  const dark = statusOf(report, 'cancel-pair', 'region:dark-cell');
  assert.equal(dark.kind, 'dark');
  assert.equal(dark.criterion.rule, 'dark-absolute');
  assert.equal(dark.status, 'upgraded');
  assert.equal(dark.low.passed, false);
  assert.ok(dark.low.absoluteError > dark.criterion.permitted);
  assert.ok(dark.low.energy > 1e-9, 'Float32 暗区被噪声地板抬高: ' + dark.low.energy);
  assert.ok(dark.high.passed);
  assert.ok(dark.high.absoluteError < 1e-12);
  assert.ok(dark.high.energy < 1e-20, '高精度暗区应接近相消零值: ' + dark.high.energy);
  assert.match(dark.high.origin, /检查点 wave-b/);

  // 总能量独立裁决：Float32 总能量在全局能量容差内可靠，不被暗区问题连带否定。
  const total = statusOf(report, 'cancel-pair', 'total');
  assert.equal(total.status, 'reliable');
  assert.equal(total.low.passed, true);
  assert.ok(total.attributionStage !== null);

  // 定位可追溯到输入帧与具体段：归因段 + 放大段 + 相消段都在证据链中。
  const roles = dark.provenance.segments.map(segment => segment.role + '@' + segment.stageId);
  assert.ok(roles.some(role => role.startsWith('attribution@boost')), JSON.stringify(roles));
  assert.ok(roles.some(role => role.startsWith('amplification@boost')), JSON.stringify(roles));
  assert.ok(roles.some(role => role.startsWith('cancellation@wave-d')), JSON.stringify(roles));
  assert.equal(dark.provenance.frame, 'cancel-pair');
  const amplification = cancel.segments.flatMap(segment => segment.markers).find(marker => marker.kind === 'amplification');
  assert.ok(amplification && amplification.stageId === 'boost' && amplification.gain > 50);
});

test('high-energy and weak-signal frames stay on the low path with independent reliable verdicts', () => {
  const report = runStrategy(strategySpec());
  for (const id of ['high-energy', 'weak-signal']) {
    const frame = report.frames.find(item => item.id === id);
    assert.equal(frame.passed, true);
    for (const observable of frame.observables) {
      assert.ok(['reliable', 'upgraded'].includes(observable.status), id + ' ' + observable.key + ' ' + observable.status);
      if (observable.status === 'reliable') {
        assert.equal(observable.low.passed, true);
      }
    }
  }
  const weak = report.frames.find(frame => frame.id === 'weak-signal');
  assert.equal(weak.decision.mode, 'none-needed');
  assert.deepEqual(weak.decision.groups.map(row => row.precision), ['float32', 'float32', 'float32', 'float32']);
  assert.equal(weak.lowPrecision.energy > 0 && weak.lowPrecision.energy < 1e-3, true);
});

test('tight-but-feasible budget falls back to full Float64 recompute from the trusted input', () => {
  const spec = strategySpec(raw => { raw.settings.memoryBytes = 1500; });
  const report = runStrategy(spec);
  assert.equal(report.passed, true);
  assert.equal(report.budget.mode, 'recompute-input');
  assert.equal(report.budget.recheckFits, true);
  assert.ok(report.budget.peakBytes <= 1500);
  const cancel = report.frames.find(frame => frame.id === 'cancel-pair');
  assert.equal(cancel.retained.length, 0);
  assert.equal(cancel.decision.boundaryGroup, null);
  assert.match(cancel.decision.origin, /原始输入 cancel-pair/);
  assert.ok(cancel.decision.groups.every(row => row.precision === 'float64' && row.action === 'hp-prefix'));
  const dark = statusOf(report, 'cancel-pair', 'region:dark-cell');
  assert.equal(dark.status, 'upgraded');
  assert.ok(dark.high.passed);
  assert.match(dark.high.origin, /原始输入 cancel-pair/);
});

test('budget below the necessary recheck reports unconfirmed regions and never passes the low product', () => {
  const spec = strategySpec(raw => { raw.settings.memoryBytes = 900; });
  const report = runStrategy(spec);
  assert.equal(report.passed, false);
  assert.equal(report.confirmation, 'incomplete');
  assert.equal(report.budget.mode, 'unconfirmed');
  assert.equal(report.budget.recheckBytes, 696);
  assert.equal(report.budget.recheckFits, false);

  const cancel = report.frames.find(frame => frame.id === 'cancel-pair');
  assert.equal(cancel.passed, false);
  const dark = statusOf(report, 'cancel-pair', 'region:dark-cell');
  assert.equal(dark.status, 'unconfirmed');
  assert.equal(dark.high, null);
  assert.equal(dark.low.passed, false);
  assert.equal(cancel.decision.mode, 'unconfirmed');
  assert.match(cancel.decision.origin, /预算不足/);

  // 已直接核对通过的其他读出量仍如实标记可靠；总体结论不被降级为通过。
  const total = statusOf(report, 'cancel-pair', 'total');
  assert.equal(total.status, 'reliable');
  const highTotal = statusOf(report, 'high-energy', 'total');
  assert.equal(highTotal.status, 'reliable');
});

test('budget below the mandatory Float32 core is a hard budget error', () => {
  const spec = strategySpec(raw => { raw.settings.memoryBytes = 400; });
  assert.throws(() => runStrategy(spec), error => error.code === 'budget');
});

test('Float64 baseline needs no upgrade and the strategy report is deterministic', () => {
  const bench = JSON.parse(readFileSync(new URL('../fixtures/bench.json', import.meta.url), 'utf8'));
  const first = runStrategy(readExperiment(bench));
  const second = runStrategy(readExperiment(structuredClone(bench)));
  assert.equal(first.passed, true);
  assert.equal(first.budget.mode, 'none-needed');
  assert.deepEqual(first.frames.map(frame => frame.id), ['pulse', 'tone', 'window']);
  assert.deepEqual(second, first);
  assert.match(first.decisionDigest, /^[a-f0-9]{64}$/u);
  assert.equal(sha(canonical(first)), sha(canonical(second)));

  const fixtureReport = runStrategy(strategySpec());
  const again = runStrategy(strategySpec());
  assert.deepEqual(again, fixtureReport);
});

test('high-precision recompute rejects a low-precision origin instead of upcasting lost bits', () => {
  const spec = strategySpec();
  const f32 = Field.allocate(spec.grid, 'float32');
  const f64 = new PrecisionTrack(spec, 'float64', compile(spec).groups);
  assert.throws(() => f64.copyFrom(f32), error => error.code === 'trust_origin');

  // 同精度检查点可以作为可信起点。
  const track = new PrecisionTrack(spec, 'float64', compile(spec).groups);
  track.fillFromFrame(2);
  const checkpoint = track.checkpoint();
  const suffix = new PrecisionTrack(spec, 'float64', compile(spec).groups.slice(1));
  assert.doesNotThrow(() => suffix.copyFrom(checkpoint));
});

test('strategy CLI emits the report, supports replay comparison and the precision alias', t => {
  const folder = scratch(t);
  const reportPath = join(folder, 'strategy.json');
  const first = run(['strategy', 'fixtures/cancellation.json']);
  assert.equal(first.kind, 'precision-strategy');
  assert.equal(first.passed, true);
  writeFileSync(reportPath, JSON.stringify(first) + '\n');

  const replay = run(['strategy', 'fixtures/cancellation.json', reportPath]);
  assert.equal(replay.replay.consistent, true);
  assert.equal(replay.replay.decisionMatches, true);
  assert.equal(replay.replay.reportMatches, true);
  assert.equal(replay.decisionDigest, first.decisionDigest);

  const second = run(['strategy', 'fixtures/cancellation.json']);
  assert.deepEqual(second.decisions, first.decisions);
  assert.equal(second.decisionDigest, first.decisionDigest);

  const alias = run(['precision', 'fixtures/cancellation.json']);
  assert.equal(alias.decisionDigest, first.decisionDigest);

  const starved = join(folder, 'starved.json');
  const raw = cancellationRaw(rawItem => { rawItem.settings.memoryBytes = 900; });
  writeFileSync(starved, JSON.stringify(raw));
  const failed = run(['strategy', starved], 3);
  assert.equal(failed.passed, false);
  assert.equal(failed.budget.mode, 'unconfirmed');
  assert.equal(
    failed.frames.find(frame => frame.id === 'cancel-pair').observables
      .find(o => o.key === 'region:dark-cell').status,
    'unconfirmed',
  );

  assert.equal(run(['strategy'], 2).code, 'usage');
});

test('strategy replay detects a changed experiment decision', t => {
  const folder = scratch(t);
  const baseline = run(['strategy', 'fixtures/cancellation.json']);
  const prior = join(folder, 'prior.json');
  writeFileSync(prior, JSON.stringify(baseline) + '\n');

  const changedPath = join(folder, 'changed.json');
  const changed = cancellationRaw(raw => {
    raw.settings.strategy.darkEnergy = 1e-4; // 放宽暗区判据后不再需要升级
  });
  writeFileSync(changedPath, JSON.stringify(changed));
  const compared = run(['strategy', changedPath, prior], 3);
  assert.equal(compared.replay.decisionMatches, false);
  assert.equal(compared.replay.consistent, false);
  assert.equal(compared.passed, true);
});
