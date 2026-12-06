import { LabError } from '../contracts/check.js';
import type { Experiment, Precision } from '../contracts/experiment.js';
import { Field, fill } from '../grid/field.js';
import { Readout, type Measurement } from '../grid/readout.js';
import { FFT, fftBytes } from '../kernels/fft.js';
import { spatial, spectral } from '../kernels/transfer.js';
import type { Group } from '../planner/compile.js';

/**
 * 按编译后的融合分组在指定精度上执行同一套算子。
 *
 * 与 CandidateOperator 的区别：
 * - 精度可独立选择（高精度重算使用 float64）；
 * - 起点必须来自原始模式填充或同精度的可信检查点，绝不把 Float32 中间场升精度后当作可信起点；
 * - 不持有常驻传递表，传播响应按组即时合成，因此缓冲开销只有一个实虚场和一个 FFT 计划。
 */
export class PrecisionTrack {
  readonly field: Field;
  private readonly fft: FFT | undefined;

  constructor(
    readonly spec: Experiment,
    readonly precision: Precision,
    groups: readonly Group[],
  ) {
    this.field = Field.allocate(spec.grid, precision);
    const hasSpectral = groups.some(group => group.kind === 'spectral');
    this.fft = hasSpectral ? new FFT(spec.grid, precision) : undefined;
  }

  get bytes(): number {
    return this.field.bytes + (this.fft?.bytes ?? 0);
  }

  /** 工作集字节（场 + FFT 计划），用于预算核算。 */
  static workBytes(spec: Experiment, precision: Precision, groups: readonly Group[]): number {
    const cells = spec.grid.width * spec.grid.height;
    const fieldBytes = cells * 2 * (precision === 'float32' ? 4 : 8);
    const spectral = groups.some(group => group.kind === 'spectral');
    return fieldBytes + (spectral ? fftBytes(spec.grid, precision) : 0);
  }

  fillFromFrame(frameIndex: number): void {
    const frame = this.spec.frames[frameIndex];
    if (!frame) {
      throw new LabError('frame', '帧号超出实验范围');
    }
    fill(this.field, frame.pattern);
  }

  /**
   * 从一个同精度场复制起点。源场若为低精度（例如 Float32 中间产物），
   * 直接拒绝——已经丢掉的有效位无法靠升精度恢复。
   */
  copyFrom(source: Field): void {
    if (source.precision !== this.precision) {
      throw new LabError(
        'trust_origin',
        '高精度重算的可信起点必须是 ' + this.precision + ' 场，收到 ' + source.precision + ' 场',
      );
    }
    if (source.width !== this.field.width || source.height !== this.field.height) {
      throw new LabError('trust_origin', '重算起点场的形状与工作场不一致');
    }
    for (let y = 0; y < this.field.height; y++) {
      const sourceStart = source.index(0, y);
      const targetStart = y * this.field.stride;
      this.field.re.set(source.re.subarray(sourceStart, sourceStart + this.field.width), targetStart);
      this.field.im.set(source.im.subarray(sourceStart, sourceStart + this.field.width), targetStart);
    }
  }

  /** 复制出一份独立的同精度检查点缓冲。 */
  checkpoint(): Field {
    return this.field.copy(this.precision);
  }

  runGroup(group: Group): void {
    if (group.kind === 'spatial') {
      spatial(this.field, this.spec.grid, group.items);
      return;
    }
    const fft = this.fft;
    if (!fft) {
      throw new LabError('fft_plan', '频谱分组缺少 FFT 计划');
    }
    fft.transform(this.field, false);
    spectral(this.field, this.spec.grid, this.spec.wavelength, group.items);
    fft.transform(this.field, true);
  }

  runGroups(groups: readonly Group[]): void {
    for (const group of groups) {
      this.runGroup(group);
      const last = group.items.at(-1);
      if (last) {
        this.field.requireFinite(last.id + ' 高精度重算');
      }
    }
  }

  measure(): Measurement {
    return new Readout(this.spec.grid, this.spec.regions).measure(this.field);
  }
}
