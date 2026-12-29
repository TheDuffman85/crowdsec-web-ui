import dns from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import net from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type OutboundLookup = net.LookupFunction;

export interface NotificationOutboundGuardOptions {
  allowPrivateAddresses: boolean;
}

export interface NotificationOutboundGuard {
  assertHostAllowed(host: string, label: string): Promise<void>;
  assertUrlAllowed(value: string, label: string): Promise<void>;
  // DNS lookup for sockets: the addresses it validates are the ones the socket connects to,
  // so a hostname cannot pass validation and then resolve elsewhere (DNS rebinding).
  lookup: OutboundLookup;
  // fetch whose connections resolve through `lookup`. TLS still verifies the URL's hostname.
  // A `tls: { rejectUnauthorized: false }` init field disables certificate checks.
  fetch: FetchLike;
}

class RestrictedDestinationError extends Error {
  readonly retriable = false;
}

export function createNotificationOutboundGuard(options: NotificationOutboundGuardOptions): NotificationOutboundGuard {
  const lookup: OutboundLookup = (hostname, lookupOptions, callback) => {
    resolveAllowedAddresses(hostname, options.allowPrivateAddresses).then(
      (records) => {
        const family = lookupOptions.family === 4 || lookupOptions.family === 6 ? lookupOptions.family : 0;
        const matching = family ? records.filter((record) => record.family === family) : records;
        if (matching.length === 0) {
          const error = new Error(`Unable to resolve destination host: ${hostname}`) as NodeJS.ErrnoException;
          error.code = 'ENOTFOUND';
          callback(error, []);
          return;
        }
        if (lookupOptions.all) {
          callback(null, matching);
        } else {
          callback(null, matching[0].address, matching[0].family);
        }
      },
      (error: NodeJS.ErrnoException) => callback(error, []),
    );
  };

  const agents = new Map<boolean, Agent>();
  const getAgent = (rejectUnauthorized: boolean) => {
    let agent = agents.get(rejectUnauthorized);
    if (!agent) {
      agent = new Agent({ connect: { lookup, rejectUnauthorized } });
      agents.set(rejectUnauthorized, agent);
    }
    return agent;
  };

  const guardedFetch: FetchLike = async (input, init) => {
    const { tls, ...rest } = (init ?? {}) as RequestInit & { tls?: { rejectUnauthorized?: boolean } };
    try {
      return await undiciFetch(
        input as Parameters<typeof undiciFetch>[0],
        { ...(rest as Parameters<typeof undiciFetch>[1]), dispatcher: getAgent(tls?.rejectUnauthorized !== false) },
      ) as unknown as Response;
    } catch (error) {
      // undici wraps connection failures in a generic "fetch failed"; surface the guard's reason.
      const cause = error instanceof Error ? error.cause : undefined;
      if (cause instanceof RestrictedDestinationError) throw cause;
      throw error;
    }
  };

  return {
    lookup,
    fetch: guardedFetch,
    async assertHostAllowed(host, label) {
      const normalizedHost = host.trim();
      if (!normalizedHost) {
        throw new Error(`${label} must include a hostname`);
      }
      if (options.allowPrivateAddresses) {
        return;
      }

      const addresses = await resolveHostAddresses(normalizedHost);
      for (const address of addresses) {
        const verdict = classifyAddress(address);
        if (verdict === 'public') {
          continue;
        }
        if (verdict === 'private' && options.allowPrivateAddresses) {
          continue;
        }
        throw new Error(`${label} points to a restricted address (${address})`);
      }
    },
    async assertUrlAllowed(value, label) {
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        throw new Error(`${label} must be a valid URL`);
      }
      // URL hostnames keep the brackets around IPv6 literals.
      await this.assertHostAllowed(parsed.hostname.replace(/^\[(.*)\]$/, '$1'), label);
    },
  };
}

async function resolveAllowedAddresses(host: string, allowPrivateAddresses: boolean): Promise<LookupAddress[]> {
  const records = net.isIP(host)
    ? [{ address: host, family: net.isIP(host) }]
    : await dns.lookup(host, { all: true, verbatim: true });
  if (records.length === 0) {
    throw new Error(`Unable to resolve destination host: ${host}`);
  }
  if (!allowPrivateAddresses) {
    for (const record of records) {
      if (classifyAddress(record.address.toLowerCase()) !== 'public') {
        throw new RestrictedDestinationError(`Destination ${host} points to a restricted address (${record.address})`);
      }
    }
  }
  return records;
}

async function resolveHostAddresses(host: string): Promise<string[]> {
  if (host.toLowerCase() === 'localhost') {
    return ['127.0.0.1', '::1'];
  }

  if (net.isIP(host)) {
    return [host.toLowerCase()];
  }

  const records = await dns.lookup(host, { all: true, verbatim: true });
  const addresses = records.map((record) => record.address.toLowerCase());
  if (addresses.length === 0) {
    throw new Error(`Unable to resolve destination host: ${host}`);
  }
  return [...new Set(addresses)];
}

/** Whether an IP address is reachable on the internet, not private, link-local or otherwise reserved. */
export function isPublicAddress(address: string): boolean {
  return classifyAddress(address) === 'public';
}

function classifyAddress(address: string): 'public' | 'private' | 'local' {
  const version = net.isIP(address);
  if (version === 4) {
    return classifyIpv4(address);
  }
  if (version === 6) {
    return classifyIpv6(address);
  }
  return 'local';
}

function classifyIpv4(address: string): 'public' | 'private' | 'local' {
  const octets = address.split('.').map((part) => Number.parseInt(part, 10));
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return 'local';
  }

  const [a, b] = octets;
  if (a === 0 || a === 127) return 'local';
  if (a === 169 && b === 254) return 'local';
  if (a >= 224) return 'local';
  if (a === 100 && b >= 64 && b <= 127) return 'private';
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 198 && (b === 18 || b === 19)) return 'private';
  return 'public';
}

function classifyIpv6(address: string): 'public' | 'private' | 'local' {
  const normalized = address.toLowerCase();
  if (normalized === '::' || normalized === '::1') {
    return 'local';
  }
  if (normalized.startsWith('fe80:')) {
    return 'local';
  }
  if (normalized.startsWith('ff')) {
    return 'local';
  }

  const value = ipv6ToBigInt(normalized);
  if (value === null) {
    return 'local';
  }

  // Ranges that embed an IPv4 address are judged by that address, whichever way it is written.
  const embedded = embeddedIpv4(value);
  if (embedded) {
    return classifyIpv4(embedded);
  }

  if (inIpv6Range(value, 'fc00::', 7)) return 'private';
  if (inIpv6Range(value, 'fd00::', 8)) return 'private';
  if (inIpv6Range(value, 'fe80::', 10)) return 'local';
  return 'public';
}

function embeddedIpv4(value: bigint): string | null {
  const toIpv4 = (bits: bigint) => [24n, 16n, 8n, 0n].map((shift) => Number((bits >> shift) & 0xffn)).join('.');
  if (inIpv6Range(value, '::ffff:0:0', 96)) return toIpv4(value); // IPv4-mapped
  if (inIpv6Range(value, '::', 96)) return toIpv4(value); // IPv4-compatible (deprecated)
  if (inIpv6Range(value, '64:ff9b::', 96)) return toIpv4(value); // NAT64
  if (inIpv6Range(value, '2002::', 16)) return toIpv4((value >> 80n) & 0xffffffffn); // 6to4
  return null;
}

function ipv6ToBigInt(address: string): bigint | null {
  const hasIpv4Suffix = address.includes('.');
  let working = address;

  if (hasIpv4Suffix) {
    const lastColon = address.lastIndexOf(':');
    if (lastColon < 0) {
      return null;
    }
    const ipv4 = address.slice(lastColon + 1);
    const converted = ipv4ToIpv6Tail(ipv4);
    if (!converted) {
      return null;
    }
    working = `${address.slice(0, lastColon)}:${converted}`;
  }

  const parts = working.split('::');
  if (parts.length > 2) {
    return null;
  }

  const head = parts[0]
    ? parts[0].split(':').filter(Boolean)
    : [];
  const tail = parts[1]
    ? parts[1].split(':').filter(Boolean)
    : [];
  const missing = 8 - (head.length + tail.length);
  if (missing < 0) {
    return null;
  }

  const expanded = parts.length === 2
    ? [...head, ...new Array(missing).fill('0'), ...tail]
    : head;
  if (expanded.length !== 8) {
    return null;
  }

  let value = 0n;
  for (const segment of expanded) {
    if (!/^[0-9a-f]{1,4}$/i.test(segment)) {
      return null;
    }
    value = (value << 16n) + BigInt(Number.parseInt(segment, 16));
  }
  return value;
}

function ipv4ToIpv6Tail(address: string): string | null {
  const octets = address.split('.').map((part) => Number.parseInt(part, 10));
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return null;
  }
  return `${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
}

function inIpv6Range(value: bigint, base: string, prefixBits: number): boolean {
  const baseValue = ipv6ToBigInt(base);
  if (baseValue === null) {
    return false;
  }
  const shift = 128n - BigInt(prefixBits);
  return (value >> shift) === (baseValue >> shift);
}
