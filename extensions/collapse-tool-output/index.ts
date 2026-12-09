import { type ExtensionAPI, type ExtensionContext, getAgentDir } from '@earendil-works/pi-coding-agent';
import { singleLine } from '../../lib/terminal.ts';
import { createCollapseResolver } from './render.ts';
import { type CollapseStyle, DEFAULT_SETTINGS, isStyle, readSettings, type SettingsResult, STYLES, toggleStyle } from './settings.ts';
import { readStoredStyle, stateFilePath, writeStoredStyle } from './state.ts';

// The path and the error text are not ours, and either can be long.
const MAX_WARNING_CHARS = 512;

/** `text` as one terminal row of at most MAX_WARNING_CHARS UTF-16 units, cut with an ellipsis and never inside a surrogate pair. */
function warningText(text: string): string {
  const line = singleLine(text);
  if (line.length <= MAX_WARNING_CHARS) return line;
  let end = MAX_WARNING_CHARS - 1;
  const code = line.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return `${line.slice(0, end)}…`;
}

export default function (pi: ExtensionAPI) {
  let style: CollapseStyle = DEFAULT_SETTINGS.style;
  let styleLoaded = false;
  // Whether a row has used the default because the settings were unreadable; kept until session_start redraws it.
  let fallbackUsed = false;
  let mode: ExtensionContext['mode'] | undefined;
  const registered = new Set<string>();
  let shortcut: string | null = null;
  // Cached so rows drawn while the settings are unreadable do not each read the file; undefined until read.
  let stored: { style: CollapseStyle | undefined } | undefined;

  // getAgentDir() throws when PI_CODING_AGENT_DIR is not a usable path; the style is then not stored.
  function agentDir(): string | undefined {
    try {
      return getAgentDir();
    } catch {
      return undefined;
    }
  }

  // pi.getSettings() throws until pi binds the extension's runtime, and possibly at session_start too.
  function piSettings(): SettingsResult | undefined {
    try {
      return readSettings(pi.getSettings());
    } catch {
      return undefined;
    }
  }

  function resolveStyle<T extends CollapseStyle | undefined>(settingStyle: () => T): CollapseStyle | T {
    if (stored === undefined) {
      const dir = agentDir();
      stored = { style: dir === undefined ? undefined : readStoredStyle(dir) };
    }
    return stored.style ?? settingStyle();
  }

  // On /reload, /resume, /new and /fork pi redraws the chat before session_start, so the style comes from the stored
  // style or the settings until then, and rows are wrapped while the mode is still unknown.
  function currentStyle(): CollapseStyle {
    if (!styleLoaded) {
      const resolved = resolveStyle(() => piSettings()?.settings.style);
      if (resolved === undefined) fallbackUsed = true;
      else {
        style = resolved;
        styleLoaded = true;
      }
    }
    return style;
  }

  const collapse = createCollapseResolver({ style: currentStyle, active: () => mode === undefined || mode === 'tui' });
  pi.registerToolRenderer(collapse.resolve);

  function apply(ctx: ExtensionContext, next: CollapseStyle): void {
    style = next;
    styleLoaded = true;
    collapse.refresh();
    const dir = agentDir();
    let failure: string | undefined;
    if (dir === undefined)
      failure = 'Could not store the collapse style because pi could not resolve its agent directory, so later sessions will not use it.';
    else {
      try {
        writeStoredStyle(dir, next);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        failure = `Could not store the collapse style in ${stateFilePath(dir)}, so later sessions will not use it: ${reason}`;
      }
    }
    if (failure !== undefined && ctx.hasUI) ctx.ui.notify(warningText(failure), 'warning');
  }

  pi.registerCommand('collapse', {
    description: `Choose how collapsed tool output looks: ${STYLES.join(' | ')}`,
    getArgumentCompletions: (prefix) => {
      const items = STYLES.filter((s) => s.startsWith(prefix.trim())).map((s) => ({ value: s, label: s }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (arg !== '') {
        if (!isStyle(arg)) {
          if (ctx.hasUI) ctx.ui.notify(`Unknown style "${singleLine(arg)}". Use one of: ${STYLES.join(', ')}.`, 'warning');
          return;
        }
        return apply(ctx, arg);
      }
      if (ctx.mode !== 'tui') {
        if (ctx.hasUI) ctx.ui.notify(`Collapsed tool output: ${style}. Pass a style: /collapse ${STYLES.join('|')}`, 'info');
        return;
      }
      const picked = await ctx.ui.select(`Collapsed tool output (current: ${style})`, [...STYLES]);
      if (isStyle(picked)) apply(ctx, picked);
    },
  });

  // pi.getSettings() is unavailable while the extension loads, so the key is bound once a session starts.
  pi.on('session_start', (_event, ctx) => {
    mode = ctx.mode;
    const { settings, problems } = piSettings() ?? { settings: DEFAULT_SETTINGS, problems: [] };
    // Another session may have stored a switch since this one last read it.
    stored = undefined;
    const effective = resolveStyle(() => settings.style);
    // Rows drawn before this event used `style` if they read it, or the default while the settings were not yet readable.
    const stale = fallbackUsed || (styleLoaded && style !== effective);
    fallbackUsed = false;
    style = effective;
    styleLoaded = true;
    shortcut = settings.shortcut;
    if (shortcut !== null && !registered.has(shortcut)) {
      const key = shortcut;
      registered.add(key);
      // pi cannot unregister a shortcut, so a key dropped from the settings stays bound and does nothing.
      pi.registerShortcut(key as Parameters<ExtensionAPI['registerShortcut']>[0], {
        description: 'Toggle the collapsed tool output style',
        handler: (ctx) => (shortcut === key ? apply(ctx, toggleStyle(style)) : undefined),
      });
    }
    if (ctx.hasUI) for (const problem of problems) ctx.ui.notify(problem, 'warning');
    if (stale) collapse.refresh();
  });
}
