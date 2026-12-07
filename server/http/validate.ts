/** Minimal request-shape validators. Every failure is a BAD_REQUEST naming the field. */
import { ApiError } from '../domain/errors.ts';

export type Fields = Readonly<Record<string, unknown>>;

const bad = (message: string): never => {
  throw new ApiError('BAD_REQUEST', message);
};

export function asObject(value: unknown, what = 'body'): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return bad(`${what} must be a JSON object`);
  }
  return value as Fields;
}

export function stringField(
  fields: Fields,
  key: string,
  options: { readonly pattern?: RegExp; readonly maxLength?: number } = {},
): string {
  const value = fields[key];
  if (typeof value !== 'string') return bad(`"${key}" must be a string`);
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    return bad(`"${key}" is too long`);
  }
  if (options.pattern && !options.pattern.test(value)) return bad(`"${key}" has an invalid format`);
  return value;
}

export function intField(fields: Fields, key: string, min: number, max: number): number {
  const value = fields[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    return bad(`"${key}" must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function boolField(fields: Fields, key: string): boolean {
  const value = fields[key];
  if (typeof value !== 'boolean') return bad(`"${key}" must be a boolean`);
  return value;
}

export function objectField(fields: Fields, key: string): Fields {
  return asObject(fields[key], `"${key}"`);
}
