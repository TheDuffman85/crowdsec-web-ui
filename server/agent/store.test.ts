import { describe, expect, it } from 'vitest';
import { createNotificationSecretStore } from '../notifications/secret-store';
import { createAgentNodeStore, normalizeAgentUrl } from './store';
import type { CrowdsecDatabase } from '../database';

function createMemoryDatabase(): CrowdsecDatabase {
  const meta = new Map<string, string>();
  return {
    getMeta: (key: string) => {
      const value = meta.get(key);
      return value !== undefined ? { key, value } : undefined;
    },
    setMeta: (key: string, value: string) => {
      meta.set(key, value);
    },
  } as unknown as CrowdsecDatabase;
}

describe('normalizeAgentUrl', () => {
  it('accepts http and https URLs and trims trailing slashes', () => {
    expect(normalizeAgentUrl('http://192.0.2.10:8095///')).toBe('http://192.0.2.10:8095');
    expect(normalizeAgentUrl('https://node.example.com/agent/')).toBe('https://node.example.com/agent');
  });

  it('rejects non-http protocols and malformed URLs', () => {
    expect(() => normalizeAgentUrl('ftp://192.0.2.10:8095')).toThrow();
    expect(() => normalizeAgentUrl('not-a-url')).toThrow();
  });
});

describe('createAgentNodeStore', () => {
  it('encrypts agent tokens at rest and supports upsert/list/remove', () => {
    const db = createMemoryDatabase();
    const secretStore = createNotificationSecretStore('test-secret-key-for-agent-store');
    const store = createAgentNodeStore(db, secretStore);

    const saved = store.upsert({
      instanceId: 'node-1',
      url: 'http://192.0.2.10:8095/',
      token: 'abcdef0123456789abcdef0123456789',
      enabled: true,
    });

    expect(saved.url).toBe('http://192.0.2.10:8095');
    expect(saved.token).toBe('abcdef0123456789abcdef0123456789');

    // Stored payload in SQLite meta must be encrypted, never plaintext token
    const rawMeta = db.getMeta('node_agents_config')?.value ?? '';
    expect(rawMeta.startsWith('enc:v1:')).toBe(true);
    expect(rawMeta).not.toContain('abcdef0123456789abcdef0123456789');

    // Updating URL without token preserves existing token
    const updated = store.upsert({
      instanceId: 'node-1',
      url: 'http://192.0.2.10:8096',
      enabled: false,
    });
    expect(updated.token).toBe('abcdef0123456789abcdef0123456789');
    expect(updated.enabled).toBe(false);
    expect(store.list()).toHaveLength(1);

    expect(store.remove('node-1')).toBe(true);
    expect(store.get('node-1')).toBeNull();
  });
});
