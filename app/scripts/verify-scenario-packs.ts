/**
 * 三个验证场景包的可复现用例。
 *
 * 运行：
 *   pnpm db:init
 *   node --env-file=.env --import tsx ./scripts/verify-scenario-packs.ts
 *
 * 覆盖：
 *   1. analytics.insight：B 形态 + 数据集治理（租户行过滤 + 扫描预算拦截）
 *   2. device.ops：D 形态消费平台内模拟信号（不停机动作走审批）+ F 批量清扫部分成功
 *   3. batch.sim：F 形态 500 条部分成功，失败条目落人工待办
 */
import { randomUUID } from 'node:crypto';
import { getDbPool, queryDb } from '@/lib/db';
import { startScenario } from '@/kernel';
import type { KernelActor } from '@/kernel/contracts';
import { ensureKernelBooted } from '@/scenarios/bootstrap';
import { analyticsPack } from '@/scenarios/analytics';
import { devicePack } from '@/scenarios/device';
import { batchSimPack } from '@/scenarios/batchsim';

const TENANT = 't-default';
const ACTOR: KernelActor = {
  id: 'admin',
  role: 'admin',
  teamId: TENANT,
  tenantId: TENANT,
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT_FAILED: ${message}`);
}

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

interface AnalyticsResult {
  status?: string;
  answer?: string;
  sales?: {
    ok?: boolean;
    row_count?: number;
    region_count?: number;
    total_cents?: number;
    rows?: Array<{ region: string; total_cents: number; order_count: number }>;
  };
  scan_budget?: { blocked?: boolean; error_code?: string | null };
}

interface DeviceEventResult {
  status?: string;
  consumed?: number;
  awaiting_approval?: number;
  approval_ids?: string[];
  failed?: number;
}

interface DeviceCleanupResult {
  status?: string;
  batch_id?: string;
  total_items?: number;
  succeeded?: number;
  failed?: number;
  todos?: Array<{ item_key: string; approval_id: string }>;
}

interface BatchSimResult {
  status?: string;
  batch_status?: string;
  batch_id?: string;
  total_items?: number;
  succeeded?: number;
  failed?: number;
  todos?: Array<{ item_key: string; approval_id: string }>;
  failed_items?: Array<{ item_key: string; error: string | null }>;
}

async function main(): Promise<void> {
  const report: Record<string, unknown> = {};

  // ---------- 0. 准入：ensureKernelBooted 会执行 admitScenario ----------
  await ensureKernelBooted();
  const admitted = await queryDb<{ scenario_key: string; version: string; status: string; shapes: unknown }>(
    `SELECT scenario_key, version, status, shapes FROM kernel_scenario_registry
     WHERE scenario_key = ANY($1::text[]) ORDER BY scenario_key`,
    [['analytics.insight', 'batch.sim', 'device.ops']],
  );
  assert(admitted.rowCount === 3, `三个场景包都应完成准入，实际 ${admitted.rowCount}`);
  for (const row of admitted.rows) {
    assert(row.status === 'active', `${row.scenario_key} 准入状态应为 active，实际 ${row.status}`);
  }
  report.admission = admitted.rows;

  // ---------- 1. analytics：行过滤 + 扫描预算 ----------
  const analyticsRun = await startScenario(analyticsPack, ACTOR, {
    question: '本期各区域销售额如何？',
  });
  const analytics = analyticsRun.result as AnalyticsResult;

  assert(analytics.status === 'completed', `analytics 应 completed，实际 ${analytics.status}`);
  assert(analytics.sales?.ok === true, 'analytics.sales_query 应成功');
  assert(num(analytics.sales?.total_cents) === 250000, `租户行过滤后合计应为 250000，实际 ${analytics.sales?.total_cents}`);
  assert(analytics.sales?.region_count === 3, `应只看到 3 个区域，实际 ${analytics.sales?.region_count}`);
  assert(
    (analytics.sales?.rows ?? []).every((row) => row.total_cents !== 999999),
    't-other 的 999999 分不得出现在结果中',
  );
  assert(analytics.scan_budget?.blocked === true, '扫描预算探针应被拦截');
  assert(
    analytics.scan_budget?.error_code === 'DATASET_BUDGET_EXCEEDED',
    `预算错误码应为 DATASET_BUDGET_EXCEEDED，实际 ${analytics.scan_budget?.error_code}`,
  );

  const queryAudit = await queryDb<{
    dataset_key: string;
    phase: string;
    decision: string;
    error_code: string | null;
    sql_text: string | null;
  }>(
    `SELECT dataset_key, phase, decision, error_code, sql_text
     FROM kernel_query_audit
     WHERE tenant_id = $1 AND dataset_key = ANY($2::text[])
     ORDER BY seq DESC LIMIT 10`,
    [TENANT, ['analytics.sales', 'analytics.scan_probe']],
  );
  const salesAudit = queryAudit.rows.find(
    (row) => row.dataset_key === 'analytics.sales' && row.decision === 'allowed',
  );
  const probeDenied = queryAudit.rows.find(
    (row) => row.dataset_key === 'analytics.scan_probe' && row.decision === 'denied',
  );
  assert(salesAudit, 'sales 查询应有 allowed 审计');
  assert(probeDenied?.error_code === 'DATASET_BUDGET_EXCEEDED', 'probe 查询应有预算 denied 审计');
  assert(
    /tenant_id/i.test(salesAudit?.sql_text ?? ''),
    'sales 审计 SQL 应显示内核注入的 tenant_id 行过滤',
  );

  report.analytics = {
    status: analytics.status,
    answer: analytics.answer,
    row_count: analytics.sales?.row_count,
    region_count: analytics.sales?.region_count,
    total_cents: analytics.sales?.total_cents,
    rows: analytics.sales?.rows,
    scan_budget: analytics.scan_budget,
    audit: {
      sales_sql: salesAudit?.sql_text,
      probe_denied: probeDenied ? { error_code: probeDenied.error_code, phase: probeDenied.phase } : null,
    },
  };

  // ---------- 2. device：D 事件反应（审批）+ F 批量清扫 ----------
  const stamp = Date.now();
  await queryDb(`UPDATE scn_device_ops_signals SET status = 'stale', updated_at = NOW() WHERE status = 'pending'`);
  const highSignalKey = `devtest-${stamp}-high`;
  const lowSignalKey = `devtest-${stamp}-low`;
  await queryDb(
    `INSERT INTO scn_device_ops_signals
       (id, tenant_id, device_id, signal_key, action, severity, payload, status)
     VALUES
       ($1,$3,'press-01',$4,'adjust_load','critical',$6::jsonb,'pending'),
       ($2,$3,'press-02',$5,'collect_diagnostics','low',$7::jsonb,'pending')`,
    [
      `dsig_${stamp}_high`,
      `dsig_${stamp}_low`,
      TENANT,
      highSignalKey,
      lowSignalKey,
      JSON.stringify({ load: 0.92, threshold: 0.85 }),
      JSON.stringify({ cpu: 0.31 }),
    ],
  );

  const deviceEventRun = await startScenario(devicePack, ACTOR, {
    source: 'platform-simulated-signal',
  });
  const deviceEvent = deviceEventRun.result as DeviceEventResult;

  assert(deviceEvent.status === 'waiting_approval', `device 事件应 waiting_approval，实际 ${deviceEvent.status}`);
  assert((deviceEvent.approval_ids ?? []).length >= 1, '不停机 adjust_load 应生成至少一条审批');
  const signalsAfter = await queryDb<{ signal_key: string; status: string }>(
    `SELECT signal_key, status FROM scn_device_ops_signals WHERE tenant_id = $1 AND signal_key = ANY($2::text[])`,
    [TENANT, [highSignalKey, lowSignalKey]],
  );
  const highStatus = signalsAfter.rows.find((row) => row.signal_key === highSignalKey)?.status;
  const lowStatus = signalsAfter.rows.find((row) => row.signal_key === lowSignalKey)?.status;
  assert(highStatus === 'awaiting_approval', `高风险信号应停在 awaiting_approval，实际 ${highStatus}`);
  assert(lowStatus === 'applied', `低风险诊断信号应自动 applied，实际 ${lowStatus}`);

  const deviceApproval = await queryDb<{ id: string; prompt: string | null; status: string }>(
    `SELECT id, prompt, status FROM kernel_approvals
     WHERE scenario_key = 'device.ops' AND status = 'pending'
     ORDER BY created_at DESC LIMIT 1`,
  );
  assert(deviceApproval.rowCount === 1, 'device.ops 应有待审批单');
  assert(
    (deviceApproval.rows[0]?.prompt ?? '').includes('调整负载'),
    '审批提示应说明是不停机调整负载动作',
  );

  const autoAction = await queryDb<{ action_name: string; status: string }>(
    `SELECT action_name, status FROM scn_device_ops_actions
     WHERE tenant_id = $1 AND signal_key = $2
     LIMIT 1`,
    [TENANT, lowSignalKey],
  );
  assert(autoAction.rowCount === 1, '低风险信号应写入动作留痕');
  assert(autoAction.rows[0]?.status === 'applied', '低风险信号动作状态应为 applied');

  const deviceCleanupRun = await startScenario(devicePack, ACTOR, {
    mode: 'batch_sweep',
    items: [
      { item_key: 'clean-ok-1', input: { device_id: 'press-03', signal_key: 'clean-ok-1', severity: 'low' } },
      {
        item_key: 'clean-bad-1',
        input: { device_id: 'press-bad', signal_key: 'clean-bad-1', severity: 'critical' },
      },
    ],
  });
  const deviceCleanup = deviceCleanupRun.result as DeviceCleanupResult;

  assert(deviceCleanup.status === 'waiting_approval', `device 清扫应 waiting_approval，实际 ${deviceCleanup.status}`);
  assert(deviceCleanup.succeeded === 1 && deviceCleanup.failed === 1, 'device 清扫应为 1 成功 / 1 失败');
  assert((deviceCleanup.todos ?? []).length === 1, '失败条目应生成 1 条人工待办');
  const cleanupTodo = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_approvals
     WHERE run_id = $1 AND scenario_key = 'device.ops' AND status = 'pending'`,
    [deviceCleanup.batch_id],
  );
  assert(Number(cleanupTodo.rows[0]?.count ?? 0) === 1, 'device 清扫审批单数量应为 1');

  report.device = {
    event: {
      status: deviceEvent.status,
      consumed: deviceEvent.consumed,
      awaiting_approval: deviceEvent.awaiting_approval,
      approval_ids: deviceEvent.approval_ids,
    },
    signals: { high: highStatus, low: lowStatus },
    approval: {
      id: deviceApproval.rows[0]?.id,
      prompt: deviceApproval.rows[0]?.prompt,
      status: deviceApproval.rows[0]?.status,
    },
    auto_action: autoAction.rows[0] ?? null,
    cleanup: {
      status: deviceCleanup.status,
      batch_id: deviceCleanup.batch_id,
      succeeded: deviceCleanup.succeeded,
      failed: deviceCleanup.failed,
      todos: deviceCleanup.todos,
    },
  };

  // ---------- 3. batch.sim：500 条部分成功 + 人工待办 ----------
  const simRun = await startScenario(batchSimPack, ACTOR, { count: 500 });
  const sim = simRun.result as BatchSimResult;
  assert(sim.status === 'waiting_approval', `batch.sim 应为 waiting_approval（待人工处理），实际 ${sim.status}`);
  assert(sim.batch_status === 'partial', `batch.sim 批次结果应 partial，实际 ${sim.batch_status}`);
  assert(sim.total_items === 500, `batch.sim 总条目应为 500，实际 ${sim.total_items}`);
  assert(sim.succeeded === 495, `batch.sim 成功数应为 495，实际 ${sim.succeeded}`);
  assert(sim.failed === 5, `batch.sim 失败数应为 5，实际 ${sim.failed}`);
  assert((sim.todos ?? []).length === 5, `batch.sim 人工待办应为 5，实际 ${(sim.todos ?? []).length}`);
  assert(
    (sim.failed_items ?? []).every((item) => item.item_key.endsWith('99')),
    '失败条目应命中模拟故障规则（99/199/299/399/499）',
  );

  const simApprovals = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_approvals
     WHERE run_id = $1 AND scenario_key = 'batch.sim' AND status = 'pending'`,
    [sim.batch_id],
  );
  const simTodos = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM scn_batch_sim_todos WHERE batch_id = $1`,
    [sim.batch_id],
  );
  assert(Number(simApprovals.rows[0]?.count ?? 0) === 5, 'batch.sim 待审批数量应为 5');
  assert(Number(simTodos.rows[0]?.count ?? 0) === 5, 'batch.sim todo 表数量应为 5');

  report.batchSim = {
    status: sim.status,
    batch_status: sim.batch_status,
    batch_id: sim.batch_id,
    total_items: sim.total_items,
    succeeded: sim.succeeded,
    failed: sim.failed,
    failed_items: sim.failed_items,
    todos: sim.todos,
    pending_approvals: Number(simApprovals.rows[0]?.count ?? 0),
    todo_rows: Number(simTodos.rows[0]?.count ?? 0),
  };

  report.runId = randomUUID();
  console.log(JSON.stringify(report, null, 2));
}

main()
  .then(async () => {
    await getDbPool().end();
  })
  .catch(async (err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    await getDbPool().end();
    process.exitCode = 1;
  });
