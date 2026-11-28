/**
 * ALLOW_PRIVATE_HOSTS: the hosts on the operator's own network that http and feed sources may reach, also over plain
 * http:// and on any port, or only the port an entry names ("media-app:3000"). Empty (the default) means none, and
 * safe-fetch behaves exactly as on a public instance.
 *
 * @carnaby/safe-fetch parses the list and decides each address; this module keeps patchbay's policy around it: who may
 * use the list and what the startup log says. A name entry trusts that name's DNS answers only into the ordinary LAN
 * ranges, never into link-local or metadata addresses; loopback and every other special range opens only through an
 * address entry that covers it. The lookup cannot see the port, so a caller that checks a URL passes it with
 * `urlPort`.
 */
import type { PrivateHosts } from '@carnaby/safe-fetch';

export {
  canonicalIp,
  METADATA_ADDRESSES,
  type PrivateHosts,
  PrivateHostsError,
  parsePrivateHosts,
} from '@carnaby/safe-fetch';

/** PRIVATE_HOSTS_FOR: whose dashboards may use the list, by the dashboard's owner. */
export type PrivateHostsFor = 'admins' | 'signed-in' | 'everyone';

/** What a user's dashboards may reach, as the MCP reference tells agents. */
export type NetworkAccess =
  | { kind: 'public' }
  | { kind: 'not-yours' }
  | { kind: 'private'; entries: readonly string[] };

/** The port a URL connects to: the one it names, or its scheme's default (the URL parser drops an explicit default). */
export function urlPort(url: URL): number {
  if (url.port !== '') return Number(url.port);
  return url.protocol === 'http:' ? 80 : 443;
}

/**
 * Whether a canonical entry carries a port: "name:port", "1.2.3.4:port" or "[v6]:port". A bare IPv6 address has
 * colons but never brackets, so it does not count.
 */
export const hasPort = (entry: string): boolean =>
  /^[^:]+:\d+$/.test(entry) || /^\[[^\]]+\]:\d+$/.test(entry);

/** Startup log lines: what is open and to whom, and a warning when the setting is wide or does nothing. */
export function privateHostsNotice(
  hosts: PrivateHosts | null,
  mode: PrivateHostsFor,
  instance: { googleSignIn: boolean; admins: number },
): string[] {
  if (!hosts) return [];
  const who = {
    admins: 'dashboards owned by an administrator',
    'signed-in': 'dashboards with an owner',
    everyone: 'every dashboard',
  }[mode];
  // Saying "any port" for a list with a port-restricted entry would tell the operator that entry opens every port.
  const ports = hosts.entries.some(hasPort) ? 'on any port, or only the port an entry names' : 'on any port';
  const lines = [
    `ALLOW_PRIVATE_HOSTS: ${who} may load from ${hosts.entries.join(', ')}, also over http:// and ${ports}`,
  ];
  if (mode !== 'everyone' && !instance.googleSignIn) {
    lines.push(
      `ALLOW_PRIVATE_HOSTS has no effect: PRIVATE_HOSTS_FOR=${mode} needs Google sign-in. On a server only your own network can reach, set PRIVATE_HOSTS_FOR=everyone.`,
    );
  } else if (mode === 'admins' && instance.admins === 0) {
    lines.push('ALLOW_PRIVATE_HOSTS has no effect: PRIVATE_HOSTS_FOR=admins needs ADMIN_EMAILS.');
  }
  if (mode === 'signed-in' && instance.googleSignIn) {
    lines.push(
      'PRIVATE_HOSTS_FOR=signed-in: anyone with a Google account who reaches this server can sign in and read from these hosts.',
    );
  }
  if (mode === 'everyone') {
    lines.push(
      'PRIVATE_HOSTS_FOR=everyone: anyone who reaches this server can read from these hosts. Use it only when nobody outside your network can reach it.',
    );
  }
  return lines;
}
