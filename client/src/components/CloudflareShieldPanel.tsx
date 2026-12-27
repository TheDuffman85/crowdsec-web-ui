import { useCallback, useContext, useEffect, useState } from 'react';
import {
  Cloud,
  Flame,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react';
import type {
  CloudflareAccessMode,
  CloudflareAccessRule,
  CloudflareAccessTarget,
  CloudflareConfigPublic,
  CloudflareSyncResult,
  CloudflareTokenVerifyResult,
  CloudflareWafRule,
  CloudflareZoneSecurityState,
  CloudflareZoneSummary,
} from '../../../shared/cloudflare';
import { apiUrl } from '../lib/basePath';
import { sessionFetch } from '../lib/sessionFetch';
import { ToastContext } from '../contexts/toast-context';

async function cfApi<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await sessionFetch(apiUrl(path), {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data as T;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function CloudflareShieldPanel() {
  const toastCtx = useContext(ToastContext);
  const notify = useCallback(
    (msg: string, type: 'success' | 'danger' | 'info' = 'info') => {
      toastCtx?.addToast(msg, type);
    },
    [toastCtx],
  );

  const [config, setConfig] = useState<CloudflareConfigPublic | null>(null);
  const [apiTokenDraft, setApiTokenDraft] = useState('');
  const [zones, setZones] = useState<CloudflareZoneSummary[]>([]);
  const [loadingZones, setLoadingZones] = useState(false);
  const [verifyingToken, setVerifyingToken] = useState(false);
  const [tokenReport, setTokenReport] = useState<CloudflareTokenVerifyResult | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);

  const [overviewLoading, setOverviewLoading] = useState(false);
  const [security, setSecurity] = useState<CloudflareZoneSecurityState | null>(null);
  const [accessRules, setAccessRules] = useState<CloudflareAccessRule[]>([]);
  const [wafRules, setWafRules] = useState<CloudflareWafRule[]>([]);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [syncResult, setSyncResult] = useState<CloudflareSyncResult | null>(null);

  // Manual Access Rule form
  const [ruleTarget, setRuleTarget] = useState<CloudflareAccessTarget>('ip');
  const [ruleMode, setRuleMode] = useState<CloudflareAccessMode>('block');
  const [ruleValue, setRuleValue] = useState('');
  const [ruleNotes, setRuleNotes] = useState('');

  const loadOverview = useCallback(async () => {
    setOverviewLoading(true);
    try {
      const data = await cfApi<{
        security: CloudflareZoneSecurityState;
        accessRules: CloudflareAccessRule[];
        wafRules: CloudflareWafRule[];
      }>('/api/cloudflare/overview');
      setSecurity(data.security);
      setAccessRules(data.accessRules);
      setWafRules(data.wafRules);
    } catch (error) {
      setSecurity(null);
      notify(`Cloudflare-Status nicht geladen: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    } finally {
      setOverviewLoading(false);
    }
  }, [notify]);

  const loadConfig = useCallback(async () => {
    try {
      const data = await cfApi<{ config: CloudflareConfigPublic }>('/api/cloudflare/config');
      setConfig(data.config);
      if (data.config.enabled && data.config.hasToken && data.config.zoneId) {
        void loadOverview();
      }
    } catch (error) {
      notify(`Cloudflare-Konfiguration nicht geladen: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    }
  }, [loadOverview, notify]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadConfig();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadConfig]);

  const handleVerifyToken = async () => {
    setVerifyingToken(true);
    setTokenReport(null);
    try {
      const res = await cfApi<CloudflareTokenVerifyResult>('/api/cloudflare/verify-token', {
        method: 'POST',
        body: JSON.stringify({
          ...(apiTokenDraft.trim() ? { apiToken: apiTokenDraft.trim() } : {}),
          ...(config?.zoneId ? { zoneId: config.zoneId } : {}),
        }),
      });
      setTokenReport(res);
      if (res.zones.length > 0) {
        setZones(res.zones);
        if (config && !config.zoneId) {
          setConfig({
            ...config,
            zoneId: res.zones[0].id,
            zoneName: res.zones[0].name,
            accountId: res.zones[0].accountId,
          });
        }
      }
      const okCaps = res.capabilities.filter((c) => c.ok).length;
      notify(
        res.valid
          ? `Token aktiv (${res.zones.length} Zone(n), ${okCaps}/${res.capabilities.length} Berechtigungen OK)`
          : `Token ungültig: ${res.error || res.status}`,
        res.valid ? 'success' : 'danger',
      );
    } catch (error) {
      notify(`Token-Prüfung fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    } finally {
      setVerifyingToken(false);
    }
  };

  const handleLoadZones = async () => {
    setLoadingZones(true);
    try {
      const data = await cfApi<{ zones: CloudflareZoneSummary[] }>('/api/cloudflare/zones', {
        method: 'POST',
        body: JSON.stringify(apiTokenDraft.trim() ? { apiToken: apiTokenDraft.trim() } : {}),
      });
      setZones(data.zones);
      if (data.zones.length > 0 && config && !config.zoneId) {
        setConfig({
          ...config,
          zoneId: data.zones[0].id,
          zoneName: data.zones[0].name,
          accountId: data.zones[0].accountId,
        });
      }
      notify(`${data.zones.length} Cloudflare-Zone(n) geladen`, 'success');
    } catch (error) {
      notify(`Zonen konnten nicht geladen werden: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    } finally {
      setLoadingZones(false);
    }
  };

  const handleSaveConfig = async () => {
    if (!config) return;
    setSavingConfig(true);
    try {
      const res = await cfApi<{ config: CloudflareConfigPublic }>('/api/cloudflare/config', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: config.enabled,
          ...(apiTokenDraft.trim() ? { apiToken: apiTokenDraft.trim() } : {}),
          accountId: config.accountId,
          zoneId: config.zoneId,
          zoneName: config.zoneName,
          autoSyncEnabled: config.autoSyncEnabled,
          autoSyncMode: config.autoSyncMode,
          autoSyncMaxRules: config.autoSyncMaxRules,
        }),
      });
      setConfig(res.config);
      setApiTokenDraft('');
      notify('Cloudflare-Konfiguration gespeichert', 'success');
      if (res.config.enabled && res.config.hasToken && res.config.zoneId) {
        await loadOverview();
      } else {
        setSecurity(null);
      }
    } catch (error) {
      notify(`Speichern fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    } finally {
      setSavingConfig(false);
    }
  };

  const runSecurityAction = async (action: string, payload: Record<string, unknown> = {}) => {
    setBusyAction(action);
    try {
      await cfApi('/api/cloudflare/security', {
        method: 'POST',
        body: JSON.stringify({ action, ...payload }),
      });
      notify('Cloudflare-Sicherheitseinstellung aktualisiert', 'success');
      await loadOverview();
    } catch (error) {
      notify(`Aktion fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncBans = async () => {
    setBusyAction('sync');
    setSyncResult(null);
    try {
      const res = await cfApi<CloudflareSyncResult>('/api/cloudflare/sync-bans', { method: 'POST' });
      setSyncResult(res);
      notify(
        `Cloudflare-Sync: ${res.synced} neu, ${res.skipped} vorhanden, ${res.removed} abgelaufen entfernt`,
        res.failed === 0 ? 'success' : 'danger',
      );
      await loadOverview();
    } catch (error) {
      notify(`Ban-Sync fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    } finally {
      setBusyAction(null);
    }
  };

  const handleWhitelistNodes = async () => {
    setBusyAction('whitelist-nodes');
    try {
      const res = await cfApi<{
        cidrCount: number;
        results: Array<{ instanceId: string; ok: boolean; error?: string }>;
      }>('/api/cloudflare/whitelist-nodes', { method: 'POST' });
      const ok = res.results.filter((r) => r.ok).length;
      notify(
        `Cloudflare-Whitelist (${res.cidrCount} CIDRs) auf ${ok}/${res.results.length} Nodes ausgerollt`,
        ok === res.results.length ? 'success' : 'danger',
      );
    } catch (error) {
      notify(`Whitelist-Rollout fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateRule = async () => {
    if (!ruleValue.trim()) return;
    setBusyAction('create-rule');
    try {
      await cfApi('/api/cloudflare/access-rules', {
        method: 'POST',
        body: JSON.stringify({
          target: ruleTarget,
          mode: ruleMode,
          value: ruleValue.trim(),
          notes: ruleNotes.trim() || '[crowdsec-web-ui] manual rule',
        }),
      });
      setRuleValue('');
      setRuleNotes('');
      notify('Cloudflare Access Rule angelegt', 'success');
      await loadOverview();
    } catch (error) {
      notify(`Regel fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteRule = async (ruleId: string) => {
    setBusyAction(`del-${ruleId}`);
    try {
      await cfApi(`/api/cloudflare/access-rules/${encodeURIComponent(ruleId)}`, { method: 'DELETE' });
      notify('Cloudflare Access Rule gelöscht', 'success');
      await loadOverview();
    } catch (error) {
      notify(`Löschen fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    } finally {
      setBusyAction(null);
    }
  };

  if (!config) {
    return (
      <div className="rounded-xl border border-gray-200 bg-white p-8 text-center text-sm text-gray-500 dark:border-gray-800 dark:bg-gray-900">
        Lade Cloudflare-Konfiguration...
      </div>
    );
  }

  const cacheHitPct =
    security?.analytics24h && security.analytics24h.requests > 0
      ? ((security.analytics24h.cachedRequests / security.analytics24h.requests) * 100).toFixed(1)
      : '0.0';

  return (
    <div className="space-y-6">
      {/* Section 1: Optional Configuration */}
      <div className="rounded-xl border border-gray-200 bg-white p-5 dark:border-gray-800 dark:bg-gray-900 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-gray-900 dark:text-white">
              <Cloud className="h-5 w-5 text-amber-500" />
              Cloudflare Free-Tier Shield (Optional)
            </h2>
            <p className="mt-0.5 text-xs text-gray-600 dark:text-gray-400">
              Synchronisiert aktive CrowdSec-Bans an Cloudflare IP Access Rules (bis 50.000 Free), steuert Under Attack Mode, Bot Fight Mode, SSL/TLS-Hardening, 24h-Edge-Analytics und rollt offizielle Cloudflare-IP-Whitelists auf alle Go-Agents aus.
            </p>
          </div>
          <label className="inline-flex items-center gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-1.5 text-xs font-semibold dark:border-gray-700 dark:bg-gray-950">
            <input
              type="checkbox"
              checked={config.enabled}
              onChange={(e) => setConfig({ ...config, enabled: e.target.checked })}
              className="h-4 w-4 rounded border-gray-300 text-primary-600"
            />
            Cloudflare aktivieren
          </label>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">
              Cloudflare API Token {config.hasToken ? '(AES-256-GCM gespeichert — leer lassen zum Beibehalten)' : ''}
            </label>
            <div className="mt-1 flex gap-2">
              <input
                type="password"
                autoComplete="new-password"
                value={apiTokenDraft}
                onChange={(e) => setApiTokenDraft(e.target.value)}
                placeholder={config.hasToken ? '••••••••••••••••••••' : 'Zone:Read, Zone Settings:Edit, Firewall Services:Edit, Analytics:Read'}
                className="flex-1 rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm dark:border-gray-700 dark:bg-gray-950"
              />
              <button
                type="button"
                disabled={verifyingToken || (!apiTokenDraft.trim() && !config.hasToken)}
                onClick={() => void handleVerifyToken()}
                className="shrink-0 rounded-lg border border-primary-500/40 bg-primary-500/10 px-3 py-1.5 text-xs font-semibold text-primary-700 hover:bg-primary-500/20 disabled:opacity-50 dark:text-primary-300"
              >
                {verifyingToken ? 'Prüfe...' : 'Token prüfen'}
              </button>
              <button
                type="button"
                disabled={loadingZones || (!apiTokenDraft.trim() && !config.hasToken)}
                onClick={() => void handleLoadZones()}
                className="shrink-0 rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:hover:bg-gray-800"
              >
                {loadingZones ? 'Lade...' : 'Zonen laden'}
              </button>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">
              Zone {config.zoneName ? `(${config.zoneName})` : ''}
            </label>
            {zones.length > 0 ? (
              <select
                value={config.zoneId}
                onChange={(e) => {
                  const found = zones.find((z) => z.id === e.target.value);
                  setConfig({
                    ...config,
                    zoneId: e.target.value,
                    zoneName: found?.name ?? config.zoneName,
                    accountId: found?.accountId ?? config.accountId,
                  });
                }}
                className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm dark:border-gray-700 dark:bg-gray-950"
              >
                <option value="">Zone auswählen...</option>
                {zones.map((z) => (
                  <option key={z.id} value={z.id}>
                    {z.name} ({z.plan})
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={config.zoneId}
                onChange={(e) => setConfig({ ...config, zoneId: e.target.value })}
                placeholder="Cloudflare Zone ID (oder 'Zonen laden' klicken)"
                className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-1.5 font-mono text-sm dark:border-gray-700 dark:bg-gray-950"
              />
            )}
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">
              Standard-Aktion beim Ban-Sync
            </label>
            <select
              value={config.autoSyncMode}
              onChange={(e) => setConfig({ ...config, autoSyncMode: e.target.value as CloudflareAccessMode })}
              className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm dark:border-gray-700 dark:bg-gray-950"
            >
              <option value="block">Block (Hard-Block am Edge)</option>
              <option value="managed_challenge">Managed Challenge (Cloudflare Turnstile/JS)</option>
              <option value="js_challenge">JS Challenge</option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">
              Max. synchronisierte CrowdSec-Bans
            </label>
            <input
              type="number"
              min={10}
              max={5000}
              value={config.autoSyncMaxRules}
              onChange={(e) => setConfig({ ...config, autoSyncMaxRules: Number(e.target.value) || 200 })}
              className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm dark:border-gray-700 dark:bg-gray-950"
            />
          </div>
        </div>

        {tokenReport && (
          <div className="rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-800 dark:bg-gray-950 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold">
                <span
                  className={`rounded-full px-2 py-0.5 ${
                    tokenReport.valid
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                      : 'bg-red-500/15 text-red-700 dark:text-red-400'
                  }`}
                >
                  Token-Status: {tokenReport.status}
                </span>
                {tokenReport.testedZone && (
                  <span className="text-gray-600 dark:text-gray-400">
                    Geprüft gegen Zone: <strong className="font-mono">{tokenReport.testedZone.name}</strong>
                  </span>
                )}
                {tokenReport.expiresOn && (
                  <span className="text-gray-500">
                    Läuft ab: {new Date(tokenReport.expiresOn).toLocaleDateString()}
                  </span>
                )}
              </div>
              {tokenReport.error && <span className="text-xs text-red-600 dark:text-red-400">{tokenReport.error}</span>}
            </div>

            {tokenReport.zones.length > 0 && (
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">
                  Zugängliche Zonen ({tokenReport.zones.length}) — Klick zum Auswählen:
                </p>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {tokenReport.zones.map((z) => {
                    const selected = config.zoneId === z.id;
                    return (
                      <button
                        key={z.id}
                        type="button"
                        onClick={() =>
                          setConfig({ ...config, zoneId: z.id, zoneName: z.name, accountId: z.accountId })
                        }
                        className={`rounded-md border px-2.5 py-1 font-mono text-xs transition ${
                          selected
                            ? 'border-primary-500 bg-primary-500/15 font-semibold text-primary-700 dark:text-primary-300'
                            : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-300'
                        }`}
                      >
                        {z.name} <span className="text-[10px] opacity-70">({z.plan})</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {tokenReport.capabilities.length > 0 && (
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">
                  Berechtigungen (Capabilities):
                </p>
                <div className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {tokenReport.capabilities.map((cap) => (
                    <div
                      key={cap.key}
                      className={`rounded-lg border px-2.5 py-2 text-xs ${
                        cap.ok
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                          : 'border-red-500/30 bg-red-500/10 text-red-800 dark:text-red-300'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 font-semibold">
                        <span>{cap.ok ? '✓' : '✗'} {cap.label}</span>
                      </div>
                      <p className="mt-0.5 font-mono text-[10px] opacity-80">{cap.scope}</p>
                      {!cap.ok && cap.detail && (
                        <p className="mt-0.5 truncate text-[10px]" title={cap.detail}>
                          {cap.detail}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <button
            type="button"
            disabled={busyAction === 'whitelist-nodes'}
            onClick={() => void handleWhitelistNodes()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:hover:bg-gray-800"
          >
            <ShieldCheck className="h-4 w-4 text-emerald-500" />
            Cloudflare-IPs auf alle CrowdSec-Nodes whitelisten
          </button>
          <button
            type="button"
            disabled={savingConfig}
            onClick={() => void handleSaveConfig()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-primary-700 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            Speichern &amp; Verbinden
          </button>
        </div>
      </div>

      {/* Live Zone Dashboard when enabled */}
      {config.enabled && config.hasToken && config.zoneId && (
        <>
          {overviewLoading && !security ? (
            <div className="rounded-xl border border-gray-200 bg-white p-8 text-center text-sm text-gray-500 dark:border-gray-800 dark:bg-gray-900">
              Lade Cloudflare-Zone &amp; 24h-Analytics...
            </div>
          ) : security ? (
            <>
              {/* 24h Edge Analytics KPIs */}
              {security.analytics24h && (
                <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                  <div className="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900">
                    <p className="text-xs font-semibold uppercase text-gray-500">Requests (24h)</p>
                    <p className="mt-1 text-2xl font-bold text-gray-900 dark:text-white">
                      {security.analytics24h.requests.toLocaleString()}
                    </p>
                  </div>
                  <div className="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900">
                    <p className="text-xs font-semibold uppercase text-gray-500">Bedrohungen (24h)</p>
                    <p className="mt-1 text-2xl font-bold text-red-600 dark:text-red-400">
                      {security.analytics24h.threats.toLocaleString()}
                    </p>
                  </div>
                  <div className="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900">
                    <p className="text-xs font-semibold uppercase text-gray-500">Cache-Trefferquote</p>
                    <p className="mt-1 text-2xl font-bold text-emerald-600 dark:text-emerald-400">{cacheHitPct}%</p>
                  </div>
                  <div className="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900">
                    <p className="text-xs font-semibold uppercase text-gray-500">Bandbreite (24h)</p>
                    <p className="mt-1 text-2xl font-bold text-gray-900 dark:text-white">
                      {formatBytes(security.analytics24h.bandwidthBytes)}
                    </p>
                  </div>
                </div>
              )}

              {/* Free-Tier Security Controls */}
              <div className="rounded-xl border border-gray-200 bg-white p-5 dark:border-gray-800 dark:bg-gray-900 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-white">
                      <Lock className="h-4 w-4 text-primary-500" />
                      Zone Security Controls — {security.zoneName} ({security.plan})
                    </h3>
                    <p className="text-xs text-gray-500">
                      SSL: {security.sslMode} · Min TLS: {security.minTlsVersion} · WAF Custom Rules: {wafRules.length}/5 (Free)
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void runSecurityAction('security_level', {
                          value: security.underAttack ? 'high' : 'under_attack',
                        })
                      }
                      className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                        security.underAttack
                          ? 'bg-red-600 text-white hover:bg-red-700'
                          : 'border border-red-400/50 bg-red-500/10 text-red-700 hover:bg-red-500/20 dark:text-red-300'
                      }`}
                    >
                      <Flame className="h-3.5 w-3.5" />
                      {security.underAttack ? 'Under Attack Mode: AKTIV' : 'Under Attack Mode aktivieren'}
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void runSecurityAction('harden_free_tier')}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-primary-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-primary-700 disabled:opacity-50"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      Free-Tier Hardening
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void runSecurityAction('purge_cache')}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:hover:bg-gray-800"
                    >
                      <Zap className="h-3.5 w-3.5" />
                      Cache leeren
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="rounded-lg border border-gray-200 p-3 dark:border-gray-800">
                    <label className="block text-xs font-medium text-gray-500">Security Level</label>
                    <select
                      value={security.securityLevel}
                      disabled={busyAction !== null}
                      onChange={(e) => void runSecurityAction('security_level', { value: e.target.value })}
                      className="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1 text-xs dark:border-gray-700 dark:bg-gray-950"
                    >
                      <option value="off">Off</option>
                      <option value="essentially_off">Essentially Off</option>
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                      <option value="under_attack">Under Attack</option>
                    </select>
                  </div>

                  <label className="flex cursor-pointer items-center justify-between rounded-lg border border-gray-200 p-3 text-xs font-medium dark:border-gray-800">
                    <span>Bot Fight Mode (Free)</span>
                    <input
                      type="checkbox"
                      checked={security.botFightMode}
                      disabled={busyAction !== null}
                      onChange={(e) => void runSecurityAction('bot_fight_mode', { enabled: e.target.checked })}
                      className="h-4 w-4"
                    />
                  </label>

                  <label className="flex cursor-pointer items-center justify-between rounded-lg border border-gray-200 p-3 text-xs font-medium dark:border-gray-800">
                    <span>Always Use HTTPS</span>
                    <input
                      type="checkbox"
                      checked={security.alwaysUseHttps}
                      disabled={busyAction !== null}
                      onChange={(e) => void runSecurityAction('always_use_https', { enabled: e.target.checked })}
                      className="h-4 w-4"
                    />
                  </label>

                  <label className="flex cursor-pointer items-center justify-between rounded-lg border border-gray-200 p-3 text-xs font-medium dark:border-gray-800">
                    <span>Browser Integrity Check</span>
                    <input
                      type="checkbox"
                      checked={security.browserCheck}
                      disabled={busyAction !== null}
                      onChange={(e) => void runSecurityAction('browser_check', { enabled: e.target.checked })}
                      className="h-4 w-4"
                    />
                  </label>
                </div>
              </div>

              {/* CrowdSec -> Cloudflare Edge Ban Sync & Manual Access Rules */}
              <div className="rounded-xl border border-gray-200 bg-white p-5 dark:border-gray-800 dark:bg-gray-900 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-white">
                      <ShieldAlert className="h-4 w-4 text-primary-500" />
                      CrowdSec → Cloudflare IP Access Rules ({accessRules.length} aktiv)
                    </h3>
                    <p className="text-xs text-gray-500">
                      Überträgt aktive CrowdSec-Bans an Cloudflare (blockiert Angreifer schon am Edge) und bereinigt abgelaufene Regeln automatisch.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleSyncBans()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-primary-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-primary-700 disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${busyAction === 'sync' ? 'animate-spin' : ''}`} />
                      Aktive CrowdSec-Bans jetzt syncen
                    </button>
                  </div>
                </div>

                {syncResult && (
                  <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
                    Sync abgeschlossen: <strong>{syncResult.synced}</strong> neu hinzugefügt,{' '}
                    <strong>{syncResult.skipped}</strong> bereits aktiv,{' '}
                    <strong>{syncResult.removed}</strong> abgelaufene entfernt ({syncResult.totalCrowdsecTargets} aktive CrowdSec-Ziele).
                  </div>
                )}

                {/* Manual Rule Form */}
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-gray-200 bg-gray-50 p-3 dark:border-gray-800 dark:bg-gray-950">
                  <select
                    value={ruleTarget}
                    onChange={(e) => setRuleTarget(e.target.value as CloudflareAccessTarget)}
                    className="rounded border border-gray-300 bg-white px-2.5 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-900"
                  >
                    <option value="ip">IPv4</option>
                    <option value="ip6">IPv6</option>
                    <option value="ip_range">CIDR (/16 oder /24)</option>
                    <option value="asn">ASN (z. B. AS12345)</option>
                    <option value="country">Land (z. B. CN)</option>
                  </select>
                  <select
                    value={ruleMode}
                    onChange={(e) => setRuleMode(e.target.value as CloudflareAccessMode)}
                    className="rounded border border-gray-300 bg-white px-2.5 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-900"
                  >
                    <option value="block">Block</option>
                    <option value="managed_challenge">Managed Challenge</option>
                    <option value="js_challenge">JS Challenge</option>
                    <option value="whitelist">Whitelist</option>
                  </select>
                  <input
                    type="text"
                    value={ruleValue}
                    onChange={(e) => setRuleValue(e.target.value)}
                    placeholder="IP, 198.51.100.0/24, AS12345 oder CN"
                    className="w-56 rounded border border-gray-300 bg-white px-2.5 py-1.5 font-mono text-xs dark:border-gray-700 dark:bg-gray-900"
                  />
                  <input
                    type="text"
                    value={ruleNotes}
                    onChange={(e) => setRuleNotes(e.target.value)}
                    placeholder="Notiz (optional)"
                    className="flex-1 min-w-[140px] rounded border border-gray-300 bg-white px-2.5 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-900"
                  />
                  <button
                    type="button"
                    disabled={busyAction !== null || !ruleValue.trim()}
                    onClick={() => void handleCreateRule()}
                    className="inline-flex items-center gap-1 rounded-lg bg-primary-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-primary-700 disabled:opacity-50"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Regel anlegen
                  </button>
                </div>

                {/* Access Rules Table */}
                <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-800">
                  {accessRules.length === 0 ? (
                    <p className="p-4 text-center text-xs text-gray-500">Noch keine Cloudflare IP Access Rules vorhanden.</p>
                  ) : (
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-gray-200 bg-gray-50 uppercase text-gray-500 dark:border-gray-800 dark:bg-gray-950">
                        <tr>
                          <th className="px-3 py-2">Ziel</th>
                          <th className="px-3 py-2">Aktion</th>
                          <th className="px-3 py-2">Notiz</th>
                          <th className="px-3 py-2 text-right">Entfernen</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-200 dark:divide-gray-800">
                        {accessRules.map((r) => (
                          <tr key={r.id}>
                            <td className="px-3 py-2 font-mono font-medium text-gray-900 dark:text-gray-100">
                              <span className="mr-1.5 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] uppercase text-gray-600 dark:bg-gray-800 dark:text-gray-400">
                                {r.configuration.target}
                              </span>
                              {r.configuration.value}
                            </td>
                            <td className="px-3 py-2">
                              <span className="rounded-full bg-primary-500/15 px-2 py-0.5 text-[11px] font-medium text-primary-700 dark:text-primary-300">
                                {r.mode}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-gray-600 dark:text-gray-400">
                              {r.managedByCrowdsec && (
                                <span className="mr-1.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                                  CrowdSec
                                </span>
                              )}
                              {r.notes}
                            </td>
                            <td className="px-3 py-2 text-right">
                              <button
                                type="button"
                                disabled={busyAction !== null}
                                onClick={() => void handleDeleteRule(r.id)}
                                className="inline-flex items-center gap-1 rounded px-2 py-1 text-red-600 hover:bg-red-500/10 dark:text-red-400"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>

              {/* WAF Custom Rules (5 Free Tier) */}
              {wafRules.length > 0 && (
                <div className="rounded-xl border border-gray-200 bg-white p-5 dark:border-gray-800 dark:bg-gray-900 space-y-3">
                  <h3 className="flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-white">
                    <Shield className="h-4 w-4 text-primary-500" />
                    WAF Custom Rules ({wafRules.length}/5 Free Tier)
                  </h3>
                  <div className="divide-y divide-gray-200 rounded-lg border border-gray-200 dark:divide-gray-800 dark:border-gray-800">
                    {wafRules.map((rule) => (
                      <div key={rule.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                        <div className="min-w-0 flex-1">
                          <p className="font-semibold text-gray-900 dark:text-gray-100">{rule.description}</p>
                          <p className="truncate font-mono text-[11px] text-gray-500">{rule.expression}</p>
                        </div>
                        <span className="rounded-full bg-gray-100 px-2 py-0.5 font-mono text-[11px] dark:bg-gray-800">
                          {rule.action} · {rule.enabled ? 'aktiv' : 'aus'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : null}
        </>
      )}
    </div>
  );
}
