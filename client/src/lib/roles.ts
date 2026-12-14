export type UserRole = 'admin' | 'operator' | 'read-only';

/** Roles in the order the role pickers list them, least access first. */
export const USER_ROLES: readonly UserRole[] = ['read-only', 'operator', 'admin'];

const ROLE_LABEL_KEYS: Record<UserRole, string> = {
    admin: 'pages.settings.userRoleAdmin',
    operator: 'pages.settings.userRoleOperator',
    'read-only': 'pages.settings.userRoleReadOnly',
};

export function userRoleLabelKey(role: UserRole): string {
    return ROLE_LABEL_KEYS[role] ?? ROLE_LABEL_KEYS['read-only'];
}
