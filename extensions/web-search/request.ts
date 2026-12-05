import { WebSearchError } from './errors.ts';
import type { Tokens } from './usage.ts';

export interface SearchRequest {
  query: string;
  allowedDomains?: string[];
  blockedDomains?: string[];
}

/** A validated request: a non-empty trimmed query and normalized domains, at most one filter list non-empty. */
export interface NormalizedRequest {
  query: string;
  allowedDomains: string[];
  blockedDomains: string[];
}

export interface Citation {
  title: string;
  url: string;
}

export interface SearchResult {
  answer: string;
  citations: Citation[];
  /** Every URL the search consulted, in the order it consulted them. */
  sources: string[];
  queries: string[];
  model: string;
  usage?: { input: number; output: number };
  /** The provider's token counts in pi's classes; present whenever `usage` is, and also when the provider reports counters without the input `usage` needs. */
  tokens?: Tokens;
}

/** The system instructions every route sends to its search model. */
export const INSTRUCTIONS =
  'You are a web search tool for a coding agent. Search the web for the request and answer it concisely and factually. ' +
  'Prefer primary sources such as official documentation, specifications, source repositories and release notes. ' +
  'Cite the source of every claim inline. Say so plainly when the search does not answer the request.';

function domain(value: string): string {
  return value
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/[/?#].*$/, '')
    .toLowerCase();
}

function domains(values: string[] | undefined, field: string): string[] {
  return (values ?? []).map((value) => {
    const normalized = domain(value);
    if (!normalized) throw new WebSearchError('input', `${field} entry ${JSON.stringify(value)} has no domain.`);
    return normalized;
  });
}

/** Validates and normalizes a request; every failure is an `input` {@link WebSearchError}. */
export function normalizeRequest(req: SearchRequest): NormalizedRequest {
  const query = req.query.trim();
  if (!query) throw new WebSearchError('input', 'The query is empty.');
  const allowedDomains = domains(req.allowedDomains, 'allowed_domains');
  const blockedDomains = domains(req.blockedDomains, 'blocked_domains');
  if (allowedDomains.length > 0 && blockedDomains.length > 0) {
    throw new WebSearchError('input', 'Pass either allowed_domains or blocked_domains, not both.');
  }
  return { query, allowedDomains, blockedDomains };
}
