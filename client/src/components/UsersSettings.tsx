import { Fragment, useEffect, useRef, useState } from "react";
import { Eye, KeyRound, LockKeyhole, MoreVertical, Send, Server, ShieldCheck, ShieldHalf, ShieldOff, Trash2, Unlink, UserCheck, UserPlus, UserX } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/Card";
import { cn } from "../lib/utils";
import { Modal } from "./ui/Modal";
import { Badge } from "./ui/Badge";
import { apiUrl } from "../lib/basePath";
import { sessionFetch } from "../lib/sessionFetch";
import { USER_ROLES, userRoleLabelKey, type UserRole } from "../lib/roles";
import { useI18n } from "../lib/i18n";
import { useDateTime } from "../lib/dateTime";

export interface ManagedUser {
    id: number;
    username: string;
    role: UserRole;
    source: 'local' | 'oidc';
    disabled: boolean;
    passwordChangeRequired: boolean;
    totpEnabled: boolean;
    passkeyCount: number;
    /** The SSO identity of a local account that can use both sign-in methods. */
    oidcLink: {
        issuer: string;
        username: string | null;
        /** null: the provider denied the identity at its last sign-in. */
        role: UserRole | null;
        method: 'verified' | 'username';
        linkedAt: string;
    } | null;
    createdAt: string;
    /** The most recent completed sign-in; null when none was recorded. */
    lastLoginAt: string | null;
    lastLoginMethod: 'password' | 'passkey' | 'oidc' | null;
    current: boolean;
    /** The CrowdSec instances the account may see; null for every instance. Administrators always see all. */
    instanceScope?: string[] | null;
    /** The connected Telegram account; missing without one. */
    telegram?: { name: string; username: string | null; linkedAt: string };
}

/** A configured CrowdSec instance that an account can be limited to. */
export interface ScopableInstance {
    id: string;
    name: string;
}

type ConfirmAction = 'delete' | 'reset-mfa' | 'disable' | 'remove-link' | 'disconnect-telegram';

interface UserAction {
    key: string;
    icon: LucideIcon;
    label: string;
    onSelect: () => void;
    disabled: boolean;
    danger?: boolean;
}

interface UsersSettingsProps {
    canManage: boolean;
    /** The configured CrowdSec instances; with more than one, accounts can be limited to some. */
    instances?: ScopableInstance[];
    inputClass: string;
    labelClass: string;
    showToast: (message: string, type?: 'success' | 'danger' | 'info') => void;
}

const primaryButtonClass = "inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60";
const secondaryButtonClass = "inline-flex h-10 items-center justify-center rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800";
const dangerButtonClass = "inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-red-600 px-4 text-sm font-medium text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60";

async function readError(response: Response, fallback: string): Promise<string> {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    return payload.error || fallback;
}

export function UsersSettings({ canManage, instances = [], inputClass, labelClass, showToast }: UsersSettingsProps) {
    const { t } = useI18n();
    const { formatDate, formatDateTime } = useDateTime();
    const [users, setUsers] = useState<ManagedUser[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    const [busyUserId, setBusyUserId] = useState<number | null>(null);
    const [createOpen, setCreateOpen] = useState(false);
    const [createForm, setCreateForm] = useState({ username: '', password: '', role: 'read-only' as UserRole, requirePasswordChange: true, instanceScope: null as string[] | null });
    const [isCreating, setIsCreating] = useState(false);
    const [passwordUser, setPasswordUser] = useState<ManagedUser | null>(null);
    const [passwordForm, setPasswordForm] = useState({ password: '', requirePasswordChange: true });
    const [isResettingPassword, setIsResettingPassword] = useState(false);
    const [confirm, setConfirm] = useState<{ action: ConfirmAction; user: ManagedUser } | null>(null);
    const [scopeUser, setScopeUser] = useState<ManagedUser | null>(null);
    const [scopeSelection, setScopeSelection] = useState<string[] | null>(null);
    const [isSavingScope, setIsSavingScope] = useState(false);
    // Limiting accounts to instances needs more than one; administrators always see every instance.
    const scopable = instances.length > 1;
    // An account already limited keeps its editor with fewer instances, so an administrator can
    // still widen or repair a limit left behind after instances were removed from the configuration.
    const hasInstanceEditor = (user: ManagedUser) => scopable || (user.instanceScope ?? null) !== null;
    const instanceNames = (scope: string[]) => scope
        .map((id) => instances.find((instance) => instance.id === id)?.name ?? id)
        .join(', ');

    // The parent passes a new toast callback on every render; loading must not depend on it.
    const showToastRef = useRef(showToast);
    useEffect(() => {
        showToastRef.current = showToast;
    });

    useEffect(() => {
        let cancelled = false;
        void sessionFetch(apiUrl('/api/auth/users'))
            .then(async (response) => {
                if (!response.ok) throw new Error(await readError(response, 'Failed to load users'));
                return response.json() as Promise<{ users: ManagedUser[] }>;
            })
            .then((payload) => {
                if (!cancelled) setUsers(payload.users);
            })
            .catch((error) => {
                console.error("Failed to load users", error);
                if (!cancelled) showToastRef.current(t("pages.settings.failedToLoadUsers"), "danger");
            })
            .finally(() => {
                if (!cancelled) setIsLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [t]);

    const replaceUser = (user: ManagedUser) => {
        setUsers((current) => current.map((candidate) => candidate.id === user.id ? user : candidate));
    };

    const isActiveAdmin = (user: ManagedUser) => !user.disabled && (user.role === 'admin' || user.oidcLink?.role === 'admin');
    const activeAdminCount = users.filter(isActiveAdmin).length;
    // Mirrors the server rule so the controls that would remove the last administrator are disabled.
    const isLastActiveAdmin = (user: ManagedUser) => isActiveAdmin(user) && activeAdminCount <= 1;

    // Runs an action on one user and applies the returned account, or removes it when none is returned.
    const runUserAction = async (
        user: ManagedUser,
        request: { path: string; method: string; body?: unknown },
        successMessage: string,
        failureMessage: string,
    ): Promise<boolean> => {
        setBusyUserId(user.id);
        try {
            const response = await sessionFetch(apiUrl(`/api/auth/users/${user.id}${request.path}`), {
                method: request.method,
                headers: request.body === undefined ? undefined : { 'Content-Type': 'application/json' },
                body: request.body === undefined ? undefined : JSON.stringify(request.body),
            });
            if (!response.ok) throw new Error(await readError(response, failureMessage));
            const payload = await response.json().catch(() => ({})) as { user?: ManagedUser };
            if (payload.user) {
                replaceUser(payload.user);
            } else {
                setUsers((current) => current.filter((candidate) => candidate.id !== user.id));
            }
            showToast(successMessage, "success");
            return true;
        } catch (error) {
            console.error(failureMessage, error);
            showToast(error instanceof Error ? error.message : failureMessage, "danger");
            return false;
        } finally {
            setBusyUserId(null);
        }
    };

    const openCreate = () => {
        setCreateForm({ username: '', password: '', role: 'read-only', requirePasswordChange: true, instanceScope: null });
        setCreateOpen(true);
    };

    const createUser = async () => {
        setIsCreating(true);
        try {
            const { instanceScope, ...account } = createForm;
            const response = await sessionFetch(apiUrl('/api/auth/users'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(scopable && account.role !== 'admin' && instanceScope ? { ...account, instanceScope } : account),
            });
            if (!response.ok) throw new Error(await readError(response, t("pages.settings.failedToCreateUser")));
            const payload = await response.json() as { user: ManagedUser };
            setUsers((current) => [...current, payload.user].sort((left, right) => left.username.localeCompare(right.username)));
            setCreateOpen(false);
            showToast(t("pages.settings.userCreated", { username: payload.user.username }), "success");
        } catch (error) {
            console.error("Failed to create user", error);
            showToast(error instanceof Error ? error.message : t("pages.settings.failedToCreateUser"), "danger");
        } finally {
            setIsCreating(false);
        }
    };

    const openPasswordReset = (user: ManagedUser) => {
        setPasswordForm({ password: '', requirePasswordChange: true });
        setPasswordUser(user);
    };

    const resetPassword = async () => {
        if (!passwordUser) return;
        setIsResettingPassword(true);
        const reset = await runUserAction(
            passwordUser,
            { path: '/password', method: 'POST', body: passwordForm },
            t("pages.settings.userPasswordReset", { username: passwordUser.username }),
            t("pages.settings.failedToResetUserPassword"),
        );
        setIsResettingPassword(false);
        if (reset) setPasswordUser(null);
    };

    const openInstanceScope = (user: ManagedUser) => {
        setScopeSelection(user.instanceScope ?? null);
        setScopeUser(user);
    };

    const saveInstanceScope = async () => {
        if (!scopeUser) return;
        setIsSavingScope(true);
        const saved = await runUserAction(
            scopeUser,
            { path: '', method: 'PATCH', body: { instanceScope: scopeSelection } },
            t("pages.settings.userInstanceScopeChanged", { username: scopeUser.username }),
            t("pages.settings.failedToUpdateUser"),
        );
        setIsSavingScope(false);
        if (saved) setScopeUser(null);
    };

    const runConfirmedAction = async () => {
        if (!confirm) return;
        const { action, user } = confirm;
        const done = action === 'delete'
            ? await runUserAction(user, { path: '', method: 'DELETE' }, t("pages.settings.userDeleted", { username: user.username }), t("pages.settings.failedToUpdateUser"))
            : action === 'reset-mfa'
                ? await runUserAction(user, { path: '/reset-mfa', method: 'POST' }, t("pages.settings.userMfaReset", { username: user.username }), t("pages.settings.failedToUpdateUser"))
                : action === 'remove-link'
                    ? await runUserAction(user, { path: '/unlink-oidc', method: 'POST' }, t("pages.settings.userOidcLinkRemoved"), t("pages.settings.failedToUpdateUser"))
                    : action === 'disconnect-telegram'
                        ? await runUserAction(user, { path: '/telegram-disconnect', method: 'POST' }, t("pages.settings.telegramLink.disconnected"), t("pages.settings.failedToUpdateUser"))
                    : await runUserAction(user, { path: '', method: 'PATCH', body: { disabled: true } }, t("pages.settings.userDisabled", { username: user.username }), t("pages.settings.failedToUpdateUser"));
        if (done) setConfirm(null);
    };

    const confirmTitle = confirm?.action === 'delete'
        ? t("pages.settings.deleteUserTitle")
        : confirm?.action === 'reset-mfa'
            ? t("pages.settings.resetUserMfaTitle")
            : confirm?.action === 'remove-link'
                ? t("pages.settings.removeUserOidcLinkTitle")
                : confirm?.action === 'disconnect-telegram'
                ? t("pages.settings.telegramLink.disconnect")
                : t("pages.settings.disableUserTitle");
    const confirmDescription = !confirm ? '' : confirm.action === 'delete'
        ? t(confirm.user.source === 'oidc' ? "pages.settings.deleteOidcUserDescription" : "pages.settings.deleteUserDescription", { username: confirm.user.username })
        : confirm.action === 'reset-mfa'
            ? t("pages.settings.resetUserMfaDescription", { username: confirm.user.username })
            : confirm.action === 'remove-link'
                ? t("pages.settings.removeUserOidcLinkDescription", { username: confirm.user.username })
                : confirm.action === 'disconnect-telegram'
                ? t("pages.settings.telegramLink.disconnectUserDescription", { username: confirm.user.username, account: confirm.user.telegram?.name ?? '' })
                : t("pages.settings.disableUserDescription", { username: confirm.user.username });

    return (
        <Card className="overflow-visible">
            <CardHeader className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0">
                    <CardTitle>{t("pages.settings.users")}</CardTitle>
                    <CardDescription>{t("pages.settings.usersDescription")}</CardDescription>
                </div>
                <button type="button" onClick={openCreate} disabled={!canManage} className={cn(primaryButtonClass, "h-8 px-3")}>
                    <UserPlus className="h-4 w-4" />
                    {t("pages.settings.addUser")}
                </button>
            </CardHeader>
            <CardContent className="space-y-3">
                {isLoading ? (
                    <div className="flex justify-center py-8">
                        <span className="h-6 w-6 animate-spin rounded-full border-2 border-primary-500 border-t-transparent" />
                    </div>
                ) : users.map((user) => {
                    const local = user.source === 'local';
                    const busy = busyUserId === user.id;
                    const editable = canManage && local && !user.current && !busy;
                    const lastAdmin = isLastActiveAdmin(user);
                    const actions: UserAction[] = [
                        ...(local ? [
                            {
                                key: 'password',
                                icon: KeyRound,
                                label: t("pages.settings.resetUserPassword"),
                                onSelect: () => openPasswordReset(user),
                                disabled: !editable,
                            },
                            {
                                key: 'reset-mfa',
                                icon: ShieldOff,
                                label: t("pages.settings.resetUserMfa"),
                                onSelect: () => setConfirm({ action: 'reset-mfa' as const, user }),
                                disabled: !editable || (!user.totpEnabled && user.passkeyCount === 0),
                            },
                            ...(hasInstanceEditor(user) ? [{
                                key: 'instances',
                                icon: Server,
                                label: t("pages.settings.userInstanceAccess"),
                                onSelect: () => openInstanceScope(user),
                                disabled: !editable || user.role === 'admin',
                            }] : []),
                            ...(user.oidcLink ? [{
                                key: 'remove-link',
                                icon: Unlink,
                                label: t("pages.settings.removeUserOidcLink"),
                                onSelect: () => setConfirm({ action: 'remove-link' as const, user }),
                                disabled: !editable,
                            }] : []),
                            user.disabled ? {
                                key: 'enable',
                                icon: UserCheck,
                                label: t("pages.settings.enableUser"),
                                onSelect: () => void runUserAction(
                                    user,
                                    { path: '', method: 'PATCH', body: { disabled: false } },
                                    t("pages.settings.userEnabled", { username: user.username }),
                                    t("pages.settings.failedToUpdateUser"),
                                ),
                                disabled: !editable,
                            } : {
                                key: 'disable',
                                icon: UserX,
                                label: t("pages.settings.disableUser"),
                                onSelect: () => setConfirm({ action: 'disable' as const, user }),
                                disabled: !editable || lastAdmin,
                            },
                        ] : []),
                        ...(user.telegram ? [{
                            key: 'disconnect-telegram',
                            icon: Send,
                            label: t("pages.settings.telegramLink.disconnect"),
                            onSelect: () => setConfirm({ action: 'disconnect-telegram' as const, user }),
                            disabled: busy,
                        }] : []),
                        {
                            key: 'delete',
                            icon: Trash2,
                            label: t("pages.settings.deleteUser"),
                            onSelect: () => setConfirm({ action: 'delete', user }),
                            disabled: busy || lastAdmin,
                            danger: true,
                        },
                    ];
                    // Your own account is managed under Profile, so it has no actions here.
                    const showActions = canManage && !user.current;
                    return (
                        <div
                            key={user.id}
                            data-testid={`settings-user-${user.username}`}
                            className={`flex flex-col gap-3 rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 dark:border-gray-700 dark:bg-gray-900/50 sm:flex-row sm:items-center sm:gap-4 ${user.disabled ? 'opacity-70' : ''}`}
                        >
                            <div className="flex min-w-0 flex-1 items-center gap-3">
                                <span
                                    aria-hidden="true"
                                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary-100 text-sm font-semibold uppercase text-primary-700 dark:bg-primary-900/40 dark:text-primary-300"
                                >
                                    {user.username.charAt(0)}
                                </span>
                                <div className="min-w-0">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span className="truncate text-sm font-medium text-gray-900 dark:text-gray-100">{user.username}</span>
                                        {user.current && <Badge variant="info">{t("pages.settings.userYou")}</Badge>}
                                        <Badge variant="outline">
                                            {user.oidcLink ? t("pages.settings.userSourceLinked") : local ? t("pages.settings.userSourceLocal") : t("pages.settings.userSourceOidc")}
                                        </Badge>
                                        {user.oidcLink?.method === 'username' && <Badge variant="warning">{t("pages.settings.userLinkedByUsername")}</Badge>}
                                        {user.disabled && <Badge variant="danger">{t("common.disabled")}</Badge>}
                                        {user.passwordChangeRequired && <Badge variant="warning">{t("pages.settings.userPasswordChangePending")}</Badge>}
                                        {user.totpEnabled && <Badge variant="secondary">{t("pages.settings.userTotp")}</Badge>}
                                        {user.telegram && <Badge variant="secondary">Telegram</Badge>}
                                        {user.passkeyCount > 0 && (
                                            <Badge variant="secondary">{t("pages.settings.userPasskeyCount", { count: user.passkeyCount })}</Badge>
                                        )}
                                    </div>
                                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                        {local
                                            ? t("pages.settings.userCreatedAt", { date: formatDate(user.createdAt) })
                                            : t("pages.settings.userOidcHint", { date: formatDate(user.createdAt) })}
                                    </p>
                                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400" data-testid={`settings-user-last-login-${user.username}`}>
                                        {user.lastLoginAt
                                            ? t("pages.settings.userLastLogin", {
                                                date: formatDateTime(user.lastLoginAt),
                                                method: t(`pages.settings.userLoginMethod.${user.lastLoginMethod ?? 'password'}`),
                                            })
                                            : t("pages.settings.userLastLoginNever")}
                                    </p>
                                    {hasInstanceEditor(user) && local && user.role !== 'admin' && (
                                        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400" data-testid={`settings-user-instances-${user.username}`}>
                                            {!user.instanceScope
                                                ? t("pages.settings.userInstancesAll")
                                                : user.instanceScope.length === 0
                                                    ? t("pages.settings.userInstancesNone")
                                                    : t("pages.settings.userInstancesLimited", { instances: instanceNames(user.instanceScope) })}
                                        </p>
                                    )}
                                    {user.oidcLink && (
                                        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                            {t("pages.settings.userLinkedIdentity", {
                                                username: user.oidcLink.username ?? '',
                                                role: !user.oidcLink.role
                                                    ? t("pages.settings.oidcLink.roleDenied")
                                                    : t(userRoleLabelKey(user.oidcLink.role)),
                                            })}
                                        </p>
                                    )}
                                </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-2 pl-12 sm:pl-0">
                                <div className="w-36">
                                    {canManage && local && !user.current ? (
                                        <>
                                            <label htmlFor={`settings-user-role-${user.id}`} className="sr-only">
                                                {t("pages.settings.userRoleFor", { username: user.username })}
                                            </label>
                                            <select
                                                id={`settings-user-role-${user.id}`}
                                                value={user.role}
                                                onChange={(event) => void runUserAction(
                                                    user,
                                                    { path: '', method: 'PATCH', body: { role: event.target.value } },
                                                    t("pages.settings.userRoleChanged", { username: user.username }),
                                                    t("pages.settings.failedToUpdateUser"),
                                                )}
                                                disabled={busy || (lastAdmin && user.role === 'admin')}
                                                className={inputClass}
                                            >
                                                {[...USER_ROLES].reverse().map((role) => (
                                                    <option key={role} value={role}>{t(userRoleLabelKey(role))}</option>
                                                ))}
                                            </select>
                                        </>
                                    ) : (
                                        <span
                                            data-testid={`settings-user-role-${user.username}`}
                                            className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200"
                                        >
                                            {user.role === 'admin'
                                                ? <ShieldCheck className="h-4 w-4 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                                                : user.role === 'operator'
                                                    ? <ShieldHalf className="h-4 w-4 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                                                    : <Eye className="h-4 w-4 text-gray-500 dark:text-gray-400" aria-hidden="true" />}
                                            {t(userRoleLabelKey(user.role))}
                                        </span>
                                    )}
                                </div>
                                <div className="w-9">
                                    {showActions && (
                                        <UserActionsMenu
                                            label={t("pages.settings.userActionsFor", { username: user.username })}
                                            actions={actions}
                                            disabled={busy}
                                        />
                                    )}
                                </div>
                            </div>
                        </div>
                    );
                })}

                {!canManage && (
                    <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-100">
                        <LockKeyhole className="mt-0.5 h-4 w-4 shrink-0" />
                        <span>{t("pages.settings.readOnlyUsers")}</span>
                    </div>
                )}
            </CardContent>

            <Modal isOpen={createOpen} onClose={() => !isCreating && setCreateOpen(false)} title={t("pages.settings.addUser")}>
                <form
                    className="space-y-5"
                    onSubmit={(event) => {
                        event.preventDefault();
                        void createUser();
                    }}
                >
                    <div className="space-y-2">
                        <label htmlFor="new-user-username" className={labelClass}>{t("pages.login.username")}</label>
                        <input
                            id="new-user-username"
                            value={createForm.username}
                            onChange={(event) => setCreateForm((current) => ({ ...current, username: event.target.value }))}
                            disabled={isCreating}
                            autoComplete="off"
                            maxLength={128}
                            className={inputClass}
                            autoFocus
                        />
                    </div>
                    <div className="space-y-2">
                        <label htmlFor="new-user-password" className={labelClass}>{t("pages.settings.initialPassword")}</label>
                        <input
                            id="new-user-password"
                            type="password"
                            value={createForm.password}
                            onChange={(event) => setCreateForm((current) => ({ ...current, password: event.target.value }))}
                            disabled={isCreating}
                            autoComplete="new-password"
                            className={inputClass}
                        />
                        <p className="text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.passwordRequirements")}</p>
                    </div>
                    <div className="space-y-2">
                        <label htmlFor="new-user-role" className={labelClass}>{t("pages.settings.userRole")}</label>
                        <select
                            id="new-user-role"
                            value={createForm.role}
                            onChange={(event) => setCreateForm((current) => ({ ...current, role: event.target.value as UserRole }))}
                            disabled={isCreating}
                            className={inputClass}
                        >
                            {USER_ROLES.map((role) => (
                                <option key={role} value={role}>{t(userRoleLabelKey(role))}</option>
                            ))}
                        </select>
                    </div>
                    {scopable && createForm.role !== 'admin' && (
                        <InstanceScopeFields
                            idPrefix="new-user-instance"
                            label={t("pages.settings.userInstanceAccess")}
                            instances={instances}
                            value={createForm.instanceScope}
                            onChange={(instanceScope) => setCreateForm((current) => ({ ...current, instanceScope }))}
                            disabled={isCreating}
                        />
                    )}
                    <RequirePasswordChangeCheckbox
                        id="new-user-require-change"
                        checked={createForm.requirePasswordChange}
                        onChange={(checked) => setCreateForm((current) => ({ ...current, requirePasswordChange: checked }))}
                        disabled={isCreating}
                        label={t("pages.settings.requirePasswordChange")}
                    />
                    <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                        <button type="button" onClick={() => setCreateOpen(false)} disabled={isCreating} className={secondaryButtonClass}>
                            {t("common.cancel")}
                        </button>
                        <button
                            type="submit"
                            disabled={isCreating || !createForm.username.trim() || !createForm.password
                                || (scopable && createForm.role !== 'admin' && createForm.instanceScope?.length === 0)}
                            className={primaryButtonClass}
                        >
                            <UserPlus className="h-4 w-4" />
                            {isCreating ? t("common.saving") : t("pages.settings.createUser")}
                        </button>
                    </div>
                </form>
            </Modal>

            <Modal
                isOpen={passwordUser !== null}
                onClose={() => !isResettingPassword && setPasswordUser(null)}
                title={t("pages.settings.resetUserPassword")}
            >
                <form
                    className="space-y-5"
                    onSubmit={(event) => {
                        event.preventDefault();
                        void resetPassword();
                    }}
                >
                    <p className="text-sm text-gray-500 dark:text-gray-400">
                        {t("pages.settings.resetUserPasswordDescription", { username: passwordUser?.username ?? '' })}
                    </p>
                    <div className="space-y-2">
                        <label htmlFor="reset-user-password" className={labelClass}>{t("pages.settings.newPassword")}</label>
                        <input
                            id="reset-user-password"
                            type="password"
                            value={passwordForm.password}
                            onChange={(event) => setPasswordForm((current) => ({ ...current, password: event.target.value }))}
                            disabled={isResettingPassword}
                            autoComplete="new-password"
                            className={inputClass}
                            autoFocus
                        />
                        <p className="text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.passwordRequirements")}</p>
                    </div>
                    <RequirePasswordChangeCheckbox
                        id="reset-user-require-change"
                        checked={passwordForm.requirePasswordChange}
                        onChange={(checked) => setPasswordForm((current) => ({ ...current, requirePasswordChange: checked }))}
                        disabled={isResettingPassword}
                        label={t("pages.settings.requirePasswordChange")}
                    />
                    <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                        <button type="button" onClick={() => setPasswordUser(null)} disabled={isResettingPassword} className={secondaryButtonClass}>
                            {t("common.cancel")}
                        </button>
                        <button type="submit" disabled={isResettingPassword || !passwordForm.password} className={primaryButtonClass}>
                            <KeyRound className="h-4 w-4" />
                            {isResettingPassword ? t("common.saving") : t("pages.settings.resetUserPassword")}
                        </button>
                    </div>
                </form>
            </Modal>

            <Modal
                isOpen={scopeUser !== null}
                onClose={() => !isSavingScope && setScopeUser(null)}
                title={t("pages.settings.userInstanceAccessTitle", { username: scopeUser?.username ?? '' })}
            >
                <form
                    className="space-y-5"
                    onSubmit={(event) => {
                        event.preventDefault();
                        void saveInstanceScope();
                    }}
                >
                    <InstanceScopeFields
                        idPrefix="user-instance"
                        label={t("pages.settings.userInstanceAccess")}
                        instances={instances}
                        value={scopeSelection}
                        onChange={setScopeSelection}
                        disabled={isSavingScope}
                    />
                    <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                        <button type="button" onClick={() => setScopeUser(null)} disabled={isSavingScope} className={secondaryButtonClass}>
                            {t("common.cancel")}
                        </button>
                        <button type="submit" disabled={isSavingScope || scopeSelection?.length === 0} className={primaryButtonClass}>
                            <Server className="h-4 w-4" />
                            {isSavingScope ? t("common.saving") : t("common.save")}
                        </button>
                    </div>
                </form>
            </Modal>

            <Modal isOpen={confirm !== null} onClose={() => busyUserId === null && setConfirm(null)} title={confirmTitle}>
                <div className="space-y-5">
                    <p className="text-sm text-gray-500 dark:text-gray-400">{confirmDescription}</p>
                    <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                        <button type="button" onClick={() => setConfirm(null)} disabled={busyUserId !== null} className={secondaryButtonClass}>
                            {t("common.cancel")}
                        </button>
                        <button type="button" onClick={() => void runConfirmedAction()} disabled={busyUserId !== null} className={dangerButtonClass}>
                            {confirm?.action === 'delete' && <Trash2 className="h-4 w-4" />}
                            {confirm?.action === 'reset-mfa' && <ShieldOff className="h-4 w-4" />}
                            {confirm?.action === 'remove-link' && <Unlink className="h-4 w-4" />}
                            {confirm?.action === 'disconnect-telegram' && <Send className="h-4 w-4" />}
                            {confirm?.action === 'disable' && <UserX className="h-4 w-4" />}
                            {confirm?.action === 'delete'
                                ? t("common.delete")
                                : confirm?.action === 'reset-mfa'
                                    ? t("pages.settings.resetUserMfa")
                                    : confirm?.action === 'remove-link'
                                        ? t("pages.settings.removeUserOidcLink")
                                        : confirm?.action === 'disconnect-telegram'
                                        ? t("pages.settings.telegramLink.disconnect")
                                        : t("pages.settings.disableUser")}
                        </button>
                    </div>
                </div>
            </Modal>
        </Card>
    );
}

/** Chooses some instances or every instance (null), such as those an account may see. */
export function InstanceScopeFields({ idPrefix, label, legendClass, description, instances, value, onChange, disabled }: {
    idPrefix: string;
    label: string;
    /** Styles the label like the other fields of the form it is in. */
    legendClass?: string;
    /** Explains the choice; by default, what limiting an account does. */
    description?: string;
    instances: ScopableInstance[];
    value: string[] | null;
    onChange: (value: string[] | null) => void;
    disabled: boolean;
}) {
    const { t } = useI18n();
    const checkboxClass = "mt-0.5 h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500";
    const toggle = (id: string, checked: boolean) => {
        const selected = new Set(value ?? []);
        if (checked) selected.add(id);
        else selected.delete(id);
        // Keep the configured order so the saved scope reads like the instance list.
        onChange(instances.map((instance) => instance.id).filter((candidate) => selected.has(candidate)));
    };
    return (
        <fieldset className="space-y-3">
            <legend className={legendClass ?? "text-sm font-medium text-gray-700 dark:text-gray-200"}>{label}</legend>
            <p className="text-xs text-gray-500 dark:text-gray-400">{description ?? t("pages.settings.userInstanceAccessDescription")}</p>
            <label htmlFor={`${idPrefix}-all`} className="flex items-start gap-3 text-sm text-gray-700 dark:text-gray-200">
                <input
                    id={`${idPrefix}-all`}
                    type="checkbox"
                    checked={value === null}
                    onChange={(event) => onChange(event.target.checked ? null : instances.map((instance) => instance.id))}
                    disabled={disabled}
                    className={checkboxClass}
                />
                <span>{t("pages.settings.userInstancesAll")}</span>
            </label>
            <div className="space-y-2 pl-7">
                {instances.map((instance) => (
                    <label key={instance.id} htmlFor={`${idPrefix}-${instance.id}`} className="flex items-start gap-3 text-sm text-gray-700 dark:text-gray-200">
                        <input
                            id={`${idPrefix}-${instance.id}`}
                            type="checkbox"
                            checked={value === null || value.includes(instance.id)}
                            onChange={(event) => toggle(instance.id, event.target.checked)}
                            disabled={disabled || value === null}
                            className={checkboxClass}
                        />
                        <span>{instance.name}</span>
                    </label>
                ))}
            </div>
            {value?.length === 0 && (
                <p className="text-xs text-red-600 dark:text-red-400" role="alert">{t("pages.settings.userInstanceScopeRequired")}</p>
            )}
        </fieldset>
    );
}

function RequirePasswordChangeCheckbox({ id, checked, onChange, disabled, label }: {
    id: string;
    checked: boolean;
    onChange: (checked: boolean) => void;
    disabled: boolean;
    label: string;
}) {
    return (
        <label htmlFor={id} className="flex items-start gap-3 text-sm text-gray-700 dark:text-gray-200">
            <input
                id={id}
                type="checkbox"
                checked={checked}
                onChange={(event) => onChange(event.target.checked)}
                disabled={disabled}
                className="mt-0.5 h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500"
            />
            <span>{label}</span>
        </label>
    );
}

function UserActionsMenu({ label, actions, disabled }: { label: string; actions: UserAction[]; disabled: boolean }) {
    const [open, setOpen] = useState(false);
    const rootRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!open) return;
        const closeOnOutsideClick = (event: MouseEvent) => {
            if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
        };
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('mousedown', closeOnOutsideClick);
        document.addEventListener('keydown', closeOnEscape);
        return () => {
            document.removeEventListener('mousedown', closeOnOutsideClick);
            document.removeEventListener('keydown', closeOnEscape);
        };
    }, [open]);

    return (
        <div ref={rootRef} className="relative">
            <button
                type="button"
                onClick={() => setOpen((current) => !current)}
                disabled={disabled}
                className="flex h-9 w-9 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-200 hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-white"
                aria-label={label}
                title={label}
                aria-haspopup="menu"
                aria-expanded={open}
            >
                <MoreVertical className="h-4 w-4" />
            </button>
            {open && (
                <div
                    role="menu"
                    aria-label={label}
                    className="absolute right-0 top-full z-20 mt-1 w-60 overflow-hidden rounded-lg border border-gray-200 bg-white p-1 shadow-xl dark:border-gray-700 dark:bg-gray-800"
                >
                    {actions.map(({ key, icon: Icon, label: actionLabel, onSelect, disabled: actionDisabled, danger }) => (
                        <Fragment key={key}>
                            {danger && <div role="separator" className="my-1 border-t border-gray-100 dark:border-gray-700" />}
                            <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                    setOpen(false);
                                    onSelect();
                                }}
                                disabled={actionDisabled}
                                className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm font-medium disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent ${danger
                                    ? 'text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/30'
                                    : 'text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700'}`}
                            >
                                <Icon className="h-4 w-4 shrink-0" />
                                {actionLabel}
                            </button>
                        </Fragment>
                    ))}
                </div>
            )}
        </div>
    );
}
