import { useState } from 'react';
import { LogOut } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { AuthLayout } from '../components/AuthLayout';
import { useI18n } from '../lib/i18n';

/** Shown to an account limited to CrowdSec instances that are no longer configured. */
export function NoInstanceAccess() {
  const { t } = useI18n();
  const { user, logout } = useAuth();
  const [isSigningOut, setIsSigningOut] = useState(false);

  return (
    <AuthLayout title={t('pages.noInstanceAccess.title')} description={t('pages.noInstanceAccess.subtitle', { username: user?.username ?? '' })}>
      <button
        type="button"
        onClick={() => {
          setIsSigningOut(true);
          void logout().finally(() => setIsSigningOut(false));
        }}
        disabled={isSigningOut}
        className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-lg border border-gray-300 px-4 text-sm font-medium hover:bg-gray-100 dark:border-gray-600 dark:hover:bg-gray-700 disabled:cursor-not-allowed disabled:opacity-60"
      >
        <LogOut className="h-4 w-4" />
        {t('pages.passwordChange.signOut')}
      </button>
    </AuthLayout>
  );
}
