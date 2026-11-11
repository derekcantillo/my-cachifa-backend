import type Anthropic from '@anthropic-ai/sdk';
import { ToolInputError } from './read-tools.service';

/** Parsing of the (already schema-checked) input of a tool, with clear errors for the model. */
export type ToolInput = Record<string, unknown>;

export function str(
  input: ToolInput,
  key: string,
  required = true,
): string | null {
  const value = input[key];
  if (value === null || value === undefined) {
    if (required) throw new ToolInputError(`${key} is required`);
    return null;
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) {
    throw new ToolInputError(`${key} must be a non-empty string`);
  }
  return value;
}

export function num(
  input: ToolInput,
  key: string,
  required = true,
): number | null {
  const value = input[key];
  if (value === null || value === undefined) {
    if (required) throw new ToolInputError(`${key} is required`);
    return null;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ToolInputError(`${key} must be a number`);
  }
  return value;
}

export function bool(input: ToolInput, key: string): boolean | null {
  const value = input[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'boolean') {
    throw new ToolInputError(`${key} must be true, false or null`);
  }
  return value;
}

export function oneOf<T extends string>(
  input: ToolInput,
  key: string,
  values: readonly T[],
  required = true,
): T | null {
  const value = str(input, key, required);
  if (value === null) return null;
  if (!values.includes(value as T)) {
    throw new ToolInputError(`${key} must be one of ${values.join(', ')}`);
  }
  return value as T;
}

export function strings(input: ToolInput, key: string): string[] | null {
  const value = input[key];
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new ToolInputError(`${key} must be a list of strings or null`);
  }
  return value as string[];
}

/** JSON-schema type that also accepts null (strict tools have no optional fields). */
export const nullable = (
  type: string,
  extra: Record<string, unknown> = {},
) => ({
  type: [type, 'null'],
  ...extra,
});

export const REASON = {
  type: 'string',
  description:
    'One short sentence in Spanish for Derek: why you propose this (shown in the review).',
};

/** Strict tool: every property required (optional ones nullable), no extras. */
export function strictTool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
): Anthropic.Tool {
  return {
    name,
    description: `${description} Nothing changes until Derek approves and applies the batch.`,
    strict: true,
    input_schema: {
      type: 'object',
      properties: { ...properties, reason: REASON },
      required: [...Object.keys(properties), 'reason'],
      additionalProperties: false,
    },
  };
}

/** Drops `null`/`undefined` so a DTO sees "not sent". */
export function compact(
  body: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(body).filter(([, v]) => v !== null && v !== undefined),
  );
}
