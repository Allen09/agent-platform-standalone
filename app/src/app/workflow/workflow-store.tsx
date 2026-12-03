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
import type {
  NodeData,
  NodeType,
  InputVar,
  SwitchCase,
  WorkflowVersion,
  ExecutionRecord,
  ExecutionEvent,
  Checkpoint,
  VersionDiff,
} from '@/lib/types';
import {
  generateId,
  defaultNodes,
  defaultEdges,
  resolveVariables,
  evaluateCondition,
  topologicalSort,
  serializeGraph,
  deserializeGraph,
  validateWorkflowGraph,
} from './workflow-utils';
import {
  saveWorkflowRemote as apiSaveWorkflowRemote,
  fetchWorkflow,
  fetchWorkflowVersions,
  saveWorkflowVersion,
  rollbackWorkflowVersion,
  compareWorkflowVersions,
  fetchWorkflowVersion,
  saveDraft as apiSaveDraft,
  fetchWorkflowRuns,
  fetchRunDetail,
  fetchWorkflowList,
  createWorkflow as apiCreateWorkflow,
  renameWorkflow as apiRenameWorkflow,
  deleteWorkflow as apiDeleteWorkflow,
} from './workflow-api';

interface WorkflowState {
  // 画布状态
  nodes: Node<NodeData>[];
  edges: Edge[];
  selectedNodeId: string | null;
  isRunning: boolean;
  executionLog: string[];
  validationErrors: string[];

  // Phase 2: 执行状态
  currentRunId: string | null;
  isSuspended: boolean;
  streamingContent: Record<string, string>; // nodeId -> streaming text

  // Phase 2: 版本管理
  versions: WorkflowVersion[];
  currentVersion: number; // 当前正式版本号，0 表示未保存过
  draftVersion: WorkflowVersion | null;
  viewingVersionId: string | null; // 正在查看的历史版本 id（只读预览）
  versionPanelOpen: boolean;
  diffFromId: string | null;
  diffToId: string | null;
  diffResult: VersionDiff | null;
  draftStatus: 'saved' | 'saving' | 'unsaved' | 'idle'; // 草稿状态

  // Phase 2: 执行历史
  executionHistory: ExecutionRecord[];
  selectedExecutionId: string | null;

  // Phase 2: 检查点
  checkpoints: Checkpoint[];

  // Phase 2: 人工审批
  waitingHumanNodeId: string | null;
  waitingHumanPrompt: string;
  waitingHumanMode: 'approve_reject' | 'approve_modify';
  waitingHumanModifySchema: string[];

  // 基础操作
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

  // 执行相关
  setRunning: (running: boolean) => void;
  addLog: (message: string) => void;
  clearLogs: () => void;
  resetNodeStatuses: () => void;
  setNodeStatus: (id: string, status: NodeData['_status'], iteration?: number) => void;
  setNodeResult: (id: string, result: unknown, durationMs?: number, iteration?: number) => void;
  setNodeError: (id: string, error: string, iteration?: number) => void;
  appendStreamingOutput: (nodeId: string, chunk: string, iteration?: number) => void;
  handleExecutionEvent: (event: ExecutionEvent) => void;

  // 校验
  validateGraph: () => string[];

  // 执行引擎（模拟）
  executeWorkflow: (inputs?: Record<string, unknown>) => Promise<boolean>;
  resumeFromCheckpoint: (checkpointId: string, decision?: Record<string, unknown>) => Promise<boolean>;

  // 版本管理
  saveVersion: (summary: string) => Promise<boolean>;
  rollbackToVersion: (versionId: string, summary?: string) => Promise<boolean>;
  compareVersions: (fromId: string, toId: string) => Promise<VersionDiff | null>;
  loadVersions: () => Promise<boolean>;
  viewVersion: (versionId: string | null) => Promise<boolean>; // null=回到可编辑
  setVersionPanelOpen: (open: boolean) => void;
  setDiffPair: (fromId: string | null, toId: string | null) => void;
  saveDraft: (debounced?: boolean) => Promise<void>; // 保存草稿

  // 执行历史
  loadExecutionHistory: () => void;
  replayExecution: (executionId: string) => void;

  // 真实后端
  workflowId: string;
  workflowName: string;
  runDetail: {
    status: string;
    run_id?: string;
    trigger_input?: Record<string, unknown>;
    final_output?: unknown;
    duration_ms?: number;
    error_message?: string;
    finished_at?: string;
    waiting_node_id?: string;
    node_runs?: { node_id: string; node_type: string; status: string; input?: unknown; output?: unknown; error?: string; duration_ms?: number }[];
  } | null;
  finalOutput: unknown | undefined;
  saveWorkflowRemote: () => Promise<boolean>;
  loadWorkflowRemote: () => Promise<boolean>;
  runWorkflowRemote: (inputs: Record<string, unknown>) => Promise<boolean>;
  loadRunsRemote: () => Promise<void>;
  loadRunDetail: (runId: string) => Promise<boolean>;

  // 工作流列表管理（新建/切换/重命名/删除）
  workflowList: Array<{ id: string; name: string; description: string; owner_id?: string | null; updated_at: string }>;
  loadWorkflowList: () => Promise<void>;
  createWorkflow: (name: string, description?: string) => Promise<string | null>;
  switchWorkflow: (id: string) => Promise<boolean>;
  renameWorkflow: (name: string, description?: string) => Promise<boolean>;
  deleteWorkflow: (id: string) => Promise<boolean>;
}

let draftDebounceTimer: ReturnType<typeof setTimeout> | null = null;

// 默认画布数据 / 纯工具函数已移至 ./workflow-utils.ts

export const useWorkflowStore = create<WorkflowState>((set, get) => ({
  nodes: defaultNodes,
  edges: defaultEdges,
  selectedNodeId: null,
  isRunning: false,
  executionLog: [],
  validationErrors: [],
  currentRunId: null,
  isSuspended: false,
  streamingContent: {},
  versions: [],
  currentVersion: 0,
  draftVersion: null,
  viewingVersionId: null,
  versionPanelOpen: false,
  diffFromId: null,
  diffToId: null,
  diffResult: null,
  draftStatus: 'idle',
  executionHistory: [],
  selectedExecutionId: null,
  checkpoints: [],

  // Phase 2: 人工审批
  waitingHumanNodeId: null,
  waitingHumanPrompt: '',
  waitingHumanMode: 'approve_reject' as const,
  waitingHumanModifySchema: [],

  // ============ 基础操作 ============

  setNodes: (nodes) => set({ nodes }),
  setEdges: (edges) => set({ edges }),

  onNodesChange: (changes) =>
    set({ nodes: applyNodeChanges(changes, get().nodes) }),

  onEdgesChange: (changes) =>
    set({ edges: applyEdgeChanges(changes, get().edges) }),

  onConnect: (connection) => {
    const sourceNode = get().nodes.find((n) => n.id === connection.source);
    const newEdge: Edge = {
      id: `e_${Date.now()}`,
      source: connection.source || '',
      target: connection.target || '',
      sourceHandle: connection.sourceHandle || undefined,
      targetHandle: connection.targetHandle || undefined,
      animated: true,
    };
    // 如果源节点是 condition 类型，设置 condition label
    if (sourceNode?.type === 'condition') {
      const sourceHandle = connection.sourceHandle;
      newEdge.sourceHandle = sourceHandle;
      newEdge.label = sourceHandle === 'true' ? '是' : sourceHandle === 'false' ? '否' : sourceHandle;
    }
    set({ edges: addEdge(newEdge, get().edges) });
  },

  setSelectedNodeId: (id) => set({ selectedNodeId: id }),

  addNode: (type, position) => {
    const id = generateId(type);
    const labelMap: Record<NodeType, string> = {
      start: 'Start',
      end: 'End',
      llm: 'LLM 节点',
      tool: 'Tool 节点',
      skill: 'Skill 节点',
      condition: '条件分支',
      loop: '循环控制',
      human: '人工审批',
      code: '代码节点',
      subgraph: '子图',
      parallel: '并行分支',
      join: '汇聚 Join',
      agent_call: '调用 Agent',
      blackboard: '共享黑板',
      file_parse: '文件解析',
      file_upload: '文件上传',
      mechanism_model: '机理模型',
      hybrid_model: 'Hybrid 组合',
    };

    const baseData: Partial<NodeData> = {
      error_strategy: 'abort',
    };

    const typeData: Partial<NodeData> = {};

    switch (type) {
      case 'start':
        typeData.input_vars = [{ name: 'input', type: 'string', required: true, default_value: '' }];
        break;
      case 'end':
        typeData.output_expr = '';
        break;
      case 'llm':
        // 新建 LLM 节点不预置 alias，交给用户在右侧面板从平台别名列表里选
        typeData.model_alias = '';
        typeData.prompt = '你是一个有用的助手。';
        typeData.temperature = 0.7;
        break;
      case 'tool':
        typeData.tool_id = '';
        typeData.param_mapping = {};
        break;
      case 'skill':
        typeData.skill_id = '';
        typeData.skill_priority = 10;
        typeData.skill_inject_position = 'prefix';
        break;
      case 'condition':
        typeData.condition_type = 'if_else';
        typeData.condition_expression = '{{input}} == "yes"';
        typeData.switch_cases = [
          { id: 'case_1', label: '情况 A', value: 'a' },
          { id: 'case_2', label: '情况 B', value: 'b' },
        ];
        break;
      case 'loop':
        typeData.loop_type = 'count';
        typeData.loop_count = 3;
        typeData.loop_condition = '';
        typeData.loop_break_condition = '';
        break;
      case 'human':
        typeData.approval_prompt = '请确认是否继续执行？';
        typeData.approval_mode = 'approve_reject';
        typeData.modify_schema = [];
        typeData.on_reject = 'abort';
        typeData.fallback_value = '';
        typeData.timeout_seconds = 3600;
        typeData.timeout_action = 'reject';
        break;
      case 'code':
        typeData.code_language = 'javascript';
        typeData.code_content =
          '// stdin: {"context": {...}, "inputs": {...}}\n' +
          '// stdout 必须输出单个 JSON 对象（成为节点输出）\n' +
          "let raw = '';\n" +
          'for await (const chunk of process.stdin) raw += chunk;\n' +
          'const payload = JSON.parse(raw);\n' +
          'process.stdout.write(JSON.stringify({ echo: payload.inputs }));';
        break;
      case 'subgraph':
        typeData.subgraph_collapsed = false;
        typeData.subgraph_nodes = [];
        typeData.subgraph_edges = [];
        break;
      case 'parallel':
        typeData.concurrency_policy = 'wait_all';
        typeData.wait_n_count = 1;
        typeData.branches = [
          { id: 'branch_1', index: 0, headId: '' },
          { id: 'branch_2', index: 1, headId: '' },
        ];
        typeData.join_for = '';
        break;
      case 'join':
        typeData.join_policy = 'wait_all';
        typeData.wait_type = 'wait_all';
        typeData.min_count = 1;
        typeData.on_multiple_errors = 'fail_run';
        break;
      case 'agent_call':
        typeData.agent_id = '';
        typeData.input_mapping = {};
        typeData.output_mapping = {};
        typeData.share_blackboard = true;
        typeData.error_strategy = 'abort';
        typeData.agent_fallback_value = '';
        break;
      case 'blackboard':
        typeData.action = 'set';
        typeData.blackboard_key = '';
        typeData.value_expr = '';
        typeData.default_value = null;
        break;
      case 'file_upload':
        typeData.upload_file_id = '';
        break;
    }

    const newNode: Node<NodeData> = {
      id,
      type,
      position,
      data: { label: labelMap[type], ...baseData, ...typeData },
    };
    set({ nodes: [...get().nodes, newNode], selectedNodeId: id });
  },

  updateNodeData: (id, data) => {
    set({
      nodes: get().nodes.map((n) =>
        n.id === id ? { ...n, data: { ...n.data, ...data } } : n
      ),
    });
    // 配置面板修改后自动保存草稿（防抖）
    get().saveDraft(true);
  },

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

  // ============ 执行相关 ============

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
        data: {
          ...n.data,
          _status: 'idle',
          _result: undefined,
          _error: undefined,
          _duration_ms: undefined,
          _streaming_output: undefined,
          _iteration: undefined,
        },
      })),
      streamingContent: {},
      isSuspended: false,
    }),

  setNodeStatus: (id, status) =>
    set({
      nodes: get().nodes.map((n) =>
        n.id === id ? { ...n, data: { ...n.data, _status: status } } : n
      ),
    }),

  setNodeResult: (id, result, durationMs) =>
    set({
      nodes: get().nodes.map((n) =>
        n.id === id
          ? { ...n, data: { ...n.data, _result: result, _duration_ms: durationMs, _status: 'success' } }
          : n
      ),
    }),

  setNodeError: (id, error) =>
    set({
      nodes: get().nodes.map((n) =>
        n.id === id ? { ...n, data: { ...n.data, _error: error, _status: 'error' } } : n
      ),
    }),

  appendStreamingOutput: (nodeId, chunk) =>
    set((state) => {
      const newStreaming = {
        ...state.streamingContent,
        [nodeId]: (state.streamingContent[nodeId] || '') + chunk,
      };
      // 同步更新节点 data._streaming_output，驱动节点内流式展示
      const newNodes = state.nodes.map((n) =>
        n.id === nodeId
          ? { ...n, data: { ...n.data, _streaming_output: newStreaming[nodeId] } }
          : n
      );
      return { streamingContent: newStreaming, nodes: newNodes };
    }),

  handleExecutionEvent: (event) => {
    const { addLog, setNodeStatus, setNodeResult, setNodeError, appendStreamingOutput } = get();
    switch (event.event_type) {
      case 'workflow_started':
        set({ isRunning: true, currentRunId: event.run_id, isSuspended: false });
        addLog('工作流开始执行');
        break;
      case 'workflow_finished':
        set({ isRunning: false, isSuspended: false, waitingHumanNodeId: null });
        addLog('工作流执行完成');
        break;
      case 'workflow_failed':
        set({ isRunning: false, isSuspended: false, waitingHumanNodeId: null });
        addLog(`工作流执行失败: ${event.error}`);
        break;
      case 'workflow_suspended':
        set({ isRunning: false, isSuspended: true });
        addLog('工作流已暂停，等待人工审批');
        break;
      case 'node_started':
        if (event.node_id) {
          setNodeStatus(event.node_id, 'running');
          addLog(`执行节点: ${event.node_id}`);
        }
        break;
      case 'node_finished':
        if (event.node_id) {
          setNodeResult(event.node_id, event.output, event.duration_ms);
          addLog(`节点完成: ${event.node_id} (${event.duration_ms}ms)`);
        }
        break;
      case 'node_error':
        if (event.node_id) {
          setNodeError(event.node_id, event.error || '未知错误');
          addLog(`节点失败: ${event.node_id} - ${event.error}`);
        }
        break;
      case 'node_stream':
        if (event.node_id && event.chunk) {
          appendStreamingOutput(event.node_id, event.chunk);
        }
        break;
      case 'human_waiting':
        if (event.node_id) {
          setNodeStatus(event.node_id, 'waiting_human');
          set({
            isSuspended: true,
            isRunning: false,
            waitingHumanNodeId: event.node_id,
            waitingHumanPrompt: event.approval_prompt || '请确认是否继续执行？',
            waitingHumanMode: (event.approval_mode as 'approve_reject' | 'approve_modify') || 'approve_reject',
            waitingHumanModifySchema: event.modify_schema || [],
          });
          addLog(`等待人工审批: ${event.node_id}`);
        }
        break;
      case 'human_resolved':
        if (event.node_id) {
          setNodeStatus(event.node_id, 'success');
          set({
            isSuspended: false,
            waitingHumanNodeId: null,
            isRunning: true,
          });
          addLog(`审批完成: ${event.node_id} - ${event.status || 'approved'}`);
        }
        break;
      case 'human_approval_requested':
        if (event.node_id) {
          setNodeStatus(event.node_id, 'pending_human');
          set({ isSuspended: true });
          addLog(`人工审批请求: ${event.node_id}`);
        }
        break;
    }
  },

  // ============ 图校验 ============

  validateGraph: () => {
    const { nodes, edges } = get();
    const errors = validateWorkflowGraph(nodes, edges);
    set({ validationErrors: errors });
    return errors;
  },

  // ============ 执行引擎（事件驱动模拟） ============

  executeWorkflow: async (inputs) => {
    const { nodes, edges, validateGraph, handleExecutionEvent, addLog, resetNodeStatuses } = get();
    const errors = validateGraph();
    if (errors.length > 0) {
      addLog(`校验失败：${errors.length} 个错误`);
      errors.forEach((err, i) => addLog(`  ${i + 1}. ${err}`));
      return false;
    }

    resetNodeStatuses();
    const runId = `run_${Date.now()}`;

    // 触发开始事件
    handleExecutionEvent({
      event_type: 'workflow_started',
      run_id: runId,
      timestamp: Date.now(),
    });

    // 构建执行上下文
    const context: Record<string, unknown> = { sys: { query: inputs?.query || '' }, env: {} };
    const nodeOutputs: Record<string, unknown> = {};

    // 处理 Start 节点输出，建立初始上下文
    const startNode = nodes.find((n) => n.type === 'start');
    if (startNode && startNode.data.input_vars) {
      const startOutput: Record<string, unknown> = {};
      for (const v of startNode.data.input_vars) {
        if (inputs && v.name in inputs) {
          startOutput[v.name] = inputs[v.name];
        } else {
          startOutput[v.name] = v.default_value;
        }
      }
      nodeOutputs[startNode.id] = startOutput;
      context[startNode.id] = startOutput;
    }

    // 构建邻接表
    const adjList: Record<string, Edge[]> = {};
    for (const edge of edges) {
      if (!adjList[edge.source]) adjList[edge.source] = [];
      adjList[edge.source].push(edge);
    }

    // 按拓扑顺序执行
    const order = topologicalSort(nodes, edges);

    for (const nodeId of order) {
      const node = nodes.find((n) => n.id === nodeId);
      if (!node) continue;
      if (node.data.disabled) {
        addLog(`跳过已禁用节点: ${node.data.label}`);
        continue;
      }
      if (node.type === 'start') continue; // Start 已处理

      // 触发节点开始事件
      handleExecutionEvent({
        event_type: 'node_started',
        run_id: runId,
        node_id: nodeId,
        timestamp: Date.now(),
      });

      await new Promise((r) => setTimeout(r, 400));

      const startTime = Date.now();
      let success = true;
      let result: unknown = null;
      let errorMsg = '';

      try {
        // 模拟节点执行逻辑
        switch (node.type) {
          case 'llm': {
            // 模拟流式输出
            const prompt = node.data.prompt || '';
            const resolvedPrompt = resolveVariables(prompt, context);
            const mockOutput = `基于输入"${resolvedPrompt.slice(0, 30)}..."的AI回答：\n\n这是一个模拟的回复内容。系统正在处理您的请求，已调用 ${node.data.model_alias} 模型进行回答。\n\n感谢使用智能体归一管理平台。`;
            // 流式推送
            for (let i = 0; i < mockOutput.length; i += 3) {
              const chunk = mockOutput.slice(i, i + 3);
              handleExecutionEvent({
                event_type: 'node_stream',
                run_id: runId,
                node_id: nodeId,
                chunk,
                timestamp: Date.now(),
              });
              await new Promise((r) => setTimeout(r, 15));
            }
            result = { output: mockOutput };
            break;
          }
          case 'tool': {
            result = { output: `工具 ${node.data.tool_id || 'unknown'} 执行成功` };
            break;
          }
          case 'skill': {
            result = { output: `技能已加载并注入提示词` };
            break;
          }
          case 'condition': {
            // 条件节点不产生输出，但需要决定走哪条分支
            const condExpr = node.data.condition_expression || 'true';
            const condResult = evaluateCondition(condExpr, context);
            result = { condition_result: condResult, branch: condResult ? 'true' : 'false' };
            addLog(`条件分支 "${node.data.label}" 计算结果: ${condResult}`);
            break;
          }
          case 'loop': {
            const loopCount = node.data.loop_count || 3;
            const iterOutput: unknown[] = [];
            for (let i = 0; i < loopCount; i++) {
              iterOutput.push({ iteration: i + 1, result: `迭代 ${i + 1} 完成` });
              // 设置迭代次数
              set({
                nodes: get().nodes.map((n) =>
                  n.id === nodeId ? { ...n, data: { ...n.data, _iteration: i + 1 } } : n
                ),
              });
              await new Promise((r) => setTimeout(r, 300));
            }
            result = { iterations: loopCount, results: iterOutput };
            break;
          }
          case 'human': {
            // 人工审批节点：暂停并保存检查点
            handleExecutionEvent({
              event_type: 'human_approval_requested',
              run_id: runId,
              node_id: nodeId,
              timestamp: Date.now(),
            });
            // 保存检查点
            const checkpoint: Checkpoint = {
              checkpoint_id: `cp_${Date.now()}`,
              run_id: runId,
              thread_id: `thread_${runId}`,
              node_id: nodeId,
              state: { ...context },
              node_outputs: { ...nodeOutputs },
              pending_node_ids: order.slice(order.indexOf(nodeId) + 1),
              created_at: new Date().toISOString(),
            };
            set({
              checkpoints: [...get().checkpoints, checkpoint],
            });
            // 暂停执行
            return true; // 暂时返回 true 表示正常挂起
          }
          case 'code': {
            result = { output: `代码执行完成 (${node.data.code_language})` };
            break;
          }
          case 'subgraph': {
            result = { output: `子图执行完成` };
            break;
          }
          case 'end': {
            const outputExpr = node.data.output_expr || '';
            result = { output: resolveVariables(outputExpr, context) };
            break;
          }
          default:
            result = { output: 'done' };
        }
      } catch (err) {
        success = false;
        errorMsg = err instanceof Error ? err.message : String(err);

        // 错误处理策略
        const strategy = node.data.error_strategy || 'abort';
        if (strategy === 'retry' && (node.data.error_retry_count || 0) > 0) {
          addLog(`节点 "${node.data.label}" 失败，重试中...`);
          const retryCount = node.data.error_retry_count || 2;
          for (let attempt = 1; attempt <= retryCount; attempt++) {
            await new Promise((r) => setTimeout(r, node.data.error_retry_interval || 1000));
            addLog(`第 ${attempt} 次重试...`);
            // 重试模拟：第二次重试成功
            if (attempt >= 1) {
              success = true;
              result = { output: '重试后成功执行', retries: attempt };
              break;
            }
          }
        } else if (strategy === 'fallback') {
          success = true;
          result = { output: node.data.error_fallback_value || '默认值' };
          addLog(`节点 "${node.data.label}" 使用 fallback 值`);
        } else if (strategy === 'fail_branch') {
          // fail_branch：跳过此节点，继续执行错误分支
          success = true;
          result = { output: null, error_branch: true };
          addLog(`节点 "${node.data.label}" 进入错误分支`);
        }
      }

      const duration = Date.now() - startTime;

      if (success) {
        nodeOutputs[nodeId] = result;
        context[nodeId] = result;
        handleExecutionEvent({
          event_type: 'node_finished',
          run_id: runId,
          node_id: nodeId,
          output: result,
          duration_ms: duration,
          timestamp: Date.now(),
        });
      } else {
        handleExecutionEvent({
          event_type: 'node_error',
          run_id: runId,
          node_id: nodeId,
          error: errorMsg,
          timestamp: Date.now(),
        });
        handleExecutionEvent({
          event_type: 'workflow_failed',
          run_id: runId,
          error: errorMsg,
          timestamp: Date.now(),
        });
        return false;
      }
    }

    handleExecutionEvent({
      event_type: 'workflow_finished',
      run_id: runId,
      timestamp: Date.now(),
    });

    // 记录执行历史
    const record: ExecutionRecord = {
      execution_id: runId,
      workflow_id: 'default-workflow',
      workflow_version: String(get().currentVersion),
      status: 'success',
      trigger_type: 'manual',
      started_at: new Date(Date.now() - 2000).toISOString(),
      finished_at: new Date().toISOString(),
      duration_ms: 2000,
      node_executions: Object.entries(nodeOutputs).map(([nid, out]) => ({
        node_id: nid,
        node_type: (nodes.find((n) => n.id === nid)?.type as NodeType) || 'llm',
        status: 'success',
        outputs: out,
      })),
      outputs: { result: nodeOutputs },
    };
    set({
      executionHistory: [record, ...get().executionHistory],
    });

    return true;
  },

  resumeFromCheckpoint: async (checkpointId, decision) => {
    const { checkpoints, nodes, addLog, handleExecutionEvent } = get();
    const cp = checkpoints.find((c) => c.checkpoint_id === checkpointId);
    if (!cp) {
      addLog(`未找到检查点: ${checkpointId}`);
      return false;
    }

    const humanNodeId = cp.node_id;
    const runId = cp.run_id;
    addLog('从检查点恢复执行...');

    // 人工节点标记为成功
    handleExecutionEvent({
      event_type: 'node_finished',
      run_id: runId,
      node_id: humanNodeId,
      output: { approved: true, decision: decision || {}, note: '已批准' },
      duration_ms: 0,
      timestamp: Date.now(),
    });

    set({ isSuspended: false, isRunning: true });

    // 继续执行剩余节点（简化模拟）
    for (const nextNodeId of cp.pending_node_ids) {
      const node = nodes.find((n) => n.id === nextNodeId);
      if (!node || node.data.disabled || node.type === 'start') continue;

      handleExecutionEvent({
        event_type: 'node_started',
        run_id: runId,
        node_id: nextNodeId,
        timestamp: Date.now(),
      });
      await new Promise((r) => setTimeout(r, 500));

      handleExecutionEvent({
        event_type: 'node_finished',
        run_id: runId,
        node_id: nextNodeId,
        output: { output: '恢复执行完成' },
        duration_ms: 500,
        timestamp: Date.now(),
      });
    }

    handleExecutionEvent({
      event_type: 'workflow_finished',
      run_id: runId,
      timestamp: Date.now(),
    });

    addLog('工作流恢复执行完成');
    return true;
  },

  // ============ 版本管理（远程 API）============

  loadVersions: async () => {
    const { workflowId } = get();
    if (!workflowId) return false;
    const list = await fetchWorkflowVersions(workflowId);
    if (!list) return false;
    const draft = list.find((v) => v.is_draft) || null;
    const official = list.filter((v) => !v.is_draft);
    const latestVersion = official.length > 0 ? Math.max(...official.map((v) => v.version)) : 0;
    set({ versions: official, draftVersion: draft, currentVersion: latestVersion });
    return true;
  },

  saveVersion: async (summary) => {
    const { workflowId, nodes, edges } = get();
    if (!workflowId) return false;
    const ok = await saveWorkflowVersion(workflowId, summary, serializeGraph(nodes, edges));
    if (!ok) return false;
    await get().loadVersions();
    set({ draftStatus: 'saved' });
    return true;
  },

  rollbackToVersion: async (versionId, summary) => {
    const { workflowId, nodes, edges } = get();
    if (!workflowId) return false;
    const newV = await rollbackWorkflowVersion(
      workflowId,
      versionId,
      summary || '回滚到历史版本',
      serializeGraph(nodes, edges),
    );
    if (!newV) return false;
    if (newV.graph_json) {
      const { nodes: newNodes, edges: newEdges } = deserializeGraph(newV.graph_json);
      set({ nodes: newNodes, edges: newEdges });
    }
    await get().loadVersions();
    set({ viewingVersionId: null });
    return true;
  },

  compareVersions: async (fromId, toId) => {
    const { workflowId } = get();
    if (!workflowId) return null;
    const result = await compareWorkflowVersions(workflowId, fromId, toId);
    if (result) set({ diffResult: result });
    return result;
  },

  viewVersion: async (versionId) => {
    const { workflowId } = get();
    if (!workflowId) return false;
    if (versionId === null) {
      // 返回当前可编辑状态：重新加载最新工作流
      const data = await fetchWorkflow(workflowId);
      if (!data) return false;
      const { nodes, edges } = deserializeGraph(data.graph_json);
      set({ nodes, edges, viewingVersionId: null });
      return true;
    }
    // 查看历史版本
    const v = await fetchWorkflowVersion(workflowId, versionId);
    if (!v) return false;
    if (v.graph_json) {
      const { nodes, edges } = deserializeGraph(v.graph_json);
      set({ nodes, edges, viewingVersionId: versionId });
    }
    return true;
  },

  setVersionPanelOpen: (open) => set({ versionPanelOpen: open }),

  setDiffPair: (fromId, toId) => {
    set({ diffFromId: fromId, diffToId: toId, diffResult: null });
    if (fromId && toId) {
      get().compareVersions(fromId, toId);
    }
  },

  saveDraft: async (debounced = true) => {
    const { workflowId, nodes, edges } = get();
    if (!workflowId) return;

    set({ draftStatus: 'unsaved' });

    const doSave = async () => {
      const { nodes: curNodes, edges: curEdges, workflowId: curWfId } = get();
      if (!curWfId) return;
      set({ draftStatus: 'saving' });
      try {
        const data = await apiSaveDraft(curWfId, serializeGraph(curNodes, curEdges));
        if (data) {
          set({ draftStatus: 'saved', draftVersion: data });
          // 3秒后回到 idle 状态（收起"已保存"提示）
          setTimeout(() => {
            if (get().draftStatus === 'saved') set({ draftStatus: 'idle' });
          }, 2000);
        }
      } catch {
        set({ draftStatus: 'idle' });
      }
    };

    if (draftDebounceTimer) clearTimeout(draftDebounceTimer);

    if (!debounced) {
      draftDebounceTimer = null;
      await doSave();
    } else {
      draftDebounceTimer = setTimeout(() => { draftDebounceTimer = null; doSave(); }, 1500);
    }
  },

  // ============ 执行历史 ============

  loadExecutionHistory: () => {
    // 模拟加载历史记录
    const mockHistory: ExecutionRecord[] = [
      {
        execution_id: 'exec_demo_1',
        workflow_id: 'default-workflow',
        workflow_version: '0.1.0',
        status: 'success',
        trigger_type: 'manual',
        started_at: new Date(Date.now() - 3600000).toISOString(),
        finished_at: new Date(Date.now() - 3580000).toISOString(),
        duration_ms: 20000,
        node_executions: [],
        outputs: { result: '成功' },
      },
    ];
    set({ executionHistory: mockHistory });
  },

  // ========== 真实后端执行 ==========

  workflowId: '',
  workflowName: '',
  workflowList: [],
  runDetail: null as {
    status: string;
    run_id?: string;
    trigger_input?: Record<string, unknown>;
    final_output?: unknown;
    duration_ms?: number;
    error_message?: string;
    finished_at?: string;
    waiting_node_id?: string;
    node_runs?: { node_id: string; node_type: string; status: string; input?: unknown; output?: unknown; error?: string; duration_ms?: number }[];
  } | null,
  finalOutput: undefined as unknown | undefined,

  saveWorkflowRemote: async () => {
    const { nodes, edges, workflowId, workflowName, addLog } = get();
    try {
      await apiSaveWorkflowRemote(workflowId, workflowName, serializeGraph(nodes, edges));
      addLog('工作流已保存到服务端');
      return true;
    } catch (e) {
      addLog(`保存失败：${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  },

  loadWorkflowRemote: async () => {
    const { workflowId } = get();
    const data = await fetchWorkflow(workflowId);
    if (!data) return false;
    const { nodes, edges } = deserializeGraph(data.graph_json);
    set({ nodes, edges, workflowName: data.name || get().workflowName });
    return true;
  },

  runWorkflowRemote: async (inputs: Record<string, unknown>) => {
    const { nodes, edges, workflowId, validateGraph, addLog, resetNodeStatuses, setNodeStatus, setNodeResult, setNodeError, appendStreamingOutput, handleExecutionEvent } = get();
    const errors = validateGraph();
    if (errors.length > 0) {
      addLog(`校验失败：${errors.length} 个错误`);
      return false;
    }
    resetNodeStatuses();
    set({ isRunning: true, runDetail: null, finalOutput: undefined });

    let eventSource: EventSource | null = null;

    try {
      // 先保存最新图
      await get().saveWorkflowRemote();

      addLog('开始执行工作流...');

      // 1. 触发执行（立即返回 run_id 和 running 状态）
      const res = await fetch(`/api/v1/workflows/${workflowId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inputs }),
      });
      const data = await res.json();
      if (data.code !== 0 || !data.data) {
        throw new Error(data.msg || '执行失败');
      }
      const run = data.data;
      const runId = run.run_id ?? run.id;
      set({ currentRunId: runId, runDetail: run });
      addLog(`运行 ${runId}，状态: ${run.status}`);

      // 图校验直接失败的情况
      if (run.status === 'failed') {
        set({ isRunning: false });
        addLog(`执行失败：${run.error_message || '未知错误'}`);
        return false;
      }

      // 2. 通过 SSE 订阅实时事件（主要方式）
      await new Promise<void>((resolve, reject) => {
        try {
          const es = new EventSource(`/api/v1/workflows/runs/${runId}/events`);
          eventSource = es;

          es.addEventListener('run_started', (e: MessageEvent) => {
            const evt = JSON.parse(e.data);
            addLog(`工作流开始执行`);
            setNodeStatus(evt.workflow_id, 'running');
          });

          es.addEventListener('node_started', (e: MessageEvent) => {
            const evt = JSON.parse(e.data);
            const iter = evt.iteration ? ` (第 ${evt.iteration} 次)` : '';
            addLog(`▶ 节点 ${evt.node_label || evt.node_id}${iter} 开始执行`);
            setNodeStatus(evt.node_id, 'running', evt.iteration);
          });

          es.addEventListener('node_completed', (e: MessageEvent) => {
            const evt = JSON.parse(e.data);
            const iter = evt.iteration ? ` (第 ${evt.iteration} 次)` : '';
            addLog(`✓ 节点 ${evt.node_label || evt.node_id}${iter} 完成，耗时 ${evt.duration_ms}ms`);
            setNodeResult(evt.node_id, evt.output, evt.duration_ms, evt.iteration);
            // LLM / 其他有 output 的节点，如果有 content 字段，也追加流式输出
            if (evt.output && typeof evt.output === 'object') {
              const outObj = evt.output as Record<string, unknown>;
              const text = String(outObj.output ?? outObj.content ?? '');
              if (text && evt.node_type === 'llm') {
                // LLM 节点完整文本一次性设置（替换之前的流式增量）
                // 这里直接用 set 方式覆盖
                const s = get();
                const existing = s.streamingContent[evt.node_id] || '';
                if (!existing) {
                  appendStreamingOutput(evt.node_id, text);
                }
              }
            }
          });

          es.addEventListener('node_failed', (e: MessageEvent) => {
            const evt = JSON.parse(e.data);
            const iter = evt.iteration ? ` (第 ${evt.iteration} 次)` : '';
            addLog(`✗ 节点 ${evt.node_label || evt.node_id}${iter} 失败：${evt.error}`);
            setNodeError(evt.node_id, evt.error || '执行失败', evt.iteration);
          });

          es.addEventListener('llm_chunk', (e: MessageEvent) => {
            const evt = JSON.parse(e.data);
            // 逐 token 追加流式输出
            appendStreamingOutput(evt.node_id, evt.content, evt.iteration);
          });

          es.addEventListener('run_completed', (e: MessageEvent) => {
            const evt = JSON.parse(e.data);
            addLog(`✅ 工作流执行成功，耗时 ${evt.duration_ms}ms`);
            set({
              isRunning: false,
              finalOutput: evt.final_output,
              runDetail: {
                ...get().runDetail,
                status: 'success',
                final_output: evt.final_output,
                duration_ms: evt.duration_ms,
                finished_at: evt.finished_at,
              },
            });
            es.close();
            resolve();
          });

          es.addEventListener('run_failed', (e: MessageEvent) => {
            const evt = JSON.parse(e.data);
            addLog(`❌ 工作流执行失败：${evt.error_message || '未知错误'}`);
            set({
              isRunning: false,
              runDetail: {
                ...get().runDetail,
                status: 'failed',
                error_message: evt.error_message,
                duration_ms: evt.duration_ms,
                finished_at: evt.finished_at,
              },
            });
            es.close();
            resolve();
          });

          es.addEventListener('human_waiting', (e: MessageEvent) => {
            const evt = JSON.parse(e.data);
            addLog(`⏸ 等待人工审批：${evt.node_label || evt.node_id}`);
            setNodeStatus(evt.node_id, 'waiting_human');
            set({
              isSuspended: true,
              isRunning: false,
              waitingHumanNodeId: evt.node_id,
              waitingHumanPrompt: evt.approval_prompt || '请确认是否继续执行？',
              waitingHumanMode: evt.approval_mode || 'approve_reject',
              waitingHumanModifySchema: evt.modify_schema || [],
              runDetail: {
                ...get().runDetail,
                status: 'waiting_human',
                waiting_node_id: evt.node_id,
              },
            });
          });

          es.addEventListener('human_resolved', (e: MessageEvent) => {
            const evt = JSON.parse(e.data);
            addLog(`✅ 审批完成：${evt.node_label || evt.node_id}（${evt.decision || 'approved'}）`);
            setNodeStatus(evt.node_id, 'success');
            set({
              isSuspended: false,
              waitingHumanNodeId: null,
              isRunning: true,
            });
          });

          es.addEventListener('stream_end', () => {
            es.close();
            resolve();
          });

          es.onerror = () => {
            // SSE 出错（可能是网络或短连接），不直接抛错，走兜底轮询
            addLog('实时连接断开，切换到轮询模式...');
            es.close();
            resolve(); // 结束 SSE 等待，下面启动轮询兜底
          };
        } catch (err) {
          reject(err);
        }
      });

      // 3. 兜底：如果 SSE 结束后 run 仍未完成，启动轮询
      const currentRun = get().runDetail;
      if (currentRun && currentRun.status !== 'success' && currentRun.status !== 'failed') {
        addLog('等待执行完成（轮询模式）...');
        await new Promise<void>((resolve) => {
          const interval = setInterval(async () => {
            try {
              const r = await fetch(`/api/v1/workflows/runs/${runId}`);
              const d = await r.json();
              if (d.code === 0 && d.data) {
                const detail = d.data;
                set({ runDetail: detail });
                for (const nr of detail.node_runs || []) {
                  if (nr.status === 'running') {
                    setNodeStatus(nr.node_id, 'running', nr.iteration);
                  } else if (nr.status === 'success') {
                    setNodeResult(nr.node_id, nr.output, nr.duration_ms || 0, nr.iteration);
                  } else if (nr.status === 'failed') {
                    setNodeError(nr.node_id, nr.error || '执行失败', nr.iteration);
                  } else if (nr.status === 'waiting_human') {
                    setNodeStatus(nr.node_id, 'waiting_human', nr.iteration);
                  }
                }
                if (detail.status === 'success' || detail.status === 'failed') {
                  clearInterval(interval);
                  set({ isRunning: false, finalOutput: detail.final_output, waitingHumanNodeId: null });
                  if (detail.status === 'success') {
                    addLog(`工作流执行成功，耗时 ${detail.duration_ms || 0}ms`);
                  } else {
                    addLog(`工作流执行失败：${detail.error_message || '未知错误'}`);
                  }
                  resolve();
                } else if (detail.status === 'waiting_human') {
                  // 挂起等待人工审批，更新状态但不停止轮询（审批后会继续）
                  const waitingNode = (detail.node_runs || []).find(
                    (nr: { status: string }) => nr.status === 'waiting_human'
                  );
                  if (waitingNode) {
                    set({
                      isSuspended: true,
                      isRunning: false,
                      waitingHumanNodeId: waitingNode.node_id,
                      waitingHumanPrompt:
                        waitingNode.input?.approval_prompt || '请确认是否继续执行？',
                      waitingHumanMode: waitingNode.input?.approval_mode || 'approve_reject',
                      waitingHumanModifySchema: waitingNode.input?.modify_schema || [],
                    });
                  }
                }
              }
            } catch {
              // ignore poll errors
            }
          }, 1500);

          // 超时保护
          setTimeout(() => {
            clearInterval(interval);
            set({ isRunning: false });
            addLog('执行超时，已停止等待');
            resolve();
          }, 120000);
        });
      }

      // 4. 拉取最终节点详情（确保完整）
      try {
        const r = await fetch(`/api/v1/workflows/runs/${runId}`);
        const d = await r.json();
        if (d.code === 0 && d.data) {
          set({ runDetail: d.data, finalOutput: d.data.final_output });
        }
      } catch {
        // ignore
      }

      return true;
    } catch (e) {
      (eventSource as EventSource | null)?.close();
      set({ isRunning: false });
      addLog(`执行失败：${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  },

  loadRunsRemote: async () => {
    const { workflowId } = get();
    const mapped = await fetchWorkflowRuns(workflowId);
    if (mapped) set({ executionHistory: mapped });
  },

  // 加载某次历史运行的详情到 runDetail（供底部"执行结果"面板展示）
  loadRunDetail: async (runId: string) => {
    const detail = await fetchRunDetail(runId);
    if (!detail) return false;
    set({
      runDetail: detail,
      finalOutput: detail.final_output,
      currentRunId: detail.run_id || runId,
    });
    return true;
  },

  // ========== 工作流列表管理 ==========

  loadWorkflowList: async () => {
    const list = await fetchWorkflowList();
    if (list) set({ workflowList: list });
  },

  createWorkflow: async (name, description = '') => {
    const id = await apiCreateWorkflow(name, description);
    if (id) get().loadWorkflowList();
    return id;
  },

  switchWorkflow: async (id) => {
    try {
      // 先清空画布状态
      get().resetNodeStatuses();
      set({ nodes: [], edges: [], executionLog: [], runDetail: null, executionHistory: [] });
      // 再切到新工作流
      set({ workflowId: id, workflowName: '' });
      const ok = await get().loadWorkflowRemote();
      if (!ok) {
        // 加载失败回滚
        return false;
      }
      return true;
    } catch {
      return false;
    }
  },

  renameWorkflow: async (name, description) => {
    const { workflowId } = get();
    if (!workflowId) return false;
    const ok = await apiRenameWorkflow(workflowId, name, description);
    if (ok) {
      set({ workflowName: name });
      get().loadWorkflowList();
    }
    return ok;
  },

  deleteWorkflow: async (id) => {
    const ok = await apiDeleteWorkflow(id);
    if (!ok) return false;
    // 刷新列表
    await get().loadWorkflowList();
    // 如果删的是当前工作流，自动切换到列表第一个或清空
    const curId = get().workflowId;
    if (curId === id) {
      const list = get().workflowList;
      if (list.length > 0) {
        await get().switchWorkflow(list[0].id);
      } else {
        // 列表空了，清空画布
        get().resetNodeStatuses();
        set({ nodes: [], edges: [], executionLog: [], runDetail: null, workflowId: '', workflowName: '', executionHistory: [] });
      }
    }
    return true;
  },

  replayExecution: (executionId) => {
    const { executionHistory, executeWorkflow } = get();
    const record = executionHistory.find((r) => r.execution_id === executionId);
    if (!record) return;
    set({ selectedExecutionId: executionId });
    executeWorkflow(record.inputs || {});
  },
}));

// Provider 组件
export function WorkflowProvider({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}

export type { InputVar, SwitchCase };
