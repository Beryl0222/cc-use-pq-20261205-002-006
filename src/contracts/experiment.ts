import { boolean, enumeration, identifier, integer, keys, LabError, list, power, real, record, unique } from './check.js';

export type Precision = 'float64' | 'float32';
export interface Shape {
  width: number;
  height: number;
}
export interface GridConfig extends Shape {
  pitchX: number;
  pitchY: number;
}
export type Pattern =
  | { kind: 'impulse'; x: number; y: number; amplitude: number; phase: number }
  | { kind: 'plane'; binX: number; binY: number; amplitude: number; phase: number }
  | { kind: 'samples'; real: number[]; imag: number[] }
  | { kind: 'aperture'; left: number; top: number; right: number; bottom: number; amplitude: number; phase: number };

export type Stage =
  | { id: string; kind: 'propagate'; distance: number; cutoff: number }
  | { id: string; kind: 'gain'; amplitude: number; phase: number }
  | { id: string; kind: 'tilt'; binX: number; binY: number }
  | { id: string; kind: 'aperture'; left: number; top: number; right: number; bottom: number };

export type StageKind = Stage['kind'];

export interface Region {
  id: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface FrameInput {
  id: string;
  pattern: Pattern;
}

export interface Tolerance {
  abs: number;
  rel: number;
  energy: number;
  denominator: number;
}

/**
 * 精度策略的可靠性判据。所有阈值都在报告中回显，便于把结论追溯到具体输入与段。
 * - darkFraction：高频参考能量占总能量不超过该比例的区域视为暗区。
 * - darkEnergy：暗区能量误差的绝对上限（能量单位为模方和）。
 * - cancellationRatio：暗区均方根幅度相对全场均方根幅度的比值不超过该值时，标记相位抵消。
 * - amplificationGain：单段能量放大倍数达到该值时，标记后续放大风险。
 */
export interface StrategyPolicy {
  darkFraction: number;
  darkEnergy: number;
  cancellationRatio: number;
  amplificationGain: number;
}

export interface Experiment {
  schema: 1;
  name: string;
  grid: GridConfig;
  wavelength: number;
  frames: FrameInput[];
  stages: Stage[];
  regions: Region[];
  focus: string[];
  settings: {
    precision: Precision;
    fuse: boolean;
    memoryBytes: number;
    reference: 'direct' | 'separable';
    tolerances: Tolerance;
    strategy: StrategyPolicy;
  };
}

function window(input: Record<string, unknown>, shape: Shape, label: string) {
  const left = integer(input.left, 0, shape.width - 1, label + '.left');
  const top = integer(input.top, 0, shape.height - 1, label + '.top');
  const right = integer(input.right, left + 1, shape.width, label + '.right');
  const bottom = integer(input.bottom, top + 1, shape.height, label + '.bottom');
  return { left, top, right, bottom };
}

const WINDOW = ['left', 'top', 'right', 'bottom'];

function polar(input: Record<string, unknown>, label: string) {
  return {
    amplitude: real(input.amplitude ?? 1, 0, 64, label + '.amplitude'),
    phase: real(input.phase ?? 0, -Math.PI, Math.PI, label + '.phase'),
  };
}

function bins(input: Record<string, unknown>, shape: Shape, label: string) {
  return {
    binX: integer(input.binX, -shape.width / 2, shape.width / 2 - 1, label + '.binX'),
    binY: integer(input.binY, -shape.height / 2, shape.height / 2 - 1, label + '.binY'),
  };
}

function samples(input: unknown, size: number, path: string): number[] {
  return list(input, size, size, path).map((x, index) => real(x, -64, 64, path + '[' + index + ']'));
}

function pattern(value: unknown, shape: Shape, label: string): FrameInput {
  const row = record(value, label);
  const id = identifier(row.id, label + '.id');
  const kind = enumeration<Pattern['kind']>(row.kind, ['impulse', 'plane', 'samples', 'aperture'], label + '.kind');
  switch (kind) {
    case 'impulse':
      keys(row, ['id', 'kind', 'x', 'y', 'amplitude', 'phase'], label);
      return {
        id,
        pattern: {
          kind,
          ...polar(row, label),
          x: integer(row.x, 0, shape.width - 1, label + '.x'),
          y: integer(row.y, 0, shape.height - 1, label + '.y'),
        },
      };
    case 'plane':
      keys(row, ['id', 'kind', 'binX', 'binY', 'amplitude', 'phase'], label);
      return { id, pattern: { kind, ...bins(row, shape, label), ...polar(row, label) } };
    case 'aperture':
      keys(row, ['id', 'kind', ...WINDOW, 'amplitude', 'phase'], label);
      return { id, pattern: { kind, ...window(row, shape, label), ...polar(row, label) } };
    case 'samples': {
      keys(row, ['id', 'kind', 'real', 'imag'], label);
      const size = shape.width * shape.height;
      return {
        id,
        pattern: {
          kind,
          real: samples(row.real, size, label + '.real'),
          imag: samples(row.imag, size, label + '.imag'),
        },
      };
    }
  }
}

function stage(value: unknown, shape: Shape, label: string): Stage {
  const row = record(value, label);
  const id = identifier(row.id, label + '.id');
  const kind = enumeration<StageKind>(row.kind, ['gain', 'tilt', 'aperture', 'propagate'], label + '.kind');
  switch (kind) {
    case 'gain':
      keys(row, ['id', 'kind', 'amplitude', 'phase'], label);
      return { id, kind, ...polar(row, label) };
    case 'tilt':
      keys(row, ['id', 'kind', 'binX', 'binY'], label);
      return { id, kind, ...bins(row, shape, label) };
    case 'aperture':
      keys(row, ['id', 'kind', ...WINDOW], label);
      return { id, kind, ...window(row, shape, label) };
    case 'propagate':
      keys(row, ['id', 'kind', 'distance', 'cutoff'], label);
      return {
        id, kind,
        distance: real(row.distance, -10, 10, label + '.distance'),
        cutoff: real(row.cutoff ?? 1, 0.001, 1, label + '.cutoff'),
      };
  }
}

function tolerances(value: unknown, precision: Precision): Tolerance {
  const row = record(value ?? {}, 'tolerances');
  keys(row, ['abs', 'rel', 'energy', 'denominator'], 'tolerances');
  const initial = precision === 'float32' ? 1e-5 : 1e-9;
  return {
    abs: real(row.abs ?? initial, 0, 0.25, 'tolerances.abs'),
    rel: real(row.rel ?? initial, 0, 0.25, 'tolerances.rel'),
    energy: real(row.energy ?? initial, 0, 0.25, 'tolerances.energy'),
    denominator: real(row.denominator ?? 1e-10, 1e-15, 1, 'tolerances.denominator'),
  };
}

function strategyPolicy(value: unknown): StrategyPolicy {
  const row = record(value ?? {}, 'settings.strategy');
  keys(row, ['darkFraction', 'darkEnergy', 'cancellationRatio', 'amplificationGain'], 'settings.strategy');
  return {
    darkFraction: real(row.darkFraction ?? 1e-3, 0, 1, 'settings.strategy.darkFraction'),
    darkEnergy: real(row.darkEnergy ?? 1e-7, 1e-15, 1e6, 'settings.strategy.darkEnergy'),
    cancellationRatio: real(
      row.cancellationRatio ?? 1e-2,
      0,
      1,
      'settings.strategy.cancellationRatio',
    ),
    amplificationGain: real(
      row.amplificationGain ?? 1.5,
      1,
      1e6,
      'settings.strategy.amplificationGain',
    ),
  };
}

export function readExperiment(value: unknown): Experiment {
  const row = record(value, '实验');
  keys(row, ['schema', 'name', 'grid', 'wavelength', 'frames', 'stages', 'regions', 'focus', 'settings'], '实验');
  if (row.schema !== 1) {
    throw new LabError('schema', '实验版本须为 1');
  }
  const grid = record(row.grid, 'grid');
  keys(grid, ['width', 'height', 'pitchX', 'pitchY'], 'grid');
  const shape = {
    width: power(grid.width, 'grid.width'),
    height: power(grid.height, 'grid.height'),
    pitchX: real(grid.pitchX, 1e-8, 1, 'grid.pitchX'),
    pitchY: real(grid.pitchY, 1e-8, 1, 'grid.pitchY'),
  };
  const frames = list(row.frames, 1, 16, 'frames').map((item, i) => pattern(item, shape, 'frames[' + i + ']'));
  unique(frames, item => item.id, 'frames');
  const stages = list(row.stages, 1, 12, 'stages').map((item, i) => stage(item, shape, 'stages[' + i + ']'));
  unique(stages, item => item.id, 'stages');
  const regions = list(row.regions, 1, 32, 'regions').map((item, i) => {
    const label = 'regions[' + i + ']';
    const region = record(item, label);
    keys(region, ['id', ...WINDOW], label);
    return { id: identifier(region.id, label + '.id'), ...window(region, shape, label) };
  });
  unique(regions, item => item.id, 'regions');
  const focus = list(row.focus ?? [], 0, stages.length, 'focus').map(item => identifier(item, 'focus'));
  unique(focus, item => item, 'focus');
  for (const id of focus) {
    if (!stages.some(item => item.id === id)) {
      throw new LabError('focus', '中间核对点未对应任何阶段 ' + id);
    }
  }
  const settings = record(row.settings ?? {}, 'settings');
  keys(settings, ['precision', 'fuse', 'memoryBytes', 'reference', 'tolerances', 'strategy'], 'settings');
  const precision = enumeration<Precision>(settings.precision ?? 'float64', ['float64', 'float32'], 'precision');
  const reference = enumeration<'direct' | 'separable'>(settings.reference ?? 'separable', ['direct', 'separable'], 'reference');
  if (reference === 'direct' && shape.width * shape.height > 256) {
    throw new LabError('direct_limit', '二维直接参照仅支持最多 256 个格点');
  }
  return {
    schema: 1,
    name: identifier(row.name, 'name'),
    grid: shape,
    wavelength: real(row.wavelength, 1e-8, 1, 'wavelength'),
    frames, stages, regions, focus,
    settings: {
      precision,
      reference,
      fuse: boolean(settings.fuse ?? true, 'fuse'),
      memoryBytes: integer(settings.memoryBytes ?? 4 * 1024 * 1024, 64, 32 * 1024 * 1024, 'memoryBytes'),
      tolerances: tolerances(settings.tolerances, precision),
      strategy: strategyPolicy(settings.strategy),
    },
  };
}
