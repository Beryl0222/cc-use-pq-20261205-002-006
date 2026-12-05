import type { Experiment, Stage } from '../contracts/experiment.js';
import { Field } from '../grid/field.js';

export class Reference {
  private readonly work: Field;
  private readonly coefficients: {
    xcos: Float64Array;
    xsin: Float64Array;
    ycos: Float64Array;
    ysin: Float64Array;
  };

  constructor(readonly spec: Experiment) {
    const { width, height } = spec.grid;
    this.work = Field.allocate(spec.grid, 'float64');
    const table = (n: number, fn: (x: number) => number) =>
      Float64Array.from({ length: n * n }, (_, index) => fn(2 * Math.PI * (index % n) * Math.floor(index / n) / n));
    this.coefficients = {
      xcos: table(width, Math.cos),
      xsin: table(width, Math.sin),
      ycos: table(height, Math.cos),
      ysin: table(height, Math.sin),
    };
  }

  private twoDimensional(field: Field, inverse: boolean): void {
    const { width, height } = field;
    const sign = inverse ? 1 : -1;
    const scale = inverse ? 1 / (width * height) : 1;
    for (let ky = 0; ky < height; ky++) {
      for (let kx = 0; kx < width; kx++) {
        let re = 0;
        let im = 0;
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const theta = sign * 2 * Math.PI * (kx * x / width + ky * y / height);
            const cr = Math.cos(theta);
            const ci = Math.sin(theta);
            const pos = field.index(x, y);
            re += field.re[pos]! * cr - field.im[pos]! * ci;
            im += field.re[pos]! * ci + field.im[pos]! * cr;
          }
        }
        const index = this.work.index(kx, ky);
        this.work.re[index] = re * scale;
        this.work.im[index] = im * scale;
      }
    }
    for (let y = 0; y < height; y++) {
      const first = this.work.index(0, y);
      const dest = field.index(0, y);
      field.re.set(this.work.re.subarray(first, first + width), dest);
      field.im.set(this.work.im.subarray(first, first + width), dest);
    }
  }

  private separable(field: Field, inverse: boolean): void {
    const { xcos, xsin, ycos, ysin } = this.coefficients;
    const { width, height } = field;
    const sign = inverse ? 1 : -1;
    const scale = inverse ? 1 / (width * height) : 1;
    for (let y = 0; y < height; y++) {
      for (let kx = 0; kx < width; kx++) {
        let re = 0;
        let im = 0;
        for (let x = 0; x < width; x++) {
          const cr = xcos[kx * width + x]!;
          const ci = sign * xsin[kx * width + x]!;
          const source = field.index(x, y);
          re += field.re[source]! * cr - field.im[source]! * ci;
          im += field.re[source]! * ci + field.im[source]! * cr;
        }
        const index = this.work.index(kx, y);
        this.work.re[index] = re;
        this.work.im[index] = im;
      }
    }
    for (let x = 0; x < width; x++) {
      for (let ky = 0; ky < height; ky++) {
        let re = 0;
        let im = 0;
        for (let y = 0; y < height; y++) {
          const cr = ycos[ky * height + y]!;
          const ci = sign * ysin[ky * height + y]!;
          const source = this.work.index(x, y);
          re += this.work.re[source]! * cr - this.work.im[source]! * ci;
          im += this.work.re[source]! * ci + this.work.im[source]! * cr;
        }
        const index = field.index(x, ky);
        field.re[index] = re * scale;
        field.im[index] = im * scale;
      }
    }
  }

  private transform(field: Field, inverse: boolean): void {
    if (this.spec.settings.reference === 'direct') {
      this.twoDimensional(field, inverse);
    } else {
      this.separable(field, inverse);
    }
  }

  apply(field: Field, stage: Stage): void {
    if (stage.kind === 'propagate') {
      this.transform(field, false);
    }
    const { width, height, pitchX, pitchY } = this.spec.grid;
    const wave = this.spec.wavelength;
    const indexSigned = (i: number, n: number) => ((i + n / 2) % n) - n / 2;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let length = 1;
        let angle = 0;
        switch (stage.kind) {
          case 'gain':
            length = stage.amplitude;
            angle = stage.phase;
            break;
          case 'aperture':
            length = x >= stage.left && x < stage.right && y >= stage.top && y < stage.bottom ? 1 : 0;
            break;
          case 'tilt':
            angle = 2 * Math.PI * (stage.binX * x / width + stage.binY * y / height);
            break;
          case 'propagate': {
            const fx = indexSigned(x, width) * wave / (width * pitchX);
            const fy = indexSigned(y, height) * wave / (height * pitchY);
            const radiusSquared = fx * fx + fy * fy;
            if (radiusSquared > stage.cutoff * stage.cutoff) {
              length = 0;
              break;
            }
            const root = Math.sqrt(1 - radiusSquared);
            angle = -((2 * Math.PI * stage.distance / wave) * (radiusSquared / (root + 1)));
            break;
          }
        }
        const re = length * Math.cos(angle);
        const im = length * Math.sin(angle);
        const i = field.index(x, y);
        const a = field.re[i]!;
        const b = field.im[i]!;
        field.re[i] = a * re - b * im;
        field.im[i] = b * re + a * im;
      }
    }
    if (stage.kind === 'propagate') {
      this.transform(field, true);
    }
  }
}
