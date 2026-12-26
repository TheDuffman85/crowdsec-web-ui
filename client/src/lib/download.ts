import { sessionFetch } from './sessionFetch';

/**
 * Starts a file download of `url`, which has to answer `HEAD` as well.
 *
 * The browser's own download streams the file to disk but cannot show an error, so `HEAD`
 * checks the session, permissions, and parameters first. Returns false when that fails.
 */
export async function startDownload(url: string): Promise<boolean> {
  const response = await sessionFetch(url, { method: 'HEAD' });
  if (!response.ok) return false;
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  document.body.appendChild(link);
  link.click();
  link.remove();
  return true;
}
