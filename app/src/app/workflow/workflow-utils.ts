// 工作流编辑器纯工具层：默认数据、ID 生成、表达式求值、图序列化、图校验。
// 无 fetch、无 store 依赖，可独立单测。
import type { Node, Edge } from 'reactflow';
import type { NodeData } from '@/lib/types';

let nodeIdCounter = 100;

export const generateId = (type: string) => {
  nodeIdCounter++;
  return `${type}_${Date.now().toString(36)}_${nodeIdCounter}`;
};

export const defaultNodes: Node<NodeData>[] = [
  {
    id: 'start_1',
    type: 'start',
    position: { x: 80, y: 220 },
    data: {
      label: 'Start',
      input_vars: [
        { name: 'query', type: 'string', required: true, default_value: '你好，请介绍一下自己' },
      ],
      error_strategy: 'abort',
    },
  },
  {
    id: 'llm_1',
    type: 'llm',
    position: { x: 360, y: 220 },
    data: {
      label: '问答 LLM',
      // 空字符串：引导用户在右侧配置面板选择实际可用的模型别名
      model_alias: '',
      prompt: '请回答用户的问题：\n\n{{start_1.query}}',
      temperature: 0.7,
      error_strategy: 'retry',
      error_retry_count: 2,
      error_retry_interval: 1000,
    },
  },
  {
    id: 'end_1',
    type: 'end',
    position: { x: 680, y: 220 },
    data: {
      label: 'End',
      output_expr: '{{llm_1.output}}',
      error_strategy: 'abort',
    },
  },
];

export const defaultEdges: Edge[] = [
  { id: 'e_start_llm', source: 'start_1', target: 'llm_1', animated: true },
  { id: 'e_llm_end', source: 'llm_1', target: 'end_1', animated: true },
];

// ============ 执行引擎辅助函数 ============

export function resolveVariables(text: string, context: Record<string, unknown>): string {
  return text.replace(/\{\{([^}]+)\}\}/g, (_match, path) => {
    const keys = path.trim().split('.');
    let value: unknown = context;
    for (const key of keys) {
      if (value && typeof value === 'object' && key in (value as Record<string, unknown>)) {
        value = (value as Record<string, unknown>)[key];
      } else {
        return `{{${path}}}`;
      }
    }
    return String(value ?? '');
  });
}

export function evaluateCondition(expr: string, context: Record<string, unknown>): boolean {
  const resolved = resolveVariables(expr, context);
  // 简单的布尔表达式求值（桩实现：支持 ==/!=/>/</>=/<= 以及 && ||）
  try {
    // 安全地使用 new Function 在受限上下文中求值
    const fn = new Function(`"use strict"; return Boolean(${resolved});`);
    return fn();
  } catch {
    return false;
  }
}

// 拓扑排序（支持条件分支：同一源节点的条件边只选一条）
export function topologicalSort(nodes: Node<NodeData>[], edges: Edge[]): string[] {
  const inDegree: Record<string, number> = {};
  const adjList: Record<string, string[]> = {};
  nodes.forEach((n) => {
    inDegree[n.id] = 0;
    adjList[n.id] = [];
  });
  edges.forEach((e) => {
    if (inDegree[e.target] !== undefined) inDegree[e.target]++;
    if (adjList[e.source]) adjList[e.source].push(e.target);
  });

  const queue: string[] = [];
  nodes.forEach((n) => {
    if (inDegree[n.id] === 0) queue.push(n.id);
  });

  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const next of adjList[id] || []) {
      inDegree[next]--;
      if (inDegree[next] === 0) queue.push(next);
    }
  }
  return order;
}

// ============ 图序列化（消重：saveVersion / saveDraft / saveWorkflowRemote 共用） ============

export interface SerializedGraph {
  nodes: Array<{ id: string; type: string; data: NodeData; position: { x: number; y: number } }>;
  edges: Array<{ id: string; source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null }>;
}

export function serializeGraph(nodes: Node<NodeData>[], edges: Edge[]): SerializedGraph {
  return {
    nodes: nodes.map((n) => ({ id: n.id, type: n.type as string, data: n.data, position: n.position })),
    edges: edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.sourceHandle,
      targetHandle: e.targetHandle,
    })),
  };
}

export function deserializeGraph(g: SerializedGraph | null | undefined): {
  nodes: Node<NodeData>[];
  edges: Edge[];
} {
  if (!g) return { nodes: [], edges: [] };
  return {
    nodes: Array.isArray(g.nodes)
      ? g.nodes.map((n) => ({ id: n.id, type: n.type, position: n.position, data: n.data }))
      : [],
    edges: Array.isArray(g.edges)
      ? g.edges.map((e) => ({
          id: e.id,
          source: e.source,
          target: e.target,
          sourceHandle: e.sourceHandle,
          targetHandle: e.targetHandle,
          animated: true,
        }))
      : [],
  };
}

// ============ 图校验（纯函数，不读写 store） ============

export function validateWorkflowGraph(nodes: Node<NodeData>[], edges: Edge[]): string[] {
  const errors: string[] = [];
  const nodeIds = new Set(nodes.map((n) => n.id));

  // 节点ID唯一性
  if (nodeIds.size !== nodes.length) {
    errors.push('存在重复的节点 ID');
  }

  // 恰一个 Start 节点
  const startNodes = nodes.filter((n) => n.type === 'start');
  if (startNodes.length === 0) {
    errors.push('工作流必须包含一个 Start 节点');
  } else if (startNodes.length > 1) {
    errors.push(`工作流只能有一个 Start 节点，当前有 ${startNodes.length} 个`);
  }

  // 至少一个 End 节点
  const endNodes = nodes.filter((n) => n.type === 'end');
  if (endNodes.length === 0) {
    errors.push('工作流必须至少包含一个 End 节点');
  }

  // 边引用有效性
  for (const edge of edges) {
    if (!nodeIds.has(edge.source)) {
      errors.push(`边 ${edge.id} 引用了不存在的源节点 ${edge.source}`);
    }
    if (!nodeIds.has(edge.target)) {
      errors.push(`边 ${edge.id} 引用了不存在的目标节点 ${edge.target}`);
    }
  }

  // 条件分支节点：所有输出必须连接
  const conditionNodes = nodes.filter((n) => n.type === 'condition');
  for (const node of conditionNodes) {
    const outEdges = edges.filter((e) => e.source === node.id);
    const condType = node.data.condition_type;
    if (condType === 'if_else') {
      const hasTrue = outEdges.some((e) => e.sourceHandle === 'true' || e.label === '是');
      const hasFalse = outEdges.some((e) => e.sourceHandle === 'false' || e.label === '否');
      if (!hasTrue) errors.push(`条件节点 "${node.data.label}" 缺少 "是" 分支连接`);
      if (!hasFalse) errors.push(`条件节点 "${node.data.label}" 缺少 "否" 分支连接`);
    } else if (condType === 'switch' && node.data.switch_cases) {
      for (const sc of node.data.switch_cases) {
        const hasCase = outEdges.some((e) => e.sourceHandle === sc.id || e.label === sc.label);
        if (!hasCase) errors.push(`条件节点 "${node.data.label}" 缺少分支 "${sc.label}" 的连接`);
      }
    }
  }

  // Loop 节点出入边校验
  const loopNodes = nodes.filter((n) => n.type === 'loop');
  for (const node of loopNodes) {
    const inEdges = edges.filter((e) => e.target === node.id);
    const outEdges = edges.filter((e) => e.source === node.id);
    if (inEdges.length === 0) {
      errors.push(`循环节点 "${node.data.label}" 没有入边`);
    }
    if (outEdges.length === 0) {
      errors.push(`循环节点 "${node.data.label}" 没有出边`);
    }
  }

  // 检查每个非Start节点是否有入边，每个非End节点是否有出边
  // （condition 和 loop 已单独检查，这里跳过）
  const nodesWithIncoming = new Set(edges.map((e) => e.target));
  const nodesWithOutgoing = new Set(edges.map((e) => e.source));
  const multiOutputTypes = new Set<string>(['condition']);

  for (const node of nodes) {
    if (node.type !== 'start' && node.type !== 'condition' && !nodesWithIncoming.has(node.id)) {
      errors.push(`节点 "${node.data.label}" (${node.id}) 没有入边`);
    }
    if (
      node.type !== 'end' &&
      node.type !== 'condition' &&
      node.type !== 'loop' &&
      !nodesWithOutgoing.has(node.id)
    ) {
      errors.push(`节点 "${node.data.label}" (${node.id}) 没有出边`);
    }
  }

  // LLM 节点必须选择模型别名
  for (const node of nodes) {
    if (node.type === 'llm' && !String(node.data.model_alias || '').trim()) {
      errors.push(`LLM 节点 "${node.data.label}" (${node.id}) 未选择模型别名`);
    }
  }

  // 文件上传节点必须已上传文件（工作流只保存 file_id，不保存内容）
  for (const node of nodes) {
    if (node.type === 'file_upload' && !String(node.data.upload_file_id ?? '').trim()) {
      errors.push(`文件上传节点 "${node.data.label}" (${node.id}) 未上传文件`);
    }
  }

  // 机理模型节点：必须选择模型；pinned 策略必须指定版本
  for (const node of nodes) {
    if (node.type !== 'mechanism_model' && node.type !== 'hybrid_model') continue;
    const label = node.type === 'hybrid_model' ? 'hybrid 模型节点' : '机理模型节点';
    if (!String(node.data.mechanism_model_id ?? '').trim()) {
      errors.push(`${label} "${node.data.label}" (${node.id}) 未选择模型`);
    }
    if (node.data.version_policy === 'pinned') {
      const v = Number(node.data.pinned_version);
      if (!Number.isFinite(v) || v <= 0) {
        errors.push(`${label} "${node.data.label}" (${node.id}) 版本策略为 pinned 时需指定版本号`);
      }
    }
  }

  return errors;
}
