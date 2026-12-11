import { canonicalKeyId, isKeyId } from '../../lib/key-id.ts';

export interface SubagentsSettings {
  enabled: boolean;
  /** Running subagents at once; further runs wait as `queued`. */
  maxConcurrent: number;
  /** Key that opens the agents panel; `null` registers none. */
  shortcut: string | null;
  /** Key that moves the keyboard selection into the footer's run rows; `null` registers none. */
  navigateShortcut: string | null;
  /** Default for `run_in_background` when neither the call nor the definition sets it. */
  defaultBackground: boolean;
}

export interface SettingsResult {
  settings: SubagentsSettings;
  /** One message per invalid or unknown key; the invalid item is not used. */
  problems: string[];
}

export const DEFAULT_SETTINGS: Readonly<SubagentsSettings> = Object.freeze({
  enabled: true,
  maxConcurrent: 4,
  shortcut: 'ctrl+alt+a',
  navigateShortcut: 'ctrl+alt+down',
  defaultBackground: false,
});

/** Upper bound of `maxConcurrent`: each running subagent is a child pi process. */
export const MAX_CONCURRENT = 16;

type Check = (value: unknown) => boolean;

const KEY_ID: [Check, string] = [(v) => v === null || isKeyId(v), 'a pi key id such as ctrl+alt+a or ctrl+shift+a, or null'];

export const CHECKS: Record<keyof SubagentsSettings, [Check, string]> = {
  enabled: [(v) => typeof v === 'boolean', 'a boolean'],
  maxConcurrent: [
    (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_CONCURRENT,
    `an integer from 1 to ${MAX_CONCURRENT}`,
  ],
  shortcut: KEY_ID,
  navigateShortcut: KEY_ID,
  defaultBackground: [(v) => typeof v === 'boolean', 'a boolean'],
};

/** Reads the `subagents` object from pi's merged settings. Never throws. */
export function readSettings(allSettings: unknown): SettingsResult {
  const settings: SubagentsSettings = { ...DEFAULT_SETTINGS };
  const problems: string[] = [];
  const raw = allSettings !== null && typeof allSettings === 'object' ? (allSettings as { subagents?: unknown }).subagents : undefined;
  if (raw === undefined) return { settings, problems };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push('Setting subagents must be an object; using the defaults.');
    return { settings, problems };
  }
  for (const [key, value] of Object.entries(raw)) {
    const check = Object.hasOwn(CHECKS, key) ? CHECKS[key as keyof SubagentsSettings] : undefined;
    if (!check) {
      problems.push(`Unknown setting subagents.${key}. Known settings: ${Object.keys(CHECKS).join(', ')}.`);
      continue;
    }
    const [valid, expected] = check;
    if (!valid(value)) {
      problems.push(`Setting subagents.${key} must be ${expected}; using the default.`);
      continue;
    }
    (settings as unknown as Record<string, unknown>)[key] = value;
  }
  // One key cannot run two actions, however its two ids are spelled.
  if (
    settings.navigateShortcut !== null &&
    settings.shortcut !== null &&
    canonicalKeyId(settings.navigateShortcut) === canonicalKeyId(settings.shortcut)
  ) {
    settings.navigateShortcut = null;
    problems.push('Setting subagents.navigateShortcut must differ from subagents.shortcut; no navigation key is bound.');
  }
  return { settings, problems };
}
