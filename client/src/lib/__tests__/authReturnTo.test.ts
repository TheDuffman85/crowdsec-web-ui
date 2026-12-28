import { describe, expect, test } from 'vitest';
import { readAuthReturnTo } from '../../../../shared/authReturnTo';

describe('login return destinations', () => {
    test.each(['/', '/alerts?id=70&instance=abc#events', '/decisions?q=id%3A123&include_expired=true', '/ip-inspector?ip=2001%3Adb8%3A%3A1&instance=west', '/settings', '/alerts/?id=70&instance=west', '/ALERTS/?id=70'])('preserves %s', (value) => {
        expect(readAuthReturnTo(value)).toBe(value);
    });
    test.each([
        null, '', 'https://evil.example/alerts', '//evil.example/alerts', '/\\evil.example/alerts',
        '/login?returnTo=/alerts', '/login/', '/LOGIN/', '/setup', '/api/auth/oidc/login', '/crowdsec/alerts',
        '/foo/../alerts', '/%2e%2e/alerts', '/%2f%2fevil.example', '/alerts\n', '/alerts?x=\rfoo',
        `/alerts?q=${'a'.repeat(2048)}`,
    ])('rejects external, invalid, or looping destination %s', (value) => {
        expect(readAuthReturnTo(value)).toBeNull();
    });
});
