import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readExperiment } from '../dist/contracts/experiment.js';

export function fixture() {
  return JSON.parse(readFileSync(new URL('../fixtures/bench.json', import.meta.url), 'utf8'));
}

export function spec(mod = () => {}) {
  const raw = fixture();
  mod(raw);
  return readExperiment(raw);
}

export function close(actual, expected, tolerance = 1e-10) {
  assert.ok(Math.abs(actual - expected) <= tolerance, JSON.stringify({ actual, expected, tolerance }));
}

export function scratch(test) {
  const folder = mkdtempSync(join(tmpdir(), 'wave-op-'));
  test.after(() => rmSync(folder, { force: true, recursive: true }));
  return folder;
}

export function run(args, code = 0) {
  const entry = resolve('dist/cli.js');
  const processResult = spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' });
  if (processResult.error) {
    throw processResult.error;
  }
  assert.equal(processResult.status, code, processResult.stderr);
  return JSON.parse(code === 2 ? processResult.stderr : processResult.stdout);
}
