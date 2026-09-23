import type {
  WorkflowVersion,
  ExecutionRecord,
  Checkpoint,
  ExecutionEvent,
} from '@/lib/types';

// 版本历史 Mock 数据（已迁移至 DB，保留用于类型兼容）
export const mockVersions: WorkflowVersion[] = [];

// 执行历史 Mock 数据
export const mockExecutions: ExecutionRecord[] = [
  {
    execution_id: 'exec_005',
    workflow_id: 'wf-default',
    workflow_version: '0.3.0',
    status: 'success',
    trigger_type: 'manual',
    started_at: '2024-03-22T12:30:00Z',
    finished_at: '2024-03-22T12:30:08Z',
    duration_ms: 8200,
    node_executions: [],
    inputs: { query: '你好' },
    outputs: { result: '你好！有什么可以帮助你的？' },
  },
  {
    execution_id: 'exec_004',
    workflow_id: 'wf-default',
    workflow_version: '0.3.0',
    status: 'failed',
    trigger_type: 'api',
    started_at: '2024-03-22T11:00:00Z',
    finished_at: '2024-03-22T11:00:03Z',
    duration_ms: 3100,
    node_executions: [],
    error: 'Tool execution failed: timeout',
  },
  {
    execution_id: 'exec_003',
    workflow_id: 'wf-default',
    workflow_version: '0.2.0',
    status: 'success',
    trigger_type: 'manual',
    started_at: '2024-03-21T16:45:00Z',
    finished_at: '2024-03-21T16:45:05Z',
    duration_ms: 5200,
    node_executions: [],
    inputs: { query: '介绍一下自己' },
    outputs: { result: '我是 AI 助手...' },
  },
  {
    execution_id: 'exec_002',
    workflow_id: 'wf-default',
    workflow_version: '0.2.0',
    status: 'suspended',
    trigger_type: 'manual',
    started_at: '2024-03-21T15:20:00Z',
    node_executions: [],
  },
  {
    execution_id: 'exec_001',
    workflow_id: 'wf-default',
    workflow_version: '0.1.0',
    status: 'success',
    trigger_type: 'scheduled',
    started_at: '2024-03-20T10:00:00Z',
    finished_at: '2024-03-20T10:00:02Z',
    duration_ms: 2100,
    node_executions: [],
  },
];

// 检查点 Mock 数据
export const mockCheckpoints: Checkpoint[] = [
  {
    checkpoint_id: 'cp_001',
    run_id: 'exec_002',
    thread_id: 'thread_002',
    node_id: 'human_1',
    state: {},
    node_outputs: {},
    pending_node_ids: ['end_1'],
    created_at: '2024-03-21T15:20:03Z',
  },
];

// 模拟执行事件（用于 SSE 流式推送测试）
export function generateMockEvents(runId: string): ExecutionEvent[] {
  return [
    { event_type: 'workflow_started', run_id: runId, timestamp: Date.now() },
    { event_type: 'node_started', run_id: runId, node_id: 'start_1', timestamp: Date.now() + 100 },
    { event_type: 'node_finished', run_id: runId, node_id: 'start_1', output: { query: 'test' }, duration_ms: 10, timestamp: Date.now() + 110 },
    { event_type: 'node_started', run_id: runId, node_id: 'llm_1', timestamp: Date.now() + 200 },
    { event_type: 'node_stream', run_id: runId, node_id: 'llm_1', chunk: '你', timestamp: Date.now() + 500 },
    { event_type: 'node_stream', run_id: runId, node_id: 'llm_1', chunk: '好，', timestamp: Date.now() + 600 },
    { event_type: 'node_stream', run_id: runId, node_id: 'llm_1', chunk: '很', timestamp: Date.now() + 700 },
    { event_type: 'node_stream', run_id: runId, node_id: 'llm_1', chunk: '高兴', timestamp: Date.now() + 800 },
    { event_type: 'node_stream', run_id: runId, node_id: 'llm_1', chunk: '为你', timestamp: Date.now() + 900 },
    { event_type: 'node_stream', run_id: runId, node_id: 'llm_1', chunk: '服务！', timestamp: Date.now() + 1000 },
    { event_type: 'node_finished', run_id: runId, node_id: 'llm_1', output: { output: '你好，很高兴为你服务！' }, duration_ms: 800, timestamp: Date.now() + 1050 },
    { event_type: 'node_started', run_id: runId, node_id: 'end_1', timestamp: Date.now() + 1100 },
    { event_type: 'node_finished', run_id: runId, node_id: 'end_1', output: { result: '你好，很高兴为你服务！' }, duration_ms: 5, timestamp: Date.now() + 1105 },
    { event_type: 'workflow_finished', run_id: runId, timestamp: Date.now() + 1200 },
  ];
}
