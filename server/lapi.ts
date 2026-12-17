import fs from 'node:fs';
import os from 'node:os';
import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { DEFAULT_MANUAL_DECISION_SCENARIO, MANUAL_DECISION_MESSAGE_PREFIX, type LapiStatus } from '../shared/contracts';
import type { CrowdsecAuthConfig } from './auth';

export type LapiRequestInit = RequestInit & {
  dispatcher?: Dispatcher;
};

export type FetchLike = (input: string | URL | Request, init?: LapiRequestInit) => Promise<Response>;

export interface FetchLapiOptions {
  method?: string;
  body?: unknown;
  timeout?: number;
  headers?: Record<string, string>;
}

export interface FetchLapiResult<TData = unknown> {
  data: TData;
  status: number;
  headers: Headers;
}

export interface LapiClientOptions {
  crowdsecUrl: string;
  auth: CrowdsecAuthConfig;
  simulationsEnabled?: boolean;
  lookbackPeriod: string;
  requestTimeoutMs?: number;
  version: string;
  machineInfo?: MachineInfo;
  fetchImpl?: FetchLike;
  tls?: {
    caFile?: string;
    certFile?: string;
    keyFile?: string;
  };
}

export interface LapiAllowlistItem {
  value?: string;
  description?: string;
  created_at?: string;
  expiration?: string;
}

export interface LapiAllowlist {
  allowlist_id?: string;
  name?: string;
  description?: string;
  created_at?: string;
  updated_at?: string;
  console_managed?: boolean;
  items?: LapiAllowlistItem[] | null;
}

/** The ID of an alert record from LAPI, or null when the record has none that can identify it. */
function getLapiAlertId(alert: unknown): string | null {
  if (typeof alert !== 'object' || alert === null || !('id' in alert)) return null;
  const { id } = alert as { id: unknown };
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0 ? String(id) : null;
  if (typeof id === 'string') return id.trim() !== '' && id.trim() !== '0' ? id : null;
  return null;
}

export interface FetchAlertsFilters {
  origin?: string;
  scenario?: string;
  includeCapi?: boolean;
  singleScopeOnly?: boolean;
  /** Fail unless every scoped request succeeds and every alert record carries an ID. */
  requireAllScopes?: boolean;
  /**
   * Only alerts that still carry an active decision, regardless of their age.
   * No `since` boundary is sent; `relativeWindow.endMs` or `until` still bounds
   * the newest alert.
   */
  hasActiveDecision?: boolean;
  /**
   * Only alerts whose source value is exactly this IP or range (LAPI `value=`,
   * an exact match on the alert's source value). Sent as one unscoped request
   * so that a failure is thrown instead of returning a partial list.
   */
  value?: string;
  relativeWindow?: {
    /** Ignored when `hasActiveDecision` is set. */
    startMs: number;
    endMs: number;
    paddingMs: number;
  };
}

function formatRelativeDuration(milliseconds: number, round: 'up' | 'down'): string {
  const seconds = round === 'up'
    ? Math.ceil(Math.max(0, milliseconds) / 1_000)
    : Math.floor(Math.max(0, milliseconds) / 1_000);
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  return `${hours}h${minutes}m${seconds % 60}s`;
}

interface MachineInfo {
  os: {
    name: string;
    family?: string;
    version: string;
  };
}

function parseOsReleaseValue(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function parseOsRelease(content: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separatorIndex = trimmed.indexOf('=');
    if (separatorIndex <= 0) continue;
    const key = trimmed.slice(0, separatorIndex);
    const value = parseOsReleaseValue(trimmed.slice(separatorIndex + 1));
    if (value) {
      values[key] = value;
    }
  }
  return values;
}

function detectMachineInfo(): MachineInfo {
  let osName: string = os.platform();
  let osFamily: string = os.type();
  let osVersion: string = os.release();

  try {
    const release = parseOsRelease(fs.readFileSync('/etc/os-release', 'utf8'));
    osName = release.ID || release.NAME || osName;
    osFamily = release.ID_LIKE || release.ID || osFamily;
    osVersion = release.VERSION_ID || release.VERSION || osVersion;
  } catch {
    // Fall back to Node's platform details when distro metadata is unavailable.
  }

  if (fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')) {
    osName = `${osName} (docker)`;
  }

  return {
    os: {
      name: osName,
      family: osFamily,
      version: osVersion,
    },
  };
}

/**
 * Error text for the server log. undici reports every connection failure as
 * "fetch failed" and keeps the reason, such as a refused connection or an
 * untrusted certificate, in `cause`. The reason can name internal hosts and
 * ports, so it is not part of the LAPI status that the API returns.
 */
export function describeConnectionError(error: unknown): string {
  if (!(error instanceof Error)) return String((error as { message?: unknown } | null)?.message ?? error ?? '');
  const { cause } = error;
  if (!(cause instanceof Error)) return error.message;
  // A host with several addresses fails with an AggregateError without a message of its own.
  const reason = cause.message
    || (cause instanceof AggregateError ? cause.errors.map((entry) => entry?.message).filter(Boolean).join('; ') : '');
  const { code } = cause as NodeJS.ErrnoException;
  const detail = code && !reason.includes(code) ? [code, reason].filter(Boolean).join(': ') : reason;
  return detail ? `${error.message} (${detail})` : error.message;
}

export class LapiClient {
  private readonly crowdsecUrl: string;
  private readonly auth: CrowdsecAuthConfig;
  private readonly simulationsEnabled: boolean;
  private readonly version: string;
  private readonly machineInfo: MachineInfo;
  private readonly startupTimestamp: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly dispatcher?: Dispatcher;

  public readonly lookbackPeriod: string;
  private requestToken: string | null = null;
  private loginPromise: Promise<boolean> | null = null;
  private decisionDeletions = 0;
  private readonly lapiStatus: LapiStatus = {
    isConnected: false,
    lastCheck: null,
    lastError: null,
    offline_since: null,
  };

  constructor(options: LapiClientOptions) {
    this.crowdsecUrl = options.crowdsecUrl;
    this.auth = options.auth;
    this.simulationsEnabled = options.simulationsEnabled ?? false;
    this.lookbackPeriod = options.lookbackPeriod;
    this.version = options.version;
    this.machineInfo = options.machineInfo || detectMachineInfo();
    this.startupTimestamp = Math.floor(Date.now() / 1_000);
    this.requestTimeoutMs = options.requestTimeoutMs || 30_000;
    this.fetchImpl = options.fetchImpl || ((input, init) =>
      undiciFetch(
        input as Parameters<typeof undiciFetch>[0],
        init as Parameters<typeof undiciFetch>[1],
      ) as unknown as Promise<Response>);
    const tls = options.tls;
    const certFile = tls?.certFile || (this.auth.mode === 'mtls' ? this.auth.certPath : undefined);
    const keyFile = tls?.keyFile || (this.auth.mode === 'mtls' ? this.auth.keyPath : undefined);
    const caFile = tls?.caFile || (this.auth.mode === 'mtls' ? this.auth.caCertPath : undefined);
    this.dispatcher = certFile || keyFile || caFile
      ? new Agent({
          connect: {
            ...(keyFile ? { key: fs.readFileSync(keyFile) } : {}),
            ...(certFile ? { cert: fs.readFileSync(certFile) } : {}),
            ...(caFile ? { ca: fs.readFileSync(caFile) } : {}),
          },
        })
      : undefined;
  }

  updateStatus(isConnected: boolean, error: { message?: string } | null = null): void {
    const now = new Date().toISOString();
    if (isConnected) {
      this.lapiStatus.offline_since = null;
    } else if (!this.lapiStatus.offline_since) {
      this.lapiStatus.offline_since = now;
    }
    this.lapiStatus.isConnected = isConnected;
    this.lapiStatus.lastCheck = now;
    this.lapiStatus.lastError = error?.message || null;
  }

  getStatus(): LapiStatus {
    return { ...this.lapiStatus };
  }

  hasAuthConfig(): boolean {
    return this.auth.mode !== 'none';
  }

  hasToken(): boolean {
    return Boolean(this.requestToken);
  }

  clearToken(): void {
    this.requestToken = null;
  }

  async fetchLapi<TData = unknown>(endpoint: string, options: FetchLapiOptions = {}, isRetry = false): Promise<FetchLapiResult<TData>> {
    const controller = new AbortController();
    const timeout = options.timeout ?? this.requestTimeoutMs;
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    const url = `${this.crowdsecUrl}${endpoint}`;
    const isLoginRequest = endpoint.includes('/watchers/login');
    const headers: Record<string, string> = {
      'User-Agent': `crowdsec-web-ui/${this.version || '0.0.0'}`,
      Connection: 'close',
      'Content-Type': 'application/json',
      ...options.headers,
    };

    if (this.requestToken && !isLoginRequest) {
      headers.Authorization = `Bearer ${this.requestToken}`;
    }

    try {
      const response = await this.fetchImpl(url, {
        method: options.method || 'GET',
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
        ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
      });

      if (response.status === 401 && !isRetry && !isLoginRequest) {
        const success = await this.login();
        if (success) {
          return this.fetchLapi<TData>(endpoint, options, true);
        }

        const error = new Error('HTTP 401: Re-authentication failed') as Error & { status?: number };
        error.status = 401;
        throw error;
      }

      const contentType = response.headers.get('content-type');
      const data = contentType?.includes('application/json')
        ? (await response.json()) as TData
        : (await response.text()) as TData;

      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}: ${response.statusText}`) as Error & {
          status?: number;
          response?: { data: TData; status: number; headers: Headers };
        };
        error.status = response.status;
        error.response = { data, status: response.status, headers: response.headers };
        throw error;
      }

      return { data, status: response.status, headers: response.headers };
    } catch (error: any) {
      if (controller.signal.aborted || error?.name === 'AbortError') {
        const timeoutError = new Error('Request timeout') as Error & { code?: string };
        timeoutError.code = 'ETIMEDOUT';
        throw timeoutError;
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async login(context = 'general'): Promise<boolean> {
    const contextLabel = context ? ` (${context})` : '';

    if (this.loginPromise) {
      return this.loginPromise;
    }

    this.loginPromise = (async () => {
      if (this.auth.mode === 'none') {
        console.error(`Authentication failed${contextLabel}: CrowdSec LAPI authentication is not configured.`);
        this.updateStatus(false, { message: 'Authentication not configured' });
        return false;
      }

      try {
        const body: Record<string, unknown> = {
          scenarios: [DEFAULT_MANUAL_DECISION_SCENARIO],
        };
        if (this.auth.mode === 'password') {
          body.machine_id = this.auth.user;
          body.password = this.auth.password;
        }

        const response = await this.fetchLapi<{ code?: number; token?: string }>('/v1/watchers/login', {
          method: 'POST',
          body,
        });

        if (response.data?.token) {
          this.requestToken = response.data.token;
          this.updateStatus(true);
          return true;
        }

        console.error(`Authentication failed${contextLabel}: login response did not contain a token.`);
        this.updateStatus(false, { message: 'Login response invalid' });
        return false;
      } catch (error: any) {
        this.requestToken = null;
        console.error(`Authentication failed${contextLabel}: ${describeConnectionError(error)}`);
        this.updateStatus(false, error);
        return false;
      } finally {
        this.loginPromise = null;
      }
    })();

    return this.loginPromise;
  }

  async heartbeat(): Promise<void> {
    try {
      await this.fetchLapi('/v1/heartbeat');
      this.updateStatus(true);
    } catch (error: any) {
      this.updateStatus(false, error);
      throw error;
    }
  }

  async sendUsageMetrics(): Promise<void> {
    const payload = {
      log_processors: [
        {
          version: this.version || '0.0.0',
          os: this.machineInfo.os,
          utc_startup_timestamp: this.startupTimestamp,
          metrics: [],
          feature_flags: [],
          datasources: {},
          hub_items: {},
        },
      ],
    };

    await this.fetchLapi('/v1/usage-metrics', {
      method: 'POST',
      body: payload,
    });
  }

  async fetchAlerts(
    since: string | null = null,
    until: string | null = null,
    filters: FetchAlertsFilters = {},
  ): Promise<unknown[]> {
    const sinceParam = since || this.lookbackPeriod;
    const normalizedOrigin = filters.origin?.trim();
    const isCapiOrigin = normalizedOrigin?.toUpperCase() === 'CAPI';
    const isListsOrigin = normalizedOrigin === 'lists';
    const includeCapi = filters.includeCapi ?? isCapiOrigin;
    const buildParams = (scope?: 'ip' | 'range'): URLSearchParams => {
      const relativeNow = Date.now();
      const relativeWindow = filters.relativeWindow;
      const resolvedSince = relativeWindow
        ? formatRelativeDuration(relativeNow - relativeWindow.startMs + relativeWindow.paddingMs, 'up')
        : sinceParam;
      const resolvedUntil = relativeWindow
        ? formatRelativeDuration(relativeNow - relativeWindow.endMs - relativeWindow.paddingMs, 'down')
        : until;
      const params = new URLSearchParams();
      if (filters.hasActiveDecision) params.append('has_active_decision', 'true');
      else params.append('since', resolvedSince);
      params.append('limit', '0');
      if (resolvedUntil) params.append('until', resolvedUntil);
      // LAPI only excludes simulated alerts when `simulated=false` is sent
      // explicitly; without the parameter it returns them as well. This
      // contradicts the comment on `handleSimulatedFilter` in CrowdSec's
      // pkg/database/alertfilter.go (checked against v1.8.2), which says a
      // missing parameter also excludes them, so it seems to be a bug in
      // CrowdSec or in its documentation. `cscli` sends `simulated=false`
      // itself. Do not drop the explicit value, and keep filtering simulated
      // records locally: LAPI only checks the alert-level flag.
      params.append('simulated', String(this.simulationsEnabled));
      if (filters.origin) params.append('origin', filters.origin);
      if (filters.scenario) params.append('scenario', filters.scenario);
      if (filters.value) params.append('value', filters.value);
      params.append('include_capi', String(includeCapi));
      if (scope) params.append('scope', scope);
      return params;
    };

    // A value filter already narrows the result to one source, so the scoped
    // requests would only repeat it and could each fail on their own.
    const singleScopeOnly = filters.singleScopeOnly ?? (isCapiOrigin || isListsOrigin || Boolean(filters.value));
    const scopes: Array<'ip' | 'range' | undefined> = singleScopeOnly
      ? [undefined]
      : [undefined, 'ip', 'range'];
    const merged = new Map<string, unknown>();
    let successfulScopes = 0;
    let lastError: Error | null = null;
    for (const scope of scopes) {
      const scopeLabel = scope || 'unscoped';
      try {
        const response = await this.fetchLapi<unknown>(`/v1/alerts?${buildParams(scope).toString()}`);
        // LAPI answers an empty list with null. Anything else that is not a list,
        // such as a proxy's sign-in page, is a failure rather than "no alerts".
        if (response.data !== null && !Array.isArray(response.data)) {
          throw new Error('LAPI returned an invalid alert list');
        }
        const resultSet: unknown[] = response.data ?? [];
        const scopeAlerts: Array<[string, unknown]> = [];
        for (const alert of resultSet) {
          const id = getLapiAlertId(alert);
          if (id === null) {
            // A complete list is used to prune the cache or to decide what to
            // delete, so a record it cannot place makes the list incomplete.
            if (filters.requireAllScopes) throw new Error('LAPI returned an alert without a valid ID');
            continue;
          }
          scopeAlerts.push([id, alert]);
        }
        successfulScopes += 1;
        for (const [id, alert] of scopeAlerts) merged.set(id, alert);
      } catch (error: any) {
        lastError = error instanceof Error ? error : new Error(String(error));
        console.error(`Failed to fetch ${scopeLabel} alerts: ${describeConnectionError(error)}`);
      }
    }

    if (successfulScopes === 0) {
      throw lastError || new Error('Failed to fetch alerts');
    }

    if (filters.requireAllScopes && successfulScopes !== scopes.length) {
      throw lastError || new Error('Failed to fetch all alert scopes');
    }

    return Array.from(merged.values());
  }

  async getAlertById(alertId: string | number): Promise<unknown> {
    const response = await this.fetchLapi(`/v1/alerts/${alertId}`);
    return response.data;
  }

  async addDecision(
    ip: string,
    type: string,
    duration: string,
    reason = MANUAL_DECISION_MESSAGE_PREFIX,
    scenario = DEFAULT_MANUAL_DECISION_SCENARIO,
  ): Promise<unknown> {
    return this.addDecisions([ip], type, duration, reason, scenario);
  }

  /** Sends one manual alert per value, like `cscli decisions add`, in a single request. */
  async addDecisions(
    values: string[],
    type: string,
    duration: string,
    reason = MANUAL_DECISION_MESSAGE_PREFIX,
    scenario = DEFAULT_MANUAL_DECISION_SCENARIO,
  ): Promise<unknown> {
    const now = new Date().toISOString();
    const payload = values.map((ip) => {
      // Like `cscli decisions add --range`, a CIDR value is sent with the range scope.
      const scope = ip.includes('/') ? 'range' : 'ip';
      return {
        scenario,
        campaign_name: scenario,
        message: `${MANUAL_DECISION_MESSAGE_PREFIX}: ${reason}`,
        events_count: 1,
        start_at: now,
        stop_at: now,
        capacity: 0,
        leakspeed: '0',
        simulated: false,
        events: [],
        scenario_hash: '',
        scenario_version: '',
        source: {
          scope,
          value: ip,
          ...(scope === 'range' ? { range: ip } : {}),
        },
        decisions: [
          {
            type,
            duration,
            value: ip,
            origin: 'cscli',
            scenario,
            scope,
          },
        ],
      };
    });

    const response = await this.fetchLapi('/v1/alerts', {
      method: 'POST',
      body: payload,
    });

    return response.data;
  }

  async fetchAllowlists(): Promise<LapiAllowlist[]> {
    const response = await this.fetchLapi<LapiAllowlist[] | null>('/v1/allowlists?with_content=true');
    return Array.isArray(response.data) ? response.data : [];
  }

  async checkAllowlist(value: string): Promise<{ allowlisted: boolean; reason?: string }> {
    // LAPI routes on the raw path, so an escaped CIDR slash stays inside the parameter.
    const response = await this.fetchLapi<{ allowlisted?: boolean; reason?: string }>(
      `/v1/allowlists/check/${encodeURIComponent(value)}`,
    );
    const reason = response.data?.reason;
    return {
      allowlisted: response.data?.allowlisted === true,
      ...(typeof reason === 'string' && reason ? { reason } : {}),
    };
  }

  /**
   * Changes whenever a decision deletion is sent and again once it is answered.
   * An alert list requested at one value and used at another may have been read
   * before the deletion, and would then still show the decision as active.
   */
  get decisionDeletionRevision(): number {
    return this.decisionDeletions;
  }

  private async trackDecisionDeletion<T>(request: () => Promise<T>): Promise<T> {
    this.decisionDeletions += 1;
    try {
      return await request();
    } finally {
      // Also after a failure: LAPI may have deleted it although the answer was lost.
      this.decisionDeletions += 1;
    }
  }

  async deleteDecision(decisionId: string | number): Promise<unknown> {
    const response = await this.trackDecisionDeletion(
      () => this.fetchLapi(`/v1/decisions/${decisionId}`, { method: 'DELETE' }),
    );
    return response.data;
  }

  /**
   * Expires every active decision whose value is exactly `value` and returns how
   * many LAPI expired. Unlike `cscli decisions delete --ip`, which sends `ip=`,
   * this does not also expire a range decision that only contains the value.
   */
  async deleteDecisionsByValue(value: string): Promise<number> {
    const params = new URLSearchParams({ value });
    const response = await this.trackDecisionDeletion(
      () => this.fetchLapi<unknown>(`/v1/decisions?${params.toString()}`, { method: 'DELETE' }),
    );
    // Only LAPI's count confirms the expiry; without it, such as from a proxy's
    // sign-in page, the decisions may still be active and must stay cached.
    const nbDeleted = typeof response.data === 'object' && response.data !== null && 'nbDeleted' in response.data
      ? response.data.nbDeleted
      : undefined;
    const count = typeof nbDeleted === 'number' || (typeof nbDeleted === 'string' && /^\d+$/.test(nbDeleted.trim()))
      ? Number(nbDeleted)
      : Number.NaN;
    if (!Number.isInteger(count) || count < 0) throw new Error('LAPI returned an invalid decision deletion count');
    return count;
  }

  async deleteAlert(alertId: string | number): Promise<unknown> {
    const response = await this.fetchLapi(`/v1/alerts/${alertId}`, { method: 'DELETE' });
    return response.data;
  }
}
