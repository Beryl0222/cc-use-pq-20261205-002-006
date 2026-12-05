import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  console.log(JSON.stringify({
    experiment: plan.name,
    frames: checked.frames,
    transforms: report.counters.transforms,
    manifest: receipt.manifestSha,
    budgetRecovered: retried.passed,
  }));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
