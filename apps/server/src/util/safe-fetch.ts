/**
 * Outbound HTTP for user-supplied URLs.
 *
 * @carnaby/safe-fetch is the guard: https:// on port 443 to public addresses only, unless the caller passes the
 * operator's ALLOW_PRIVATE_HOSTS (util/private-hosts.ts) for a dashboard that may use it (DashboardService decides).
 * It checks every resolved address inside the socket's DNS lookup, follows redirects by hand and re-checks them,
 * attaches credentials per hop and caps time and size. This module keeps patchbay's side: the English texts users
 * and agents see (`toHttpError`), which failures are lasting, and the JSON limits. Connector hosts are fixed in code
 * and use `fetchJson` directly.
 */

import {
  type CredentialProvider,
  type DnsResolver,
  type HopContext,
  checkUrl as packageCheckUrl,
  SafeFetchError,
  type SafeFetchErrorCode,
  type SafeFetchErrorReason,
  safeFetch,
} from '@carnaby/safe-fetch';
import { isSecretError } from '@carnaby/vault';
import { CREDENTIAL_ERRORS } from '@patchbay/core';
import { redactSentEchoes } from './echo-redaction.ts';
import { HttpError, lastingError } from './errors.ts';
import { jsonShapeProblem, MAX_JSON_DEPTH } from './json-shape.ts';
import type { PrivateHosts } from './private-hosts.ts';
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
  otherPorts: (host: string, ports: readonly number[]) =>
    `${host} is listed in this server's ALLOW_PRIVATE_HOSTS only for port${ports.length > 1 ? 's' : ''} ${ports.join(', ')}, so an address on another port cannot be used.`,
  notListed: (host: string) =>
    `${host} is not covered by this server's ALLOW_PRIVATE_HOSTS. Private addresses, plain http:// and ports other than 443 work only for the hosts listed there.`,
  postRedirect:
    'The API answered the POST with a redirect to another address; Patchbay does not resend the body. Use the final address.',
  badRedirect: 'The API redirected to an address that is not valid, so the request was stopped.',
  downgrade: 'The address redirected from https:// to http://, so the request was stopped.',
  redirectRefused:
    'The API redirected to an address this server does not fetch from, so the request was stopped.',
} as const;

/**
 * Why the package refused a URL (`invalid_url`) or a redirect (`redirect_rejected`). A reason the package adds fails
 * the typecheck here until it has a text.
 */
const REASON_MESSAGES: Record<SafeFetchErrorReason, string> = {
  malformed: 'Invalid URL',
  scheme: 'Only https:// URLs are allowed',
  credentials: 'URLs with credentials are not allowed',
  // Patchbay always passes a URL string, never a Request.
  request_object: 'Invalid URL',
  bad_location: URL_MESSAGES.badRedirect,
  downgrade: URL_MESSAGES.downgrade,
  method: URL_MESSAGES.postRedirect,
};

/**
 * The text of a reason. The table is exhaustive only against the installed package: a later 0.1.x release can add a
 * reason without a new typecheck, which then gets the code's general sentence.
 */
function reasonText(reason: SafeFetchErrorReason | undefined, fallback: string): string {
  return reason !== undefined && Object.hasOwn(REASON_MESSAGES, reason) ? REASON_MESSAGES[reason] : fallback;
}

const sizeLabel = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${bytes / 1024 / 1024} MB` : `${Math.round(bytes / 1024)} KB`;

/**
 * The package's checks on a URL before any connection, for early answers at save time (DashboardService). Throws the
 * lasting HttpError the fetch would throw for the address as written; a name is only refused when it can never load
 * (the DNS answer decides the rest, so the fetch stays the boundary).
 */
export function checkUrl(
  raw: string,
  privateHosts: PrivateHosts | null = null,
  options: { forEditor?: boolean } = {},
): URL {
  const checked = packageCheckUrl(raw, privateHosts);
  if (!checked.ok)
    throw toHttpError(checked.error, {
      privateHosts: privateHosts !== null,
      editorList: options.forEditor ? privateHosts : null,
      maxBytes: MAX_BYTES,
      hop: 0,
      credentials: [],
    });
  return new URL(raw);
}

/** Refusals of a redirect target, and failures to reach one, that would tell the list apart. */
const REDIRECT_TARGET_CODES: ReadonlySet<SafeFetchErrorCode> = new Set([
  'invalid_url',
  'plain_http_not_allowed',
  'port_not_allowed',
  'blocked_address',
  'connect_failed',
  'failed',
]);

/** What `toHttpError` knows about the request beyond the error itself. */
export interface FailureContext {
  /** Whether the operator's list was passed: the refusals then say the host is not covered by it. */
  privateHosts: boolean;
  /**
   * The list, only when the reader may use it (an editor saving, with the owner's rights): a host it names only with
   * other ports is told which. Never at fetch time, whose errors viewers of a public dashboard read too.
   */
  editorList?: PrivateHosts | null;
  maxBytes: number;
  /** The last hop that passed the URL checks, counted in `beforeHop`: a provider error carries no hop. */
  hop: number;
  credentials: readonly Credential[];
}

/**
 * A secret error code this version does not know: the typecheck fails when the vault adds one, and at runtime the
 * dataset is still never fetched without its credential (lasting). `DashboardService.credentialRefusal` uses it too.
 */
export function unknownSecretError(_error: never): HttpError {
  return lastingError(403, CREDENTIAL_ERRORS.unavailable);
}

/** The `default` of the switch below: the typecheck fails when the package adds a code, the runtime stays generic. */
function unknownCode(_code: never): HttpError {
  return new HttpError(502, 'Request failed');
}

/**
 * A failed request as the HttpError users and agents see. Lasting only for what an edit, a secret or a setting must
 * fix: a URL refusal on the address as written, or a credential that cannot be used. Never a message, target or
 * cause of the original error (they can describe the request); `SecretBindingError` embeds the full target URL.
 */
export function toHttpError(e: unknown, ctx: FailureContext): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof SafeFetchError) {
    // After a redirect the address is the upstream's choice and the reader may be any viewer: whether it is refused by
    // the list, by its DNS answer or cannot be reached reads the same, so a redirect cannot probe the list.
    if (e.hop > 0 && REDIRECT_TARGET_CODES.has(e.code))
      return new HttpError(502, URL_MESSAGES.redirectRefused);
    const lasting = e.hop === 0 && e.phase === 'url';
    const refuse = (message: string) => new HttpError(400, message, undefined, { lasting });
    // On a redirect hop the package has already redacted from `host` the values this request sent.
    // Only a refusal of the URL's port itself, not one by its DNS answer, and only for a name the list gives ports
    // (a wildcard covering it opens every port).
    const ports =
      ctx.editorList && e.host && e.code === 'port_not_allowed' && e.phase === 'url'
        ? ctx.editorList.namePorts(e.host)
        : null;
    const notListed = Array.isArray(ports)
      ? URL_MESSAGES.otherPorts(e.host!, ports)
      : URL_MESSAGES.notListed(e.host ?? '');
    switch (e.code) {
      case 'invalid_url':
        return refuse(reasonText(e.reason, REASON_MESSAGES.malformed));
      case 'plain_http_not_allowed':
        return refuse(ctx.privateHosts ? notListed : URL_MESSAGES.httpOff);
      case 'port_not_allowed':
        return refuse(ctx.privateHosts ? notListed : URL_MESSAGES.portOff);
      case 'blocked_address':
        return refuse(ctx.privateHosts ? notListed : URL_MESSAGES.privateOff);
      case 'redirect_rejected':
        return new HttpError(502, reasonText(e.reason, URL_MESSAGES.badRedirect));
      case 'too_many_redirects':
        return new HttpError(502, 'Too many redirects');
      case 'too_large':
        return new HttpError(502, `Response larger than ${sizeLabel(ctx.maxBytes)}`);
      case 'timeout':
        return new HttpError(502, 'Request timed out');
      case 'connect_failed':
        return new HttpError(502, 'Request failed: could not connect');
      case 'aborted':
      case 'connection_lost':
      case 'failed':
        return new HttpError(502, 'Request failed');
      default:
        return unknownCode(e.code);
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
      default:
        return unknownSecretError(e);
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

/** A fetched body with the credential values its request sent, on any hop; never kept beyond the request. */
interface Fetched extends FetchedText {
  sent: readonly string[];
}

interface Outbound {
  init: RequestInit;
  credentials: readonly Credential[];
  privateHosts: PrivateHosts | null;
  maxBytes: number;
  redirects?: number | undefined;
  timeoutMs?: number | undefined;
  dnsResolver?: DnsResolver | undefined;
}

/**
 * One request through the guard: the 2xx body as text, or an HttpError. Its text is patchbay's own plus at most a host
 * name: the host of the address as written, or of a redirect hop, from which the package has removed the values this
 * request sent. Never the vault's process-wide redaction (`sanitize`): it would replace a value another request sent,
 * and so confirm a guess of it to whoever chose the redirect target.
 */
async function fetchText(raw: string, request: Outbound): Promise<Fetched> {
  let hops = 0;
  let finalUrl = raw;
  const sent = new Set<string>();
  try {
    const response = await safeFetch(raw, request.init, {
      privateHosts: request.privateHosts,
      // Each value a provider hands out is attached to its hop, so this request has sent it.
      credentials: request.credentials.map(({ provider }) => async (url: URL, hop: HopContext) => {
        const credential = await provider(url, hop);
        sent.add(credential.value);
        return credential;
      }),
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
    return { text, contentType, url: finalUrl, sent: [...sent] };
  } catch (e) {
    throw toHttpError(e, {
      privateHosts: request.privateHosts !== null,
      maxBytes: request.maxBytes,
      hop: Math.max(0, hops - 1),
      credentials: request.credentials,
    });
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
 * Fetches JSON from an untrusted, user-supplied URL with SSRF protection, optionally with credentials. The package
 * redacts echoes of a credential that its check of the raw body finds; the parsed values are searched again with the
 * values this request sent (`redactSentEchoes`), for spellings that check misses: escaped JSON held in a string, at
 * any level, and a digits-only value as a number in another notation. Under a content type the package does not read
 * as JSON, a raw-body hit is redacted as text instead; where that breaks the JSON the request fails ("not valid
 * JSON"), it never shows the value.
 */
export async function safeFetchJson(raw: string, options: SafeFetchOptions = {}): Promise<unknown> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { accept: 'application/json' };
  // Only a body gets a content type: an empty POST and a GET are sent exactly as before.
  const body = method === 'POST' && options.body !== undefined ? JSON.stringify(options.body) : undefined;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const { text, sent } = await fetchText(raw, {
    init: { method, headers, ...(body !== undefined ? { body } : {}) },
    credentials: options.credentials ?? [],
    privateHosts: options.privateHosts ?? null,
    maxBytes: options.maxBytes ?? MAX_BYTES,
    redirects: options.redirects,
    timeoutMs: options.timeoutMs,
    dnsResolver: options.dnsResolver,
  });
  const parsed = parseJson(text, options.maxValues);
  return redactSentEchoes(parsed, sent);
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
  const { text, contentType, url } = await fetchText(raw, {
    init: { method: 'GET', headers: { accept: options.accept } },
    credentials: [],
    privateHosts: options.privateHosts ?? null,
    maxBytes: MAX_BYTES,
    timeoutMs: options.timeoutMs,
    dnsResolver: options.dnsResolver,
  });
  return { text, contentType, url };
}
