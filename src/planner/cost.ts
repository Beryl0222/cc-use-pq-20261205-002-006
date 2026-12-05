import type { Experiment } from '../contracts/experiment.js';
import { compile, type Group } from './compile.js';

export interface CostRow {
  stages: string[];
  domain: 'spectral' | 'spatial';
  transformPairs: number;
  butterflyOperations: number;
  intermediateBuffers: number;
  pointwiseMultiplications: number;
  coefficientEvaluations: number;
  checkpoint: string | null;
}

export interface CostProfile {
  rows: CostRow[];
  total: Omit<CostRow, 'domain' | 'stages' | 'checkpoint'>;
}

function estimate(group: Group, cells: number, logarithm: number, frames: number, cached: Set<string>): CostRow {
  const row: CostRow = {
    stages: group.items.map(stage => stage.id),
    domain: group.kind,
    transformPairs: 0,
    butterflyOperations: 0,
    intermediateBuffers: 0,
    pointwiseMultiplications: cells * frames,
    coefficientEvaluations: 0,
    checkpoint: group.checkpoint,
  };
  if (group.kind === 'spatial') {
    row.coefficientEvaluations = cells * frames * group.items.length;
    return row;
  }
  row.transformPairs = frames;
  row.butterflyOperations = frames * cells * logarithm;
  row.coefficientEvaluations = cells * frames * group.items.length;
  if (cached.has(group.key)) {
    row.intermediateBuffers = 1;
    row.coefficientEvaluations = cells * group.items.length;
    cached.delete(group.key);
  }
  return row;
}

export function costProfile(spec: Experiment): CostProfile {
  const plan = compile(spec);
  const cached = new Set(plan.resident);
  const resident = new Set(plan.resident);
  const cells = spec.grid.width * spec.grid.height;
  const logarithm = Math.log2(cells);
  const rows = plan.groups.map(group => {
    const row = estimate(group, cells, logarithm, spec.frames.length, cached);
    if (group.kind === 'spectral' && resident.has(group.key) && row.intermediateBuffers === 0) {
      row.coefficientEvaluations = 0;
    }
    return row;
  });
  return {
    rows,
    total: rows.reduce((sum, row) => ({
      transformPairs: sum.transformPairs + row.transformPairs,
      butterflyOperations: sum.butterflyOperations + row.butterflyOperations,
      intermediateBuffers: sum.intermediateBuffers + row.intermediateBuffers,
      pointwiseMultiplications: sum.pointwiseMultiplications + row.pointwiseMultiplications,
      coefficientEvaluations: sum.coefficientEvaluations + row.coefficientEvaluations,
    }), {
      transformPairs: 0,
      butterflyOperations: 0,
      intermediateBuffers: 0,
      pointwiseMultiplications: 0,
      coefficientEvaluations: 0,
    }),
  };
}
