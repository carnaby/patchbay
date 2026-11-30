/**
 * Secrets for HTTP sources: the rules the editor and the server must agree on.
 *
 * A secret is bound to an origin and a path prefix and decides itself how it is sent. The server enforces every
 * rule here at save time and again on every request hop; the editor uses the same functions to explain problems
 * before anything is saved. Nothing in this module ever sees a secret's value except `secretValueIssue`, which
 * validates a value the user is typing and never repeats it in its messages.
 *
 * The rules themselves come from `@carnaby/vault/binding` (no imports, no Node APIs, so it runs in the browser and in
 * pipeline workers too); this module keeps patchbay's names and turns the package's codes into English sentences.
 */

import {
  type BindingInputIssue,
  type HttpBindingMismatch,
  httpBindingMatches,
  type ParamIssue,
  secretParamIssue as packageParamIssue,
  secretValueIssue as packageValueIssue,
  parseHttpBindingUrl,
  SECRET_VALUE_MIN_HTTP,
  SecretBindingInputError,
  type ValueIssue,
} from '@carnaby/vault/binding';
import { type Parameter, parameterRefs } from './parameters.ts';
import type { DashboardDoc, Source } from './schema.ts';

export const SECRET_PLACEMENTS = ['bearer', 'header', 'query'] as const;
export type SecretPlacement = (typeof SECRET_PLACEMENTS)[number];

/** The instance switch (`SECRETS`): who may store and use secrets. */
export type SecretMode = 'off' | 'admins' | 'users';

export const MAX_SECRETS_PER_SOURCE = 3;
export const MAX_SECRETS_PER_USER = 20;
export const SECRET_VALUE_MIN = SECRET_VALUE_MIN_HTTP;
/**
 * Lower than the package's own limit (4096): every response is searched for each value a request sent,
 * and that search slows with the length of the value. API keys and tokens fit easily.
 */
export const SECRET_VALUE_MAX = 2048;

/**
 * Error code of the server's 428 answer: the save would show data fetched with secrets on a public dashboard. The
 * web app asks the user, then repeats the request with `confirmPublicSecrets: true`. Tokens are never asked.
 */
export const CONFIRM_PUBLIC_SECRETS = 'confirm_public_secrets';

/**
 * Messages for datasets whose credentials cannot be used. They reach every viewer of a dashboard, so they stay
 * generic; the owner's editor adds detail from the owner's own secret list.
 */
export const CREDENTIAL_ERRORS = {
  unavailable: 'Credentials for this source are not available.',
  bound: 'Credentials for this source are bound to another address.',
  off: 'Credentials are turned off on this server.',
  undecryptable: 'Credentials could not be decrypted on this server.',
  conflict: 'Credentials for this source conflict with each other.',
} as const;

/** Where a secret may be sent: `URL.origin` plus a path prefix that always ends with "/". */
export interface SecretBinding {
  origin: string;
  pathPrefix: string;
}

/** Public metadata of a saved secret. Never contains the value or anything derived from it. */
export interface SecretInfo extends SecretBinding {
  id: string;
  name: string;
  placement: SecretPlacement;
  /** Header or query parameter name; null for bearer. */
  paramName: string | null;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

export class BindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BindingError';
  }
}

/**
 * Parses the "Only send to" field. The result is what the secret is bound to forever: changing where a value may be
 * sent is the one change that could leak it, so it is not an operation (create a new secret instead).
 *
 * `privateHosts`: the server found that this user may bind secrets to hosts in its ALLOW_PRIVATE_HOSTS, so plain
 * http:// and other ports pass here; the server then checks the host itself (DashboardService.createSecret). The web
 * dialog passes what /api/me says, the server decides.
 */
export function parseBinding(input: string, options: { privateHosts?: boolean } = {}): SecretBinding {
  const local = options.privateHosts === true;
  let binding: SecretBinding;
  try {
    // Which host may take plain http:// is the server's decision (it knows the list), so here every host may.
    binding = parseHttpBindingUrl(input, local ? { allowPlainHttp: () => true } : {});
  } catch (e) {
    if (e instanceof SecretBindingInputError) throw new BindingError(bindingMessage(e.code));
    throw e;
  }
  // The package accepts any https port, but without private hosts data sources may only use the default one (see
  // safe-fetch), so a binding with another port could never be used. `URL.origin` carries only a non-default port.
  if (!local && new URL(binding.origin).port !== '')
    throw new BindingError('Only the default HTTPS port is supported');
  return binding;
}

/**
 * The `default` of the exhaustive switches below. Passing the `never` keeps the typecheck failing when a package
 * release adds a code; at runtime an unknown code is refused, never read as "no issue".
 */
function refuseUnknown(_code: never): string {
  return 'This value cannot be used for a secret.';
}

const HTTPS_ONLY = 'Secrets are only sent to https:// addresses';

const BINDING_MESSAGES: Record<BindingInputIssue, string> = {
  url_invalid: 'Enter a full address, e.g. https://api.example.com/v1/',
  scheme_not_allowed: HTTPS_ONLY,
  plain_http_not_allowed: HTTPS_ONLY,
  credentials_in_url: 'The address must not contain a user name or password',
  query_or_fragment: 'The address must not have a query or fragment',
  path_unsafe:
    'The path must not contain encoded slashes, backslashes, percent signs or semicolons, invalid escapes or look-alike dots and slashes',
  path_too_long: 'The path is too long',
};

/**
 * The sentence for a binding code. The table is exhaustive only against the installed package: a later 0.1.x release
 * can add a code without a new typecheck, which then gets a general refusal instead of an empty message.
 */
function bindingMessage(code: BindingInputIssue): string {
  return Object.hasOwn(BINDING_MESSAGES, code)
    ? BINDING_MESSAGES[code]
    : 'This address cannot be used for a secret.';
}

/** The binding as one string, for messages: "https://api.example.com/v1/". */
export function bindingLabel(binding: SecretBinding): string {
  return `${binding.origin}${binding.pathPrefix}`;
}

/** Why a URL may not carry a secret: another origin, outside the path prefix, an ambiguous path, or a URL that
 * already has the query secret's parameter. */
export type BindingMismatch = HttpBindingMismatch;

/**
 * Whether a request to `url` may carry a secret with this binding. Checked for every request hop, so a redirect
 * cannot take a secret anywhere the user did not allow.
 */
export function bindingMatches(
  binding: SecretBinding & { placement?: SecretPlacement; paramName?: string | null },
  url: string,
): { ok: true } | { ok: false; reason: BindingMismatch } {
  return httpBindingMatches(
    {
      origin: binding.origin,
      pathPrefix: binding.pathPrefix,
      // Only a query placement with a name adds a check (the URL must not already carry that parameter), so a
      // binding given without its placement is compared by origin and path alone, as a header secret is.
      placement: binding.placement ?? 'header',
      paramName: binding.paramName ?? null,
    },
    url,
  );
}

/** A sentence for a mismatch, naming the secret's address (shown to the owner and their agents only). */
export function bindingMismatchMessage(
  secret: SecretBinding & { name: string; paramName?: string | null },
  reason: BindingMismatch,
): string {
  const where = bindingLabel(secret);
  switch (reason) {
    case 'origin':
    case 'path':
      return `Secret "${secret.name}" is only sent to ${where}. Use a URL under that address or pick another secret.`;
    case 'encoding':
      return `Secret "${secret.name}" is only sent to ${where}; paths with encoded slashes, backslashes, percent signs or semicolons, invalid escapes, ";" dot segments or look-alike dots and slashes are refused.`;
    case 'param':
      return `The URL already has a "${secret.paramName}" query parameter, which secret "${secret.name}" adds itself. Remove it from the URL.`;
    default:
      return refuseUnknown(reason);
  }
}

/**
 * Checks the header or query parameter name for a placement; returns a message, or null when valid. The package
 * reserves the headers the HTTP client or the connection owns (Host, Content-Type, Proxy-*, …), Cookie and Sec-*, and
 * Authorization, which belongs to the bearer placement; that one gets a sentence pointing there.
 */
export function secretParamIssue(
  placement: SecretPlacement,
  paramName: string | null | undefined,
): string | null {
  const issue: ParamIssue | null = packageParamIssue(placement, paramName);
  switch (issue) {
    case null:
      return null;
    case 'param_not_allowed':
      return 'A bearer token has no parameter name';
    case 'param_missing':
      return placement === 'header' ? 'Enter the header name' : 'Enter the query parameter name';
    case 'header_name_invalid':
      return "Header names are 1-64 characters of letters, digits and !#$%&'*+.^_`|~-";
    case 'header_reserved':
      return paramName?.toLowerCase() === 'authorization'
        ? 'Use the "Authorization: Bearer" placement for the Authorization header'
        : `The header "${paramName}" cannot carry a secret`;
    case 'query_name_invalid':
      return 'Query parameter names are 1-64 characters of A-Z, a-z, 0-9 and _.~-';
    default:
      return refuseUnknown(issue);
  }
}

/**
 * Validates a secret value (already trimmed). Messages never repeat the value. Values must be printable ASCII in
 * every placement: in a header anything else is rejected by the HTTP client or mangled on the way, and in a query
 * the server's decoding of it is a guess.
 */
export function secretValueIssue(value: string, placement: SecretPlacement): string | null {
  // Patchbay's tighter limit, where the package checks its own: after emptiness, before everything else.
  const issue: ValueIssue | null =
    value.length > SECRET_VALUE_MAX
      ? 'value_too_long'
      : packageValueIssue(value, { kind: 'http', placement });
  switch (issue) {
    case null:
      return null;
    case 'value_empty':
    case 'value_too_short':
      return `The value must be at least ${SECRET_VALUE_MIN} characters`;
    case 'value_too_long':
      return `The value must be at most ${SECRET_VALUE_MAX} characters`;
    case 'value_control_chars':
      return 'The value must not contain control characters or line breaks';
    case 'value_bearer_prefix':
      return 'Paste only the token, without "Bearer"';
    case 'value_not_printable_ascii':
      return 'Values must be plain ASCII characters';
    default:
      return refuseUnknown(issue);
  }
}

/** How a secret is sent, for lists: "Authorization: Bearer", "Header X-API-Key", "Query parameter api_key". */
export function describePlacement(secret: { placement: SecretPlacement; paramName: string | null }): string {
  if (secret.placement === 'bearer') return 'Authorization: Bearer';
  if (secret.placement === 'header') return `Header ${secret.paramName}`;
  return `Query parameter ${secret.paramName}`;
}

/** Two secrets on one source must not write the same header or query parameter. Returns a message or null. */
export function placementConflict(
  secrets: { name: string; placement: SecretPlacement; paramName: string | null }[],
): string | null {
  const seen = new Map<string, string>();
  for (const s of secrets) {
    const slot =
      s.placement === 'query'
        ? `query:${s.paramName?.toLowerCase()}`
        : `header:${s.placement === 'bearer' ? 'authorization' : s.paramName?.toLowerCase()}`;
    const other = seen.get(slot);
    if (other) return `Secrets "${other}" and "${s.name}" would both set ${describePlacement(s)}`;
    seen.set(slot, s.name);
  }
  return null;
}

/** Secret ids a source references (only HTTP sources can). */
export function sourceSecretIds(source: Source): string[] {
  return source.kind === 'http' ? (source.secrets ?? []) : [];
}

/**
 * The filters a source's request sends, sorted and once each: references in the URL and body of an http source, in
 * the parameters of a connector and in the URL of a feed (never in the steps, which run after the fetch). For a
 * secret-backed request, these are what it varies by.
 */
export function sourceParameterIds(source: Source): string[] {
  const ids = parameterRefs({ source, transforms: [] }).map((r) => r.id);
  return [...new Set(ids.filter(Boolean))].sort();
}

const sortedJson = <T>(items: readonly T[]) =>
  [...items].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));

/**
 * The part of a filter's declaration that decides which requests it can make: its type, the option values, whether
 * "All" exists, the default, and the date bounds. Labels, option labels, the "All" text and placeholders are words on
 * screen and send nothing new, and the order of options or presets changes no request. Server (`secretRefChanges`)
 * and editor (`introducedSecretRefs`) compare this, so a relabel never asks for the public confirmation.
 */
export function parameterRequestShape(parameter: Parameter): unknown {
  switch (parameter.type) {
    case 'select':
      return {
        type: parameter.type,
        values: sortedJson((parameter.options ?? []).map((o) => o.value)),
        all: parameter.all !== undefined,
        default: parameter.default,
      };
    case 'text':
      return { type: parameter.type, default: parameter.default };
    case 'dateRange':
      return {
        type: parameter.type,
        presets: sortedJson(parameter.presets),
        custom: parameter.custom,
        min: parameter.min ?? null,
        max: parameter.max ?? null,
        maxDays: parameter.maxDays,
        default: parameter.default,
      };
  }
}

/** The request shapes of these filters in a document, as one string to compare (null for a missing one). */
const declarationsOf = (doc: DashboardDoc, ids: string[]) =>
  JSON.stringify(
    ids.map((id) => {
      const parameter = doc.parameters?.find((p) => p.id === id);
      return parameter ? parameterRequestShape(parameter) : null;
    }),
  );

/** A JSON value with every object's keys sorted: two bodies that differ only in key order are one query. */
const sortedKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, sortedKeys((value as Record<string, unknown>)[k])]),
  );
};

/**
 * What an http request asks besides its URL: the method and the body (key order aside). A GraphQL or SQL query sits
 * in the body, so changing it is as much a new query with the owner's key as changing the URL. Server
 * (`secretRefChanges`) and editor (`introducedSecretRefs`) compare this.
 */
export function httpRequestKey(source: Source): string {
  if (source.kind !== 'http') return '';
  return JSON.stringify([source.method ?? 'GET', sortedKeys(source.body ?? null)]);
}

/** Every secret id a document references, once. */
export function docSecretIds(doc: DashboardDoc): string[] {
  return [...new Set(doc.datasets.flatMap((d) => sourceSecretIds(d.source)))];
}

/**
 * Ids of datasets in `next` that introduce or retarget a secret reference: new datasets with secrets, datasets that
 * gained a secret, and datasets with secrets whose URL, method or body (`httpRequestKey`) changed. Removing a secret, or leaving references alone, is
 * not a change: those are never re-checked, so deleting a secret never blocks unrelated edits. A dataset whose
 * request sends a filter (URL or body) also counts when it starts or stops sending one, or when the request shape
 * (`parameterRequestShape`) of one it sends changes (proposal 0010).
 */
export function secretRefChanges(prev: DashboardDoc, next: DashboardDoc): string[] {
  const before = new Map(prev.datasets.map((d) => [d.id, d.source]));
  return next.datasets.flatMap((d) => {
    const ids = sourceSecretIds(d.source);
    if (ids.length === 0) return [];
    const old = before.get(d.id);
    if (old?.kind !== 'http' || d.source.kind !== 'http' || old.url !== d.source.url) return [d.id];
    const had = new Set(sourceSecretIds(old));
    if (ids.some((id) => !had.has(id))) return [d.id];
    // Another method or body is another query with the owner's key, like another URL.
    if (httpRequestKey(old) !== httpRequestKey(d.source)) return [d.id];
    // Decision 1 of proposal 0010: what viewers may ask for through a filter is sent with the owner's key, so a
    // request that starts or stops sending a filter, or new choices for one it sends, count like re-pointing the
    // secret.
    const sends = sourceParameterIds(d.source);
    if (JSON.stringify(sourceParameterIds(old)) !== JSON.stringify(sends)) return [d.id];
    return declarationsOf(prev, sends) !== declarationsOf(next, sends) ? [d.id] : [];
  });
}

const CREDENTIAL_PARAMS = new Set([
  'key',
  'apikey',
  'token',
  'accesstoken',
  'secret',
  'password',
  'auth',
  'signature',
]);

/** Query parameters of `url` that look like credentials ("api_key", "access-token", …), for a warning. */
export function credentialLikeParams(url: string): string[] {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return [];
  }
  const names = [...new Set(u.searchParams.keys())];
  return names.filter((n) => CREDENTIAL_PARAMS.has(n.toLowerCase().replace(/[-_]/g, '')));
}
