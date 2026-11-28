/**
 * Outbound HTTP for user-supplied URLs.
 *
 * @carnaby/safe-fetch is the guard: https:// on port 443 to public addresses only, unless the caller passes the
 * operator's ALLOW_PRIVATE_HOSTS (util/private-hosts.ts) for a dashboard that may use it (DashboardService decides).
 * It checks every resolved address inside the socket's DNS lookup, follows redirects by hand and re-checks them,
 * attaches credentials per hop and caps time and size. This module keeps patchbay's side: the English texts users
 * and agents see (`toHttpError`), which failures are lasting, the JSON limits, and a synchronous URL check for
 * save-time answers. Connector hosts are fixed in code and use `fetchJson` directly.
 */

import { isIP } from 'node:net';
import {
  type CredentialProvider,
  type DnsResolver,
  isPrivateAddress,
  SafeFetchError,
  safeFetch,
} from '@carnaby/safe-fetch';
import { isSecretError, sanitize } from '@carnaby/vault';
import { CREDENTIAL_ERRORS } from '@patchbay/core';
import { HttpError, lastingError } from './errors.ts';
import { jsonShapeProblem, MAX_JSON_DEPTH } from './json-shape.ts';
import { type PrivateHosts, urlPort } from './private-hosts.ts';
import { USER_AGENT } from './version.ts';

export { isPrivateAddress } from '@carnaby/safe-fetch';

const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 10_000;

/** What the guard tells the user. The http and port texts name the setting, so a self-hoster knows what to change. */
export const URL_MESSAGES = {
  httpOff:
    'Only https:// URLs are allowed. Plain http:// works only on a self-hosted Patchbay, for hosts its operator lists in ALLOW_PRIVATE_HOSTS.',
  portOff:
    'Only the default HTTPS port is allowed. Other ports work only on a self-hosted Patchbay, for hosts its operator lists in ALLOW_PRIVATE_HOSTS.',
  privateOff: 'URLs pointing to private or local networks are not allowed',
  notListed: (host: string) =>
    `${host} is not covered by this server's ALLOW_PRIVATE_HOSTS. Private addresses, plain http:// and ports other than 443 work only for the hosts listed there.`,
  downgrade: 'The address redirected from https:// to http://, so the request was stopped.',
  postRedirect:
    'The API answered the POST with a redirect to another address; Patchbay does not resend the body. Use the final address.',
} as const;

/**
 * The package reports a bad `Location` and an https:// to http:// redirect with one code and no field that tells them
 * apart, and its message texts are never matched, so both get this sentence.
 */
const REDIRECT_REFUSED =
  'The address redirected to an address Patchbay does not follow (an invalid address, or from https:// to http://), so the request was stopped.';

const sizeLabel = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${bytes / 1024 / 1024} MB` : `${Math.round(bytes / 1024)} KB`;

/**
 * The checks the package runs on a URL before any connection, mirrored: the package does not export its own. Used
 * only for early save-time answers (DashboardService); the fetch stays the boundary, and a drift test runs the same
 * URLs through both. Returns the parsed URL, or the refusal the fetch would throw on its first hop.
 */
function urlRefusal(raw: string, privateHosts: PrivateHosts | null): URL | SafeFetchError {
  // Only an invalid_url keeps its message (the package's text, word for word); `toHttpError` words the others.
  const refuse = (
    code: 'invalid_url' | 'plain_http_not_allowed' | 'port_not_allowed' | 'blocked_address',
    message: string,
    host?: string,
  ) =>
    new SafeFetchError(
      code,
      message,
      host === undefined ? { hop: 0, phase: 'url' } : { hop: 0, phase: 'url', host },
    );
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return refuse('invalid_url', 'Invalid URL');
  }
  const plain = url.protocol === 'http:';
  if (url.protocol !== 'https:' && !plain) return refuse('invalid_url', 'Only https:// URLs are allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // Before the credentials check, so a public instance answers every plain http:// URL the same way.
  if (!privateHosts && plain) return refuse('plain_http_not_allowed', 'plain http', host);
  if (url.username || url.password) return refuse('invalid_url', 'URLs with credentials are not allowed');
  const port = urlPort(url);
  const otherPort = port !== 443;
  const literal = isIP(host) !== 0;
  if (!privateHosts) {
    if (otherPort) return refuse('port_not_allowed', 'port', host);
    if (literal && isPrivateAddress(host)) return refuse('blocked_address', 'blocked', host);
    return url;
  }
  if (literal) {
    if (privateHosts.listsHost(host, port)) return url;
    if (isPrivateAddress(host)) return refuse('blocked_address', 'blocked', host);
    if (plain) return refuse('plain_http_not_allowed', 'plain http', host);
    if (otherPort) return refuse('port_not_allowed', 'port', host);
    return url;
  }
  // A name is decided by the DNS lookup, except the port of a `name:port` entry, which the lookup cannot see.
  const ports = privateHosts.namePorts(host);
  if (ports !== null && ports !== 'any' && !ports.includes(port))
    return refuse('port_not_allowed', 'port', host);
  return url;
}

/**
 * The URL-level rules of the fetch, synchronously, for early answers at save time. Throws the lasting HttpError the
 * fetch would throw for the address as written; a name is only refused when it can never load (the DNS answer
 * decides the rest).
 */
export function checkUrl(raw: string, privateHosts: PrivateHosts | null = null): URL {
  const checked = urlRefusal(raw, privateHosts);
  if (checked instanceof URL) return checked;
  throw toHttpError(checked, {
    privateHosts: privateHosts !== null,
    method: 'GET',
    maxBytes: MAX_BYTES,
    hop: 0,
    credentials: [],
  });
}

/** What `toHttpError` knows about the request beyond the error itself. */
export interface FailureContext {
  /** Whether the operator's list was passed: the refusals then say the host is not covered by it. */
  privateHosts: boolean;
  /** From the layer's own call: the package's `redirect_rejected` does not say why. */
  method: 'GET' | 'POST';
  maxBytes: number;
  /** The last hop that passed the URL checks, counted in `beforeHop`: a provider error carries no hop. */
  hop: number;
  credentials: readonly Credential[];
}

/**
 * A failed request as the HttpError users and agents see. Lasting only for what an edit, a secret or a setting must
 * fix: a URL refusal on the address as written, or a credential that cannot be used. Never a message, target or
 * cause of the original error (they can describe the request); `SecretBindingError` embeds the full target URL.
 */
export function toHttpError(e: unknown, ctx: FailureContext): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof SafeFetchError) {
    const lasting = e.hop === 0 && e.phase === 'url';
    const refuse = (message: string) => new HttpError(400, message, undefined, { lasting });
    const notListed = URL_MESSAGES.notListed(e.host ?? '');
    switch (e.code) {
      case 'invalid_url':
        // The package's three texts are patchbay's own ("Invalid URL", https only, credentials).
        return refuse(e.message);
      case 'plain_http_not_allowed':
        return refuse(ctx.privateHosts ? notListed : URL_MESSAGES.httpOff);
      case 'port_not_allowed':
        return refuse(ctx.privateHosts ? notListed : URL_MESSAGES.portOff);
      case 'blocked_address':
        return refuse(ctx.privateHosts ? notListed : URL_MESSAGES.privateOff);
      case 'redirect_rejected':
        return new HttpError(502, ctx.method === 'POST' ? URL_MESSAGES.postRedirect : REDIRECT_REFUSED);
      case 'too_many_redirects':
        return new HttpError(502, 'Too many redirects');
      case 'too_large':
        return new HttpError(502, `Response larger than ${sizeLabel(ctx.maxBytes)}`);
      case 'timeout':
        return new HttpError(502, 'Request timed out');
      case 'connect_failed':
        return new HttpError(502, 'Request failed: could not connect');
      default:
        return new HttpError(502, 'Request failed');
    }
  }
  // By code, as the package recommends: a second copy of its classes would fail `instanceof`.
  if (isSecretError(e)) {
    switch (e.code) {
      case 'SECRET_BINDING_MISMATCH': {
        // The first hop is the address the user wrote: lasting. Later hops are the upstream's choice: transient.
        if (ctx.hop === 0) return lastingError(400, CREDENTIAL_ERRORS.bound);
        const label = ctx.credentials.find((c) => c.id === e.ref)?.label;
        return new HttpError(
          502,
          label
            ? `The API redirected to another address. Credentials are only sent to ${label}, so the request was stopped.`
            : 'The API redirected to another address that its credentials are not bound to, so the request was stopped.',
        );
      }
      case 'SECRET_UNREADABLE':
        return lastingError(403, CREDENTIAL_ERRORS.undecryptable);
      case 'SECRET_NOT_FOUND':
        return lastingError(403, CREDENTIAL_ERRORS.unavailable);
      case 'SECRETS_DISABLED':
        return lastingError(403, CREDENTIAL_ERRORS.off);
    }
  }
  return new HttpError(502, 'Request failed');
}

async function readCapped(res: Response, limit: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > limit) throw new HttpError(502, `Response larger than ${sizeLabel(limit)}`);
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new HttpError(502, `Response larger than ${sizeLabel(limit)}`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface FetchJsonOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
}

/** Fetches JSON from a trusted, hard-coded host (connectors). */
export async function fetchJson<T = unknown>(url: string, options: FetchJsonOptions = {}): Promise<T> {
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': USER_AGENT, ...options.headers },
    signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
  }).catch((e: unknown) => {
    throw new HttpError(502, `Upstream request failed: ${e instanceof Error ? e.message : String(e)}`);
  });
  if (!res.ok) throw new HttpError(502, `Upstream responded ${res.status} ${res.statusText}`);
  const text = await readCapped(res, options.maxBytes ?? MAX_BYTES);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(502, 'Upstream did not return valid JSON');
  }
}

/**
 * A secret for one request, as a provider the package calls on every hop: it checks the hop against the secret's
 * binding and returns the value only for a hop inside it. `label` names the binding in redirect messages.
 */
export interface Credential {
  id: string;
  revision: number;
  label: string;
  provider: CredentialProvider;
}

export interface SafeFetchOptions {
  /** Attached only to hops whose URL matches every credential's binding. */
  credentials?: Credential[];
  /**
   * The operator's ALLOW_PRIVATE_HOSTS, passed only for a dashboard that may use it (DashboardService decides).
   * Absent or null: public addresses over https:// on port 443 only, whatever the server is configured with.
   */
  privateHosts?: PrivateHosts | null;
  /**
   * POST sends `body` as JSON (no body when absent). A POST is never redirected: following would resend the body to
   * another address (307, 308) or silently turn it into a GET (301 to 303), so a redirect answer is an error.
   */
  method?: 'GET' | 'POST';
  body?: unknown;
  redirects?: number;
  /** A smaller body limit than the default 5 MB, for documents that are small by nature. */
  maxBytes?: number;
  /** A shorter limit than the default 10 s, for the whole request: every redirect hop and the body. */
  timeoutMs?: number;
  /** JSON values the response may hold (default: no limit beyond its size); counted before it is parsed. */
  maxValues?: number;
  /** This module's own tests only: fake DNS answers. Services, config and request input never set it. */
  dnsResolver?: DnsResolver;
}

export interface FetchedText {
  text: string;
  /** The media type without parameters, lowercased ("application/rss+xml"); "" when the server sent none. */
  contentType: string;
  /** The address the body came from, after redirects: relative links in it resolve against this. */
  url: string;
}

interface Outbound {
  init: RequestInit;
  method: 'GET' | 'POST';
  credentials: readonly Credential[];
  privateHosts: PrivateHosts | null;
  maxBytes: number;
  redirects?: number | undefined;
  timeoutMs?: number | undefined;
  dnsResolver?: DnsResolver | undefined;
}

/** One request through the guard: the 2xx body as text, or an HttpError whose message is sanitized. */
async function fetchText(raw: string, request: Outbound): Promise<FetchedText> {
  let hops = 0;
  let finalUrl = raw;
  try {
    const response = await safeFetch(raw, request.init, {
      privateHosts: request.privateHosts,
      credentials: request.credentials.map((c) => c.provider),
      // Called once per hop, before its credentials: the copy never carries a query secret.
      beforeHop: async (url) => {
        hops += 1;
        finalUrl = url.href;
      },
      maxBytes: request.maxBytes,
      userAgent: USER_AGENT,
      ...(request.redirects !== undefined ? { maxRedirects: request.redirects } : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.dnsResolver ? { dnsResolver: request.dnsResolver } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new HttpError(502, `Upstream responded ${response.status}`);
    }
    const text = await response.text();
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    return { text, contentType, url: finalUrl };
  } catch (e) {
    const err = toHttpError(e, {
      privateHosts: request.privateHosts !== null,
      method: request.method,
      maxBytes: request.maxBytes,
      hop: Math.max(0, hops - 1),
      credentials: request.credentials,
    });
    // The last guard: patchbay no longer holds the values, the vault remembers every one it handed out.
    throw new HttpError(err.status, sanitize(err.message), undefined, { lasting: err.lasting });
  }
}

function parseJson(text: string, maxValues = Number.POSITIVE_INFINITY): unknown {
  // Parsed on this thread, so the one shape whose cost is not bounded by its size in bytes is refused first.
  const problem = jsonShapeProblem(text, { maxDepth: MAX_JSON_DEPTH, maxValues });
  if (problem?.kind === 'depth')
    throw new HttpError(502, `The response nests deeper than ${MAX_JSON_DEPTH} levels`);
  if (problem) throw new HttpError(502, `The response holds more than ${problem.limit} values`);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(502, 'Response is not valid JSON');
  }
}

/**
 * Fetches JSON from an untrusted, user-supplied URL with SSRF protection, optionally with credentials. Echoes of a
 * credential in the body are redacted by the package before the body reaches this module.
 */
export async function safeFetchJson(raw: string, options: SafeFetchOptions = {}): Promise<unknown> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { accept: 'application/json' };
  // Only a body gets a content type: an empty POST and a GET are sent exactly as before.
  const body = method === 'POST' && options.body !== undefined ? JSON.stringify(options.body) : undefined;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const { text } = await fetchText(raw, {
    init: { method, headers, ...(body !== undefined ? { body } : {}) },
    method,
    credentials: options.credentials ?? [],
    privateHosts: options.privateHosts ?? null,
    maxBytes: options.maxBytes ?? MAX_BYTES,
    redirects: options.redirects,
    timeoutMs: options.timeoutMs,
    dnsResolver: options.dnsResolver,
  });
  return parseJson(text, options.maxValues);
}

/**
 * Fetches text (feeds, the HTML page that announces a feed) from an untrusted, user-supplied URL, with the same SSRF
 * protection, limits and redirect checks as JSON. Never with credentials; private hosts only when passed.
 */
export async function safeFetchText(
  raw: string,
  options: {
    accept: string;
    privateHosts?: PrivateHosts | null;
    timeoutMs?: number;
    dnsResolver?: DnsResolver;
  },
): Promise<FetchedText> {
  return fetchText(raw, {
    init: { method: 'GET', headers: { accept: options.accept } },
    method: 'GET',
    credentials: [],
    privateHosts: options.privateHosts ?? null,
    maxBytes: MAX_BYTES,
    timeoutMs: options.timeoutMs,
    dnsResolver: options.dnsResolver,
  });
}
