import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, fixture } from './support.mjs';

const folder = mkdtempSync(join(tmpdir(), 'wave-acceptance-'));
try {
  const input = 'fixtures/bench.json';
  const plan = run(['inspect', input]);
  assert.equal(plan.plan.resident.length, 1);
  assert.equal(plan.plan.transformsPerFrame, 4);
  assert.equal(plan.plan.unfusedTransformsPerFrame, 8);
  const report = run(['verify', input]);
  assert.equal(report.passed, true);
  assert.equal(report.frames.length, 3);
  assert.equal(report.frames[0].focus[0].id, 'phase');
  assert.equal(report.counters.tableBuilds, 1);
  assert.equal(report.counters.tableHits, 6);
  const trace = run(['trace', input, 'pulse']);
  assert.equal(trace.focus.length, 6);
  assert.ok(trace.focus.some(point => point.delta < 0));
  assert.equal(trace.firstFailure, null);
  const adjoint = run(['adjoint', input, 'pulse', 'window']);
  assert.ok(adjoint.passed);
  const mode = run(['mode', input, 'tone']);
  assert.ok(mode.passed);
  const output = join(folder, 'verified');
  const receipt = run(['issue', input, output]);
  const checked = run(['replay', output, receipt.manifestSha]);
  assert.equal(checked.passed, true);
  const tight = fixture();
  tight.settings.memoryBytes = 64;
  const impossible = join(folder, 'too-tight.json');
  writeFileSync(impossible, JSON.stringify(tight));
  assert.equal(run(['verify', impossible], 2).code, 'budget');
  const recovery = join(folder, 'recovered.json');
  tight.settings.memoryBytes = plan.plan.fieldBytes + plan.plan.fftBytes;
  writeFileSync(recovery, JSON.stringify(tight));
  const retried = run(['verify', recovery]);
  assert.equal(retried.passed, true);
  assert.equal(retried.counters.tableBuilds, 0);
  assert.equal(retried.plan.peakBytes, tight.settings.memoryBytes);
  assert.ok(Math.abs(retried.frames[0].output.energy - report.frames[0].output.energy) < 1e-8);

  // 选择性 Float32/Float64 精度策略：高能、弱信号、相位抵消三类输入。
  const strategy = run(['strategy', 'fixtures/cancellation.json']);
  assert.equal(strategy.kind, 'precision-strategy');
  assert.equal(strategy.passed, true);
  assert.equal(strategy.budget.mode, 'retain-checkpoint');
  assert.ok(strategy.budget.peakBytes <= strategy.budget.limit);
  const cancelFrame = strategy.frames.find(frame => frame.id === 'cancel-pair');
  assert.ok(cancelFrame.input.classes.includes('phase-cancellation'));
  const darkVerdict = cancelFrame.observables.find(item => item.key === 'region:dark-cell');
  assert.equal(darkVerdict.status, 'upgraded');
  assert.equal(darkVerdict.low.passed, false);
  assert.equal(darkVerdict.high.passed, true);
  assert.match(darkVerdict.provenance.frame, /cancel-pair/);
  assert.ok(darkVerdict.provenance.segments.some(segment => segment.stageId === 'boost'));
  assert.ok(cancelFrame.retained.some(item => item.id === 'checkpoint:wave-b' && item.precision === 'float64'));
  const totalVerdict = cancelFrame.observables.find(item => item.key === 'total');
  assert.equal(totalVerdict.status, 'reliable');
  assert.ok(strategy.frames.find(frame => frame.id === 'weak-signal').input.classes.includes('weak-signal'));

  // 相同实验重放：精度决定与完整报告一致；带上次报告做独立比对。
  const strategyCopy = join(folder, 'strategy-report.json');
  writeFileSync(strategyCopy, JSON.stringify(strategy) + '\n');
  const replayStrategy = run(['strategy', 'fixtures/cancellation.json', strategyCopy]);
  assert.equal(replayStrategy.replay.consistent, true);
  assert.equal(replayStrategy.decisionDigest, strategy.decisionDigest);
  const again = run(['strategy', 'fixtures/cancellation.json']);
  assert.equal(again.decisionDigest, strategy.decisionDigest);

  // 中等预算：保留检查点放不下，回退到从可信输入整体 Float64 重算。
  const cancelRaw = JSON.parse(readFileSync(new URL('../fixtures/cancellation.json', import.meta.url), 'utf8'));
  cancelRaw.settings.memoryBytes = 1500;
  const recomputeInput = join(folder, 'strategy-recompute.json');
  writeFileSync(recomputeInput, JSON.stringify(cancelRaw));
  const recompute = run(['strategy', recomputeInput]);
  assert.equal(recompute.passed, true);
  assert.equal(recompute.budget.mode, 'recompute-input');
  assert.equal(recompute.frames.find(frame => frame.id === 'cancel-pair').retained.length, 0);

  // 预算连必要复查都放不下：报告无法确认的暗区，退出码 3，低精度产物不得通过。
  cancelRaw.settings.memoryBytes = 900;
  const starvedInput = join(folder, 'strategy-starved.json');
  writeFileSync(starvedInput, JSON.stringify(cancelRaw));
  const starved = run(['strategy', starvedInput], 3);
  assert.equal(starved.passed, false);
  assert.equal(starved.confirmation, 'incomplete');
  assert.equal(starved.budget.mode, 'unconfirmed');
  const starvedDark = starved.frames.find(frame => frame.id === 'cancel-pair').observables
    .find(item => item.key === 'region:dark-cell');
  assert.equal(starvedDark.status, 'unconfirmed');
  assert.equal(starvedDark.low.passed, false);

  console.log(JSON.stringify({
    experiment: plan.name,
    frames: checked.frames,
    transforms: report.counters.transforms,
    manifest: receipt.manifestSha,
    budgetRecovered: retried.passed,
    strategyMode: strategy.budget.mode,
    strategyDigest: strategy.decisionDigest.slice(0, 16),
    darkStatus: darkVerdict.status,
    replayConsistent: replayStrategy.replay.consistent,
    recomputeFallback: recompute.budget.mode,
    unconfirmedBudget: starved.budget.mode,
  }));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
