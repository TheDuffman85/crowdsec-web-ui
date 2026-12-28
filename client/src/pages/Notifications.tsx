import { chatWebhooks, isChatWebhook } from '../../../shared/chat-webhooks';
import { chatSample, chatStatus, chatFieldKeys, chatFields, chatFieldValue } from '../../../shared/chat';
import { mentionKeys } from '../../../shared/discord';
import { SummaryGrid, SummaryItem } from '../components/ui/SummaryGrid';
import { type Dispatch, type ReactNode, type SetStateAction, useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Sortable from 'sortablejs';
import { Bell, Check, CheckCheck, GripVertical, Plus, Send, SendHorizontal, SquarePen, Trash2, WandSparkles } from 'lucide-react';
import {
  bulkDeleteNotifications,
  createNotificationChannel,
  createNotificationRule,
  deleteNotification,
  deleteNotificationChannel,
  deleteNotificationRule,
  deleteReadNotifications,
  fetchNotificationsPaginated,
  fetchNotificationSettings,
  markNotificationRead,
  markNotificationsRead,
  testNotificationChannel,
  testNotificationRule,
  updateNotificationChannel,
  updateNotificationRule,
  fetchConfig,
} from '../lib/api';
import {
  APPRISE_TYPES,
  coerceAppriseConfig,
  coerceEmailConfig,
  coerceGotifyConfig,
  coerceMqttConfig,
  coerceNtfyConfig,
  coerceTelegramConfig,
  coerceWebhookConfig,
  defaultChannelConfig,
  hasStoredSecret,
  STORED_SECRET_SENTINEL,
  validateNotificationChannelConfig,
  type AppriseConfig,
  type EmailConfig,
  type GotifyConfig,
  type MqttConfig,
  type NtfyConfig,
  type TelegramConfig,
  type WebhookAuthConfig,
  type WebhookBodyConfig,
  type WebhookConfig,
  type WebhookField,
} from '../lib/notification-config';
import { formatUpdateTargetVersion } from '../../../shared/update-tag';
import { useNotificationUnreadCount } from '../contexts/useNotificationUnreadCount';
import { useDateTime } from '../lib/dateTime';
import { useRefresh } from '../contexts/useRefresh';
import { useBranding } from '../contexts/useBranding';
import { Badge } from '../components/ui/Badge';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/Card';
import { Modal } from '../components/ui/Modal';
import { Notice } from '../components/ui/Notice';
import { Switch } from '../components/ui/Switch';
import { TelegramChatConnect } from '../components/TelegramChatConnect';
import { useI18n } from '../lib/i18n';
import type {
  AlertMetaValue,
  NotificationChannel,
  NotificationChannelTestResult,
  NotificationChannelType,
  NotificationDeliveryStatus,
  NotificationItem,
  NotificationRule,
  NotificationRuleTestResult,
  NotificationRuleType,
  NotificationSeverity,
  UpsertNotificationRuleRequest,
} from '../types';

type ChannelFormState = {
  name: string;
  type: NotificationChannelType;
  enabled: boolean;
  config: Record<string, AlertMetaValue>;
};

type RuleFormState = {
  name: string;
  type: NotificationRuleType;
  enabled: boolean;
  severity: NotificationSeverity;
  channel_ids: string[];
  mark_read_on_delivery: boolean;
  filters: {
    scenario: string;
    exclude_scenario: boolean;
    target: string;
    include_simulated: boolean;
    values: string;
    countries: string;
    exclude_countries: boolean;
  };
  config: Record<string, string>;
};

type NotificationTestResultState =
  | { kind: 'channel'; name: string; result: NotificationChannelTestResult }
  | { kind: 'rule'; name: string; result: NotificationRuleTestResult };

type ToastState = {
  message: string;
  tone: 'error' | 'success';
} | null;

type NotificationDeleteAction =
  | { kind: 'single'; id: string }
  | { kind: 'selected'; ids: string[] }
  | { kind: 'read' };

const RULE_DEFAULTS: Record<NotificationRuleType, Record<string, string>> = {
  'alert-spike': { window_minutes: '60', percent_increase: '100', minimum_current_alerts: '10' },
  'alert-threshold': { window_minutes: '60', alert_threshold: '25' },
  'new-alert-decision': { window_minutes: '5', event_type: 'both' },
  'new-cve': { max_cve_age_days: '14' },
  'ip-ban': { window_minutes: '60' },
  'application-update': {},
  'crowdsec-update': {},
  'lapi-availability': { outage_threshold_seconds: '60', notify_on_recovery: 'false' },
};

const CHANNEL_ORDER_STORAGE_KEY = 'crowdsec-web-ui:notifications:destination-order';
const RULE_ORDER_STORAGE_KEY = 'crowdsec-web-ui:notifications:rule-order';

const RULE_TYPE_LABEL_KEYS: Record<NotificationRuleType, string> = {
  'alert-spike': 'pages.notifications.ruleTypes.alertSpike',
  'alert-threshold': 'pages.notifications.ruleTypes.alertThreshold',
  'new-alert-decision': 'pages.notifications.ruleTypes.newAlertDecision',
  'new-cve': 'pages.notifications.ruleTypes.recentCve',
  'ip-ban': 'pages.notifications.ruleTypes.ipBan',
  'application-update': 'pages.notifications.ruleTypes.applicationUpdate',
  'crowdsec-update': 'pages.notifications.ruleTypes.crowdsecUpdate',
  'lapi-availability': 'pages.notifications.ruleTypes.lapiAvailability',
};

const SEVERITY_LABEL_KEYS: Record<NotificationSeverity, string> = {
  info: 'pages.notifications.severityInfo',
  warning: 'pages.notifications.severityWarning',
  critical: 'pages.notifications.severityCritical',
};

const DELIVERY_STATUS_LABEL_KEYS: Record<NotificationDeliveryStatus, string> = {
  delivered: 'pages.notifications.deliveryStatuses.delivered',
  failed: 'pages.notifications.deliveryStatuses.failed',
  skipped: 'pages.notifications.deliveryStatuses.skipped',
};

const defaultChannelForm = (type: NotificationChannelType = 'ntfy'): ChannelFormState => ({
  name: '',
  type,
  enabled: true,
  config: cloneConfig(defaultChannelConfig(type)),
});

const defaultRuleForm = (type: NotificationRuleType = 'alert-spike'): RuleFormState => ({
  name: '',
  type,
  enabled: true,
  severity: 'warning',
  channel_ids: [],
  mark_read_on_delivery: false,
  filters: {
    scenario: '',
    exclude_scenario: false,
    target: '',
    include_simulated: false,
    values: '',
    countries: '',
    exclude_countries: false,
  },
  config: { ...RULE_DEFAULTS[type] },
});

function formatGeneratedName(base: string, details: string[]): string {
  const detail = details.filter(Boolean).slice(0, 2).join(' / ');
  return detail ? `${base} · ${detail}` : base;
}

function generateRuleName(form: RuleFormState, t: (key: string) => string): string {
  const fallback = t(`pages.notifications.ruleNameDefaults.${form.type}`);
  if (form.type === 'application-update' || form.type === 'crowdsec-update' || form.type === 'lapi-availability') {
    return fallback;
  }

  const firstTwoValues = (value: string) => {
    const values = value.split(',').map((part) => part.trim()).filter(Boolean);
    return values.slice(0, 2).join(', ') + (values.length > 2 ? '…' : '');
  };
  const scopes = [
    form.filters.exclude_countries ? '' : firstTwoValues(form.filters.countries),
    firstTwoValues(form.filters.values),
    form.filters.target.trim(),
    form.filters.exclude_scenario ? '' : form.filters.scenario.trim(),
  ].filter(Boolean);

  return formatGeneratedName(fallback, scopes);
}

function generateChannelName(form: ChannelFormState, t: (key: string) => string): string {
  const fallback = t(`pages.notifications.destinationNameDefaults.${form.type}`);
  const setting = (key: string) => typeof form.config[key] === 'string' ? String(form.config[key]).trim() : '';
  const hostAndPath = (value: string) => {
    try {
      const url = new URL(value);
      return url.host + (url.pathname === '/' ? '' : url.pathname);
    } catch {
      return '';
    }
  };
  let detail = '';
  if (form.type === 'ntfy') detail = setting('ntfyTopic');
  if (form.type === 'apprise') detail = setting('appriseMode') === 'urls' ? hostAndPath(setting('appriseUrl')) : setting('appriseKey');
  if (form.type === 'gotify') detail = hostAndPath(setting('gotifyUrl'));
  if (form.type === 'email') detail = setting('emailTo').split(/[;,]/)[0].trim();
  if (form.type === 'mqtt') detail = setting('topic');
  if (form.type === 'discord') detail = setting('discordChannelId');
  if (form.type === 'telegram') detail = setting('telegramChatId');
  if (form.type === 'webhook') detail = hostAndPath(setting('url'));
  return formatGeneratedName(fallback, [detail]);
}

function cloneConfig<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function readStoredOrder(storageKey: string): string[] {
  if (typeof window === 'undefined') {
    return [];
  }

  try {
    const rawValue = window.localStorage.getItem(storageKey);
    if (!rawValue) {
      return [];
    }
    const parsedValue = JSON.parse(rawValue);
    return Array.isArray(parsedValue) ? parsedValue.filter((value): value is string => typeof value === 'string') : [];
  } catch {
    return [];
  }
}

function saveStoredOrder(storageKey: string, order: string[]): string[] {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(order));
    } catch {
      // List order is a local convenience; the backend remains the source of truth.
    }
  }

  return order;
}

function mergeStoredOrder(storedOrder: string[], itemIds: string[]): string[] {
  const itemIdSet = new Set(itemIds);
  const orderedExistingIds = storedOrder.filter((id) => itemIdSet.has(id));
  const orderedIdSet = new Set(orderedExistingIds);
  return [...orderedExistingIds, ...itemIds.filter((id) => !orderedIdSet.has(id))];
}

function syncStoredOrder(
  storageKey: string,
  itemIds: string[],
  setOrder: Dispatch<SetStateAction<string[]>>,
): void {
  if (itemIds.length === 0) {
    return;
  }

  setOrder((current) => {
    const storedOrder = readStoredOrder(storageKey);
    const sourceOrder = storedOrder.length > 0 ? storedOrder : current;
    const nextOrder = mergeStoredOrder(sourceOrder, itemIds);
    if (nextOrder.length === current.length && nextOrder.every((id, index) => id === current[index])) {
      return current;
    }

    return saveStoredOrder(storageKey, nextOrder);
  });
}

function applyStoredOrder<T>(items: T[], order: string[], getId: (item: T) => string): T[] {
  if (items.length <= 1) {
    return items;
  }

  const itemsById = new Map(items.map((item) => [getId(item), item]));
  const orderedItems: T[] = [];
  for (const id of order) {
    const item = itemsById.get(id);
    if (item) {
      orderedItems.push(item);
      itemsById.delete(id);
    }
  }

  return [...orderedItems, ...itemsById.values()];
}

function sortNotificationsNewestFirst(items: NotificationItem[]): NotificationItem[] {
  return [...items].sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));
}

function moveItem<T>(items: T[], oldIndex: number, newIndex: number): T[] {
  if (oldIndex < 0 || newIndex < 0 || oldIndex >= items.length || newIndex >= items.length) {
    return items;
  }

  const nextItems = [...items];
  const [item] = nextItems.splice(oldIndex, 1);
  if (item === undefined) {
    return items;
  }

  nextItems.splice(newIndex, 0, item);
  return nextItems;
}

function translateRuleType(type: NotificationRuleType, t: (key: string) => string): string {
  return t(RULE_TYPE_LABEL_KEYS[type]);
}

function translateSeverity(severity: NotificationSeverity, t: (key: string) => string): string {
  return t(SEVERITY_LABEL_KEYS[severity]);
}

function translateDeliveryStatus(status: NotificationDeliveryStatus, t: (key: string) => string): string {
  return t(DELIVERY_STATUS_LABEL_KEYS[status]);
}

function getMetadataString(item: NotificationItem, key: string): string | null {
  const value = item.metadata[key];
  return typeof value === 'string' && value.trim() ? value : null;
}

function getMetadataNumber(item: NotificationItem, key: string): number | null {
  const value = item.metadata[key];
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const numericValue = Number(value);
    return Number.isFinite(numericValue) ? numericValue : null;
  }
  return null;
}

function localizeNotificationText(
  item: NotificationItem,
  t: (key: string, values?: Record<string, string | number | boolean | null | undefined>) => string,
  appName: string,
): { title: string; message: string } {
  const titleValues = { ruleName: item.rule_name };

  if (item.rule_type === 'alert-spike') {
    const count = getMetadataNumber(item, 'current_count');
    const minutes = getMetadataNumber(item, 'window_minutes');
    const percent = getMetadataNumber(item, 'increase_percent');
    const previousCount = getMetadataNumber(item, 'previous_count');
    if (count !== null && minutes !== null && percent !== null && previousCount !== null) {
      return {
        title: t('server.notifications.alertSpike.title', titleValues),
        message: t('server.notifications.alertSpike.message', { count, minutes, percent, previousCount }),
      };
    }
  }

  if (item.rule_type === 'alert-threshold') {
    const count = getMetadataNumber(item, 'matched_alerts');
    const minutes = getMetadataNumber(item, 'window_minutes');
    const threshold = getMetadataNumber(item, 'threshold');
    if (count !== null && minutes !== null && threshold !== null) {
      return {
        title: t('server.notifications.alertThreshold.title', titleValues),
        message: t('server.notifications.alertThreshold.message', { count, minutes, threshold }),
      };
    }
  }

  if (item.rule_type === 'new-alert-decision') {
    const eventType = getMetadataString(item, 'event_type');
    const id = getMetadataString(item, eventType === 'alert' ? 'alert_id' : 'decision_id');
    const scenario = getMetadataString(item, 'scenario');
    const target = getMetadataString(item, 'target');
    const createdAt = getMetadataString(item, 'created_at');
    if (eventType === 'alert' && id && scenario && target && createdAt) {
      return {
        title: t('server.notifications.newEvent.alertTitle', titleValues),
        message: t('server.notifications.newEvent.alertMessage', {
          id,
          scenario,
          source: getMetadataString(item, 'source') || '—',
          target,
          createdAt,
          description: getMetadataString(item, 'message') || '—',
        }),
      };
    }
    if (eventType === 'decision' && id && scenario && target && createdAt) {
      return {
        title: t('server.notifications.newEvent.decisionTitle', titleValues),
        message: t('server.notifications.newEvent.decisionMessage', {
          id,
          type: getMetadataString(item, 'type') || '—',
          value: getMetadataString(item, 'value') || '—',
          scenario,
          target,
          createdAt,
          stopAt: getMetadataString(item, 'stop_at') || '—',
        }),
      };
    }
  }

  if (item.rule_type === 'new-cve') {
    const cveId = getMetadataString(item, 'cve_id');
    const ageDays = getMetadataNumber(item, 'age_days');
    const count = getMetadataNumber(item, 'matched_alerts');
    if (cveId && ageDays !== null && count !== null) {
      return {
        title: t('server.notifications.newCve.title', titleValues),
        message: t('server.notifications.newCve.message', { cveId, ageDays, count }),
      };
    }
  }

  if (item.rule_type === 'ip-ban') {
    const value = getMetadataString(item, 'value');
    if (value) {
      const scenario = getMetadataString(item, 'scenario');
      const stopAt = getMetadataString(item, 'stop_at');
      return {
        title: t('server.notifications.ipBan.title', titleValues),
        message: t('server.notifications.ipBan.message', {
          value,
          scenarioDetail: scenario ? t('server.notifications.ipBan.scenarioDetail', { scenario }) : '',
          stopAtDetail: stopAt ? t('server.notifications.ipBan.stopAtDetail', { stopAt }) : '',
        }),
      };
    }
  }

  if (item.rule_type === 'application-update') {
    const targetVersion = getMetadataString(item, 'remote_version');
    if (targetVersion) {
      const localVersion = getMetadataString(item, 'local_version');
      const tag = getMetadataString(item, 'tag');
      return {
        title: t('server.notifications.applicationUpdate.title', titleValues),
        message: t('server.notifications.applicationUpdate.message', {
          appName,
          currentVersion: localVersion || t('server.notifications.currentVersion'),
          targetVersion: formatUpdateTargetVersion(tag, targetVersion),
        }),
      };
    }
  }

  if (item.rule_type === 'crowdsec-update') {
    const instanceName = getMetadataString(item, 'instance_name');
    const endpointName = getMetadataString(item, 'endpoint_name');
    const currentVersion = getMetadataString(item, 'local_version');
    const targetVersion = getMetadataString(item, 'remote_version');
    if (instanceName && endpointName && currentVersion && targetVersion) {
      return {
        title: t('server.notifications.crowdsecUpdate.title', titleValues),
        message: t('server.notifications.crowdsecUpdate.message', { instanceName, endpointName, currentVersion, targetVersion }),
      };
    }
  }

  if (item.rule_type === 'lapi-availability') {
    const seconds = getMetadataNumber(item, 'outage_duration_seconds');
    if (seconds !== null) {
      const recovered = Boolean(getMetadataString(item, 'recovered_at'));
      return {
        title: t(recovered ? 'server.notifications.lapiRecovered.title' : 'server.notifications.lapiUnavailable.title', titleValues),
        message: t(recovered ? 'server.notifications.lapiRecovered.message' : 'server.notifications.lapiUnavailable.message', { seconds }),
      };
    }
  }

  return { title: item.title, message: item.message };
}

function splitIpRangeFilterValues(value: string): string[] {
  return value.split(/[\s,]+/).map((entry) => entry.trim()).filter(Boolean);
}

function splitCountryFilterValues(value: string): string[] {
  return value.split(/[\s,]+/).map((entry) => entry.trim().toUpperCase()).filter(Boolean);
}

function buildRulePayload(ruleForm: RuleFormState): UpsertNotificationRuleRequest {
  const basePayload = {
    name: ruleForm.name,
    type: ruleForm.type,
    enabled: ruleForm.enabled,
    severity: ruleForm.severity,
    channel_ids: ruleForm.channel_ids,
    mark_read_on_delivery: ruleForm.mark_read_on_delivery && ruleForm.channel_ids.length > 0,
  } as const;
  const filters = {
    scenario: ruleForm.filters.scenario.trim(),
    ...(ruleForm.filters.scenario.trim() && ruleForm.filters.exclude_scenario ? { exclude_scenario: true } : {}),
    target: ruleForm.filters.target.trim(),
    include_simulated: ruleForm.filters.include_simulated,
  };

  if (ruleForm.type === 'alert-spike') {
    return {
      ...basePayload,
      type: 'alert-spike',
      config: {
        window_minutes: Number(ruleForm.config.window_minutes || '0'),
        percent_increase: Number(ruleForm.config.percent_increase || '0'),
        minimum_current_alerts: Number(ruleForm.config.minimum_current_alerts || '0'),
        filters,
      },
    };
  }

  if (ruleForm.type === 'alert-threshold') {
    return {
      ...basePayload,
      type: 'alert-threshold',
      config: {
        window_minutes: Number(ruleForm.config.window_minutes || '0'),
        alert_threshold: Number(ruleForm.config.alert_threshold || '0'),
        filters,
      },
    };
  }

  if (ruleForm.type === 'new-alert-decision') {
    return {
      ...basePayload,
      type: 'new-alert-decision',
      config: {
        window_minutes: Number(ruleForm.config.window_minutes || '0'),
        event_type: ruleForm.config.event_type === 'alert' || ruleForm.config.event_type === 'decision'
          ? ruleForm.config.event_type
          : 'both',
        filters: {
          ...filters,
          values: splitIpRangeFilterValues(ruleForm.filters.values),
        },
      },
    };
  }

  if (ruleForm.type === 'application-update' || ruleForm.type === 'crowdsec-update') {
    return {
      ...basePayload,
      type: ruleForm.type,
      config: {},
    };
  }

  if (ruleForm.type === 'ip-ban') {
    return {
      ...basePayload,
      type: 'ip-ban',
      config: {
        window_minutes: Number(ruleForm.config.window_minutes || '0'),
        filters: {
          ...filters,
          values: splitIpRangeFilterValues(ruleForm.filters.values),
          countries: splitCountryFilterValues(ruleForm.filters.countries),
          exclude_countries: ruleForm.filters.exclude_countries,
        },
      },
    };
  }

  if (ruleForm.type === 'lapi-availability') {
    return {
      ...basePayload,
      type: 'lapi-availability',
      config: {
        outage_threshold_seconds: Number(ruleForm.config.outage_threshold_seconds || '0'),
        notify_on_recovery: ruleForm.config.notify_on_recovery === 'true',
      },
    };
  }

  return {
    ...basePayload,
    type: 'new-cve',
    config: {
      max_cve_age_days: Number(ruleForm.config.max_cve_age_days || '0'),
      filters,
    },
  };
}

export function Notifications() {
  const { t } = useI18n();
  const { refreshSignal } = useRefresh();
  const { unreadCount, setUnreadCount } = useNotificationUnreadCount();
  const [channels, setChannels] = useState<NotificationChannel[]>([]);
  const [rules, setRules] = useState<NotificationRule[]>([]);
  const [turnedOffTypes, setTurnedOffTypes] = useState<NotificationChannelType[]>([]);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [channelOrder, setChannelOrder] = useState<string[]>(() => readStoredOrder(CHANNEL_ORDER_STORAGE_KEY));
  const [ruleOrder, setRuleOrder] = useState<string[]>(() => readStoredOrder(RULE_ORDER_STORAGE_KEY));
  const [initialLoading, setInitialLoading] = useState(true);
  const [backgroundLoading, setBackgroundLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [channelModalOpen, setChannelModalOpen] = useState(false);
  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [editingChannel, setEditingChannel] = useState<NotificationChannel | null>(null);
  const [editingRule, setEditingRule] = useState<NotificationRule | null>(null);
  const [channelForm, setChannelForm] = useState<ChannelFormState>(defaultChannelForm());
  const [ruleForm, setRuleForm] = useState<RuleFormState>(defaultRuleForm());
  const [toast, setToast] = useState<ToastState>(null);
  const [saving, setSaving] = useState(false);
  const [testingChannelId, setTestingChannelId] = useState<string | null>(null);
  const [testingRuleId, setTestingRuleId] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<NotificationTestResultState | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(0);
  const [totalNotifications, setTotalNotifications] = useState(0);
  const [selectableNotificationIds, setSelectableNotificationIds] = useState<string[]>([]);
  const [selectedNotificationIds, setSelectedNotificationIds] = useState<string[]>([]);
  const [pendingDeleteAction, setPendingDeleteAction] = useState<NotificationDeleteAction | null>(null);
  const [deleteInProgress, setDeleteInProgress] = useState(false);
  const [canManageSettings, setCanManageSettings] = useState(false);
  const linkedChannelIds = new Set(rules.flatMap((rule) => rule.channel_ids));
  const PAGE_SIZE = 50;
  const hasMoreNotifications = currentPage < totalPages;
  const currentPageRef = useRef(1);
  const observer = useRef<IntersectionObserver | null>(null);
  const selectAllNotificationsRef = useRef<HTMLInputElement | null>(null);
  const notificationScrollRef = useRef<HTMLDivElement | null>(null);
  const hasLoadedNotificationsRef = useRef(false);
  const inFlightLoadKeysRef = useRef(new Set<string>());
  const lastCompletedLoadRef = useRef<{ key: string; completedAt: number } | null>(null);

  const showToast = useCallback((message: string, tone: 'error' | 'success' = 'error') => {
    setToast({ message, tone });
  }, []);

  useEffect(() => {
    if (!toast) {
      return undefined;
    }

    const timeout = window.setTimeout(() => {
      setToast(null);
    }, 3500);

    return () => window.clearTimeout(timeout);
  }, [toast]);

  const loadSettings = useCallback(async () => {
    const settings = await fetchNotificationSettings();
    setChannels(settings.channels);
    setRules(settings.rules);
    setTurnedOffTypes(settings.turned_off_types);
  }, []);

  const loadPermissions = useCallback(async () => {
    const config = await fetchConfig();
    setCanManageSettings(config.permissions?.can_manage_settings !== false);
  }, []);

  const loadNotifications = useCallback(async ({
    page = 1,
    append = false,
    preserveLoadedPages = false,
  }: {
    page?: number;
    append?: boolean;
    preserveLoadedPages?: boolean;
  } = {}) => {
    const loadKey = JSON.stringify({
      page,
      append,
      preserveLoadedPages,
      loadedPage: preserveLoadedPages ? currentPageRef.current : undefined,
    });
    const lastCompletedLoad = lastCompletedLoadRef.current;
    if (
      inFlightLoadKeysRef.current.has(loadKey) ||
      (lastCompletedLoad?.key === loadKey && Date.now() - lastCompletedLoad.completedAt < 250)
    ) {
      return;
    }

    inFlightLoadKeysRef.current.add(loadKey);
    let completedSuccessfully = false;
    const shouldBlockWithInitialLoading = !append && !hasLoadedNotificationsRef.current;

    try {
      if (append) {
        setLoadingMore(true);
      } else if (shouldBlockWithInitialLoading) {
        setInitialLoading(true);
      } else {
        setBackgroundLoading(true);
      }

      const notificationPage = await fetchNotificationsPaginated(page, PAGE_SIZE);
      let nextNotifications = notificationPage.data;
      let nextPage = notificationPage.pagination.page;

      if (!append && preserveLoadedPages) {
        const maxPageToRefresh = Math.max(1, Math.min(currentPageRef.current, notificationPage.pagination.total_pages || 1));
        if (maxPageToRefresh > 1) {
          const remainingPages = await Promise.all(
            Array.from({ length: maxPageToRefresh - 1 }, (_, index) =>
              fetchNotificationsPaginated(index + 2, PAGE_SIZE),
            ),
          );
          nextNotifications = [notificationPage, ...remainingPages].flatMap((result) => result.data);
          nextPage = maxPageToRefresh;
        }
      }

      const nextSelectableIds = notificationPage.selectable_ids.map(String);
      setNotifications((current) => sortNotificationsNewestFirst(append ? [...current, ...notificationPage.data] : nextNotifications));
      currentPageRef.current = append ? notificationPage.pagination.page : nextPage;
      setCurrentPage(currentPageRef.current);
      setTotalPages(notificationPage.pagination.total_pages);
      setTotalNotifications(notificationPage.pagination.total);
      setSelectableNotificationIds(nextSelectableIds);
      setSelectedNotificationIds((current) => current.filter((id) => nextSelectableIds.includes(id)));
      setUnreadCount(notificationPage.unread_count);
      hasLoadedNotificationsRef.current = true;
      completedSuccessfully = true;
    } finally {
      inFlightLoadKeysRef.current.delete(loadKey);
      if (completedSuccessfully) {
        lastCompletedLoadRef.current = { key: loadKey, completedAt: Date.now() };
      }

      if (append) {
        setLoadingMore(false);
      } else if (shouldBlockWithInitialLoading) {
        setInitialLoading(false);
      } else {
        setBackgroundLoading(false);
      }
    }
  }, [setUnreadCount]);

  const loadData = useCallback(async ({ preserveLoadedPages = false }: { preserveLoadedPages?: boolean } = {}) => {
    try {
      setError(null);
      await Promise.all([
        loadPermissions(),
        loadSettings(),
        loadNotifications({ preserveLoadedPages }),
      ]);
    } catch (err) {
      console.error(err);
      setError(err instanceof Error ? err.message : t('pages.notifications.failedToLoad'));
    }
  }, [loadNotifications, loadPermissions, loadSettings, t]);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      void loadData();
    }, 0);

    return () => window.clearTimeout(timeoutId);
  }, [loadData]);

  useEffect(() => {
    if (refreshSignal > 0) {
      const timeoutId = window.setTimeout(() => {
        void loadData({ preserveLoadedPages: true });
      }, 0);

      return () => window.clearTimeout(timeoutId);
    }
  }, [refreshSignal, loadData]);

  useEffect(() => () => observer.current?.disconnect(), []);

  const lastNotificationElementRef = useCallback((node: HTMLDivElement | null) => {
    if (loadingMore || initialLoading) {
      return;
    }

    observer.current?.disconnect();

    if (!node || !hasMoreNotifications) {
      return;
    }

    observer.current = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) {
        void loadNotifications({ page: currentPageRef.current + 1, append: true }).catch((err) => {
          console.error(err);
          setError(err instanceof Error ? err.message : t('pages.notifications.failedToLoadMore'));
        });
      }
    }, {
      root: notificationScrollRef.current,
      rootMargin: '0px 0px 160px 0px',
    });

    observer.current.observe(node);
  }, [hasMoreNotifications, initialLoading, loadingMore, loadNotifications, t]);

  const allNotificationsSelected = selectableNotificationIds.length > 0 && selectedNotificationIds.length === selectableNotificationIds.length;
  const someNotificationsSelected = selectedNotificationIds.length > 0 && !allNotificationsSelected;
  const selectedUnreadCount = notifications.filter((item) => selectedNotificationIds.includes(item.id) && !item.read_at).length;
  const canMarkSelectedRead = selectedUnreadCount > 0 || (allNotificationsSelected && unreadCount > 0);
  const readNotificationCount = Math.max(0, totalNotifications - unreadCount);
  const tableBusy = initialLoading || backgroundLoading || loadingMore;
  const orderedChannels = applyStoredOrder(channels, channelOrder, (channel) => channel.id);
  const orderedRules = applyStoredOrder(rules, ruleOrder, (rule) => rule.id);

  useEffect(() => {
    if (selectAllNotificationsRef.current) {
      selectAllNotificationsRef.current.indeterminate = someNotificationsSelected;
    }
  }, [someNotificationsSelected]);

  useEffect(() => {
    syncStoredOrder(CHANNEL_ORDER_STORAGE_KEY, channels.map((channel) => channel.id), setChannelOrder);
  }, [channels]);

  useEffect(() => {
    syncStoredOrder(RULE_ORDER_STORAGE_KEY, rules.map((rule) => rule.id), setRuleOrder);
  }, [rules]);

  const reorderChannels = (oldIndex: number, newIndex: number) => {
    const nextOrder = moveItem(orderedChannels.map((channel) => channel.id), oldIndex, newIndex);
    setChannelOrder(saveStoredOrder(CHANNEL_ORDER_STORAGE_KEY, nextOrder));
  };

  const reorderRules = (oldIndex: number, newIndex: number) => {
    const nextOrder = moveItem(orderedRules.map((rule) => rule.id), oldIndex, newIndex);
    setRuleOrder(saveStoredOrder(RULE_ORDER_STORAGE_KEY, nextOrder));
  };

  const toggleNotificationSelection = (id: string) => {
    setSelectedNotificationIds((current) =>
      current.includes(id)
        ? current.filter((value) => value !== id)
        : [...current, id],
    );
  };

  const toggleAllNotifications = () => {
    setSelectedNotificationIds((current) => (allNotificationsSelected ? current.filter((id) => !selectableNotificationIds.includes(id)) : selectableNotificationIds));
  };

  const openCreateChannel = () => {
    setEditingChannel(null);
    setChannelForm(defaultChannelForm());
    setChannelModalOpen(true);
  };

  const openCreateRule = () => {
    setEditingRule(null);
    setRuleForm(defaultRuleForm());
    setRuleModalOpen(true);
  };

  const openEditChannel = (channel: NotificationChannel) => {
    setEditingChannel(channel);
    setChannelForm({
      name: channel.name,
      type: channel.type,
      enabled: channel.enabled,
      config: cloneConfig(channel.config),
    });
    setChannelModalOpen(true);
  };

  const openEditRule = (rule: NotificationRule) => {
    setEditingRule(rule);
    const filters = 'filters' in rule.config && rule.config.filters ? rule.config.filters : undefined;
    setRuleForm({
      name: rule.name,
      type: rule.type,
      enabled: rule.enabled,
      severity: rule.severity,
      channel_ids: [...rule.channel_ids],
      mark_read_on_delivery: rule.mark_read_on_delivery === true,
      filters: {
        scenario: filters?.scenario || '',
        exclude_scenario: filters?.exclude_scenario === true,
        target: filters?.target || '',
        include_simulated: filters?.include_simulated === true,
        values: Array.isArray(filters?.values) ? filters.values.join(', ') : '',
        countries: Array.isArray(filters?.countries) ? filters.countries.join(', ') : '',
        exclude_countries: filters?.exclude_countries === true,
      },
      config: Object.fromEntries(
        Object.entries(rule.config)
          .filter(([key]) => key !== 'filters')
          .map(([key, value]) => [key, String(value ?? '')]),
      ),
    });
    setRuleModalOpen(true);
  };

  const saveChannel = async () => {
    try {
      setSaving(true);
      const validationError = validateNotificationChannelConfig(channelForm.type, channelForm.config);
      if (validationError) {
        throw new Error(validationError);
      }

      const payload = {
        name: channelForm.name,
        type: channelForm.type,
        enabled: channelForm.enabled,
        config: channelForm.config,
      };

      if (editingChannel) {
        await updateNotificationChannel(editingChannel.id, payload);
      } else {
        await createNotificationChannel(payload);
      }

      setChannelModalOpen(false);
      await loadData({ preserveLoadedPages: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('pages.notifications.failedToSaveDestination'));
    } finally {
      setSaving(false);
    }
  };

  const saveRule = async () => {
    try {
      setSaving(true);
      const payload = buildRulePayload(ruleForm);
      if (editingRule) {
        await updateNotificationRule(editingRule.id, payload);
      } else {
        await createNotificationRule(payload);
      }
      setRuleModalOpen(false);
      await loadData({ preserveLoadedPages: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('pages.notifications.failedToSaveRule'));
    } finally {
      setSaving(false);
    }
  };

  const sendTestNotification = async (channel: NotificationChannel) => {
    try {
      setTestingChannelId(channel.id);
      setTestResult({ kind: 'channel', name: channel.name, result: await testNotificationChannel(channel.id) });
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('pages.notifications.failedToSendTest'));
    } finally {
      setTestingChannelId(null);
    }
  };

  const sendRuleTest = async (rule: NotificationRule) => {
    try {
      setTestingRuleId(rule.id);
      setTestResult({ kind: 'rule', name: rule.name, result: await testNotificationRule(rule.id) });
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('pages.notifications.failedToSendRuleTest'));
    } finally {
      setTestingRuleId(null);
    }
  };

  const handleMarkRead = async (id: string) => {
    try {
      setError(null);
      await markNotificationRead(id);
      await loadNotifications({ preserveLoadedPages: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('pages.notifications.failedToMarkRead'));
    }
  };

  const handleMarkSelectedRead = async () => {
    try {
      setError(null);
      await markNotificationsRead(selectedNotificationIds);
      await loadNotifications({ preserveLoadedPages: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('pages.notifications.failedToMarkSelectedRead'));
    }
  };

  const confirmDelete = async () => {
    if (!pendingDeleteAction) {
      return;
    }

    try {
      setDeleteInProgress(true);
      setError(null);
      if (pendingDeleteAction.kind === 'single') {
        await deleteNotification(pendingDeleteAction.id);
      } else if (pendingDeleteAction.kind === 'selected') {
        await bulkDeleteNotifications(pendingDeleteAction.ids);
      } else {
        await deleteReadNotifications();
      }

      setPendingDeleteAction(null);
      await loadNotifications({ preserveLoadedPages: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('pages.notifications.failedToDelete'));
    } finally {
      setDeleteInProgress(false);
    }
  };

  if (initialLoading) {
    return <div className="p-8 text-center text-gray-500">{t('pages.notifications.loading')}</div>;
  }

  const deleteActionTitle = pendingDeleteAction?.kind === 'single'
    ? t('pages.notifications.deleteNotificationTitle')
    : pendingDeleteAction?.kind === 'selected'
      ? t('pages.notifications.deleteSelectedTitle')
      : pendingDeleteAction?.kind === 'read'
        ? t('pages.notifications.deleteReadTitle')
        : t('common.delete');
  const pendingSingleNotificationId = pendingDeleteAction?.kind === 'single' ? pendingDeleteAction.id : null;

  return (
    <div className="space-y-4">
      {toast && <ToastBanner toast={toast} onClose={() => setToast(null)} />}
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-900/40 dark:bg-red-950/40 dark:text-red-300">
          {error}
        </div>
      )}

      <SummaryGrid compact>
        <SummaryItem icon={<Bell className="text-gray-500 dark:text-gray-400" />} label={t('pages.notifications.unreadNotifications')} value={String(unreadCount)} />
        <SummaryItem
          icon={<Send className="text-gray-500 dark:text-gray-400" />}
          label={t('pages.notifications.destinations')}
          value={String(channels.length)}
          detail={t('pages.notifications.activeCount', { count: channels.filter((channel) => channel.enabled).length })}
        />
        <SummaryItem
          icon={<CheckCheck className="text-gray-500 dark:text-gray-400" />}
          label={t('pages.notifications.rules')}
          value={String(rules.length)}
          detail={t('pages.notifications.activeCount', { count: rules.filter((rule) => rule.enabled).length })}
        />
      </SummaryGrid>

      <Card>
        <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <CardTitle>{t('pages.notifications.recentNotifications')}</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <div className="flex flex-wrap items-center gap-2 border-b border-gray-200 bg-gray-50 px-4 py-2 dark:border-gray-700 dark:bg-gray-900/40">
            <label className="mr-auto inline-flex items-center gap-3 py-2 text-sm text-gray-700 dark:text-gray-200">
              <input
                ref={selectAllNotificationsRef}
                type="checkbox"
                aria-label={t('pages.notifications.selectAll')}
                checked={allNotificationsSelected}
                disabled={selectableNotificationIds.length === 0}
                onChange={toggleAllNotifications}
                className="h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-50"
              />
              {t('pages.notifications.selectAllShort')}
            </label>
            <button
              type="button"
              onClick={() => void handleMarkSelectedRead()}
              disabled={!canMarkSelectedRead || tableBusy}
              className="inline-flex items-center gap-2 rounded-lg bg-gray-100 px-3 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-200 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-gray-700 dark:text-gray-100 dark:hover:bg-gray-600"
            >
              <CheckCheck className="h-4 w-4" />
              {t('pages.notifications.markSelectedRead')}
            </button>
            {canManageSettings && (
              <>
                <button
                  type="button"
                  onClick={() => setPendingDeleteAction({ kind: 'selected', ids: selectedNotificationIds })}
                  disabled={selectedNotificationIds.length === 0 || tableBusy}
                  className="inline-flex items-center gap-2 rounded-md border border-red-300 px-3 py-2 text-sm font-medium text-red-600 transition-colors hover:bg-red-50 disabled:border-gray-300 disabled:text-gray-500 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-900/20 dark:disabled:border-gray-600 dark:disabled:text-gray-400 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Trash2 className="h-4 w-4" />
                  {t('pages.notifications.deleteSelected')}
                </button>
                <button
                  type="button"
                  onClick={() => setPendingDeleteAction({ kind: 'read' })}
                  disabled={readNotificationCount === 0 || tableBusy}
                  className="inline-flex items-center gap-2 rounded-md border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-red-700 transition-colors hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:bg-gray-800 dark:text-red-300 dark:hover:bg-red-900/20"
                >
                  <Trash2 className="h-4 w-4" />
                  {t('pages.notifications.deleteAllRead')}
                </button>
              </>
            )}
            <span
              className={`order-first items-center gap-2 text-xs text-gray-500 dark:text-gray-400 ${backgroundLoading ? 'inline-flex' : 'hidden'}`}
              aria-live="polite"
            >
              <span className="h-2 w-2 animate-pulse rounded-full bg-primary-500" aria-hidden="true" />
              {t('common.refreshing')}
            </span>
          </div>

          {notifications.length === 0 ? (
            <p className="p-5 text-sm text-gray-500 dark:text-gray-400">{t('pages.notifications.noNotifications')}</p>
          ) : (
            <div
              ref={notificationScrollRef}
              className="max-h-[32rem] overflow-y-auto [scrollbar-gutter:stable]"
              aria-busy={tableBusy}
            >
              <div className="divide-y divide-gray-200 dark:divide-gray-700">
                {notifications.map((item, index) => (
                  <NotificationRow
                    key={item.id}
                    item={item}
                    selected={selectedNotificationIds.includes(item.id)}
                    onSelect={() => toggleNotificationSelection(item.id)}
                    onMarkRead={() => void handleMarkRead(item.id)}
                    onDelete={() => setPendingDeleteAction({ kind: 'single', id: item.id })}
                    canDelete={canManageSettings}
                    rowRef={index === notifications.length - 1 ? lastNotificationElementRef : undefined}
                  />
                ))}
                {loadingMore && <p className="py-2 text-center text-sm text-gray-500 dark:text-gray-400">{t('pages.notifications.loadingMore')}</p>}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-4 xl:grid-cols-2">
        <ResourceCard
          title={t('pages.notifications.destinations')}
          actionLabel={t('pages.notifications.addDestination')}
          onAction={openCreateChannel}
          canManageSettings={canManageSettings}
        >
          {channels.length === 0
            ? <p className="text-sm text-gray-500 dark:text-gray-400">{t('pages.notifications.noDestinations')}</p>
            : (
              <SortableList className="divide-y divide-gray-200 dark:divide-gray-700" itemCount={canManageSettings ? orderedChannels.length : 0} onMove={reorderChannels}>
                {orderedChannels.map((channel) => (
                  <ChannelRow
                    key={channel.id}
                    channel={channel}
                    dragHandle={canManageSettings ? <DragHandle label={t('pages.notifications.reorderDestination', { name: channel.name })} /> : undefined}
                    hasAttachedRule={linkedChannelIds.has(channel.id)}
                    isTurnedOff={turnedOffTypes.includes(channel.type)}
                    onEdit={() => openEditChannel(channel)}
                    onTest={() => void sendTestNotification(channel)}
                    testing={testingChannelId === channel.id}
                    onDelete={() => void deleteNotificationChannel(channel.id).then(() => loadData({ preserveLoadedPages: true })).catch((err) => setError(err instanceof Error ? err.message : t('pages.notifications.failedToDeleteDestination')))}
                    canManageSettings={canManageSettings}
                  />
                ))}
              </SortableList>
            )}
        </ResourceCard>

        <ResourceCard
          title={t('pages.notifications.rules')}
          actionLabel={t('pages.notifications.addRule')}
          onAction={openCreateRule}
          canManageSettings={canManageSettings}
        >
          {rules.length === 0
            ? <p className="text-sm text-gray-500 dark:text-gray-400">{t('pages.notifications.noRules')}</p>
            : (
              <SortableList className="divide-y divide-gray-200 dark:divide-gray-700" itemCount={canManageSettings ? orderedRules.length : 0} onMove={reorderRules}>
                {orderedRules.map((rule) => (
                  <RuleRow
                    key={rule.id}
                    rule={rule}
                    dragHandle={canManageSettings ? <DragHandle label={t('pages.notifications.reorderRule', { name: rule.name })} /> : undefined}
                    channels={channels}
                    hasDestinations={rule.channel_ids.length > 0}
                    onEdit={() => openEditRule(rule)}
                    onTest={() => void sendRuleTest(rule)}
                    testing={testingRuleId === rule.id}
                    onDelete={() => void deleteNotificationRule(rule.id).then(() => loadData({ preserveLoadedPages: true })).catch((err) => setError(err instanceof Error ? err.message : t('pages.notifications.failedToDeleteRule')))}
                    canManageSettings={canManageSettings}
                  />
                ))}
              </SortableList>
            )}
        </ResourceCard>
      </div>

      <Modal
        isOpen={!!pendingDeleteAction}
        onClose={() => !deleteInProgress && setPendingDeleteAction(null)}
        title={deleteActionTitle}
        maxWidth="max-w-sm"
        showCloseButton={false}
      >
        <p className="mb-6 text-gray-600 dark:text-gray-300">
          {pendingSingleNotificationId ? (
            <>
              {t('pages.notifications.deleteNotificationConfirmPrefix')} <span className="font-mono text-sm font-bold">{pendingSingleNotificationId}</span>? {t('common.actionCannotBeUndone')}
            </>
          ) : pendingDeleteAction?.kind === 'read' ? (
            <>{t('pages.notifications.deleteReadConfirm')}</>
          ) : (
            <>{t('pages.notifications.deleteSelectedConfirm', { count: selectedNotificationIds.length })}</>
          )}
        </p>
        <div className="flex justify-end gap-3">
          <button
            type="button"
            onClick={() => setPendingDeleteAction(null)}
            disabled={deleteInProgress}
            className="rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            onClick={() => void confirmDelete()}
            disabled={deleteInProgress}
            className="rounded-md border border-transparent bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {deleteInProgress ? t('common.deleting') : t('common.delete')}
          </button>
        </div>
      </Modal>

      <ChannelModal
        open={channelModalOpen}
        editingChannel={editingChannel}
        form={channelForm}
        isTurnedOff={turnedOffTypes.includes(channelForm.type)}
        saving={saving}
        onClose={() => setChannelModalOpen(false)}
        onSave={() => void saveChannel()}
        onSetForm={setChannelForm}
      />
      <Modal
        isOpen={testResult !== null}
        onClose={() => setTestResult(null)}
        title={testResult?.kind === 'channel'
          ? t('pages.notifications.channelTestResultTitle', { name: testResult.name })
          : t('pages.notifications.ruleTestResultTitle', { name: testResult?.name || '' })}
        maxWidth="max-w-lg"
      >
        {testResult && (
          <div className="space-y-4 text-sm">
            {testResult.kind === 'rule' && (
              <p className="text-gray-600 dark:text-gray-300">
                {t(testResult.result.source === 'current'
                  ? 'pages.notifications.ruleTestCurrentHelp'
                  : 'pages.notifications.ruleTestSampleHelp')}
              </p>
            )}
            <div className="rounded-lg border border-gray-200 p-3 dark:border-gray-700">
              <p className="font-semibold">{testResult.result.title}</p>
              <p className="mt-2 whitespace-pre-wrap">{testResult.result.message}</p>
            </div>
            <div className="space-y-1">
              {(testResult.kind === 'channel' ? [testResult.result.delivery] : testResult.result.deliveries).map((delivery) => (
                <p key={delivery.channel_id}>
                  {delivery.channel_name}: {t(`pages.notifications.deliveryStatuses.${delivery.status}`)}
                  {delivery.error ? ` — ${delivery.error}` : ''}
                </p>
              ))}
            </div>
          </div>
        )}
      </Modal>
      <RuleModal
        open={ruleModalOpen}
        editingRule={editingRule}
        form={ruleForm}
        channels={channels}
        saving={saving}
        onClose={() => setRuleModalOpen(false)}
        onSave={() => void saveRule()}
        onSetForm={setRuleForm}
      />
    </div>
  );
}

function ResourceCard({
  title,
  actionLabel,
  onAction,
  canManageSettings,
  children,
}: {
  title: string;
  actionLabel: string;
  onAction: () => void;
  canManageSettings: boolean;
  children: ReactNode;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>{title}</CardTitle>
        {canManageSettings && (
          <button onClick={onAction} className="inline-flex h-8 shrink-0 items-center gap-2 rounded-lg bg-primary-600 px-3 text-sm font-medium text-white hover:bg-primary-700">
            <Plus className="h-4 w-4" />
            {actionLabel}
          </button>
        )}
      </CardHeader>
      <CardContent className="p-0 [&>p]:p-5">{children}</CardContent>
    </Card>
  );
}

function SortableList({
  className,
  itemCount,
  onMove,
  children,
}: {
  className?: string;
  itemCount: number;
  onMove: (oldIndex: number, newIndex: number) => void;
  children: ReactNode;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const sortableRef = useRef<Sortable | null>(null);

  useEffect(() => {
    const list = listRef.current;
    if (!list || itemCount <= 1) {
      sortableRef.current?.destroy();
      sortableRef.current = null;
      return;
    }

    sortableRef.current?.destroy();
    sortableRef.current = new Sortable(list, {
      animation: 150,
      handle: '.drag-handle',
      ghostClass: 'sortable-ghost',
      chosenClass: 'sortable-chosen',
      onEnd: (event) => {
        const oldIndex = event.oldIndex;
        const newIndex = event.newIndex;
        if (
          oldIndex === undefined ||
          newIndex === undefined ||
          oldIndex === newIndex
        ) {
          return;
        }

        onMove(oldIndex, newIndex);
      },
    });

    return () => {
      sortableRef.current?.destroy();
      sortableRef.current = null;
    };
  }, [itemCount, onMove]);

  return <div ref={listRef} className={className}>{children}</div>;
}

function DragHandle({ label }: { label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className="drag-handle mt-0.5 inline-flex h-8 w-8 shrink-0 cursor-grab items-center justify-center rounded-md text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 active:cursor-grabbing dark:text-gray-500 dark:hover:bg-gray-700/60 dark:hover:text-gray-300"
    >
      <GripVertical className="h-4 w-4" aria-hidden="true" />
    </button>
  );
}

function NotificationRow({
  item,
  dragHandle,
  selected,
  onSelect,
  onMarkRead,
  onDelete,
  canDelete,
  rowRef,
}: {
  item: NotificationItem;
  dragHandle?: ReactNode;
  selected: boolean;
  onSelect: () => void;
  onMarkRead: () => void;
  onDelete: () => void;
  canDelete: boolean;
  rowRef?: (node: HTMLDivElement | null) => void;
}) {
  const { t } = useI18n();
  const { formatDateTime } = useDateTime();
  const { appName } = useBranding();
  const localizedText = localizeNotificationText(item, t, appName);
  const releaseUrl = item.rule_type === 'crowdsec-update' ? getMetadataString(item, 'release_url') : null;
  const safeReleaseUrl = releaseUrl?.startsWith('https://github.com/crowdsecurity/crowdsec/releases/') ? releaseUrl : null;

  return (
    <div
      ref={rowRef}
      className={`px-4 py-3 wrap-anywhere ${selected ? 'bg-primary-100 dark:bg-primary-900/50' : item.read_at ? 'hover:bg-gray-50 dark:hover:bg-gray-700/30' : 'bg-primary-50 shadow-[inset_3px_0_var(--color-primary-500)] dark:bg-primary-950/35'}`}
    >
      <div className="flex gap-3">
        {dragHandle}
        <div className="pt-1">
          <input
            type="checkbox"
            aria-label={t('pages.notifications.selectNotification', { id: item.id })}
            checked={selected}
            onChange={onSelect}
            className="h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500"
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-3 md:flex-row md:items-start md:justify-between">
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-semibold">{localizedText.title}</h3>
              <Badge variant={item.severity === 'critical' ? 'danger' : item.severity === 'warning' ? 'warning' : 'info'}>{translateSeverity(item.severity, t)}</Badge>
              {!item.read_at && <Badge variant="secondary">{t('pages.notifications.unread')}</Badge>}
            </div>
            <p className="text-sm text-gray-700 dark:text-gray-300">{localizedText.message}</p>
            {safeReleaseUrl && <a href={safeReleaseUrl} target="_blank" rel="noopener noreferrer" className="text-sm text-blue-700 underline dark:text-blue-300">{t('pages.notifications.viewCrowdsecRelease')}</a>}
            <p className="text-xs text-gray-500 dark:text-gray-400">{t('pages.notifications.ruleWithTime', { rule: item.rule_name, time: formatDateTime(item.created_at) })}</p>
            <div className="flex flex-wrap gap-2">
              {item.deliveries.map((delivery, index) => (
                <Badge key={`${delivery.channel_id}-${index}`} variant={delivery.status === 'delivered' ? 'success' : delivery.status === 'failed' ? 'danger' : 'warning'}>
                  {delivery.channel_name}: {translateDeliveryStatus(delivery.status, t)}
                </Badge>
              ))}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap gap-1 md:self-start">
            {!item.read_at && <ActionIconButton label={t('pages.notifications.markRead')} icon={<Check className="h-4 w-4" />} onClick={onMarkRead} variant="accent" />}
            {canDelete && <ActionIconButton label={t('pages.notifications.deleteNotification')} icon={<Trash2 className="h-4 w-4" />} onClick={onDelete} variant="danger" />}
          </div>
        </div>
      </div>
    </div>
  );
}

function ChannelRow({
  channel,
  dragHandle,
  hasAttachedRule,
  isTurnedOff,
  onEdit,
  onTest,
  testing,
  onDelete,
  canManageSettings,
}: {
  channel: NotificationChannel;
  dragHandle?: ReactNode;
  hasAttachedRule: boolean;
  /** Whether the integration it sends through is turned off in Settings. */
  isTurnedOff: boolean;
  onEdit: () => void;
  onTest: () => void;
  testing: boolean;
  onDelete: () => void;
  canManageSettings: boolean;
}) {
  const { t } = useI18n();
  const { formatDateTime } = useDateTime();

  return (
    <div className="px-3 py-4 hover:bg-gray-50 dark:hover:bg-gray-700/30">
      <div className="flex gap-3">
        {dragHandle}
        <div className="flex min-w-0 flex-1 flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold">{channel.name}</h3>
            <Badge variant={channel.enabled ? 'success' : 'secondary'}>{channel.enabled ? t('common.enabled') : t('common.disabled')}</Badge>
            <Badge variant="outline">{channel.type}</Badge>
            {!hasAttachedRule && <Badge variant="warning">{t('pages.notifications.noRuleAttached')}</Badge>}
          </div>
          {channel.enabled && isTurnedOff && <p className="text-xs text-amber-700 dark:text-amber-300">{t('pages.notifications.integrationOff')}</p>}
          <p className="text-xs text-gray-500 dark:text-gray-400">{t('pages.notifications.updatedAt', { time: formatDateTime(channel.updated_at) })}</p>
          {channel.configured_secrets.length > 0 && (
            <p className="text-xs text-gray-500 dark:text-gray-400">{t('pages.notifications.savedSecrets', { secrets: channel.configured_secrets.join(', ') })}</p>
          )}
        </div>
        {canManageSettings && (
          <div className="flex shrink-0 flex-wrap gap-1 md:self-start">
            <ActionIconButton label={t('pages.notifications.sendTest')} icon={<SendHorizontal className="h-4 w-4" />} onClick={onTest} disabled={testing || !channel.enabled} />
            <ActionIconButton label={t('pages.notifications.editDestination')} icon={<SquarePen className="h-4 w-4" />} onClick={onEdit} />
            <ActionIconButton label={t('pages.notifications.deleteDestination')} icon={<Trash2 className="h-4 w-4" />} onClick={onDelete} variant="danger" />
          </div>
        )}
        </div>
      </div>
    </div>
  );
}

function RuleRow({
  rule,
  dragHandle,
  channels,
  hasDestinations,
  onEdit,
  onTest,
  testing,
  onDelete,
  canManageSettings,
}: {
  rule: NotificationRule;
  dragHandle?: ReactNode;
  channels: NotificationChannel[];
  hasDestinations: boolean;
  onEdit: () => void;
  onTest: () => void;
  testing: boolean;
  onDelete: () => void;
  canManageSettings: boolean;
}) {
  const { t } = useI18n();

  return (
    <div className="px-3 py-4 hover:bg-gray-50 dark:hover:bg-gray-700/30">
      <div className="flex gap-3">
        {dragHandle}
        <div className="flex min-w-0 flex-1 flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold">{rule.name}</h3>
            <Badge variant={rule.enabled ? 'success' : 'secondary'}>{rule.enabled ? t('common.enabled') : t('common.disabled')}</Badge>
            <Badge variant="outline">{translateRuleType(rule.type, t)}</Badge>
            <Badge variant={rule.severity === 'critical' ? 'danger' : rule.severity === 'warning' ? 'warning' : 'info'}>{translateSeverity(rule.severity, t)}</Badge>
            {!hasDestinations && <Badge variant="warning">{t('pages.notifications.noDestinationsBadge')}</Badge>}
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {t('pages.notifications.channels', { channels: rule.channel_ids.map((id) => channels.find((channel) => channel.id === id)?.name || id).join(', ') || t('pages.notifications.inAppOnly') })}
          </p>
        </div>
        {canManageSettings && (
          <div className="flex shrink-0 flex-wrap gap-1 md:self-start">
            <ActionIconButton label={t('pages.notifications.sendRuleTest')} icon={<SendHorizontal className="h-4 w-4" />} onClick={onTest} disabled={!hasDestinations || testing} />
            <ActionIconButton label={t('pages.notifications.editRule')} icon={<SquarePen className="h-4 w-4" />} onClick={onEdit} />
            <ActionIconButton label={t('pages.notifications.deleteRule')} icon={<Trash2 className="h-4 w-4" />} onClick={onDelete} variant="danger" />
          </div>
        )}
        </div>
      </div>
    </div>
  );
}

function ActionIconButton({
  label,
  icon,
  onClick,
  variant = 'neutral',
  disabled = false,
}: {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  variant?: 'neutral' | 'danger' | 'accent';
  disabled?: boolean;
}) {
  const styles = {
    neutral: 'text-gray-500 hover:text-gray-700 hover:bg-gray-100 dark:text-gray-400 dark:hover:text-gray-200 dark:hover:bg-gray-700/60',
    danger: 'text-red-600 hover:text-red-900 hover:bg-red-50 dark:text-red-400 dark:hover:text-red-300 dark:hover:bg-red-900/20',
    accent: 'text-blue-600 hover:text-blue-800 hover:bg-blue-50 dark:text-blue-400 dark:hover:text-blue-300 dark:hover:bg-blue-900/20',
  } satisfies Record<'neutral' | 'danger' | 'accent', string>;

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${styles[variant]}`}
    >
      {icon}
    </button>
  );
}

function ToastBanner({ toast, onClose }: { toast: NonNullable<ToastState>; onClose: () => void }) {
  const styles = toast.tone === 'success'
    ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/40 dark:bg-emerald-950/60 dark:text-emerald-200'
    : 'border-red-200 bg-red-50 text-red-800 dark:border-red-900/40 dark:bg-red-950/60 dark:text-red-200';

  return createPortal(
    <div className="pointer-events-none fixed right-4 top-4 z-[11000]">
      <div className={`pointer-events-auto flex max-w-sm items-start gap-3 rounded-xl border px-4 py-3 text-sm shadow-2xl ${styles}`}>
        <p className="flex-1">{toast.message}</p>
        <button type="button" onClick={onClose} className="rounded-md px-1 text-current/70 hover:bg-black/5 hover:text-current dark:hover:bg-white/10">
          ×
        </button>
      </div>
    </div>,
    document.body,
  );
}

function GeneratedNameInput({
  value,
  onChange,
  onGenerate,
  generateLabel,
  placeholder,
  help,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  onGenerate: () => void;
  generateLabel: string;
  placeholder?: string;
  help?: string;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  return (
    <div className="space-y-2 text-sm">
      <label htmlFor={id} className="block leading-5 font-medium">{t('common.name')}</label>
      <div className="flex gap-2">
        <input
          id={id}
          name="name"
          type="text"
          value={value}
          placeholder={placeholder}
          autoComplete="off"
          onChange={(event) => onChange(event.target.value)}
          className="h-10 min-w-0 flex-1 rounded-lg border border-gray-300 px-3 dark:border-gray-700 dark:bg-gray-900"
        />
        <button
          type="button"
          disabled={disabled}
          aria-label={generateLabel}
          title={generateLabel}
          onClick={onGenerate}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-gray-300 text-primary-600 hover:bg-primary-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600 disabled:opacity-50 dark:border-gray-700 dark:hover:bg-gray-800"
        >
          <WandSparkles className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      {help && <p className="text-xs text-gray-500 dark:text-gray-400">{help}</p>}
    </div>
  );
}

function ChannelModal({
  open,
  editingChannel,
  form,
  isTurnedOff,
  saving,
  onClose,
  onSave,
  onSetForm,
}: {
  open: boolean;
  editingChannel: NotificationChannel | null;
  form: ChannelFormState;
  isTurnedOff: boolean;
  saving: boolean;
  onClose: () => void;
  onSave: () => void;
  onSetForm: Dispatch<SetStateAction<ChannelFormState>>;
}) {
  const { t } = useI18n();
  const channelTypeId = useId();

  return (
    <Modal isOpen={open} onClose={onClose} title={editingChannel ? t('pages.notifications.editDestinationTitle') : t('pages.notifications.newDestinationTitle')} maxWidth="max-w-4xl">
      <div className="space-y-5">
        <div className="grid gap-4 md:grid-cols-2">
          <GeneratedNameInput
            value={form.name}
            onChange={(value) => onSetForm((current) => ({ ...current, name: value }))}
            onGenerate={() => onSetForm((current) => ({ ...current, name: generateChannelName(current, t) }))}
            generateLabel={t('pages.notifications.generateRuleName')}
            disabled={saving}
          />
          <div className="space-y-2 text-sm">
            <label htmlFor={channelTypeId} className="block leading-5 font-medium">{t('tableColumns.type')}</label>
            <select
              id={channelTypeId}
              value={form.type}
              onChange={(event) => onSetForm((current) => ({ ...current, type: event.target.value as NotificationChannelType, config: cloneConfig(defaultChannelConfig(event.target.value as NotificationChannelType)) }))}
              className="h-10 w-full rounded-lg border border-gray-300 px-3 dark:border-gray-700 dark:bg-gray-900"
            >
              <option value="ntfy">ntfy</option>
              <option value="apprise">Apprise</option>
              <option value="gotify">Gotify</option>
              <option value="email">Email</option>
              <option value="mqtt">MQTT</option>
              <option value="discord">Discord</option>
              {Object.entries(chatWebhooks).map(([type, service]) => <option key={type} value={type}>{service.name}</option>)}
              <option value="telegram">Telegram</option>
              <option value="webhook">Webhook</option>
            </select>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <Switch id="channel-enabled" checked={form.enabled} onCheckedChange={(checked) => onSetForm((current) => ({ ...current, enabled: checked }))} />
          <label htmlFor="channel-enabled" className="text-sm font-medium">{t('common.enabled')}</label>
        </div>

        {isTurnedOff && <Notice variant="warning">{t('pages.notifications.integrationOff')}</Notice>}
        <ChannelConfigFields form={form} isTurnedOff={isTurnedOff} onSetForm={onSetForm} />

        <div className="flex justify-end gap-3">
          <button onClick={onClose} className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium dark:border-gray-700">{t('common.cancel')}</button>
          <button onClick={onSave} disabled={saving} className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:opacity-60">
            {saving ? t('common.saving') : t('pages.notifications.saveDestination')}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function RuleModal({
  open,
  editingRule,
  form,
  channels,
  saving,
  onClose,
  onSave,
  onSetForm,
}: {
  open: boolean;
  editingRule: NotificationRule | null;
  form: RuleFormState;
  channels: NotificationChannel[];
  saving: boolean;
  onClose: () => void;
  onSave: () => void;
  onSetForm: Dispatch<SetStateAction<RuleFormState>>;
}) {
  const { t } = useI18n();
  const ruleTypeId = useId();
  const supportsAlertFilters = form.type !== 'application-update' && form.type !== 'crowdsec-update' && form.type !== 'lapi-availability';
  const simulatedFilterLabel = form.type === 'ip-ban'
    ? t('pages.notifications.includeSimulatedDecisions')
    : form.type === 'new-alert-decision'
      ? t('pages.notifications.includeSimulatedAlertsAndDecisions')
      : t('pages.notifications.includeSimulatedAlerts');

  return (
    <Modal isOpen={open} onClose={onClose} title={editingRule ? t('pages.notifications.editRuleTitle') : t('pages.notifications.newRuleTitle')} maxWidth="max-w-3xl">
      <div className="space-y-4">
        <div className="grid gap-4 md:grid-cols-2">
          <GeneratedNameInput
            value={form.name}
            onChange={(value) => onSetForm((current) => ({ ...current, name: value }))}
            onGenerate={() => onSetForm((current) => ({ ...current, name: generateRuleName(current, t) }))}
            generateLabel={t('pages.notifications.generateRuleName')}
            placeholder={t(`pages.notifications.ruleNameExamples.${form.type}`)}
            help={t('pages.notifications.ruleNameHelp')}
            disabled={saving}
          />
          <div className="space-y-2 text-sm">
            <label htmlFor={ruleTypeId} className="block leading-5 font-medium">{t('pages.notifications.ruleType')}</label>
            <select
              id={ruleTypeId}
              value={form.type}
              onChange={(event) => onSetForm((current) => ({ ...current, type: event.target.value as NotificationRuleType, config: { ...RULE_DEFAULTS[event.target.value as NotificationRuleType] } }))}
              className="h-10 w-full rounded-lg border border-gray-300 px-3 dark:border-gray-700 dark:bg-gray-900"
            >
              <option value="alert-spike">{t('pages.notifications.ruleTypes.alertSpike')}</option>
              <option value="alert-threshold">{t('pages.notifications.ruleTypes.alertThreshold')}</option>
              <option value="new-alert-decision">{t('pages.notifications.ruleTypes.newAlertDecision')}</option>
              <option value="new-cve">{t('pages.notifications.ruleTypes.recentCve')}</option>
              <option value="ip-ban">{t('pages.notifications.ruleTypes.ipBan')}</option>
              <option value="application-update">{t('pages.notifications.ruleTypes.applicationUpdate')}</option>
              <option value="crowdsec-update">{t('pages.notifications.ruleTypes.crowdsecUpdate')}</option>
              <option value="lapi-availability">{t('pages.notifications.ruleTypes.lapiAvailability')}</option>
            </select>
          </div>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <label className="space-y-2 text-sm">
            <span className="font-medium">{t('pages.notifications.severity')}</span>
            <select value={form.severity} onChange={(event) => onSetForm((current) => ({ ...current, severity: event.target.value as NotificationSeverity }))} className="w-full rounded-lg border border-gray-300 px-3 py-2 dark:border-gray-700 dark:bg-gray-900">
              <option value="info">{t('pages.notifications.severityInfo')}</option>
              <option value="warning">{t('pages.notifications.severityWarning')}</option>
              <option value="critical">{t('pages.notifications.severityCritical')}</option>
            </select>
          </label>
          <div className="flex items-center gap-3 pt-7">
            <Switch id="rule-enabled" checked={form.enabled} onCheckedChange={(checked) => onSetForm((current) => ({ ...current, enabled: checked }))} />
            <label htmlFor="rule-enabled" className="text-sm font-medium">{t('common.enabled')}</label>
          </div>
        </div>
        <div className="space-y-3">
          <p className="text-sm font-medium">{t('pages.notifications.outboundDestinations')}</p>
          {channels.length === 0
            ? (
              <div className="rounded-xl border border-amber-200 bg-amber-50/80 p-4 text-sm text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/20 dark:text-amber-200">
                {t('pages.notifications.noOutboundDestinationsHelp')}
              </div>
            )
            : (
              <>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {t('pages.notifications.selectDestinationsHelp')}
                </p>
                <div className="grid gap-2 md:grid-cols-2">
                  {channels.map((channel) => (
                    <label key={channel.id} className="flex items-center gap-3 rounded-lg border border-gray-200 p-3 text-sm dark:border-gray-700">
                      <input
                        type="checkbox"
                        checked={form.channel_ids.includes(channel.id)}
                        onChange={(event) => onSetForm((current) => ({ ...current, channel_ids: event.target.checked ? [...current.channel_ids, channel.id] : current.channel_ids.filter((value) => value !== channel.id) }))}
                      />
                      <span className="min-w-0 flex-1 truncate">{channel.name}</span>
                      <Badge variant="outline" className="shrink-0">{channel.type}</Badge>
                    </label>
                  ))}
                </div>
                <div className="flex items-start gap-3">
                  <Switch
                    id="rule-mark-read-on-delivery"
                    checked={form.mark_read_on_delivery && form.channel_ids.length > 0}
                    onCheckedChange={(checked) => onSetForm((current) => ({ ...current, mark_read_on_delivery: checked }))}
                    disabled={form.channel_ids.length === 0}
                  />
                  <div className="space-y-1">
                    <label htmlFor="rule-mark-read-on-delivery" className="text-sm font-medium">{t('pages.notifications.markReadOnDelivery')}</label>
                    <p className="text-xs text-gray-500 dark:text-gray-400">{t('pages.notifications.markReadOnDeliveryHelp')}</p>
                  </div>
                </div>
              </>
            )}
        </div>
        {supportsAlertFilters && (
          <div className="space-y-3">
            <div className={`grid gap-4 ${form.type === 'new-alert-decision' ? 'md:grid-cols-3' : 'md:grid-cols-2'}`}>
              {(form.type === 'ip-ban' || form.type === 'new-alert-decision') && (
                <LabeledInput label={t('pages.notifications.ipRangeFilter')} value={form.filters.values} onChange={(value) => onSetForm((current) => ({ ...current, filters: { ...current.filters, values: value } }))} />
              )}
              {form.type === 'ip-ban' && (
                <LabeledInput label={t('pages.notifications.countryFilter')} value={form.filters.countries} onChange={(value) => onSetForm((current) => ({ ...current, filters: { ...current.filters, countries: value } }))} />
              )}
              <LabeledInput label={t('pages.notifications.scenarioContains')} value={form.filters.scenario} onChange={(value) => onSetForm((current) => ({ ...current, filters: { ...current.filters, scenario: value } }))} />
              <LabeledInput label={t('pages.notifications.targetContains')} value={form.filters.target} onChange={(value) => onSetForm((current) => ({ ...current, filters: { ...current.filters, target: value } }))} />
            </div>
            <div className={`grid items-center gap-x-4 gap-y-3 ${form.type === 'new-alert-decision' ? 'md:grid-cols-3' : 'md:grid-cols-2'}`}>
              <label className={`flex items-center gap-2 text-sm ${form.type === 'new-alert-decision' ? 'md:col-start-2' : ''}`}>
                <input
                  type="checkbox"
                  checked={form.filters.exclude_scenario}
                  onChange={(event) => onSetForm((current) => ({ ...current, filters: { ...current.filters, exclude_scenario: event.target.checked } }))}
                />
                <span>{t('pages.notifications.excludeMatchingScenarios')}</span>
              </label>
              <div className="flex items-center gap-3">
                <Switch id="rule-include-simulated" checked={form.filters.include_simulated} onCheckedChange={(checked) => onSetForm((current) => ({ ...current, filters: { ...current.filters, include_simulated: checked } }))} />
                <label htmlFor="rule-include-simulated" className="text-sm font-medium">{simulatedFilterLabel}</label>
              </div>
              {form.type === 'ip-ban' && (
                <div className="flex items-center gap-3">
                  <Switch id="rule-exclude-countries" checked={form.filters.exclude_countries} onCheckedChange={(checked) => onSetForm((current) => ({ ...current, filters: { ...current.filters, exclude_countries: checked } }))} />
                  <label htmlFor="rule-exclude-countries" className="text-sm font-medium">{t('pages.notifications.excludeCountries')}</label>
                </div>
              )}
            </div>
          </div>
        )}
        <RuleConfigFields
          form={form}
          onChange={(key, value) => onSetForm((current) => ({ ...current, config: { ...current.config, [key]: value } }))}
          onSetForm={onSetForm}
        />
        <div className="flex justify-end gap-3">
          <button onClick={onClose} className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium dark:border-gray-700">{t('common.cancel')}</button>
          <button onClick={onSave} disabled={saving} className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:opacity-60">{saving ? t('common.saving') : t('pages.notifications.saveRule')}</button>
        </div>
      </div>
    </Modal>
  );
}

function LabeledInput({
  label,
  value,
  onChange,
  type = 'text',
  placeholder,
  autoComplete = 'off',
}: {
  label: string;
  value: string | number;
  onChange: (value: string) => void;
  type?: string;
  placeholder?: string;
  autoComplete?: string;
}) {
  const id = useId();
  const name = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || id.replace(/:/g, '');

  return (
    <label className="space-y-2 text-sm" htmlFor={id}>
      <span className="font-medium">{label}</span>
      <input
        id={id}
        name={name}
        type={type}
        value={value}
        placeholder={placeholder}
        autoComplete={autoComplete}
        onChange={(event) => onChange(event.target.value)}
        className="w-full rounded-lg border border-gray-300 px-3 py-2 dark:border-gray-700 dark:bg-gray-900"
      />
    </label>
  );
}

function LabeledTextArea({
  label,
  value,
  onChange,
  rows = 6,
  placeholder,
  autoComplete = 'off',
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  rows?: number;
  placeholder?: string;
  autoComplete?: string;
}) {
  const id = useId();
  const name = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || id.replace(/:/g, '');

  return (
    <label className="space-y-2 text-sm" htmlFor={id}>
      <span className="font-medium">{label}</span>
      <textarea
        id={id}
        name={name}
        value={value}
        rows={rows}
        placeholder={placeholder}
        autoComplete={autoComplete}
        onChange={(event) => onChange(event.target.value)}
        className="w-full rounded-lg border border-gray-300 px-3 py-2 dark:border-gray-700 dark:bg-gray-900"
      />
    </label>
  );
}

function SecretInput({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();

  return (
    <LabeledInput
      label={label}
      type="password"
      value={hasStoredSecret(value) ? '' : value}
      placeholder={hasStoredSecret(value) ? t('pages.notifications.unchanged') : undefined}
      autoComplete="new-password"
      onChange={(next) => onChange(next || (hasStoredSecret(value) ? STORED_SECRET_SENTINEL : next))}
    />
  );
}

function updateChannelConfig<T>(
  onSetForm: Dispatch<SetStateAction<ChannelFormState>>,
  buildNext: (current: T) => T,
) {
  onSetForm((current) => ({
    ...current,
    config: buildNext(cloneConfig(current.config) as T) as unknown as Record<string, AlertMetaValue>,
  }));
}

function ChannelConfigFields({
  form,
  isTurnedOff,
  onSetForm,
}: {
  form: ChannelFormState;
  isTurnedOff: boolean;
  onSetForm: Dispatch<SetStateAction<ChannelFormState>>;
}) {
  if (form.type === 'email') {
    const email = coerceEmailConfig(form.config);
    return <EmailChannelFields config={email} onSetForm={onSetForm} />;
  }
  if (form.type === 'apprise') {
    const apprise = coerceAppriseConfig(form.config);
    return <AppriseChannelFields config={apprise} onSetForm={onSetForm} />;
  }
  if (form.type === 'gotify') {
    const gotify = coerceGotifyConfig(form.config);
    return <GotifyChannelFields config={gotify} onSetForm={onSetForm} />;
  }
  if (form.type === 'mqtt') {
    const mqtt = coerceMqttConfig(form.config);
    return <MqttChannelFields config={mqtt} onSetForm={onSetForm} />;
  }
  if (form.type === 'discord' || isChatWebhook(form.type)) return <ChatChannelFields form={form} onSetForm={onSetForm} />;
  if (form.type === 'telegram') {
    return <TelegramChannelFields config={coerceTelegramConfig(form.config)} isTurnedOff={isTurnedOff} onSetForm={onSetForm} />;
  }
  if (form.type === 'webhook') {
    const webhook = coerceWebhookConfig(form.config);
    return <WebhookChannelFields config={webhook} onSetForm={onSetForm} />;
  }
  const ntfy = coerceNtfyConfig(form.config);
  return <NtfyChannelFields config={ntfy} onSetForm={onSetForm} />;
}

function ChatChannelFields({ form, onSetForm }: {
  form: ChannelFormState;
  onSetForm: Dispatch<SetStateAction<ChannelFormState>>;
}) {
  const { t } = useI18n();
  const { appName } = useBranding();
  const [sampleTime] = useState(() => new Date().toISOString());
  const value = (key: string) => String(form.config[key] ?? '');
  const set = (key: string, next: AlertMetaValue) => onSetForm(current => ({
    ...current, config: { ...current.config, [key]: next },
  }));
  const input = (key: string, label: string, placeholder?: string) => (
    <LabeledInput key={key} label={label} value={value(key)} placeholder={placeholder} onChange={next => set(key, next)} />
  );

  const hidden = Array.isArray(form.config.hiddenFields) ? form.config.hiddenFields : [];
  const webhook = isChatWebhook(form.type) ? chatWebhooks[form.type] : null;
  const sample = { ...chatSample(sampleTime), kind: 'test' };
  const status = chatStatus('info', sample, t);
  return (
    <div className="space-y-4 rounded-xl border border-gray-200 p-4 text-sm dark:border-gray-700">
      <p className="text-gray-500 dark:text-gray-400">{t(webhook ? 'pages.notifications.chatWebhookHelp' : 'pages.notifications.discordHelp')}</p>
      {webhook ? (
        <SecretInput label={t('pages.notifications.chatWebhook', { service: webhook.name })} value={value('webhookUrl')}
          onChange={next => set('webhookUrl', next)} />
      ) : input('discordChannelId', t('pages.notifications.discordChannelId'), '123456789012345678')}
      <details>
        <summary className="cursor-pointer font-medium">{t('pages.notifications.discordAppearance')}</summary>
        <div className="my-4 grid gap-4 md:grid-cols-2">
          {!webhook && input('author', t('pages.notifications.discordAuthor'))}
          {!webhook && input('footer', t('pages.notifications.discordFooter'), appName)}
          {input('dashboardUrl', t('pages.notifications.discordDashboard'), 'https://…')}
        </div>
        <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-4">
          {chatFields.map(field => (
            <label key={field} className="flex items-center gap-2">
              <input type="checkbox" checked={!hidden.includes(field)}
                onChange={event => set('hiddenFields', event.target.checked ? hidden.filter(key => key !== field) : [...hidden, field])} />
              {t(chatFieldKeys[field])}
            </label>
          ))}
        </div>
      </details>
      {!webhook && <details>
        <summary className="cursor-pointer font-medium">{t('pages.notifications.discordMentions')}</summary>
        <p className="my-3 text-gray-600 dark:text-gray-400">{t('pages.notifications.discordMentionsHelp')}</p>
        <div className="grid gap-4 md:grid-cols-3">
          {(['info', 'warning', 'critical'] as const).map(level =>
            input(mentionKeys[level], translateSeverity(level, t), '@here, <@123>, <@&456>'))}
        </div>
      </details>}
      <details className="space-y-3 border-t border-gray-200 pt-4 dark:border-gray-700">
        <summary className="cursor-pointer font-medium">{t('pages.settings.themePreviewTitle')} · {webhook?.name ?? 'Discord'}</summary>
        <div className="space-y-2 rounded-lg bg-gray-100 p-3 break-words dark:bg-gray-900">
          <div className="max-w-xl space-y-3 rounded-md border-s-4 bg-white p-3 dark:bg-gray-800"
            style={{ borderColor: webhook ? undefined : `#${status.color.toString(16).padStart(6, '0')}` }}>
            {value('author') && <div className="font-medium">{value('author')}</div>}
            <div className={!webhook && value('dashboardUrl') ? 'font-semibold text-primary-600 dark:text-primary-300' : 'font-semibold'}>
              {status.label} · {t('pages.notifications.ruleTypes.ipBan')}
            </div>
            <p>{t('server.notifications.test.message', { appName, timestamp: new Date(sampleTime).toLocaleString() })}</p>
            <dl className="grid gap-3 sm:grid-cols-3">
              <div><dt className="font-semibold">{t('tableColumns.instance')}</dt><dd>{sample.instance_name}</dd></div>
              {chatFields.map(field => {
                const fieldValue = chatFieldValue(field, sample, hidden);
                if (fieldValue === null) return null;
                const text = !webhook && (field === 'created_at' || field === 'stop_at') ? new Date(fieldValue).toLocaleString() : fieldValue;
                return <div key={field}><dt className="font-semibold">{t(chatFieldKeys[field])}</dt><dd>{text}</dd></div>;
              })}
            </dl>
            {!webhook && !hidden.includes('value') && <div className="text-primary-600 dark:text-primary-300">CrowdSec Intelligence · AbuseIPDB · VirusTotal</div>}
            {!webhook && <div className="text-xs text-gray-600 dark:text-gray-400">{value('footer') || appName}</div>}
          </div>
        </div>
      </details>
    </div>
  );
}

function TelegramChannelFields({ config, isTurnedOff, onSetForm }: { config: TelegramConfig; isTurnedOff: boolean; onSetForm: Dispatch<SetStateAction<ChannelFormState>> }) {
  const { t } = useI18n();
  const set = (changes: Partial<TelegramConfig>) =>
    updateChannelConfig<TelegramConfig>(onSetForm, (current) => ({ ...coerceTelegramConfig(current), ...changes }));

  return (
    <div className="space-y-4 rounded-xl border border-gray-200 p-4 dark:border-gray-700">
      <p className="text-sm text-gray-500 dark:text-gray-400">{t('pages.notifications.telegram.help')}</p>
      <TelegramChatConnect disabled={isTurnedOff} onConnected={(chat) => set({ telegramChatId: chat.id, telegramTopicId: chat.topicId ?? '' })} />
      <div className="grid gap-4 md:grid-cols-2">
        <LabeledInput label={t('pages.notifications.telegram.chatId')} value={config.telegramChatId} onChange={(telegramChatId) => set({ telegramChatId })} placeholder="-1001234567890" />
        <LabeledInput label={t('pages.notifications.telegram.topicId')} value={config.telegramTopicId} onChange={(telegramTopicId) => set({ telegramTopicId })} />
      </div>
      <label className="flex items-center gap-3 text-sm">
        <Switch id="telegram-silent" checked={config.telegramSilent} onCheckedChange={(telegramSilent) => set({ telegramSilent })} />
        <span className="font-medium">{t('pages.notifications.telegram.silent')}</span>
      </label>
    </div>
  );
}

function EmailChannelFields({ config, onSetForm }: { config: EmailConfig; onSetForm: Dispatch<SetStateAction<ChannelFormState>> }) {
  const { t } = useI18n();

  return (
    <div className="space-y-4 rounded-xl border border-gray-200 p-4 dark:border-gray-700">
      <div className="grid gap-4 md:grid-cols-2">
        <LabeledInput label={t('pages.notifications.smtpHost')} value={config.smtpHost} onChange={(value) => updateChannelConfig<EmailConfig>(onSetForm, (current) => ({ ...coerceEmailConfig(current), smtpHost: value }))} />
        <LabeledInput label={t('pages.notifications.smtpPort')} type="number" value={config.smtpPort} onChange={(value) => updateChannelConfig<EmailConfig>(onSetForm, (current) => ({ ...coerceEmailConfig(current), smtpPort: Number(value || '0') }))} />
        <label className="space-y-2 text-sm">
          <span className="font-medium">{t('pages.notifications.smtpSecurity')}</span>
          <select value={config.smtpTlsMode} onChange={(event) => updateChannelConfig<EmailConfig>(onSetForm, (current) => ({ ...coerceEmailConfig(current), smtpTlsMode: event.target.value as EmailConfig['smtpTlsMode'] }))} className="w-full rounded-lg border border-gray-300 px-3 py-2 dark:border-gray-700 dark:bg-gray-900">
            <option value="plain">Plain SMTP</option>
            <option value="starttls">STARTTLS</option>
            <option value="tls">SMTPS / Implicit TLS</option>
          </select>
        </label>
        <LabeledInput label={t('pages.notifications.smtpUser')} value={config.smtpUser} onChange={(value) => updateChannelConfig<EmailConfig>(onSetForm, (current) => ({ ...coerceEmailConfig(current), smtpUser: value }))} />
        <SecretInput label={t('pages.notifications.smtpPassword')} value={config.smtpPassword} onChange={(value) => updateChannelConfig<EmailConfig>(onSetForm, (current) => ({ ...coerceEmailConfig(current), smtpPassword: value || current.smtpPassword }))} />
        <LabeledInput label={t('pages.notifications.fromAddress')} value={config.smtpFrom} onChange={(value) => updateChannelConfig<EmailConfig>(onSetForm, (current) => ({ ...coerceEmailConfig(current), smtpFrom: value }))} />
        <LabeledInput label={t('pages.notifications.toAddresses')} value={config.emailTo} onChange={(value) => updateChannelConfig<EmailConfig>(onSetForm, (current) => ({ ...coerceEmailConfig(current), emailTo: value }))} />
        <LabeledInput label={t('pages.notifications.subjectPrefix')} value={config.subjectPrefix} onChange={(value) => updateChannelConfig<EmailConfig>(onSetForm, (current) => ({ ...coerceEmailConfig(current), subjectPrefix: value }))} />
        <label className="space-y-2 text-sm">
          <span className="font-medium">{t('pages.notifications.importance')}</span>
          <select value={config.emailImportanceOverride} onChange={(event) => updateChannelConfig<EmailConfig>(onSetForm, (current) => ({ ...coerceEmailConfig(current), emailImportanceOverride: event.target.value as EmailConfig['emailImportanceOverride'] }))} className="w-full rounded-lg border border-gray-300 px-3 py-2 dark:border-gray-700 dark:bg-gray-900">
            <option value="auto">Auto</option>
            <option value="normal">Normal</option>
            <option value="important">Important</option>
          </select>
        </label>
      </div>
      {config.smtpTlsMode !== 'plain' && (
        <label className="flex items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm dark:border-amber-800/60 dark:bg-amber-950/20">
          <Switch id="email-allow-insecure-tls" checked={config.allowInsecureTls} onCheckedChange={(checked) => updateChannelConfig<EmailConfig>(onSetForm, (current) => ({ ...coerceEmailConfig(current), allowInsecureTls: checked }))} />
          <span className="font-medium">{t('pages.notifications.allowInsecureSmtpTls')}</span>
        </label>
      )}
    </div>
  );
}

function AppriseChannelFields({ config, onSetForm }: { config: AppriseConfig; onSetForm: Dispatch<SetStateAction<ChannelFormState>> }) {
  const { t } = useI18n();

  return (
    <div className="grid gap-4 rounded-xl border border-gray-200 p-4 md:grid-cols-2 dark:border-gray-700">
      <LabeledInput label={t('pages.notifications.appriseUrl')} value={config.appriseUrl} onChange={(value) => updateChannelConfig<AppriseConfig>(onSetForm, (current) => ({ ...coerceAppriseConfig(current), appriseUrl: value }))} placeholder="http://apprise:8000" />
      <label className="space-y-2 text-sm">
        <span className="font-medium">{t('pages.notifications.appriseMode')}</span>
        <select value={config.appriseMode} onChange={(event) => updateChannelConfig<AppriseConfig>(onSetForm, (current) => ({ ...coerceAppriseConfig(current), appriseMode: event.target.value === 'urls' ? 'urls' : 'key' }))} className="w-full rounded-lg border border-gray-300 px-3 py-2 dark:border-gray-700 dark:bg-gray-900">
          <option value="key">{t('pages.notifications.appriseModeKey')}</option>
          <option value="urls">{t('pages.notifications.appriseModeUrls')}</option>
        </select>
      </label>
      {config.appriseMode === 'urls' ? (
        <div className="md:col-span-2">
          <SecretInput label={t('pages.notifications.appriseUrls')} value={config.appriseUrls} onChange={(value) => updateChannelConfig<AppriseConfig>(onSetForm, (current) => ({ ...coerceAppriseConfig(current), appriseUrls: value || current.appriseUrls }))} />
        </div>
      ) : (
        <>
          <LabeledInput label={t('pages.notifications.appriseKey')} value={config.appriseKey} onChange={(value) => updateChannelConfig<AppriseConfig>(onSetForm, (current) => ({ ...coerceAppriseConfig(current), appriseKey: value }))} />
          <LabeledInput label={t('pages.notifications.tags')} value={config.appriseTags} onChange={(value) => updateChannelConfig<AppriseConfig>(onSetForm, (current) => ({ ...coerceAppriseConfig(current), appriseTags: value }))} />
        </>
      )}
      <LabeledInput label={t('pages.notifications.username')} value={config.appriseUsername} onChange={(value) => updateChannelConfig<AppriseConfig>(onSetForm, (current) => ({ ...coerceAppriseConfig(current), appriseUsername: value }))} />
      <SecretInput label={t('pages.notifications.password')} value={config.apprisePassword} onChange={(value) => updateChannelConfig<AppriseConfig>(onSetForm, (current) => ({ ...coerceAppriseConfig(current), apprisePassword: value || current.apprisePassword }))} />
      <LabeledInput label={t('pages.notifications.titlePrefix')} value={config.titlePrefix} onChange={(value) => updateChannelConfig<AppriseConfig>(onSetForm, (current) => ({ ...coerceAppriseConfig(current), titlePrefix: value }))} />
      <label className="space-y-2 text-sm">
        <span className="font-medium">{t('pages.notifications.appriseType')}</span>
        <select value={config.appriseTypeOverride} onChange={(event) => updateChannelConfig<AppriseConfig>(onSetForm, (current) => ({ ...coerceAppriseConfig(current), appriseTypeOverride: event.target.value as AppriseConfig['appriseTypeOverride'] }))} className="w-full rounded-lg border border-gray-300 px-3 py-2 dark:border-gray-700 dark:bg-gray-900">
          {APPRISE_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}
        </select>
      </label>
    </div>
  );
}

function GotifyChannelFields({ config, onSetForm }: { config: GotifyConfig; onSetForm: Dispatch<SetStateAction<ChannelFormState>> }) {
  const { t } = useI18n();

  return (
    <div className="grid gap-4 rounded-xl border border-gray-200 p-4 md:grid-cols-2 dark:border-gray-700">
      <LabeledInput label={t('pages.notifications.gotifyUrl')} value={config.gotifyUrl} onChange={(value) => updateChannelConfig<GotifyConfig>(onSetForm, (current) => ({ ...coerceGotifyConfig(current), gotifyUrl: value }))} />
      <label className="space-y-2 text-sm">
        <span className="font-medium">{t('pages.notifications.priority')}</span>
        <select value={config.gotifyPriorityOverride} onChange={(event) => updateChannelConfig<GotifyConfig>(onSetForm, (current) => ({ ...coerceGotifyConfig(current), gotifyPriorityOverride: event.target.value }))} className="w-full rounded-lg border border-gray-300 px-3 py-2 dark:border-gray-700 dark:bg-gray-900">
          <option value="auto">Auto</option>
          {Array.from({ length: 11 }, (_, value) => <option key={value} value={String(value)}>{value}</option>)}
        </select>
      </label>
      <div className="md:col-span-2">
        <SecretInput label={t('pages.notifications.appToken')} value={config.gotifyToken} onChange={(value) => updateChannelConfig<GotifyConfig>(onSetForm, (current) => ({ ...coerceGotifyConfig(current), gotifyToken: value || current.gotifyToken }))} />
      </div>
    </div>
  );
}

function NtfyChannelFields({ config, onSetForm }: { config: NtfyConfig; onSetForm: Dispatch<SetStateAction<ChannelFormState>> }) {
  const { t } = useI18n();

  return (
    <div className="grid gap-4 rounded-xl border border-gray-200 p-4 md:grid-cols-2 dark:border-gray-700">
      <LabeledInput label={t('pages.notifications.serverUrl')} value={config.ntfyUrl} onChange={(value) => updateChannelConfig<NtfyConfig>(onSetForm, (current) => ({ ...coerceNtfyConfig(current), ntfyUrl: value }))} />
      <LabeledInput label={t('pages.notifications.topic')} value={config.ntfyTopic} onChange={(value) => updateChannelConfig<NtfyConfig>(onSetForm, (current) => ({ ...coerceNtfyConfig(current), ntfyTopic: value }))} />
      <SecretInput label={t('pages.notifications.accessToken')} value={config.ntfyToken} onChange={(value) => updateChannelConfig<NtfyConfig>(onSetForm, (current) => ({ ...coerceNtfyConfig(current), ntfyToken: value || current.ntfyToken }))} />
      <LabeledInput label={t('pages.notifications.username')} value={config.ntfyUsername} onChange={(value) => updateChannelConfig<NtfyConfig>(onSetForm, (current) => ({ ...coerceNtfyConfig(current), ntfyUsername: value }))} />
      <SecretInput label={t('pages.notifications.password')} value={config.ntfyPassword} onChange={(value) => updateChannelConfig<NtfyConfig>(onSetForm, (current) => ({ ...coerceNtfyConfig(current), ntfyPassword: value || current.ntfyPassword }))} />
      <LabeledInput label={t('pages.notifications.titlePrefix')} value={config.titlePrefix} onChange={(value) => updateChannelConfig<NtfyConfig>(onSetForm, (current) => ({ ...coerceNtfyConfig(current), titlePrefix: value }))} />
      <LabeledInput label={t('pages.notifications.tags')} value={config.tags} onChange={(value) => updateChannelConfig<NtfyConfig>(onSetForm, (current) => ({ ...coerceNtfyConfig(current), tags: value }))} />
      <label className="space-y-2 text-sm">
        <span className="font-medium">{t('pages.notifications.priority')}</span>
        <select value={config.ntfyPriorityOverride} onChange={(event) => updateChannelConfig<NtfyConfig>(onSetForm, (current) => ({ ...coerceNtfyConfig(current), ntfyPriorityOverride: event.target.value }))} className="w-full rounded-lg border border-gray-300 px-3 py-2 dark:border-gray-700 dark:bg-gray-900">
          {['auto', 'min', 'low', 'default', 'high', 'urgent'].map((priority) => <option key={priority} value={priority}>{priority}</option>)}
        </select>
      </label>
    </div>
  );
}

function MqttChannelFields({ config, onSetForm }: { config: MqttConfig; onSetForm: Dispatch<SetStateAction<ChannelFormState>> }) {
  const { t } = useI18n();

  return (
    <div className="space-y-4 rounded-xl border border-gray-200 p-4 dark:border-gray-700">
      <p className="text-sm text-gray-500 dark:text-gray-400">{t('pages.notifications.mqttHelp')}</p>
      <LabeledInput label={t('pages.notifications.topic')} value={config.topic} onChange={(value) => updateChannelConfig<MqttConfig>(onSetForm, (current) => ({ ...coerceMqttConfig(current), topic: value }))} placeholder="crowdsec/notifications" />
      <label className="flex items-center gap-3 rounded-lg border border-gray-200 p-3 text-sm dark:border-gray-700">
        <Switch id="mqtt-retain-events" checked={config.retainEvents} onCheckedChange={(checked) => updateChannelConfig<MqttConfig>(onSetForm, (current) => ({ ...coerceMqttConfig(current), retainEvents: checked }))} />
        <span className="font-medium">{t('pages.notifications.retainMqttPayloads')}</span>
      </label>
    </div>
  );
}

function WebhookChannelFields({ config, onSetForm }: { config: WebhookConfig; onSetForm: Dispatch<SetStateAction<ChannelFormState>> }) {
  const { t } = useI18n();
  const bearerAuth = config.auth.mode === 'bearer' ? config.auth : null;
  const basicAuth = config.auth.mode === 'basic' ? config.auth : null;
  const formBody = config.body.mode === 'form' ? config.body : null;
  const templateBody = config.body.mode === 'form' ? null : config.body;

  const setWebhookConfig = (next: WebhookConfig) => {
    updateChannelConfig<WebhookConfig>(onSetForm, () => cloneConfig(next));
  };

  const updateHeader = (index: number, field: Partial<WebhookField>) => {
    const headers = [...config.headers];
    headers[index] = { ...headers[index], ...field };
    setWebhookConfig({ ...config, headers });
  };

  const updateQuery = (index: number, field: Partial<{ name: string; value: string }>) => {
    const query = [...config.query];
    query[index] = { ...query[index], ...field };
    setWebhookConfig({ ...config, query });
  };

  const updateFormField = (index: number, field: Partial<WebhookField>) => {
    if (!formBody) return;
    const fields = [...formBody.fields];
    fields[index] = { ...fields[index], ...field };
    setWebhookConfig({ ...config, body: { mode: 'form', fields } });
  };

  return (
    <div className="space-y-4 rounded-xl border border-gray-200 p-4 dark:border-gray-700">
      <div className="grid gap-4 md:grid-cols-2">
        <label className="space-y-2 text-sm">
          <span className="font-medium">{t('pages.notifications.method')}</span>
          <select value={config.method} onChange={(event) => setWebhookConfig({ ...config, method: event.target.value as WebhookConfig['method'] })} className="w-full rounded-lg border border-gray-300 px-3 py-2 dark:border-gray-700 dark:bg-gray-900">
            <option value="POST">POST</option>
            <option value="PUT">PUT</option>
            <option value="PATCH">PATCH</option>
          </select>
        </label>
        <LabeledInput label={t('pages.notifications.url')} value={config.url} onChange={(value) => setWebhookConfig({ ...config, url: value })} />
      </div>

      <SectionHeader
        title={t('pages.notifications.queryParameters')}
        actionLabel={t('pages.notifications.addQuery')}
        onAction={() => setWebhookConfig({ ...config, query: [...config.query, { name: '', value: '' }] })}
      />
      <div className="space-y-3">
        {config.query.length === 0 && <p className="text-sm text-gray-500 dark:text-gray-400">{t('pages.notifications.noQueryParameters')}</p>}
        {config.query.map((entry, index) => (
          <RowEditor key={`query-${index}`} onRemove={() => setWebhookConfig({ ...config, query: config.query.filter((_, currentIndex) => currentIndex !== index) })}>
            <LabeledInput label={t('common.name')} value={entry.name} onChange={(value) => updateQuery(index, { name: value })} />
            <LabeledInput label={t('pages.notifications.value')} value={entry.value} onChange={(value) => updateQuery(index, { value })} />
          </RowEditor>
        ))}
      </div>

      <SectionHeader
        title={t('pages.notifications.headers')}
        actionLabel={t('pages.notifications.addHeader')}
        onAction={() => setWebhookConfig({ ...config, headers: [...config.headers, { name: '', value: '', sensitive: false }] })}
      />
      <div className="space-y-3">
        {config.headers.length === 0 && <p className="text-sm text-gray-500 dark:text-gray-400">{t('pages.notifications.noHeaders')}</p>}
        {config.headers.map((header, index) => (
          <RowEditor key={`header-${index}`} onRemove={() => setWebhookConfig({ ...config, headers: config.headers.filter((_, currentIndex) => currentIndex !== index) })}>
            <LabeledInput label={t('common.name')} value={header.name} onChange={(value) => updateHeader(index, { name: value })} />
            <SecretInput label={t('pages.notifications.value')} value={header.value} onChange={(value) => updateHeader(index, { value: value || header.value })} />
            <label className="flex items-center gap-3 rounded-lg border border-gray-200 p-3 text-sm dark:border-gray-700">
              <Switch id={`header-sensitive-${index}`} checked={header.sensitive} onCheckedChange={(checked) => updateHeader(index, { sensitive: checked })} />
              <span className="font-medium">{t('pages.notifications.sensitive')}</span>
            </label>
          </RowEditor>
        ))}
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <label className="space-y-2 text-sm">
          <span className="font-medium">{t('pages.notifications.authentication')}</span>
          <select value={config.auth.mode} onChange={(event) => {
            const mode = event.target.value as WebhookAuthConfig['mode'];
            if (mode === 'bearer') {
              setWebhookConfig({ ...config, auth: { mode: 'bearer', token: '' } });
            } else if (mode === 'basic') {
              setWebhookConfig({ ...config, auth: { mode: 'basic', username: '', password: '' } });
            } else {
              setWebhookConfig({ ...config, auth: { mode: 'none' } });
            }
          }} className="w-full rounded-lg border border-gray-300 px-3 py-2 dark:border-gray-700 dark:bg-gray-900">
            <option value="none">None</option>
            <option value="bearer">Bearer</option>
            <option value="basic">Basic</option>
          </select>
        </label>
        {bearerAuth && (
          <div className="md:col-span-2">
            <SecretInput label={t('pages.notifications.bearerToken')} value={bearerAuth.token} onChange={(value) => setWebhookConfig({ ...config, auth: { mode: 'bearer', token: value || bearerAuth.token } })} />
          </div>
        )}
        {basicAuth && (
          <>
            <LabeledInput label={t('pages.notifications.username')} value={basicAuth.username} onChange={(value) => setWebhookConfig({ ...config, auth: { mode: 'basic', username: value, password: basicAuth.password } })} />
            <SecretInput label={t('pages.notifications.password')} value={basicAuth.password} onChange={(value) => setWebhookConfig({ ...config, auth: { mode: 'basic', username: basicAuth.username, password: value || basicAuth.password } })} />
          </>
        )}
      </div>

      <div className="space-y-4 rounded-lg border border-gray-200 p-4 dark:border-gray-700">
        <label className="space-y-2 text-sm">
          <span className="font-medium">{t('pages.notifications.bodyMode')}</span>
          <select value={config.body.mode} onChange={(event) => {
            const mode = event.target.value as WebhookBodyConfig['mode'];
            if (mode === 'form') {
              setWebhookConfig({ ...config, body: { mode: 'form', fields: [] } });
            } else {
              setWebhookConfig({ ...config, body: { mode: mode === 'json' ? 'json' : 'text', template: config.body.mode === 'form' ? '' : config.body.template } });
            }
          }} className="w-full rounded-lg border border-gray-300 px-3 py-2 dark:border-gray-700 dark:bg-gray-900">
            <option value="json">JSON</option>
            <option value="text">Text</option>
            <option value="form">Form</option>
          </select>
        </label>

        {formBody ? (
          <div className="space-y-3">
            <div className="pt-2">
              <SectionHeader title={t('pages.notifications.formFields')} actionLabel={t('pages.notifications.addField')} onAction={() => setWebhookConfig({ ...config, body: { mode: 'form', fields: [...formBody.fields, { name: '', value: '', sensitive: false }] } })} />
            </div>
            {formBody.fields.length === 0 && <p className="text-sm text-gray-500 dark:text-gray-400">{t('pages.notifications.noFormFields')}</p>}
            {formBody.fields.map((field, index) => (
              <RowEditor key={`form-field-${index}`} onRemove={() => setWebhookConfig({ ...config, body: { mode: 'form', fields: formBody.fields.filter((_, currentIndex: number) => currentIndex !== index) } })}>
                <LabeledInput label={t('common.name')} value={field.name} onChange={(value) => updateFormField(index, { name: value })} />
                <SecretInput label={t('pages.notifications.value')} value={field.value} onChange={(value) => updateFormField(index, { value: value || field.value })} />
                <label className="flex items-center gap-3 rounded-lg border border-gray-200 p-3 text-sm dark:border-gray-700">
                  <Switch id={`body-field-sensitive-${index}`} checked={field.sensitive} onCheckedChange={(checked) => updateFormField(index, { sensitive: checked })} />
                  <span className="font-medium">{t('pages.notifications.sensitive')}</span>
                </label>
              </RowEditor>
            ))}
          </div>
        ) : (
          <LabeledTextArea label={t('pages.notifications.bodyTemplate')} rows={8} value={templateBody?.template || ''} onChange={(value) => setWebhookConfig({ ...config, body: { mode: templateBody?.mode === 'json' ? 'json' : 'text', template: value } })} />
        )}
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <LabeledInput label={t('pages.notifications.timeoutMs')} type="number" value={config.timeoutMs} onChange={(value) => setWebhookConfig({ ...config, timeoutMs: Number(value || '0') })} />
        <LabeledInput label={t('pages.notifications.retryAttempts')} type="number" value={config.retryAttempts} onChange={(value) => setWebhookConfig({ ...config, retryAttempts: Number(value || '0') })} />
        <LabeledInput label={t('pages.notifications.retryDelayMs')} type="number" value={config.retryDelayMs} onChange={(value) => setWebhookConfig({ ...config, retryDelayMs: Number(value || '0') })} />
      </div>

      <label className="flex items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm dark:border-amber-800/60 dark:bg-amber-950/20">
        <Switch id="webhook-allow-insecure-tls" checked={config.allowInsecureTls} onCheckedChange={(checked) => setWebhookConfig({ ...config, allowInsecureTls: checked })} />
        <span className="font-medium">{t('pages.notifications.allowInsecureWebhookTls')}</span>
      </label>
    </div>
  );
}

function SectionHeader({ title, actionLabel, onAction }: { title: string; actionLabel: string; onAction: () => void }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <p className="text-sm font-medium">{title}</p>
      <button
        type="button"
        onClick={onAction}
        className="relative z-10 shrink-0 cursor-pointer rounded-lg border border-gray-300 px-3 py-1 text-xs font-medium hover:bg-gray-50 dark:border-gray-700 dark:hover:bg-gray-800"
      >
        {actionLabel}
      </button>
    </div>
  );
}

function RowEditor({ children, onRemove }: { children: ReactNode; onRemove: () => void }) {
  const { t } = useI18n();

  return (
    <div className="grid gap-3 rounded-lg border border-gray-200 p-3 md:grid-cols-[1fr_1fr_auto_auto] dark:border-gray-700">
      {children}
      <button
        type="button"
        onClick={onRemove}
        className="relative z-10 self-end rounded-lg border border-red-200 px-3 py-2 text-sm font-medium text-red-700 hover:bg-red-50 dark:border-red-900/40 dark:text-red-300 dark:hover:bg-red-950/30"
      >
        {t('common.remove')}
      </button>
    </div>
  );
}

function RuleConfigFields({
  form,
  onChange,
  onSetForm,
}: {
  form: RuleFormState;
  onChange: (key: string, value: string) => void;
  onSetForm: Dispatch<SetStateAction<RuleFormState>>;
}) {
  const { t } = useI18n();
  const { appName } = useBranding();
  const input = (key: string, label: string) => <LabeledInput key={key} label={label} value={form.config[key] || ''} onChange={(value) => onChange(key, value)} />;
  const windowHelp = (key: string) => <p className="text-xs text-gray-500 dark:text-gray-400">{t(key)}</p>;
  if (form.type === 'alert-spike') return (
    <div className="space-y-2">
      <div className="grid gap-4 md:grid-cols-3">
        {input('window_minutes', t('pages.notifications.windowMinutes'))}
        {input('percent_increase', t('pages.notifications.percentIncrease'))}
        {input('minimum_current_alerts', t('pages.notifications.minimumAlerts'))}
      </div>
      {windowHelp('pages.notifications.alertSpikeWindowHelp')}
    </div>
  );
  if (form.type === 'alert-threshold') return (
    <div className="space-y-2">
      <div className="grid gap-4 md:grid-cols-2">
        {input('window_minutes', t('pages.notifications.windowMinutes'))}
        {input('alert_threshold', t('pages.notifications.alertThreshold'))}
      </div>
      {windowHelp('pages.notifications.alertThresholdWindowHelp')}
    </div>
  );
  if (form.type === 'new-alert-decision') {
    const eventType = form.config.event_type || 'both';
    const includesAlerts = eventType !== 'decision';
    const includesDecisions = eventType !== 'alert';
    const setEventTypeEnabled = (type: 'alert' | 'decision', enabled: boolean) => {
      const nextIncludesAlerts = type === 'alert' ? enabled : includesAlerts;
      const nextIncludesDecisions = type === 'decision' ? enabled : includesDecisions;
      if (!nextIncludesAlerts && !nextIncludesDecisions) return;
      onChange(
        'event_type',
        nextIncludesAlerts && nextIncludesDecisions
          ? 'both'
          : nextIncludesAlerts
            ? 'alert'
            : 'decision',
      );
    };

    return (
      <div className="space-y-4">
        <fieldset className="space-y-2 text-sm">
          <legend className="font-medium">{t('pages.notifications.eventType')}</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex items-center gap-3 rounded-lg border border-gray-200 bg-white/60 p-3 dark:border-gray-700 dark:bg-gray-900/50">
              <input
                type="checkbox"
                checked={includesAlerts}
                onChange={(event) => setEventTypeEnabled('alert', event.target.checked)}
              />
              <span>{t('pages.notifications.eventTypes.alerts')}</span>
            </label>
            <label className="flex items-center gap-3 rounded-lg border border-gray-200 bg-white/60 p-3 dark:border-gray-700 dark:bg-gray-900/50">
              <input
                type="checkbox"
                checked={includesDecisions}
                onChange={(event) => setEventTypeEnabled('decision', event.target.checked)}
              />
              <span>{t('pages.notifications.eventTypes.decisions')}</span>
            </label>
          </div>
        </fieldset>
        <div className="space-y-2">
          <div className="grid gap-4 md:grid-cols-2">
            {input('window_minutes', t('pages.notifications.windowMinutes'))}
          </div>
          {windowHelp('pages.notifications.newAlertDecisionWindowHelp')}
        </div>
      </div>
    );
  }
  if (form.type === 'ip-ban') return (
    <div className="space-y-2">
      <div className="grid gap-4 md:grid-cols-2">
        {input('window_minutes', t('pages.notifications.windowMinutes'))}
      </div>
      {windowHelp('pages.notifications.ipBanWindowHelp')}
    </div>
  );
  if (form.type === 'application-update' || form.type === 'crowdsec-update') {
    return (
      <div className="rounded-xl border border-blue-200 bg-blue-50/80 p-4 text-sm text-blue-900 dark:border-blue-900/40 dark:bg-blue-950/20 dark:text-blue-200">
        {t(form.type === 'crowdsec-update' ? 'pages.notifications.crowdsecUpdateHelp' : 'pages.notifications.applicationUpdateHelp', { appName })}
      </div>
    );
  }
  if (form.type === 'lapi-availability') {
    return (
      <div className="space-y-4">
        <div className="grid gap-4 md:grid-cols-2">
          {input('outage_threshold_seconds', t('pages.notifications.outageThresholdSeconds'))}
        </div>
        <label className="flex items-center gap-3 rounded-lg border border-gray-200 p-3 text-sm dark:border-gray-700">
          <Switch
            id="rule-notify-on-recovery"
            checked={form.config.notify_on_recovery === 'true'}
            onCheckedChange={(checked) => onSetForm((current) => ({
              ...current,
              config: {
                ...current.config,
                notify_on_recovery: checked ? 'true' : 'false',
              },
            }))}
          />
          <span className="font-medium">{t('pages.notifications.sendRecoveryNotification')}</span>
        </label>
      </div>
    );
  }
  return <div className="grid gap-4 md:grid-cols-2">{input('max_cve_age_days', t('pages.notifications.maximumCveAgeDays'))}</div>;
}
