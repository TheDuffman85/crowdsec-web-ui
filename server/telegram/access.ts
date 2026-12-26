import type { TelegramAction, TelegramSettings } from '../../shared/telegram';
import type { DashboardAuth, SessionData } from '../app-auth';
import type { CrowdsecDatabase, TelegramLinkRow } from '../database';

const DAY_MS = 24 * 60 * 60 * 1_000;

/** Days a link lasts after a web sign-in: the shorter of the administrator's and the user's limit; null for no limit. */
export function getLinkLimitDays(link: Pick<TelegramLinkRow, 'auth_kind' | 'max_days'>, settings: TelegramSettings): number | null {
  const limit = link.auth_kind === 'sso' ? settings.ssoExpiryDays : settings.localExpiryDays;
  if (link.max_days === null) return limit;
  return limit === null ? link.max_days : Math.min(limit, link.max_days);
}

/** For an account with both sign-ins, the text naming the one that keeps the link alive. */
export function requiredSignIn(link: Pick<TelegramLinkRow, 'user_id' | 'auth_kind'>, database: Pick<CrowdsecDatabase, 'getAuthUserById'>): string | null {
  if (!database.getAuthUserById(link.user_id)?.oidc_linked_at) return null;
  return link.auth_kind === 'sso' ? 'pages.settings.telegramLink.madeWithSso' : 'pages.settings.telegramLink.madeWithLocal';
}

/** Computed on every use, so a changed limit applies to existing links at once. */
export function getLinkExpiry(link: TelegramLinkRow, settings: TelegramSettings): Date | null {
  const days = getLinkLimitDays(link, settings);
  return days === null ? null : new Date(Date.parse(link.last_sign_in_at) + days * DAY_MS);
}

export type LinkProblem = 'notLinked' | 'accountUnavailable' | 'linkExpired' | 'passwordChange' | 'noInstance';
export type ActionDenial = 'off' | 'role' | 'readOnly' | 'viewOnly';

export type LinkAccess =
  | { ok: true; link: TelegramLinkRow; session: SessionData }
  | { ok: false; problem: LinkProblem; link: TelegramLinkRow | null };

/** Checks the link and its account as they are now. */
export function checkLinkAccess(
  link: TelegramLinkRow | null,
  settings: TelegramSettings,
  auth: Pick<DashboardAuth, 'getTelegramSession'>,
): LinkAccess {
  if (!link || (link.ended_at && link.ended_reason !== 'account')) return { ok: false, problem: 'notLinked', link: null };
  const session = link.ended_at ? null : auth.getTelegramSession(link.user_id, link.auth_kind);
  if (!session) return { ok: false, problem: 'accountUnavailable', link };
  const expiry = getLinkExpiry(link, settings);
  if (expiry && expiry.getTime() <= Date.now()) return { ok: false, problem: 'linkExpired', link };
  if (session.passwordChangeRequired) return { ok: false, problem: 'passwordChange', link };
  if (session.instanceScope?.length === 0) return { ok: false, problem: 'noInstance', link };
  return { ok: true, link, session };
}

/** Why the user may not do something, most general reason first, or null when they may. */
export function getActionDenial(
  action: Exclude<TelegramAction, 'view'>,
  access: { link: TelegramLinkRow; session: SessionData },
  settings: TelegramSettings,
  readOnly: boolean,
): ActionDenial | null {
  if (!settings.actions[action]) return 'off';
  const { role } = access.session;
  if (role !== 'admin' && !(action === 'deleteDecisions' && role === 'operator')) return 'role';
  if (readOnly) return 'readOnly';
  return access.link.allow_changes ? null : 'viewOnly';
}
