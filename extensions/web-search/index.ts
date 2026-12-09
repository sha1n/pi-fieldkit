import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { MAX_SETTING_KEY_CHARS, readConfig, type WebSearchConfig } from './config.ts';
import { cutLine, MAX_REMOTE_DETAIL_CHARS, notifyText, Redactor, WebSearchError } from './errors.ts';
import { type Details, formatResult, MAX_ANSWER_BYTES, MAX_SOURCES, MAX_SOURCES_BYTES, toDetails } from './format.ts';
import type { SearchRequest } from './request.ts';
import { type RoutedResult, routedSearch, selectRoute } from './route.ts';
import { toUsage } from './usage.ts';

const TOOL = 'WebSearch';
const PROVIDER = 'openai';
/** The longest part of the query the progress update shows, in UTF-16 code units. */
const MAX_PROGRESS_QUERY_CHARS = 200;
const SMOKE_QUERY = 'What is the latest stable release of Node.js? Answer in one sentence.';

/** Every notification goes through here: error messages and the test answer carry remote text. */
function notify(ctx: ExtensionContext, message: string, level: 'info' | 'warning' | 'error', redactor?: Redactor): void {
  ctx.ui.notify(notifyText(message, redactor), level);
}

function redactDetails(details: Details, redactor: Redactor): Details {
  const clean = (text: string) => redactor.text(text);
  return {
    ...details,
    model: clean(details.model),
    queries: details.queries.map(clean),
    sources: details.sources.map(clean),
    citations: details.citations.map((c) => ({ title: clean(c.title), url: clean(c.url) })),
  };
}

/** One search's result and the redactor for its credential, which every text WebSearch emits passes through last. */
interface Search extends RoutedResult {
  redactor: Redactor;
}

export default function (pi: ExtensionAPI) {
  function config(): WebSearchConfig {
    return readConfig(pi.getSettings());
  }

  function setActive(on: boolean) {
    const others = pi.getActiveTools().filter((name) => name !== TOOL);
    pi.setActiveTools(on ? [...others, TOOL] : others);
  }

  function report(error: unknown, ctx: ExtensionContext): never {
    if (error instanceof WebSearchError && error.loud) notify(ctx, error.message, 'error');
    throw error;
  }

  /** Runs one search; a {@link WebSearchError} it throws has the credential redacted. */
  async function search(req: SearchRequest, ctx: ExtensionContext, signal?: AbortSignal): Promise<Search> {
    let redactor = new Redactor('');
    try {
      const routed = await routedSearch(req, ctx, config(), signal, (credential) => {
        redactor = new Redactor(credential);
      });
      return { ...routed, redactor };
    } catch (error) {
      throw error instanceof WebSearchError ? error.redacted(redactor) : error;
    }
  }

  pi.registerTool({
    name: TOOL,
    label: 'Web Search',
    annotations: { readOnlyHint: true, openWorldHint: true },
    description:
      'Runs a hosted web search; the search model reads result pages itself. ' +
      'Domain filters include subdomains; set allowed_domains or blocked_domains, not both. ' +
      `The answer is capped at ${MAX_ANSWER_BYTES / 1024} KiB and the sources at ${MAX_SOURCES_BYTES / 1024} KiB / ${MAX_SOURCES} entries. ` +
      `Text a remote service returns in an error is cut to ${MAX_REMOTE_DETAIL_CHARS} characters, ` +
      `the query in the progress update to ${MAX_PROGRESS_QUERY_CHARS} and an unknown setting name to ${MAX_SETTING_KEY_CHARS}.`,
    promptSnippet: 'Search the web and get a short answer with its sources',
    promptGuidelines: [
      'Use WebSearch for facts that may be newer than your training data or need a source, and cite the URLs it returns.',
      'Ask one question per WebSearch call; make separate calls for unrelated questions.',
    ],
    parameters: Type.Object({
      query: Type.String({ description: 'A self-contained question in natural language, with the needed context' }),
      allowed_domains: Type.Optional(
        Type.Array(Type.String(), { description: 'Search only these domains, e.g. ["nodejs.org"]', maxItems: 100 }),
      ),
      blocked_domains: Type.Optional(Type.Array(Type.String(), { description: 'Never search these domains', maxItems: 100 })),
    }),

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const started = Date.now();
      onUpdate?.({
        content: [{ type: 'text', text: `Searching: ${cutLine(params.query, MAX_PROGRESS_QUERY_CHARS)}` }],
        details: undefined,
      });
      try {
        const { result, rates, redactor } = await search(
          { query: params.query, allowedDomains: params.allowed_domains, blockedDomains: params.blocked_domains },
          ctx,
          signal,
        );
        return {
          content: [{ type: 'text', text: redactor.text(formatResult(result)) }],
          details: redactDetails(toDetails(result, Date.now() - started), redactor),
          ...(result.tokens && { usage: toUsage(result.tokens, rates) }),
        };
      } catch (error) {
        report(error, ctx);
      }
    },
  });

  pi.on('session_start', (_event, ctx) => {
    try {
      if (!config().enabled) setActive(false);
    } catch (error) {
      if (error instanceof WebSearchError) notify(ctx, error.message, 'error');
    }
  });

  pi.registerCommand('websearch', {
    description: 'WebSearch tool: /websearch on | off | status | test',
    getArgumentCompletions: (prefix) =>
      ['on', 'off', 'status', 'test'].filter((v) => v.startsWith(prefix)).map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      const action = args.trim() || 'status';
      if (action === 'on' || action === 'off') {
        setActive(action === 'on');
        notify(ctx, `WebSearch is ${action} for this session.`, 'info');
        return;
      }
      if (action === 'status') {
        let settings: string;
        let c: WebSearchConfig | undefined;
        try {
          c = config();
          settings = `enabled in settings: ${c.enabled}, model: ${c.model}, effort: ${c.effort}, contextSize: ${c.contextSize}, timeoutSeconds: ${c.timeoutSeconds}, provider: ${c.provider}`;
        } catch (error) {
          settings = String((error as Error).message);
        }
        let route = '';
        let auth: Awaited<ReturnType<typeof ctx.modelRegistry.getProviderAuth>>;
        try {
          if (c) {
            const r = await selectRoute(ctx, c, { query: SMOKE_QUERY, allowedDomains: [], blockedDomains: [] });
            route = ` route: ${r.name} (${r.name === 'openai' ? c.model : r.modelId}).`;
          }
          auth = await ctx.modelRegistry.getProviderAuth(PROVIDER);
        } catch {
          // The lookup error may quote a credential or carry control characters; it stays out of the UI.
          notify(ctx, 'WebSearch status is unavailable: the credential lookup failed.', 'error');
          return;
        }
        const active = pi.getActiveTools().includes(TOOL);
        notify(
          ctx,
          `WebSearch is ${active ? 'on' : 'off'} in this session. ${settings}.${route} OpenAI credential: ${auth?.auth.apiKey ? (auth.source ?? 'present') : 'missing (run /login)'}.`,
          'info',
        );
        return;
      }
      if (action === 'test') {
        const started = Date.now();
        try {
          const { result, redactor } = await search({ query: SMOKE_QUERY }, ctx);
          const seconds = ((Date.now() - started) / 1000).toFixed(1);
          notify(
            ctx,
            `WebSearch works: ${result.model}, ${seconds}s, ${result.sources.length} sources. ${result.answer.split('\n')[0]}`,
            'info',
            redactor,
          );
        } catch (error) {
          notify(ctx, error instanceof Error ? error.message : String(error), 'error');
        }
        return;
      }
      notify(ctx, 'Usage: /websearch on | off | status | test', 'warning');
    },
  });
}
