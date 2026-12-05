import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { checkBundle, issue, replay } from '../dist/report/bundle.js';
import { canonical, sha } from '../dist/report/identity.js';
import { fixture, scratch, run } from './support.mjs';

test('proof package binds inputs, tolerances and the exact re-executable report', t => {
  const folder = scratch(t);
  const path = join(folder, 'evidence');
  const experiment = fixture();
  const issued = issue(path, experiment);
  assert.equal(issued.manifest.passed, true);
  assert.equal(issued.manifest.experiment, 'bench');
  const checked = checkBundle(path, issued.manifestSha);
  assert.equal(checked.frames, 3);
  assert.deepEqual(checked.manifest, issued.manifest);
  const result = replay(path, issued.manifestSha);
  assert.equal(result.replayed, true);
  assert.equal(result.passed, true);
  assert.equal(issue(path, structuredClone(experiment)).manifestSha, issued.manifestSha);
  assert.deepEqual(readdirSync(folder), ['evidence']);
});

test('stale independently shared manifest digest causes an explicit rejection', t => {
  const folder = scratch(t);
  const bundle = join(folder, 'proof');
  const issued = issue(bundle, fixture());
  const wrong = '0'.repeat(64);
  assert.notEqual(issued.manifestSha, wrong);
  assert.throws(() => checkBundle(bundle, wrong), { code: 'manifest_mismatch' });
  assert.throws(() => checkBundle(bundle, '1234'), { code: 'digest' });
  assert.equal(checkBundle(bundle).manifestSha, issued.manifestSha);
});

test('an existing package cannot be replaced by different content', t => {
  const folder = scratch(t);
  const path = join(folder, 'proof');
  const original = issue(path, fixture());
  const different = fixture();
  different.frames[0].phase = 0.7;
  assert.throws(() => issue(path, different), { code: 'exists' });
  assert.equal(checkBundle(path).manifestSha, original.manifestSha);
  const list = readdirSync(folder);
  assert.deepEqual(list, ['proof']);
});

test('binary mutations, extra files and external links are not accepted', t => {
  const folder = scratch(t);
  const path = join(folder, 'proof');
  issue(path, fixture());
  const report = join(path, 'verification.json');
  const original = readFileSync(report, 'utf8');
  writeFileSync(report, original.replace('float64', 'float32'));
  assert.throws(() => checkBundle(path), { code: 'digest_mismatch' });
  writeFileSync(report, original);
  assert.equal(checkBundle(path).frames, 3);
  writeFileSync(join(folder, 'other.txt'), 'not part of the report');
  symlinkSync(join(folder, 'other.txt'), join(path, 'foreign'));
  assert.throws(() => checkBundle(path), { code: 'files' });
});

test('a forged numerical change with recomputed local digest still fails replay', t => {
  const folder = scratch(t);
  const path = join(folder, 'forged');
  issue(path, fixture());
  const reportFile = join(path, 'verification.json');
  const manifestFile = join(path, 'manifest.json');
  const report = JSON.parse(readFileSync(reportFile, 'utf8'));
  report.frames[0].output.energy += 0.5;
  const modified = canonical(report) + '\n';
  writeFileSync(reportFile, modified);
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  manifest.files['verification.json'] = { bytes: Buffer.byteLength(modified), sha256: sha(modified) };
  writeFileSync(manifestFile, canonical(manifest) + '\n');
  assert.equal(checkBundle(path).frames, 3);
  assert.throws(() => replay(path), { code: 'replay_mismatch' });
});

test('a failed numerical result survives export and exit codes reflect contract', t => {
  const folder = scratch(t);
  const path = join(folder, 'failed');
  const input = join(folder, 'input.json');
  const experiment = fixture();
  experiment.settings.precision = 'float32';
  experiment.settings.tolerances = { abs: 0, rel: 0, energy: 0 };
  writeFileSync(input, JSON.stringify(experiment));
  const tested = run(['verify', input], 3);
  assert.equal(tested.passed, false);
  assert.ok(tested.frames[0].error.failing > 0);
  const recorded = run(['issue', input, path], 3);
  assert.equal(recorded.manifest.passed, false);
  assert.equal(run(['check', path]).manifest.passed, false);
  assert.equal(run(['replay', path], 3).passed, false);
  assert.equal(run(['measure', input, '3', '0'], 2).code, 'benchmark_accuracy');
});

function start(args) {
  return new Promise((resolveExit, reject) => {
    const worker = spawn(process.execPath, [resolve('dist/cli.js'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    worker.stdout.setEncoding('utf8').on('data', part => { out += part; });
    worker.stderr.setEncoding('utf8').on('data', part => { err += part; });
    worker.once('error', reject);
    worker.once('close', status => resolveExit({ status, body: JSON.parse(status === 2 ? err : out) }));
  });
}

test('concurrent issuers on one destination preserve one complete experiment', async t => {
  const folder = scratch(t);
  const path = join(folder, 'shared');
  const input = [0.3, 0.45].map((phase, i) => {
    const raw = fixture();
    raw.frames[1].phase = phase;
    const filename = join(folder, i + '.json');
    writeFileSync(filename, JSON.stringify(raw));
    return filename;
  });
  const outcomes = await Promise.all(input.map(file => start(['issue', file, path])));
  assert.deepEqual(outcomes.map(item => item.status).sort(), [0, 2]);
  assert.ok(['exists', 'busy'].includes(outcomes.find(item => item.status === 2).body.code));
  const accepted = outcomes.find(item => item.status === 0).body;
  assert.equal(replay(path).manifestSha, accepted.manifestSha);
  assert.deepEqual(readdirSync(folder).sort(), ['0.json', '1.json', 'shared']);
});

test('an occupied path and an interrupted peer leave candidate evidence untouched', t => {
  const folder = scratch(t);
  const path = join(folder, 'new');
  const guard = path + '.publish-lock';
  writeFileSync(guard, '');
  const raw = fixture();
  assert.throws(() => issue(path, raw), { code: 'busy' });
  assert.deepEqual(readdirSync(folder), ['new.publish-lock']);
  const other = join(folder, 'existing');
  mkdirSync(other);
  assert.throws(() => issue(other, raw), { code: 'exists' });
  assert.deepEqual(readdirSync(other), []);
});

test('improper UTF-8 and wrong invocation are reported as input errors', t => {
  const folder = scratch(t);
  const file = join(folder, 'bad.json');
  writeFileSync(file, Buffer.from([255, 254]));
  assert.equal(run(['inspect', file], 2).code, 'encoding');
  writeFileSync(file, 'not-json');
  assert.equal(run(['inspect', file], 2).code, 'json');
  assert.equal(run(['inspect'], 2).code, 'usage');
});
