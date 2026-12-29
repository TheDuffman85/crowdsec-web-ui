import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { createRuntimeConfig as createRuntimeConfigImpl, getIntervalName, parseBooleanEnv, parseCsvEnv, parseLookbackToMs, parseOidcScope, parseOidcUnmatchedRole, parseOptionalBooleanEnv, parseRefreshInterval, parseTimeFormat, parseTimeZone } from '../../config';
import { ConfigurationLoadError } from '../../config-error';
import { createMissingConfigPath, createRuntimeConfig, createTempConfig, createTempSecret, tempDirs } from './harness';

describe('configuration overrides', () => {
  const sidebarSettings = [
    ['allowlistsSidebarVisible', 'CONFIG_UI_ALLOWLISTS_SIDEBAR_VISIBLE'],
    ['metricsSidebarVisible', 'CONFIG_UI_METRICS_SIDEBAR_VISIBLE'],
    ['statisticsSidebarVisible', 'CONFIG_UI_STATISTICS_SIDEBAR_VISIBLE'],
    ['ipInspectorEnabled', 'CONFIG_UI_IP_INSPECTOR_ENABLED'],
  ] as const;

  test.each(sidebarSettings)('defaults %s visibility on without managing it', (setting) => {
    const configFile = createMissingConfigPath();
    for (let start = 0; start < 2; start += 1) {
      const config = createRuntimeConfigImpl({}, { defaultConfigFile: configFile });
      expect(config[setting]).toBe(true);
      expect(config[`${setting}Managed`]).toBe(false);
    }
  });

  test.each(sidebarSettings)('supports %s in YAML and environment overrides', (setting, envName) => {
    const configFile = createMissingConfigPath();
    createRuntimeConfigImpl({}, { defaultConfigFile: configFile });
    writeFileSync(configFile, `${readFileSync(configFile, 'utf8')}\nui:\n  ${setting}: false\n`);
    const fromFile = createRuntimeConfigImpl({ CONFIG_FILE: configFile });
    expect(fromFile[setting]).toBe(false);
    expect(fromFile[`${setting}Managed`]).toBe(true);
    const overridden = createRuntimeConfigImpl({ CONFIG_FILE: configFile, [envName]: 'true' });
    expect(overridden[setting]).toBe(true);
    expect(overridden.configEnvironmentOverrides).toContainEqual({
      name: envName, path: ['ui', setting],
    });
    expect(createRuntimeConfigImpl({ CONFIG_FILE: configFile })[setting]).toBe(false);
  });

  test.each(sidebarSettings)('generates and reloads configured %s and rejects invalid values', (setting, envName) => {
    const configFile = createMissingConfigPath();
    expect(createRuntimeConfigImpl({ [envName]: 'false' }, { defaultConfigFile: configFile })[setting]).toBe(false);
    expect(createRuntimeConfigImpl({ CONFIG_FILE: configFile })[setting]).toBe(false);
    expect(() => createRuntimeConfigImpl({ CONFIG_FILE: configFile, [envName]: 'nope' })).toThrow(`ui.${setting} must be a boolean`);
  });

  test('keeps the sync warning off by default and reads it from YAML and environment overrides', () => {
    const configFile = createMissingConfigPath();
    expect(createRuntimeConfigImpl({}, { defaultConfigFile: configFile }).syncWarningVisible).toBe(false);
    writeFileSync(configFile, `${readFileSync(configFile, 'utf8')}\nui:\n  syncWarningVisible: true\n`);
    expect(createRuntimeConfigImpl({ CONFIG_FILE: configFile }).syncWarningVisible).toBe(true);
    const overridden = createRuntimeConfigImpl({ CONFIG_FILE: configFile, CONFIG_UI_SYNC_WARNING_VISIBLE: 'false' });
    expect(overridden.syncWarningVisible).toBe(false);
    expect(overridden.configEnvironmentOverrides).toContainEqual({
      name: 'CONFIG_UI_SYNC_WARNING_VISIBLE', path: ['ui', 'syncWarningVisible'],
    });
    expect(() => createRuntimeConfigImpl({ CONFIG_FILE: configFile, CONFIG_UI_SYNC_WARNING_VISIBLE: 'nope' }))
      .toThrow('ui.syncWarningVisible must be a boolean');
  });

  const clientIds = [
    ['123456', '123456'],
    ['123456789012345678901', '123456789012345678901'],
    ['00123456', '00123456'],
    ['crowdsec-web-ui', 'crowdsec-web-ui'],
    ['"123456789012345678901"', '123456789012345678901'],
    ["'00123456'", '00123456'],
    ['true', 'true'],
    ['false', 'false'],
    ['null', 'null'],
    ['  00123456  ', '00123456'],
  ];

  test.each(clientIds)('generates and reloads the exact OIDC client ID from %j', (value, expected) => {
    const configFile = createMissingConfigPath();
    const config = createRuntimeConfigImpl({
      CONFIG_AUTH_OIDC_CLIENT_ID: value,
    }, { defaultConfigFile: configFile });

    expect(config.dashboardAuth.oidcClientId).toBe(expected);
    expect(parseYaml(readFileSync(configFile, 'utf8')).auth.oidc.clientId).toBe(expected);
    expect(createRuntimeConfigImpl({ CONFIG_FILE: configFile }).dashboardAuth.oidcClientId).toBe(expected);
  });

  test.each(clientIds)('overrides and persists the exact OIDC client ID from %j', (value, expected) => {
    const configFile = createMissingConfigPath();
    createRuntimeConfigImpl({ CONFIG_AUTH_OIDC_CLIENT_ID: 'original-client' }, { defaultConfigFile: configFile });
    const original = readFileSync(configFile, 'utf8');
    const env = { CONFIG_FILE: configFile, CONFIG_AUTH_OIDC_CLIENT_ID: value };

    expect(createRuntimeConfigImpl(env).dashboardAuth.oidcClientId).toBe(expected);
    expect(readFileSync(configFile, 'utf8')).toBe(original);
    expect(createRuntimeConfigImpl({ CONFIG_FILE: configFile }).dashboardAuth.oidcClientId).toBe('original-client');

    expect(createRuntimeConfigImpl({ ...env, CONFIG_PERSIST_OVERRIDES: 'true' }).dashboardAuth.oidcClientId).toBe(expected);
    expect(parseYaml(readFileSync(configFile, 'utf8')).auth.oidc.clientId).toBe(expected);
    expect(createRuntimeConfigImpl({ CONFIG_FILE: configFile }).dashboardAuth.oidcClientId).toBe(expected);
  });

  test.each(['', '   ', '""', '[client]', '{client: value}', '"unterminated'])(
    'rejects invalid OIDC client ID %j without writing configuration',
    (value) => {
      const configFile = createMissingConfigPath();
      const expectedError = value === '"unterminated'
        ? /failed to parse CONFIG_AUTH_OIDC_CLIENT_ID as YAML/i
        : /auth\.oidc\.clientId must be a non-empty string/i;

      expect(() => createRuntimeConfigImpl({
        CONFIG_AUTH_OIDC_CLIENT_ID: value,
      }, { defaultConfigFile: configFile })).toThrow(expectedError);
      expect(existsSync(configFile)).toBe(false);

      createRuntimeConfigImpl({}, { defaultConfigFile: configFile });
      const original = readFileSync(configFile, 'utf8');
      for (const persist of ['false', 'true']) {
        expect(() => createRuntimeConfigImpl({
          CONFIG_FILE: configFile,
          CONFIG_AUTH_OIDC_CLIENT_ID: value,
          CONFIG_PERSIST_OVERRIDES: persist,
        })).toThrow(expectedError);
        expect(readFileSync(configFile, 'utf8')).toBe(original);
      }
    },
  );

  test('keeps other environment override types when configuring a numeric OIDC client ID', () => {
    const config = createRuntimeConfig({
      CONFIG_AUTH_OIDC_CLIENT_ID: '123456789012345678901',
      CONFIG_SERVER_PORT: '4200',
      CONFIG_UI_READ_ONLY: 'true',
      CONFIG_AUTH_OIDC_ADMIN_GROUPS: '[crowdsec_admins]',
      CONFIG_AUTH_OIDC_OPERATOR_GROUPS: '[crowdsec_operators]',
      CONFIG_AUTH_OIDC_READ_ONLY_GROUPS: '[crowdsec_users]',
      CONFIG_AUTH_OIDC_CLIENT_SECRET: '00123456',
    });

    expect(config.port).toBe(4200);
    expect(config.readOnly).toBe(true);
    expect(config.dashboardAuth).toMatchObject({
      oidcClientId: '123456789012345678901',
      oidcClientSecret: '00123456',
      oidcAdminGroups: ['crowdsec_admins'],
      oidcOperatorGroups: ['crowdsec_operators'],
      oidcReadOnlyGroups: ['crowdsec_users'],
    });
  });

  test('still requires a string client ID in whole-section overrides and YAML files', () => {
    const configFile = createTempConfig('auth:\n  oidc:\n    clientId: 123456\n');
    expect(() => createRuntimeConfigImpl({ CONFIG_FILE: configFile }))
      .toThrow(/auth\.oidc\.clientId must be a non-empty string/i);
    expect(() => createRuntimeConfig({ CONFIG_AUTH: '{oidc: {clientId: 123456}}' }))
      .toThrow(/auth\.oidc\.clientId must be a non-empty string/i);
  });

  test('applies CONFIG_ values without modifying an existing YAML', () => {
    const generatedConfigFile = createMissingConfigPath();
    createRuntimeConfigImpl({ CONFIG_SERVER_PORT: '4100' }, { defaultConfigFile: generatedConfigFile });
    const original = readFileSync(generatedConfigFile, 'utf8');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const config = createRuntimeConfigImpl({
        CONFIG_SERVER_PORT: '4200',
        CONFIG_CROWDSEC_SYNC_REFRESH_INTERVAL: '5m',
      }, { defaultConfigFile: generatedConfigFile });
      expect(config.port).toBe(4200);
      expect(config.refreshIntervalMs).toBe(300_000);
      expect(readFileSync(generatedConfigFile, 'utf8')).toBe(original);
      expect(log).toHaveBeenCalledWith(`Applied CONFIG_ overrides to application configuration from ${generatedConfigFile}.`);
      expect(log).toHaveBeenCalledWith('  CONFIG_SERVER_PORT -> server.port: 4100 -> 4200');
      expect(log).toHaveBeenCalledWith('  CONFIG_CROWDSEC_SYNC_REFRESH_INTERVAL -> crowdsec.sync.refreshInterval: <unset> -> "5m"');
    } finally {
      log.mockRestore();
    }
  });

  test('applies and validates CONFIG_SERVER_HOSTNAME', () => {
    const generatedConfigFile = createMissingConfigPath();
    createRuntimeConfigImpl({}, { defaultConfigFile: generatedConfigFile });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(createRuntimeConfigImpl({}, { defaultConfigFile: generatedConfigFile }).hostname).toBeUndefined();
      for (const hostname of ['crowdsec.example.com', 'relay', '192.0.2.1', '2001:db8::1']) {
        expect(createRuntimeConfigImpl({ CONFIG_SERVER_HOSTNAME: ` ${hostname} ` }, { defaultConfigFile: generatedConfigFile }).hostname).toBe(hostname);
      }
      for (const hostname of ['crowdsec.example.com\r\nRSET', 'crowd sec', '-crowdsec.example.com', 'crowdsec..example.com']) {
        expect(() => createRuntimeConfigImpl({ CONFIG_SERVER_HOSTNAME: hostname }, { defaultConfigFile: generatedConfigFile }))
          .toThrow(/Invalid server\.hostname value/);
      }
    } finally {
      log.mockRestore();
    }
  });

  test('applies and validates CONFIG_SERVER_LOG_LEVEL', () => {
    const generatedConfigFile = createMissingConfigPath();
    createRuntimeConfigImpl({}, { defaultConfigFile: generatedConfigFile });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(createRuntimeConfigImpl({}, { defaultConfigFile: generatedConfigFile }).logLevel).toBe('info');
      for (const [value, expected] of [['info', 'info'], ['warn', 'warn'], [' ERROR ', 'error']]) {
        expect(createRuntimeConfigImpl({ CONFIG_SERVER_LOG_LEVEL: value }, { defaultConfigFile: generatedConfigFile }).logLevel).toBe(expected);
      }
      expect(() => createRuntimeConfigImpl({ CONFIG_SERVER_LOG_LEVEL: 'verbose' }, { defaultConfigFile: generatedConfigFile }))
        .toThrow(ConfigurationLoadError);
    } finally {
      log.mockRestore();
    }
  });

  test.each([
    ['logLevel', 'verbose', 'server.logLevel must be one of: info, warn, error.'],
    ['hostname', 'bad host', 'Invalid server.hostname value "bad host".'],
  ])('never writes an invalid server.%s to the config file', (key, value, message) => {
    const name = key === 'logLevel' ? 'CONFIG_SERVER_LOG_LEVEL' : 'CONFIG_SERVER_HOSTNAME';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const override of [{ [name]: value }, { CONFIG_SERVER: `{${key}: ${value}}` }]) {
        const newFile = createMissingConfigPath();
        expect(() => createRuntimeConfigImpl(override, { defaultConfigFile: newFile })).toThrow(message);
        expect(existsSync(newFile)).toBe(false);

        const existingFile = createMissingConfigPath();
        createRuntimeConfigImpl({}, { defaultConfigFile: existingFile });
        const saved = readFileSync(existingFile, 'utf8');
        let error: unknown;
        try {
          createRuntimeConfigImpl({ ...override, CONFIG_PERSIST_OVERRIDES: 'true' }, { defaultConfigFile: existingFile });
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(ConfigurationLoadError);
        expect((error as Error).message).toContain(message);
        expect(readFileSync(existingFile, 'utf8')).toBe(saved);
        expect(createRuntimeConfigImpl({}, { defaultConfigFile: existingFile })).toMatchObject({ logLevel: 'info', hostname: undefined });
      }
    } finally {
      log.mockRestore();
    }
  });

  test('ignores server variables without the CONFIG_ prefix', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const undocumented = { SERVER_LOG_LEVEL: 'debug', SERVER_HOSTNAME: 'bad host' };
    try {
      expect(createRuntimeConfigImpl(undocumented, { defaultConfigFile: createMissingConfigPath() }))
        .toMatchObject({ logLevel: 'info', hostname: undefined });
      expect(createRuntimeConfigImpl(
        { ...undocumented, CONFIG_SERVER_LOG_LEVEL: 'warn', CONFIG_SERVER_HOSTNAME: 'crowdsec.example.com' },
        { defaultConfigFile: createMissingConfigPath() },
      )).toMatchObject({ logLevel: 'warn', hostname: 'crowdsec.example.com' });
    } finally {
      log.mockRestore();
    }
  });

  test('applies CONFIG_AUDIT_ overrides', () => {
    const generatedConfigFile = createMissingConfigPath();
    createRuntimeConfigImpl({}, { defaultConfigFile: generatedConfigFile });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const config = createRuntimeConfigImpl({
        CONFIG_AUDIT_ENABLED: 'false',
        CONFIG_AUDIT_LOG_FILE: '/var/log/crowdsec-web-ui/audit.log',
      }, { defaultConfigFile: generatedConfigFile });
      expect(config.auditEnabled).toBe(false);
      expect(config.auditLogFile).toBe('/var/log/crowdsec-web-ui/audit.log');
      expect(log).toHaveBeenCalledWith('  CONFIG_AUDIT_ENABLED -> audit.enabled: <unset> -> false');
      expect(log).toHaveBeenCalledWith(
        '  CONFIG_AUDIT_LOG_FILE -> audit.logFile: <unset> -> "/var/log/crowdsec-web-ui/audit.log"',
      );
    } finally {
      log.mockRestore();
    }
  });

  test('persists CONFIG_ values to an existing YAML when explicitly enabled', () => {
    const generatedConfigFile = createMissingConfigPath();
    createRuntimeConfigImpl({ CONFIG_SERVER_PORT: '4100' }, { defaultConfigFile: generatedConfigFile });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const config = createRuntimeConfigImpl({
        CONFIG_PERSIST_OVERRIDES: 'true',
        CONFIG_SERVER_PORT: '4200',
        CONFIG_CROWDSEC_SYNC_REFRESH_INTERVAL: '5m',
      }, { defaultConfigFile: generatedConfigFile });
      expect(config.port).toBe(4200);
      expect(config.refreshIntervalMs).toBe(300_000);
      const persisted = parseYaml(readFileSync(generatedConfigFile, 'utf8'));
      expect(persisted.server.port).toBe(4200);
      expect(persisted.crowdsec.sync.refreshInterval).toBe('5m');
      expect(log).toHaveBeenCalledWith(
        `Applied CONFIG_ overrides and persisted application configuration to ${generatedConfigFile}.`,
      );
    } finally {
      log.mockRestore();
    }
  });

  test('rejects an over-long maintenance timeout override before writing any configuration', () => {
    const maxMessage = /storage\.maintenanceTimeout must be at most 2147483647ms/i;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // First start: the generated file must not be created.
      const generatedConfigFile = createMissingConfigPath();
      expect(() => createRuntimeConfigImpl(
        { CONFIG_STORAGE_MAINTENANCE_TIMEOUT: '25d' },
        { defaultConfigFile: generatedConfigFile },
      )).toThrow(maxMessage);
      expect(existsSync(generatedConfigFile)).toBe(false);

      // Persisted overrides: the existing file must stay as it was.
      createRuntimeConfigImpl({ CONFIG_SERVER_PORT: '4100' }, { defaultConfigFile: generatedConfigFile });
      const before = readFileSync(generatedConfigFile, 'utf8');
      expect(() => createRuntimeConfigImpl({
        CONFIG_PERSIST_OVERRIDES: 'true',
        CONFIG_STORAGE_MAINTENANCE_TIMEOUT: '25d',
      }, { defaultConfigFile: generatedConfigFile })).toThrow(maxMessage);
      expect(readFileSync(generatedConfigFile, 'utf8')).toBe(before);
      expect(createRuntimeConfigImpl({}, { defaultConfigFile: generatedConfigFile }).dbMaintenanceTimeoutMs).toBe(3_600_000);
    } finally {
      log.mockRestore();
    }
  });

  test('does not treat the disabled persistence setting as a CONFIG_ override', () => {
    const generatedConfigFile = createMissingConfigPath();
    createRuntimeConfigImpl({ CONFIG_SERVER_PORT: '4100' }, { defaultConfigFile: generatedConfigFile });
    const original = readFileSync(generatedConfigFile, 'utf8');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const config = createRuntimeConfigImpl({
        CONFIG_PERSIST_OVERRIDES: 'false',
      }, { defaultConfigFile: generatedConfigFile });
      expect(config.port).toBe(4100);
      expect(readFileSync(generatedConfigFile, 'utf8')).toBe(original);
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Applied CONFIG_ overrides'));
    } finally {
      log.mockRestore();
    }
  });

  test('logs secret override sources without exposing their values', () => {
    const configFile = createTempConfig(`
server:
  port: 3100
auth:
  sessionSecret: old-secret
instances:
  - id: default
    name: CrowdSec
    lapi:
      url: http://crowdsec:8080
      auth: { type: none }
`);
    const notificationSecretFile = createTempSecret('notification-secret-from-file');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      createRuntimeConfigImpl({
        CONFIG_FILE: configFile,
        CONFIG_AUTH_SESSION_SECRET: 'new-session-secret',
        CONFIG_NOTIFICATIONS_SECRET_KEY_FILE: notificationSecretFile,
        CONFIG_INSTANCE_LAPI_AUTH_USERNAME: 'watcher',
        CONFIG_INSTANCE_LAPI_AUTH_PASSWORD: 'new-lapi-password',
      });

      expect(log).toHaveBeenCalledWith(
        '  CONFIG_AUTH_SESSION_SECRET -> auth.sessionSecret: "[redacted]" -> "[redacted; env: CONFIG_AUTH_SESSION_SECRET]"',
      );
      expect(log).toHaveBeenCalledWith(
        `  CONFIG_NOTIFICATIONS_SECRET_KEY_FILE -> notifications.secretKey: <unset> -> "[redacted; file: ${notificationSecretFile}]"`,
      );
      expect(log).toHaveBeenCalledWith(
        '  CONFIG_INSTANCE_LAPI_AUTH_PASSWORD -> instances[0].lapi.auth.password: <unset> -> "[redacted; env: CONFIG_INSTANCE_LAPI_AUTH_PASSWORD]"',
      );
      const output = log.mock.calls.flat().join('\n');
      expect(output).not.toContain('old-secret');
      expect(output).not.toContain('new-session-secret');
      expect(output).not.toContain('notification-secret-from-file');
      expect(output).not.toContain('new-lapi-password');
    } finally {
      log.mockRestore();
    }
  });

  test('redacts secrets inside section overrides with nested arrays', () => {
    const configFile = createTempConfig(`
server:
  port: 3100
auth:
  enabled: false
  sessionSecret: old-section-secret
  oidc:
    adminGroups: [operators]
instances:
  - id: default
    name: CrowdSec
    lapi:
      url: http://crowdsec:8080
      auth: { type: none }
`);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const config = createRuntimeConfigImpl({
        CONFIG_FILE: configFile,
        CONFIG_AUTH: '{ enabled: false, sessionSecret: new-section-secret, oidc: { adminGroups: [admins, secops] } }',
      });

      expect(config.dashboardAuth.oidcAdminGroups).toEqual(['admins', 'secops']);
      const output = log.mock.calls.flat().join('\n');
      expect(output).toContain('CONFIG_AUTH -> auth:');
      expect(output).toContain('[redacted]');
      expect(output).toContain('admins');
      expect(output).toContain('secops');
      expect(output).not.toContain('old-section-secret');
      expect(output).not.toContain('new-section-secret');
    } finally {
      log.mockRestore();
    }
  });

  test('applies CONFIG_ values without modifying the file selected by CONFIG_FILE', () => {
    const configFile = createTempConfig(`
# This comment should survive environment merges.
server:
  port: 3100
ui:
  readOnly: false
instances:
  - id: default
    name: CrowdSec
    lapi:
      url: http://crowdsec:8080
      auth: { type: none }
    metrics: [ { url: http://old-crowdsec:6060/metrics, id: "0", name: Metrics 0, auth: { type: none } } ]
`);
    const original = readFileSync(configFile, 'utf8');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const config = createRuntimeConfigImpl({
        CONFIG_FILE: configFile,
        CONFIG_SERVER_PORT: '3200',
        CONFIG_UI_READ_ONLY: 'true',
        CONFIG_AUTH_OIDC_ADMIN_GROUPS_0: 'admins',
        CONFIG_AUTH_OIDC_ADMIN_GROUPS_1: 'secops',
        CONFIG_INSTANCE_LAPI_AUTH_USERNAME: 'watcher',
        CONFIG_INSTANCE_LAPI_AUTH_PASSWORD: 'persist-by-reference',
        CONFIG_INSTANCE_METRICS_URL: 'http://crowdsec:6060/metrics',
      });
      expect(config.port).toBe(3200);
      expect(config.readOnly).toBe(true);
      expect(config.dashboardAuth.oidcAdminGroups).toEqual(['admins', 'secops']);
      expect(config.instances[0].lapiAuth).toEqual({ mode: 'password', user: 'watcher', password: 'persist-by-reference' });
      expect(config.instances[0].prometheus[0]).toMatchObject({ id: '0', name: 'Metrics 0', auth: { type: 'none' } });
      expect(readFileSync(configFile, 'utf8')).toBe(original);

      const withoutAuth = createRuntimeConfigImpl({
        CONFIG_FILE: configFile,
        CONFIG_INSTANCE_LAPI_AUTH_TYPE: 'none',
        CONFIG_INSTANCE_METRICS_URL: 'http://crowdsec:6060/metrics',
      });
      expect(withoutAuth.instances[0].lapiAuth).toEqual({ mode: 'none' });
      expect(readFileSync(configFile, 'utf8')).toBe(original);
    } finally {
      log.mockRestore();
    }
  });

  test('persists overrides to CONFIG_FILE without writing plaintext secrets', () => {
    const configFile = createTempConfig(`
# This comment should survive environment merges.
server:
  port: 3100
instances:
  - id: default
    name: CrowdSec
    lapi:
      url: http://crowdsec:8080
      auth: { type: none }
    metrics: [ { url: http://old-crowdsec:6060/metrics, id: "0", name: Metrics 0, auth: { type: none } } ]
`);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const config = createRuntimeConfigImpl({
        CONFIG_FILE: configFile,
        CONFIG_PERSIST_OVERRIDES: 'yes',
        CONFIG_SERVER_PORT: '3200',
        CONFIG_INSTANCE_LAPI_AUTH_USERNAME: 'watcher',
        CONFIG_INSTANCE_LAPI_AUTH_PASSWORD: 'do-not-persist-this-secret',
        CONFIG_INSTANCE_METRICS_URL: 'http://crowdsec:6060/metrics',
      });
      expect(config.port).toBe(3200);
      expect(config.instances[0].lapiAuth).toEqual({
        mode: 'password', user: 'watcher', password: 'do-not-persist-this-secret',
      });

      const persistedYaml = readFileSync(configFile, 'utf8');
      const persisted = parseYaml(persistedYaml);
      expect(persisted.server.port).toBe(3200);
      expect(persisted.instances[0].lapi.auth.password).toEqual({
        env: 'CONFIG_INSTANCE_LAPI_AUTH_PASSWORD',
      });
      expect(persistedYaml).toContain('# This comment should survive environment merges.');
      expect(persistedYaml).not.toContain('do-not-persist-this-secret');
      expect(persistedYaml).not.toContain('metrics: [');
    } finally {
      log.mockRestore();
    }
  });

  test('rejects an invalid CONFIG_PERSIST_OVERRIDES value', () => {
    const configFile = createTempConfig(`
instances:
  - id: default
    name: CrowdSec
    lapi:
      url: http://crowdsec:8080
      auth: { type: none }
`);
    const original = readFileSync(configFile, 'utf8');
    expect(() => createRuntimeConfigImpl({
      CONFIG_FILE: configFile,
      CONFIG_PERSIST_OVERRIDES: 'sometimes',
      CONFIG_SERVER_PORT: '3200',
    })).toThrow(/CONFIG_PERSIST_OVERRIDES must be a boolean/i);
    expect(readFileSync(configFile, 'utf8')).toBe(original);
  });

  test('validates CONFIG_ setup values before writing the YAML', () => {
    const generatedConfigFile = createMissingConfigPath();
    expect(() => createRuntimeConfigImpl({
      CONFIG_SERVER_PORT: 'not-a-port',
    }, { defaultConfigFile: generatedConfigFile })).toThrow(/server\.port must be a positive integer/i);
    expect(existsSync(generatedConfigFile)).toBe(false);
  });

  test('does not modify an existing YAML when a CONFIG_ override is invalid', () => {
    const configFile = createTempConfig(`
server:
  port: 3100
instances:
  - id: default
    name: CrowdSec
    lapi:
      url: http://crowdsec:8080
      auth: { type: none }
`);
    const original = readFileSync(configFile, 'utf8');
    expect(() => createRuntimeConfigImpl({
      CONFIG_FILE: configFile,
      CONFIG_SERVER_PORT: 'not-a-port',
    })).toThrow(/server\.port must be a positive integer/i);
    expect(readFileSync(configFile, 'utf8')).toBe(original);
  });

  test('reports the config file and overrides when merged configuration is invalid', () => {
    const configFile = createTempConfig(`
instances:
  - id: default
    name: CrowdSec
    lapi:
      url: http://crowdsec:8080
      auth: { type: none }
`);

    let failure: unknown;
    try {
      createRuntimeConfigImpl({
        CONFIG_FILE: configFile,
        CONFIG_INSTANCE_LAPI_URL: '',
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ConfigurationLoadError);
    expect(failure).toMatchObject({
      message: 'instances[0].lapi.url must be a non-empty string.',
      configFile,
      overrideNames: ['CONFIG_INSTANCE_LAPI_URL'],
    });
  });

  test('rejects unknown indexed CONFIG_ paths', () => {
    const generatedConfigFile = createMissingConfigPath();
    expect(() => createRuntimeConfigImpl({
      CONFIG_INSTANCES_0_LAPI_URl: 'http://typo:8080',
    }, { defaultConfigFile: generatedConfigFile })).toThrow(/unknown indexed CONFIG_ variable/i);
    expect(existsSync(generatedConfigFile)).toBe(false);
  });

  test('rejects duplicate shorthand and indexed CONFIG_ paths', () => {
    const generatedConfigFile = createMissingConfigPath();
    expect(() => createRuntimeConfigImpl({
      CONFIG_INSTANCES_NAME: 'Old shorthand',
    }, { defaultConfigFile: generatedConfigFile })).toThrow(/Use CONFIG_INSTANCE_\*/i);
    expect(() => createRuntimeConfigImpl({
      CONFIG_INSTANCE_NAME: 'Shorthand',
      CONFIG_INSTANCES_0_NAME: 'Indexed',
    }, { defaultConfigFile: generatedConfigFile })).toThrow(/both .* target the same setting/i);
    expect(() => createRuntimeConfigImpl({
      CONFIG_INSTANCE_METRICS_URL: 'http://crowdsec:6060/metrics',
      CONFIG_INSTANCES_0_METRICS_0_URL: 'http://crowdsec:6061/metrics',
    }, { defaultConfigFile: generatedConfigFile })).toThrow(/both .* target the same setting/i);
  });

  test('explains skipped instance indexes and reports only the overrides after the gap', () => {
    const configFile = createTempConfig(`
instances:
  - id: default
    name: CrowdSec
    lapi:
      url: http://crowdsec:8080
      auth: { type: none }
`);

    let failure: unknown;
    try {
      createRuntimeConfigImpl({
        CONFIG_FILE: configFile,
        CONFIG_INSTANCE_LAPI_URL: 'http://primary:8080',
        CONFIG_INSTANCES_2_ICON: 'shield',
        CONFIG_INSTANCES_2_LAPI_URL: 'http://third:8080',
        CONFIG_INSTANCES_2_LAPI_AUTH_USERNAME: 'watcher',
        CONFIG_INSTANCES_2_LAPI_AUTH_PASSWORD: 'secret',
        CONFIG_INSTANCES_2_METRICS_URL: 'http://third:6060/metrics',
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ConfigurationLoadError);
    expect(failure).toMatchObject({
      message: expect.stringMatching(
        /instance index 1 is missing before configured index 2.*zero-based and contiguous.*rename CONFIG_INSTANCES_2_\* to CONFIG_INSTANCES_1_\*/i,
      ),
      overrideNames: [
        'CONFIG_INSTANCES_2_ICON',
        'CONFIG_INSTANCES_2_LAPI_AUTH_PASSWORD',
        'CONFIG_INSTANCES_2_LAPI_AUTH_USERNAME',
        'CONFIG_INSTANCES_2_LAPI_URL',
        'CONFIG_INSTANCES_2_METRICS_URL',
      ],
    });
  });

  test('explains skipped metrics indexes', () => {
    const generatedConfigFile = createMissingConfigPath();
    expect(() => createRuntimeConfigImpl({
      CONFIG_INSTANCE_LAPI_URL: 'http://crowdsec:8080',
      CONFIG_INSTANCE_METRICS_URL: 'http://crowdsec:6060/metrics',
      CONFIG_INSTANCE_METRICS_2_URL: 'http://crowdsec:6062/metrics',
    }, { defaultConfigFile: generatedConfigFile })).toThrow(
      /metrics index 1 is missing for instance 0 before configured index 2.*zero-based and contiguous.*METRICS_1_\*/i,
    );
    expect(existsSync(generatedConfigFile)).toBe(false);
  });

  test('explains gaps in indexed CONFIG_ scalar arrays', () => {
    const generatedConfigFile = createMissingConfigPath();
    expect(() => createRuntimeConfigImpl({
      CONFIG_AUTH_OIDC_ADMIN_GROUPS_1: 'secops',
    }, { defaultConfigFile: generatedConfigFile })).toThrow(
      /index 0 is missing for auth\.oidc\.adminGroups.*zero-based and contiguous.*CONFIG_AUTH_OIDC_ADMIN_GROUPS_0/i,
    );
    expect(existsSync(generatedConfigFile)).toBe(false);
  });

  test('keeps the Discord bot optional and supports managed tokens and secret files', () => {
    const configFile = createMissingConfigPath();
    const token = 'discord.fake_token.for-tests';
    const defaults = createRuntimeConfigImpl({}, { defaultConfigFile: configFile });
    expect(defaults.discordBotToken).toBeUndefined();
    const base = readFileSync(configFile, 'utf8');
    expect(parseYaml(base).discord).toBeUndefined();
    writeFileSync(configFile, `${base}\ndiscord:\n  botToken: { env: MY_BOT }\n`);
    expect(createRuntimeConfigImpl({ CONFIG_FILE: configFile, MY_BOT: token }).discordBotToken).toBe(token);
    const override = createRuntimeConfigImpl({ CONFIG_FILE: configFile, CONFIG_DISCORD_BOT_TOKEN_FILE: createTempSecret(token) });
    expect(override.discordBotToken).toBe(token);
    expect(override.configEnvironmentOverrides).toContainEqual({ name: 'CONFIG_DISCORD_BOT_TOKEN_FILE', path: ['discord', 'botToken'] });
    expect(() => createRuntimeConfigImpl({ CONFIG_FILE: configFile, CONFIG_DISCORD_BOT_TOKEN: 'invalid' })).toThrow('discord.botToken');
  });

  test('keeps the CTI API key optional and reads it from YAML, the environment and secret files', () => {
    const configFile = createMissingConfigPath();
    expect(createRuntimeConfigImpl({}, { defaultConfigFile: configFile }).ctiApiKey).toBeUndefined();
    const base = readFileSync(configFile, 'utf8');
    expect(base).toMatch(/# cti:/);
    expect(parseYaml(base).cti).toBeUndefined();
    writeFileSync(configFile, `${base}\ncti:\n  apiKey: { env: MY_CTI }\n`);
    expect(createRuntimeConfigImpl({ CONFIG_FILE: configFile, MY_CTI: 'yaml-key' }).ctiApiKey).toBe('yaml-key');
    expect(createRuntimeConfigImpl({ CONFIG_FILE: configFile, CONFIG_CTI_API_KEY: 'env-key' }).ctiApiKey).toBe('env-key');
    const override = createRuntimeConfigImpl({ CONFIG_FILE: configFile, CONFIG_CTI_API_KEY_FILE: createTempSecret('file-key\n') });
    expect(override.ctiApiKey).toBe('file-key');
    expect(override.configEnvironmentOverrides).toContainEqual({ name: 'CONFIG_CTI_API_KEY_FILE', path: ['cti', 'apiKey'] });
    expect(() => createRuntimeConfigImpl({ CONFIG_FILE: configFile, CONFIG_CTI_API_KEY: 'two words' })).toThrow('cti.apiKey');
  });

  test('reads Telegram settings from YAML and environment overrides, and sets nothing by default', () => {
    const token = '123456789:AAabcdefghijklmnopqrstuvwxyz0123456';
    const configFile = createMissingConfigPath();
    const defaults = createRuntimeConfigImpl({}, { defaultConfigFile: configFile });
    expect(defaults.telegram).toEqual({ serverUrl: 'https://api.telegram.org', actions: {} });
    const base = readFileSync(configFile, 'utf8');
    // The generated file shows every setting without turning anything on.
    expect(base).toMatch(/# telegram:/);
    expect(parseYaml(base).telegram).toBeUndefined();

    writeFileSync(configFile, `${base}
telegram:
  botToken: { file: ${createTempSecret(`${token}\n`)} }
  serverUrl: http://telegram.internal:8081/
  webUiUrl: https://crowdsec.example.com/ui/
  actions: { view: true, deleteDecisions: false }
  linkExpiry: { localDays: never, ssoDays: 30 }
`);
    expect(createRuntimeConfigImpl({ CONFIG_FILE: configFile }).telegram).toEqual({
      botToken: token, serverUrl: 'http://telegram.internal:8081', webUiUrl: 'https://crowdsec.example.com/ui',
      actions: { view: true, deleteDecisions: false }, localExpiryDays: null, ssoExpiryDays: 30,
    });
    const overridden = createRuntimeConfigImpl({ CONFIG_FILE: configFile, CONFIG_TELEGRAM_ACTIONS_VIEW: 'false', CONFIG_TELEGRAM_LINK_EXPIRY_LOCAL_DAYS: '14' });
    expect(overridden.telegram).toMatchObject({ actions: { view: false }, localExpiryDays: 14 });
    expect(overridden.configEnvironmentOverrides).toContainEqual({ name: 'CONFIG_TELEGRAM_ACTIONS_VIEW', path: ['telegram', 'actions', 'view'] });
  });

  test.each([
    [{ CONFIG_TELEGRAM_BOT_TOKEN: 'not-a-token' }, 'telegram.botToken is not a valid bot token'],
    [{ CONFIG_TELEGRAM_SERVER_URL: 'ftp://example.com' }, 'telegram.serverUrl must be an http or https URL'],
    [{ CONFIG_TELEGRAM_WEB_UI_URL: 'https://user:pass@example.com' }, 'telegram.webUiUrl must be an http or https URL'],
    [{ CONFIG_TELEGRAM_ACTIONS_VIEW: 'maybe' }, 'telegram.actions.view must be a boolean'],
    [{ CONFIG_TELEGRAM_LINK_EXPIRY_LOCAL_DAYS: '0' }, 'telegram.linkExpiry.localDays'],
    [{ CONFIG_TELEGRAM_LINK_EXPIRY_SSO_DAYS: '366' }, 'telegram.linkExpiry.ssoDays must be at most 365'],
    [{ CONFIG_TELEGRAM_LINK_EXPIRY_SSO_DAYS: 'never' }, 'telegram.linkExpiry.ssoDays'],
  ])('rejects invalid Telegram settings %o', (env, message) => {
    const configFile = createMissingConfigPath();
    createRuntimeConfigImpl({}, { defaultConfigFile: configFile });
    let failure: Error | null = null;
    try {
      createRuntimeConfigImpl({ CONFIG_FILE: configFile, ...env });
    } catch (error) {
      failure = error as Error;
    }
    expect(failure?.message).toContain(message);
    expect(failure?.message).not.toContain('not-a-token');
  });

});
