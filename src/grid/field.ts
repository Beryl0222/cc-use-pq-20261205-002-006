import { LabError } from '../contracts/check.js';
import type { Pattern, Precision, Shape } from '../contracts/experiment.js';

export type Numeric = Float32Array | Float64Array;
export type Complex = readonly [number, number];

export function typed(length: number, precision: Precision): Numeric {
  return precision === 'float32' ? new Float32Array(length) : new Float64Array(length);
}

export function unit(phase: number): Complex {
  return [Math.cos(phase), Math.sin(phase)];
}

export function product(ar: number, ai: number, br: number, bi: number): Complex {
  return [ar * br - ai * bi, ar * bi + ai * br];
}

export function checkedShape(shape: Shape): Shape {
  const { width, height } = shape;
  if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 128)) {
    throw new LabError('shape', '张量行列须为 1 至 128 的整数');
  }
  return { width, height };
}

export class Field {
  readonly width: number;
  readonly height: number;
  readonly precision: Precision;

  constructor(
    readonly re: Numeric,
    readonly im: Numeric,
    shape: Shape,
    readonly stride: number,
    readonly offset = 0,
  ) {
    const { width, height } = checkedShape(shape);
    if (re.constructor !== im.constructor || re.buffer === im.buffer) {
      throw new LabError('storage', '实部及虚部须使用同精度的独立缓冲');
    }
    if (!(re instanceof Float32Array || re instanceof Float64Array)) {
      throw new LabError('storage', '缓冲须为 Float32Array 或 Float64Array');
    }
    const end = offset + (height - 1) * stride + width;
    if (!Number.isSafeInteger(stride) || stride < width
      || !Number.isSafeInteger(offset) || offset < 0
      || end > Math.min(re.length, im.length)) {
      throw new LabError('view', '张量视图超出缓冲范围');
    }
    this.width = width;
    this.height = height;
    this.precision = re instanceof Float32Array ? 'float32' : 'float64';
  }

  static allocate(shape: Shape, precision: Precision, stride = shape.width): Field {
    const { height, width } = checkedShape(shape);
    if (!Number.isInteger(stride) || stride < width || stride > 256) {
      throw new LabError('stride', '行跨度超出工作区限制');
    }
    return new Field(typed(stride * height, precision), typed(stride * height, precision), shape, stride);
  }

  view(left: number, top: number, width: number, height: number): Field {
    if (!Number.isSafeInteger(left) || !Number.isSafeInteger(top)
        || left < 0 || top < 0 || left + width > this.width || top + height > this.height) {
      throw new LabError('view', '子视图超出逻辑范围');
    }
    return new Field(this.re, this.im, { width, height }, this.stride, this.offset + top * this.stride + left);
  }

  index(x: number, y: number): number {
    return this.offset + y * this.stride + x;
  }

  copy(precision = this.precision): Field {
    const other = Field.allocate(this, precision);
    for (let y = 0; y < this.height; y++) {
      const start = this.index(0, y);
      other.re.set(this.re.subarray(start, start + this.width), y * other.stride);
      other.im.set(this.im.subarray(start, start + this.width), y * other.stride);
    }
    return other;
  }

  get bytes(): number {
    return this.re.byteLength + this.im.byteLength;
  }

  requireFinite(where: string): void {
    for (let y = 0; y < this.height; y++) {
      const start = this.index(0, y);
      for (let x = 0; x < this.width; x++) {
        if (!Number.isFinite(this.re[start + x]) || !Number.isFinite(this.im[start + x])) {
          throw new LabError('nonfinite', where + ' 的格点 ' + x + ',' + y + ' 超出浮点范围');
        }
      }
    }
  }
}

export function fill(field: Field, pattern: Pattern): void {
  const { width, height } = field;
  const angle = Math.PI * 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = field.index(x, y);
      if (pattern.kind === 'samples') {
        const cell = y * width + x;
        field.re[p] = pattern.real[cell]!;
        field.im[p] = pattern.imag[cell]!;
        continue;
      }
      let amplitude = pattern.amplitude;
      let phase = pattern.phase;
      switch (pattern.kind) {
        case 'impulse':
          if (x !== pattern.x || y !== pattern.y) {
            amplitude = 0;
          }
          break;
        case 'aperture':
          if (x < pattern.left || x >= pattern.right || y < pattern.top || y >= pattern.bottom) {
            amplitude = 0;
          }
          break;
        case 'plane':
          phase += angle * (pattern.binX * x / width + pattern.binY * y / height);
          break;
      }
      field.re[p] = amplitude * Math.cos(phase);
      field.im[p] = amplitude * Math.sin(phase);
    }
  }
}
