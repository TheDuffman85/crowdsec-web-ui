/**
 * Image tags reported by the update check: `latest` and `dev` for the regular
 * image, and the same tags with a variant suffix such as `latest-rootless` or
 * `dev-rootless` for image variants.
 */
export function isDevImageTag(tag: string | null | undefined): boolean {
  return tag === 'dev' || Boolean(tag?.startsWith('dev-'));
}

/**
 * The version an update leads to, as shown to users and used to identify the
 * update. Dev builds carry a `dev-` prefix. The image variant is not part of
 * it, so switching between variants keeps the same pending update.
 */
export function formatUpdateTargetVersion(tag: string | null | undefined, remoteVersion: string): string {
  return isDevImageTag(tag) ? `dev-${remoteVersion}` : remoteVersion;
}
