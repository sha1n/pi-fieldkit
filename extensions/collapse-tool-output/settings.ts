import { singleLine } from '../../lib/terminal.ts';
export const STYLES = ['minimal', 'off'] as const;
export type CollapseStyle = (typeof STYLES)[number];

export const isStyle = (value: unknown): value is CollapseStyle => STYLES.includes(value as CollapseStyle);

/** Style names earlier versions used, which now read as `minimal`. */
export const isLegacyStyle = (value: unknown): boolean => value === 'one-line' || value === 'summary';

export const toggleStyle = (style: CollapseStyle): CollapseStyle => (style === 'minimal' ? 'off' : 'minimal');

export interface CollapseToolOutputSettings {
  /** The style a session starts with while no switch is stored. */
  style: CollapseStyle;
  /** The key that toggles the style; `null` registers none. */
  shortcut: string | null;
}

export interface SettingsResult {
  settings: CollapseToolOutputSettings;
  /** One message per invalid or unknown key; the invalid item is not used. */
  problems: string[];
}

export const DEFAULT_SETTINGS: CollapseToolOutputSettings = { style: 'minimal', shortcut: 'ctrl+alt+c' };
export const KNOWN = ['style', 'shortcut'] as const;
type Known = (typeof KNOWN)[number];

/** Reads the `collapseToolOutput` object from pi's merged settings. Never throws. */
export function readSettings(allSettings: unknown): SettingsResult {
  const settings: CollapseToolOutputSettings = { ...DEFAULT_SETTINGS };
  const problems: string[] = [];
  const raw =
    allSettings !== null && typeof allSettings === 'object'
      ? (allSettings as { collapseToolOutput?: unknown }).collapseToolOutput
      : undefined;
  if (raw === undefined) return { settings, problems };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push('Setting collapseToolOutput must be an object; using the defaults.');
    return { settings, problems };
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN.includes(key as Known)) {
      problems.push(`Unknown setting collapseToolOutput.${singleLine(key)}. Known settings: ${KNOWN.join(', ')}.`);
      continue;
    }
    if (key === 'style') {
      if (isStyle(value)) settings.style = value;
      // `result` is the name 0.0.8 used for the legacy `one-line`.
      else if (isLegacyStyle(value) || value === 'result') settings.style = 'minimal';
      else problems.push(`Setting collapseToolOutput.style must be one of ${STYLES.join(', ')}; using "${DEFAULT_SETTINGS.style}".`);
    } else if (value === null) settings.shortcut = null;
    else if (isKeyId(value)) settings.shortcut = value.toLowerCase();
    else
      problems.push(
        `Setting collapseToolOutput.shortcut must be a key such as "ctrl+alt+c", or null; using "${DEFAULT_SETTINGS.shortcut}".`,
      );
  }
  return { settings, problems };
}

// pi-tui's key grammar (keys.ts `KeyId` and `parseKeyId`), which it does not export as a runtime check.
const MODIFIERS = ['ctrl', 'shift', 'alt', 'super'];
const SPECIAL_KEYS =
  'escape esc enter return tab space backspace delete insert clear home end pageup pagedown up down left right f1 f2 f3 f4 f5 f6 f7 f8 f9 f10 f11 f12';
const BASE_KEYS = new Set([..."abcdefghijklmnopqrstuvwxyz0123456789`-=[]\\;',./!@#$%^&*()_+|~{}:<>?", ...SPECIAL_KEYS.split(' ')]);

/** Whether `value` names a key pi can bind: modifiers, each at most once, then one key, such as `ctrl+alt+c`. */
export function isKeyId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  let key = value.toLowerCase();
  const used = new Set<string>();
  for (let modifier = MODIFIERS.find((m) => key.startsWith(`${m}+`)); modifier; modifier = MODIFIERS.find((m) => key.startsWith(`${m}+`))) {
    if (used.has(modifier)) return false;
    used.add(modifier);
    key = key.slice(modifier.length + 1);
  }
  return BASE_KEYS.has(key);
}
