import { LabError } from '../contracts/check.js';
import type { Experiment, StrategyPolicy } from '../contracts/experiment.js';
import { Field, fill } from '../grid/field.js';
import { Readout, type Measurement } from '../grid/readout.js';
import { Reference } from '../kernels/reference.js';
import { canonical, sha } from '../report/identity.js';
import { compile, type Group, type Plan } from '../planner/compile.js';
import { CandidateOperator } from './candidate.js';
import { PrecisionTrack } from './precision-track.js';
import { compareFields, type FieldError } from './metrics.js';

/**
 * 选择性精度策略引擎。
 *
 * 工作分两层：
 * 1. 离线侦察（独立 Float64 参照 + 同精度逐段诊断）——探针缓冲不计入设备内存预算，
 *    用于发现相位抵消、后续放大以及每个读出量的误差增长轨迹，并把结论定位到帧与段；
 * 2. 预算化策略执行——在 memoryBytes 上限内选择 Float32 基线之外的 Float64 保留/重算路径，
 *    高精度重算只接受原始模式填充或同精度检查点作为可信起点。
 *
 * 预算无法支持必要的高精度复查时，相关读出量标记为 unconfirmed，整体 passed=false，
 * 绝不把低精度产物标成已通过。
 */

export type ObservableStatus = 'reliable' | 'upgraded' | 'unconfirmed' | 'failed';
export type BudgetMode = 'none-needed' | 'retain-checkpoint' | 'recompute-input' | 'unconfirmed';
export type DecisionAction = 'run-low' | 'hp-prefix' | 'hp-checkpoint' | 'hp-suffix';

export interface ObservableDescriptor {
  key: string;
  kind: 'total' | 'unobserved' | 'region' | 'dark';
  regionId?: string;
  label: string;
}

export interface TrajectoryPoint {
  stageIndex: number;
  stageId: string;
  groupIndex: number;
  groupId: string;
  lowEnergy: number;
  probeEnergy: number;
  error: number;
  increment: number;
  permitted: number;
  crossed: boolean;
}

export interface RiskMarker {
  groupIndex: number;
  groupId: string;
  stageId: string;
  kind: 'cancellation' | 'amplification';
  detail: string;
  ratio?: number;
  gain?: number;
  regionId?: string;
}

export interface SegmentEvidence {
  groupIndex: number;
  groupId: string;
  stages: string[];
  domain: Group['kind'];
  fieldError: Pick<FieldError, 'failing' | 'total' | 'maxAbsolute' | 'rms' | 'normalizedL2'> & {
    worstX: number;
    worstY: number;
    worstAbsolute: number;
  };
  energyLow: number;
  energyProbe: number;
  energyGain: number;
  markers: RiskMarker[];
}

export interface ProvenanceSegment {
  groupIndex: number;
  groupId: string;
  stages: string[];
  stageId: string;
  role: 'attribution' | 'cancellation' | 'amplification' | 'trajectory';
}

export interface ObservableVerdict {
  key: string;
  kind: ObservableDescriptor['kind'];
  regionId?: string;
  label: string;
  status: ObservableStatus;
  criterion: {
    rule: 'energy-global' | 'dark-absolute';
    permitted: number;
    scale: number;
  };
  probeEnergy: number;
  low: {
    energy: number;
    absoluteError: number;
    permitted: number;
    passed: boolean;
  };
  high: {
    energy: number;
    absoluteError: number;
    permitted: number;
    passed: boolean;
    origin: string;
  } | null;
  correction: number | null;
  attributionStage: string | null;
  trajectory: TrajectoryPoint[];
  provenance: {
    frame: string;
    segments: ProvenanceSegment[];
  };
}

export interface RetainedArtifact {
  id: string;
  kind: 'high-precision-checkpoint';
  precision: 'float64';
  boundaryStage: string;
  groupIndex: number;
  bytes: number;
  origin: string;
}

export interface BoundaryResult {
  stage: string;
  groupIndex: number;
  precision: 'float64';
  energy: number;
  measurement: Measurement;
  bytes: number;
}

export interface GroupDecision {
  groupIndex: number;
  groupId: string;
  stages: string[];
  precision: Experiment['settings']['precision'] | 'float64';
  action: DecisionAction;
}

export interface FrameDecision {
  frame: string;
  frameIndex: number;
  risky: boolean;
  reasons: string[];
  mode: BudgetMode;
  boundaryGroup: number | null;
  boundaryStage: string | null;
  origin: string;
  groups: GroupDecision[];
  requiredKeys: string[];
  bytes: { work: number; retained: number; peak: number };
}

export interface FrameStrategyReport {
  id: string;
  input: {
    energy: number;
    peakMagnitude: number;
    classes: string[];
  };
  segments: SegmentEvidence[];
  observables: ObservableVerdict[];
  retained: RetainedArtifact[];
  boundary: BoundaryResult | null;
  lowPrecision: { energy: number; measurement: Measurement };
  highPrecision: { energy: number; measurement: Measurement; origin: string } | null;
  probe: { energy: number; measurement: Measurement };
  decision: FrameDecision;
  passed: boolean;
}

export interface BudgetAccount {
  limit: number;
  baselinePrecision: Experiment['settings']['precision'];
  mandatoryLowBytes: number;
  lowPlan: {
    peakBytes: number;
    fieldBytes: number;
    fftBytes: number;
    tableBytes: number;
    resident: string[];
  };
  mode: BudgetMode;
  /** 支持全部风险帧所需的最便宜高精度复查工作集（Float64 场 + FFT 计划）。 */
  recheckBytes: number;
  /** 仅计入基线算子峰值后，预算是否仍能容纳必要复查。 */
  recheckFits: boolean;
  highPrecisionBytes: { work: number; retained: number; peak: number };
  peakBytes: number;
  headroom: number;
  feasible: boolean;
  independentProbeBytes: number;
}

export interface StrategyReport {
  schema: 1;
  kind: 'precision-strategy';
  name: string;
  baselinePrecision: Experiment['settings']['precision'];
  highPrecision: 'float64';
  fuse: boolean;
  policy: StrategyPolicy;
  budget: BudgetAccount;
  decisions: FrameDecision[];
  frames: FrameStrategyReport[];
  counters: { transforms: number; tableBuilds: number; tableHits: number };
  decisionDigest: string;
  passed: boolean;
  confirmation: 'complete' | 'incomplete';
}

function measurementValue(m: Measurement, key: string, regionIndex?: number): number {
  if (key === 'total') {
    return m.energy;
  }
  if (key === 'unobserved') {
    return m.unobservedEnergy;
  }
  const row = m.regions[regionIndex!];
  return row ? row.energy : 0;
}

function descriptors(spec: Experiment): ObservableDescriptor[] {
  const result: ObservableDescriptor[] = [
    { key: 'total', kind: 'total', label: '总能量' },
    { key: 'unobserved', kind: 'unobserved', label: '未观测能量' },
  ];
  spec.regions.forEach(region => {
    result.push({
      key: 'region:' + region.id,
      kind: 'region',
      regionId: region.id,
      label: '区域 ' + region.id + ' 能量',
    });
  });
  return result;
}

function regionIndexOf(spec: Experiment, key: string): number | undefined {
  if (!key.startsWith('region:')) {
    return undefined;
  }
  const id = key.slice('region:'.length);
  return spec.regions.findIndex(region => region.id === id);
}

function groupIdOf(group: Group): string {
  return group.items.map(stage => stage.id).join('/');
}

function stageToGroup(plan: Plan): Map<string, number> {
  const map = new Map<string, number>();
  plan.groups.forEach((group, index) => {
    for (const stage of group.items) {
      map.set(stage.id, index);
    }
  });
  return map;
}

function previousGroupEndStageIndex(
  plan: Plan,
  groupIndex: number,
  stageIndexById: Map<string, number>,
): number {
  const previous = plan.groups[groupIndex - 1];
  if (!previous) {
    return -1;
  }
  const last = previous.items.at(-1);
  return last ? (stageIndexById.get(last.id) ?? -1) : -1;
}

function maxMagnitude(field: Field): number {
  let peak = 0;
  for (let y = 0; y < field.height; y++) {
    for (let x = 0; x < field.width; x++) {
      const i = field.index(x, y);
      peak = Math.max(peak, Math.hypot(field.re[i]!, field.im[i]!));
    }
  }
  return peak;
}

interface StageTraceRow {
  stageIndex: number;
  stageId: string;
  low: Measurement;
  probe: Measurement;
  error: FieldError;
  probeEnergy: number;
  lowEnergy: number;
  gain: number;
  markers: RiskMarker[];
}

interface FrameAnalysis {
  index: number;
  id: string;
  inputEnergy: number;
  inputPeak: number;
  classes: string[];
  probeFinal: Measurement;
  trace: StageTraceRow[];
  inputLow: Measurement;
  inputProbe: Measurement;
  segments: SegmentEvidence[];
  verdicts: ObservableVerdict[];
  risky: boolean;
  reasons: string[];
  requiredKeys: string[];
  boundaryGroup: number | null;
  boundaryStage: string | null;
  costInput: number;
  costRetain: number | null;
  retainBoundaryGroup: number;
}

/** 锁步执行低精度逐段诊断与 Float64 参照，收集轨迹和风险标记。 */
function reconFrame(spec: Experiment, plan: Plan, frameIndex: number): FrameAnalysis {
  const frame = spec.frames[frameIndex]!;
  const readout = new Readout(spec.grid, spec.regions);
  const tol = spec.settings.tolerances;
  const policy = spec.settings.strategy;

  const diagSpec: Experiment = { ...spec, focus: spec.stages.map(stage => stage.id) };
  const diagPlan = compile(diagSpec);
  const diag = new PrecisionTrack(diagSpec, spec.settings.precision, diagPlan.groups);
  diag.fillFromFrame(frameIndex);

  const reference = new Reference(spec);
  const truth = Field.allocate(spec.grid, 'float64');
  // 与 PrecisionTrack.fillFromFrame 相同的可信填充入口。
  fillField(truth, frame.pattern);

  const inputLow = readout.measure(diag.field);
  const inputProbe = readout.measure(truth);
  const inputEnergy = inputProbe.energy;
  const inputPeak = maxMagnitude(truth);

  const stageGroup = stageToGroup(plan);
  const trace: StageTraceRow[] = [];
  let previousEnergy = inputProbe.energy;

  for (let n = 0; n < spec.stages.length; n++) {
    const stage = spec.stages[n]!;
    reference.apply(truth, stage);
    truth.requireFinite(stage.id + ' 参照');
    const diagGroup = diagPlan.groups[n]!;
    diag.runGroup(diagGroup);
    diag.field.requireFinite(stage.id + ' 诊断');

    const low = readout.measure(diag.field);
    const probe = readout.measure(truth);
    const error = compareFields(diag.field, truth, tol);
    const gain = previousEnergy > 0 ? probe.energy / previousEnergy : probe.energy > 0 ? Number.POSITIVE_INFINITY : 1;

    const groupIndex = stageGroup.get(stage.id) ?? 0;
    const markers: RiskMarker[] = [];
    const globalRms = Math.sqrt(probe.energy / (spec.grid.width * spec.grid.height));
    spec.regions.forEach((region, ri) => {
      const cells = (region.right - region.left) * (region.bottom - region.top);
      const regionEnergy = probe.regions[ri]!.energy;
      const regionRms = Math.sqrt(regionEnergy / Math.max(1, cells));
      const ratio = globalRms > 0 ? regionRms / globalRms : 0;
      const darkByFraction = probe.energy === 0 || regionEnergy <= policy.darkFraction * probe.energy;
      if (darkByFraction && ratio <= policy.cancellationRatio) {
        markers.push({
          groupIndex,
          groupId: groupIdOf(plan.groups[groupIndex]!),
          stageId: stage.id,
          kind: 'cancellation',
          regionId: region.id,
          ratio,
          detail: '区域 ' + region.id + ' 均方根幅度比 ' + ratio.toExponential(3) + '，接近相位抵消',
        });
      }
    });
    if (Number.isFinite(gain) && gain >= policy.amplificationGain) {
      markers.push({
        groupIndex,
        groupId: groupIdOf(plan.groups[groupIndex]!),
        stageId: stage.id,
        kind: 'amplification',
        gain,
        detail: '阶段 ' + stage.id + ' 能量放大 ' + gain.toFixed(3) + ' 倍',
      });
    }

    trace.push({
      stageIndex: n,
      stageId: stage.id,
      low,
      probe,
      error,
      probeEnergy: probe.energy,
      lowEnergy: low.energy,
      gain,
      markers,
    });
    previousEnergy = probe.energy;
  }

  const probeFinal = trace.at(-1)!.probe;

  // 分组级证据汇总。
  const stageIndexById = new Map<string, number>(spec.stages.map((stage, index) => [stage.id, index]));
  const segments: SegmentEvidence[] = plan.groups.map((group, groupIndex) => {
    const rows = trace.filter(row => stageGroup.get(row.stageId) === groupIndex);
    const lastRow = rows.at(-1)!;
    const endStage = group.items.at(-1)!;
    const endStageIndex = stageIndexById.get(endStage.id) ?? lastRow.stageIndex;
    const energyBefore = groupIndex === 0
      ? inputProbe.energy
      : trace[previousGroupEndStageIndex(plan, groupIndex, stageIndexById)]?.probeEnergy
        ?? inputProbe.energy;
    const energyGain = energyBefore > 0 ? lastRow.probeEnergy / energyBefore : 1;
    const markers = rows.flatMap(row => row.markers);
    return {
      groupIndex,
      groupId: groupIdOf(group),
      stages: group.items.map(stage => stage.id),
      domain: group.kind,
      fieldError: {
        failing: lastRow.error.failing,
        total: lastRow.error.total,
        maxAbsolute: lastRow.error.maxAbsolute,
        rms: lastRow.error.rms,
        normalizedL2: lastRow.error.normalizedL2,
        worstX: lastRow.error.worst.x,
        worstY: lastRow.error.worst.y,
        worstAbsolute: lastRow.error.worst.absolute,
      },
      energyLow: lastRow.lowEnergy,
      energyProbe: lastRow.probeEnergy,
      energyGain,
      markers,
    };
  });

  // 每个读出量独立判据 + 误差增长轨迹 + 归因。
  const observableDescriptors = descriptors(spec);
  const verdicts: ObservableVerdict[] = observableDescriptors.map(descriptor => {
    const ri = regionIndexOf(spec, descriptor.key);
    const lowEnergyNow = measurementValueFrom(trace.at(-1)!.low, descriptor.key, ri);
    const probeEnergyNow = measurementValueFrom(probeFinal, descriptor.key, ri);

    const isDarkRegion = descriptor.kind === 'region'
      && (probeFinal.energy === 0
        || probeEnergyNow <= policy.darkFraction * probeFinal.energy);
    const rule: ObservableVerdict['criterion']['rule'] = isDarkRegion ? 'dark-absolute' : 'energy-global';
    const permitted = isDarkRegion
      ? policy.darkEnergy
      : tol.energy * Math.max(probeFinal.energy, tol.denominator);

    const trajectory: TrajectoryPoint[] = [
      {
        stageIndex: -1,
        stageId: '__input__',
        groupIndex: -1,
        groupId: 'input',
        lowEnergy: measurementValueFrom(inputLow, descriptor.key, ri),
        probeEnergy: measurementValueFrom(inputProbe, descriptor.key, ri),
        error: Math.abs(measurementValueFrom(inputLow, descriptor.key, ri)
          - measurementValueFrom(inputProbe, descriptor.key, ri)),
        increment: 0,
        permitted,
        crossed: false,
      },
      ...trace.map(row => {
        const eLow = measurementValueFrom(row.low, descriptor.key, ri);
        const eProbe = measurementValueFrom(row.probe, descriptor.key, ri);
        const error = Math.abs(eLow - eProbe);
        const groupIndex = stageGroup.get(row.stageId) ?? 0;
        return {
          stageIndex: row.stageIndex,
          stageId: row.stageId,
          groupIndex,
          groupId: plan.groups[groupIndex] ? groupIdOf(plan.groups[groupIndex]!) : '?',
          lowEnergy: eLow,
          probeEnergy: eProbe,
          error,
          increment: 0,
          permitted,
          crossed: error > permitted,
        };
      }),
    ];
    for (let i = 1; i < trajectory.length; i++) {
      trajectory[i]!.increment = Math.max(0, trajectory[i]!.error - trajectory[i - 1]!.error);
    }

    let attributionStage: string | null = null;
    let bestIncrement = 0;
    for (const point of trajectory) {
      if (point.stageIndex < 0) {
        continue;
      }
      if (point.increment > bestIncrement || (point.increment === bestIncrement && attributionStage === null && point.error > permitted)) {
        bestIncrement = point.increment;
        attributionStage = point.stageId;
      }
    }
    const crossing = trajectory.find(point => point.stageIndex >= 0 && point.crossed);
    if (attributionStage === null && crossing) {
      attributionStage = crossing.stageId;
    }

    const provenanceSegments: ProvenanceSegment[] = [];
    const pushProvenance = (groupIndex: number, stageId: string, role: ProvenanceSegment['role']) => {
      const group = plan.groups[groupIndex];
      if (!group) {
        return;
      }
      if (!provenanceSegments.some(item => item.groupIndex === groupIndex && item.role === role)) {
        provenanceSegments.push({
          groupIndex,
          groupId: groupIdOf(group),
          stages: group.items.map(item => item.id),
          stageId,
          role,
        });
      }
    };
    if (attributionStage) {
      pushProvenance(stageGroup.get(attributionStage) ?? 0, attributionStage, 'attribution');
    }
    for (const segment of segments) {
      for (const marker of segment.markers) {
        pushProvenance(segment.groupIndex, marker.stageId, marker.kind === 'cancellation' ? 'cancellation' : 'amplification');
      }
    }
    if (provenanceSegments.length === 0) {
      const last = trace.at(-1)!;
      pushProvenance(stageGroup.get(last.stageId) ?? plan.groups.length - 1, last.stageId, 'trajectory');
    }

    const rawError = Math.abs(lowEnergyNow - probeEnergyNow);
    const verdict: ObservableVerdict = {
      key: descriptor.key,
      kind: isDarkRegion ? 'dark' : descriptor.kind,
      ...(descriptor.regionId !== undefined ? { regionId: descriptor.regionId } : {}),
      label: descriptor.label,
      status: 'reliable',
      criterion: { rule, permitted, scale: isDarkRegion ? probeEnergyNow : probeFinal.energy },
      probeEnergy: probeEnergyNow,
      low: {
        energy: lowEnergyNow,
        absoluteError: rawError,
        permitted,
        passed: rawError <= permitted,
      },
      high: null,
      correction: null,
      attributionStage,
      trajectory,
      provenance: { frame: frame.id, segments: provenanceSegments },
    };
    return verdict;
  });

  const failing = verdicts.filter(v => !v.low.passed);
  const cancellationFrames = segments.some(segment => segment.markers.some(m => m.kind === 'cancellation'));
  const risky = failing.length > 0 || cancellationFrames;
  const reasons: string[] = [];
  if (failing.length > 0) {
    reasons.push('low-precision-observable-outside-criterion:' + failing.map(v => v.key).join(','));
  }
  if (cancellationFrames) {
    reasons.push('phase-cancellation-risk');
  }
  const amplified = segments.some(segment => segment.markers.some(m => m.kind === 'amplification'));
  if (amplified) {
    reasons.push('downstream-amplification');
  }

  // 升级边界：取主要失败读出量归因段所在分组与全部风险分组的最早者。
  const riskGroupSet = new Set<number>();
  for (const verdict of failing) {
    if (verdict.attributionStage) {
      riskGroupSet.add(stageGroup.get(verdict.attributionStage) ?? 0);
    }
  }
  for (const segment of segments) {
    if (segment.markers.length > 0) {
      riskGroupSet.add(segment.groupIndex);
    }
  }
  const retainBoundaryGroup = riskGroupSet.size > 0 ? Math.min(...riskGroupSet) : plan.groups.length;
  const boundaryGroup = risky ? retainBoundaryGroup : null;
  const boundaryStage = boundaryGroup !== null && boundaryGroup > 0
    ? plan.groups[boundaryGroup - 1]!.items.at(-1)!.id
    : null;

  const costInput = PrecisionTrack.workBytes(spec, 'float64', plan.groups);
  let costRetain: number | null = null;
  if (boundaryGroup !== null && boundaryGroup > 0) {
    const prefixGroups = plan.groups.slice(0, boundaryGroup);
    const suffixGroups = plan.groups.slice(boundaryGroup);
    const workPrefix = PrecisionTrack.workBytes(spec, 'float64', prefixGroups);
    const workSuffix = PrecisionTrack.workBytes(spec, 'float64', suffixGroups);
    const checkpointBytes = spec.grid.width * spec.grid.height * 2 * 8;
    costRetain = checkpointBytes + Math.max(workPrefix, workSuffix);
  }

  const classes = classifyInput(frame.pattern, inputEnergy, inputPeak, policy);

  return {
    index: frameIndex,
    id: frame.id,
    inputEnergy,
    inputPeak,
    classes,
    probeFinal,
    trace,
    inputLow,
    inputProbe,
    segments,
    verdicts,
    risky,
    reasons,
    requiredKeys: verdicts.filter(v => !v.low.passed).map(v => v.key),
    boundaryGroup,
    boundaryStage,
    costInput,
    costRetain,
    retainBoundaryGroup,
  };
}

function fillField(field: Field, pattern: Experiment['frames'][number]['pattern']): void {
  fill(field, pattern);
}

function measurementValueFrom(m: Measurement, key: string, regionIndex?: number): number {
  return measurementValue(m, key, regionIndex);
}

function classifyInput(
  pattern: Experiment['frames'][number]['pattern'],
  energy: number,
  peak: number,
  policy: StrategyPolicy,
): string[] {
  const classes: string[] = [];
  if (peak >= 5 || energy >= 100) {
    classes.push('high-energy');
  }
  if (energy > 0 && energy <= 1e-4) {
    classes.push('weak-signal');
  }
  // 相位抵消帧由侦察标记确认；这里对显式 samples 中存在近对消分量给出静态线索。
  if (pattern.kind === 'samples') {
    let cancellationLike = 0;
    const n = pattern.real.length;
    for (let i = 0; i < n; i++) {
      const re = pattern.real[i]!;
      const im = pattern.imag[i]!;
      const magnitude = Math.hypot(re, im);
      if (magnitude > 0 && magnitude < policy.cancellationRatio * Math.max(peak, 1e-300) * 0.01) {
        cancellationLike++;
      }
    }
    if (cancellationLike >= Math.max(1, Math.floor(n / 8))) {
      classes.push('phase-cancellation');
    }
  }
  if (classes.length === 0) {
    classes.push('ordinary');
  }
  return classes;
}

interface HpExecution {
  measurement: Measurement;
  energy: number;
  origin: string;
  retained: RetainedArtifact[];
  boundary: BoundaryResult | null;
  hpPeakBytes: number;
  workBytes: number;
}

/** 执行预算选定的高精度路径：保留检查点 + 从检查点重算后缀，或从可信输入整体重算。 */
function executeHighPrecision(
  spec: Experiment,
  plan: Plan,
  analysis: FrameAnalysis,
  mode: Extract<BudgetMode, 'retain-checkpoint' | 'recompute-input'>,
): HpExecution {
  const readout = new Readout(spec.grid, spec.regions);
  if (mode === 'recompute-input' || analysis.boundaryGroup === null || analysis.boundaryGroup === 0) {
    const track = new PrecisionTrack(spec, 'float64', plan.groups);
    track.fillFromFrame(analysis.index);
    track.runGroups(plan.groups);
    const measurement = track.measure();
    return {
      measurement,
      energy: measurement.energy,
      origin: '原始输入 ' + analysis.id + ' 的 Float64 模式填充（可信起点）',
      retained: [],
      boundary: null,
      hpPeakBytes: track.bytes,
      workBytes: track.bytes,
    };
  }

  const b = analysis.boundaryGroup;
  const prefixGroups = plan.groups.slice(0, b);
  const suffixGroups = plan.groups.slice(b);
  const prefix = new PrecisionTrack(spec, 'float64', prefixGroups);
  prefix.fillFromFrame(analysis.index);
  prefix.runGroups(prefixGroups);
  const checkpointField = prefix.checkpoint();
  const checkpointBytes = checkpointField.bytes;
  const boundaryStage = plan.groups[b - 1]!.items.at(-1)!.id;
  const boundaryMeasurement = readout.measure(checkpointField);
  const retained: RetainedArtifact[] = [{
    id: 'checkpoint:' + boundaryStage,
    kind: 'high-precision-checkpoint',
    precision: 'float64',
    boundaryStage,
    groupIndex: b - 1,
    bytes: checkpointBytes,
    origin: '从原始输入 ' + analysis.id + ' 经 Float64 前缀重算得到',
  }];
  const boundary: BoundaryResult = {
    stage: boundaryStage,
    groupIndex: b - 1,
    precision: 'float64',
    energy: boundaryMeasurement.energy,
    measurement: boundaryMeasurement,
    bytes: checkpointBytes,
  };

  const suffix = new PrecisionTrack(spec, 'float64', suffixGroups);
  suffix.copyFrom(checkpointField);
  suffix.runGroups(suffixGroups);
  const measurement = suffix.measure();
  const hpPeakBytes = Math.max(prefix.bytes + checkpointBytes, checkpointBytes + suffix.bytes);
  return {
    measurement,
    energy: measurement.energy,
    origin: 'Float64 检查点 ' + boundaryStage + '（同精度可信起点）',
    retained,
    boundary,
    hpPeakBytes,
    workBytes: suffix.bytes,
  };
}

function probeBytesEstimate(spec: Experiment, diagPrecision: Experiment['settings']['precision']): number {
  const cells = spec.grid.width * spec.grid.height;
  const refWork = cells * 2 * 8;
  const tables = (spec.grid.width * spec.grid.width + spec.grid.height * spec.grid.height) * 2 * 8;
  const truth = cells * 2 * 8;
  const diagField = cells * 2 * (diagPrecision === 'float32' ? 4 : 8);
  const hasFft = spec.stages.some(stage => stage.kind === 'propagate');
  const diagFft = hasFft
    ? (spec.grid.height * 2 * (diagPrecision === 'float32' ? 4 : 8))
      + (spec.grid.width + (spec.grid.width === spec.grid.height ? 0 : spec.grid.height)) * 10
    : 0;
  return refWork + tables + truth + diagField + diagFft;
}

export interface RunStrategyOptions {
  /** 仅用于测试/重放：覆盖预算模式选择（正常由预算自动决定）。 */
  forceMode?: BudgetMode;
}

export function runStrategy(spec: Experiment, options: RunStrategyOptions = {}): StrategyReport {
  const plan = compile(spec);
  const limit = spec.settings.memoryBytes;
  const baselinePrecision = spec.settings.precision;

  // 1) 全帧离线侦察。
  const analyses = spec.frames.map((_, index) => reconFrame(spec, plan, index));

  // 2) 预算模式选择（高精度成本按所有风险帧的最大值计，HP 缓冲逐帧复用峰值）。
  const maxRecheck = Math.max(...analyses.map(a => a.costInput));
  const anyRisky = analyses.some(a => a.risky);
  const retainCosts = analyses.map(a => a.costRetain).filter((n): n is number => n !== null);
  const maxRetain = retainCosts.length > 0 ? Math.max(...retainCosts) : null;
  let mode: BudgetMode;
  if (baselinePrecision === 'float64' || !anyRisky) {
    mode = 'none-needed';
  } else if (options.forceMode) {
    mode = options.forceMode;
  } else if (maxRetain !== null && plan.peakBytes + maxRetain <= limit) {
    mode = 'retain-checkpoint';
  } else if (plan.peakBytes + maxRecheck <= limit) {
    mode = 'recompute-input';
  } else {
    mode = 'unconfirmed';
  }
  const recheckBytes = anyRisky && baselinePrecision === 'float32' ? maxRecheck : 0;
  const recheckFits = recheckBytes === 0 || plan.peakBytes + recheckBytes <= limit;

  const hpPeakMax = mode === 'retain-checkpoint'
    ? Math.max(...analyses.map(a => a.costRetain ?? a.costInput))
    : mode === 'recompute-input'
      ? Math.max(...analyses.map(a => a.costInput))
      : 0;
  const hpWorkMax = mode === 'retain-checkpoint'
    ? Math.max(...analyses.map(a => PrecisionTrack.workBytes(
        spec, 'float64',
        a.boundaryGroup !== null && a.boundaryGroup > 0 ? plan.groups.slice(a.boundaryGroup) : plan.groups,
      )))
    : mode === 'recompute-input'
      ? Math.max(...analyses.map(a => a.costInput))
      : 0;
  const retainedBytesMax = mode === 'retain-checkpoint'
    ? spec.grid.width * spec.grid.height * 2 * 8
    : 0;

  // 3) 官方部署的低精度候选（与 verify 同一构造与核算），逐帧跑出最终读出。
  const candidate = new CandidateOperator(spec);
  const lowMeasurements: Measurement[] = [];
  for (let index = 0; index < spec.frames.length; index++) {
    const generator = candidate.observe(index);
    let state = generator.next();
    while (!state.done) {
      state = generator.next();
    }
    lowMeasurements.push(new Readout(spec.grid, spec.regions).measure(state.value));
  }
  const counters = candidate.profile();

  // 4) 预算化高精度执行与逐读出量裁决。
  const frameReports: FrameStrategyReport[] = analyses.map((analysis, index) => {
    const lowMeasurement = lowMeasurements[index]!;
    let hp: HpExecution | null = null;
    if ((mode === 'retain-checkpoint' || mode === 'recompute-input') && analysis.risky) {
      hp = executeHighPrecision(spec, plan, analysis, mode);
    }

    const verdicts: ObservableVerdict[] = analysis.verdicts.map(verdict => {
      // 用官方部署候选的最终低精度读数替换诊断轨迹终点值。
      const ri = regionIndexOf(spec, verdict.key);
      const officialLowEnergy = measurementValue(lowMeasurement, verdict.key, ri);
      const officialError = Math.abs(officialLowEnergy - verdict.probeEnergy);
      const lowPassed = officialError <= verdict.low.permitted;
      const updated: ObservableVerdict = {
        ...verdict,
        low: {
          ...verdict.low,
          energy: officialLowEnergy,
          absoluteError: officialError,
          passed: lowPassed,
        },
      };

      if (mode === 'unconfirmed' && analysis.risky && !lowPassed) {
        updated.status = 'unconfirmed';
        updated.high = null;
        updated.correction = null;
        return updated;
      }

      if (hp) {
        const hpEnergy = measurementValue(hp.measurement, verdict.key, ri);
        const hpError = Math.abs(hpEnergy - verdict.probeEnergy);
        const hpPassed = hpError <= verdict.low.permitted;
        updated.high = {
          energy: hpEnergy,
          absoluteError: hpError,
          permitted: verdict.low.permitted,
          passed: hpPassed,
          origin: hp.origin,
        };
        updated.correction = Math.abs(hpEnergy - officialLowEnergy);
        if (!lowPassed) {
          updated.status = hpPassed ? 'upgraded' : 'failed';
        } else {
          updated.status = 'reliable';
        }
        return updated;
      }

      updated.status = lowPassed ? 'reliable' : 'failed';
      return updated;
    });

    const framePassed = verdicts.every(v => v.status === 'reliable' || v.status === 'upgraded');

    const decision = buildFrameDecision(spec, plan, analysis, mode, verdicts, hp);

    return {
      id: analysis.id,
      input: { energy: analysis.inputEnergy, peakMagnitude: analysis.inputPeak, classes: analysis.classes },
      segments: analysis.segments,
      observables: verdicts,
      retained: hp?.retained ?? [],
      boundary: hp?.boundary ?? null,
      lowPrecision: { energy: lowMeasurement.energy, measurement: lowMeasurement },
      highPrecision: hp
        ? { energy: hp.energy, measurement: hp.measurement, origin: hp.origin }
        : null,
      probe: { energy: analysis.probeFinal.energy, measurement: analysis.probeFinal },
      decision,
      passed: framePassed,
    };
  });

  const decisions = frameReports.map(frame => frame.decision);
  const peakBytes = plan.peakBytes + hpPeakMax;
  const report: StrategyReport = {
    schema: 1,
    kind: 'precision-strategy',
    name: spec.name,
    baselinePrecision,
    highPrecision: 'float64',
    fuse: spec.settings.fuse,
    policy: spec.settings.strategy,
    budget: {
      limit,
      baselinePrecision,
      mandatoryLowBytes: plan.fieldBytes + plan.fftBytes,
      lowPlan: {
        peakBytes: plan.peakBytes,
        fieldBytes: plan.fieldBytes,
        fftBytes: plan.fftBytes,
        tableBytes: plan.tableBytes,
        resident: [...plan.resident],
      },
      mode,
      recheckBytes,
      recheckFits,
      highPrecisionBytes: { work: hpWorkMax, retained: retainedBytesMax, peak: hpPeakMax },
      peakBytes,
      headroom: limit - peakBytes,
      feasible: peakBytes <= limit,
      independentProbeBytes: probeBytesEstimate(spec, baselinePrecision),
    },
    decisions,
    frames: frameReports,
    counters: {
      transforms: counters.transforms,
      tableBuilds: counters.tableBuilds,
      tableHits: counters.tableHits,
    },
    decisionDigest: '',
    passed: frameReports.every(frame => frame.passed),
    confirmation: mode === 'unconfirmed' ? 'incomplete' : 'complete',
  };
  report.decisionDigest = sha(canonical(decisions));
  return report;
}

function buildFrameDecision(
  spec: Experiment,
  plan: Plan,
  analysis: FrameAnalysis,
  mode: BudgetMode,
  verdicts: ObservableVerdict[],
  hp: HpExecution | null,
): FrameDecision {
  const groups: GroupDecision[] = plan.groups.map((group, groupIndex) => {
    let precision: Experiment['settings']['precision'] | 'float64' = spec.settings.precision;
    let action: DecisionAction = 'run-low';
    if (mode === 'retain-checkpoint' && analysis.risky && analysis.boundaryGroup !== null) {
      const b = analysis.boundaryGroup;
      if (b === 0) {
        // 边界就在输入：没有可保留的前缀检查点，整条链从可信 Float64 输入重算。
        precision = 'float64';
        action = 'hp-prefix';
      } else if (groupIndex < b) {
        precision = 'float64';
        action = groupIndex === b - 1 ? 'hp-checkpoint' : 'hp-prefix';
      } else {
        precision = 'float64';
        action = 'hp-suffix';
      }
    } else if (mode === 'recompute-input' && analysis.risky) {
      precision = 'float64';
      action = 'hp-prefix';
    }
    return {
      groupIndex,
      groupId: groupIdOf(group),
      stages: group.items.map(stage => stage.id),
      precision,
      action,
    };
  });

  const bytes = (() => {
    if (mode === 'retain-checkpoint' && analysis.risky) {
      return {
        work: hp?.workBytes ?? PrecisionTrack.workBytes(
          spec, 'float64',
          analysis.boundaryGroup !== null && analysis.boundaryGroup > 0
            ? plan.groups.slice(analysis.boundaryGroup)
            : plan.groups,
        ),
        retained: analysis.boundaryGroup !== null && analysis.boundaryGroup > 0
          ? spec.grid.width * spec.grid.height * 2 * 8
          : 0,
        peak: hp?.hpPeakBytes ?? analysis.costRetain ?? analysis.costInput,
      };
    }
    if (mode === 'recompute-input' && analysis.risky) {
      return { work: analysis.costInput, retained: 0, peak: hp?.hpPeakBytes ?? analysis.costInput };
    }
    return { work: 0, retained: 0, peak: 0 };
  })();

  const origin = mode === 'retain-checkpoint' && analysis.risky && analysis.boundaryGroup !== null && analysis.boundaryGroup > 0
    ? 'Float64 检查点 ' + analysis.boundaryStage
    : mode === 'recompute-input' && analysis.risky
      ? '原始输入 ' + analysis.id + ' 的 Float64 填充'
      : mode === 'unconfirmed' && analysis.risky
        ? '预算不足，未分配高精度起点（所需边界 ' + analysis.boundaryStage + '）'
        : '基线精度全程运行';

  // 决策边界只在保留检查点（或预算不足但需说明所需边界）时暴露；
  // 从输入整体重算时边界就是可信输入，没有保留的中间检查点。
  const decisionBoundaryGroup = !analysis.risky || mode === 'recompute-input' || mode === 'none-needed'
    ? null
    : analysis.boundaryGroup;
  const decisionBoundaryStage = decisionBoundaryGroup !== null && decisionBoundaryGroup > 0
    ? analysis.boundaryStage
    : null;

  return {
    frame: analysis.id,
    frameIndex: analysis.index,
    risky: analysis.risky,
    reasons: analysis.reasons,
    mode: analysis.risky ? mode : 'none-needed',
    boundaryGroup: decisionBoundaryGroup,
    boundaryStage: decisionBoundaryStage,
    origin,
    groups,
    requiredKeys: verdicts.filter(v => v.status === 'unconfirmed' || v.status === 'failed' || v.status === 'upgraded')
      .map(v => v.key),
    bytes,
  };
}

/** 供 CLI 重放比较：同一实验两次策略决定的摘要是否一致。 */
export function strategyDecisionDigest(report: StrategyReport): string {
  return report.decisionDigest;
}

/** 入口别名，便于以不同命名集成该精度策略。 */
export function strategy(spec: Experiment, options: RunStrategyOptions = {}): StrategyReport {
  return runStrategy(spec, options);
}

export const planPrecisionStrategy = runStrategy;
export const evaluateStrategy = runStrategy;
export const precisionStrategy = runStrategy;

export function assertStrategyReport(value: unknown): StrategyReport {
  if (!value || typeof value !== 'object') {
    throw new LabError('report', '策略报告格式无效');
  }
  const row = value as Record<string, unknown>;
  if (row.kind !== 'precision-strategy' || typeof row.decisionDigest !== 'string') {
    throw new LabError('report', '不是精度策略报告');
  }
  return value as StrategyReport;
}
