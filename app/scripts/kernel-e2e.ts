/**
 * K1 端到端验收脚本（手工运行，不进入 pnpm test）
 *
 *   pnpm dlx tsx scripts/kernel-e2e.ts
 *
 * 验证链路：
 *   场景准入 → 形态 A 跑到 human 停住 → 内核开审批单（durable deadline）
 *   → viewer 越权被拒 → manager 批准 → 引擎后台恢复 → run 成功
 *   → 场景钩子收敛业务状态 → 审计链校验通过 + 旧 audit_logs 双写
 *
 * 同时验证：策略拒绝、重复审批 CAS、审计 append-only（UPDATE 无效）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { KernelActor } from '@/kernel';

function loadEnvFile(file: string): void {
  if (!existsSync(file)) return;
  for (const rawLine of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    if (!/^['"]/.test(value)) value = value.replace(/\s+#.*$/, '');
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

loadEnvFile(resolve(process.cwd(), '.env'));
loadEnvFile(resolve(process.cwd(), '.env.local'));

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL 缺失，无法运行端到端脚本');
  process.exit(1);
}

// 每次运行使用独立账号/团队，避免业务配额（runs 上限）导致脚本不可重复重放
const RUN_STAMP = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
const TEAM_ID = `t-kernel-e2e-${RUN_STAMP}`;
const EMPLOYEE_ID = `u-kernel-e2e-employee-${RUN_STAMP}`;
const MANAGER_ID = `u-kernel-e2e-manager-${RUN_STAMP}`;
const VIEWER_ID = `u-kernel-e2e-viewer-${RUN_STAMP}`;
const ADMIN_ID = `u-kernel-e2e-admin-${RUN_STAMP}`;
const SCENARIO_KEY = 'expense.reimburse';

let failures = 0;
function check(name: string, ok: boolean, extra?: unknown): void {
  if (ok) {
    console.log(`  PASS  ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL  ${name}`, extra === undefined ? '' : JSON.stringify(extra));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function main(): Promise<void> {
  const { queryDb } = await import('@/lib/db');
  const {
    createKernelContext,
    findAdmittedPack,
    isKernelError,
    startScenario,
  } = await import('@/kernel');
  const { createAuditApi } = await import('@/kernel/audit');
  const { decideApproval, sweepApprovals } = await import('@/shapes/e-human-gate');
  const { ensureKernelBooted } = await import('@/scenarios/bootstrap');

  // ---------- 0. 测试账号（幂等） ----------
  await queryDb(
    `INSERT INTO teams (id, name, config) VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config, updated_at = NOW()`,
    [TEAM_ID, `Kernel E2E Team ${RUN_STAMP}`, JSON.stringify({ manager_user_id: MANAGER_ID })],
  );
  const users: Array<{ id: string; email: string; name: string; role: string }> = [
    { id: EMPLOYEE_ID, email: `kernel-e2e-employee-${RUN_STAMP}@example.test`, name: 'E2E 员工', role: 'member' },
    { id: MANAGER_ID, email: `kernel-e2e-manager-${RUN_STAMP}@example.test`, name: 'E2E 经理', role: 'member' },
    { id: VIEWER_ID, email: `kernel-e2e-viewer-${RUN_STAMP}@example.test`, name: 'E2E 只读', role: 'viewer' },
    { id: ADMIN_ID, email: `kernel-e2e-admin-${RUN_STAMP}@example.test`, name: 'E2E 管理员', role: 'admin' },
  ];
  for (const u of users) {
    await queryDb(
      `INSERT INTO users (id, email, display_name, role, status, team_id, tenant_id)
       VALUES ($1,$2,$3,$4,'active',$5,$5)
       ON CONFLICT (id) DO UPDATE
         SET email = EXCLUDED.email, display_name = EXCLUDED.display_name,
             role = EXCLUDED.role, status = 'active', team_id = EXCLUDED.team_id,
             tenant_id = EXCLUDED.tenant_id, updated_at = NOW()`,
      [u.id, u.email, u.name, u.role, TEAM_ID],
    );
  }

  const employee: KernelActor = { id: EMPLOYEE_ID, role: 'member', teamId: TEAM_ID, tenantId: TEAM_ID, email: users[0].email };
  const manager: KernelActor = { id: MANAGER_ID, role: 'member', teamId: TEAM_ID, tenantId: TEAM_ID, email: users[1].email };
  const viewer: KernelActor = { id: VIEWER_ID, role: 'viewer', teamId: TEAM_ID, tenantId: TEAM_ID, email: users[2].email };

  // ---------- 1. 准入 ----------
  console.log('\n[1] 场景准入');
  await ensureKernelBooted();
  const pack = findAdmittedPack(SCENARIO_KEY);
  check('场景已准入 registry', Boolean(pack));
  if (!pack) throw new Error('场景未准入，后续无法继续');

  const registry = await queryDb<{ status: string; enabled: boolean; last_error: string | null }>(
    `SELECT status, enabled, last_error FROM kernel_scenario_registry WHERE scenario_key = $1`,
    [SCENARIO_KEY],
  );
  check('registry.status=active 且 enabled', registry.rows[0]?.status === 'active' && registry.rows[0]?.enabled === true, registry.rows[0]);

  const wf = await queryDb<{ id: string }>(`SELECT id FROM workflows WHERE id = 'wf-expense-fill'`);
  check('场景工作流定义已装载', Boolean(wf.rows[0]));

  // ---------- 2. 形态 A 提交，停在审批 ----------
  console.log('\n[2] 提交报销（形态 A → 等待态）');
  const started = await startScenario(pack, employee, {
    amount_cents: 128800,
    category: 'travel',
    invoice_no: 'INV-E2E-001',
    employee_user_id: EMPLOYEE_ID,
  });
  const startedResult = started.result as Record<string, unknown>;
  check('入口返回 waiting_approval', startedResult?.status === 'waiting_approval', startedResult);
  check('实例状态 pending_manager', started.state === 'pending_manager', started.state);

  const approvalId = String(startedResult?.approval_id ?? '');
  const runId = String(startedResult?.run_id ?? '');
  const claimId = String(startedResult?.claim_id ?? '');
  check('approval/run/claim 三 id 齐全', Boolean(approvalId && runId && claimId));

  const approvalRow = await queryDb<{
    assignee_user_id: string;
    deadline_at: Date | null;
    status: string;
    node_id: string;
    draft_version: number;
  }>(
    `SELECT assignee_user_id, deadline_at, status, node_id, draft_version
     FROM kernel_approvals WHERE id = $1`,
    [approvalId],
  );
  check('审批人=组织负责人', approvalRow.rows[0]?.assignee_user_id === MANAGER_ID, approvalRow.rows[0]);
  check('审批有 durable deadline', Boolean(approvalRow.rows[0]?.deadline_at));
  const nodeId = String(approvalRow.rows[0]?.node_id ?? '');

  const runRow = await queryDb<{ status: string }>(
    `SELECT status FROM shape_a_runs WHERE run_id = $1`,
    [runId],
  );
  check('run 状态 waiting_human', runRow.rows[0]?.status === 'waiting_human', runRow.rows[0]);
  const legacyRunRow = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM workflow_runs WHERE id = $1`,
    [runId],
  );
  check('旧 workflow_runs 未写入（只落内核）', Number(legacyRunRow.rows[0]?.n) === 0, legacyRunRow.rows[0]);

  const claimRow = await queryDb<{ status: string }>(
    `SELECT status FROM scn_expense_reimburse_claims WHERE id = $1`,
    [claimId],
  );
  check('业务表 scn_expense_reimburse_claims=pending_manager', claimRow.rows[0]?.status === 'pending_manager', claimRow.rows[0]);

  const shapeRow = await queryDb<{ status: string }>(
    `SELECT status FROM shape_a_runs WHERE run_id = $1`,
    [runId],
  );
  check('shape_a_runs 已登记 run', shapeRow.rows[0]?.status === 'waiting_human', shapeRow.rows[0]);

  // ---------- 3. 策略拒绝 ----------
  console.log('\n[3] 策略拒绝（金额 0）');
  const rejectedStart = await startScenario(pack, employee, {
    amount_cents: 0,
    category: 'travel',
    invoice_no: 'INV-E2E-BAD',
  });
  const rejectedResult = rejectedStart.result as Record<string, unknown>;
  check('策略拒绝返回 rejected', rejectedResult?.status === 'rejected', rejectedResult);
  check('拒绝实例进入 rejected 状态', rejectedStart.state === 'rejected', rejectedStart.state);
  const badClaim = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_approvals WHERE instance_id = $1`,
    [rejectedStart.instanceId],
  );
  check('策略拒绝不产生审批单', badClaim.rows[0]?.count === '0', badClaim.rows[0]);

  // ---------- 4. viewer 越权 ----------
  console.log('\n[4] viewer 越权审批');
  const { ctx: viewerCtx } = await createKernelContext({
    pack,
    actor: viewer,
    refs: { instanceId: started.instanceId, runId },
  });
  let viewerDenied = false;
  try {
    await decideApproval(viewerCtx, pack, { approvalId, decision: 'approve' });
  } catch (err) {
    viewerDenied = isKernelError(err) && err.code === 'APPROVAL_FORBIDDEN';
    if (!viewerDenied) console.error('    未预期错误:', err);
  }
  check('viewer 被 APPROVAL_FORBIDDEN 拒绝', viewerDenied);

  const stillPending = await queryDb<{ status: string }>(
    `SELECT status FROM kernel_approvals WHERE id = $1`,
    [approvalId],
  );
  check('越权后审批仍 pending', stillPending.rows[0]?.status === 'pending', stillPending.rows[0]);

  const deniedAudit = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events
     WHERE action = 'approval.denied' AND resource_id = $1`,
    [approvalId],
  );
  check('越权已写入 denied 审计', Number(deniedAudit.rows[0]?.count ?? 0) >= 1);

  // ---------- 5. manager 批准 ----------
  console.log('\n[5] manager 批准并恢复运行');
  const { ctx: managerCtx } = await createKernelContext({
    pack,
    actor: manager,
    refs: { instanceId: started.instanceId, runId },
  });
  const decided = await decideApproval(managerCtx, pack, {
    approvalId,
    decision: 'approve',
    comment: 'E2E 批准',
    expectedVersion: Number(approvalRow.rows[0]?.draft_version ?? 0),
  });
  check('审批落账 approved', decided.approval.status === 'approved', decided.approval.status);
  check('handler 已收敛业务状态', (decided.handlerResult as Record<string, unknown>)?.status === 'approved', decided.handlerResult);

  let finalRunStatus = '';
  for (let i = 0; i < 40; i += 1) {
    // 双轨切换后：形态 A 的运行记录只落内核（shape_a_runs + kernel_instances），不再写 workflow_runs
    const { rows } = await queryDb<{ status: string }>(
      `SELECT status FROM shape_a_runs WHERE run_id = $1`,
      [runId],
    );
    finalRunStatus = String(rows[0]?.status ?? '');
    if (finalRunStatus === 'success' || finalRunStatus === 'failed') break;
    await sleep(250);
  }
  check('后台恢复后 run 成功', finalRunStatus === 'success', finalRunStatus);

  const afterClaim = await queryDb<{ status: string }>(
    `SELECT status FROM scn_expense_reimburse_claims WHERE id = $1`,
    [claimId],
  );
  check('业务单状态 approved', afterClaim.rows[0]?.status === 'approved', afterClaim.rows[0]);

  const afterInstance = await queryDb<{ state: string; outcome: string | null }>(
    `SELECT state, outcome FROM kernel_instances WHERE id = $1`,
    [started.instanceId],
  );
  check(
    '实例终态 approved/succeeded',
    afterInstance.rows[0]?.state === 'approved' && afterInstance.rows[0]?.outcome === 'succeeded',
    afterInstance.rows[0],
  );

  // ---------- 6. 重复审批 CAS ----------
  console.log('\n[6] 重复审批（CAS）');
  let conflict = false;
  try {
    await decideApproval(managerCtx, pack, { approvalId, decision: 'reject' });
  } catch (err) {
    conflict = isKernelError(err) && err.code === 'APPROVAL_NOT_PENDING';
  }
  check('第二次决策被 APPROVAL_NOT_PENDING 拒绝', conflict);

  // ---------- 6.5 审批超时自动拒绝（durable deadline 兜底扫描） ----------
  console.log('\n[6.5] 审批超时自动拒绝');
  const timeoutStart = await startScenario(pack, employee, {
    amount_cents: 5000,
    category: 'meal',
    invoice_no: 'INV-E2E-TIMEOUT',
  });
  const timeoutResult = timeoutStart.result as Record<string, unknown>;
  const timeoutApprovalId = String(timeoutResult?.approval_id ?? '');
  const timeoutRunId = String(timeoutResult?.run_id ?? '');
  const timeoutClaimId = String(timeoutResult?.claim_id ?? '');
  check('超时用例已停在审批', timeoutResult?.status === 'waiting_approval', timeoutResult);

  // 模拟已过期：队列任务仍在未来，靠 deadline 兜底扫描命中
  await queryDb(
    `UPDATE kernel_approvals SET deadline_at = NOW() - INTERVAL '1 minute' WHERE id = $1`,
    [timeoutApprovalId],
  );
  const swept = await sweepApprovals();
  check('兜底扫描产生超时决策', swept.decided >= 1, swept);

  const timeoutApproval = await queryDb<{ status: string; decided_by: string | null }>(
    `SELECT status, decided_by FROM kernel_approvals WHERE id = $1`,
    [timeoutApprovalId],
  );
  check('超时审批自动 rejected', timeoutApproval.rows[0]?.status === 'rejected', timeoutApproval.rows[0]);
  check('超时决策人=system', timeoutApproval.rows[0]?.decided_by === 'system', timeoutApproval.rows[0]);

  let timeoutRunStatus = '';
  for (let i = 0; i < 40; i += 1) {
    const { rows } = await queryDb<{ status: string }>(
      `SELECT status FROM shape_a_runs WHERE run_id = $1`,
      [timeoutRunId],
    );
    timeoutRunStatus = String(rows[0]?.status ?? '');
    if (timeoutRunStatus === 'success' || timeoutRunStatus === 'failed') break;
    await sleep(250);
  }
  check('超时后 run 失败（on_reject=abort）', timeoutRunStatus === 'failed', timeoutRunStatus);

  const timeoutClaim = await queryDb<{ status: string }>(
    `SELECT status FROM scn_expense_reimburse_claims WHERE id = $1`,
    [timeoutClaimId],
  );
  check('超时后业务单 rejected', timeoutClaim.rows[0]?.status === 'rejected', timeoutClaim.rows[0]);

  const timeoutInstance = await queryDb<{ state: string; outcome: string | null }>(
    `SELECT state, outcome FROM kernel_instances WHERE id = $1`,
    [timeoutStart.instanceId],
  );
  check(
    '超时后实例 rejected/failed',
    timeoutInstance.rows[0]?.state === 'rejected' && timeoutInstance.rows[0]?.outcome === 'failed',
    timeoutInstance.rows[0],
  );

  // ---------- 7. 审计链 + 双写 + append-only ----------
  console.log('\n[7] 审计');
  const audit = createAuditApi({ scenarioKey: SCENARIO_KEY });
  const verified = await audit.verify(0);
  check('哈希链校验通过', verified.ok === true, verified);

  const createdAudit = await queryDb<{ id: string; hash: string; action: string }>(
    `SELECT id, hash, action FROM kernel_audit_events
     WHERE action = 'expense.claim.created' AND resource_id = $1
     ORDER BY seq DESC LIMIT 1`,
    [claimId],
  );
  check('业务审计事件存在', Boolean(createdAudit.rows[0]));
  const legacy = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM audit_logs
     WHERE action = 'expense.claim.created' AND detail->>'kernel_event_id' = $1`,
    [createdAudit.rows[0]?.id ?? ''],
  );
  check('旧 audit_logs 双写命中', Number(legacy.rows[0]?.count ?? 0) >= 1, legacy.rows[0]);

  const tamper = await queryDb(
    `UPDATE kernel_audit_events SET action = 'tampered' WHERE id = $1`,
    [createdAudit.rows[0]?.id ?? ''],
  );
  check('UPDATE 被 append-only 规则拦截（影响 0 行）', tamper.rowCount === 0, { rowCount: tamper.rowCount });
  const afterTamper = await queryDb<{ action: string }>(
    `SELECT action FROM kernel_audit_events WHERE id = $1`,
    [createdAudit.rows[0]?.id ?? ''],
  );
  check('事件内容未被篡改', afterTamper.rows[0]?.action === 'expense.claim.created', afterTamper.rows[0]);
  const reVerified = await audit.verify(0);
  check('篡改尝试后哈希链仍通过', reVerified.ok === true, reVerified);

  // ---------- 8. node 参数已透传（供路由复用） ----------
  check('审批 node_id 可反查', Boolean(nodeId));

  console.log(`\n结果：${failures === 0 ? '全部通过' : `${failures} 项失败`}`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('\nE2E 运行失败:', err);
  process.exitCode = 1;
});
