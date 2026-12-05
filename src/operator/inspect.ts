import type { Experiment } from '../contracts/experiment.js';
import { composeResponse, type Propagation } from '../kernels/transfer.js';
import { compile } from '../planner/compile.js';
import { costProfile } from '../planner/cost.js';

interface Band {
  id: string;
  retained: number;
  removed: number;
  minGain: number;
  maxGain: number;
  minPhase: number | null;
  maxPhase: number | null;
}

function measureBand(spec: Experiment, stages: Propagation[]): Band {
  const { grid, wavelength } = spec;
  let retained = 0;
  let removed = 0;
  let minGain = Infinity;
  let maxGain = 0;
  let minPhase = Infinity;
  let maxPhase = -Infinity;
  for (let y = 0; y < grid.height; y++) {
    for (let x = 0; x < grid.width; x++) {
      const [re, im] = composeResponse(grid, wavelength, stages, x, y);
      const gain = Math.hypot(re, im);
      if (gain === 0) {
        removed++;
        continue;
      }
      retained++;
      minGain = Math.min(minGain, gain);
      maxGain = Math.max(maxGain, gain);
      const phase = Math.atan2(im, re);
      minPhase = Math.min(minPhase, phase);
      maxPhase = Math.max(maxPhase, phase);
    }
  }
  return {
    id: stages.map(stage => stage.id).join('/'),
    retained,
    removed,
    minGain: retained ? minGain : 0,
    maxGain,
    minPhase: retained ? minPhase : null,
    maxPhase: retained ? maxPhase : null,
  };
}

export function inspect(spec: Experiment) {
  const plan = compile(spec);
  return {
    name: spec.name,
    shape: spec.grid,
    frames: spec.frames.map(frame => frame.id),
    stages: spec.stages.map(stage => stage.id),
    retained: plan.groups.flatMap(group => group.kind === 'spectral' ? [measureBand(spec, group.items)] : []),
    plan,
    cost: costProfile(spec),
  };
}
