import assert from 'node:assert/strict';
import test from 'node:test';
import { readExperiment } from '../dist/contracts/experiment.js';
import { Field, fill } from '../dist/grid/field.js';
import { energy, Readout } from '../dist/grid/readout.js';
import { FFT, fftBytes } from '../dist/kernels/fft.js';
import { Reference } from '../dist/kernels/reference.js';
import { response, signedBin } from '../dist/kernels/transfer.js';
import { close, fixture, spec } from './support.mjs';

test('accepts independent row and column pitch and preserves stage order', () => {
  const experiment = spec();
  const { grid } = experiment;
  assert.equal(grid.width, 8);
  assert.equal(grid.height, 4);
  assert.equal(grid.pitchX, 0.7);
  assert.equal(grid.pitchY, 0.6);
  assert.deepEqual(experiment.stages.map(item => item.id), ['gap-a', 'gap-b', 'phase', 'steer', 'gap-c', 'gap-d']);
  assert.equal(experiment.frames[2].pattern.kind, 'aperture');
  assert.deepEqual(experiment.focus, ['phase']);
});

test('invalid geometry, units and ambiguous keys are rejected before allocating buffers', () => {
  const malformed = fixture();
  malformed.grid.width = 6;
  assert.throws(() => readExperiment(malformed), { code: 'radix' });
  malformed.grid.width = 8;
  malformed.grid.pitchY = 0;
  assert.throws(() => readExperiment(malformed), { code: 'number' });
  malformed.grid.pitchY = 1;
  malformed.grid.pitch = 1;
  assert.throws(() => readExperiment(malformed), { code: 'field' });
  delete malformed.grid.pitch;
  malformed.wavelength = 0;
  assert.throws(() => readExperiment(malformed), { code: 'number' });
});

test('duplicate identifiers from separate stages, regions and frames are diagnosed in context', () => {
  const raw = fixture();
  raw.frames[1].id = raw.frames[0].id;
  assert.throws(() => readExperiment(raw), { code: 'duplicate' });
  raw.frames[1].id = 'tone';
  raw.regions[1].id = raw.regions[0].id;
  assert.throws(() => readExperiment(raw), { code: 'duplicate' });
  raw.regions[1].id = 'east';
  raw.stages[1].id = raw.stages[0].id;
  assert.throws(() => readExperiment(raw), { code: 'duplicate' });
});

test('a reference request enforces its workload and checks focus IDs', () => {
  const raw = fixture();
  raw.grid.width = 128;
  assert.throws(() => readExperiment(raw), { code: 'direct_limit' });
  raw.settings.reference = 'separable';
  raw.focus = ['missing'];
  assert.throws(() => readExperiment(raw), { code: 'focus' });
  raw.focus = ['gap-a', 'gap-a'];
  assert.throws(() => readExperiment(raw), { code: 'duplicate' });
  raw.focus = [];
  const result = readExperiment(raw);
  assert.equal(result.settings.reference, 'separable');
  assert.equal(result.grid.width, 128);
});

test('explicit samples must populate both planes without silent conversion', () => {
  const raw = fixture();
  const real = Array.from({ length: 32 }, (_, n) => n / 16);
  const imag = Array.from({ length: 32 }, (_, n) => -n / 64);
  raw.frames = [{ id: 'sample', kind: 'samples', real, imag }];
  real[0] = null;
  assert.throws(() => readExperiment(raw), { code: 'number' });
  real[0] = 0;
  imag.pop();
  assert.throws(() => readExperiment(raw), { code: 'length' });
  imag.push(-31 / 64);
  const parsed = readExperiment(raw);
  const field = Field.allocate(parsed.grid, 'float64', 12);
  fill(field, parsed.frames[0].pattern);
  assert.equal(field.re[field.index(7, 3)], 31 / 16);
  assert.equal(field.im[field.index(7, 3)], -31 / 64);
  assert.equal(field.re[8], 0);
});

test('logical child views use parent stride and FFT leaves guard cells intact', () => {
  const full = Field.allocate({ width: 12, height: 8 }, 'float64', 17);
  full.re.fill(713);
  full.im.fill(-427);
  const field = full.view(2, 2, 8, 4);
  fill(field, { kind: 'impulse', x: 7, y: 3, amplitude: 2, phase: 0 });
  const fft = new FFT(field, 'float64');
  const copy = field.copy();
  fft.transform(field, false);
  fft.transform(field, true);
  for (let y = 0; y < full.height; y++) {
    for (let x = 0; x < full.stride; x++) {
      const i = full.index(x, y);
      if (x >= 2 && x < 10 && y >= 2 && y < 6) {
        close(full.re[i], copy.re[copy.index(x - 2, y - 2)]);
        close(full.im[i], copy.im[copy.index(x - 2, y - 2)]);
      } else {
        assert.equal(full.re[i], 713);
        assert.equal(full.im[i], -427);
      }
    }
  }
});

test('views reject shared storage, bad stride and inconsistent precision', () => {
  const re = new Float32Array(32);
  const im = new Float64Array(32);
  const shape = { width: 8, height: 4 };
  assert.throws(() => new Field(re, im, shape, 8), { code: 'storage' });
  assert.throws(() => new Field(re, re, shape, 8), { code: 'storage' });
  assert.throws(() => new Field(re, re.slice(), shape, 7), { code: 'view' });
  assert.throws(() => new Field(re, re.slice(), shape, 8, 1), { code: 'view' });
  const field = new Field(re, re.slice(), shape, 8);
  assert.throws(() => field.view(1, 3, 8, 1), { code: 'view' });
  const fft = new FFT(shape, 'float64');
  assert.throws(() => fft.transform(field, false), { code: 'fft_shape' });
});

test('separable radix transform handles signed frequencies and individual axis scaling', () => {
  const shape = { width: 8, height: 4 };
  const field = Field.allocate(shape, 'float64');
  fill(field, { kind: 'plane', binX: -4, binY: 1, amplitude: 0.75, phase: 0.25 });
  const fft = new FFT(shape, 'float64');
  assert.equal(fft.bytes, fftBytes(shape, 'float64'));
  fft.transform(field, false);
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 8; x++) {
      const index = field.index(x, y);
      if (x === 4 && y === 1) {
        close(field.re[index], 24 * Math.cos(0.25));
        close(field.im[index], 24 * Math.sin(0.25));
      } else {
        close(field.re[index], 0);
        close(field.im[index], 0);
      }
    }
  }
  assert.equal(signedBin(4, 8), -4);
  assert.equal(signedBin(7, 8), -1);
  assert.equal(signedBin(3, 8), 3);
  fft.transform(field, true);
  close(energy(field), 18);
});

test('Float32 transform table memory and round-trip match a square grid', () => {
  const shape = { width: 8, height: 8 };
  const f = Field.allocate(shape, 'float32');
  fill(f, { kind: 'impulse', x: 5, y: 2, amplitude: 1.5, phase: 0.5 });
  const fft = new FFT(shape, 'float32');
  assert.equal(fft.row, fft.column);
  assert.equal(fft.bytes, fftBytes(shape, 'float32'));
  const before = f.copy();
  fft.transform(f, false);
  fft.transform(f, true);
  for (let i = 0; i < 64; i++) {
    close(f.re[i], before.re[i], 2e-7);
    close(f.im[i], before.im[i], 2e-7);
  }
});

test('distance zero preserves passband and suppresses excluded modes', () => {
  const { grid, wavelength } = spec();
  const effect = { id: 'cut', kind: 'propagate', distance: 0, cutoff: 0.18 };
  assert.deepEqual(response(grid, wavelength, effect, 0, 0), [1, -0]);
  close(response(grid, wavelength, effect, 1, 0)[0], 1);
  assert.deepEqual(response(grid, wavelength, effect, 4, 2), [0, 0]);
  const forward = response(grid, wavelength, { ...effect, distance: 0.4 }, 1, 0);
  const backward = response(grid, wavelength, { ...effect, distance: -0.4 }, 1, 0);
  close(forward[0], backward[0]);
  close(forward[1], -backward[1]);
  close(Math.hypot(...forward), 1);
});

test('independent DFT paths agree on complex aperture propagation', () => {
  const a = spec();
  const b = spec(raw => { raw.settings.reference = 'separable'; });
  const first = Field.allocate(a.grid, 'float64');
  fill(first, a.frames[2].pattern);
  const second = first.copy();
  const direct = new Reference(a);
  const separable = new Reference(b);
  for (const rule of a.stages) {
    direct.apply(first, rule);
    separable.apply(second, rule);
  }
  for (let i = 0; i < 32; i++) {
    close(first.re[i], second.re[i]);
    close(first.im[i], second.im[i]);
  }
  assert.ok(energy(first) > 0);
});

test('readout handles overlaps, outside energy, tie ordering and dark centroids', () => {
  const shape = { width: 4, height: 2 };
  const f = Field.allocate(shape, 'float64');
  f.re.set([2, 0, 2, 0, 0, 1, 2, 1]);
  const regions = [
    { id: 'all-top', left: 0, top: 0, right: 4, bottom: 1 },
    { id: 'middle', left: 1, top: 0, right: 3, bottom: 2 },
    { id: 'dark', left: 0, top: 1, right: 1, bottom: 2 },
  ];
  const result = new Readout(shape, regions).measure(f);
  assert.equal(result.energy, 14);
  assert.equal(result.unobservedEnergy, 1);
  assert.equal(result.regions[0].energy, 8);
  assert.equal(result.regions[1].energy, 9);
  assert.deepEqual(result.regions[0].peak, { x: 0, y: 0, energy: 4 });
  assert.deepEqual(result.regions[0].centroid, { x: 1.5, y: 0.5 });
  assert.equal(result.regions[2].centroid, null);
  assert.equal(result.regions[2].peak, null);
  assert.equal(result.regions[2].fraction, 0);
});

test('floating-point failure reports the logical position for a subview', () => {
  const backing = Field.allocate({ width: 6, height: 5 }, 'float64', 8);
  const field = backing.view(1, 2, 4, 2);
  field.im[field.index(2, 1)] = Infinity;
  assert.throws(() => field.requireFinite('t'), error => {
    assert.equal(error.code, 'nonfinite');
    assert.match(error.message, /2,1/u);
    return true;
  });
});
