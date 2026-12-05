import { singleLine } from '../../lib/terminal.ts';
export interface ContextUsageSettings {
  /** Percentage points between readings; `null` turns readings off. */
  step: number | null;
}

export interface SettingsResult {
  settings: ContextUsageSettings;
  /** One message per invalid or unknown key; the invalid item is not used. */
  problems: string[];
}

export const DEFAULT_STEP = 10;
export const KNOWN = ['step'];

/** Reads the `contextUsage` object from pi's merged settings. Never throws. */
export function readSettings(allSettings: unknown): SettingsResult {
  const settings: ContextUsageSettings = { step: DEFAULT_STEP };
  const problems: string[] = [];
  const raw =
    allSettings !== null && typeof allSettings === 'object' ? (allSettings as { contextUsage?: unknown }).contextUsage : undefined;
  if (raw === undefined) return { settings, problems };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push('Setting contextUsage must be an object; using the defaults.');
    return { settings, problems };
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN.includes(key)) {
      problems.push(`Unknown setting contextUsage.${singleLine(key)}. Known settings: ${KNOWN.join(', ')}.`);
      continue;
    }
    if (value === 'off') settings.step = null;
    else if (typeof value === 'number' && Number.isFinite(value) && value > 0) settings.step = value;
    else problems.push(`Setting contextUsage.step must be a positive number or "off"; using the default.`);
  }
  return { settings, problems };
}
