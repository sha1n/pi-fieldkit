import { getAgentDir, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { stripControlCharsByLine } from '../../lib/terminal.ts';
import { createPromptPicker } from './picker.ts';
import { collectPrompts, sessionsLocation, type Lookback, type SavedPrompt } from './prompts.ts';
import { readSettings } from './settings.ts';

const PICKER_BLOCKED = { kind: 'question', message: 'Pick a saved prompt' } as const;

async function searchPrompts(ctx: ExtensionContext, query: string, lookback: Lookback): Promise<void> {
  if (ctx.mode !== 'tui') {
    if (ctx.hasUI) ctx.ui.notify('/prompts needs interactive mode', 'warning');
    return;
  }
  const location = sessionsLocation(ctx.sessionManager.getSessionDir(), getAgentDir());
  let redraw = () => {};
  let found = true;
  let partial = false;
  let failure: { error: unknown } | undefined;
  const scan = new AbortController();
  // The picker opens at once and fills as session files are read, newest first, so its first frame does not wait for disk.
  const chosen = await ctx.ui.custom<SavedPrompt | undefined>(
    (tui, theme, keybindings, done) => {
      redraw = () => tui.requestRender();
      const close = (prompt: SavedPrompt | undefined) => {
        if (scan.signal.aborted) return;
        scan.abort();
        done(prompt);
      };
      const picker = createPromptPicker({ prompts: [], loading: true, query, tui, theme, keybindings, done: close });
      const onPrompts = (prompts: SavedPrompt[]) => {
        if (!scan.signal.aborted) picker.setPrompts(prompts, false);
      };
      const onTruncated = () => {
        partial = true;
      };
      collectPrompts(location, lookback, { signal: scan.signal, onPrompts, onTruncated }).then(
        (prompts) => {
          if (scan.signal.aborted) return;
          if (prompts.length > 0) return picker.setPrompts(prompts, true, partial);
          found = false;
          close(undefined);
        },
        (error: unknown) => {
          if (scan.signal.aborted) return;
          failure = { error };
          close(undefined);
        },
      );
      return picker;
    },
    { blocked: PICKER_BLOCKED },
  );
  if (failure) throw failure.error;
  if (!found) return ctx.ui.notify(partial ? 'No saved prompts found within the history limits' : 'No saved prompts found', 'info');
  if (!chosen) return;
  ctx.ui.setEditorText(stripControlCharsByLine(chosen.text, { keepTabs: true }));
  // setEditorText does not redraw, and pi's post-input frame has already rendered the restored editor by now.
  redraw();
}

export default function (pi: ExtensionAPI) {
  const registered = new Set<string>();
  let configured: readonly string[] = [];
  let lookback: Lookback = readSettings(undefined).settings;

  pi.registerCommand('prompts', {
    description: 'Search your prompts from every saved session and insert one into the editor',
    handler: (args, ctx) => searchPrompts(ctx, args.trim(), lookback),
  });

  // pi.getSettings() is unavailable while the extension loads, so keys are bound once a session starts.
  pi.on('session_start', (_event, ctx) => {
    const { settings, problems } = readSettings(pi.getSettings());
    configured = settings.shortcuts;
    lookback = settings;
    for (const key of configured) {
      if (registered.has(key)) continue;
      registered.add(key);
      // pi cannot unregister a shortcut, so a key dropped from the settings stays bound and does nothing.
      pi.registerShortcut(key as Parameters<ExtensionAPI['registerShortcut']>[0], {
        description: 'Search your prompts from every saved session',
        handler: (ctx) => (configured.includes(key) ? searchPrompts(ctx, '', lookback) : undefined),
      });
    }
    if (ctx.hasUI) for (const problem of problems) ctx.ui.notify(problem, 'warning');
  });
}
