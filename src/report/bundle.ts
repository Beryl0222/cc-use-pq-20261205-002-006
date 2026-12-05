import { join, resolve } from 'node:path';
import { identifier, integer, keys, LabError, record } from '../contracts/check.js';
import { readExperiment } from '../contracts/experiment.js';
import { verify, type Verification } from '../operator/verify.js';
import { canonical, sha } from './identity.js';
import { atomicDirectory, exactFiles, parse, readText } from './io.js';

const EXPERIMENT = 'experiment.json';
const REPORT = 'verification.json';
const MANIFEST = 'manifest.json';
const names = [EXPERIMENT, REPORT, MANIFEST] as const;

interface Fingerprint {
  bytes: number;
  sha256: string;
}

interface Manifest {
  schema: 1;
  experiment: string;
  passed: boolean;
  files: Record<typeof EXPERIMENT | typeof REPORT, Fingerprint>;
}

function digest(body: string): Fingerprint {
  return {
    bytes: Buffer.byteLength(body, 'utf8'),
    sha256: sha(body),
  };
}

function manifestFor(input: string, output: string, report: Verification): Manifest {
  return {
    schema: 1,
    experiment: report.name,
    passed: report.passed,
    files: {
      [EXPERIMENT]: digest(input),
      [REPORT]: digest(output),
    },
  };
}

export function issue(path: string, raw: unknown) {
  const experiment = readExperiment(raw);
  const report = verify(experiment);
  const input = canonical(raw) + '\n';
  const output = canonical(report) + '\n';
  const manifest = manifestFor(input, output, report);
  const body = canonical(manifest) + '\n';
  const target = atomicDirectory(path, new Map([
    [EXPERIMENT, input],
    [REPORT, output],
    [MANIFEST, body],
  ]));
  return {
    target,
    manifest,
    manifestSha: sha(body),
  };
}

export function digestText(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) {
    throw new LabError('digest', '需要完整的小写 SHA-256');
  }
  return value;
}

function fingerprint(value: unknown, name: string): Fingerprint {
  const row = record(value, name);
  keys(row, ['bytes', 'sha256'], name);
  return {
    bytes: integer(row.bytes, 1, 8 * 1024 * 1024, name + ' 长度'),
    sha256: digestText(row.sha256),
  };
}

function readManifest(body: string): Manifest {
  const row = record(parse(body), '证据清单');
  keys(row, ['schema', 'experiment', 'passed', 'files'], '证据清单');
  if (row.schema !== 1 || typeof row.passed !== 'boolean') {
    throw new LabError('manifest', '不支持的证据清单版本或结论');
  }
  const inventory = record(row.files, '证据文件');
  keys(inventory, [EXPERIMENT, REPORT], '证据文件');
  const parsed: Manifest = {
    schema: 1,
    experiment: identifier(row.experiment, '实验名'),
    passed: row.passed,
    files: {
      [EXPERIMENT]: fingerprint(inventory[EXPERIMENT], EXPERIMENT),
      [REPORT]: fingerprint(inventory[REPORT], REPORT),
    },
  };
  if (canonical(parsed) + '\n' !== body) {
    throw new LabError('manifest', '证据清单编码不是标准编码');
  }
  return parsed;
}

function fromFolder(path: string, name: string, expected: Fingerprint): string {
  const body = readText(join(path, name), expected.bytes);
  const found = digest(body);
  if (found.bytes !== expected.bytes || found.sha256 !== expected.sha256) {
    throw new LabError('digest_mismatch', name + ' 的摘要或长度不一致');
  }
  return body;
}

export function checkBundle(path: string, expected?: string) {
  const location = resolve(path);
  exactFiles(location, names);
  const body = readText(join(location, MANIFEST), 4096);
  const manifestSha = sha(body);
  if (expected !== undefined && digestText(expected) !== manifestSha) {
    throw new LabError('manifest_mismatch', '独立清单摘要不一致');
  }
  const manifest = readManifest(body);
  const input = fromFolder(location, EXPERIMENT, manifest.files[EXPERIMENT]);
  const output = fromFolder(location, REPORT, manifest.files[REPORT]);
  const spec = readExperiment(parse(input));
  if (spec.name !== manifest.experiment) {
    throw new LabError('experiment_mismatch', '清单和实验名称不一致');
  }
  const report = record(parse(output), '报告');
  if (report.schema !== 1 || report.name !== spec.name || report.passed !== manifest.passed
      || report.width !== spec.grid.width || report.height !== spec.grid.height
      || report.precision !== spec.settings.precision
      || !Array.isArray(report.frames) || report.frames.length !== spec.frames.length
      || report.frames.some((item: unknown, index) => record(item, '报告帧').id !== spec.frames[index]!.id)) {
    throw new LabError('report_mismatch', '报告与实验、帧顺序或清单结论不符');
  }
  return {
    location,
    manifestSha,
    manifest,
    frames: spec.frames.length,
  };
}

export function replay(path: string, expected?: string) {
  const receipt = checkBundle(path, expected);
  const input = fromFolder(receipt.location, EXPERIMENT, receipt.manifest.files[EXPERIMENT]);
  const spec = readExperiment(parse(input));
  const report = verify(spec);
  const actual = digest(canonical(report) + '\n');
  if (actual.sha256 !== receipt.manifest.files[REPORT].sha256) {
    throw new LabError('replay_mismatch', '当前运行时重放不能复现包内结果');
  }
  return { ...receipt, replayed: true, passed: report.passed };
}
