import type { Experiment } from '../contracts/experiment.js';
import { Field, fill } from '../grid/field.js';
import { FFT } from '../kernels/fft.js';
import { multiply, prepareResponse, spatial, spectral } from '../kernels/transfer.js';
import { compile, type Group, type Plan } from '../planner/compile.js';
import { LabError } from '../contracts/check.js';

export interface Counters {
  transforms: number;
  tableBuilds: number;
  tableHits: number;
  calculatedWeights: number;
  fieldPasses: number;
}

export interface Observation {
  id: string;
  field: Field;
}

export class CandidateOperator {
  readonly plan: Plan;
  private readonly field: Field;
  private readonly fft?: FFT;
  private readonly tables = new Map<string, Field>();
  private readonly counters: Counters = {
    transforms: 0,
    tableBuilds: 0,
    tableHits: 0,
    calculatedWeights: 0,
    fieldPasses: 0,
  };

  constructor(readonly experiment: Experiment) {
    this.plan = compile(experiment);
    this.field = Field.allocate(experiment.grid, experiment.settings.precision);
    if (this.plan.transformsPerFrame) {
      this.fft = new FFT(experiment.grid, experiment.settings.precision);
    }
    const resident = new Set(this.plan.resident);
    for (const group of this.plan.groups) {
      if (group.kind !== 'spectral' || !resident.delete(group.key)) {
        continue;
      }
      const table = Field.allocate(experiment.grid, experiment.settings.precision);
      prepareResponse(experiment.grid, experiment.wavelength, group.items, table);
      this.tables.set(group.key, table);
      this.counters.tableBuilds++;
    }
    const bytes = this.field.bytes + (this.fft?.bytes ?? 0)
      + [...this.tables.values()].reduce((total, table) => total + table.bytes, 0);
    if (bytes !== this.plan.peakBytes) {
      throw new LabError('budget_accounting', '算子缓冲的实际开销与计划不符');
    }
  }

  profile(): Counters {
    return { ...this.counters };
  }

  *observe(index: number): Generator<Observation, Field> {
    const { grid, wavelength, frames } = this.experiment;
    const frame = frames[index];
    if (!frame) {
      throw new LabError('frame', '帧号超出实验范围');
    }
    fill(this.field, frame.pattern);
    for (const group of this.plan.groups) {
      if (group.kind === 'spatial') {
        spatial(this.field, grid, group.items);
      } else {
        this.propagate(group, wavelength);
      }
      this.counters.fieldPasses++;
      this.field.requireFinite(group.items.at(-1)!.id);
      if (group.checkpoint !== null) {
        yield { id: group.checkpoint, field: this.field };
      }
    }
    return this.field;
  }

  private propagate(group: Extract<Group, { kind: 'spectral' }>, wavelength: number): void {
    const fft = this.fft!;
    fft.transform(this.field, false);
    const table = this.tables.get(group.key);
    if (table) {
      multiply(this.field, table);
      this.counters.tableHits++;
    } else {
      spectral(this.field, this.experiment.grid, wavelength, group.items);
      this.counters.calculatedWeights += this.field.width * this.field.height * group.items.length;
    }
    fft.transform(this.field, true);
    this.counters.transforms += 2;
  }
}
