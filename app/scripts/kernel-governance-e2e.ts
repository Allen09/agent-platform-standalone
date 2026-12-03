/**
 * P2 治理增强端到端验收（手工运行，不进入 pnpm test）
 *
 *   pnpm exec tsx scripts/kernel-governance-e2e.ts
 *
 * 覆盖：
 *   1) 场景包版本化：版本登记 / 校验和 / 批准 / 单场景回滚 / 被改写版本拒绝加载；
 *   2) 租户级场景开关：关闭后本租户被准入层拒绝并写审计，其它租户不受影响；
 *   3) 统一计量：工具出口与形态 runner 写入 tool_calls / cost_units / event_consumptions；
 *   4) LLM 成本按实例归集；
 *   5) 审批待办站内通知 + 超时升级真实改派（换人 + 审计 + 通知）；
 *   6) 死信积压可聚合（供 analytics 接口 / 告警指标使用）。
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

const TEAM = 't-p2-e2e';
const TENANT = 't-p2-e2e';
const ACme_TENANT = 't-p2-acme';
const EMPLOYEE = 'u-p2-employee';
const MANAGER = 'u-p2-manager';
const ADMIN = 'u-p2-admin';
const ACME_MEMBER = 'u-p2-acme-member';
const SCENARIO = 'expense.reimburse';

let failures = 0;
function check(name: string, ok: boolean, extra?: unknown): void {
  if (ok) console.log(`  PASS  ${name}`);
  else {
    failures += 1;
    console.error(`  FAIL  ${name}`, extra === undefined ? '' : JSON.stringify(extra));
  }
}
function evid(name: string, value: unknown): void {
  console.log(`  EVID  ${name}:`, JSON.stringify(value));
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function main(): Promise<void> {
  const { queryDb } = await import('@/lib/db');
  const kernel = await import('@/kernel');
  const { ensureKernelBooted, reloadKernelBootstrap } = await import('@/scenarios/bootstrap');
  const { sweepApprovals } = await import('@/shapes/e-human-gate');
  const { recordUsage } = await import('@/lib/llm/usage');

  const employee: KernelActor = { id: EMPLOYEE, role: 'member', teamId: TEAM, tenantId: TENANT };
  const acmeMember: KernelActor = {
    id: ACME_MEMBER,
    role: 'member',
    teamId: TEAM,
    tenantId: ACme_TENANT,
  };

  // ---------- 0. 测试账号（幂等） ----------
  await queryDb(
    `INSERT INTO teams (id, name, config) VALUES ($1, 'P2 E2E Team', $2::jsonb)
     ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config, updated_at = NOW()`,
    [TEAM, JSON.stringify({ manager_user_id: MANAGER })],
  );
  const users = [
    { id: EMPLOYEE, email: 'p2-employee@example.test', name: 'P2 员工', role: 'member', tenant: TENANT },
    { id: MANAGER, email: 'p2-manager@example.test', name: 'P2 经理', role: 'member', tenant: TENANT },
    { id: ADMIN, email: 'p2-admin@example.test', name: 'P2 管理员', role: 'admin', tenant: TENANT },
    { id: ACME_MEMBER, email: 'p2-acme@example.test', name: 'P2 Acme 员工', role: 'member', tenant: ACme_TENANT },
  ];
  for (const u of users) {
    await queryDb(
      `INSERT INTO users (id, email, display_name, role, status, team_id, tenant_id)
       VALUES ($1,$2,$3,$4,'active',$5,$6)
       ON CONFLICT (id) DO UPDATE
         SET email = EXCLUDED.email, display_name = EXCLUDED.display_name, role = EXCLUDED.role,
             status = 'active', team_id = EXCLUDED.team_id, tenant_id = EXCLUDED.tenant_id, updated_at = NOW()`,
      [u.id, u.email, u.name, u.role, TEAM, u.tenant],
    );
  }

  // ---------- 1. 场景包版本化 ----------
  console.log('\n[1] 场景包版本化与加载');
  // 可重复运行的前置：历史运行可能停在 1.0.0 或打满配额窗口
  await queryDb(`DELETE FROM kernel_quota_usage WHERE tenant_id = $1`, [TENANT]);
  await queryDb(
    `UPDATE kernel_scenario_versions SET is_current = FALSE WHERE scenario_key = $1`,
    [SCENARIO],
  );
  await queryDb(
    `UPDATE kernel_scenario_versions SET is_current = TRUE WHERE scenario_key = $1 AND version = '1.1.0'`,
    [SCENARIO],
  );
  await ensureKernelBooted();
  let pack = kernel.findAdmittedPack(SCENARIO);
  check('场景已准入', Boolean(pack));
  if (!pack) throw new Error('场景未准入');

  const versions = await kernel.listVersions(SCENARIO);
  const current = versions.find((v) => v.is_current);
  check('版本表登记了当前版本', Boolean(current), versions.map((v) => ({ v: v.version, s: v.status })));
  check('当前版本=内置版本 1.1.0', pack.manifest.version === '1.1.0', pack.manifest.version);
  check('当前版本校验和=manifest sha256', current?.checksum === kernel.manifestChecksum(pack.manifest));
  check('历史版本 1.0.0 已登记', versions.some((v) => v.version === '1.0.0'));
  evid('版本清单', versions.map((v) => ({ version: v.version, status: v.status, is_current: v.is_current, checksum: v.checksum.slice(0, 12) })));

  // 批准历史版本 → 回滚 → 重新加载
  const old = versions.find((v) => v.version === '1.0.0');
  if (old && old.status !== 'approved') {
    await kernel.approveVersion({ scenarioKey: SCENARIO, version: '1.0.0', actorId: ADMIN });
  }
  await kernel.rollbackVersion({ scenarioKey: SCENARIO, version: '1.0.0', actorId: ADMIN });
  await reloadKernelBootstrap();
  pack = kernel.findAdmittedPack(SCENARIO);
  check('回滚后加载的是 1.0.0 manifest', pack?.manifest.version === '1.0.0', pack?.manifest.version);
  const rolled = await kernel.startScenario(pack!, employee, {
    amount_cents: 4321,
    category: 'travel',
    invoice_no: `INV-P2-ROLLBACK-${Date.now()}`,
  });
  check('回滚版本仍可跑通形态 A（停在审批）', rolled.state === 'pending_manager', rolled.state);

  // 切回 1.1.0
  await kernel.rollbackVersion({ scenarioKey: SCENARIO, version: '1.1.0', actorId: ADMIN });
  await reloadKernelBootstrap();
  pack = kernel.findAdmittedPack(SCENARIO);
  check('回切后加载 1.1.0', pack?.manifest.version === '1.1.0');

  // 被改写的已批准版本必须拒绝加载
  const originalChecksum = kernel.manifestChecksum(pack!.manifest);
  await queryDb(
    `UPDATE kernel_scenario_versions SET checksum = 'tampered-checksum' WHERE scenario_key = $1 AND version = '1.1.0'`,
    [SCENARIO],
  );
  let tamperBlocked = false;
  try {
    await reloadKernelBootstrap();
  } catch (err) {
    tamperBlocked = err instanceof Error && /校验和不一致|VERSION_CHECKSUM|checksum/i.test(err.message);
  }
  evid('加载失败的 registry last_error', (await queryDb<{ last_error: string | null }>(
    `SELECT last_error FROM kernel_scenario_registry WHERE scenario_key = $1`,
    [SCENARIO],
  )).rows[0]);
  await queryDb(
    `UPDATE kernel_scenario_versions SET checksum = $2 WHERE scenario_key = $1 AND version = '1.1.0'`,
    [SCENARIO, originalChecksum],
  );
  await reloadKernelBootstrap();
  check('被改写的已批准版本被拒绝加载', tamperBlocked);

  // ---------- 2. 租户级场景开关 ----------
  console.log('\n[2] 租户级场景启停');
  await kernel.setTenantScenarioEnabled({ scenarioKey: SCENARIO, tenantId: ACme_TENANT, enabled: false, actorId: ADMIN });
  let deniedCode = '';
  try {
    await kernel.startScenario(pack!, acmeMember, { amount_cents: 100, category: 'other', invoice_no: 'INV-P2-ACME-1' });
  } catch (err) {
    deniedCode = kernel.isKernelError(err) ? err.code : 'UNKNOWN';
  }
  check('被关闭租户调用场景 → SCENARIO_TENANT_DISABLED', deniedCode === 'SCENARIO_TENANT_DISABLED', deniedCode);
  const deniedAudit = await queryDb<{ action: string; tenant_id: string }>(
    `SELECT action, tenant_id FROM kernel_audit_events
     WHERE tenant_id = $1 AND action = 'scenario.tenant_disabled' ORDER BY seq DESC LIMIT 1`,
    [ACme_TENANT],
  );
  evid('关闭租户的拒绝审计', deniedAudit.rows[0]);
  check('拒绝写入了租户审计', Boolean(deniedAudit.rows[0]));

  const other = await kernel.startScenario(pack!, employee, {
    amount_cents: 5200,
    category: 'travel',
    invoice_no: `INV-P2-OTHER-${Date.now()}`,
  });
  check('其它租户不受影响（仍可发起）', other.state === 'pending_manager', other.state);
  await kernel.setTenantScenarioEnabled({ scenarioKey: SCENARIO, tenantId: ACme_TENANT, enabled: true, actorId: ADMIN });
  evid('租户开关表', (await queryDb(`SELECT tenant_id, scenario_key, enabled FROM kernel_scenario_tenant_settings WHERE scenario_key = $1`, [SCENARIO])).rows);

  // ---------- 3. 统一计量 ----------
  console.log('\n[3] 统一计量账本');
  const bounded = await kernel.startScenario(pack!, employee, {
    mode: 'bounded',
    amount_cents: 88800,
    category: 'travel',
    invoice_no: `INV-P2-BOUNDED-${Date.now()}`,
    employee_user_id: EMPLOYEE,
  });
  const boundedLedger = await queryDb<{ metric: string; consumed: string }>(
    `SELECT metric, consumed FROM kernel_usage_ledger
     WHERE tenant_id = $1 AND instance_id = $2 ORDER BY metric ASC`,
    [TENANT, bounded.instanceId],
  );
  evid('形态 B 计量账本', boundedLedger.rows);
  check(
    '工具出口计入 tool_calls / cost_units',
    boundedLedger.rows.some((r) => r.metric === 'tool_calls' && Number(r.consumed) > 0) &&
      boundedLedger.rows.some((r) => r.metric === 'cost_units' && Number(r.consumed) > 0),
    boundedLedger.rows,
  );

  const eventRun = await kernel.startScenario(pack!, employee, {
    mode: 'event',
    events: [
      {
        eventKey: 'invoice.received',
        idempotencyKey: `p2-evt-${Date.now()}`,
        payload: { invoice_no: `INV-P2-EVT-${Date.now()}`, amount_cents: 6600, category: 'meal' },
      },
    ],
  });
  const eventLedger = await queryDb<{ metric: string; consumed: string }>(
    `SELECT metric, consumed FROM kernel_usage_ledger
     WHERE tenant_id = $1 AND instance_id = $2 AND metric = 'event_consumptions'`,
    [TENANT, eventRun.instanceId],
  );
  evid('形态 D 事件消费计量', eventLedger.rows);
  check('事件消费数由形态 runner 记账', Number(eventLedger.rows[0]?.consumed ?? 0) >= 1);

  const batchRun = await kernel.startScenario(pack!, employee, {
    mode: 'batch',
    items: [
      { item_key: 'p2-b1', input: { invoice_no: `INV-P2-B1-${Date.now()}`, amount_cents: 3300, category: 'travel' } },
      { item_key: 'p2-b2', input: { invoice_no: `INV-P2-B2-${Date.now()}`, amount_cents: 4400, category: 'meal' } },
    ],
  });
  const batchLedger = await queryDb<{ metric: string; consumed: string }>(
    `SELECT metric, consumed FROM kernel_usage_ledger
     WHERE tenant_id = $1 AND instance_id = $2 AND metric = 'cost_units'`,
    [TENANT, batchRun.instanceId],
  );
  evid('形态 F 成本单位计量', batchLedger.rows);
  check('批量成本单位由形态 runner 记账', Number(batchLedger.rows[0]?.consumed ?? 0) >= 2);

  // ---------- 4. LLM 成本按实例归集 ----------
  console.log('\n[4] LLM 成本按实例归集');
  await recordUsage({
    config: {
      id: 'e2e',
      modelName: 'e2e-model',
      provider: 'openai-compatible',
      baseUrl: '',
      apiKey: '',
      enabled: true,
      inputPrice: 3,
      outputPrice: 15,
    } as never,
    modelAlias: 'e2e-model',
    source: 'workflow',
    status: 'success',
    usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
    tenantId: TENANT,
    instanceId: bounded.instanceId,
    runId: 'e2e-run',
  });
  await sleep(150);
  const llm = await queryDb<{ calls: string; tokens: string; cost: string; tenant_id: string }>(
    `SELECT COUNT(*) AS calls, COALESCE(SUM(total_tokens),0) AS tokens,
            COALESCE(SUM(cost),0) AS cost, MIN(tenant_id) AS tenant_id
     FROM llm_usage_logs WHERE instance_id = $1`,
    [bounded.instanceId],
  );
  evid('实例 LLM 成本', llm.rows[0]);
  check('LLM 成本可按实例查询且归属租户', Number(llm.rows[0]?.cost ?? 0) > 0 && llm.rows[0]?.tenant_id === TENANT);
  const costUnits = await queryDb<{ consumed: string }>(
    `SELECT consumed FROM kernel_usage_ledger
     WHERE tenant_id = $1 AND instance_id = $2 AND metric = 'cost_units'`,
    [TENANT, bounded.instanceId],
  );
  evid('实例成本构成', {
    instance_id: bounded.instanceId,
    llm_cost: Number(llm.rows[0]?.cost ?? 0),
    cost_units: Number(costUnits.rows[0]?.consumed ?? 0),
  });

  // ---------- 5. 通知 + 超时升级改派 ----------
  console.log('\n[5] 审批通知与超时升级');
  const pendingRun = await kernel.startScenario(pack!, employee, {
    amount_cents: 128800,
    category: 'travel',
    invoice_no: `INV-P2-NOTIFY-${Date.now()}`,
  });
  const notifyResult = pendingRun.result as Record<string, unknown>;
  const approvalId = String(notifyResult.approval_id ?? '');
  const pendingNote = await queryDb<{ id: string; user_id: string; kind: string; title: string }>(
    `SELECT id, user_id, kind, title FROM kernel_notifications
     WHERE tenant_id = $1 AND resource_id = $2 AND kind = 'approval.pending' LIMIT 1`,
    [TENANT, approvalId],
  );
  evid('审批待办通知', pendingNote.rows[0]);
  check('审批开启后给 assignee 写站内通知', pendingNote.rows[0]?.user_id === MANAGER);
  const todoCount = await queryDb<{ total: string }>(
    `SELECT COUNT(*) AS total FROM kernel_approvals
     WHERE tenant_id = $1 AND status = 'pending' AND assignee_user_id = $2`,
    [TENANT, MANAGER],
  );
  evid('我的待办（pending=assignee 本人）', todoCount.rows[0]);
  check('我的待办查询有数据', Number(todoCount.rows[0]?.total ?? 0) >= 1);

  // 超时升级：1 秒后到期，扫描器应真实改派 assignee
  const escRun = await kernel.startScenario(pack!, employee, {
    amount_cents: 9900,
    category: 'meal',
    invoice_no: `INV-P2-ESC-${Date.now()}`,
  });
  const escInstanceId = escRun.instanceId;
  const { ctx } = await kernel.createKernelContext({
    pack: pack!,
    actor: employee,
    refs: { instanceId: escInstanceId, runId: `p2-esc-${Date.now()}` },
  });
  const escApproval = await ctx.approval.open({
    instanceId: escInstanceId,
    stepId: 'mgr',
    runId: `p2-esc-run-${Date.now()}`,
    nodeId: `p2-esc-node-${Date.now()}`,
    prompt: 'P2 超时升级用例',
    assigneeRule: 'org_manager',
    timeoutSeconds: 1,
    timeoutAction: 'escalate',
  });
  evid('升级前 assignee', escApproval.assigneeUserId);
  await sleep(1200);
  const sweep = await sweepApprovals();
  evid('超时扫描结果', sweep);
  const escalated = await queryDb<{ assignee_user_id: string; escalated_at: Date | null; status: string }>(
    `SELECT assignee_user_id, escalated_at, status FROM kernel_approvals WHERE id = $1 AND tenant_id = $2`,
    [escApproval.id, TENANT],
  );
  evid('升级后审批单', escalated.rows[0]);
  check('升级真正改派 assignee（换人）', escalated.rows[0]?.assignee_user_id !== MANAGER && Boolean(escalated.rows[0]?.assignee_user_id));
  check('升级后仍是 pending', escalated.rows[0]?.status === 'pending');
  const escAudit = await queryDb<{ action: string; payload: Record<string, unknown> }>(
    `SELECT action, payload FROM kernel_audit_events
     WHERE tenant_id = $1 AND action = 'approval.escalated' AND resource_id = $2 ORDER BY seq DESC LIMIT 1`,
    [TENANT, escApproval.id],
  );
  evid('升级审计', escAudit.rows[0]);
  check('升级写入审计且 reassigned=true', escAudit.rows[0]?.payload?.reassigned === true);
  const escNote = await queryDb<{ user_id: string; kind: string }>(
    `SELECT user_id, kind FROM kernel_notifications
     WHERE tenant_id = $1 AND resource_id = $2 AND kind = 'approval.escalated' LIMIT 1`,
    [TENANT, escApproval.id],
  );
  evid('升级通知', escNote.rows[0]);
  check('新 assignee 收到升级通知', Boolean(escNote.rows[0]));

  // ---------- 6. 死信积压（聚合与告警指标数据源） ----------
  console.log('\n[6] 死信积压聚合');
  // 构造真实死信：超标事件带了不存在的审批单 → 审批闸门拒绝并进 dead（可重投/告警）
  const deadRun = await kernel.startScenario(pack!, employee, {
    mode: 'event',
    events: [
      {
        eventKey: 'invoice.received',
        idempotencyKey: `p2-dead-${Date.now()}`,
        payload: {
          invoice_no: `INV-P2-DEAD-${Date.now()}`,
          amount_cents: 200_000,
          approval_id: 'kap_missing_approval',
        },
      },
    ],
  });
  const deadRow = await queryDb<{ status: string; last_error: string | null }>(
    `SELECT status, last_error FROM kernel_events
     WHERE tenant_id = $1 AND instance_id = $2 ORDER BY created_at DESC LIMIT 1`,
    [TENANT, deadRun.instanceId],
  );
  evid('死信事件', deadRow.rows[0]);
  check('审批闸门拒绝的事件进入死信', deadRow.rows[0]?.status === 'dead', deadRow.rows[0]);

  const dead = await queryDb<{ events: string; jobs: string }>(
    `SELECT
       (SELECT COUNT(*) FROM kernel_events WHERE tenant_id = $1 AND status = 'dead') AS events,
       (SELECT COUNT(*) FROM kernel_jobs WHERE tenant_id = $1 AND status = 'dead') AS jobs`,
    [TENANT],
  );
  evid('租户死信积压', dead.rows[0]);
  check('死信积压可按租户统计', Number(dead.rows[0]?.events ?? 0) >= 1);

  console.log(`\n结果：${failures === 0 ? '全部通过' : `${failures} 项失败`}`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
