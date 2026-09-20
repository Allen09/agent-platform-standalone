import { create } from 'zustand';
import {
  addEdge,
  applyNodeChanges,
  applyEdgeChanges,
  type Node,
  type Edge,
  type NodeChange,
  type EdgeChange,
  type Connection,
} from 'reactflow';
import type { NodeData, NodeType, InputVar } from '@/lib/types';

interface WorkflowState {
  nodes: Node<NodeData>[];
  edges: Edge[];
  selectedNodeId: string | null;
  isRunning: boolean;
  executionLog: string[];
  validationErrors: string[];

  setNodes: (nodes: Node<NodeData>[]) => void;
  setEdges: (edges: Edge[]) => void;
  onNodesChange: (changes: NodeChange[]) => void;
  onEdgesChange: (changes: EdgeChange[]) => void;
  onConnect: (connection: Connection) => void;
  setSelectedNodeId: (id: string | null) => void;
  addNode: (type: NodeType, position: { x: number; y: number }) => void;
  updateNodeData: (id: string, data: Partial<NodeData>) => void;
  deleteNode: (id: string) => void;
  duplicateNode: (id: string) => void;
  renameNode: (id: string, label: string) => void;
  toggleNodeDisabled: (id: string) => void;
  setRunning: (running: boolean) => void;
  addLog: (message: string) => void;
  clearLogs: () => void;
  resetNodeStatuses: () => void;
  setNodeStatus: (id: string, status: NodeData['_status']) => void;
  validateGraph: () => void;
  executeWorkflow: (onLog?: (msg: string) => void) => Promise<boolean>;
}

let nodeIdCounter = 0;

const generateId = (type: string) => {
  nodeIdCounter++;
  return `${type}_${Date.now()}_${nodeIdCounter}`;
};

const defaultNodes: Node<NodeData>[] = [
  {
    id: 'start_1',
    type: 'start',
    position: { x: 100, y: 200 },
    data: {
      label: 'Start',
      input_vars: [
        { name: 'query', type: 'string', required: true, default_value: '' },
      ],
    },
  },
  {
    id: 'llm_1',
    type: 'llm',
    position: { x: 380, y: 200 },
    data: {
      label: 'LLM 节点',
      model_alias: 'default-model',
      prompt: '请回答用户的问题：{{start_1.query}}',
      temperature: 0.7,
    },
  },
  {
    id: 'end_1',
    type: 'end',
    position: { x: 680, y: 200 },
    data: {
      label: 'End',
      output_expr: '{{llm_1.output}}',
    },
  },
];

const defaultEdges: Edge[] = [
  { id: 'e1-2', source: 'start_1', target: 'llm_1' },
  { id: 'e2-3', source: 'llm_1', target: 'end_1' },
];

export const useWorkflowStore = create<WorkflowState>((set, get) => ({
  nodes: defaultNodes,
  edges: defaultEdges,
  selectedNodeId: null,
  isRunning: false,
  executionLog: [],
  validationErrors: [],

  setNodes: (nodes) => set({ nodes }),
  setEdges: (edges) => set({ edges }),

  onNodesChange: (changes) =>
    set({
      nodes: applyNodeChanges(changes, get().nodes),
    }),

  onEdgesChange: (changes) =>
    set({
      edges: applyEdgeChanges(changes, get().edges),
    }),

  onConnect: (connection) =>
    set({
      edges: addEdge({ ...connection, animated: true }, get().edges),
    }),

  setSelectedNodeId: (id) => set({ selectedNodeId: id }),

  addNode: (type, position) => {
    const id = generateId(type);
    const labelMap: Record<NodeType, string> = {
      start: 'Start',
      end: 'End',
      llm: 'LLM 节点',
      tool: 'Tool 节点',
    };
    const newNode: Node<NodeData> = {
      id,
      type,
      position,
      data: {
        label: labelMap[type],
        input_vars: type === 'start' ? [{ name: 'input', type: 'string', required: true }] : undefined,
        model_alias: type === 'llm' ? 'default-model' : undefined,
        prompt: type === 'llm' ? '你是一个有用的助手。' : undefined,
        temperature: type === 'llm' ? 0.7 : undefined,
        output_expr: type === 'end' ? '' : undefined,
      },
    };
    set({ nodes: [...get().nodes, newNode], selectedNodeId: id });
  },

  updateNodeData: (id, data) =>
    set({
      nodes: get().nodes.map((n) =>
        n.id === id ? { ...n, data: { ...n.data, ...data } } : n
      ),
    }),

  deleteNode: (id) => {
    set({
      nodes: get().nodes.filter((n) => n.id !== id),
      edges: get().edges.filter((e) => e.source !== id && e.target !== id),
      selectedNodeId: get().selectedNodeId === id ? null : get().selectedNodeId,
    });
  },

  duplicateNode: (id) => {
    const node = get().nodes.find((n) => n.id === id);
    if (!node) return;
    const newId = generateId(node.type as NodeType);
    const newNode: Node<NodeData> = {
      ...node,
      id: newId,
      position: { x: node.position.x + 40, y: node.position.y + 40 },
      data: { ...node.data, label: `${node.data.label} (副本)` },
    };
    set({ nodes: [...get().nodes, newNode], selectedNodeId: newId });
  },

  renameNode: (id, label) => {
    get().updateNodeData(id, { label });
  },

  toggleNodeDisabled: (id) => {
    const node = get().nodes.find((n) => n.id === id);
    if (node) {
      get().updateNodeData(id, { disabled: !node.data.disabled });
    }
  },

  setRunning: (running) => set({ isRunning: running }),

  addLog: (message) => {
    const timestamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    set({ executionLog: [...get().executionLog, `[${timestamp}] ${message}`] });
  },

  clearLogs: () => set({ executionLog: [] }),

  resetNodeStatuses: () =>
    set({
      nodes: get().nodes.map((n) => ({
        ...n,
        data: { ...n.data, _status: 'idle', _result: undefined },
      })),
    }),

  setNodeStatus: (id, status) =>
    set({
      nodes: get().nodes.map((n) =>
        n.id === id ? { ...n, data: { ...n.data, _status: status } } : n
      ),
    }),

  validateGraph: () => {
    const { nodes, edges } = get();
    const errors: string[] = [];
    const nodeIds = new Set(nodes.map((n) => n.id));

    // 检查节点ID唯一性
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

    // 检查每个非Start节点是否有入边，每个非End节点是否有出边
    const nodesWithIncoming = new Set(edges.map((e) => e.target));
    const nodesWithOutgoing = new Set(edges.map((e) => e.source));

    for (const node of nodes) {
      if (node.type !== 'start' && !nodesWithIncoming.has(node.id)) {
        errors.push(`节点 "${node.data.label}" (${node.id}) 没有入边`);
      }
      if (node.type !== 'end' && !nodesWithOutgoing.has(node.id)) {
        errors.push(`节点 "${node.data.label}" (${node.id}) 没有出边`);
      }
    }

    set({ validationErrors: errors });
  },

  executeWorkflow: async (onLog) => {
    const { nodes, edges, validateGraph } = get();
    validateGraph();

    if (get().validationErrors.length > 0) {
      onLog?.(`校验失败：${get().validationErrors.length} 个错误`);
      return false;
    }

    set({ isRunning: true });
    onLog?.('开始执行工作流...');

    // 简单拓扑排序执行（BFS 从 Start 开始）
    const inDegree: Record<string, number> = {};
    const adjList: Record<string, string[]> = {};
    nodes.forEach((n) => {
      inDegree[n.id] = 0;
      adjList[n.id] = [];
    });
    edges.forEach((e) => {
      if (inDegree[e.target] !== undefined) {
        inDegree[e.target]++;
      }
      if (adjList[e.source]) {
        adjList[e.source].push(e.target);
      }
    });

    const queue: string[] = [];
    nodes.forEach((n) => {
      if (inDegree[n.id] === 0) queue.push(n.id);
    });

    const executionOrder: string[] = [];
    while (queue.length > 0) {
      const id = queue.shift()!;
      executionOrder.push(id);
      for (const next of adjList[id] || []) {
        inDegree[next]--;
        if (inDegree[next] === 0) queue.push(next);
      }
    }

    for (const nodeId of executionOrder) {
      const node = nodes.find((n) => n.id === nodeId);
      if (!node || node.data.disabled) {
        if (node?.data.disabled) onLog?.(`跳过已禁用节点: ${node.data.label}`);
        continue;
      }

      set({
        nodes: get().nodes.map((n) =>
          n.id === nodeId ? { ...n, data: { ...n.data, _status: 'running' } } : n
        ),
      });
      onLog?.(`执行节点: ${node.data.label} (${node.type})`);

      await new Promise((r) => setTimeout(r, 600 + Math.random() * 400));

      const success = Math.random() > 0.1;
      set({
        nodes: get().nodes.map((n) =>
          n.id === nodeId
            ? { ...n, data: { ...n.data, _status: success ? 'success' : 'error' } }
            : n
        ),
      });

      if (!success) {
        onLog?.(`节点 "${node.data.label}" 执行失败`);
        set({ isRunning: false });
        return false;
      }
    }

    onLog?.('工作流执行完成');
    set({ isRunning: false });
    return true;
  },
}));

// Provider 组件
export function WorkflowProvider({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}

export type { InputVar };
