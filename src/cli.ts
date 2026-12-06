import { identifier, integer, LabError } from './contracts/check.js';
import { readExperiment } from './contracts/experiment.js';
import { verifyAdjoint } from './kernels/adjoint.js';
import { benchmark } from './operator/timing.js';
import { inspect } from './operator/inspect.js';
import { probeMode } from './operator/modes.js';
import { isolate } from './operator/trace.js';
import { compareVariants, readVariants } from './operator/variants.js';
import { verify } from './operator/verify.js';
import { runStrategy, assertStrategyReport } from './operator/strategy.js';
import { checkBundle, issue, replay } from './report/bundle.js';
import { canonical, sha } from './report/identity.js';
import { readJson } from './report/io.js';

const help = [
  '用法',
  '  node dist/cli.js inspect EXPERIMENT.json',
  '  node dist/cli.js verify EXPERIMENT.json',
  '  node dist/cli.js trace EXPERIMENT.json FRAME',
  '  node dist/cli.js mode EXPERIMENT.json FRAME',
  '  node dist/cli.js adjoint EXPERIMENT.json INPUT_FRAME PROBE_FRAME',
  '  node dist/cli.js compare EXPERIMENT.json VARIANTS.json',
  '  node dist/cli.js measure EXPERIMENT.json SAMPLES WARMUPS',
  '  node dist/cli.js strategy EXPERIMENT.json [PREVIOUS_STRATEGY.json]',
  '  node dist/cli.js issue EXPERIMENT.json OUTPUT',
  '  node dist/cli.js check OUTPUT [MANIFEST_SHA256]',
  '  node dist/cli.js replay OUTPUT [MANIFEST_SHA256]',
].join('\n');

interface Result {
  body: unknown;
  exit: 0 | 3;
}

function usage(): never {
  throw new LabError('usage', help);
}

function ready(body: unknown, passed = true): Result {
  return { body, exit: passed ? 0 : 3 };
}

function run(args: string[]): Result {
  const [command, first, second, third] = args;
  if (command === 'check' || command === 'replay') {
    if ((args.length !== 2 && args.length !== 3) || !first) {
      return usage();
    }
    if (command === 'check') {
      return ready(checkBundle(first, second));
    }
    const result = replay(first, second);
    return ready(result, result.passed);
  }
  if (command === 'strategy' || command === 'precision' || command === 'precision-strategy' || command === 'run-strategy') {
    if ((args.length !== 2 && args.length !== 3) || !first) {
      return usage();
    }
    const spec = readExperiment(readJson(first));
    const report = runStrategy(spec);
    if (!second) {
      return ready(report, report.passed);
    }
    const previous = assertStrategyReport(readJson(second));
    const decisionMatches = previous.decisionDigest === report.decisionDigest;
    const normalize = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;
    const reportMatches = sha(canonical(normalize(previous))) === sha(canonical(normalize(report)));
    const replay = {
      previous: second,
      decisionDigest: report.decisionDigest,
      previousDecisionDigest: previous.decisionDigest,
      decisionMatches,
      reportMatches,
      consistent: decisionMatches && reportMatches,
    };
    const body = { ...report, replay };
    return ready(body, report.passed && replay.consistent);
  }
  const counts = { inspect: 2, verify: 2, trace: 3, mode: 3, adjoint: 4, compare: 3, measure: 4, issue: 3 } as const;
  type ExperimentCommand = keyof typeof counts;
  const op = command as ExperimentCommand;
  if (!first || !Object.hasOwn(counts, op) || args.length !== counts[op]) {
    return usage();
  }
  const input = readJson(first);
  const spec = readExperiment(input);
  switch (op) {
    case 'inspect':
      return ready(inspect(spec));
    case 'verify': {
      const result = verify(spec);
      return ready(result, result.passed);
    }
    case 'trace': {
      const result = isolate(spec, identifier(second, '观测帧'));
      return ready(result, result.firstFailure === null);
    }
    case 'mode': {
      const result = probeMode(spec, identifier(second, '单频帧'));
      return ready(result, result.passed);
    }
    case 'adjoint': {
      const result = verifyAdjoint(spec, identifier(second, '输入帧'), identifier(third, '探针帧'));
      return ready(result, result.passed);
    }
    case 'compare': {
      const result = compareVariants(spec, readVariants(readJson(second!)));
      return ready(result, result.preferred !== null);
    }
    case 'measure':
      return ready(benchmark(spec, integer(Number(second), 3, 30, '采样次数'), integer(Number(third), 0, 10, '预热次数')));
    case 'issue': {
      const receipt = issue(second!, input);
      return ready(receipt, receipt.manifest.passed);
    }
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(help + '\n');
  } else {
    const result = run(args);
    process.stdout.write(JSON.stringify(result.body, null, 2) + '\n');
    process.exitCode = result.exit;
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof LabError ? error.code : 'io';
  process.stderr.write(JSON.stringify({ code, message }) + '\n');
  process.exitCode = 2;
}
