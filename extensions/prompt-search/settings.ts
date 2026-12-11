import { singleLine } from '../../lib/terminal.ts';
export interface PromptSearchSettings {
  /** Keys that open the prompt picker; empty registers none. */
  shortcuts: string[];
  /** Most recently modified session files to search; `null` for no limit. */
  maxSessions: number | null;
  /** Only session files modified within this many days are searched; `null` for no limit. */
  maxDays: number | null;
}

export interface SettingsResult {
  settings: PromptSearchSettings;
  /** One message per invalid or unknown key; the invalid item is not used. */
  problems: string[];
}

const DEFAULT_SHORTCUTS = ['ctrl+alt+r'];
export const KNOWN = ['shortcut', 'maxSessions', 'maxDays'] as const;
type Known = (typeof KNOWN)[number];

const isLimit = (value: unknown): value is number | null =>
  value === null || (typeof value === 'number' && Number.isInteger(value) && value > 0);

const isKey = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/** Reads the `promptSearch` object from pi's merged settings. Never throws. */
export function readSettings(allSettings: unknown): SettingsResult {
  const settings: PromptSearchSettings = { shortcuts: [...DEFAULT_SHORTCUTS], maxSessions: 200, maxDays: 90 };
  const problems: string[] = [];
  const raw =
    allSettings !== null && typeof allSettings === 'object' ? (allSettings as { promptSearch?: unknown }).promptSearch : undefined;
  if (raw === undefined) return { settings, problems };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push('Setting promptSearch must be an object; using the defaults.');
    return { settings, problems };
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN.includes(key as Known)) {
      problems.push(`Unknown setting promptSearch.${singleLine(key)}. Known settings: ${KNOWN.join(', ')}.`);
      continue;
    }
    if (key === 'maxSessions' || key === 'maxDays') {
      if (isLimit(value)) settings[key] = value;
      else problems.push(`Setting promptSearch.${key} must be a positive integer or null; using the default.`);
    } else if (value === null) settings.shortcuts = [];
    else if (isKey(value)) settings.shortcuts = [value];
    else if (Array.isArray(value) && value.every(isKey)) settings.shortcuts = [...value];
    else problems.push('Setting promptSearch.shortcut must be a key, a list of keys, or null; using the default.');
  }
  return { settings, problems };
}
