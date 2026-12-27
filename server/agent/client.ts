import type {
  AgentAuditReport,
  AgentHubItemType,
  AgentHubResponse,
  AgentRuleFile,
  AgentRuleKind,
  AgentSnapshotMeta,
} from '../../shared/agent';
import type { StoredAgentNode } from './store';

export class AgentRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly detail?: string,
  ) {
    super(message);
  }
}

async function requestAgent<T>(
  node: StoredAgentNode,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 30_000,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${node.url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${node.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const msg = typeof parsed?.error === 'string'
        ? parsed.error
        : `Agent returned HTTP ${response.status}`;
      const detail = typeof parsed?.detail === 'string' ? parsed.detail : undefined;
      throw new AgentRequestError(msg, response.status, detail);
    }
    return (parsed ?? {}) as T;
  } catch (error) {
    if (error instanceof AgentRequestError) throw error;
    if (error instanceof Error && error.name === 'AbortError') {
      throw new AgentRequestError('Agent request timed out', 504);
    }
    throw new AgentRequestError(
      error instanceof Error ? error.message : 'Failed to reach node agent',
      502,
    );
  } finally {
    clearTimeout(timer);
  }
}

export const agentClient = {
  getStatus: (node: StoredAgentNode) =>
    requestAgent<Record<string, unknown>>(node, 'GET', '/api/v1/status', undefined, 15_000),

  getAudit: (node: StoredAgentNode) =>
    requestAgent<AgentAuditReport>(node, 'GET', '/api/v1/audit', undefined, 30_000),

  getHub: (node: StoredAgentNode, includeAll = false) =>
    requestAgent<AgentHubResponse>(node, 'GET', includeAll ? '/api/v1/hub?all=true' : '/api/v1/hub', undefined, 30_000),

  hubUpdate: (node: StoredAgentNode) =>
    requestAgent<{ ok: boolean; output: string }>(node, 'POST', '/api/v1/hub/update', undefined, 60_000),

  hubUpgrade: (node: StoredAgentNode) =>
    requestAgent<{ ok: boolean; output: string }>(node, 'POST', '/api/v1/hub/upgrade', undefined, 90_000),

  hubInstall: (node: StoredAgentNode, type: AgentHubItemType, name: string) =>
    requestAgent<{ ok: boolean; output: string }>(node, 'POST', '/api/v1/hub/install', { type, name }, 90_000),

  hubRemove: (node: StoredAgentNode, type: AgentHubItemType, name: string) =>
    requestAgent<{ ok: boolean; output: string }>(node, 'POST', '/api/v1/hub/remove', { type, name }, 60_000),

  listRules: (node: StoredAgentNode) =>
    requestAgent<{ rules: AgentRuleFile[] }>(node, 'GET', '/api/v1/rules', undefined, 15_000),

  putRule: (
    node: StoredAgentNode,
    payload: { kind: AgentRuleKind; filename: string; content: string; dry_run?: boolean },
  ) =>
    requestAgent<{ ok: boolean; dry_run?: boolean; filename: string; snapshot_id?: string; output?: string }>(
      node,
      'PUT',
      '/api/v1/rules',
      payload,
      30_000,
    ),

  deleteRule: (node: StoredAgentNode, payload: { kind: AgentRuleKind; filename: string }) =>
    requestAgent<{ ok: boolean; filename: string; snapshot_id?: string }>(
      node,
      'DELETE',
      '/api/v1/rules',
      payload,
      30_000,
    ),

  getProfiles: (node: StoredAgentNode) =>
    requestAgent<{ path: string; content: string; updated_at: string }>(node, 'GET', '/api/v1/profiles', undefined, 15_000),

  putProfiles: (node: StoredAgentNode, payload: { content: string; dry_run?: boolean }) =>
    requestAgent<{ ok: boolean; dry_run?: boolean; path?: string; snapshot_id?: string; output?: string }>(
      node,
      'PUT',
      '/api/v1/profiles',
      payload,
      30_000,
    ),

  listSnapshots: (node: StoredAgentNode) =>
    requestAgent<{ snapshots: AgentSnapshotMeta[] }>(node, 'GET', '/api/v1/snapshots', undefined, 15_000),

  restoreSnapshot: (node: StoredAgentNode, snapshotId: string) =>
    requestAgent<{ ok: boolean; restored: string; filename: string }>(
      node,
      'POST',
      `/api/v1/snapshots/${encodeURIComponent(snapshotId)}/restore`,
      undefined,
      30_000,
    ),

  reloadService: (node: StoredAgentNode) =>
    requestAgent<{ ok: boolean; output?: string }>(node, 'POST', '/api/v1/service/reload', undefined, 30_000),

  selfUpdate: (node: StoredAgentNode) =>
    requestAgent<{ updated: boolean; current_sha: string; remote_sha: string; restarting: boolean; message: string }>(
      node,
      'POST',
      '/api/v1/self-update',
      undefined,
      90_000,
    ),
};
