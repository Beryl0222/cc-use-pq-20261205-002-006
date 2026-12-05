import { LabError } from '../contracts/check.js';
import type { Precision, Shape } from '../contracts/experiment.js';
import { Field, typed, type Numeric } from '../grid/field.js';

function isRadix2(n: number): boolean {
  return Number.isInteger(n) && n >= 2 && n <= 128 && (n & (n - 1)) === 0;
}

export class AxisPlan {
  readonly reversed: Uint16Array;
  readonly cos: Float64Array;
  readonly sin: Float64Array;

  constructor(readonly length: number) {
    if (!isRadix2(length)) {
      throw new LabError('radix', 'FFT 长度必须为二次幂');
    }
    const bits = Math.log2(length);
    this.reversed = new Uint16Array(length);
    this.cos = new Float64Array(length / 2);
    this.sin = new Float64Array(length / 2);
    for (let n = 0; n < length; n++) {
      let index = n;
      let output = 0;
      for (let bit = 0; bit < bits; bit++) {
        output = (output << 1) | (index & 1);
        index >>>= 1;
      }
      this.reversed[n] = output;
      if (n < length / 2) {
        const angle = -2 * Math.PI * n / length;
        this.cos[n] = Math.cos(angle);
        this.sin[n] = Math.sin(angle);
      }
    }
  }

  get bytes(): number {
    return this.reversed.byteLength + this.cos.byteLength + this.sin.byteLength;
  }

  transform(re: Numeric, im: Numeric, start: number, inverse: boolean): void {
    const n = this.length;
    for (let i = 0; i < n; i++) {
      const j = this.reversed[i]!;
      if (j > i) {
        const a = i + start;
        const b = j + start;
        [re[a], re[b]] = [re[b]!, re[a]!];
        [im[a], im[b]] = [im[b]!, im[a]!];
      }
    }
    for (let span = 2; span <= n; span *= 2) {
      const half = span / 2;
      const spacing = n / span;
      for (let base = 0; base < n; base += span) {
        for (let j = 0; j < half; j++) {
          const left = start + base + j;
          const right = left + half;
          const wr = this.cos[j * spacing]!;
          const wi = inverse ? -this.sin[j * spacing]! : this.sin[j * spacing]!;
          const rr = re[right]!;
          const ri = im[right]!;
          const tr = rr * wr - ri * wi;
          const ti = rr * wi + ri * wr;
          const lr = re[left]!;
          const li = im[left]!;
          re[left] = lr + tr;
          im[left] = li + ti;
          re[right] = lr - tr;
          im[right] = li - ti;
        }
      }
    }
    if (inverse) {
      for (let i = start; i < start + n; i++) {
        re[i] = re[i]! / n;
        im[i] = im[i]! / n;
      }
    }
  }
}

export function fftBytes(shape: Shape, precision: Precision): number {
  const arrays = shape.height * 2 * (precision === 'float32' ? 4 : 8);
  return arrays + (shape.width + (shape.width === shape.height ? 0 : shape.height)) * 10;
}

export class FFT {
  readonly row: AxisPlan;
  readonly column: AxisPlan;
  readonly re: Numeric;
  readonly im: Numeric;

  constructor(readonly shape: Shape, readonly precision: Precision) {
    this.row = new AxisPlan(shape.width);
    this.column = shape.width === shape.height ? this.row : new AxisPlan(shape.height);
    this.re = typed(shape.height, precision);
    this.im = typed(shape.height, precision);
  }

  get bytes(): number {
    return this.row.bytes + (this.column === this.row ? 0 : this.column.bytes) + this.re.byteLength + this.im.byteLength;
  }

  transform(field: Field, inverse: boolean): void {
    const { width, height } = this.shape;
    if (field.width !== width || field.height !== height || field.precision !== this.precision) {
      throw new LabError('fft_shape', 'FFT 计划与场的形状或精度不相符');
    }
    for (let y = 0; y < height; y++) {
      this.row.transform(field.re, field.im, field.index(0, y), inverse);
    }
    for (let x = 0; x < width; x++) {
      for (let y = 0; y < height; y++) {
        const cell = field.index(x, y);
        this.re[y] = field.re[cell]!;
        this.im[y] = field.im[cell]!;
      }
      this.column.transform(this.re, this.im, 0, inverse);
      for (let y = 0; y < height; y++) {
        const cell = field.index(x, y);
        field.re[cell] = this.re[y]!;
        field.im[cell] = this.im[y]!;
      }
    }
  }
}
