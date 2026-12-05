import type { AgentToolResult } from '@earendil-works/pi-coding-agent';

/** pi's `Usage`: token counts by class and their cost. */
export type Usage = NonNullable<AgentToolResult<unknown>['usage']>;

/** Token counts in pi's classes: `input` excludes cached input, which `cacheRead` and `cacheWrite` hold. */
export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The part of `cacheWrite` written with one-hour retention; only Anthropic reports it. */
  cacheWrite1h?: number;
  /** The part of `output` spent on reasoning, when the provider reports it. */
  reasoning?: number;
  /** The provider's own total, when it reports one; otherwise the sum of the classes. */
  totalTokens?: number;
}

interface CostRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Per-million-token prices, the shape of pi's model `cost`. */
export interface Rates extends CostRates {
  tiers?: (CostRates & { inputTokensAbove: number })[];
}

/** A provider counter or a price, non-negative and at most `Number.MAX_SAFE_INTEGER`; a non-number, NaN or negative value counts as 0. */
export function count(value: unknown): number {
  if (typeof value !== 'number' || Number.isNaN(value) || value <= 0) return 0;
  return Math.min(value, Number.MAX_SAFE_INTEGER);
}

/** The sum of counters, capped so it stays a safe integer. */
export function add(...values: number[]): number {
  return Math.min(
    values.reduce((sum, value) => sum + value, 0),
    Number.MAX_SAFE_INTEGER,
  );
}

/** A provider's own counter when it reports one, else `fallback`. */
export function reported(value: unknown, fallback: number): number {
  return typeof value === 'number' ? count(value) : fallback;
}

/** The untrusted counters of an OpenAI Responses `usage` object; `count` checks each before use. */
export interface ResponsesUsage {
  input_tokens?: unknown;
  output_tokens?: unknown;
  input_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown } | null;
  output_tokens_details?: { reasoning_tokens?: unknown } | null;
  total_tokens?: unknown;
}

/** An OpenAI Responses `usage` object in pi's classes: cached and cache-write tokens move out of `input_tokens`. */
export function responsesTokens(usage: ResponsesUsage): Tokens {
  const cacheRead = count(usage.input_tokens_details?.cached_tokens);
  const cacheWrite = count(usage.input_tokens_details?.cache_write_tokens);
  const input = Math.max(0, count(usage.input_tokens) - cacheRead - cacheWrite);
  const output = count(usage.output_tokens);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning: count(usage.output_tokens_details?.reasoning_tokens),
    totalTokens: reported(usage.total_tokens, add(input, output, cacheRead, cacheWrite)),
  };
}

function sanitize(rates: CostRates): CostRates {
  return {
    input: count(rates.input),
    output: count(rates.output),
    cacheRead: count(rates.cacheRead),
    cacheWrite: count(rates.cacheWrite),
  };
}

/** Mirrors pi-ai's `calculateCost`, which pi-coding-agent does not export: the highest tier the input exceeds applies. */
function costOf(tokens: Tokens, rates: Rates | undefined): Usage['cost'] {
  let applied: CostRates = rates ? sanitize(rates) : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const inputTokens = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  let matched = -1;
  for (const tier of Array.isArray(rates?.tiers) ? rates.tiers : []) {
    const above = count(tier?.inputTokensAbove);
    if (inputTokens > above && above > matched) {
      applied = sanitize(tier);
      matched = above;
    }
  }
  const input = (applied.input / 1_000_000) * tokens.input;
  const output = (applied.output / 1_000_000) * tokens.output;
  const cacheRead = (applied.cacheRead / 1_000_000) * tokens.cacheRead;
  // Anthropic charges twice the base input rate for one-hour cache writes.
  const longWrite = Math.min(tokens.cacheWrite1h ?? 0, tokens.cacheWrite);
  const cacheWrite = (applied.cacheWrite * (tokens.cacheWrite - longWrite) + applied.input * 2 * longWrite) / 1_000_000;
  return {
    input: finite(input),
    output: finite(output),
    cacheRead: finite(cacheRead),
    cacheWrite: finite(cacheWrite),
    total: finite(input + output + cacheRead + cacheWrite),
  };
}

function finite(value: number): number {
  return Number.isFinite(value) ? value : Number.MAX_VALUE;
}

/** The usage pi adds to the session's totals for one search; without rates the cost is zero. */
export function toUsage(tokens: Tokens, rates: Rates | undefined): Usage {
  return {
    ...tokens,
    ...(tokens.reasoning !== undefined && { reasoning: Math.min(tokens.reasoning, tokens.output) }),
    totalTokens: tokens.totalTokens ?? add(tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite),
    cost: costOf(tokens, rates),
  };
}
