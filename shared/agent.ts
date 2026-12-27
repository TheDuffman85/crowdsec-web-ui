export type AgentRuleKind = 'scenario' | 'parser' | 'postoverflow' | 'acquisition';
export type AgentHubItemType = 'collections' | 'scenarios' | 'parsers' | 'postoverflows';

export interface AgentNodeSummary {
  instanceId: string;
  instanceName: string;
  url: string;
  enabled: boolean;
  hasToken: boolean;
}

export interface AgentBouncerInfo {
  name?: string;
  ip_address?: string;
  valid?: boolean;
  last_pull?: string;
  type?: string;
  version?: string;
}

export interface AgentMachineInfo {
  machineId?: string;
  ipAddress?: string;
  isValidated?: boolean;
  last_heartbeat?: string;
  version?: string;
}

export interface AgentNodeStatus {
  instanceId: string;
  instanceName: string;
  configured: boolean;
  enabled: boolean;
  online: boolean;
  latencyMs?: number;
  error?: string;
  hostname?: string;
  agent_version?: string;
  agent_commit?: string;
  os?: string;
  arch?: string;
  uptime_seconds?: number;
  crowdsec_version?: string;
  services?: {
    crowdsec?: string;
    'crowdsec-firewall-bouncer'?: string;
  };
  bouncers?: AgentBouncerInfo[];
  machines?: AgentMachineInfo[];
}

export interface AgentHubItem {
  name: string;
  status?: string;
  version?: string;
  local_version?: string;
  description?: string;
  author?: string;
}

export interface AgentHubResponse {
  collections?: AgentHubItem[];
  scenarios?: AgentHubItem[];
  parsers?: AgentHubItem[];
  postoverflows?: AgentHubItem[];
}

export interface AgentRuleFile {
  kind: AgentRuleKind;
  filename: string;
  path: string;
  content: string;
  updated_at: string;
}

export interface AgentSnapshotMeta {
  id: string;
  kind: AgentRuleKind;
  filename: string;
  existed: boolean;
  created_at: string;
}

export interface FleetRuleRolloutResult {
  instanceId: string;
  instanceName: string;
  ok: boolean;
  dry_run?: boolean;
  filename?: string;
  snapshot_id?: string;
  output?: string;
  error?: string;
  detail?: string;
}

export interface AgentAuditRecommendation {
  type: AgentHubItemType;
  name: string;
  reason: string;
  severity: 'high' | 'medium' | 'low';
  installed: boolean;
  detected: string;
}

export interface AgentAuditReport {
  hostname: string;
  detected_services: string[];
  detected_docker: string[];
  listening_ports: string[];
  installed_count: number;
  missing_count: number;
  recommendations: AgentAuditRecommendation[];
}
