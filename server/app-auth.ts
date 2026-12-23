import crypto from 'node:crypto';
import { readAuthReturnTo } from '../shared/authReturnTo';
import { SESSION_ROLE_HEADER } from '../shared/session-role';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { VerifiedAuthenticationResponse, VerifiedRegistrationResponse } from '@simplewebauthn/server';
import { generateSecret, generateURI, verify } from 'otplib';
import * as oidcClient from 'openid-client';
import * as jose from 'jose';
import {
  OIDC_SETTING_PATHS,
  parseOidcScope,
  parseOidcUnmatchedRole,
  resolveManagedSettingSource,
  type ConfigEnvironmentOverride,
  type DashboardAuthConfig,
  type OidcSetting,
  type OidcUnmatchedRole,
} from './config';
import type { ManagedSettingSource } from '../shared/contracts';
import type { TelegramAuthKind } from '../shared/telegram';
import { getAppName } from './branding';
import {
  CrowdsecDatabase,
  INITIAL_OIDC_LOGOUT_VERSION,
  OIDC_END_SESSION_LEGACY_DEFAULT_KEY,
  type AuthUserRow,
  type OidcLinkMethod,
  type OidcUserUpsertParams,
} from './database';
import type { DatabaseWrite } from './sync-worker-client';
import type { AuditEvent } from './audit-log';

type HonoContext = any;
type HonoNext = any;
type Role = 'admin' | 'operator' | 'read-only';
type AuthMethod = 'password' | 'passkey' | 'oidc';
type MutableAuthSettingKey =
  | 'disable_password_login'
  | 'oidc_issuer_url'
  | 'oidc_client_id'
  | 'oidc_client_secret'
  | 'oidc_scope'
  | 'oidc_groups_claim'
  | 'oidc_admin_groups'
  | 'oidc_operator_groups'
  | 'oidc_read_only_groups'
  | 'oidc_unmatched_role'
  | 'oidc_end_session'
  | 'oidc_auto_login'
  | 'oidc_backchannel_logout'
  | 'oidc_auto_link_username';

interface EffectiveAuthConfig {
  oidcIssuerUrl?: string;
  oidcClientId?: string;
  oidcClientSecret?: string;
  oidcScope: string;
  oidcGroupsClaim: string;
  oidcAdminGroups: string[];
  oidcOperatorGroups: string[];
  oidcReadOnlyGroups: string[];
  oidcUnmatchedRole: OidcUnmatchedRole;
  oidcEndSession: boolean;
  oidcAutoLogin: boolean;
  oidcBackchannelLogout: boolean;
  oidcAutoLinkUsername: boolean;
}

export interface OidcRoleConfig {
  oidcAdminGroups: string[];
  /** Optional so role configs written before the operator role still resolve. */
  oidcOperatorGroups?: string[];
  oidcReadOnlyGroups: string[];
  oidcUnmatchedRole: OidcUnmatchedRole;
}

export interface SessionData {
  userId: number;
  username: string;
  role: Role;
  authMethod?: AuthMethod;
  /** Set while a password session waits for the password an administrator chose to be replaced. */
  passwordChangeRequired?: boolean;
  /** An SSO session on a local account with a linked identity; it cannot touch local credentials. */
  linkedSso?: boolean;
  /**
   * The configured instances this session may see, in configuration order. Unset means every
   * instance; administrators are never limited. An empty list leaves the account without access.
   */
  instanceScope?: string[];
  /** Set for requests the Telegram bot makes for a linked user. */
  source?: 'telegram';
}

/** A link started from a local session, on its way through the identity provider. */
interface OidcLinkIntent {
  purpose: 'oidc-link-intent';
  userId: number;
  sessionVersion: number;
  state: string;
  exp: number;
}

/** An identity the provider confirmed, waiting for the account holder to confirm the link. */
interface OidcLinkPending {
  purpose: 'oidc-link-pending';
  /** Tells this attempt from a later one that replaced the cookie in another tab. */
  attempt: string;
  userId: number;
  sessionVersion: number;
  issuer: string;
  subject: string;
  username: string;
  role: Role;
  exp: number;
}

export interface DashboardAuth {
  enabled: boolean;
  oidcEnabled: boolean;
  ensureAuth: (context: HonoContext, next: HonoNext) => Promise<Response | void>;
  registerRoutes: (app: Hono) => void;
  getSession: (context: HonoContext) => SessionData | null;
  getPermissions: (context: HonoContext) => DashboardPermissions;
  /**
   * The account a Telegram link acts for, with its current role and instances, or null when it can
   * no longer be used. Read from the database on every call, like a browser session.
   */
  getTelegramSession: (userId: number, kind: TelegramAuthKind) => SessionData | null;
  /**
   * An environment for an in-process request that acts as that account. The request passes every
   * route guard; requests from the network cannot carry one, because it is recognised by identity.
   */
  createTelegramRequestEnv: (userId: number, kind: TelegramAuthKind) => object;
  /** How the signed-in user signed in and what confirms their identity again. */
  getAccountHolder: (context: HonoContext) => AccountHolder | null;
  /** Asks for that confirmation: a recent sign-in, or the password and authenticator code. */
  confirmAccountHolder: (context: HonoContext) => Promise<Response | null>;
}

export interface AccountHolder {
  user: AuthUserRow;
  kind: TelegramAuthKind;
  reauth: 'none' | 'password' | 'sso';
  /** Whether the password alone does not confirm the account. */
  totpEnabled: boolean;
}

/**
 * Reads a stored instance scope. Only a database NULL means every instance. A stored value that is
 * not a JSON list of strings is reported as invalid and grants no instance, so a damaged
 * restriction can never widen an account's access.
 */
export function parseStoredInstanceScope(value: string | null | undefined): { scope: string[] | null; invalid?: true } {
  if (value === null || value === undefined) return { scope: null };
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === 'string')) return { scope: parsed };
  } catch {
    // Reported below like any other value that is not a list of instance IDs.
  }
  return { scope: [], invalid: true };
}

export interface DashboardPermissions {
  mode: Role;
  /** Adds decisions, deletes alerts, and runs bulk deletions and cleanups. */
  can_manage_enforcement: boolean;
  /** Deletes one decision at a time; operators can, read-only users cannot. */
  can_delete_decision: boolean;
  can_manage_settings: boolean;
}

const SESSION_COOKIE = 'crowdsec_web_ui_session';
const SESSION_LIFETIME_SECONDS = 60 * 60 * 24 * 30;
const OIDC_SESSION_LIFETIME_SECONDS = 60 * 60 * 24;
const SESSION_REFRESH_AFTER_SECONDS = 60 * 60 * 24;
const CHALLENGE_COOKIE = 'crowdsec_web_ui_webauthn_challenge';
const TOTP_SETUP_COOKIE = 'crowdsec_web_ui_totp_setup';
const OIDC_STATE_COOKIE = 'crowdsec_web_ui_oidc_state';
const OIDC_NONCE_COOKIE = 'crowdsec_web_ui_oidc_nonce';
const OIDC_PKCE_COOKIE = 'crowdsec_web_ui_oidc_pkce';
const OIDC_REDIRECT_COOKIE = 'crowdsec_web_ui_oidc_redirect_uri';
const OIDC_RETURN_TO_COOKIE = 'crowdsec_web_ui_oidc_return_to';
const OIDC_ID_TOKEN_COOKIE = 'crowdsec_web_ui_oidc_id_token';
const OIDC_LINK_INTENT_COOKIE = 'crowdsec_web_ui_oidc_link_intent';
const OIDC_LINK_PENDING_COOKIE = 'crowdsec_web_ui_oidc_link_pending';
const OIDC_LINK_MAX_AGE_SECONDS = 300;
const MAX_ID_TOKEN_COOKIE_LENGTH = 3800;
const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
const LOGOUT_TOKEN_MAX_AGE_SECONDS = 5 * 60;
const OIDC_PROBE_TIMEOUT_SECONDS = 5;
const OIDC_PROBE_REUSE_MS = 30_000;
const DUMMY_PASSWORD_HASH_PROMISE = hashPassword('timing-safe-dummy-password-pad');
const ENCRYPTED_SECRET_PREFIX = 'enc:v1:';
const TOTP_EPOCH_TOLERANCE_SECONDS = 30;
const TOTP_CODE_PATTERN = /^\d{6}$/;
const AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const AUTH_RATE_LIMIT_BLOCK_MS = 15 * 60 * 1000;
/** A sign-in this recent confirms the account holder for sensitive changes. */
const RECENT_SIGN_IN_SECONDS = 10 * 60;
const PASSWORD_MAX_FAILURES = 10;
const TOTP_MAX_FAILURES = 5;
const MAX_AUTH_FAILURE_BUCKETS = 10_000;
const MAX_CONCURRENT_PASSWORD_VERIFICATIONS = 8;

interface AuthFailureBucket {
  failures: number;
  firstFailureAt: number;
  blockedUntil: number;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function fromBase64url(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

function toPlainUint8Array(buffer: Buffer): Uint8Array<ArrayBuffer> {
  const arrayBuffer = new ArrayBuffer(buffer.byteLength);
  const view = new Uint8Array(arrayBuffer);
  view.set(buffer);
  return view;
}

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options?: crypto.ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options || {}, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey as Buffer);
    });
  });
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function getCookiePath(basePath: string): string {
  return basePath || '/';
}

function getPublicOrigin(context: Context): string {
  const forwardedHost = context.req.header('x-forwarded-host')?.split(',')[0]?.trim();
  const host = forwardedHost || context.req.header('host');
  const forwardedProto = context.req.header('x-forwarded-proto')?.split(',')[0]?.trim();
  const url = new URL(context.req.url);
  const protocol = forwardedProto || url.protocol.replace(/:$/, '');
  return host ? `${protocol}://${host}` : url.origin;
}

function isSecureRequest(context: Context): boolean {
  return getPublicOrigin(context).startsWith('https://');
}

function isOidcOnlyAccount(user: AuthUserRow | null): boolean {
  return Boolean(user && user.auth_provider === 'oidc' && !user.password_hash);
}

/** Local accounts that can also sign in with a linked SSO identity. */
function isLinkedAccount(user: AuthUserRow | null | undefined): boolean {
  return Boolean(user?.oidc_linked_at);
}

/** The access a linked account's SSO sign-ins get; a missing value never grants admin. */
function normalizeLinkedSsoRole(value: string | null | undefined): Role {
  return parseRole(value) ?? 'read-only';
}

function summarizeOidcLink(user: AuthUserRow): {
  issuer: string;
  username: string | null;
  /** null: the provider denied the identity at its last sign-in. */
  role: Role | null;
  method: OidcLinkMethod;
  linkedAt: string;
} | null {
  if (!user.oidc_linked_at) return null;
  return {
    issuer: user.oidc_issuer ?? '',
    username: user.oidc_username,
    role: parseRole(user.oidc_role),
    method: user.oidc_link_method === 'username' ? 'username' : 'verified',
    linkedAt: user.oidc_linked_at,
  };
}

function parseRole(value: unknown): Role | null {
  return value === 'admin' || value === 'operator' || value === 'read-only' ? value : null;
}

function readClaimGroups(claims: Record<string, unknown>, claimName: string): string[] {
  const value = claims[claimName];
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string');
  }
  if (typeof value === 'string') {
    return value.split(',').map((entry) => entry.trim()).filter(Boolean);
  }
  return [];
}

function parseCsvList(value: string | undefined): string[] {
  if (!value) return [];
  const entries = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return Array.from(new Set(entries));
}

function formatCsvList(value: string | undefined): string {
  return parseCsvList(value).join(',');
}

export function resolveOidcRole(config: OidcRoleConfig, groups: string[]): Role | null {
  const groupSet = new Set(groups);
  // The most privileged matching group wins.
  if (config.oidcAdminGroups.some((group) => groupSet.has(group))) return 'admin';
  if ((config.oidcOperatorGroups ?? []).some((group) => groupSet.has(group))) return 'operator';
  if (config.oidcReadOnlyGroups.some((group) => groupSet.has(group))) return 'read-only';
  if (config.oidcUnmatchedRole === 'deny') return null;
  return config.oidcUnmatchedRole;
}

export function resolveOidcClaims(
  idClaims: Record<string, unknown>,
  userinfo: Record<string, unknown> | undefined,
  config: OidcRoleConfig & { oidcGroupsClaim: string },
): { username: string; preferredUsername?: string; role: Role | null } | null {
  const merged = { ...idClaims, ...(userinfo ?? {}) };
  const username = (
    (typeof merged.preferred_username === 'string' && merged.preferred_username) ||
    (typeof merged.email === 'string' && merged.email) ||
    (typeof merged.sub === 'string' && merged.sub) ||
    ''
  ).trim().slice(0, 254);
  if (!username) return null;

  const groups = Array.from(new Set([
    ...readClaimGroups(idClaims, config.oidcGroupsClaim),
    ...readClaimGroups(userinfo ?? {}, config.oidcGroupsClaim),
  ]));

  return {
    username,
    // Set only when the provider sent the claim; `username` can also come from a fallback.
    ...(typeof merged.preferred_username === 'string' && merged.preferred_username.trim() ? { preferredUsername: username } : {}),
    role: resolveOidcRole(config, groups),
  };
}

function encryptSecret(value: string, secret: string): string {
  const key = crypto.createHash('sha256').update(secret, 'utf8').digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `${ENCRYPTED_SECRET_PREFIX}${JSON.stringify({
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    data: encrypted.toString('base64url'),
  })}`;
}

function decryptSecret(value: string, secret: string): string {
  if (!value.startsWith(ENCRYPTED_SECRET_PREFIX)) return value;
  const key = crypto.createHash('sha256').update(secret, 'utf8').digest();
  const envelope = JSON.parse(value.slice(ENCRYPTED_SECRET_PREFIX.length)) as { iv?: string; tag?: string; data?: string };
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(String(envelope.iv || ''), 'base64url'));
  decipher.setAuthTag(Buffer.from(String(envelope.tag || ''), 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(String(envelope.data || ''), 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

function readAuthSetting(database: CrowdsecDatabase, key: MutableAuthSettingKey): string | undefined {
  const value = database.getMeta(`auth_${key}`)?.value;
  return value === undefined || value === null ? undefined : value;
}

function writeAuthSetting(database: CrowdsecDatabase, key: MutableAuthSettingKey, value: string): void {
  database.setMeta(`auth_${key}`, value);
}

function validatePassword(password: string): string | null {
  if (password.length < 8) return 'Password must be at least 8 characters';
  if (!/[a-z]/.test(password)) return 'Password must contain a lowercase letter';
  if (!/[A-Z]/.test(password)) return 'Password must contain an uppercase letter';
  if (!/\d/.test(password)) return 'Password must contain a digit';
  return null;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(password, salt, 64) as Buffer;
  return `scrypt$16384$8$1$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const parts = hash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, salt, expected] = parts;
  const key = await scryptAsync(password, fromBase64url(salt), 64, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  }) as Buffer;
  const expectedKey = fromBase64url(expected);
  return key.length === expectedKey.length && crypto.timingSafeEqual(key, expectedKey);
}

function normalizeTotpCode(value: string): string {
  return value.replace(/\s+/g, '');
}

function isTotpCodeFormatValid(value: string): boolean {
  return TOTP_CODE_PATTERN.test(value);
}

async function verifyTotpCode(token: string, secret: string): Promise<{ valid: boolean; timeStep: number | null }> {
  if (!isTotpCodeFormatValid(token)) return { valid: false, timeStep: null };
  try {
    const verification = await verify({ token, secret, epochTolerance: TOTP_EPOCH_TOLERANCE_SECONDS });
    const timeStep = verification.valid ? (verification as { timeStep?: unknown }).timeStep : null;
    return {
      valid: verification.valid,
      timeStep: typeof timeStep === 'number' ? timeStep : null,
    };
  } catch {
    return { valid: false, timeStep: null };
  }
}

function signShortValue(value: string, secret: string): string {
  const signature = crypto.createHmac('sha256', secret).update(value).digest('base64url');
  return `${value}.${signature}`;
}

function verifyShortValue(token: string | undefined, secret: string): string | null {
  if (!token) return null;
  const separatorIndex = token.lastIndexOf('.');
  if (separatorIndex <= 0) return null;
  const value = token.slice(0, separatorIndex);
  const signature = token.slice(separatorIndex + 1);
  const expectedSignature = crypto.createHmac('sha256', secret).update(value).digest('base64url');
  const signatureBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expectedSignature);
  if (signatureBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)) {
    return null;
  }
  return value;
}

function resolveSessionSecret(database: CrowdsecDatabase, configuredSecret?: string): string {
  if (configuredSecret) return configuredSecret;
  const existing = database.getMeta('auth_session_secret')?.value;
  if (existing) return existing;
  const generated = crypto.randomBytes(32).toString('base64url');
  database.setMeta('auth_session_secret', generated);
  return generated;
}

function getAccountAttemptKey(username: string): string {
  return username.trim().toLowerCase().slice(0, 254);
}

function pruneAuthFailureBuckets(buckets: Map<string, AuthFailureBucket>, now = Date.now()): void {
  for (const [key, bucket] of buckets) {
    if (bucket.blockedUntil <= now && now - bucket.firstFailureAt > AUTH_RATE_LIMIT_WINDOW_MS) {
      buckets.delete(key);
    }
  }
  while (buckets.size >= MAX_AUTH_FAILURE_BUCKETS) {
    const oldestUnblocked = Array.from(buckets).find(([, bucket]) => bucket.blockedUntil <= now)?.[0];
    if (!oldestUnblocked) break;
    buckets.delete(oldestUnblocked);
  }
}

function getAuthThrottleRetryAfter(buckets: Map<string, AuthFailureBucket>, key: string, now = Date.now()): number | null {
  const bucket = buckets.get(key);
  if (!bucket) return null;
  if (bucket.blockedUntil > now) return Math.ceil((bucket.blockedUntil - now) / 1000);
  if (now - bucket.firstFailureAt > AUTH_RATE_LIMIT_WINDOW_MS) {
    buckets.delete(key);
  }
  return null;
}

function recordAuthFailure(
  buckets: Map<string, AuthFailureBucket>,
  key: string,
  maxFailures: number,
  now = Date.now(),
): number | null {
  pruneAuthFailureBuckets(buckets, now);
  const current = buckets.get(key);
  if (!current && buckets.size >= MAX_AUTH_FAILURE_BUCKETS) {
    return null;
  }
  const bucket = current && now - current.firstFailureAt <= AUTH_RATE_LIMIT_WINDOW_MS
    ? current
    : { failures: 0, firstFailureAt: now, blockedUntil: 0 };

  bucket.failures += 1;
  if (bucket.failures >= maxFailures) {
    bucket.failures = 0;
    bucket.firstFailureAt = now;
    bucket.blockedUntil = now + AUTH_RATE_LIMIT_BLOCK_MS;
  }
  buckets.set(key, bucket);
  return getAuthThrottleRetryAfter(buckets, key, now);
}

function clearAuthFailures(buckets: Map<string, AuthFailureBucket>, key: string): void {
  buckets.delete(key);
}

function signSession(payload: Record<string, unknown>, secret: string): string {
  const encodedPayload = base64url(JSON.stringify(payload));
  const signature = crypto.createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  return `${encodedPayload}.${signature}`;
}

function verifySessionToken(
  token: string,
  secret: string,
): (SessionData & {
  sessionId: string;
  sessionVersion: number;
  issuedAt: number;
  authenticatedAt: number;
  sid?: string;
  oidcLogoutVersion: number;
  oidcSessionVersion?: number;
}) | null {
  const [encodedPayload, signature] = token.split('.');
  if (!encodedPayload || !signature) return null;
  const expectedSignature = crypto.createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  const signatureBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expectedSignature);
  if (signatureBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)) {
    return null;
  }

  try {
    const payload = JSON.parse(fromBase64url(encodedPayload).toString('utf8')) as Partial<SessionData> & {
      exp?: number;
      iat?: number;
      jti?: unknown;
      authenticatedAt?: number;
      sessionVersion?: number;
      sid?: unknown;
      oidcLogoutVersion?: number;
      oidcSessionVersion?: number;
    };
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    if (typeof payload.userId !== 'number' || typeof payload.username !== 'string') return null;
    const role: Role = parseRole(payload.role) ?? 'admin';
    const authMethod = payload.authMethod === 'password' || payload.authMethod === 'passkey' || payload.authMethod === 'oidc'
      ? payload.authMethod
      : undefined;
    const sessionVersion = Number.isInteger(payload.sessionVersion) && Number(payload.sessionVersion) > 0
      ? Number(payload.sessionVersion)
      : 1;
    const issuedAt = Number.isInteger(payload.iat) && Number(payload.iat) > 0 ? Number(payload.iat) : 0;
    const authenticatedAt = Number.isInteger(payload.authenticatedAt) && Number(payload.authenticatedAt) > 0
      ? Number(payload.authenticatedAt)
      : issuedAt;
    // Tokens from before session IDs are identified by their signature; refreshing them keeps that ID.
    const sessionId = typeof payload.jti === 'string' && payload.jti
      ? payload.jti
      : crypto.createHash('sha256').update(signature).digest('base64url');
    const sid = typeof payload.sid === 'string' && payload.sid ? payload.sid : undefined;
    // Cookies from before back-channel logout carry no version and belong to the initial one.
    const oidcLogoutVersion = Number.isInteger(payload.oidcLogoutVersion) && Number(payload.oidcLogoutVersion) > 0
      ? Number(payload.oidcLogoutVersion)
      : INITIAL_OIDC_LOGOUT_VERSION;
    return {
      userId: payload.userId,
      username: payload.username,
      role,
      authMethod,
      sessionId,
      sessionVersion,
      issuedAt,
      authenticatedAt,
      sid,
      oidcLogoutVersion,
      ...(Number.isInteger(payload.oidcSessionVersion) ? { oidcSessionVersion: payload.oidcSessionVersion } : {}),
    };
  } catch {
    return null;
  }
}

/** Passkey support is only needed once someone uses a passkey, so it is loaded on demand. */
const loadWebAuthn = () => import('@simplewebauthn/server');

async function createRegistrationOptions(
  user: SessionData,
  database: CrowdsecDatabase,
  rpID: string,
) {
  const existingCredentials = database.listWebAuthnCredentialsByUser(user.userId);
  const { generateRegistrationOptions } = await loadWebAuthn();
  return generateRegistrationOptions({
    rpName: getAppName(database),
    rpID,
    userName: user.username,
    userDisplayName: user.username,
    userID: new TextEncoder().encode(String(user.userId)),
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'preferred',
    },
    excludeCredentials: existingCredentials.map((credential) => ({ id: credential.credential_id })),
  });
}

async function verifyRegistration(
  credential: unknown,
  expectedChallenge: string,
  expectedOrigin: string,
  rpID: string,
): Promise<VerifiedRegistrationResponse> {
  const { verifyRegistrationResponse } = await loadWebAuthn();
  return verifyRegistrationResponse({
    response: credential as Parameters<typeof verifyRegistrationResponse>[0]['response'],
    expectedChallenge,
    expectedRPID: rpID,
    expectedOrigin,
  });
}

async function createAuthenticationOptions(database: CrowdsecDatabase, username: string | undefined, rpID: string) {
  let credentials: Array<{ credential_id: string }> = [];
  if (username) {
    const user = database.getAuthUserByUsername(username);
    if (user) {
      credentials = database.listWebAuthnCredentialsByUser(user.id);
    }
  }

  const { generateAuthenticationOptions } = await loadWebAuthn();
  return generateAuthenticationOptions({
    rpID,
    allowCredentials: credentials.length > 0
      ? credentials.map((credential) => ({ id: credential.credential_id }))
      : undefined,
    userVerification: 'preferred',
  });
}

async function verifyAuthentication(
  credential: unknown,
  expectedChallenge: string,
  expectedOrigin: string,
  rpID: string,
  storedCredential: {
    credentialId: string;
    publicKey: string;
    signCount: number;
  },
): Promise<VerifiedAuthenticationResponse> {
  const { verifyAuthenticationResponse } = await loadWebAuthn();
  return verifyAuthenticationResponse({
    response: credential as Parameters<typeof verifyAuthenticationResponse>[0]['response'],
    expectedChallenge,
    expectedRPID: rpID,
    expectedOrigin,
    credential: {
      id: storedCredential.credentialId,
      publicKey: toPlainUint8Array(fromBase64url(storedCredential.publicKey)),
      counter: storedCredential.signCount,
    },
  });
}

class OidcRuntime {
  private configuration: oidcClient.Configuration | null = null;
  private cacheKey = '';
  private jwks: { uri: string; keySet: ReturnType<typeof jose.createRemoteJWKSet> } | null = null;
  private probe: { key: string; startedAt: number; reachable: Promise<boolean> } | null = null;

  constructor(private readonly getConfig: () => EffectiveAuthConfig) {}

  get enabled(): boolean {
    const config = this.getConfig();
    return Boolean(config.oidcIssuerUrl && config.oidcClientId);
  }

  private get configKey(): string {
    const config = this.getConfig();
    return `${config.oidcIssuerUrl || ''}\n${config.oidcClientId || ''}\n${config.oidcClientSecret || ''}`;
  }

  private async discover(options?: oidcClient.DiscoveryRequestOptions): Promise<oidcClient.Configuration> {
    const config = this.getConfig();
    return oidcClient.discovery(
      new URL(config.oidcIssuerUrl!),
      config.oidcClientId!,
      config.oidcClientSecret || undefined,
      undefined,
      options,
    );
  }

  async getConfiguration(): Promise<oidcClient.Configuration> {
    if (!this.enabled) {
      throw new Error('OIDC is not configured');
    }
    const nextCacheKey = this.configKey;
    if (!this.configuration || this.cacheKey !== nextCacheKey) {
      this.configuration = await this.discover();
      this.cacheKey = nextCacheKey;
    }
    return this.configuration;
  }

  /**
   * Whether the provider answers right now, which the discovery result kept by getConfiguration
   * cannot tell. A recent answer is reused, so page loads neither wait on an outage nor add load.
   */
  isReachable(): Promise<boolean> {
    const key = this.configKey;
    if (this.probe?.key !== key || Date.now() - this.probe.startedAt >= OIDC_PROBE_REUSE_MS) {
      this.probe = {
        key,
        startedAt: Date.now(),
        reachable: this.discover({ timeout: OIDC_PROBE_TIMEOUT_SECONDS }).then(() => true, () => false),
      };
    }
    return this.probe.reachable;
  }

  async authorizationUrl(state: string, nonce: string, codeChallenge: string, redirectUri: string, prompt?: string): Promise<string> {
    const configuration = await this.getConfiguration();
    const config = this.getConfig();
    const authorizationEndpoint = configuration.serverMetadata().authorization_endpoint;
    if (!authorizationEndpoint) {
      throw new Error('OIDC provider has no authorization endpoint');
    }

    const params = new URLSearchParams({
      client_id: config.oidcClientId!,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: config.oidcScope,
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      ...(prompt ? { prompt } : {}),
    });
    return `${authorizationEndpoint}?${params.toString()}`;
  }

  /**
   * Builds the RP-Initiated Logout URL, or returns null when the provider does
   * not advertise an end_session_endpoint.
   */
  async endSessionUrl(postLogoutRedirectUri: string, idTokenHint?: string): Promise<string | null> {
    const configuration = await this.getConfiguration();
    if (!configuration.serverMetadata().end_session_endpoint) return null;
    const params: Record<string, string> = { post_logout_redirect_uri: postLogoutRedirectUri };
    if (idTokenHint) params.id_token_hint = idTokenHint;
    return oidcClient.buildEndSessionUrl(configuration, params).toString();
  }

  async handleCallback(currentUrl: URL, transaction: { state: string; nonce: string; codeVerifier: string }): Promise<{
    username: string;
    preferredUsername?: string;
    role: Role | null;
    issuer: string;
    subject: string;
    sessionId?: string;
    idToken?: string;
  } | null> {
    const configuration = await this.getConfiguration();
    const config = this.getConfig();
    const tokens = await oidcClient.authorizationCodeGrant(configuration, currentUrl, {
      pkceCodeVerifier: transaction.codeVerifier,
      expectedNonce: transaction.nonce,
      expectedState: transaction.state,
    });
    const idClaims = tokens.claims() as Record<string, unknown> | undefined;
    if (!idClaims) return null;
    const issuer = typeof idClaims.iss === 'string' ? idClaims.iss : '';
    const subject = typeof idClaims.sub === 'string' ? idClaims.sub : '';
    if (!issuer || !subject) return null;

    const userinfo = await this.fetchUserInfoClaims(configuration, tokens.access_token, subject);
    const resolved = resolveOidcClaims(idClaims, userinfo, config);
    if (!resolved) return null;

    return {
      username: resolved.username,
      preferredUsername: resolved.preferredUsername,
      role: resolved.role,
      issuer,
      subject,
      sessionId: typeof idClaims.sid === 'string' && idClaims.sid ? idClaims.sid : undefined,
      idToken: tokens.id_token,
    };
  }

  /**
   * Validates an OpenID Connect Back-Channel Logout token and returns the
   * identity whose sessions it ends, or null when the token is not acceptable.
   */
  async verifyLogoutToken(logoutToken: string): Promise<{
    issuer: string;
    subject?: string;
    sessionId?: string;
    tokenId: string;
    tokenExpiresAt: number;
  } | null> {
    const configuration = await this.getConfiguration();
    const config = this.getConfig();
    const metadata = configuration.serverMetadata();
    const jwksUri = metadata.jwks_uri;
    if (!jwksUri) {
      this.jwks = null;
    } else if (this.jwks?.uri !== jwksUri) {
      this.jwks = { uri: jwksUri, keySet: jose.createRemoteJWKSet(new URL(jwksUri)) };
    }
    const keySet = this.jwks?.keySet;

    try {
      const { payload } = await jose.jwtVerify(logoutToken, async (header, token) => {
        // Providers without a signing key use the client secret, as for their ID tokens.
        if (header.alg.startsWith('HS')) {
          if (!config.oidcClientSecret) throw new Error('HMAC-signed logout token, but no client secret is configured');
          return new TextEncoder().encode(config.oidcClientSecret);
        }
        if (!keySet) throw new Error('OIDC provider has no jwks_uri');
        return keySet(header, token);
      }, {
        issuer: metadata.issuer,
        audience: config.oidcClientId,
        maxTokenAge: LOGOUT_TOKEN_MAX_AGE_SECONDS,
        requiredClaims: ['iat', 'jti'],
      });

      if (!asObject(asObject(payload.events)?.[BACKCHANNEL_LOGOUT_EVENT])) throw new Error('missing back-channel logout event');
      if ('nonce' in payload) throw new Error('logout tokens must not contain a nonce');
      if (typeof payload.jti !== 'string' || !payload.jti) throw new Error('logout token has no token ID');
      const subject = typeof payload.sub === 'string' && payload.sub ? payload.sub : undefined;
      const sessionId = typeof payload.sid === 'string' && payload.sid ? payload.sid : undefined;
      if (!subject && !sessionId) throw new Error('logout token has neither sub nor sid');
      return {
        issuer: metadata.issuer,
        subject,
        sessionId,
        tokenId: payload.jti,
        // maxTokenAge accepts the boundary second; retain the replay marker through it.
        tokenExpiresAt: Math.ceil(payload.iat! + LOGOUT_TOKEN_MAX_AGE_SECONDS) + 1,
      };
    } catch (error) {
      console.warn(`Rejected OIDC back-channel logout token: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private async fetchUserInfoClaims(
    configuration: oidcClient.Configuration,
    accessToken: string | undefined,
    subject: string,
  ): Promise<Record<string, unknown> | undefined> {
    if (!configuration.serverMetadata().userinfo_endpoint) return undefined;
    if (typeof accessToken !== 'string' || !accessToken) return undefined;
    try {
      const userinfo = await oidcClient.fetchUserInfo(configuration, accessToken, subject);
      return userinfo as Record<string, unknown>;
    } catch (error) {
      console.warn('OIDC UserInfo fetch failed; falling back to ID token claims:', error);
      return undefined;
    }
  }
}

export function createDashboardAuth(options: {
  config: DashboardAuthConfig;
  database: CrowdsecDatabase;
  basePath: string;
  instanceReadOnly: boolean;
  /** IDs of the configured CrowdSec instances, in configuration order. */
  instanceIds?: readonly string[];
  writeDatabase?: DatabaseWrite;
  configEnvironmentOverrides?: readonly ConfigEnvironmentOverride[];
  recordAudit?: (context: HonoContext, event: AuditEvent) => void;
}): DashboardAuth {
  const { config, database, basePath, instanceReadOnly } = options;
  const configuredInstanceIds = [...(options.instanceIds ?? [])];
  const enabled = config.enabled ?? !database.isAuthMigrationDefaultDisabled();
  const cookiePath = getCookiePath(basePath);
  const sessionSecret = resolveSessionSecret(database, config.sessionSecret);
  const persistedSessionSecret = database.getMeta('auth_session_secret')?.value;
  const totpSecretEncryptionSecret = config.totpSecret || config.sessionSecret || sessionSecret;
  const passwordAccountFailureBuckets = new Map<string, AuthFailureBucket>();
  const totpFailureBuckets = new Map<string, AuthFailureBucket>();
  const writeDatabase: DatabaseWrite = options.writeDatabase
    ?? (async (operation) => operation());
  let activePasswordVerifications = 0;
  const webAuthnChallenges = new Map<string, {
    challenge: string; purpose: 'register' | 'login'; userId?: number; origin: string; expiresAt: number;
  }>();

  function issueWebAuthnChallenge(context: HonoContext, challenge: string, purpose: 'register' | 'login', userId?: number): void {
    const now = Date.now();
    for (const [id, entry] of webAuthnChallenges) {
      if (entry.expiresAt <= now) webAuthnChallenges.delete(id);
    }
    // Bound anonymous challenge storage. Evicting a pending ceremony only requires retrying it.
    if (webAuthnChallenges.size >= 10_000) webAuthnChallenges.delete(webAuthnChallenges.keys().next().value!);
    const id = crypto.randomBytes(32).toString('base64url');
    webAuthnChallenges.set(id, { challenge, purpose, userId, origin: getPublicOrigin(context), expiresAt: now + 300_000 });
    setShortCookie(context, CHALLENGE_COOKIE, id);
  }

  function consumeWebAuthnChallenge(context: HonoContext, purpose: 'register' | 'login', userId?: number): string | null {
    const id = getCookie(context, CHALLENGE_COOKIE);
    const entry = id ? webAuthnChallenges.get(id) : undefined;
    if (id) webAuthnChallenges.delete(id);
    deleteCookie(context, CHALLENGE_COOKIE, { path: cookiePath });
    if (!entry || entry.expiresAt <= Date.now() || entry.purpose !== purpose
      || entry.userId !== userId || entry.origin !== getPublicOrigin(context)) return null;
    return entry.challenge;
  }

  // Whether an enabled administrator can still sign in with a passkey, leaving out one credential
  // or every credential of one account (for example one that is about to lose admin access).
  function hasAdminPasskey(exclude: { credentialId?: number; userId?: number } = {}): boolean {
    return Boolean(database.db.prepare(`
      SELECT 1 FROM webauthn_credentials c JOIN auth_users u ON u.id = c.user_id
      WHERE u.role = 'admin' AND u.disabled = 0
        AND (u.auth_provider <> 'oidc' OR (u.password_hash IS NOT NULL AND u.password_hash <> ''))
        AND c.id <> ? AND u.id <> ? LIMIT 1
    `).get(exclude.credentialId ?? -1, exclude.userId ?? -1));
  }

  // While passkeys are the only sign-in method, some administrator must keep one. A passkey of a
  // read-only user does not help, because nobody could administer the instance with it.
  function wouldLockOutAdministrators(exclude: { credentialId?: number; userId?: number }): boolean {
    return isPasswordLoginDisabled() && !oidc.enabled && !hasAdminPasskey(exclude);
  }

  // Identities carry the issuer the provider reports, which discovery checks against the configured URL.
  function isCurrentOidcIssuer(issuer: string | null): boolean {
    const configured = getEffectiveConfig().oidcIssuerUrl;
    if (!issuer || !configured || !oidc.enabled) return false;
    try {
      return new URL(issuer).href === new URL(configured).href;
    } catch {
      return false;
    }
  }

  // Whether the account can administer the instance through either sign-in method. SSO admin access
  // only counts while its provider can still sign in.
  function isActiveAdmin(user: AuthUserRow): boolean {
    if (user.disabled) return false;
    return user.role === 'admin' || (isLinkedAccount(user) && user.oidc_role === 'admin' && isCurrentOidcIssuer(user.oidc_issuer));
  }

  function hasOtherActiveAdmin(user: AuthUserRow): boolean {
    return database.listAuthUsers().some((other) => other.id !== user.id && isActiveAdmin(other));
  }

  function isLastActiveAdmin(user: AuthUserRow): boolean {
    return isActiveAdmin(user) && !hasOtherActiveAdmin(user);
  }

  // Unlinking keeps the local role and removes the SSO role, which may be the last admin access.
  function wouldUnlinkRemoveLastAdmin(user: AuthUserRow): boolean {
    return user.role !== 'admin' && isLastActiveAdmin(user);
  }

  const managedOidcSettings = new Set<OidcSetting>(config.managedOidcSettings);

  // Values set by the application config win over values saved in Settings.
  function readOidcSetting(setting: OidcSetting, key: MutableAuthSettingKey): string | undefined {
    return managedOidcSettings.has(setting) ? undefined : readAuthSetting(database, key);
  }

  function getEffectiveConfig(): EffectiveAuthConfig {
    const encryptedClientSecret = readOidcSetting('oidcClientSecret', 'oidc_client_secret');
    const oidcClientSecret = encryptedClientSecret === undefined
      ? config.oidcClientSecret
      : encryptedClientSecret
        ? decryptSecret(encryptedClientSecret, sessionSecret)
        : undefined;

    return {
      oidcIssuerUrl: readOidcSetting('oidcIssuerUrl', 'oidc_issuer_url') ?? config.oidcIssuerUrl,
      oidcClientId: readOidcSetting('oidcClientId', 'oidc_client_id') ?? config.oidcClientId,
      oidcClientSecret,
      oidcScope: readOidcSetting('oidcScope', 'oidc_scope')?.trim() || config.oidcScope,
      oidcGroupsClaim: readOidcSetting('oidcGroupsClaim', 'oidc_groups_claim') || config.oidcGroupsClaim || 'groups',
      oidcAdminGroups: parseCsvList(readOidcSetting('oidcAdminGroups', 'oidc_admin_groups') ?? config.oidcAdminGroups.join(',')),
      oidcOperatorGroups: parseCsvList(readOidcSetting('oidcOperatorGroups', 'oidc_operator_groups') ?? config.oidcOperatorGroups.join(',')),
      oidcReadOnlyGroups: parseCsvList(readOidcSetting('oidcReadOnlyGroups', 'oidc_read_only_groups') ?? config.oidcReadOnlyGroups.join(',')),
      oidcUnmatchedRole: parseOidcUnmatchedRole(readOidcSetting('oidcUnmatchedRole', 'oidc_unmatched_role') ?? config.oidcUnmatchedRole),
      oidcEndSession: (readOidcSetting('oidcEndSession', 'oidc_end_session') ?? String(config.oidcEndSession ?? isOidcEndSessionLegacyDefault())) === 'true',
      oidcAutoLogin: (readOidcSetting('oidcAutoLogin', 'oidc_auto_login') ?? String(config.oidcAutoLogin)) === 'true',
      oidcBackchannelLogout: (readOidcSetting('oidcBackchannelLogout', 'oidc_backchannel_logout') ?? String(config.oidcBackchannelLogout)) === 'true',
      oidcAutoLinkUsername: (readOidcSetting('oidcAutoLinkUsername', 'oidc_auto_link_username') ?? String(config.oidcAutoLinkUsername)) === 'true',
    };
  }

  // auth.passwordLogin.enabled pins the setting from deployment config; unset leaves it managed in Settings.
  const passwordLoginManaged = config.passwordLoginEnabled !== null;
  let passwordLoginFallbackWarned = false;

  // Config cannot disable password login while no other sign-in method exists, so it falls back to enabled.
  function isPasswordLoginConfigFallbackActive(): boolean {
    if (config.passwordLoginEnabled !== false) return false;
    const fallback = !oidc.enabled && !hasAdminPasskey();
    if (fallback && !passwordLoginFallbackWarned) {
      console.warn('auth.passwordLogin.enabled is false, but neither OIDC nor an administrator passkey is configured; keeping password login enabled to avoid a lockout.');
    }
    passwordLoginFallbackWarned = fallback;
    return fallback;
  }

  function isPasswordLoginDisabled(): boolean {
    if (passwordLoginManaged) return config.passwordLoginEnabled === false && !isPasswordLoginConfigFallbackActive();
    return readAuthSetting(database, 'disable_password_login') === 'true';
  }

  // Settings fields locked by the application config, with where each one is set.
  function getManagedSettings(): Record<string, ManagedSettingSource> {
    const overrides = options.configEnvironmentOverrides ?? [];
    const sources: Record<string, ManagedSettingSource> = {};
    if (passwordLoginManaged) {
      sources.disablePasswordLogin = resolveManagedSettingSource(overrides, 'auth.passwordLogin.enabled');
    }
    for (const setting of managedOidcSettings) {
      sources[setting] = resolveManagedSettingSource(overrides, OIDC_SETTING_PATHS[setting]);
    }
    return sources;
  }

  function getPasswordLoginSettings() {
    return {
      disablePasswordLogin: isPasswordLoginDisabled(),
      passwordLoginManaged,
      passwordLoginFallback: isPasswordLoginConfigFallbackActive(),
    };
  }

  // End-session used to default to on. Installs that already used OIDC before it defaulted to off keep that
  // default; it applies only while neither the application config nor Settings sets a value.
  function isOidcEndSessionLegacyDefault(): boolean {
    return database.getMeta(OIDC_END_SESSION_LEGACY_DEFAULT_KEY)?.value === 'true';
  }

  const oidc = new OidcRuntime(getEffectiveConfig);
  if (database.getMeta(OIDC_END_SESSION_LEGACY_DEFAULT_KEY)?.value === 'pending') {
    database.setMeta(OIDC_END_SESSION_LEGACY_DEFAULT_KEY, oidc.enabled ? 'true' : 'false');
  }
  let oidcAutoLoginInactiveReason: string | null = null;

  // Auto-login only applies while SSO is the sole sign-in method. A configured but inactive
  // setting is logged once per change of the reason, not on every status request.
  function isOidcAutoLoginActive(): boolean {
    if (!getEffectiveConfig().oidcAutoLogin) {
      oidcAutoLoginInactiveReason = null;
      return false;
    }
    const unmetRequirements = [
      ...(enabled ? [] : ['authentication is disabled']),
      ...(oidc.enabled ? [] : ['OIDC is not configured']),
      ...(isPasswordLoginDisabled() ? [] : ['password login is enabled']),
    ];
    const reason = unmetRequirements.length > 0 ? unmetRequirements.join(', ') : null;
    if (reason && reason !== oidcAutoLoginInactiveReason) {
      console.warn(`OIDC auto-login is enabled but inactive because ${reason}. It requires OIDC to be configured and password login to be disabled.`);
    }
    oidcAutoLoginInactiveReason = reason;
    return !reason;
  }

  function getOidcAutoLoginSettings() {
    return {
      oidcAutoLogin: getEffectiveConfig().oidcAutoLogin,
      oidcAutoLoginActive: isOidcAutoLoginActive(),
    };
  }

  function decryptTotpSecret(value: string): string {
    const candidateSecrets = Array.from(new Set([
      totpSecretEncryptionSecret,
      config.sessionSecret,
      persistedSessionSecret,
      sessionSecret,
    ].filter((secret): secret is string => Boolean(secret))));

    let lastError: unknown;
    for (const secret of candidateSecrets) {
      try {
        return decryptSecret(value, secret);
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError) throw lastError;
    return decryptSecret(value, sessionSecret);
  }

  function isTotpEnabled(user: AuthUserRow | null | undefined): boolean {
    if (!user?.password_hash) return false;
    return Boolean(config.totpSeed || (user.totp_enabled && user.totp_secret));
  }

  function getTotpSeed(user: AuthUserRow): string | undefined {
    if (!user.password_hash) return undefined;
    if (user.totp_enabled && user.totp_secret) return decryptTotpSecret(user.totp_secret);
    return config.totpSeed;
  }

  function authThrottleResponse(context: HonoContext, retryAfterSeconds: number): Response {
    context.header('Retry-After', String(retryAfterSeconds));
    return context.json({ error: 'Too many authentication attempts. Try again later.' }, 429);
  }

  // Every password check shares the login's per-account throttle and concurrency limit,
  // so a session cannot be used to keep guessing a password the login endpoint has locked.
  async function verifyAccountPassword(
    username: string,
    password: string,
    passwordHash: string | null | undefined,
  ): Promise<{ valid: boolean; retryAfter: number | null }> {
    const accountAttemptKey = getAccountAttemptKey(username);
    const accountRetryAfter = getAuthThrottleRetryAfter(passwordAccountFailureBuckets, accountAttemptKey);
    if (accountRetryAfter !== null) return { valid: false, retryAfter: accountRetryAfter };
    if (activePasswordVerifications >= MAX_CONCURRENT_PASSWORD_VERIFICATIONS) return { valid: false, retryAfter: 1 };

    const hashToVerify = passwordHash || await DUMMY_PASSWORD_HASH_PROMISE;
    activePasswordVerifications += 1;
    let valid = false;
    try {
      valid = await verifyPassword(password, hashToVerify);
    } finally {
      activePasswordVerifications -= 1;
    }
    if (!passwordHash || !valid) {
      recordAuthFailure(passwordAccountFailureBuckets, accountAttemptKey, PASSWORD_MAX_FAILURES);
      return { valid: false, retryAfter: null };
    }
    clearAuthFailures(passwordAccountFailureBuckets, accountAttemptKey);
    return { valid: true, retryAfter: null };
  }

  // Checks a TOTP code under the per-user throttle and consumes its time step so it cannot be replayed.
  async function verifyAccountTotp(
    userId: number,
    code: string,
    secret: string,
  ): Promise<{ valid: boolean; retryAfter: number | null }> {
    const totpAttemptKey = String(userId);
    const totpRetryAfter = getAuthThrottleRetryAfter(totpFailureBuckets, totpAttemptKey);
    if (totpRetryAfter !== null) return { valid: false, retryAfter: totpRetryAfter };
    const verification = await verifyTotpCode(code, secret);
    if (
      !verification.valid
      || verification.timeStep === null
      || !await writeDatabase(() => database.updateAuthUserTotpLastStep(userId, verification.timeStep!))
    ) {
      recordAuthFailure(totpFailureBuckets, totpAttemptKey, TOTP_MAX_FAILURES);
      return { valid: false, retryAfter: null };
    }
    clearAuthFailures(totpFailureBuckets, totpAttemptKey);
    return { valid: true, retryAfter: null };
  }

  // Asks the account holder for the password and authenticator code before a sign-in method
  // changes, under the login's throttles. Returns the refusal, if any.
  async function verifyAccountHolder(context: HonoContext, user: AuthUserRow): Promise<Response | null> {
    const body = asObject(await context.req.json().catch(() => null));
    const password = typeof body?.password === 'string' ? body.password : '';
    const totpCode = typeof body?.totpCode === 'string' ? normalizeTotpCode(body.totpCode) : '';
    if (!password) return context.json({ error: 'Current password required' }, 400);
    if (password.length > 1024) return context.json({ error: 'Current password is incorrect' }, 401);
    const passwordCheck = await verifyAccountPassword(user.username, password, user.password_hash);
    if (passwordCheck.retryAfter !== null) return authThrottleResponse(context, passwordCheck.retryAfter);
    if (!passwordCheck.valid) return context.json({ error: 'Current password is incorrect' }, 401);
    const totpSeed = getTotpSeed(user);
    if (totpSeed) {
      if (!totpCode) return context.json({ error: 'Authenticator code required' }, 400);
      const totpCheck = await verifyAccountTotp(user.id, totpCode, totpSeed);
      if (totpCheck.retryAfter !== null) return authThrottleResponse(context, totpCheck.retryAfter);
      if (!totpCheck.valid) return context.json({ error: 'Invalid authenticator code' }, 400);
    }
    return null;
  }

  function createSession(
    context: HonoContext,
    user: AuthUserRow | SessionData,
    authMethod?: AuthMethod,
    authenticatedAt?: number,
    oidcSessionId?: string,
    sessionId: string = crypto.randomUUID(),
  ): void {
    const now = Math.floor(Date.now() / 1000);
    const userId = 'id' in user ? user.id : user.userId;
    const persistedUser = 'id' in user ? user : database.getAuthUserById(userId);
    const effectiveAuthMethod = authMethod || ('authMethod' in user ? user.authMethod : undefined);
    const sessionLifetime = effectiveAuthMethod === 'oidc'
      ? OIDC_SESSION_LIFETIME_SECONDS
      : SESSION_LIFETIME_SECONDS;
    const absoluteStart = authenticatedAt || now;
    // Without a provider session ID, back-channel logout can only match this session by its identity's version.
    const oidcLogoutVersion = effectiveAuthMethod === 'oidc' && !oidcSessionId && persistedUser?.oidc_issuer && persistedUser.oidc_subject
      ? database.getOidcLogoutVersion(persistedUser.oidc_issuer, persistedUser.oidc_subject)
      : undefined;
    const linkedSso = effectiveAuthMethod === 'oidc' && isLinkedAccount(persistedUser);
    const token = signSession({
      jti: sessionId,
      userId,
      username: user.username,
      role: linkedSso ? normalizeLinkedSsoRole(persistedUser?.oidc_role) : user.role,
      authMethod: effectiveAuthMethod,
      sessionVersion: persistedUser?.session_version || 1,
      authenticatedAt: absoluteStart,
      ...(oidcSessionId ? { sid: oidcSessionId } : {}),
      ...(oidcLogoutVersion ? { oidcLogoutVersion } : {}),
      ...(linkedSso ? { oidcSessionVersion: persistedUser?.oidc_session_version } : {}),
      iat: now,
      exp: Math.min(now + sessionLifetime, absoluteStart + sessionLifetime),
    }, sessionSecret);
    setCookie(context, SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: isSecureRequest(context),
      maxAge: SESSION_LIFETIME_SECONDS,
      path: cookiePath,
    });
  }

  function clearSession(context: HonoContext): void {
    deleteCookie(context, SESSION_COOKIE, { path: cookiePath });
  }

  function getSession(context: HonoContext): SessionData | null {
    if (!enabled) return { userId: 0, username: 'disabled-auth', role: 'admin' };
    const telegramAccount = context.env && typeof context.env === 'object' ? telegramRequests.get(context.env as object) : undefined;
    if (telegramAccount) return getTelegramSession(telegramAccount.userId, telegramAccount.kind);
    const token = getCookie(context, SESSION_COOKIE);
    if (!token) return null;
    const session = verifySessionToken(token, sessionSecret);
    if (!session) return null;
    if (database.isAuthSessionRevoked(session.sessionId)) return null;
    if (
      session.authMethod === 'oidc'
      && (!session.issuedAt || session.issuedAt + OIDC_SESSION_LIFETIME_SECONDS < Math.floor(Date.now() / 1000))
    ) return null;
    const user = database.getAuthUserById(session.userId);
    if (!user || user.disabled || (session.sessionVersion || 1) !== (user.session_version || 1)) return null;
    if (session.authMethod === 'oidc' && user.auth_provider !== 'oidc') return null;
    const linkedSso = session.authMethod === 'oidc' && isLinkedAccount(user);
    if (linkedSso && session.oidcSessionVersion !== user.oidc_session_version) return null;
    if (session.authMethod === 'oidc' && user.oidc_issuer) {
      if (session.sid) {
        if (database.isOidcSessionRevoked(user.oidc_issuer, session.sid)) return null;
      } else if (
        user.oidc_subject
        && session.oidcLogoutVersion !== database.getOidcLogoutVersion(user.oidc_issuer, user.oidc_subject)
      ) return null;
    }
    if (session.authMethod === 'passkey' && user.auth_provider === 'oidc' && !user.password_hash) return null;
    const role = linkedSso ? normalizeLinkedSsoRole(user.oidc_role) : user.role;
    const instanceScope = resolveInstanceScope(user, role);
    return {
      userId: user.id,
      username: user.username,
      role,
      authMethod: session.authMethod,
      ...(session.authMethod === 'password' && user.password_change_required ? { passwordChangeRequired: true } : {}),
      ...(linkedSso ? { linkedSso } : {}),
      ...(instanceScope ? { instanceScope } : {}),
    };
  }

  const telegramRequests = new WeakMap<object, { userId: number; kind: TelegramAuthKind }>();

  function createTelegramRequestEnv(userId: number, kind: TelegramAuthKind): object {
    const env = {};
    telegramRequests.set(env, { userId, kind });
    return env;
  }

  function getTelegramSession(userId: number, kind: TelegramAuthKind): SessionData | null {
    if (!enabled) return null;
    const user = database.getAuthUserById(userId);
    if (!user || user.disabled) return null;
    const linked = isLinkedAccount(user);
    // An account that lost its SSO identity, or whose identity was denied, has no SSO access left.
    // Neither has one whose identity came from a provider that is no longer the configured one.
    if (kind === 'sso' && (user.auth_provider !== 'oidc' || (linked && !user.oidc_role) || !isCurrentOidcIssuer(user.oidc_issuer))) return null;
    if (kind === 'local' && isOidcOnlyAccount(user)) return null;
    const linkedSso = kind === 'sso' && linked;
    const role = linkedSso ? normalizeLinkedSsoRole(user.oidc_role) : user.role;
    const instanceScope = resolveInstanceScope(user, role);
    return {
      userId: user.id,
      username: user.username,
      role,
      ...(kind === 'local' && user.password_change_required ? { passwordChangeRequired: true } : {}),
      ...(linkedSso ? { linkedSso } : {}),
      ...(instanceScope ? { instanceScope } : {}),
      source: 'telegram',
    };
  }

  function getAccountHolder(context: HonoContext): AccountHolder | null {
    const session = getSession(context);
    if (!enabled || !session || session.source) return null;
    const user = database.getAuthUserById(session.userId);
    if (!user) return null;
    const token = verifySessionToken(getCookie(context, SESSION_COOKIE) ?? '', sessionSecret);
    const age = Math.floor(Date.now() / 1000) - (token?.authenticatedAt ?? 0);
    const kind = session.authMethod === 'oidc' ? 'sso' : 'local';
    return {
      user,
      kind,
      reauth: age >= 0 && age <= RECENT_SIGN_IN_SECONDS ? 'none' : kind === 'sso' ? 'sso' : 'password',
      totpEnabled: isTotpEnabled(user),
    };
  }

  async function confirmAccountHolder(context: HonoContext): Promise<Response | null> {
    const holder = getAccountHolder(context);
    if (!holder) return context.json({ error: 'Not authenticated' }, 401);
    if (holder.reauth === 'none') return null;
    if (holder.reauth === 'sso') {
      return context.json({ error: 'Sign in again to confirm this change', code: 'REAUTH_REQUIRED' }, 403);
    }
    return verifyAccountHolder(context, holder.user);
  }

  // Instances removed from the configuration drop out of a stored scope. A stored scope stays a
  // limit even when it names every configured instance, so removing an instance from the
  // configuration, or adding one, never widens what the account may see.
  function resolveInstanceScope(user: Pick<AuthUserRow, 'id' | 'username' | 'instance_scope_json'>, role: Role): string[] | undefined {
    if (role === 'admin') return undefined;
    const { scope, invalid } = parseStoredInstanceScope(user.instance_scope_json);
    if (invalid) warnInvalidInstanceScope(user);
    if (!scope) return undefined;
    return configuredInstanceIds.filter((id) => scope.includes(id));
  }

  // Sessions are resolved on every request; each damaged value is reported once.
  const reportedInvalidInstanceScopes = new Set<string>();
  function warnInvalidInstanceScope(user: Pick<AuthUserRow, 'id' | 'username' | 'instance_scope_json'>): void {
    const key = `${user.id}\u0000${user.instance_scope_json}`;
    if (reportedInvalidInstanceScopes.has(key)) return;
    reportedInvalidInstanceScopes.add(key);
    console.warn(`User "${user.username}" has an invalid stored instance scope and is denied every CrowdSec instance until an administrator sets its instance access again.`);
  }

  // Validates an instance scope from the user API: null for every instance, or configured IDs.
  function parseInstanceScopeInput(value: unknown): { scope: string[] | null } | { error: string } {
    if (value === null) return { scope: null };
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
      return { error: 'instanceScope must be null or a list of instance IDs' };
    }
    const unknown = value.filter((id) => !configuredInstanceIds.includes(id));
    if (unknown.length > 0) return { error: `Unknown CrowdSec instance: ${unknown.join(', ')}` };
    const scope = configuredInstanceIds.filter((id) => value.includes(id));
    if (scope.length === 0) return { error: 'Choose at least one CrowdSec instance' };
    // A list stays a limit even when it names every configured instance: only null, the
    // "All instances" choice, gives instances added later and the instance-wide notifications.
    return { scope };
  }

  function refreshSessionIfNeeded(context: HonoContext, session: SessionData): void {
    const token = getCookie(context, SESSION_COOKIE);
    if (!token) return;
    const payload = verifySessionToken(token, sessionSecret);
    if (!payload?.issuedAt || payload.authMethod === 'oidc') return;
    const age = Math.floor(Date.now() / 1000) - payload.issuedAt;
    if (age > SESSION_REFRESH_AFTER_SECONDS) {
      createSession(context, session, undefined, payload.authenticatedAt, undefined, payload.sessionId);
    }
  }

  function getPermissions(context: HonoContext): DashboardPermissions {
    const session = getSession(context);
    // Read-only mode turns every role into a viewer. A missing session also gets no write access.
    const mode: Role = instanceReadOnly || !session ? 'read-only' : session.role;
    return {
      mode,
      can_manage_enforcement: mode === 'admin',
      can_delete_decision: mode === 'admin' || mode === 'operator',
      can_manage_settings: mode === 'admin',
    };
  }

  async function ensureAuth(context: HonoContext, next: HonoNext): Promise<Response | void> {
    if (!enabled) {
      await next();
      return;
    }

    const session = getSession(context);
    if (!session) {
      return context.json({ error: 'Unauthorized' }, 401);
    }
    context.header(SESSION_ROLE_HEADER, session.role);
    if (session.passwordChangeRequired) {
      return context.json({ error: 'Change your password to continue', code: 'PASSWORD_CHANGE_REQUIRED' }, 403);
    }
    if (session.instanceScope?.length === 0) {
      return context.json({ error: 'No CrowdSec instance is assigned to this account', code: 'NO_INSTANCE_ACCESS' }, 403);
    }

    context.set('user', session);
    refreshSessionIfNeeded(context, session);
    await next();
  }

  function setShortCookie(context: HonoContext, name: string, value: string, sameSite: 'Strict' | 'Lax' = 'Strict'): void {
    setCookie(context, name, value, {
      httpOnly: true,
      sameSite,
      secure: isSecureRequest(context),
      maxAge: 300,
      path: cookiePath,
    });
  }

  // Display preferences each user saves for themselves; the browser applies them after sign-in.
  function getPersonalPreferences(userId: number): { language?: string; theme?: string } {
    const { language, theme } = database.getUserPreferences(userId);
    return { ...(language ? { language } : {}), ...(theme ? { theme } : {}) };
  }

  function passwordChangeRequiredResponse(context: HonoContext): Response {
    return context.json({ error: 'Change your password to continue', code: 'PASSWORD_CHANGE_REQUIRED' }, 403);
  }

  // Sign-in links are managed from local sessions, never with the identity provider alone.
  function requireLocalSession(context: HonoContext): SessionData | Response {
    const session = getSession(context);
    if (!session || !enabled) return context.json({ error: 'Not authenticated' }, 401);
    if (session.authMethod !== 'password' && session.authMethod !== 'passkey') {
      return context.json({ error: 'Sign in with your password or a passkey to manage the SSO link' }, 403);
    }
    if (session.passwordChangeRequired) return passwordChangeRequiredResponse(context);
    return session;
  }

  // Passkeys are local credentials, so an SSO session on a linked account cannot reach them either.
  function passkeysUnavailableResponse(context: HonoContext, session: SessionData, user: AuthUserRow | null): Response | null {
    if (isOidcOnlyAccount(user)) return context.json({ error: 'Passkeys are unavailable for OIDC-only accounts' }, 403);
    if (session.linkedSso) return context.json({ error: 'Sign in with your password or a passkey to manage passkeys' }, 403);
    return null;
  }

  function setOidcTransactionCookie(context: HonoContext, name: string, value: OidcLinkIntent | OidcLinkPending | { purpose: 'oidc-return-to'; state: string; returnTo: string; exp: number }): void {
    // Lax: transaction cookies must come back with the redirect from the identity provider.
    setShortCookie(context, name, signShortValue(base64url(JSON.stringify(value)), sessionSecret), 'Lax');
  }

  function readOidcTransactionCookie(context: HonoContext, name: string, purpose: string): Record<string, unknown> | null {
    const encoded = verifyShortValue(getCookie(context, name), sessionSecret);
    if (!encoded) return null;
    try {
      const parsed = asObject(JSON.parse(fromBase64url(encoded).toString('utf8')));
      return parsed?.purpose === purpose
        && typeof parsed.exp === 'number'
        && parsed.exp >= Math.floor(Date.now() / 1000)
        ? parsed
        : null;
    } catch {
      return null;
    }
  }

  function readOidcLinkIntent(context: HonoContext, state: string | undefined): OidcLinkIntent | null {
    const intent = readOidcTransactionCookie(context, OIDC_LINK_INTENT_COOKIE, 'oidc-link-intent');
    // A sign-in started after this link replaced the state, so it stays a sign-in.
    return intent && state && intent.state === state ? intent as unknown as OidcLinkIntent : null;
  }

  // The pending link of this account; a changed session version invalidates it.
  function readOidcLinkPending(context: HonoContext, user: AuthUserRow): OidcLinkPending | null {
    const pending = readOidcTransactionCookie(context, OIDC_LINK_PENDING_COOKIE, 'oidc-link-pending');
    return pending && pending.userId === user.id && pending.sessionVersion === user.session_version
      ? pending as unknown as OidcLinkPending
      : null;
  }

  // The separate SSO account that confirming this link would merge.
  function getOidcLinkMergeTarget(pending: OidcLinkPending, user: AuthUserRow): AuthUserRow | null {
    const owner = database.getAuthUserByOidcIdentity(pending.issuer, pending.subject);
    return owner && owner.id !== user.id && isOidcOnlyAccount(owner) ? owner : null;
  }

  // Names what a confirmation form showed: the attempt, and the account it warned would be merged.
  function getOidcLinkConfirmationId(pending: OidcLinkPending, user: AuthUserRow): string {
    const mergeTarget = getOidcLinkMergeTarget(pending, user);
    return mergeTarget ? `${pending.attempt}:${mergeTarget.id}` : pending.attempt;
  }

  function oidcLinkOutcomeUrl(context: HonoContext, outcome: string): string {
    return `${getPublicOrigin(context)}${basePath}/settings?oidcLink=${outcome}`;
  }

  // A failed SSO sign-in returns to the login page with a fixed reason code; details stay in the server log.
  function oidcLoginErrorUrl(context: HonoContext, reason: 'expired' | 'failed' | 'denied' | 'unavailable', returnTo?: string | null): string {
    const params = new URLSearchParams({ oidcError: reason });
    if (returnTo) params.set('returnTo', returnTo);
    return `${getPublicOrigin(context)}${basePath}/login?${params}`;
  }

  // The provider confirmed an identity for a link in progress. Nothing changes yet: the identity
  // waits in a cookie until the account holder has seen it and confirmed the link.
  function holdOidcLinkForConfirmation(
    context: HonoContext,
    intent: OidcLinkIntent,
    identity: { issuer: string; subject: string; username: string; role: Role | null },
  ): string {
    const session = getSession(context);
    const user = session ? database.getAuthUserById(session.userId) : null;
    if (
      !session
      || (session.authMethod !== 'password' && session.authMethod !== 'passkey')
      || !user
      || user.id !== intent.userId
      || user.session_version !== intent.sessionVersion
    ) {
      return oidcLinkOutcomeUrl(context, 'session');
    }
    if (!identity.role) {
      console.warn(`OIDC user "${identity.username}" matched no configured group and cannot be linked`);
      return oidcLinkOutcomeUrl(context, 'denied');
    }
    const owner = database.getAuthUserByOidcIdentity(identity.issuer, identity.subject);
    if (owner && owner.id !== user.id) {
      if (!isOidcOnlyAccount(owner)) return oidcLinkOutcomeUrl(context, 'taken');
      if (owner.disabled) return oidcLinkOutcomeUrl(context, 'disabled');
    }
    setOidcTransactionCookie(context, OIDC_LINK_PENDING_COOKIE, {
      purpose: 'oidc-link-pending',
      attempt: crypto.randomUUID(),
      userId: user.id,
      sessionVersion: intent.sessionVersion,
      issuer: identity.issuer,
      subject: identity.subject,
      username: identity.username,
      role: identity.role,
      exp: Math.floor(Date.now() / 1000) + OIDC_LINK_MAX_AGE_SECONDS,
    });
    return oidcLinkOutcomeUrl(context, 'confirm');
  }

  // An unreachable provider is temporary, so only a different or removed one makes a link stale.
  async function getOidcLinkProviderStatus(issuer: string): Promise<'current' | 'changed' | 'unavailable'> {
    if (!isCurrentOidcIssuer(issuer)) return 'changed';
    return await oidc.isReachable() ? 'current' : 'unavailable';
  }

  // Off by default: this trusts a username the provider reports, so the account's local
  // credentials and role stay out of its reach. Returns the account that was linked.
  function autoLinkOidcUser(identity: OidcUserUpsertParams): AuthUserRow | null {
    if (!identity.preferredUsername || !getEffectiveConfig().oidcAutoLinkUsername) return null;
    const owner = database.getAuthUserByOidcIdentity(identity.issuer, identity.subject);
    if (owner && !isOidcOnlyAccount(owner)) return null;
    const target = database.findOidcAutoLinkTarget(identity.preferredUsername);
    return target && database.linkOidcIdentity(target.id, identity, 'username') ? database.getAuthUserById(target.id) : null;
  }

  // Returns the administrator's session, or the response that rejects the request.
  function requireAdmin(context: HonoContext, write: boolean): SessionData | Response {
    const session = getSession(context);
    if (!session || !enabled) return context.json({ error: 'Not authenticated' }, 401);
    if (session.passwordChangeRequired) return passwordChangeRequiredResponse(context);
    if (session.role !== 'admin') return context.json({ error: 'Administrator access required', code: 'FORBIDDEN' }, 403);
    if (write && instanceReadOnly) return context.json({ error: 'Read-only mode is enabled', code: 'READ_ONLY' }, 403);
    return session;
  }

  function serializeUser(user: AuthUserRow & { passkey_count?: number }, session: SessionData) {
    const telegram = database.getTelegramLink(user.id);
    return {
      ...(telegram && !telegram.ended_at
        ? { telegram: { name: telegram.telegram_name, username: telegram.telegram_username, linkedAt: telegram.linked_at } }
        : {}),
      id: user.id,
      username: user.username,
      role: user.role,
      // Accounts that only sign in through the identity provider get their role from it on every sign-in.
      source: isOidcOnlyAccount(user) ? 'oidc' as const : 'local' as const,
      disabled: Boolean(user.disabled),
      passwordChangeRequired: Boolean(user.password_change_required),
      totpEnabled: Boolean(user.totp_enabled && user.totp_secret),
      passkeyCount: user.passkey_count ?? database.listWebAuthnCredentialsByUser(user.id).length,
      // The SSO identity of a local account that can use both sign-in methods.
      oidcLink: summarizeOidcLink(user),
      createdAt: user.created_at,
      lastLoginAt: user.last_login_at,
      lastLoginMethod: user.last_login_method,
      // The instances the account is limited to, or null for every instance. Unused for administrators.
      instanceScope: storedScopeForDisplay(user.instance_scope_json),
      current: user.id === session.userId,
    };
  }

  // An invalid stored scope shows as an empty list: the account sees nothing until it is set again.
  function storedScopeForDisplay(stored: string | null): string[] | null {
    const { scope } = parseStoredInstanceScope(stored);
    return scope ? configuredInstanceIds.filter((id) => scope.includes(id)) : null;
  }

  function recordUserAudit(context: HonoContext, action: AuditEvent['action'], user: Pick<AuthUserRow, 'id' | 'username'>, details: Record<string, unknown> = {}): void {
    options.recordAudit?.(context, { action, outcome: 'success', target_user_id: user.id, target_username: user.username, ...details });
  }

  // The request of a sign-in carries no session yet, so the account is named in the entry itself.
  function recordSignInAudit(context: HonoContext, user: AuthUserRow, method: AuthMethod): void {
    const role = method === 'oidc' && isLinkedAccount(user) ? normalizeLinkedSsoRole(user.oidc_role) : user.role;
    options.recordAudit?.(context, { action: 'user.login', outcome: 'success', user: user.username, role, method, target_user_id: user.id });
  }

  function recordSignInFailureAudit(
    context: HonoContext,
    username: string | undefined,
    method: AuthMethod,
    reason: 'invalid-credentials' | 'invalid-totp' | 'disabled' | 'throttled' | 'verification-failed' | 'oidc-only' | 'denied' | 'failed',
    details: Record<string, unknown> = {},
  ): void {
    options.recordAudit?.(context, { action: 'user.login', outcome: 'failure', user: username || 'unknown', method, reason, ...details });
  }

  function registerUserRoutes(auth: Hono): void {
    type UserMutation =
      | { error: string; status: 400 | 404 | 409 }
      | { user: AuthUserRow };

    // Looks up the account an administrator acts on and applies the rules every change shares.
    function getManagedUser(
      id: number,
      session: SessionData,
      localOnly: boolean,
      selfError = 'You cannot change your own account here',
    ): UserMutation {
      const user = Number.isInteger(id) ? database.getAuthUserById(id) : null;
      if (!user) return { error: 'User not found', status: 404 };
      if (user.id === session.userId) return { error: selfError, status: 400 };
      if (localOnly && isOidcOnlyAccount(user)) {
        return { error: 'OIDC users are managed by the identity provider', status: 400 };
      }
      return { user };
    }

    auth.get('/users', (context) => {
      const session = requireAdmin(context, false);
      if (session instanceof Response) return session;
      return context.json({
        users: database.listAuthUsers().map((user) => serializeUser(user, session)),
        totpManagedByConfig: Boolean(config.totpSeed),
      });
    });

    auth.post('/users', async (context) => {
      const session = requireAdmin(context, true);
      if (session instanceof Response) return session;
      const body = asObject(await context.req.json().catch(() => null));
      const username = typeof body?.username === 'string' ? body.username.trim() : '';
      const password = typeof body?.password === 'string' ? body.password : '';
      const role = parseRole(body?.role);
      if (!username || !password) return context.json({ error: 'Username and password required' }, 400);
      if (username.length > 128 || password.length > 1024) return context.json({ error: 'Username or password is too long' }, 400);
      if (!role) return context.json({ error: 'Invalid role' }, 400);
      const instanceScope = body && 'instanceScope' in body ? parseInstanceScopeInput(body.instanceScope) : { scope: null };
      if ('error' in instanceScope) return context.json({ error: instanceScope.error }, 400);
      const passwordError = validatePassword(password);
      if (passwordError) return context.json({ error: passwordError }, 400);

      const passwordHash = await hashPassword(password);
      const user = await writeDatabase(() => {
        if (database.getAuthUserByUsername(username)) return null;
        const userId = database.createAuthUser({
          username,
          passwordHash,
          role,
          authProvider: 'password',
          passwordChangeRequired: body?.requirePasswordChange !== false,
          // Automatic linking only covers accounts that existed before it was turned on.
          oidcAutoLinkBlocked: getEffectiveConfig().oidcAutoLinkUsername,
          instanceScope: instanceScope.scope,
        });
        return database.getAuthUserById(userId)!;
      });
      if (!user) return context.json({ error: 'A user with this username already exists' }, 409);
      recordUserAudit(context, 'user.create', user, {
        target_role: user.role,
        ...(instanceScope.scope ? { target_instance_scope: instanceScope.scope } : {}),
      });
      return context.json({ status: 'ok', user: serializeUser(user, session) }, 201);
    });

    auth.patch('/users/:id', async (context) => {
      const session = requireAdmin(context, true);
      if (session instanceof Response) return session;
      const body = asObject(await context.req.json().catch(() => null));
      if (!body) return context.json({ error: 'Invalid request body' }, 400);
      const role = 'role' in body ? parseRole(body.role) : undefined;
      if (role === null) return context.json({ error: 'Invalid role' }, 400);
      if ('disabled' in body && typeof body.disabled !== 'boolean') return context.json({ error: 'Invalid disabled value' }, 400);
      const instanceScope = 'instanceScope' in body ? parseInstanceScopeInput(body.instanceScope) : undefined;
      if (instanceScope && 'error' in instanceScope) return context.json({ error: instanceScope.error }, 400);
      const disabled = typeof body.disabled === 'boolean' ? body.disabled : undefined;

      const result = await writeDatabase((): UserMutation => {
        const managed = getManagedUser(Number(context.req.param('id')), session, true);
        if ('error' in managed) return managed;
        const { user } = managed;
        const losesAdmin = isActiveAdmin(user) && ((role !== undefined && role !== 'admin' && user.role === 'admin') || disabled === true);
        if (losesAdmin && isLastActiveAdmin(user)) {
          return { error: 'At least one active administrator is required', status: 400 };
        }
        if (losesAdmin && wouldLockOutAdministrators({ userId: user.id })) {
          return { error: 'Enable password login or configure OIDC before removing the last administrator with a passkey', status: 400 };
        }
        database.transaction<void>(() => {
          if (role) database.updateAuthUserRole(user.id, role);
          if (disabled !== undefined) database.setAuthUserDisabled(user.id, disabled);
          if (instanceScope) database.updateAuthUserInstanceScope(user.id, instanceScope.scope);
        })(undefined);
        return { user: database.getAuthUserById(user.id)! };
      });
      if ('error' in result) return context.json({ error: result.error }, result.status);
      const { user } = result;
      recordUserAudit(context, 'user.update', user, {
        ...(role ? { target_role: role } : {}),
        ...(disabled !== undefined ? { disabled } : {}),
        ...(instanceScope ? { target_instance_scope: instanceScope.scope ?? 'all' } : {}),
      });
      return context.json({ status: 'ok', user: serializeUser(user, session) });
    });

    auth.post('/users/:id/password', async (context) => {
      const session = requireAdmin(context, true);
      if (session instanceof Response) return session;
      const body = asObject(await context.req.json().catch(() => null));
      const password = typeof body?.password === 'string' ? body.password : '';
      if (!password) return context.json({ error: 'Password required' }, 400);
      if (password.length > 1024) return context.json({ error: 'Password is too long' }, 400);
      const passwordError = validatePassword(password);
      if (passwordError) return context.json({ error: passwordError }, 400);
      const changeRequired = body?.requirePasswordChange !== false;

      const passwordHash = await hashPassword(password);
      const result = await writeDatabase((): UserMutation => {
        const managed = getManagedUser(Number(context.req.param('id')), session, true);
        if ('error' in managed) return managed;
        database.resetAuthUserPassword(managed.user.id, passwordHash, changeRequired);
        return { user: database.getAuthUserById(managed.user.id)! };
      });
      if ('error' in result) return context.json({ error: result.error }, result.status);
      const { user } = result;
      recordUserAudit(context, 'user.password-reset', user, { password_change_required: changeRequired });
      return context.json({ status: 'ok', user: serializeUser(user, session) });
    });

    auth.post('/users/:id/reset-mfa', async (context) => {
      const session = requireAdmin(context, true);
      if (session instanceof Response) return session;
      const result = await writeDatabase((): UserMutation => {
        const managed = getManagedUser(Number(context.req.param('id')), session, true);
        if ('error' in managed) return managed;
        if (managed.user.role === 'admin' && !managed.user.disabled && wouldLockOutAdministrators({ userId: managed.user.id })) {
          return { error: 'Enable password login or configure OIDC before removing the passkeys of the last administrator with one', status: 400 };
        }
        database.resetAuthUserSecondFactors(managed.user.id);
        return { user: database.getAuthUserById(managed.user.id)! };
      });
      if ('error' in result) return context.json({ error: result.error }, result.status);
      const { user } = result;
      recordUserAudit(context, 'user.mfa-reset', user);
      return context.json({ status: 'ok', user: serializeUser(user, session) });
    });

    auth.post('/users/:id/unlink-oidc', async (context) => {
      const session = requireAdmin(context, true);
      if (session instanceof Response) return session;
      const result = await writeDatabase((): UserMutation => {
        const managed = getManagedUser(Number(context.req.param('id')), session, true, 'Use your profile to unlink your own SSO identity');
        if ('error' in managed) return managed;
        if (!isLinkedAccount(managed.user)) return { error: 'This account has no linked SSO identity', status: 400 };
        if (wouldUnlinkRemoveLastAdmin(managed.user)) return { error: 'At least one active administrator is required', status: 400 };
        database.unlinkOidcIdentity(managed.user.id);
        return { user: managed.user };
      });
      if ('error' in result) return context.json({ error: result.error }, result.status);
      const { user } = result;
      recordUserAudit(context, 'user.oidc-unlink', user, { issuer: user.oidc_issuer, oidc_username: user.oidc_username });
      return context.json({ status: 'ok', user: serializeUser(database.getAuthUserById(user.id)!, session) });
    });

    auth.post('/users/:id/telegram-disconnect', async (context) => {
      const session = requireAdmin(context, true);
      if (session instanceof Response) return session;
      const result = await writeDatabase((): UserMutation => {
        const managed = getManagedUser(Number(context.req.param('id')), session, false, 'Use your profile to disconnect your own Telegram account');
        if ('error' in managed) return managed;
        if (!database.endTelegramLink(managed.user.id, 'disconnected')) return { error: 'This account has no connected Telegram account', status: 400 };
        return managed;
      });
      if ('error' in result) return context.json({ error: result.error }, result.status);
      recordUserAudit(context, 'user.telegram-unlink', result.user);
      return context.json({ status: 'ok', user: serializeUser(result.user, session) });
    });

    auth.delete('/users/:id', async (context) => {
      const session = requireAdmin(context, true);
      if (session instanceof Response) return session;
      const result = await writeDatabase((): UserMutation => {
        const managed = getManagedUser(Number(context.req.param('id')), session, false, 'You cannot delete your own account');
        if ('error' in managed) return managed;
        if (isLastActiveAdmin(managed.user)) return { error: 'At least one active administrator is required', status: 400 };
        if (managed.user.role === 'admin' && !managed.user.disabled && wouldLockOutAdministrators({ userId: managed.user.id })) {
          return { error: 'Enable password login or configure OIDC before deleting the last administrator with a passkey', status: 400 };
        }
        database.deleteAuthUser(managed.user.id);
        return { user: managed.user };
      });
      if ('error' in result) return context.json({ error: result.error }, result.status);
      const { user } = result;
      recordUserAudit(context, 'user.delete', user, { target_source: isOidcOnlyAccount(user) ? 'oidc' : 'local' });
      return context.json({ status: 'ok' });
    });
  }

  function registerRoutes(app: Hono): void {
    const auth = new Hono();

    // These routes check the session themselves instead of using ensureAuth.
    auth.use('*', async (context, next) => {
      const session = enabled ? getSession(context) : null;
      if (session) context.header(SESSION_ROLE_HEADER, session.role);
      await next();
    });

    auth.get('/status', (context) => {
      const session = getSession(context);
      const user = session ? database.getAuthUserById(session.userId) : null;
      return context.json({
        authEnabled: enabled,
        // With password login disabled, the first OIDC sign-in bootstraps the instance instead.
        setupRequired: enabled && !isPasswordLoginDisabled() && database.countAuthUsers() === 0,
        authenticated: !enabled || Boolean(session),
        user: enabled ? session : null,
        authMethod: enabled ? session?.authMethod ?? null : null,
        oidcEnabled: enabled && oidc.enabled,
        oidcAutoLogin: isOidcAutoLoginActive(),
        passwordLoginDisabled: enabled && isPasswordLoginDisabled(),
        passkeysEnabled: enabled && database.countWebAuthnCredentials() > 0,
        hasPassword: Boolean(user?.password_hash),
        // An SSO session on a linked account cannot manage the local credentials.
        totpEnabled: isTotpEnabled(user) && !session?.linkedSso,
        passwordChangeRequired: Boolean(session?.passwordChangeRequired),
        // The account is limited to instances that are no longer configured, so it can open nothing.
        noInstanceAccess: session?.instanceScope?.length === 0,
        preferences: enabled && session ? getPersonalPreferences(session.userId) : null,
      });
    });

    auth.post('/setup', async (context) => {
      if (!enabled) return context.json({ error: 'Authentication is disabled' }, 400);
      if (isPasswordLoginDisabled()) return context.json({ error: 'Password login is disabled' }, 403);
      if (database.countAuthUsers() > 0) return context.json({ error: 'Setup already completed' }, 400);
      const body = asObject(await context.req.json().catch(() => null));
      const username = typeof body?.username === 'string' ? body.username.trim() : '';
      const password = typeof body?.password === 'string' ? body.password : '';
      if (!username || !password) return context.json({ error: 'Username and password required' }, 400);
      if (username.length > 128 || password.length > 1024) return context.json({ error: 'Username or password is too long' }, 400);
      const passwordError = validatePassword(password);
      if (passwordError) return context.json({ error: passwordError }, 400);

      const passwordHash = await hashPassword(password);
      const user = await writeDatabase(() => {
        if (database.countAuthUsers() > 0) return null;
        const userId = database.createAuthUser({
          username,
          passwordHash,
          role: 'admin',
          authProvider: 'password',
          // Automatic linking only covers accounts that existed before it was turned on.
          oidcAutoLinkBlocked: getEffectiveConfig().oidcAutoLinkUsername,
        });
        database.recordAuthUserLogin(userId, 'password');
        return database.getAuthUserById(userId)!;
      });
      if (!user) return context.json({ error: 'Setup already completed' }, 400);
      createSession(context, user, 'password');
      recordSignInAudit(context, user, 'password');
      return context.json({ status: 'ok', user: { userId: user.id, username: user.username, role: user.role } });
    });

    auth.post('/login', async (context) => {
      if (!enabled) return context.json({ error: 'Authentication is disabled' }, 400);
      if (isPasswordLoginDisabled()) return context.json({ error: 'Password login is disabled' }, 403);
      const body = asObject(await context.req.json().catch(() => null));
      const username = typeof body?.username === 'string' ? body.username.trim() : '';
      const password = typeof body?.password === 'string' ? body.password : '';
      const totpCode = typeof body?.totpCode === 'string' ? normalizeTotpCode(body.totpCode) : '';
      if (!username || !password) return context.json({ error: 'Username and password required' }, 400);
      if (username.length > 254 || password.length > 1024) return context.json({ error: 'Invalid credentials' }, 401);
      const user = database.getAuthUserByUsername(username);
      const passwordCheck = await verifyAccountPassword(username, password, user?.password_hash);
      if (passwordCheck.retryAfter !== null) {
        recordSignInFailureAudit(context, username, 'password', 'throttled');
        return authThrottleResponse(context, passwordCheck.retryAfter);
      }
      if (!user || !passwordCheck.valid) {
        recordSignInFailureAudit(context, username, 'password', 'invalid-credentials');
        return context.json({ error: 'Invalid credentials' }, 401);
      }
      if (user.disabled) {
        recordSignInFailureAudit(context, user.username, 'password', 'disabled', { target_user_id: user.id });
        return context.json({ error: 'This account is disabled' }, 403);
      }
      const totpSeed = getTotpSeed(user);
      if (totpSeed) {
        // Asking for the second factor is a step of the sign-in, not a failed attempt.
        if (!totpCode) {
          return context.json({ error: 'Authenticator code required', requiresTotp: true }, 401);
        }
        const totpCheck = await verifyAccountTotp(user.id, totpCode, totpSeed);
        if (totpCheck.retryAfter !== null) {
          recordSignInFailureAudit(context, user.username, 'password', 'throttled', { target_user_id: user.id });
          return authThrottleResponse(context, totpCheck.retryAfter);
        }
        if (!totpCheck.valid) {
          recordSignInFailureAudit(context, user.username, 'password', 'invalid-totp', { target_user_id: user.id });
          return context.json({ error: 'Invalid authenticator code', requiresTotp: true }, 401);
        }
      }

      await writeDatabase(() => database.recordAuthUserLogin(user.id, 'password'));
      createSession(context, user, 'password');
      recordSignInAudit(context, user, 'password');
      return context.json({ status: 'ok', user: { userId: user.id, username: user.username, role: user.role } });
    });

    auth.post('/logout', async (context) => {
      const session = getSession(context);
      const idToken = getCookie(context, OIDC_ID_TOKEN_COOKIE);
      // Revoke the session itself, so a copy of its token stops working once the cookie is gone.
      const token = enabled ? getCookie(context, SESSION_COOKIE) : undefined;
      const payload = token ? verifySessionToken(token, sessionSecret) : null;
      if (payload) {
        await writeDatabase(() => database.revokeAuthSession(payload.sessionId, payload.authenticatedAt + SESSION_LIFETIME_SECONDS));
      }
      clearSession(context);
      deleteCookie(context, OIDC_ID_TOKEN_COOKIE, { path: cookiePath });

      // RP-initiated logout: send SSO users to the provider so its session ends too.
      if (session?.authMethod === 'oidc' && oidc.enabled && getEffectiveConfig().oidcEndSession) {
        try {
          const redirectUrl = await oidc.endSessionUrl(`${getPublicOrigin(context)}${basePath}/login`, idToken);
          if (redirectUrl) return context.json({ status: 'ok', redirectUrl });
        } catch (error) {
          console.warn(`OIDC end-session URL could not be built; logging out locally: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      return context.json({ status: 'ok' });
    });

    auth.get('/me', (context) => {
      const session = getSession(context);
      if (!session) return context.json({ error: 'Not authenticated' }, 401);
      return context.json({ user: session });
    });

    auth.get('/settings', (context) => {
      const session = getSession(context);
      if (!session || !enabled) return context.json({ error: 'Not authenticated' }, 401);
      const user = database.getAuthUserById(session.userId);
      const personalSettings = {
        hasPassword: Boolean(user?.password_hash),
        // An SSO session on a linked account cannot manage the local credentials.
        passkeysAvailable: !isOidcOnlyAccount(user) && !session.linkedSso,
        totpEnabled: isTotpEnabled(user) && !session.linkedSso,
        authMethod: session.authMethod ?? null,
      };
      // Only administrators see how sign-in is configured.
      if (session.role !== 'admin') return context.json(personalSettings);
      const effectiveConfig = getEffectiveConfig();
      return context.json({
        ...getPasswordLoginSettings(),
        oidcIssuerUrl: effectiveConfig.oidcIssuerUrl || '',
        oidcClientId: effectiveConfig.oidcClientId || '',
        hasOidcClientSecret: Boolean(effectiveConfig.oidcClientSecret),
        oidcScope: effectiveConfig.oidcScope,
        oidcGroupsClaim: effectiveConfig.oidcGroupsClaim,
        oidcAdminGroups: effectiveConfig.oidcAdminGroups.join(','),
        oidcOperatorGroups: effectiveConfig.oidcOperatorGroups.join(','),
        oidcReadOnlyGroups: effectiveConfig.oidcReadOnlyGroups.join(','),
        oidcUnmatchedRole: effectiveConfig.oidcUnmatchedRole,
        oidcEndSession: effectiveConfig.oidcEndSession,
        oidcBackchannelLogout: effectiveConfig.oidcBackchannelLogout,
        oidcAutoLinkUsername: effectiveConfig.oidcAutoLinkUsername,
        ...getOidcAutoLoginSettings(),
        managedSettings: getManagedSettings(),
        ...personalSettings,
      });
    });

    auth.put('/settings', async (context) => {
      const session = getSession(context);
      if (!session || !enabled) return context.json({ error: 'Not authenticated' }, 401);
      if (session.passwordChangeRequired) return passwordChangeRequiredResponse(context);
      if (session.role !== 'admin' || instanceReadOnly) return context.json({ error: 'Read-only mode is enabled', code: 'READ_ONLY' }, 403);
      const body = asObject(await context.req.json().catch(() => null));
      if (!body) return context.json({ error: 'Invalid request body' }, 400);

      if ('disablePasswordLogin' in body && passwordLoginManaged) {
        return context.json({ error: 'Password login is managed by the application configuration', code: 'MANAGED_BY_CONFIG' }, 409);
      }
      const managedFields = [...managedOidcSettings].filter((setting) => setting in body);
      if (managedFields.length > 0) {
        return context.json({
          error: `${managedFields.join(', ')} ${managedFields.length === 1 ? 'is' : 'are'} managed by the application configuration`,
          code: 'MANAGED_BY_CONFIG',
        }, 409);
      }

      const updates = new Map<MutableAuthSettingKey, string>();
      if ('disablePasswordLogin' in body) updates.set('disable_password_login', body.disablePasswordLogin === true ? 'true' : 'false');
      if ('oidcGroupsClaim' in body) updates.set('oidc_groups_claim', typeof body.oidcGroupsClaim === 'string' && body.oidcGroupsClaim.trim() ? body.oidcGroupsClaim.trim() : 'groups');
      if ('oidcScope' in body) {
        try {
          updates.set('oidc_scope', parseOidcScope(typeof body.oidcScope === 'string' && body.oidcScope.trim() ? body.oidcScope : config.oidcScope));
        } catch {
          return context.json({ error: 'OIDC scopes must include openid' }, 400);
        }
      }
      for (const [field, key] of [['oidcAdminGroups', 'oidc_admin_groups'], ['oidcOperatorGroups', 'oidc_operator_groups'], ['oidcReadOnlyGroups', 'oidc_read_only_groups']] as const) {
        if (field in body) updates.set(key, typeof body[field] === 'string' ? formatCsvList(body[field]) : '');
      }
      if ('oidcUnmatchedRole' in body) {
        try {
          if (typeof body.oidcUnmatchedRole !== 'string') throw new Error('Invalid role');
          updates.set('oidc_unmatched_role', parseOidcUnmatchedRole(body.oidcUnmatchedRole));
        } catch {
          return context.json({ error: 'Invalid OIDC unmatched role' }, 400);
        }
      }
      if ('oidcEndSession' in body) updates.set('oidc_end_session', body.oidcEndSession === true ? 'true' : 'false');
      if ('oidcAutoLogin' in body) updates.set('oidc_auto_login', body.oidcAutoLogin === true ? 'true' : 'false');
      if ('oidcBackchannelLogout' in body) updates.set('oidc_backchannel_logout', body.oidcBackchannelLogout === true ? 'true' : 'false');
      if ('oidcAutoLinkUsername' in body) updates.set('oidc_auto_link_username', body.oidcAutoLinkUsername === true ? 'true' : 'false');
      if (typeof body.oidcIssuerUrl === 'string') updates.set('oidc_issuer_url', body.oidcIssuerUrl.trim());
      if (typeof body.oidcClientId === 'string') updates.set('oidc_client_id', body.oidcClientId.trim());
      if (typeof body.oidcClientSecret === 'string' && body.oidcClientSecret.trim()) {
        updates.set('oidc_client_secret', encryptSecret(body.oidcClientSecret.trim(), sessionSecret));
      }
      const saved = await writeDatabase(() => {
        const current = getEffectiveConfig();
        const issuer = updates.get('oidc_issuer_url') ?? current.oidcIssuerUrl;
        const clientId = updates.get('oidc_client_id') ?? current.oidcClientId;
        const passwordDisabled = (updates.get('disable_password_login') ?? String(isPasswordLoginDisabled())) === 'true';
        if (!passwordLoginManaged && passwordDisabled && !hasAdminPasskey() && !(issuer && clientId)) return false;
        if (!issuer && !clientId && (updates.has('oidc_issuer_url') || updates.has('oidc_client_id'))) updates.set('oidc_client_secret', '');
        database.transaction<void>(() => {
          for (const [key, value] of updates) writeAuthSetting(database, key, value);
        })(undefined);
        return true;
      });
      if (!saved) return context.json({ error: 'Register a passkey for an administrator or configure OIDC before disabling password login' }, 400);
      // Log right away when this change leaves auto-login enabled but inactive.
      isOidcAutoLoginActive();
      if (updates.has('oidc_issuer_url') || updates.has('oidc_client_id') || updates.has('oidc_client_secret')) {
        if (oidc.enabled) {
          try {
            await oidc.getConfiguration();
          } catch (error) {
            return context.json({ status: 'ok', oidcError: error instanceof Error ? error.message : String(error) });
          }
        }
      }

      const effectiveConfig = getEffectiveConfig();
      return context.json({
        status: 'ok',
        settings: {
          ...getPasswordLoginSettings(),
          oidcIssuerUrl: effectiveConfig.oidcIssuerUrl || '',
          oidcClientId: effectiveConfig.oidcClientId || '',
          hasOidcClientSecret: Boolean(effectiveConfig.oidcClientSecret),
          oidcScope: effectiveConfig.oidcScope,
          oidcGroupsClaim: effectiveConfig.oidcGroupsClaim,
          oidcAdminGroups: effectiveConfig.oidcAdminGroups.join(','),
          oidcOperatorGroups: effectiveConfig.oidcOperatorGroups.join(','),
          oidcReadOnlyGroups: effectiveConfig.oidcReadOnlyGroups.join(','),
          oidcUnmatchedRole: effectiveConfig.oidcUnmatchedRole,
          oidcEndSession: effectiveConfig.oidcEndSession,
          oidcBackchannelLogout: effectiveConfig.oidcBackchannelLogout,
          oidcAutoLinkUsername: effectiveConfig.oidcAutoLinkUsername,
          ...getOidcAutoLoginSettings(),
          managedSettings: getManagedSettings(),
        },
      });
    });

    auth.post('/change-password', async (context) => {
      const session = getSession(context);
      if (!session || !enabled) return context.json({ error: 'Not authenticated' }, 401);
      const body = asObject(await context.req.json().catch(() => null));
      const currentPassword = typeof body?.currentPassword === 'string' ? body.currentPassword : '';
      const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : '';
      if (!currentPassword || !newPassword) return context.json({ error: 'Current and new password required' }, 400);
      if (session.authMethod !== 'password') {
        return context.json({ error: 'Log in with your password before changing it' }, 403);
      }

      const user = database.getAuthUserById(session.userId);
      if (!user?.password_hash) return context.json({ error: 'No password set for this account' }, 400);
      if (currentPassword.length > 1024) return context.json({ error: 'Current password is incorrect' }, 401);
      const passwordCheck = await verifyAccountPassword(user.username, currentPassword, user.password_hash);
      if (passwordCheck.retryAfter !== null) return authThrottleResponse(context, passwordCheck.retryAfter);
      if (!passwordCheck.valid) return context.json({ error: 'Current password is incorrect' }, 401);
      if (newPassword === currentPassword) {
        return context.json({ error: 'New password must be different from the current password' }, 400);
      }
      const passwordError = validatePassword(newPassword);
      if (passwordError) return context.json({ error: passwordError }, 400);

      const passwordHash = await hashPassword(newPassword);
      await writeDatabase(() => database.updateAuthUserPassword(user.id, passwordHash));
      createSession(context, database.getAuthUserById(user.id)!, 'password');
      return context.json({ status: 'ok' });
    });

    registerUserRoutes(auth);

    auth.post('/totp/setup', (context) => {
      const session = getSession(context);
      if (!session || !enabled) return context.json({ error: 'Not authenticated' }, 401);
      if (session.passwordChangeRequired) return passwordChangeRequiredResponse(context);
      if (session.authMethod !== 'password') {
        return context.json({ error: 'Log in with your password before setting up TOTP' }, 403);
      }

      const user = database.getAuthUserById(session.userId);
      if (!user?.password_hash) return context.json({ error: 'No password set for this account' }, 400);
      if (isTotpEnabled(user)) return context.json({ error: 'TOTP is already enabled for this account' }, 400);
      const secret = generateSecret();
      const otpauthUrl = generateURI({
        issuer: getAppName(database),
        label: user.username,
        secret,
      });
      setShortCookie(context, TOTP_SETUP_COOKIE, signShortValue(secret, sessionSecret));
      return context.json({ secret, otpauthUrl });
    });

    auth.post('/totp/enable', async (context) => {
      const session = getSession(context);
      if (!session || !enabled) return context.json({ error: 'Not authenticated' }, 401);
      if (session.passwordChangeRequired) return passwordChangeRequiredResponse(context);
      if (session.authMethod !== 'password') {
        return context.json({ error: 'Log in with your password before setting up TOTP' }, 403);
      }

      const body = asObject(await context.req.json().catch(() => null));
      const code = typeof body?.code === 'string' ? normalizeTotpCode(body.code) : '';
      if (!code) return context.json({ error: 'Authenticator code required' }, 400);
      if (!isTotpCodeFormatValid(code)) return context.json({ error: 'Invalid authenticator code' }, 400);
      const secret = verifyShortValue(getCookie(context, TOTP_SETUP_COOKIE), sessionSecret);
      if (!secret) return context.json({ error: 'TOTP setup expired. Start setup again.' }, 400);
      const user = database.getAuthUserById(session.userId);
      if (!user?.password_hash) return context.json({ error: 'No password set for this account' }, 400);
      if (isTotpEnabled(user)) return context.json({ error: 'TOTP is already enabled for this account' }, 400);
      const verification = await verifyTotpCode(code, secret);
      if (!verification.valid) {
        return context.json({ error: 'Invalid authenticator code' }, 400);
      }

      // Enabling TOTP ends every other session, so one opened before enrollment cannot remove it again.
      await writeDatabase(() => database.updateAuthUserTotp(user.id, encryptSecret(secret, totpSecretEncryptionSecret), true));
      deleteCookie(context, TOTP_SETUP_COOKIE, { path: cookiePath });
      createSession(context, database.getAuthUserById(user.id)!, 'password');
      return context.json({ status: 'ok', totpEnabled: true });
    });

    auth.delete('/totp', async (context) => {
      const session = getSession(context);
      if (!session || !enabled) return context.json({ error: 'Not authenticated' }, 401);
      if (session.passwordChangeRequired) return passwordChangeRequiredResponse(context);
      if (session.authMethod !== 'password') {
        return context.json({ error: 'Log in with your password before disabling TOTP' }, 403);
      }

      const body = asObject(await context.req.json().catch(() => null));
      const currentPassword = typeof body?.currentPassword === 'string' ? body.currentPassword : '';
      const code = typeof body?.code === 'string' ? normalizeTotpCode(body.code) : '';
      if (!currentPassword) return context.json({ error: 'Current password required' }, 400);
      const user = database.getAuthUserById(session.userId);
      if (!user?.password_hash) return context.json({ error: 'No password set for this account' }, 400);
      if (config.totpSeed) {
        return context.json({ error: 'TOTP is managed by the application configuration and cannot be disabled from Settings' }, 400);
      }
      if (!user.totp_enabled || !user.totp_secret) return context.json({ error: 'TOTP is not enabled for this account' }, 400);
      if (!code) return context.json({ error: 'Authenticator code required' }, 400);
      if (!isTotpCodeFormatValid(code)) return context.json({ error: 'Invalid authenticator code' }, 400);
      if (currentPassword.length > 1024) return context.json({ error: 'Current password is incorrect' }, 401);
      const passwordCheck = await verifyAccountPassword(user.username, currentPassword, user.password_hash);
      if (passwordCheck.retryAfter !== null) return authThrottleResponse(context, passwordCheck.retryAfter);
      if (!passwordCheck.valid) return context.json({ error: 'Current password is incorrect' }, 401);
      // Removing the factor needs the factor itself, not just a session that may predate it.
      const totpCheck = await verifyAccountTotp(user.id, code, decryptTotpSecret(user.totp_secret));
      if (totpCheck.retryAfter !== null) return authThrottleResponse(context, totpCheck.retryAfter);
      if (!totpCheck.valid) return context.json({ error: 'Invalid authenticator code' }, 400);
      await writeDatabase(() => database.updateAuthUserTotp(user.id, null, false));
      createSession(context, database.getAuthUserById(user.id)!, 'password');
      return context.json({ status: 'ok', totpEnabled: false });
    });

    auth.get('/passkeys', (context) => {
      const session = getSession(context);
      if (!session || !enabled) return context.json({ error: 'Not authenticated' }, 401);
      const user = database.getAuthUserById(session.userId);
      const unavailable = passkeysUnavailableResponse(context, session, user);
      if (unavailable) return unavailable;
      return context.json({
        passkeys: database.listWebAuthnCredentialsByUser(session.userId).map((credential) => ({
          id: credential.id,
          name: credential.name,
          createdAt: credential.created_at,
        })),
      });
    });

    auth.patch('/passkeys/:id', async (context) => {
      const session = getSession(context);
      if (!session || !enabled) return context.json({ error: 'Not authenticated' }, 401);
      if (session.passwordChangeRequired) return passwordChangeRequiredResponse(context);
      const user = database.getAuthUserById(session.userId);
      const unavailable = passkeysUnavailableResponse(context, session, user);
      if (unavailable) return unavailable;
      const id = Number(context.req.param('id'));
      const body = asObject(await context.req.json().catch(() => null));
      const name = typeof body?.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : null;
      if (!Number.isInteger(id) || !await writeDatabase(() => database.renameWebAuthnCredential(id, session.userId, name))) {
        return context.json({ error: 'Passkey not found' }, 404);
      }
      return context.json({ status: 'ok' });
    });

    auth.delete('/passkeys/:id', async (context) => {
      const session = getSession(context);
      if (!session || !enabled) return context.json({ error: 'Not authenticated' }, 401);
      if (session.passwordChangeRequired) return passwordChangeRequiredResponse(context);
      const user = database.getAuthUserById(session.userId);
      const unavailable = passkeysUnavailableResponse(context, session, user);
      if (unavailable) return unavailable;
      const id = Number(context.req.param('id'));
      const result = await writeDatabase(() => {
        if (!Number.isInteger(id) || !database.listWebAuthnCredentialsByUser(session.userId).some((credential) => credential.id === id)) return 'missing';
        if (session.role === 'admin' && wouldLockOutAdministrators({ credentialId: id })) return 'last';
        database.deleteWebAuthnCredential(id, session.userId);
        return 'deleted';
      });
      if (result === 'missing') return context.json({ error: 'Passkey not found' }, 404);
      if (result === 'last') return context.json({ error: 'Enable password login or configure OIDC before deleting the last administrator passkey' }, 400);
      return context.json({ status: 'ok' });
    });

    auth.post('/webauthn/register/options', async (context) => {
      const session = getSession(context);
      if (!session || !enabled) return context.json({ error: 'Not authenticated' }, 401);
      if (session.passwordChangeRequired) return passwordChangeRequiredResponse(context);
      const user = database.getAuthUserById(session.userId);
      if (!user || isOidcOnlyAccount(user)) {
        return context.json({ error: 'Passkeys cannot be registered for OIDC-only accounts' }, 403);
      }
      const unavailable = passkeysUnavailableResponse(context, session, user);
      if (unavailable) return unavailable;
      const origin = getPublicOrigin(context);
      const options = await createRegistrationOptions(session, database, new URL(origin).hostname);
      issueWebAuthnChallenge(context, options.challenge, 'register', session.userId);
      return context.json(options);
    });

    auth.post('/webauthn/register/verify', async (context) => {
      const session = getSession(context);
      if (!session || !enabled) return context.json({ error: 'Not authenticated' }, 401);
      if (session.passwordChangeRequired) return passwordChangeRequiredResponse(context);
      const user = database.getAuthUserById(session.userId);
      if (!user || isOidcOnlyAccount(user)) {
        return context.json({ error: 'Passkeys cannot be registered for OIDC-only accounts' }, 403);
      }
      const unavailable = passkeysUnavailableResponse(context, session, user);
      if (unavailable) return unavailable;
      const body = asObject(await context.req.json().catch(() => null));
      const challenge = consumeWebAuthnChallenge(context, 'register', session.userId);
      if (!body || !challenge) return context.json({ error: 'No registration challenge found' }, 400);

      try {
        const origin = getPublicOrigin(context);
        const verification = await verifyRegistration(body, challenge, origin, new URL(origin).hostname);
        if (!verification.verified || !verification.registrationInfo) {
          return context.json({ error: 'Verification failed' }, 400);
        }

        const credential = verification.registrationInfo.credential;
        const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : null;
        await writeDatabase(() => database.createWebAuthnCredential({
          userId: session.userId,
          credentialId: credential.id,
          publicKey: Buffer.from(credential.publicKey).toString('base64url'),
          signCount: credential.counter,
          transports: JSON.stringify((body.response as { transports?: unknown[] } | undefined)?.transports || []),
          name,
        }));
        deleteCookie(context, CHALLENGE_COOKIE, { path: cookiePath });
        return context.json({ status: 'ok' });
      } catch (error) {
        console.error('WebAuthn registration error:', error);
        return context.json({ error: 'Verification failed' }, 400);
      }
    });

    auth.post('/webauthn/login/options', async (context) => {
      if (!enabled) return context.json({ error: 'Authentication is disabled' }, 400);
      const body = asObject(await context.req.json().catch(() => null));
      const username = typeof body?.username === 'string' ? body.username.trim() : undefined;
      const origin = getPublicOrigin(context);
      const options = await createAuthenticationOptions(database, username, new URL(origin).hostname);
      issueWebAuthnChallenge(context, options.challenge, 'login');
      return context.json(options);
    });

    auth.post('/webauthn/login/verify', async (context) => {
      if (!enabled) return context.json({ error: 'Authentication is disabled' }, 400);
      const body = asObject(await context.req.json().catch(() => null));
      const challenge = consumeWebAuthnChallenge(context, 'login');
      const credentialId = typeof body?.id === 'string' ? body.id : '';
      const credential = credentialId ? database.getWebAuthnCredentialByCredentialId(credentialId) : null;
      if (!body || !challenge || !credential) return context.json({ error: 'Credential not found' }, 400);
      const user = database.getAuthUserById(credential.user_id);
      if (!user) return context.json({ error: 'User not found' }, 400);
      if (user.disabled) {
        recordSignInFailureAudit(context, user.username, 'passkey', 'disabled', { target_user_id: user.id });
        return context.json({ error: 'This account is disabled' }, 403);
      }
      if (isOidcOnlyAccount(user)) {
        recordSignInFailureAudit(context, user.username, 'passkey', 'oidc-only', { target_user_id: user.id });
        return context.json({ error: 'This passkey belongs to an OIDC-only account. Sign in with SSO instead.' }, 403);
      }

      try {
        const origin = getPublicOrigin(context);
        const verification = await verifyAuthentication(body, challenge, origin, new URL(origin).hostname, {
          credentialId: credential.credential_id,
          publicKey: credential.public_key,
          signCount: credential.sign_count,
        });
        if (!verification.verified) {
          recordSignInFailureAudit(context, user.username, 'passkey', 'verification-failed', { target_user_id: user.id });
          return context.json({ error: 'Verification failed' }, 400);
        }
        await writeDatabase(() => {
          database.updateWebAuthnCredentialCounter(credential.id, verification.authenticationInfo.newCounter);
          database.recordAuthUserLogin(user.id, 'passkey');
        });
        createSession(context, user, 'passkey');
        recordSignInAudit(context, user, 'passkey');
        deleteCookie(context, CHALLENGE_COOKIE, { path: cookiePath });
        return context.json({ status: 'ok', user: { userId: user.id, username: user.username, role: user.role } });
      } catch (error) {
        console.error('WebAuthn authentication error:', error);
        recordSignInFailureAudit(context, user.username, 'passkey', 'verification-failed', { target_user_id: user.id });
        return context.json({ error: 'Verification failed' }, 400);
      }
    });

    // Sets the cookies of a sign-in at the provider and returns where to send the browser.
    async function beginOidcRedirect(context: HonoContext, prompt?: string): Promise<{ url: string; state: string }> {
      const origin = getPublicOrigin(context);
      const redirectUri = `${origin}${basePath}/api/auth/oidc/callback`;
      const state = crypto.randomUUID();
      const nonce = crypto.randomUUID();
      const codeVerifier = oidcClient.randomPKCECodeVerifier();
      const codeChallenge = await oidcClient.calculatePKCECodeChallenge(codeVerifier);
      setShortCookie(context, OIDC_STATE_COOKIE, state, 'Lax');
      setShortCookie(context, OIDC_NONCE_COOKIE, nonce, 'Lax');
      setShortCookie(context, OIDC_PKCE_COOKIE, codeVerifier, 'Lax');
      setShortCookie(context, OIDC_REDIRECT_COOKIE, redirectUri, 'Lax');
      return { url: await oidc.authorizationUrl(state, nonce, codeChallenge, redirectUri, prompt), state };
    }

    auth.get('/oidc/login', async (context) => {
      if (!enabled || !oidc.enabled) return context.json({ error: 'OIDC not configured' }, 400);
      const { url, state } = await beginOidcRedirect(context);
      const returnTo = readAuthReturnTo(context.req.query('returnTo'));
      if (returnTo) {
        setOidcTransactionCookie(context, OIDC_RETURN_TO_COOKIE, {
          purpose: 'oidc-return-to', state, returnTo,
          exp: Math.floor(Date.now() / 1000) + OIDC_LINK_MAX_AGE_SECONDS,
        });
      } else {
        deleteCookie(context, OIDC_RETURN_TO_COOKIE, { path: cookiePath });
      }
      return context.redirect(url);
    });

    auth.get('/oidc/callback', async (context) => {
      // The callback is always a browser navigation, so every outcome redirects to a page.
      if (!enabled) return context.json({ error: 'OIDC not configured' }, 400);
      const nonce = getCookie(context, OIDC_NONCE_COOKIE);
      const state = getCookie(context, OIDC_STATE_COOKIE);
      const codeVerifier = getCookie(context, OIDC_PKCE_COOKIE);
      const redirectUri = getCookie(context, OIDC_REDIRECT_COOKIE);
      const linkIntent = readOidcLinkIntent(context, state);
      const returnCookie = readOidcTransactionCookie(context, OIDC_RETURN_TO_COOKIE, 'oidc-return-to');
      const returnTo = state && context.req.query('state') === state && returnCookie?.state === state
        ? readAuthReturnTo(typeof returnCookie.returnTo === 'string' ? returnCookie.returnTo : null)
        : null;
      // The login transaction is single-use, whether or not this callback succeeds.
      for (const name of [OIDC_STATE_COOKIE, OIDC_NONCE_COOKIE, OIDC_PKCE_COOKIE, OIDC_REDIRECT_COOKIE, OIDC_LINK_INTENT_COOKIE, OIDC_RETURN_TO_COOKIE]) {
        deleteCookie(context, name, { path: cookiePath });
      }
      if (!oidc.enabled) return context.redirect(oidcLoginErrorUrl(context, 'unavailable', returnTo));
      // Only the browser that started the login may finish it, so no one can sign it in with their own code.
      // A reload, the back button or a slow provider also arrives here: a signed-in browser goes to the
      // dashboard, any other starts again from the login page.
      if (!nonce || !state || !codeVerifier || !redirectUri) {
        if (getSession(context)) return context.redirect(`${getPublicOrigin(context)}${returnTo ? `${basePath}${returnTo}` : basePath || '/'}`);
        console.info('OIDC callback without a login transaction; the sign-in has to start again');
        return context.redirect(oidcLoginErrorUrl(context, 'expired', returnTo));
      }

      try {
        const internalUrl = new URL(context.req.url);
        const callbackUrl = new URL(redirectUri);
        callbackUrl.search = internalUrl.search;
        const result = await oidc.handleCallback(callbackUrl, { state, nonce, codeVerifier });
        if (!result) {
          if (linkIntent) return context.redirect(oidcLinkOutcomeUrl(context, 'failed'));
          recordSignInFailureAudit(context, undefined, 'oidc', 'failed');
          return context.redirect(oidcLoginErrorUrl(context, 'failed', returnTo));
        }
        // A link in progress must not sign in, create an account or end sessions.
        if (linkIntent) return context.redirect(holdOidcLinkForConfirmation(context, linkIntent, result));
        if (!result.role) {
          console.warn(`OIDC user "${result.username}" matched no configured group and was denied sign-in`);
          // End any SSO sessions the identity still holds from before it lost access, and stop counting that access.
          await writeDatabase(() => database.denyOidcIdentity(result.issuer, result.subject));
          recordSignInFailureAudit(context, result.username, 'oidc', 'denied', { issuer: result.issuer });
          return context.redirect(oidcLoginErrorUrl(context, 'denied', returnTo));
        }
        const oidcUser: OidcUserUpsertParams = {
          username: result.username,
          preferredUsername: result.preferredUsername,
          role: result.role,
          issuer: result.issuer,
          subject: result.subject,
        };
        const { user, autoLinked } = await writeDatabase(() => {
          const linked = autoLinkOidcUser(oidcUser);
          const signedIn = linked ?? database.upsertOidcUser(oidcUser);
          if (!signedIn.disabled) database.recordAuthUserLogin(signedIn.id, 'oidc');
          return { user: signedIn, autoLinked: Boolean(linked) };
        });
        if (autoLinked) {
          console.warn(`Linked OIDC user "${result.username}" to local account "${user.username}" by username; ownership was not verified.`);
          recordUserAudit(context, 'user.oidc-link', user, { user: result.username, method: 'username', issuer: result.issuer, oidc_username: result.username });
        }
        // A disabled account would get a session that every request then rejects.
        if (user.disabled) {
          recordSignInFailureAudit(context, user.username, 'oidc', 'disabled', { target_user_id: user.id, issuer: result.issuer });
          return context.redirect(oidcLoginErrorUrl(context, 'denied', returnTo));
        }
        createSession(context, user, 'oidc', undefined, result.sessionId);
        recordSignInAudit(context, user, 'oidc');
        // Kept as id_token_hint for RP-initiated logout. Oversized tokens are
        // skipped; logout then falls back to client_id only.
        if (result.idToken && result.idToken.length <= MAX_ID_TOKEN_COOKIE_LENGTH) {
          setCookie(context, OIDC_ID_TOKEN_COOKIE, result.idToken, {
            httpOnly: true,
            sameSite: 'Lax',
            secure: isSecureRequest(context),
            maxAge: OIDC_SESSION_LIFETIME_SECONDS,
            path: cookiePath,
          });
        } else {
          deleteCookie(context, OIDC_ID_TOKEN_COOKIE, { path: cookiePath });
        }
        return context.redirect(`${getPublicOrigin(context)}${returnTo ? `${basePath}${returnTo}` : basePath || '/'}`);
      } catch (error) {
        console.error('OIDC callback error:', error);
        if (linkIntent) return context.redirect(oidcLinkOutcomeUrl(context, 'failed'));
        recordSignInFailureAudit(context, undefined, 'oidc', 'failed');
        return context.redirect(oidcLoginErrorUrl(context, 'failed', returnTo));
      }
    });

    auth.get('/oidc/link', async (context) => {
      const session = getSession(context);
      if (!session || !enabled) return context.json({ error: 'Not authenticated' }, 401);
      const user = database.getAuthUserById(session.userId);
      if (!user) return context.json({ error: 'Not authenticated' }, 401);

      const link = summarizeOidcLink(user);
      const pending = readOidcLinkPending(context, user);
      const mergedAccount = pending && getOidcLinkMergeTarget(pending, user);

      return context.json({
        available: oidc.enabled && Boolean(user.password_hash),
        canManage: session.authMethod === 'password' || session.authMethod === 'passkey',
        username: user.username,
        totpEnabled: isTotpEnabled(user) && !session.linkedSso,
        passwordLoginDisabled: isPasswordLoginDisabled(),
        link: link && { ...link, provider: await getOidcLinkProviderStatus(link.issuer) },
        pending: pending && {
          id: getOidcLinkConfirmationId(pending, user),
          issuer: pending.issuer,
          username: pending.username,
          role: pending.role,
          merge: mergedAccount && { username: mergedAccount.username },
        },
      });
    });

    auth.post('/oidc/link/start', async (context) => {
      const session = requireLocalSession(context);
      if (session instanceof Response) return session;
      if (!oidc.enabled) return context.json({ error: 'OIDC not configured' }, 400);
      const user = database.getAuthUserById(session.userId);
      if (!user?.password_hash) return context.json({ error: 'No password set for this account' }, 400);
      if (isLinkedAccount(user)) return context.json({ error: 'Unlink the current SSO identity first' }, 409);

      try {
        // Asks the provider for a fresh sign-in where it supports that, so an SSO session
        // left open in this browser is not linked by accident.
        deleteCookie(context, OIDC_RETURN_TO_COOKIE, { path: cookiePath });
        const { url, state } = await beginOidcRedirect(context, 'login');
        setOidcTransactionCookie(context, OIDC_LINK_INTENT_COOKIE, {
          purpose: 'oidc-link-intent',
          userId: user.id,
          sessionVersion: user.session_version,
          state,
          exp: Math.floor(Date.now() / 1000) + OIDC_LINK_MAX_AGE_SECONDS,
        });
        return context.json({ status: 'ok', redirectUrl: url });
      } catch (error) {
        console.warn(`OIDC link could not be started: ${error instanceof Error ? error.message : String(error)}`);
        return context.json({ error: 'The identity provider could not be reached' }, 502);
      }
    });

    auth.post('/oidc/link/confirm', async (context) => {
      const session = requireLocalSession(context);
      if (session instanceof Response) return session;
      const user = database.getAuthUserById(session.userId);
      if (!user) return context.json({ error: 'Not authenticated' }, 401);
      const pending = readOidcLinkPending(context, user);
      if (!pending) return context.json({ error: 'SSO link expired. Start again.' }, 400);

      // The cookie is shared between tabs, so it may no longer hold what this form showed. It stays
      // in place, because it belongs to the tab that replaced it.
      const linkChanged = () => context.json({ error: 'This SSO link attempt changed. Start again.', code: 'OIDC_LINK_CHANGED' }, 409);
      const body = asObject(await context.req.json().catch(() => null));
      const confirmationId = body?.confirmationId;
      if (confirmationId !== getOidcLinkConfirmationId(pending, user)) return linkChanged();

      const refusal = await verifyAccountHolder(context, user);
      if (refusal) return refusal;

      const result = await writeDatabase(() => {
        // An administrator may have reset the credentials during verification.
        if (database.getAuthUserById(user.id)?.session_version !== user.session_version) return { outcome: 'expired' as const };
        // An SSO sign-in may have created an account to merge, which the form did not warn about.
        if (confirmationId !== getOidcLinkConfirmationId(pending, user)) return { outcome: 'changed' as const };
        const mergeTarget = getOidcLinkMergeTarget(pending, user);
        return database.linkOidcIdentity(user.id, pending, 'verified')
          ? { outcome: 'linked' as const, mergedAccount: mergeTarget?.username ?? null }
          : { outcome: 'refused' as const };
      });
      if (result.outcome === 'expired') return context.json({ error: 'SSO link expired. Start again.' }, 400);
      if (result.outcome === 'changed') return linkChanged();
      deleteCookie(context, OIDC_LINK_PENDING_COOKIE, { path: cookiePath });
      if (result.outcome === 'refused') return context.json({ error: 'This SSO identity cannot be linked to this account' }, 409);
      // The change ended the session this request came with, so name the actor here.
      recordUserAudit(context, 'user.oidc-link', user, {
        user: user.username,
        role: session.role,
        method: 'verified',
        issuer: pending.issuer,
        oidc_username: pending.username,
        ...(result.mergedAccount ? { merged_account: result.mergedAccount } : {}),
      });
      createSession(context, database.getAuthUserById(user.id)!, session.authMethod);
      return context.json({ status: 'ok' });
    });

    auth.delete('/oidc/link', async (context) => {
      const session = requireLocalSession(context);
      if (session instanceof Response) return session;
      const user = database.getAuthUserById(session.userId);
      if (!user) return context.json({ error: 'Not authenticated' }, 401);
      if (!isLinkedAccount(user)) return context.json({ error: 'This account has no linked SSO identity' }, 400);
      // Refuse early so the attempt does not use up the authenticator code.
      if (wouldUnlinkRemoveLastAdmin(user)) return context.json({ error: 'At least one active administrator is required' }, 400);

      const refusal = await verifyAccountHolder(context, user);
      if (refusal) return refusal;

      const outcome = await writeDatabase(() => {
        const current = database.getAuthUserById(user.id);
        if (current?.session_version !== user.session_version) return 'expired';
        if (wouldUnlinkRemoveLastAdmin(current)) return 'last-admin';
        database.unlinkOidcIdentity(user.id);
        return 'unlinked';
      });
      if (outcome === 'expired') return context.json({ error: 'Not authenticated' }, 401);
      if (outcome === 'last-admin') return context.json({ error: 'At least one active administrator is required' }, 400);
      // The change ended the session this request came with, so name the actor here.
      recordUserAudit(context, 'user.oidc-unlink', user, {
        user: user.username,
        role: session.role,
        issuer: user.oidc_issuer,
        oidc_username: user.oidc_username,
      });
      createSession(context, database.getAuthUserById(user.id)!, session.authMethod);
      return context.json({ status: 'ok' });
    });

    // OpenID Connect Back-Channel Logout: the provider calls this directly when an SSO session ends.
    auth.post('/oidc/backchannel-logout', async (context) => {
      context.header('Cache-Control', 'no-store');
      if (!enabled || !oidc.enabled) return context.json({ error: 'invalid_request', error_description: 'OIDC is not configured' }, 400);
      if (!getEffectiveConfig().oidcBackchannelLogout) {
        return context.json({ error: 'invalid_request', error_description: 'Back-channel logout is disabled' }, 400);
      }
      const body = await context.req.parseBody().catch(() => null);
      const logoutToken = typeof body?.logout_token === 'string' ? body.logout_token : '';
      if (!logoutToken) return context.json({ error: 'invalid_request', error_description: 'Missing logout_token' }, 400);

      let identity: Awaited<ReturnType<OidcRuntime['verifyLogoutToken']>>;
      try {
        identity = await oidc.verifyLogoutToken(logoutToken);
      } catch (error) {
        console.warn(`OIDC back-channel logout failed: ${error instanceof Error ? error.message : String(error)}`);
        return context.json({ error: 'invalid_request', error_description: 'Logout token could not be verified' }, 400);
      }
      if (!identity) return context.json({ error: 'invalid_request', error_description: 'Invalid logout token' }, 400);

      await writeDatabase(() => database.applyOidcLogout({
        ...identity,
        sessionExpiresAt: Math.floor(Date.now() / 1000) + OIDC_SESSION_LIFETIME_SECONDS,
      }));
      return context.body(null, 200);
    });

    app.route(`${basePath}/api/auth`, auth);
  }

  // Surface a config-induced password login fallback at startup instead of on the first login attempt.
  if (enabled) isPasswordLoginConfigFallbackActive();
  isOidcAutoLoginActive();

  // Without password setup, only an OIDC admin group can create the first administrator.
  if (enabled && isPasswordLoginDisabled() && database.countAuthUsers() === 0 && getEffectiveConfig().oidcAdminGroups.length === 0) {
    console.warn('Password login is disabled and no users exist, but no OIDC admin groups are configured; no one can sign in as administrator.');
  }

  return {
    enabled,
    oidcEnabled: oidc.enabled,
    ensureAuth,
    registerRoutes,
    getSession,
    getPermissions,
    getTelegramSession,
    createTelegramRequestEnv,
    getAccountHolder,
    confirmAccountHolder,
  };
}
