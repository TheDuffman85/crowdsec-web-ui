import { cn } from '../lib/utils';

/**
 * The app version from the build, with the build date as tooltip.
 * Links to the release (or the commit for dev builds) when a repository URL is set.
 */
export function AppVersion({ className }: { className?: string }) {
    // Read each value in full: Vite replaces these exact expressions at build time.
    const version = import.meta.env.VITE_VERSION;
    if (!version) {
        return null;
    }

    const isDevBranch = import.meta.env.VITE_BRANCH === 'dev';
    const commitHash = import.meta.env.VITE_COMMIT_HASH;
    const repoUrl = import.meta.env.VITE_REPO_URL;
    const title = import.meta.env.VITE_BUILD_DATE || undefined;
    // Versions such as the one from `pnpm dev` already carry the dev- prefix.
    const label = /^dev-/i.test(version) ? version : `${isDevBranch ? 'dev-' : 'v'}${version}`;
    const href = !repoUrl
        ? undefined
        : isDevBranch
            ? (commitHash ? `${repoUrl}/commit/${commitHash}` : undefined)
            : `${repoUrl}/releases/tag/${version}`;

    if (!href) {
        return <span title={title} className={cn('font-mono', className)}>{label}</span>;
    }

    return (
        <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            title={title}
            className={cn('font-mono transition-colors hover:text-primary-300', className)}
        >
            {label}
        </a>
    );
}
