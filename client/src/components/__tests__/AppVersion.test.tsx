import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AppVersion } from '../AppVersion';

describe('AppVersion', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_VERSION', '202612141458');
    vi.stubEnv('VITE_BRANCH', 'dev');
    vi.stubEnv('VITE_COMMIT_HASH', 'abc12345');
    vi.stubEnv('VITE_BUILD_DATE', '2026-12-14');
    vi.stubEnv('VITE_REPO_URL', 'https://github.com/example/crowdsec-web-ui');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('labels dev builds with the dev- prefix and links to the commit', () => {
    render(<AppVersion />);

    const version = screen.getByRole('link', { name: 'dev-202612141458' });
    expect(version).toHaveAttribute('href', 'https://github.com/example/crowdsec-web-ui/commit/abc12345');
    expect(version).toHaveAttribute('title', '2026-12-14');
  });

  test('does not add the dev- prefix twice', () => {
    vi.stubEnv('VITE_VERSION', 'dev-202612141458');
    render(<AppVersion />);

    expect(screen.getByRole('link', { name: 'dev-202612141458' })).toBeInTheDocument();
  });

  test('shows plain text without a repository URL and no tooltip without a build date', () => {
    vi.stubEnv('VITE_BRANCH', 'main');
    vi.stubEnv('VITE_VERSION', '2026.12.4');
    vi.stubEnv('VITE_REPO_URL', '');
    vi.stubEnv('VITE_BUILD_DATE', '');
    render(<AppVersion />);

    const version = screen.getByText('v2026.12.4');
    expect(version.tagName).toBe('SPAN');
    expect(version).not.toHaveAttribute('title');
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  test('renders nothing without a version', () => {
    vi.stubEnv('VITE_VERSION', '');
    const { container } = render(<AppVersion />);

    expect(container).toBeEmptyDOMElement();
  });
});
