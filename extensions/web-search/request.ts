import { domainToASCII, domainToUnicode } from 'node:url';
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

/** The most entries one domain filter takes; the tool schema advertises the same `maxItems`. */
const MAX_DOMAINS = 100;

/**
 * Characters no accepted entry contains: a query or fragment, the backslash and percent-encoding the URL parser would
 * reinterpret, wildcards, whitespace the parser would drop, and control characters.
 */
const FORBIDDEN = /[\s\u0000-\u001f\u007f-\u009f?#\\%*]/;
/** Userinfo, a port or an IPv6 literal in the host. */
const FORBIDDEN_IN_HOST = /[@:[\]]/;
const URL_FORM = /^https?:\/\/([^/]*)(?:\/.*)?$/is;
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const MAX_NAME_CHARS = 253;

/** `label` is valid, and a punycode label also decodes to Unicode that encodes back to it. */
function validLabel(label: string): boolean {
  if (!LABEL.test(label)) return false;
  if (!label.startsWith('xn--')) return true;
  // domainToASCII passes undecodable punycode through, and domainToUnicode returns it unchanged.
  const unicode = domainToUnicode(label);
  return unicode !== label && domainToASCII(unicode) === label;
}

/** The ASCII hostname `value` names, or undefined when it is not a bare hostname or an http(s) URL of a host and path. */
function hostname(value: string): string | undefined {
  const entry = value.trim();
  const url = URL_FORM.exec(entry);
  const host = url ? url[1] : entry;
  if (FORBIDDEN.test(entry) || FORBIDDEN_IN_HOST.test(host) || (!url && host.includes('/'))) return undefined;
  // UTS #46 mapping: IDN becomes punycode, and ideographic and fullwidth dots and letters become ASCII. An IPv4
  // literal in any notation comes back as dotted decimal, which the numeric last label rejects below.
  let name = domainToASCII(host).toLowerCase();
  if (name.endsWith('.')) name = name.slice(0, -1);
  if (!name || name.length > MAX_NAME_CHARS) return undefined;
  const labels = name.split('.');
  if (!labels.every(validLabel) || /^\d+$/.test(labels[labels.length - 1])) return undefined;
  return name;
}

function domains(values: string[] | undefined, field: string): string[] {
  const entries = values ?? [];
  if (entries.length > MAX_DOMAINS) throw new WebSearchError('input', `${field} has more than ${MAX_DOMAINS} entries.`);
  return entries.map((value, index) => {
    const name = hostname(value);
    if (!name) throw new WebSearchError('input', `${field}[${index}] is not a domain name such as example.com.`);
    return name;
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
