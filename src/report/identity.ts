import { createHash } from 'node:crypto';
import { LabError } from '../contracts/check.js';

export function canonical(value: unknown): string {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new LabError('encoding', '报告包含无法编码的浮点结果');
  }
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) {
      throw new LabError('encoding', '报告包含无法编码的值');
    }
    return encoded;
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(',') + ']';
  }
  const row = value as Record<string, unknown>;
  return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}';
}

export function sha(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}
