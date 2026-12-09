import { cutLine, WebSearchError } from './errors.ts';

/** The longest part of an unknown settings key an error names, in UTF-16 code units. */
export const MAX_SETTING_KEY_CHARS = 64;

export interface WebSearchConfig {
  enabled: boolean;
  /** Model slug from the signed-in account's `GET /v1/models` catalog. */
  model: string;
  /** Responses `reasoning.effort`; the accepted values depend on the model. */
  effort: string;
  /** Web search `search_context_size`: `low`, `medium` or `high`. */
  contextSize: string;
  timeoutSeconds: number;
  /** `auto` searches through the session model's provider when it has a native route; `openai` always uses OpenAI. */
  provider: 'auto' | 'openai';
}

export const DEFAULT_CONFIG: WebSearchConfig = {
  enabled: true,
  model: 'gpt-6.2-sol',
  effort: 'low',
  contextSize: 'medium',
  timeoutSeconds: 120,
  provider: 'auto',
};

/** The longest accepted `webSearch.timeoutSeconds`. */
export const MAX_TIMEOUT_SECONDS = 600;

type Check = (value: unknown) => boolean;

const nonEmptyString: Check = (v) => typeof v === 'string' && v.trim().length > 0;

export const CHECKS: Record<keyof WebSearchConfig, [Check, string]> = {
  enabled: [(v) => typeof v === 'boolean', 'a boolean'],
  model: [nonEmptyString, 'a non-empty string'],
  effort: [nonEmptyString, 'a non-empty string'],
  contextSize: [nonEmptyString, 'a non-empty string'],
  timeoutSeconds: [
    (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_TIMEOUT_SECONDS,
    `a positive number of at most ${MAX_TIMEOUT_SECONDS}`,
  ],
  provider: [(v) => v === 'auto' || v === 'openai', '"auto" or "openai"'],
};

/** Reads the `webSearch` object from pi's merged settings. */
export function readConfig(settings: unknown): WebSearchConfig {
  const raw = (settings as { webSearch?: unknown } | undefined)?.webSearch;
  if (raw === undefined) return { ...DEFAULT_CONFIG };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WebSearchError('config', 'Setting webSearch must be an object.');
  }
  const config = { ...DEFAULT_CONFIG } as Record<string, unknown>;
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(CHECKS, key)) {
      throw new WebSearchError(
        'config',
        `Unknown setting webSearch.${cutLine(key, MAX_SETTING_KEY_CHARS)}. Known settings: ${Object.keys(CHECKS).join(', ')}.`,
      );
    }
    const [valid, expected] = CHECKS[key as keyof WebSearchConfig];
    if (!valid(value)) throw new WebSearchError('config', `Setting webSearch.${key} must be ${expected}.`);
    config[key] = value;
  }
  return config as unknown as WebSearchConfig;
}
