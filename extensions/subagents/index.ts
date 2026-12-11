import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Component } from '@earendil-works/pi-tui';
import {
  BUILT_IN_DEFINITIONS,
  discoverDefinitions,
  findDefinition,
  hasDefinitionFiles,
  type AgentDefinition,
  type DefinitionCache,
  type DefinitionWarning,
  type DiscoveredDefinitions,
} from './definitions.ts';
import type { UiDialogRequest, UiDialogResult } from './rpc-child.ts';
import {
  buildChildInvocation,
  buildSystemPrompt,
  childEnvironment,
  parentToolReach,
  resolvePiExecutable,
  subagentSessionDir,
  SUBAGENT_DEPTH_ENV,
  type ParentCli,
  type ParentState,
  type PiExecutable,
} from './invocation.ts';
import { gatherProjectTrustFacts, projectTrustDecided, type GatheredTrustFacts } from './project-trust.ts';
import { disownAtExit, identityOf, matches, ownAtExit, removeIfOwned, type OwnedIdentity } from './prompt-cleanup.ts';
import { createRegistry, type BackgroundUsage, type ChildSpec, type Notification, type Registry, type RunDefaults } from './registry.ts';
import type { SpawnFunction } from './rpc-child.ts';
import { PROMPT_DIR_NOT_PRIVATE, assertPrivateDir, assertSessionOfProject, ensureSessionDir } from './session-file.ts';
import { readSettings, type SubagentsSettings } from './settings.ts';
import { createSubagentTools, usageDelta } from './tools.ts';
import type { UsageRecordingAPI } from './usage-record.ts';
import { editorText, keyLabel, selectLabels, singleLine, stripControlCharsByLine } from './ui/format.ts';
import { createFooterSelection, FOOTER_SELECTION_HINT, type FooterSelection, type FooterSelectionResult } from './ui/footer-selection.ts';
import { createLiveRuns, type LiveRuns } from './ui/live-runs.ts';
import { containFailures } from './ui/contain.ts';
import { createAgentsPanel, type PanelResult } from './ui/panel.ts';
import { renderNotificationMessage, type NotificationDetails } from './ui/render.ts';
import { isActive } from './ui/rows.ts';
import { createTranscriptViewer, VIEWER_OVERLAY_OPTIONS, type ViewerResult } from './ui/viewer.ts';
import { AGENTS_WIDGET_KEY, createAgentsWidget, selectionRows, widgetLines } from './ui/widget.ts';
import { AGENT_ROWS_HOST, AGENT_ROWS_SOURCE, isAgentRowsHost, type AgentRowsHost, type AgentRowsSource } from '../../lib/agent-rows.ts';
import { deliverWarning } from './warning.ts';

export const NOTIFICATION_TYPE = 'subagent-notification';

export interface SubagentsExtensionDeps {
  env: Record<string, string | undefined>;
  /** The parent's command line after the executable, as in `process.argv.slice(2)`. */
  argv: string[];
  piExecutable: PiExecutable;
  spawn: SpawnFunction;
  /** The clock of the agents widget and panel, and of the start and end times of runs; defaults to `Date.now`. */
  now?: () => number;
  /** pi's agent directory (`getAgentDir()`); user definitions are read from `<agentDir>/agents`. Without it, none are. */
  agentDir?: string;
  /** pi's project config directory name (`CONFIG_DIR_NAME`); defaults to `.pi`. */
  configDirName?: string;
  /**
   * What decided the project's trust, apart from `ctx.isProjectTrusted()`. Project definitions load, and
   * subagents start with `--approve`, only when `projectTrustDecided` accepts these facts: not without it,
   * and not when it throws. Called at every discovery and before every child process starts.
   */
  projectTrustFacts?: (ctx: ExtensionContext) => GatheredTrustFacts | Promise<GatheredTrustFacts>;
  /** Creates an ephemeral session's prompt directory; defaults to a non-recursive `mkdir` with mode 0700. */
  createEphemeralPromptDir?: (path: string) => Promise<void>;
  /**
   * Removes an ephemeral session's prompt directory; defaults to removing it only when it is empty and still the
   * directory created.
   */
  removeEphemeralPromptDir?: (path: string) => Promise<void>;
}

/**
 * The state of one session runtime. Every asynchronous path that touches pi, ctx, or the UI
 * checks `valid` of the generation it captured, because pi invalidates both on session replacement.
 */
interface Generation {
  valid: boolean;
  ctx: ExtensionContext;
  registry: Registry;
  definitions: readonly AgentDefinition[];
  definitionWarnings: readonly DefinitionWarning[];
  /** Problems of definitions that loaded anyway. */
  definitionNotices: readonly DefinitionWarning[];
  /** Settles when the latest discovery has been applied; tool calls wait for it. */
  definitionsReady: Promise<void>;
  settings: SubagentsSettings;
  /** The user was told that project definitions await a trust decision; said once per generation. */
  trustNoticeShown: boolean;
  widget: WidgetState;
  /** Aborted when the generation ends, to dismiss open dialogs. */
  dialogs: AbortController;
  /** The directory the subagent session files of this session live in; unset without a usable main session file. */
  sessionDir?: string;
  /** The private directory for an ephemeral session's system prompt files; created on first launch, removed when the generation ends. */
  ephemeralPromptDir?: EphemeralPromptDir;
}

interface EphemeralPromptDir {
  path: string;
  created?: Promise<void>;
  /** What was created at `path`, once known. */
  identity?: OwnedIdentity;
}

interface WidgetState {
  shown: boolean;
  /** The RPC lines last sent, to skip unchanged updates. */
  lastLines?: string;
  tui?: { requestRender(): void };
  timer?: ReturnType<typeof setInterval>;
  /** The runs the widget shows; refreshes the widget, coalesced, when one of them changes. */
  live?: LiveRuns;
}

async function makePrivateDir(path: string): Promise<void> {
  await mkdir(path, { mode: 0o700 });
}

/** A directory that cannot be identified is left in place: what is at the path may not be the one created. */
async function ownCreatedDir(promptDir: EphemeralPromptDir): Promise<void> {
  const identity = await lstat(promptDir.path, { bigint: true }).then(identityOf, () => undefined);
  if (identity?.kind !== 'directory') return;
  promptDir.identity = identity;
  ownAtExit(promptDir.path, identity);
}

/**
 * Throws PROMPT_DIR_NOT_PRIVATE unless `promptDir` is still the directory created, not a link, and private
 * (`assertPrivateDir`): it lives in a shared temporary directory, so it is checked again before each prompt file.
 */
async function assertStillOwnedDir(promptDir: EphemeralPromptDir): Promise<void> {
  const { identity } = promptDir;
  const stats = await lstat(promptDir.path, { bigint: true }).catch(() => undefined);
  if (identity === undefined || stats === undefined || !matches(stats, identity)) throw new Error(PROMPT_DIR_NOT_PRIVATE);
  assertPrivateDir(stats);
}

/** A failed creation is forgotten, so a transient error does not fail every later launch. */
function createEphemeralPromptDir(promptDir: EphemeralPromptDir, create: (path: string) => Promise<void>): Promise<void> {
  return create(promptDir.path).then(
    () => ownCreatedDir(promptDir),
    (error: unknown) => {
      promptDir.created = undefined;
      throw error;
    },
  );
}

const WIDGET_REFRESH_MS = 1_000;
const AGENTS_USAGE = 'Usage: /agents [list | reload | stop <id|all>]';
const TOOL_NAMES: ReadonlySet<string> = new Set(['Agent', 'SendMessage', 'TaskStop']);
const DEFAULT_CONFIG_DIR_NAME = '.pi';
const SESSION_ENDED = 'the session that started this agent has ended';

const undecidedProjectAgent = (type: string) =>
  `agent type "${singleLine(type)}" was not started: it is defined by the project, and project agent definitions need a trust decision, ` +
  'which this project does not have at the moment. Save one with /trust, or start pi with --approve.';

const NO_TRUST_DECISION: GatheredTrustFacts = { savedDecision: undefined, approveFlag: false };

interface LoadedDefinitions extends DiscoveredDefinitions {
  /** Set when the project's definition files were skipped only because nobody decided to trust the project. */
  undecidedProjectAgentsDir?: string;
}

// Mirrors pi's isLocalPath in utils/paths.js, which pi does not export.
const NON_LOCAL_EXTENSION_PREFIXES = ['npm:', 'git:', 'github:', 'http:', 'https:', 'ssh:', 'builtin:'];

function resolveExtensionPath(value: string): string {
  const keepRaw =
    isAbsolute(value) ||
    value.startsWith('~') ||
    value.startsWith('file:') ||
    NON_LOCAL_EXTENSION_PREFIXES.some((prefix) => value.startsWith(prefix));
  return keepRaw ? value : resolve(process.cwd(), value);
}

function readParentCli(argv: string[]): ParentCli {
  try {
    const args = parseArgs([...argv]);
    return {
      extensions: (args.extensions ?? []).map(resolveExtensionPath),
      noExtensions: args.noExtensions === true,
      noMcp: args.noMcp === true,
      noSkills: args.noSkills === true,
      noContextFiles: args.noContextFiles === true,
    };
  } catch {
    return { extensions: [], noExtensions: false };
  }
}

/** The main session file, unless it yields no subagent session directory: then the session is treated as one without a file. */
function usableSessionFile(ctx: ExtensionContext): string | undefined {
  const file = ctx.sessionManager.getSessionFile();
  return file && subagentSessionDir(file) !== undefined ? file : undefined;
}

const isForegroundOnly = (ctx: ExtensionContext) => ctx.mode === 'print' || ctx.mode === 'json';

export function createSubagentsExtension(deps: SubagentsExtensionDeps) {
  return function subagents(pi: ExtensionAPI): void {
    if (deps.env[SUBAGENT_DEPTH_ENV]) return;

    const parentCli = readParentCli(deps.argv);
    let current: Generation | undefined;

    function parentState(
      gen: Generation,
    ): Omit<
      ParentState,
      'projectTrustDecided' | 'projectTrusted' | 'activeTools' | 'indirectTools' | 'reachingTools' | 'ambiguousMcpTools'
    > {
      const { ctx } = gen;
      return {
        model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
        thinkingLevel: pi.getThinkingLevel(),
        sessionFile: usableSessionFile(ctx),
        cli: parentCli,
        env: deps.env,
      };
    }

    /**
     * Read anew for every child process, as a decision can be saved or revoked while the session runs.
     * For a valid generation only; reads the context before the first await, as pi invalidates it when the session is replaced.
     */
    function launchTrustDecided(gen: Generation): Promise<boolean> {
      if (!gen.ctx.isProjectTrusted()) return Promise.resolve(false);
      return readTrustDecision(gen.ctx).then((trust) => trust.decided);
    }

    async function resumedInProject(sessionFile: string, projectDir: string): Promise<void> {
      try {
        await assertSessionOfProject(sessionFile, projectDir);
      } catch (error) {
        throw new Error(`cannot resume the session: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    function resolveChild(
      gen: Generation,
      run: { agentId: string; type: string; model: string | undefined; modelProvider: string | undefined },
    ): ChildSpec {
      const resolved = findDefinition(gen.definitions, run.type);
      const onUiRequest = (request: UiDialogRequest, signal: AbortSignal) => forwardDialog(gen, run.agentId, request, signal);
      return {
        systemPrompt: resolved ? buildSystemPrompt(resolved) : '',
        onUiRequest,
        // Resolved again for every attempt, so a resume uses the definitions published by the latest reload.
        buildLaunch: (input) => {
          if (!gen.valid) throw new Error(SESSION_ENDED);
          const definition = findDefinition(gen.definitions, run.type);
          if (!definition) throw new Error(`unknown agent type "${run.type}"`);
          const parent = parentState(gen);
          const description = gen.registry.get(run.agentId)?.description ?? '';
          return {
            command: deps.piExecutable.command,
            // Called when the child is next to spawn, so the decision is the one in force at that moment.
            args: async () => {
              if (!gen.valid) throw new Error(SESSION_ENDED);
              // The child decides its trust from the session's project, so a resume is held to the project this trust was decided for.
              if (input.resumeSessionFile !== undefined) await resumedInProject(input.resumeSessionFile, gen.ctx.cwd);
              if (!gen.valid) throw new Error(SESSION_ENDED);
              const projectTrustDecided = await launchTrustDecided(gen);
              if (definition.source === 'project' && !projectTrustDecided) throw new Error(undecidedProjectAgent(definition.name));
              // Built in the step that spawns, so the child gets the tools callable at that moment.
              return () => {
                if (!gen.valid) throw new Error(SESSION_ENDED);
                const invocation = buildChildInvocation({
                  definition,
                  description,
                  parent: {
                    ...parent,
                    projectTrustDecided,
                    projectTrusted: gen.ctx.isProjectTrusted(),
                    activeTools: pi.getActiveTools(),
                    ...parentToolReach(pi.getAllTools()),
                  },
                  systemPromptFile: input.systemPromptFile,
                  modelOverride: run.model,
                  modelProvider: run.modelProvider,
                  resumeSessionFile: input.resumeSessionFile,
                });
                return [...deps.piExecutable.args, ...invocation.args];
              };
            },
            cwd: gen.ctx.cwd,
            env: childEnvironment(deps.env),
            systemPrompt: buildSystemPrompt(definition),
            maxTurns: definition.maxTurns,
          };
        },
      };
    }

    async function forwardDialog(
      gen: Generation,
      agentId: string,
      request: UiDialogRequest,
      childSignal: AbortSignal,
    ): Promise<UiDialogResult> {
      const run = gen.registry.get(agentId);
      if (!gen.valid || !gen.ctx.hasUI || !run) return { cancelled: true };
      const { ui } = gen.ctx;
      const title = `[${singleLine(run.type)} · ${singleLine(run.description)}] ${singleLine(request.title)}`;
      const opts = { signal: AbortSignal.any([childSignal, gen.dialogs.signal]) };
      const text = (key: string, sanitize: (text: string) => string) =>
        typeof request[key] === 'string' ? sanitize(request[key] as string) : undefined;
      const value = (answer: string | undefined): UiDialogResult =>
        gen.valid && answer !== undefined ? { value: answer } : { cancelled: true };
      switch (request.method) {
        case 'select': {
          const options = Array.isArray(request.options) ? request.options.map(String) : [];
          const labels = selectLabels(options);
          const label = await ui.select(title, labels, opts);
          // The child expects the exact option it sent; labels are distinct, so the index identifies it.
          return value(label === undefined ? undefined : options[labels.indexOf(label)]);
        }
        case 'confirm': {
          const confirmed = await ui.confirm(title, text('message', stripControlCharsByLine) ?? '', opts);
          return gen.valid ? { confirmed } : { cancelled: true };
        }
        case 'input':
          return value(await ui.input(title, text('placeholder', singleLine), opts));
        case 'editor':
          return value(await ui.editor(title, text('prefill', editorText)));
        default:
          return { cancelled: true };
      }
    }

    /** A child reports its own model; only a pair pi's registry knows is trusted not to carry arbitrary text. */
    function isKnownModel(gen: Generation, provider: string, id: string): boolean {
      return gen.valid && gen.ctx.modelRegistry.find(provider, id) !== undefined;
    }

    /** pi 1.7.0 has no `appendUsage`: there the usage shows only in the notification. */
    function recordBackgroundUsage(gen: Generation, spent: BackgroundUsage): void {
      const usageApi: UsageRecordingAPI = pi;
      if (!gen.valid || typeof usageApi.appendUsage !== 'function') return;
      const child = spent.childModel;
      const known = child !== undefined && isKnownModel(gen, child.provider, child.id);
      usageApi.appendUsage({
        kind: 'subagent',
        provider: known ? child.provider : 'unknown',
        model: known ? child.id : 'unknown',
        usage: usageDelta(spent.usage, spent.since),
        note: `${spent.type} subagent in the background`,
      });
    }

    function notify(gen: Generation, notification: Notification): void {
      if (!gen.valid) return;
      const { summary } = notification;
      const details: NotificationDetails = {
        agentId: summary.agentId,
        type: summary.type,
        description: summary.description,
        status: summary.status,
        turns: summary.turns,
        tokens: summary.tokens,
        cost: summary.cost,
        sessionFile: summary.sessionFile,
      };
      pi.sendMessage(
        { customType: NOTIFICATION_TYPE, content: notification.content, display: true, details },
        { triggerTurn: true, deliverAs: 'followUp' },
      );
    }

    const now = deps.now ?? Date.now;
    const registeredShortcuts = new Set<string>();

    function startGeneration(ctx: ExtensionContext, settings: SubagentsSettings): Generation {
      const gen = {
        valid: true,
        ctx,
        definitions: BUILT_IN_DEFINITIONS,
        definitionWarnings: [],
        definitionNotices: [],
        definitionsReady: Promise.resolve(),
        settings,
        trustNoticeShown: false,
        widget: { shown: false },
        dialogs: new AbortController(),
      } as unknown as Generation;
      const sessionFile = ctx.sessionManager.getSessionFile();
      const sessionDir = sessionFile ? subagentSessionDir(sessionFile) : undefined;
      let runDefaults: RunDefaults;
      if (sessionDir) {
        gen.sessionDir = sessionDir;
        runDefaults = { systemPromptDir: sessionDir, sessionDir, createSystemPromptDir: ensureSessionDir, spawn: deps.spawn };
      } else {
        // As mkdtemp does: a random name created without `recursive`, so a pre-created or symlinked path fails instead of being used.
        const promptDir: EphemeralPromptDir = { path: join(tmpdir(), `pi-subagents-${randomBytes(6).toString('hex')}`) };
        gen.ephemeralPromptDir = promptDir;
        runDefaults = {
          systemPromptDir: promptDir.path,
          createSystemPromptDir: async () => {
            promptDir.created ??= createEphemeralPromptDir(promptDir, deps.createEphemeralPromptDir ?? makePrivateDir);
            await promptDir.created;
            await assertStillOwnedDir(promptDir);
          },
          spawn: deps.spawn,
        };
      }
      gen.registry = createRegistry({
        maxConcurrent: gen.settings.maxConcurrent,
        resolveChild: (run) => resolveChild(gen, run),
        // One clock for run times and the widget, which shows a run only once its end time is not after the current time.
        runDefaults: { ...runDefaults, now },
        appendEntry: (customType, data) => {
          if (gen.valid) pi.appendEntry(customType, data);
        },
        notify: (notification) => notify(gen, notification),
        recordBackgroundUsage: (spent) => recordBackgroundUsage(gen, spent),
        // After the generation ended, pi's UI is gone or belongs to the next session.
        warn: (message) => deliverWarning(message, gen.valid && gen.ctx.hasUI ? (text) => notice(gen, text, 'warning') : undefined),
        isCurrent: () => gen.valid,
        isKnownModel: (provider, id) => isKnownModel(gen, provider, id),
      });
      return gen;
    }

    const definitionCache: DefinitionCache = new Map();
    let discoveries: Promise<unknown> = Promise.resolve();

    /** Discoveries run one at a time, so they share the cache safely and apply in call order. */
    function loadDefinitions(ctx: ExtensionContext, reread: boolean): Promise<LoadedDefinitions> {
      const projectAgentsDir = join(ctx.cwd, deps.configDirName ?? DEFAULT_CONFIG_DIR_NAME, 'agents');
      const userAgentsDir = deps.agentDir ? join(deps.agentDir, 'agents') : '';
      const trusted = ctx.isProjectTrusted();
      const discovered = discoveries.then(async (): Promise<LoadedDefinitions> => {
        if (reread) definitionCache.clear();
        const trust = trusted ? await readTrustDecision(ctx) : { decided: false };
        const result = await discoverDefinitions({
          projectRoot: ctx.cwd,
          projectAgentsDir,
          userAgentsDir,
          projectTrusted: trust.decided,
          cache: definitionCache,
        });
        if (trust.problem !== undefined) {
          return { ...result, warnings: [{ file: projectAgentsDir, reason: trust.problem }, ...result.warnings] };
        }
        const undecided = trusted && !trust.decided && (await hasDefinitionFiles(projectAgentsDir, ctx.cwd));
        return undecided ? { ...result, undecidedProjectAgentsDir: projectAgentsDir } : result;
      });
      discoveries = discovered.catch(() => {});
      return discovered;
    }

    /** For a context pi trusts. A failed lookup counts as no decision and is reported as `problem`. */
    async function readTrustDecision(ctx: ExtensionContext): Promise<{ decided: boolean; problem?: string }> {
      try {
        const facts = (await deps.projectTrustFacts?.(ctx)) ?? NO_TRUST_DECISION;
        return { decided: projectTrustDecided({ ...facts, trusted: true }) };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return {
          decided: false,
          problem: `project definitions were not loaded, as the trust decision could not be read: ${reason}`,
        };
      }
    }

    function reportUndecidedTrust(gen: Generation, projectAgentsDir: string): void {
      if (!gen.valid || gen.trustNoticeShown) return;
      gen.trustNoticeShown = true;
      const message =
        `Agent definitions in ${singleLine(projectAgentsDir)} were not loaded: no saved decision trusts this project. ` +
        'To load them, save one with /trust and run /agents reload, or start pi with --approve.';
      deliverWarning(message, gen.ctx.hasUI ? (text) => notice(gen, text, 'warning') : undefined);
    }

    function refreshDefinitions(gen: Generation, reread: boolean): Promise<void> {
      if (!gen.valid) return Promise.resolve();
      const ready = loadDefinitions(gen.ctx, reread).then((result) => {
        gen.definitions = result.definitions;
        gen.definitionWarnings = result.warnings;
        gen.definitionNotices = result.notices;
        if (result.undecidedProjectAgentsDir !== undefined) reportUndecidedTrust(gen, result.undecidedProjectAgentsDir);
      });
      gen.definitionsReady = ready.catch(() => {});
      return ready;
    }

    function registerTools(gen: Generation): void {
      const tools = createSubagentTools({
        registry: gen.registry,
        definitions: () => gen.definitions,
        settings: () => gen.settings,
        foregroundOnly: () => gen.valid && isForegroundOnly(gen.ctx),
      });
      pi.registerTool(afterDefinitionsReady(gen, tools.agent));
      pi.registerTool(afterDefinitionsReady(gen, tools.sendMessage));
      pi.registerTool(tools.taskStop);
    }

    /** A call during a reload resolves its agent type against the reloaded definitions. */
    function afterDefinitionsReady<T extends { execute: (...args: never[]) => Promise<unknown> }>(gen: Generation, tool: T): T {
      const execute = tool.execute;
      return {
        ...tool,
        execute: async (...args: Parameters<T['execute']>) => {
          // A reload started while waiting replaces the readiness promise; wait until no newer one appeared.
          let ready: Promise<void>;
          do {
            ready = gen.definitionsReady;
            await ready;
          } while (gen.valid && ready !== gen.definitionsReady);
          return execute(...args);
        },
      };
    }

    /** Rebuilds the tools so the Agent guidance lists the current definitions, keeping the user's active-tool selection. */
    function reregisterTools(gen: Generation): void {
      if (!gen.valid) return;
      const active = pi.getActiveTools();
      registerTools(gen);
      pi.setActiveTools(active);
    }

    const shortcutHint = (gen: Generation) => (gen.settings.shortcut ? `${keyLabel(gen.settings.shortcut)} agents` : undefined);
    /** The footer's hint: its rows are reached with the navigate key, and with the panel key when none is bound. */
    const footerHint = (gen: Generation) =>
      gen.settings.navigateShortcut ? `${keyLabel(gen.settings.navigateShortcut)} agents` : shortcutHint(gen);

    /** The open keyboard selection over the footer's run rows. */
    let selection: { gen: Generation; component: FooterSelection } | undefined;

    /** The footer drawing the runs in place of the widget; set while its component is mounted. */
    let host: AgentRowsHost | undefined;
    const hostFor = (gen: Generation) => (gen.ctx.mode === 'tui' ? host : undefined);

    pi.events.on(AGENT_ROWS_HOST, (data) => {
      host = isAgentRowsHost(data) ? data : undefined;
      const gen = current;
      if (!gen?.valid) return;
      if (host) publishSource(gen);
      refreshWidget(gen);
    });

    function publishSource(gen: Generation): void {
      const source: AgentRowsSource = {
        rows(at, theme) {
          // Read only the generation's own state: the footer may call this after the session ended.
          const live = gen.valid ? gen.widget.live : undefined;
          if (!live) return { rows: [], hidden: 0 };
          const selectedId = selection?.gen === gen ? selection.component.selectedAgentId : undefined;
          const hint = selectedId === undefined ? footerHint(gen) : FOOTER_SELECTION_HINT;
          return selectionRows(live.selection(), { now: at, hint, theme, selectedId });
        },
      };
      pi.events.emit(AGENT_ROWS_SOURCE, source);
    }

    function hideWidget(gen: Generation): void {
      const { widget } = gen;
      if (!widget.shown) return;
      widget.shown = false;
      widget.lastLines = undefined;
      widget.tui = undefined;
      gen.ctx.ui.setWidget(AGENTS_WIDGET_KEY, undefined);
    }

    function stopWidgetTimer(widget: WidgetState): void {
      if (widget.timer) clearInterval(widget.timer);
      widget.timer = undefined;
    }

    function refreshWidget(gen: Generation): void {
      if (!gen.valid || !gen.ctx.hasUI || (gen.ctx.mode !== 'tui' && gen.ctx.mode !== 'rpc')) return;
      const { widget } = gen;
      const live = widget.live;
      if (!live) return;
      if (selection?.gen === gen) selection.component.sync();
      const runs = live.runs();
      const footer = hostFor(gen);
      if (runs.length === 0) {
        stopWidgetTimer(widget);
        hideWidget(gen);
        footer?.requestRender();
        return;
      }
      if (!widget.timer) {
        widget.timer = setInterval(() => refreshWidget(gen), WIDGET_REFRESH_MS);
        widget.timer.unref?.();
      }
      if (footer) {
        hideWidget(gen);
        footer.requestRender();
        return;
      }
      if (gen.ctx.mode === 'rpc') {
        const lines = widgetLines(runs, { now: now() });
        if (lines === undefined) return;
        const joined = lines.join('\n');
        if (widget.shown && widget.lastLines === joined) return;
        widget.shown = true;
        widget.lastLines = joined;
        gen.ctx.ui.setWidget(AGENTS_WIDGET_KEY, lines, { placement: 'belowEditor' });
      } else if (gen.ctx.mode === 'tui' && !widget.shown) {
        widget.shown = true;
        gen.ctx.ui.setWidget(
          AGENTS_WIDGET_KEY,
          (tui, theme) => {
            widget.tui = tui;
            return createAgentsWidget({ registry: { list: () => live.runs() }, now, hint: shortcutHint(gen), theme });
          },
          { placement: 'belowEditor' },
        );
      } else {
        widget.tui?.requestRender();
      }
    }

    function startWidget(gen: Generation): void {
      if (!gen.ctx.hasUI) return;
      gen.widget.live = createLiveRuns({ registry: gen.registry, now, onChange: () => refreshWidget(gen) });
      publishSource(gen);
      refreshWidget(gen);
    }

    /** Clears the widget while the generation is still valid, then stops refreshing it. */
    function endWidget(gen: Generation): void {
      const { widget } = gen;
      widget.live?.dispose();
      widget.live = undefined;
      stopWidgetTimer(widget);
      if (gen.valid && widget.shown) gen.ctx.ui.setWidget(AGENTS_WIDGET_KEY, undefined);
      widget.shown = false;
      widget.tui = undefined;
    }

    /** Persists `interrupted` while the generation is still valid, then invalidates it and stops every child. */
    function endGeneration(gen: Generation): Promise<void> {
      if (selection?.gen === gen) selection = undefined;
      endWidget(gen);
      const stopped = gen.registry.shutdown();
      gen.valid = false;
      gen.dialogs.abort();
      if (current === gen) current = undefined;
      const { ephemeralPromptDir } = gen;
      if (ephemeralPromptDir) void stopped.then(() => removeEphemeralPromptDir(ephemeralPromptDir));
      return stopped;
    }

    /** Runs in the background, as the file system has no deadline; the exit handler removes a directory left behind. */
    async function removeEphemeralPromptDir(promptDir: EphemeralPromptDir): Promise<void> {
      // A failed creation, such as a pre-existing path, leaves nothing of this session to remove.
      if (
        !promptDir.created ||
        !(await promptDir.created.then(
          () => true,
          () => false,
        ))
      )
        return;
      try {
        if (deps.removeEphemeralPromptDir) {
          await deps.removeEphemeralPromptDir(promptDir.path);
        } else {
          if (promptDir.identity === undefined) return;
          // Not recursive: a prompt file a closing run has not removed yet keeps the directory for the exit handler.
          await removeIfOwned(promptDir.path, promptDir.identity);
        }
        disownAtExit(promptDir.path);
      } catch {}
    }

    function notice(gen: Generation, message: string, type: 'info' | 'warning' | 'error' = 'info'): void {
      if (gen.valid && gen.ctx.hasUI) gen.ctx.ui.notify(message, type);
    }

    /** pi resets custom components only with its own UI, so components of an ended generation are disposed here. */
    function disposeAtTeardown(gen: Generation, component: { dispose(): void }): () => void {
      const { signal } = gen.dialogs;
      const dispose = () => component.dispose();
      signal.addEventListener('abort', dispose, { once: true });
      return () => signal.removeEventListener('abort', dispose);
    }

    type CustomFactoryArgs = Parameters<Parameters<ExtensionContext['ui']['custom']>[0]>;
    type OverlayFactory<T, C> = (
      tui: CustomFactoryArgs[0],
      theme: CustomFactoryArgs[1],
      keybindings: CustomFactoryArgs[2],
      finish: (result: T | undefined) => void,
    ) => C;

    /**
     * Shows a component through `ctx.ui.custom`; pi disposes it when it finishes, and this when the generation ends.
     * A component that throws is closed with an error notice rather than left to end the pi process.
     */
    function showComponent<T, C extends Component & { dispose(): void }>(
      gen: Generation,
      label: string,
      create: OverlayFactory<T, C>,
      options?: Parameters<ExtensionContext['ui']['custom']>[1],
    ): Promise<T | undefined> {
      return gen.ctx.ui.custom<T | undefined>((tui, theme, keybindings, done) => {
        let closed = false;
        const close = (result: T | undefined) => {
          if (closed) return;
          closed = true;
          release();
          done(result);
        };
        const contained = containFailures(create(tui, theme, keybindings, close), {
          onFailure: (error) => {
            // Closing re-enters the TUI, which is mid-render or mid-input here. Queued before the notice so a
            // throwing notify cannot prevent it; a generation that ended meanwhile has already torn the overlay down.
            queueMicrotask(() => {
              if (gen.valid) close(undefined);
            });
            notice(gen, `Closed the ${label} after an error: ${error instanceof Error ? error.message : String(error)}`, 'error');
          },
          // pi's UI reset disposes the component without settling `done`, so disposal itself closes the overlay.
          onDispose: () => {
            closed = true;
            release();
          },
        });
        const release = disposeAtTeardown(gen, contained);
        return contained;
      }, options);
    }
    async function openViewer(gen: Generation, agentId: string): Promise<ViewerResult | undefined> {
      const { parseSessionEntries, buildSessionContext } = await import('@earendil-works/pi-coding-agent');
      if (!gen.valid) return undefined;
      const cwd = gen.ctx.cwd;
      return showComponent<ViewerResult, ReturnType<typeof createTranscriptViewer>>(
        gen,
        'transcript viewer',
        (tui, theme, keybindings, finish) =>
          createTranscriptViewer({
            registry: gen.registry,
            agentId,
            tui,
            theme,
            keybindings,
            cwd,
            openedFromPanel: true,
            now,
            signal: gen.dialogs.signal,
            session: { parseSessionEntries, buildSessionContext },
            sessionDir: gen.sessionDir,
            done: finish,
          }),
        VIEWER_OVERLAY_OPTIONS,
      );
    }

    /** The panel, and the viewer opened from it, until the user closes the panel. */
    async function openPanel(gen: Generation): Promise<void> {
      if (!gen.valid) return;
      if (gen.ctx.mode !== 'tui') {
        notice(gen, 'The agents panel needs the interactive UI. Use /agents list or /agents stop <id|all>.', 'warning');
        return;
      }
      let selectedAgentId: string | undefined;
      while (gen.valid) {
        const result = await showComponent<PanelResult, ReturnType<typeof createAgentsPanel>>(
          gen,
          'agents panel',
          (tui, theme, keybindings, finish) =>
            createAgentsPanel({
              registry: gen.registry,
              tui,
              theme,
              keybindings,
              now,
              selectedAgentId,
              signal: gen.dialogs.signal,
              done: finish,
            }),
        );
        if (!gen.valid || result?.action !== 'open') return;
        const viewed = await openViewer(gen, result.agentId);
        if (!gen.valid || !viewed?.backToPanel) return;
        selectedAgentId = viewed.agentId;
      }
    }

    /** The selection over the footer's run rows, and the viewer opened from it, until the user returns to the prompt. */
    async function openSelection(gen: Generation): Promise<void> {
      let selectedAgentId: string | undefined;
      while (gen.valid && hostFor(gen) && gen.widget.live?.selection().runs.length) {
        let opened: FooterSelection | undefined;
        let result: FooterSelectionResult | undefined;
        try {
          result = await showComponent<FooterSelectionResult, FooterSelection>(
            gen,
            'agent selection',
            (_tui, _theme, keybindings, finish) => {
              const component = createFooterSelection({
                // Without a footer nothing draws the selection, so it ends rather than act on rows the user cannot see.
                runs: () => (hostFor(gen) ? (gen.widget.live?.selection().runs ?? []) : []),
                registry: gen.registry,
                keybindings,
                selectedAgentId,
                onChange: () => hostFor(gen)?.requestRender(),
                done: finish,
              });
              opened = component;
              selection = { gen, component };
              hostFor(gen)?.requestRender();
              return component;
            },
            // The component draws no line: the overlay only takes the focus, so the prompt stays on screen.
            { overlay: true },
          );
        } finally {
          if (opened && selection?.component === opened) selection = undefined;
        }
        if (!gen.valid) return;
        hostFor(gen)?.requestRender();
        if (result?.action !== 'open') return;
        const viewed = await openViewer(gen, result.agentId);
        selectedAgentId = viewed?.agentId ?? result.agentId;
      }
    }

    /** The navigate key: the footer's rows when a footer draws them, otherwise the panel, which lists the runs itself. */
    function navigate(gen: Generation): Promise<void> | void {
      if (!gen.valid) return;
      if (!hostFor(gen)) return openPanel(gen);
      if (!gen.widget.live?.selection().runs.length) {
        return notice(gen, 'No running or recent subagents to select; /agents lists every run.');
      }
      return openSelection(gen);
    }

    function listDefinitions(gen: Generation): string {
      const lines = ['Agent definitions:'];
      for (const definition of gen.definitions) {
        const where = definition.filePath ? `${definition.source}, ${definition.filePath}` : definition.source;
        lines.push(`  ${definition.name} (${singleLine(where)}): ${singleLine(definition.description)}`);
      }
      if (gen.definitionWarnings.length > 0) {
        lines.push('Invalid definition files:');
        for (const warning of gen.definitionWarnings) lines.push(`  ${singleLine(warning.file)}: ${singleLine(warning.reason)}`);
      }
      if (gen.definitionNotices.length > 0) {
        lines.push('Definition warnings:');
        for (const entry of gen.definitionNotices) lines.push(`  ${singleLine(entry.file)}: ${singleLine(entry.reason)}`);
      }
      return lines.join('\n');
    }

    async function stopRuns(gen: Generation, target: string | undefined): Promise<void> {
      if (!target) return notice(gen, AGENTS_USAGE, 'warning');
      if (target === 'all') {
        const active = gen.registry.list().filter(isActive);
        await Promise.all(active.map((run) => gen.registry.stop(run.agentId)));
        return notice(gen, `Stopped ${active.length} ${active.length === 1 ? 'agent' : 'agents'}.`);
      }
      const run = gen.registry.get(target);
      if (!run) return notice(gen, `No agent with id "${target}" in this session.`, 'error');
      if (!isActive(run)) return notice(gen, `Agent ${target} has already ended (${run.state}).`);
      const state = await gen.registry.stop(target);
      notice(gen, `Agent ${target} ${state}.`);
    }

    async function agentsCommand(args: string): Promise<void> {
      const gen = current;
      if (!gen) return;
      const [subcommand, ...rest] = args
        .trim()
        .split(/\s+/)
        .filter((part) => part !== '');
      if (subcommand === undefined) return openPanel(gen);
      if (subcommand === 'list' && rest.length === 0) return notice(gen, listDefinitions(gen));
      if (subcommand === 'reload' && rest.length === 0) {
        if (!gen.settings.enabled) return notice(gen, 'Subagents are disabled (subagents.enabled is false); no definitions were loaded.');
        await refreshDefinitions(gen, true);
        if (!gen.valid) return;
        reregisterTools(gen);
        const invalid = gen.definitionWarnings.length;
        const warned = gen.definitionNotices.length;
        return notice(
          gen,
          `Reloaded ${gen.definitions.length} agent definitions` +
            (invalid > 0 ? `; ${invalid} invalid files` : '') +
            (warned > 0 ? `; ${warned} definition warnings` : '') +
            '.',
          invalid + warned > 0 ? 'warning' : 'info',
        );
      }
      if (subcommand === 'stop' && rest.length <= 1) return stopRuns(gen, rest[0]);
      notice(gen, AGENTS_USAGE, 'warning');
    }

    function registerShortcuts(gen: Generation): void {
      const keys: Array<[string | null, string]> = [
        [gen.settings.shortcut, 'Open the agents panel'],
        [gen.settings.navigateShortcut, 'Select a subagent run in the footer'],
      ];
      for (const [key, description] of keys) {
        if (!key || registeredShortcuts.has(key)) continue;
        registeredShortcuts.add(key);
        // pi has no way to unregister a shortcut, so a key that is no longer configured stays bound and does nothing,
        // and a key does what the current settings give it, whatever it was first registered for.
        pi.registerShortcut(key as Parameters<ExtensionAPI['registerShortcut']>[0], {
          description,
          handler: () => {
            if (current?.settings.navigateShortcut === key) return navigate(current);
            if (current?.settings.shortcut === key) return openPanel(current);
          },
        });
      }
    }

    function disableTools(): void {
      const active = pi.getActiveTools();
      const kept = active.filter((name) => !TOOL_NAMES.has(name));
      if (kept.length !== active.length) pi.setActiveTools(kept);
    }

    function reportProblems(gen: Generation, settingsProblems: readonly string[]): void {
      for (const problem of settingsProblems) notice(gen, singleLine(problem), 'warning');
      for (const warning of gen.definitionWarnings) {
        notice(gen, `Invalid agent definition ${singleLine(warning.file)}: ${singleLine(warning.reason)}`, 'warning');
      }
      for (const definitionNotice of gen.definitionNotices) {
        notice(
          gen,
          `Agent definition ${singleLine(definitionNotice.file)} loaded with a warning: ${singleLine(definitionNotice.reason)}`,
          'warning',
        );
      }
    }

    async function confirmStopRuns(): Promise<{ cancel: true } | undefined> {
      const gen = current;
      if (!gen?.valid || !gen.ctx.hasUI) return undefined;
      const active = gen.registry.list().filter(isActive).length;
      if (active === 0) return undefined;
      const running = active === 1 ? '1 subagent is running' : `${active} subagents are running`;
      const confirmed = await gen.ctx.ui.confirm('Stop subagents?', `${running} and will be stopped.`, {
        signal: gen.dialogs.signal,
      });
      return confirmed && gen.valid ? undefined : { cancel: true };
    }

    pi.registerMessageRenderer(NOTIFICATION_TYPE, renderNotificationMessage);
    pi.registerCommand('agents', {
      description: 'Show subagent runs; list, reload, or stop <id|all>',
      handler: (args) => agentsCommand(args),
    });

    pi.on('session_start', async (event, ctx) => {
      if (current) endGeneration(current).catch(() => {});
      const { settings, problems } = readSettings(pi.getSettings());
      const gen = startGeneration(ctx, settings);
      current = gen;
      gen.registry.restore(ctx.sessionManager.getEntries());
      if (settings.enabled) await refreshDefinitions(gen, event.reason === 'reload');
      if (!gen.valid) return;
      registerTools(gen);
      if (!settings.enabled) disableTools();
      registerShortcuts(gen);
      reportProblems(gen, problems);
      startWidget(gen);
    });

    pi.on('session_before_switch', confirmStopRuns);
    pi.on('session_before_fork', confirmStopRuns);

    pi.on('session_shutdown', async () => {
      if (!current) return;
      await endGeneration(current);
    });
  };
}

export default async function subagents(pi: ExtensionAPI): Promise<void> {
  if (process.env[SUBAGENT_DEPTH_ENV]) return;
  // pi has already loaded its own package, so loading it at call time cannot mix versions of this package's files.
  const piPackage = await import('@earendil-works/pi-coding-agent');
  const agentDir = piPackage.getAgentDir();
  const argv = process.argv.slice(2);
  createSubagentsExtension({
    env: process.env,
    argv,
    piExecutable: resolvePiExecutable(),
    spawn: nodeSpawn as SpawnFunction,
    agentDir,
    configDirName: piPackage.CONFIG_DIR_NAME,
    projectTrustFacts: (ctx) => gatherProjectTrustFacts({ agentDir, cwd: ctx.cwd, argv }),
  })(pi);
}
