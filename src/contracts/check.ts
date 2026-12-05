export class LabError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'LabError';
  }
}

type RecordValue = Record<string, unknown>;

export function record(value: unknown, path: string): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new LabError('object', path + ' 须为对象');
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) {
    throw new LabError('object', path + ' 的对象类型无效');
  }
  return value as RecordValue;
}

export function keys(value: RecordValue, allowed: readonly string[], path: string): void {
  for (const name of Object.keys(value)) {
    if (!allowed.includes(name)) {
      throw new LabError('field', path + ' 含未知字段 ' + name);
    }
  }
}

export function list(value: unknown, min: number, max: number, path: string): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw new LabError('length', path + ' 的长度不在 ' + min + ' 到 ' + max + ' 之间');
  }
  return value;
}

export function real(value: unknown, min: number, max: number, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new LabError('number', path + ' 超出数值范围');
  }
  return Object.is(value, -0) ? 0 : value;
}

export function integer(value: unknown, min: number, max: number, path: string): number {
  const n = real(value, min, max, path);
  if (!Number.isSafeInteger(n)) {
    throw new LabError('integer', path + ' 须为整数');
  }
  return n;
}

export function identifier(value: unknown, path: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(value)) {
    throw new LabError('identifier', path + ' 须用 ASCII 字母、数字、横线或下划线');
  }
  return value;
}

export function unique<T>(items: readonly T[], keyOf: (item: T) => string, path: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) {
      throw new LabError('duplicate', path + ' 含重复值 ' + key);
    }
    seen.add(key);
  }
}

export function enumeration<T extends string>(value: unknown, options: readonly T[], path: string): T {
  if (!options.includes(value as T)) {
    throw new LabError('choice', path + ' 须属于 ' + options.join('、'));
  }
  return value as T;
}

export function power(value: unknown, path: string): number {
  const n = integer(value, 2, 128, path);
  if ((n & (n - 1)) !== 0) {
    throw new LabError('radix', path + ' 须为二次幂');
  }
  return n;
}

export function boolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    throw new LabError('boolean', path + ' 须为布尔值');
  }
  return value;
}
