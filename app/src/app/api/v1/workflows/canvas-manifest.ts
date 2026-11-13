import { admitScenario } from '@/kernel';
import type {
  CapabilityName,
  ManifestFlow,
  ManifestPolicy,
  ManifestStateTransition,
  ManifestStep,
  ManifestTool,
  ScenarioManifest,
} from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';
import { sha256, stableStringify } from '@/kernel/util';
import {
  CANVAS_SCENARIO_KEY,
  CANVAS_SCENARIO_VERSION,
  CANVAS_TABLE,
  buildCanvasPack,
} from '@/scenarios/canvas';
import type { GraphData, GraphNode } from './workflow-graph';

/** 图上的内核扩展（可选）：把「可映射的部分」声明出来，未声明的节点按画布节点处理 */
export interface CanvasKernelExtension {
  /** 启动闸门（策略闸门对画布同样生效） */
  gate?: { policy: string; version: number; on_reject?: string };
  policies?: ManifestPolicy[];
  tools?: ManifestTool[];
  flows?: ManifestFlow[];
  states?: string[];
  initial_state?: string;
  terminal_states?: string[];
  transitions?: ManifestStateTransition[];
  approval_handler?: string;
  human?: {
    assignee?: string;
    timeout_seconds?: number;
    on_timeout?: 'approve' | 'reject' | 'escalate';
  };
  /** 额外声明需要存在的场景表（必须符合 scn_canvas_workflow_ 前缀） */
  tables?: string[];
  capabilities?: CapabilityName[];
}

export interface CanvasExportIssue {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface CanvasExport {
  manifest: ScenarioManifest;
  checksum: string;
  issues: CanvasExportIssue[];
  canvas: {
    workflow_id: string;
    node_count: number;
    edge_count: number;
    human_nodes: string[];
    tool_nodes: Array<Record<string, unknown>>;
  };
}

const DEFAULT_STATES = ['draft', 'running', 'waiting_human', 'completed', 'failed', 'cancelled'];
const DEFAULT_TERMINALS = ['completed', 'failed', 'cancelled'];
const BASE_CAPABILITIES: CapabilityName[] = ['instances', 'identity', 'authz', 'audit', 'trace'];
const DEFAULT_GATE = { policy: 'canvas.gate', version: 1 } as const;
const DEFAULT_GATE_POLICY: ManifestPolicy = {
  key: 'canvas.gate',
  version: 1,
  rules: [],
  default: 'pass',
  safety_level: 'low',
};

function nodeKind(node: GraphNode): string {
  return String(node.data?.type ?? node.type ?? '');
}

function kernelExtension(graph: GraphData): CanvasKernelExtension {
  const raw = (graph as unknown as { kernel?: CanvasKernelExtension }).kernel;
  return raw && typeof raw === 'object' ? raw : {};
}

/**
 * 图 → 场景 manifest（纯函数）。
 *
 * 映射规则：
 *   - 整张图 = 一个形态 A 步骤（图由内核 flow 调度，执行不再走旧工作流引擎）；
 *   - 图里出现 human 节点 → 追加形态 E 审批步，并把它绑定到 A 步骤；
 *   - graph.kernel.tools / policies / gate / transitions 视为「已声明可映射」的部分原样带入；
 *   - 未在内核扩展里声明的节点（LLM/工具/代码等）仍由图执行器执行，但不进入 manifest 契约。
 */
export function buildCanvasManifest(input: {
  workflowId: string;
  name: string;
  graph: GraphData;
}): { manifest: ScenarioManifest; canvas: CanvasExport['canvas'] } {
  const { workflowId, name, graph } = input;
  const ext = kernelExtension(graph);

  const humanNodes = graph.nodes.filter((node) => nodeKind(node) === 'human');
  const toolNodes = graph.nodes.filter((node) => nodeKind(node) === 'tool');

  const shapes: ManifestStep[] = [
    {
      id: 'graph',
      type: 'A',
      workflow_id: workflowId,
      description: name || workflowId,
    },
  ];

  let timeoutSeconds: number | undefined;
  if (humanNodes.length > 0) {
    const first = humanNodes[0].data as Record<string, unknown>;
    const assignee = String(first.assignee ?? ext.human?.assignee ?? 'org_manager');
    const rawTimeout = Number(first.timeout_seconds ?? ext.human?.timeout_seconds ?? 0);
    const onTimeout = (first.on_timeout ?? ext.human?.on_timeout ?? 'reject') as
      | 'approve'
      | 'reject'
      | 'escalate';
    timeoutSeconds = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : undefined;

    shapes.push({
      id: 'human_gate',
      type: 'E',
      assignee,
      timeout_seconds: timeoutSeconds,
      on_timeout: onTimeout,
      description: '画布内人工节点（由内核形态 E 承接）',
    });
    shapes[0].approval_step = 'human_gate';
    shapes[0].assignee = assignee;
    shapes[0].timeout_seconds = timeoutSeconds;
    shapes[0].on_timeout = onTimeout;
  }

  const capabilities = new Set<CapabilityName>(BASE_CAPABILITIES);
  if (humanNodes.length > 0) {
    capabilities.add('approval');
    if (timeoutSeconds) capabilities.add('jobs');
  }
  if ((ext.tools ?? []).length > 0) capabilities.add('tools');
  for (const cap of ext.capabilities ?? []) capabilities.add(cap);

  const tools = ext.tools ?? [];
  // 工具声明的动作并入权限白名单（写/破坏性按 write，其余按 read）
  const extraActions = tools
    .filter((tool) => tool.action)
    .map((tool) => ({
      name: tool.action as string,
      mode:
        tool.side_effect === 'write' || tool.side_effect === 'destructive' || tool.mode === 'write'
          ? ('write' as const)
          : ('read' as const),
    }));

  const flows: ManifestFlow[] =
    ext.flows && ext.flows.length > 0
      ? ext.flows
      : [{ key: 'default', default: true, steps: [{ step: 'graph' }] }];

  const manifest: ScenarioManifest = {
    key: CANVAS_SCENARIO_KEY,
    version: CANVAS_SCENARIO_VERSION,
    kernel_api: '>=1.0.0 <2.0.0',
    primary_shape: 'A',
    entry: 'canvas_entry',
    approval_handler: ext.approval_handler,
    gate: ext.gate ?? DEFAULT_GATE,
    shapes,
    flows,
    capabilities: Array.from(capabilities),
    permissions: {
      resource_types: ['canvas_workflow'],
      actions: [
        { name: 'canvas.run', mode: 'write' },
        { name: 'canvas.read', mode: 'read' },
        ...extraActions,
      ],
      org_scope: false,
    },
    policies: (() => {
      const declared = [...(ext.policies ?? [])];
      if (!declared.some((p) => p.key === DEFAULT_GATE_POLICY.key)) declared.push(DEFAULT_GATE_POLICY);
      return declared;
    })(),
    tools,
    quotas: [],
    audit_events: [
      { category: 'created', action: 'canvas.run.created' },
      { category: 'state_changed', action: 'canvas.run.state_changed' },
      { category: 'denied', action: 'canvas.run.denied' },
      { category: 'decision', action: 'canvas.run.decision' },
    ],
    states: ext.states ?? DEFAULT_STATES,
    initial_state: ext.initial_state ?? 'draft',
    terminal_states: ext.terminal_states ?? DEFAULT_TERMINALS,
    transitions: ext.transitions,
    tables: Array.from(new Set([CANVAS_TABLE, ...(ext.tables ?? [])])),
    metrics: [],
  };

  return {
    manifest,
    canvas: {
      workflow_id: workflowId,
      node_count: graph.nodes.length,
      edge_count: graph.edges.length,
      human_nodes: humanNodes.map((node) => node.id),
      tool_nodes: toolNodes.map((node) => ({
        node_id: node.id,
        tool_id: node.data?.tool_id ?? null,
        kernel: (node.data as Record<string, unknown> | undefined)?.kernel_tool ?? null,
      })),
    },
  };
}

/**
 * 导出 + 准入校验（画布保存/运行共用）。
 *
 * 用内核现有的 `admitScenario` 做只校验不落库的 dry-run：
 * 形态、流程组合、能力、策略绑定、工具护栏、状态机、表存在性、动作冲突全部生效；
 * 不通过时返回具体 code/message/details，不静默失败。
 */
export async function exportCanvasManifest(input: {
  workflowId: string;
  name: string;
  graph: GraphData;
}): Promise<CanvasExport> {
  const { manifest, canvas } = buildCanvasManifest(input);
  const checksum = sha256(stableStringify(manifest));
  const issues: CanvasExportIssue[] = [];

  try {
    await admitScenario(buildCanvasPack(manifest), { dryRun: true, enforcePolicy: true });
  } catch (err) {
    if (err instanceof KernelError) {
      issues.push({ code: err.code, message: err.message, details: err.details });
    } else {
      issues.push({
        code: 'EXPORT_VALIDATION_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { manifest, checksum, issues, canvas };
}
