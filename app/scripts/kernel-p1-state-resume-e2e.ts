/**
 * P1-6 声明式状态机 + 断点续跑验收脚本（手工运行，不进入 pnpm test）
 *
 *   # 1) 停服后先制造两次真实崩溃（各自进程 exit 137）
 *   $env:KERNEL_FAULT_INJECT='1'; pnpm dlx tsx scripts/kernel-p1-resume-crash.ts
 *   $env:RESUME_SUFFIX='rollback'; pnpm dlx tsx scripts/kernel-p1-resume-crash.ts
 *   # 2) 构建并启动服务后运行本脚本
 *   pnpm dlx tsx scripts/kernel-p1-state-resume-e2e.ts
 *
 * 覆盖：
 *   A. 声明式状态机：合法转换放行；跳转 / 事件不匹配 / 缺事件 / guard 不通过 → 拒绝且状态不变，写审计；
 *   B. 断点续跑（真实重启）：崩溃后 checkpoint 保留当前步骤 + 副作用清单；
 *      服务重启后 HTTP 恢复 → 从断点继续，已完成步骤不重跑、不重复产生外部副作用；
 *   C. 恢复与形态 C 补偿衔接：状态未知时先查真实状态，rollback=true 走补偿；
 *   D. HTTP 状态码与关键字段、数据库行数、审计记录。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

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

const BASE = process.env.P1_E2E_BASE_URL ?? 'http://localhost:3000';
const TENANT = 't-default';
const ACTOR = { id: 'u-state-e2e', role: 'member' as const, teamId: null, tenantId: TENANT };

let failures = 0;
function check(name: string, ok: boolean, extra?: unknown): void {
  if (ok) {
    console.log(`  PASS  ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL  ${name}`, extra === undefined ? '' : JSON.stringify(extra));
  }
}

function evidence(label: string, value: unknown): void {
  console.log(`  EVID  ${label}: ${JSON.stringify(value)}`);
}

async function login(email: string, password: string): Promise<string> {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  check(`登录 ${email} 返回 200`, res.status === 200, { status: res.status, body });
  const raw = res.headers.getSetCookie?.() ?? [];
  const fallback = res.headers.get('set-cookie');
  const cookies = raw.length > 0 ? raw : fallback ? [fallback] : [];
  return cookies.map((item) => item.split(';')[0]).join('; ');
}

interface HttpResult {
  status: number;
  json: Record<string, unknown>;
}

async function postJson(cookie: string, path: string, body: Record<string, unknown>): Promise<HttpResult> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

function dataOf(result: HttpResult): Record<string, unknown> {
  return (result.json.data ?? {}) as Record<string, unknown>;
}

interface CrashState {
  instanceId: string;
  suffix: string;
  invoice_no: string;
  tenant: string;
  file: string;
}

function readCrashStates(): CrashState[] {
  const dir = resolve(process.cwd(), 'var');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^resume-.*\.json$/.test(name))
    .map((name) => {
      const file = resolve(dir, name);
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Omit<CrashState, 'file'>;
      return { ...parsed, file };
    })
    .sort((a, b) => statSync(b.file).mtimeMs - statSync(a.file).mtimeMs);
}

/** A. 声明式状态机（内核实例 API 直测，evidence 来自真实数据库行与审计） */
async function stateMachineChecks(): Promise<void> {
  console.log('\n[A] 声明式状态机');
  const { queryDb } = await import('@/lib/db');
  const { createAuditApi } = await import('@/kernel/audit');
  const { createInstanceApi } = await import('@/kernel/instances');
  const { admitScenario } = await import('@/kernel/scenario/admission');

  const manifest = {
    key: 'demo.statemachine',
    version: '1.0.0',
    kernel_api: '>=1.0.0 <2.0.0',
    gate: { policy: 'demo.statemachine.guard', version: 1, on_reject: 'rejected' },
    primary_shape: 'A',
    entry: 'on_entry',
    flows: [{ key: 'default', default: true, steps: [{ step: 'a1' }] }],
    shapes: [{ id: 'a1', type: 'A', workflow_id: 'wf-demo-state' }],
    capabilities: ['instances', 'identity', 'authz', 'audit', 'trace'],
    permissions: {
      resource_types: ['demo_state_item'],
      actions: [{ name: 'demo.state.write', mode: 'write' }],
      org_scope: false,
    },
    policies: [
      {
        key: 'demo.statemachine.guard',
        version: 1,
        safety_level: 'low',
        rules: [{ field: 'amount', op: 'lte', value: 1_000_000 }],
        default: 'reject',
      },
    ],
    quotas: [],
    audit_events: [
      { category: 'created', action: 'demo.created' },
      { category: 'state_changed', action: 'demo.state_changed' },
      { category: 'denied', action: 'demo.denied' },
      { category: 'decision', action: 'demo.decision' },
    ],
    states: ['draft', 'submitted', 'done', 'rejected'],
    initial_state: 'draft',
    terminal_states: ['done', 'rejected'],
    transitions: [
      { from: 'draft', event: 'submit', to: 'submitted' },
      {
        from: 'submitted',
        event: 'approve',
        to: 'done',
        guard: { field: 'decision', op: 'eq', value: 'approve' },
      },
      { from: 'draft', event: 'reject', to: 'rejected' },
    ],
    tables: ['scn_demo_statemachine_items'],
  };
  await queryDb(
    `CREATE TABLE IF NOT EXISTS public.scn_demo_statemachine_items (
       id TEXT PRIMARY KEY,
       tenant_id TEXT NOT NULL DEFAULT 't-default',
       created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
  );
  const pack = {
    manifest,
    handlers: { on_entry: async () => ({ ok: true }) },
    tools: {},
    compensations: {},
  };
  const admission = await admitScenario(pack as never, { enforcePolicy: true });
  check('演示包（含 transitions）准入通过', admission.admitted === true, admission);

  const audit = createAuditApi({ scenarioKey: manifest.key, tenantId: TENANT });
  const api = createInstanceApi({ manifest: manifest as never, audit, tenantId: TENANT });
  const instance = await api.create({ payload: { title: 'demo' }, actor: ACTOR });

  const illegal = async (
    label: string,
    to: string,
    opts?: { event?: string; context?: Record<string, unknown> },
  ): Promise<string> => {
    try {
      await api.transition(instance.id, to, { actor: ACTOR, reason: label, ...opts });
      return '';
    } catch (err) {
      return (err as { code?: string }).code ?? 'UNKNOWN';
    }
  };

  // 合法：draft --submit--> submitted
  const submitted = await api.transition(instance.id, 'submitted', {
    actor: ACTOR,
    reason: 'submit',
    event: 'submit',
  });
  evidence('合法转换', { from: 'draft', event: 'submit', to: submitted.state });
  check('合法转换放行', submitted.state === 'submitted', submitted);

  // 非法 1：跳转 submitted → rejected（转换表未声明）
  const jumpCode = await illegal('jump', 'rejected', { event: 'reject' });
  evidence('跳转被拒', jumpCode);
  check('跳转被拒（STATE_TRANSITION_INVALID）', jumpCode === 'STATE_TRANSITION_INVALID', jumpCode);

  // 非法 2：事件不匹配
  const eventCode = await illegal('event-mismatch', 'done', { event: 'submit' });
  evidence('事件不匹配被拒', eventCode);
  check('事件不匹配被拒', eventCode === 'STATE_TRANSITION_INVALID', eventCode);

  // 非法 3：缺事件
  const noEventCode = await illegal('no-event', 'done');
  evidence('缺事件被拒', noEventCode);
  check('缺事件被拒（STATE_EVENT_REQUIRED）', noEventCode === 'STATE_EVENT_REQUIRED', noEventCode);

  // 非法 4：guard 不通过
  const guardCode = await illegal('guard', 'done', { event: 'approve', context: { decision: 'hold' } });
  evidence('guard 不通过被拒', guardCode);
  check('guard 不通过被拒', guardCode === 'STATE_TRANSITION_INVALID', guardCode);

  const stateNow = await api.get(instance.id);
  evidence('拒绝后实例状态', stateNow?.state);
  check('非法转换不写入状态', stateNow?.state === 'submitted', stateNow);

  const deniedRows = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_audit_events
     WHERE tenant_id = $1 AND action = 'instance.transition_denied' AND instance_id = $2`,
    [TENANT, instance.id],
  );
  evidence('transition_denied 审计条数', deniedRows.rows[0]?.n ?? 0);
  check('非法转换全部留痕', Number(deniedRows.rows[0]?.n ?? 0) === 4, deniedRows.rows[0]);

  // 合法：guard 通过
  const approved = await api.transition(instance.id, 'done', {
    actor: ACTOR,
    reason: 'approve',
    event: 'approve',
    context: { decision: 'approve' },
  });
  evidence('guard 通过转换', { to: approved.state });
  check('guard 通过后放行', approved.state === 'done', approved);
}

/** B. 断点续跑（真实重启后的 HTTP 恢复） */
async function resumeChecks(cookie: string): Promise<void> {
  console.log('\n[B] 断点续跑（真实重启）');
  const { queryDb } = await import('@/lib/db');
  const states = readCrashStates();
  evidence('崩溃实例文件', states.map((s) => ({ suffix: s.suffix, instance: s.instanceId })));
  if (states.length === 0) {
    check('存在崩溃实例（先运行 kernel-p1-resume-crash.ts）', false);
    return;
  }

  const continueState = states.find((s) => s.suffix !== 'rollback') ?? states[0];
  const rollbackState = states.find((s) => s.suffix === 'rollback') ?? null;

  const ledgerRows = async (instanceId: string) =>
    queryDb<{ idempotency_key: string; status: string }>(
      `SELECT idempotency_key, status FROM scn_expense_reimburse_ledger
       WHERE tenant_id = $1 AND instance_id = $2 ORDER BY idempotency_key`,
      [TENANT, instanceId],
    );
  const instanceRow = async (instanceId: string) =>
    queryDb<{ state: string; outcome: string | null; closed_at: string | null }>(
      `SELECT state, outcome, closed_at FROM kernel_instances WHERE tenant_id = $1 AND id = $2`,
      [TENANT, instanceId],
    );
  const resumeAudits = async (instanceId: string) =>
    queryDb<{ action: string; payload: Record<string, unknown>; created_at: string }>(
      `SELECT action, payload, created_at FROM kernel_audit_events
       WHERE tenant_id = $1 AND instance_id = $2 AND action LIKE 'checkpoint.%'
       ORDER BY created_at`,
      [TENANT, instanceId],
    );

  // ---------- 崩溃后、恢复前 ----------
  const beforeCp = await queryDb<{ step_index: number; step_id: string | null; status: string; side_effects: unknown }>(
    `SELECT step_index, step_id, status, side_effects FROM kernel_checkpoints
     WHERE tenant_id = $1 AND instance_id = $2`,
    [TENANT, continueState.instanceId],
  );
  evidence('崩溃时 checkpoint', beforeCp.rows[0]);
  const cpBefore = beforeCp.rows[0];
  const alreadyResumed = cpBefore?.status === 'completed';
  if (alreadyResumed) {
    // 验收脚本被重复执行（或人工先恢复过一次）：改用审计里的真实恢复记录做只读校验
    const audits = await resumeAudits(continueState.instanceId);
    const resumedAudit = audits.rows.find((row) => row.action === 'checkpoint.resumed');
    evidence('幂等复跑：沿用已有恢复审计', resumedAudit ?? null);
    check('checkpoint 已由前一次恢复完成', cpBefore?.status === 'completed', cpBefore);
    check(
      '恢复审计记录了断点位置（step_index=1 / step_id=resume_probe）',
      Number(resumedAudit?.payload?.step_index ?? -1) === 1 && resumedAudit?.payload?.step_id === 'resume_probe',
      resumedAudit?.payload ?? null,
    );
    check(
      '侧效应清单记录了 2 条真实副作用（恢复时）',
      Array.isArray(resumedAudit?.payload?.side_effects) &&
        (resumedAudit?.payload?.side_effects as unknown[]).length === 2,
      resumedAudit?.payload ?? null,
    );
  } else {
    check(
      'checkpoint 停在第二步',
      cpBefore?.step_index === 1 && cpBefore?.step_id === 'resume_probe',
      cpBefore,
    );
    check('checkpoint 状态 running', cpBefore?.status === 'running', cpBefore);
    check(
      '侧效应清单记录了 2 条真实副作用',
      Array.isArray(cpBefore?.side_effects) && (cpBefore?.side_effects as unknown[]).length === 2,
      cpBefore,
    );
  }
  const beforeLedger = await ledgerRows(continueState.instanceId);
  evidence('崩溃后账本行', beforeLedger.rows);
  check(
    alreadyResumed
      ? '恢复完成后副作用只多不减（≥3 行）'
      : '崩溃后已产生 2 条外部副作用（账本行）',
    alreadyResumed ? beforeLedger.rows.length >= 3 : beforeLedger.rows.length === 2,
    beforeLedger.rows,
  );

  // ---------- HTTP 恢复（继续） ----------
  const resumePath = `/api/v1/kernel/scenarios/expense.reimburse/instances/${continueState.instanceId}/resume`;
  const resumed = await postJson(cookie, resumePath, {});
  const resumedData = dataOf(resumed);
  evidence('HTTP 恢复', {
    status: resumed.status,
    code: resumed.json.code,
    action: resumedData.action,
    state: resumedData.state,
    resumed_from: resumedData.resumed_from,
  });
  check('恢复接口返回 200', resumed.status === 200, resumed.json);
  if (alreadyResumed) {
    check('重复恢复幂等：实例保持 approved', resumedData.state === 'approved', resumedData);
  } else {
    check('恢复动作为 continued', resumedData.action === 'continued', resumedData);
    check('恢复后实例 approved', resumedData.state === 'approved', resumedData);
    const from = (resumedData.resumed_from ?? {}) as Record<string, unknown>;
    check('从第二步断点之后继续（stepIndex=2）', from.stepIndex === 2, from);
  }

  const afterLedger = await ledgerRows(continueState.instanceId);
  evidence('恢复后账本行', afterLedger.rows);
  check('恢复后新增第三步副作用（共 3 行）', afterLedger.rows.length === 3, afterLedger.rows);
  const duplicate = afterLedger.rows.filter((row) => row.idempotency_key === `resume:${continueState.instanceId}:probe_write`);
  check('已完成步骤不重复产生副作用（probe_write 只有 1 行）', duplicate.length === 1, duplicate);
  check(
    '所有账本行都是 posted（没有重复冲销）',
    afterLedger.rows.every((row) => row.status === 'posted'),
    afterLedger.rows,
  );

  const afterCp = await queryDb<{ step_index: number; status: string }>(
    `SELECT step_index, status FROM kernel_checkpoints WHERE tenant_id = $1 AND instance_id = $2`,
    [TENANT, continueState.instanceId],
  );
  evidence('恢复后 checkpoint', afterCp.rows[0]);
  check('checkpoint 标记 completed', afterCp.rows[0]?.status === 'completed', afterCp.rows[0]);

  const resumeAudit = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_audit_events
     WHERE tenant_id = $1 AND instance_id = $2 AND action IN ('checkpoint.resumed', 'checkpoint.probed')`,
    [TENANT, continueState.instanceId],
  );
  evidence('恢复审计条数', resumeAudit.rows[0]?.n ?? 0);
  check('恢复过程留痕（resumed + probed）', Number(resumeAudit.rows[0]?.n ?? 0) >= 2, resumeAudit.rows[0]);

  // ---------- 补偿衔接 ----------
  if (rollbackState) {
    console.log('\n[C] 恢复与形态 C 补偿衔接');
    const rollbackInstance = await instanceRow(rollbackState.instanceId);
    const beforeRollback = await ledgerRows(rollbackState.instanceId);
    evidence('回滚前实例 / 账本', { instance: rollbackInstance.rows[0], ledger: beforeRollback.rows });
    if (rollbackInstance.rows[0]?.state === 'compensated') {
      const audits = await resumeAudits(rollbackState.instanceId);
      const probeAudit = [...audits.rows].reverse().find((row) => row.action === 'checkpoint.probed');
      evidence('幂等复跑：沿用已有补偿审计', probeAudit ?? null);
      check('恢复钩子走补偿（审计 request.rollback=true）', (probeAudit?.payload?.request as Record<string, unknown>)?.rollback === true, probeAudit?.payload ?? null);
      check('实例已进入 compensated', rollbackInstance.rows[0]?.state === 'compensated', rollbackInstance.rows[0]);
    } else {
      const rollbackResume = await postJson(
        cookie,
        `/api/v1/kernel/scenarios/expense.reimburse/instances/${rollbackState.instanceId}/resume`,
        { rollback: true },
      );
      const rollbackData = dataOf(rollbackResume);
      evidence('补偿恢复', {
        status: rollbackResume.status,
        action: rollbackData.action,
        state: rollbackData.state,
        result: rollbackData.result,
      });
      check('补偿恢复返回 200', rollbackResume.status === 200, rollbackResume.json);
      check(
        '恢复钩子走补偿（result.action=compensated）',
        ((rollbackData.result ?? {}) as Record<string, unknown>).action === 'compensated',
        rollbackData,
      );
      check('实例进入 compensated', rollbackData.state === 'compensated', rollbackData);
    }
    const afterRollback = await ledgerRows(rollbackState.instanceId);
    evidence('回滚后账本行', afterRollback.rows);
    check(
      '云端副作用被冲销（hold / probe 两行 reverted）',
      afterRollback.rows.filter((row) => row.status === 'reverted').length === 2,
      afterRollback.rows,
    );
    const compensatedAudit = await queryDb<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM kernel_audit_events
       WHERE tenant_id = $1 AND instance_id = $2 AND action = 'checkpoint.probed'`,
      [TENANT, rollbackState.instanceId],
    );
    check('回滚路径也先查真实状态（checkpoint.probed）', Number(compensatedAudit.rows[0]?.n ?? 0) >= 1, compensatedAudit.rows[0]);
  } else {
    console.log('\n[C] 未提供 rollback 崩溃实例，跳过补偿路径');
  }

  // ---------- HTTP 错误码 ----------
  console.log('\n[D] 恢复接口错误码');
  const missing = await postJson(cookie, '/api/v1/kernel/scenarios/expense.reimburse/instances/ins_missing_resume/resume', {});
  evidence('未知实例恢复', { status: missing.status, msg: missing.json.msg });
  check('未知实例返回 404', missing.status === 404, missing.json);

  const { ensureKernelBooted } = await import('@/scenarios/bootstrap');
  const { expensePack } = await import('@/scenarios/expense');
  const { createKernelContext } = await import('@/kernel');
  await ensureKernelBooted();
  const { ctx } = await createKernelContext({ pack: expensePack, actor: { ...ACTOR, id: 'u-state-e2e' } });
  const noCpInstance = await ctx.instances.create({
    payload: { mode: 'resume_demo', amount_cents: 100 },
    actor: ACTOR,
    orgUnitId: null,
  });
  const noCp = await postJson(
    cookie,
    `/api/v1/kernel/scenarios/expense.reimburse/instances/${noCpInstance.id}/resume`,
    {},
  );
  evidence('无断点恢复', { status: noCp.status, msg: noCp.json.msg, data: noCp.json.data });
  check('无断点返回 404（CHECKPOINT_NOT_FOUND）', noCp.status === 404, noCp.json);
}

async function main(): Promise<void> {
  const { queryDb, getDbPool } = await import('@/lib/db');
  // 单实例锁：验收会真实恢复实例，禁止同一时刻跑多份（避免并发恢复把断点提前消费掉）
  const lock = await queryDb<{ ok: boolean }>(`SELECT pg_try_advisory_lock(7483161) AS ok`);
  if (!lock.rows[0]?.ok) {
    console.error('另一个断点验收进程正在运行，本次退出');
    await getDbPool().end().catch(() => undefined);
    process.exitCode = 3;
    return;
  }

  const cookie = await login('admin@platform.local', 'Admin@2026');
  await stateMachineChecks();
  await resumeChecks(cookie);

  await getDbPool().end().catch(() => undefined);
  console.log(`\n结果：${failures === 0 ? 'ALL PASS' : `${failures} FAILED`}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch(async (err) => {
  console.error('脚本异常', err);
  const { getDbPool } = await import('@/lib/db');
  await getDbPool()
    .end()
    .catch(() => undefined);
  process.exitCode = 1;
});
