import type { z } from 'zod';
import { AppError } from '../graphql/errors.js';
import { ErrorCode } from '../shared/error-codes.js';

/**
 * Parses untrusted input with a zod schema (rule 11). On failure throws BAD_USER_INPUT with
 * `details.fields`: { "input.email": "Invalid email address" }. Values are never echoed back.
 */
export function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) {
    const key = issue.path.join('.') || '_';
    fields[key] ??= issue.message;
  }
  throw new AppError(ErrorCode.BAD_USER_INPUT, 'Invalid input', { fields });
}
