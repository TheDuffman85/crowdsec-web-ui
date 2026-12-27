export type CloudflareAccessMode = 'block' | 'managed_challenge' | 'js_challenge' | 'whitelist';
export type CloudflareAccessTarget = 'ip' | 'ip6' | 'ip_range' | 'asn' | 'country';
export type CloudflareSecurityLevel = 'off' | 'essentially_off' | 'low' | 'medium' | 'high' | 'under_attack';

export interface CloudflareConfigPublic {
  enabled: boolean;
  hasToken: boolean;
  accountId: string;
  zoneId: string;
  zoneName: string;
  autoSyncEnabled: boolean;
  autoSyncMode: CloudflareAccessMode;
  autoSyncMaxRules: number;
}

export interface CloudflareZoneSummary {
  id: string;
  name: string;
  status: string;
  plan: string;
  accountId: string;
}

export interface CloudflareAnalytics24h {
  requests: number;
  cachedRequests: number;
  threats: number;
  bandwidthBytes: number;
  pageViews: number;
}

export interface CloudflareZoneSecurityState {
  zoneId: string;
  zoneName: string;
  plan: string;
  securityLevel: CloudflareSecurityLevel;
  underAttack: boolean;
  alwaysUseHttps: boolean;
  minTlsVersion: string;
  sslMode: string;
  browserCheck: boolean;
  botFightMode: boolean;
  developmentMode: boolean;
  analytics24h?: CloudflareAnalytics24h;
}

export interface CloudflareAccessRule {
  id: string;
  mode: CloudflareAccessMode;
  notes: string;
  created_on?: string;
  configuration: {
    target: string;
    value: string;
  };
  managedByCrowdsec: boolean;
}

export interface CloudflareWafRule {
  id: string;
  description: string;
  expression: string;
  action: string;
  enabled: boolean;
}

export interface CloudflareSyncResult {
  synced: number;
  skipped: number;
  removed: number;
  failed: number;
  totalCrowdsecTargets: number;
  errors: string[];
}

export interface CloudflareCapabilityCheck {
  key: string;
  label: string;
  scope: string;
  ok: boolean;
  detail?: string;
}

export interface CloudflareTokenVerifyResult {
  valid: boolean;
  status: string;
  expiresOn?: string | null;
  testedZone?: { id: string; name: string } | null;
  zones: CloudflareZoneSummary[];
  capabilities: CloudflareCapabilityCheck[];
  error?: string;
}
