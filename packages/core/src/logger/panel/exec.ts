import type { LogEntry } from '../types.ts';

/**
 * Result of parsing the exec form's params field.
 */
export type ParsedParams =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Parses the exec form's params text: empty input is allowed (sends no
 * params); otherwise the text must be a JSON object. Arrays and scalars are
 * rejected — bridge methods take a props object.
 */
export function parseParams(text: string): ParsedParams {
  const trimmed = text.trim();
  if (trimmed === '') {
    return { ok: true, value: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: 'Params must be a JSON object' };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

/**
 * Unique non-empty method names seen in the log entries, sorted
 * alphabetically — suggested to the exec form's method input via a datalist.
 */
export function uniqueMethods(entries: readonly LogEntry[]): string[] {
  const names = new Set<string>();
  for (const entry of entries) {
    if (entry.method) {
      names.add(entry.method);
    }
  }
  return [...names].sort();
}
