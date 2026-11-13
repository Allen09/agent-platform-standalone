import { queryDb } from '@/lib/db';
import type { GraphData } from '@/app/api/v1/workflows/workflow-graph';

/**
 * 场景自带的确定性工作流定义（形态 A 的图）。
 *
 * 只被 manifest 引用；内核不读取这里的内容，也不需要为新场景改代码。
 * human 节点刻意设置 timeout_seconds=0：
 *   引擎的进程内 setTimeout 重启即丢，持久化超时由内核 kernel_approvals.deadline_at 负责。
 */
export const EXPENSE_WORKFLOW_ID = 'wf-expense-fill';

/** 跨形态 A→C 组合里的确定性核验工作流（无人工节点，跑完即结束） */
export const EXPENSE_VERIFY_WORKFLOW_ID = 'wf-expense-verify';

const graph: GraphData = {
  nodes: [
    {
      id: 'start_1',
      type: 'start',
      position: { x: 0, y: 0 },
      data: {
        label: '提交报销',
        type: 'start',
        input_vars: [
          { name: 'amount_cents', type: 'number', required: true },
          { name: 'category', type: 'string', required: false },
          { name: 'invoice_no', type: 'string', required: false },
          { name: 'employee_user_id', type: 'string', required: false },
          { name: 'claim_id', type: 'string', required: false },
        ],
      },
    },
    {
      id: 'mgr_1',
      type: 'human',
      position: { x: 260, y: 0 },
      data: {
        label: '部门经理审批',
        type: 'human',
        approval_prompt: '报销单 {{claim_id}}，金额 {{amount_cents}} 分，请审批',
        approval_mode: 'approve_reject',
        on_reject: 'abort',
        timeout_seconds: 0,
        timeout_action: 'reject',
      },
    },
    {
      id: 'end_1',
      type: 'end',
      position: { x: 520, y: 0 },
      data: { label: '结束', type: 'end' },
    },
  ],
  edges: [
    { id: 'e_start_mgr', source: 'start_1', target: 'mgr_1' },
    { id: 'e_mgr_end', source: 'mgr_1', target: 'end_1' },
  ],
};

/** 幂等 upsert：场景定义随准入一起装载，重复准入不会覆盖人工修改的 owner/team */
export async function ensureExpenseWorkflowDefinition(): Promise<void> {
  await upsertDefinition(EXPENSE_WORKFLOW_ID, '报销提交（内核场景定义）', graph);
  await upsertDefinition(EXPENSE_VERIFY_WORKFLOW_ID, '报销核验（内核场景定义）', verifyGraph);
}

const verifyGraph: GraphData = {
  nodes: [
    {
      id: 'start_1',
      type: 'start',
      position: { x: 0, y: 0 },
      data: {
        label: '核验报销要素',
        type: 'start',
        input_vars: [
          { name: 'amount_cents', type: 'number', required: true },
          { name: 'category', type: 'string', required: false },
          { name: 'invoice_no', type: 'string', required: false },
          { name: 'employee_user_id', type: 'string', required: false },
          { name: 'claim_id', type: 'string', required: false },
        ],
      },
    },
    {
      id: 'end_1',
      type: 'end',
      position: { x: 260, y: 0 },
      data: { label: '核验完成', type: 'end' },
    },
  ],
  edges: [{ id: 'e_start_end', source: 'start_1', target: 'end_1' }],
};

async function upsertDefinition(id: string, name: string, workflowGraph: GraphData): Promise<void> {
  await queryDb(
    `INSERT INTO workflows (id, name, status, description, graph_json, created_at, updated_at)
     VALUES ($1, $2, 'published', $3, $4::jsonb, NOW(), NOW())
     ON CONFLICT (id) DO UPDATE
       SET name = EXCLUDED.name,
           status = EXCLUDED.status,
           description = EXCLUDED.description,
           graph_json = EXCLUDED.graph_json,
           updated_at = NOW()`,
    [
      id,
      name,
      '由场景包 expense.reimburse 自动维护，请勿手工修改图结构',
      JSON.stringify(workflowGraph),
    ],
  );
}
