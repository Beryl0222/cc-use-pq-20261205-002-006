import { boolean, enumeration, identifier, integer, keys, LabError, list, record, unique } from '../contracts/check.js';
import type { Experiment, Precision } from '../contracts/experiment.js';
import { verify, type Verification } from './verify.js';

export interface Variant {
  id: string;
  precision: Precision;
  fuse: boolean;
  memoryBytes: number;
}

export interface CandidateResult {
  id: string;
  settings: Variant;
  verdict: 'pass' | 'accuracy' | 'memory';
  peakBytes: number | null;
  transforms: number | null;
  weightCalculations: number | null;
  worstError: number | null;
  failedFrames: string[];
  detail: string | null;
}

export interface Comparison {
  name: string;
  order: CandidateResult[];
  pareto: string[];
  preferred: string | null;
}

export function readVariants(raw: unknown): Variant[] {
  const input = list(raw, 1, 12, '候选设置');
  const variants = input.map((value, index): Variant => {
    const label = '候选 ' + (index + 1);
    const row = record(value, label);
    keys(row, ['id', 'precision', 'fuse', 'memoryBytes'], label);
    return {
      id: identifier(row.id, label + ' ID'),
      precision: enumeration<Precision>(row.precision, ['float32', 'float64'], label + ' 精度'),
      fuse: boolean(row.fuse, label + ' 融合'),
      memoryBytes: integer(row.memoryBytes, 64, 32 * 1024 * 1024, label + ' 内存预算'),
    };
  });
  unique(variants, row => row.id, '候选设置');
  return variants;
}

function rejected(variant: Variant, error: LabError): CandidateResult {
  return {
    id: variant.id,
    settings: variant,
    verdict: 'memory',
    peakBytes: null,
    transforms: null,
    weightCalculations: null,
    worstError: null,
    failedFrames: [],
    detail: error.message,
  };
}

function summary(variant: Variant, report: Verification): CandidateResult {
  let worstError = 0;
  for (const frame of report.frames) {
    worstError = Math.max(worstError, frame.error.maxAbsolute, ...frame.focus.map(check => check.error.maxAbsolute));
  }
  const costs = report.plan.groups.flatMap(group =>
    group.kind === 'spectral' && report.plan.resident.includes(group.key) ? [group] : []);
  const builds = new Map(costs.map(group => [group.key, group.items.length]));
  const tableCells = report.width * report.height * [...builds.values()].reduce((a, b) => a + b, 0);
  return {
    id: variant.id,
    settings: variant,
    verdict: report.passed ? 'pass' : 'accuracy',
    peakBytes: report.plan.peakBytes,
    transforms: report.counters.transforms,
    weightCalculations: report.counters.calculatedWeights + tableCells,
    worstError,
    failedFrames: report.frames.filter(frame => !frame.passed).map(frame => frame.id),
    detail: null,
  };
}

function dominates(left: CandidateResult, right: CandidateResult): boolean {
  const a = [left.transforms!, left.peakBytes!, left.weightCalculations!];
  const b = [right.transforms!, right.peakBytes!, right.weightCalculations!];
  return a.every((n, i) => n <= b[i]!) && a.some((n, i) => n < b[i]!);
}

function orderCandidates(a: CandidateResult, b: CandidateResult): number {
  return a.transforms! - b.transforms! || a.weightCalculations! - b.weightCalculations!
    || a.peakBytes! - b.peakBytes! || a.id.localeCompare(b.id, 'en');
}

export function compareVariants(spec: Experiment, variants: readonly Variant[]): Comparison {
  const order = variants.map(variant => {
    try {
      return summary(variant, verify({
        ...spec,
        settings: {
          ...spec.settings,
          precision: variant.precision,
          fuse: variant.fuse,
          memoryBytes: variant.memoryBytes,
        },
      }));
    } catch (error) {
      if (error instanceof LabError && error.code === 'budget') {
        return rejected(variant, error);
      }
      throw error;
    }
  });
  const passed = order.filter(row => row.verdict === 'pass');
  const pareto = passed.filter(row => !passed.some(other => dominates(other, row))).sort(orderCandidates);
  return {
    name: spec.name,
    order,
    pareto: pareto.map(row => row.id),
    preferred: pareto[0]?.id ?? null,
  };
}
