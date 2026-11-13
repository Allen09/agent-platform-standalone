/**
 * P1-6 断点续跑一键验收（服务已启动；会在独立子进程里制造真实崩溃）
 *
 *   pnpm dlx tsx scripts/kernel-p1-resume-e2e.ts
 *
 * 流程：
 *   1. 子进程跑 resume_demo：第一步写账本，第二步写账本后进程 exit 137（真实崩溃，无收尾）；
 *   2. 父进程读取崩溃现场（checkpoint 步骤 / 副作用清单 / 账本行）；
 *   3. 通过 HTTP 恢复端点续跑：从断点继续，已完成步骤不重跑、不重复副作用；
 *   4. 再制造一次崩溃并 rollback=true：恢复钩子先查真实状态，再走形态 C 补偿。
 *
 * 断开重启的边界：服务本身已按「停服 → 构建 → 启动」重启过；这里的崩溃是被恢复的服务之外的执行进程，
 * 恢复请求由重启后的服务处理，符合「进程重启后从断点继续」的语义。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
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
const RUN_ID = `${process.pid}-${Date.now()}`;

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

async function postJson(cookie: string, path: string, body: Record<string, unknown>) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json, data: (json.data ?? {}) as Record<string, unknown> };
}

/** 在独立子进程里制造一次真实崩溃，返回实例 id */
function crash(suffix: string): string {
  const child = spawnSync('pnpm', ['dlx', 'tsx', 'scripts/kernel-p1-resume-crash.ts'], {
    cwd: process.cwd(),
    shell: true,
    encoding: 'utf8',
    env: { ...process.env, KERNEL_FAULT_INJECT: '1', RESUME_SUFFIX: suffix },
    timeout: 120_000,
  });
  evidence(`崩溃子进程（${suffix}）`, { status: child.status, signal: child.signal });
  check(`崩溃子进程真实退出（exit 137，${suffix}）`, child.status === 137, {
    status: child.status,
    stderr: child.stderr?.slice(-400),
  });
  const match = /\[crash\] instance=(\S+)/.exec(child.stdout ?? '');
  check(`崩溃实例 id 可解析（${suffix}）`, Boolean(match), child.stdout?.slice(-400));
  return match?.[1] ?? '';
}

async function main(): Promise<void> {
  const { queryDb, getDbPool } = await import('@/lib/db');
  const lock = await queryDb<{ ok: boolean }>(`SELECT pg_try_advisory_lock(7483162) AS ok`);
  if (!lock.rows[0]?.ok) {
    console.error('另一个断点验收进程正在运行，本次退出');
    await getDbPool().end().catch(() => undefined);
    process.exitCode = 3;
    return;
  }

  const cookie = await login('admin@platform.local', 'Admin@2026');
  const resetQuota = () =>
    queryDb(
      `DELETE FROM kernel_quota_usage
       WHERE tenant_id = $1 AND scope_key = 'u-admin' AND policy_id LIKE 'kqp_expense_reimburse_runs%'`,
      [TENANT],
    );
  await resetQuota();

  const ledgerRows = (instanceId: string) =>
    queryDb<{ idempotency_key: string; status: string }>(
      `SELECT idempotency_key, status FROM scn_expense_reimburse_ledger
       WHERE tenant_id = $1 AND instance_id = $2 ORDER BY idempotency_key`,
      [TENANT, instanceId],
    );
  const checkpoint = (instanceId: string) =>
    queryDb<{ step_index: number; step_id: string | null; status: string; side_effects: unknown }>(
      `SELECT step_index, step_id, status, side_effects FROM kernel_checkpoints
       WHERE tenant_id = $1 AND instance_id = $2`,
      [TENANT, instanceId],
    );
  const instanceState = (instanceId: string) =>
    queryDb<{ state: string; outcome: string | null; closed_at: string | null }>(
      `SELECT state, outcome, closed_at FROM kernel_instances WHERE tenant_id = $1 AND id = $2`,
      [TENANT, instanceId],
    );

  // ================= 1. 崩溃后状态 =================
  console.log('\n[1] 真实崩溃：进程 exit 137 后的断点现场');
  const suffix = `continue-${RUN_ID}`;
  const instanceId = crash(suffix);
  const cp1 = await checkpoint(instanceId);
  evidence('崩溃时 checkpoint', cp1.rows[0]);
  check('checkpoint 停在第二步（step_index=1 / resume_probe）', cp1.rows[0]?.step_index === 1 && cp1.rows[0]?.step_id === 'resume_probe', cp1.rows[0]);
  check('checkpoint 状态 running（未收尾）', cp1.rows[0]?.status === 'running', cp1.rows[0]);
  check(
    '副作用清单 2 条（hold + probe）',
    Array.isArray(cp1.rows[0]?.side_effects) && (cp1.rows[0]?.side_effects as unknown[]).length === 2,
    cp1.rows[0]?.side_effects ?? null,
  );
  const ledger1 = await ledgerRows(instanceId);
  evidence('崩溃后账本行', ledger1.rows);
  check('崩溃后已产生 2 条外部副作用', ledger1.rows.length === 2, ledger1.rows);
  const state1 = await instanceState(instanceId);
  evidence('崩溃后实例', state1.rows[0]);
  check('崩溃后实例未关闭', state1.rows[0]?.closed_at === null, state1.rows[0]);

  // ================= 2. 恢复续跑 =================
  console.log('\n[2] HTTP 恢复：从断点继续');
  const resumed = await postJson(cookie, `/api/v1/kernel/scenarios/expense.reimburse/instances/${instanceId}/resume`, {});
  evidence('HTTP 恢复', {
    status: resumed.status,
    code: resumed.json.code,
    action: resumed.data.action,
    state: resumed.data.state,
    resumed_from: resumed.data.resumed_from,
  });
  check('恢复接口 200', resumed.status === 200, resumed.json);
  check('恢复动作 continued', resumed.data.action === 'continued', resumed.data);
  check('恢复后状态 approved', resumed.data.state === 'approved', resumed.data);
  const from = (resumed.data.resumed_from ?? {}) as Record<string, unknown>;
  check('从断点之后继续（stepIndex=2）', from.stepIndex === 2, from);
  const resumedAudit = await queryDb<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM kernel_audit_events
     WHERE tenant_id = $1 AND instance_id = $2 AND action = 'checkpoint.resumed'
     ORDER BY created_at DESC LIMIT 1`,
    [TENANT, instanceId],
  );
  evidence('恢复审计（断点位置）', resumedAudit.rows[0]?.payload ?? null);
  check(
    '恢复审计记录崩溃点（step_index=1 / step_id=resume_probe）',
    Number(resumedAudit.rows[0]?.payload?.step_index ?? -1) === 1 &&
      resumedAudit.rows[0]?.payload?.step_id === 'resume_probe',
    resumedAudit.rows[0]?.payload ?? null,
  );

  const ledger2 = await ledgerRows(instanceId);
  evidence('恢复后账本行', ledger2.rows);
  check('恢复后新增第三步副作用（共 3 行）', ledger2.rows.length === 3, ledger2.rows);
  check(
    '已完成步骤不重复副作用（probe_write 仅 1 行）',
    ledger2.rows.filter((row) => row.idempotency_key === `resume:${instanceId}:probe_write`).length === 1,
    ledger2.rows,
  );
  check('没有任何重复冲销（全部 posted）', ledger2.rows.every((row) => row.status === 'posted'), ledger2.rows);
  const cp2 = await checkpoint(instanceId);
  evidence('恢复后 checkpoint', cp2.rows[0]);
  check('checkpoint 完成', cp2.rows[0]?.status === 'completed', cp2.rows[0]);
  const auditCount = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_audit_events
     WHERE tenant_id = $1 AND instance_id = $2
       AND action IN ('checkpoint.resumed', 'checkpoint.probed', 'instance.state_changed')`,
    [TENANT, instanceId],
  );
  evidence('恢复相关审计条数', auditCount.rows[0]?.n ?? 0);
  check('恢复链路留痕（resumed + probed + state_changed）', Number(auditCount.rows[0]?.n ?? 0) >= 3, auditCount.rows[0]);

  // ================= 3. 恢复与补偿衔接 =================
  console.log('\n[3] 恢复时状态未知 → 先查真实状态 → 走形态 C 补偿');
  await resetQuota();
  const rollbackSuffix = `rollback-${RUN_ID}`;
  const rollbackInstance = crash(rollbackSuffix);
  const rollback = await postJson(
    cookie,
    `/api/v1/kernel/scenarios/expense.reimburse/instances/${rollbackInstance}/resume`,
    { rollback: true },
  );
  evidence('补偿恢复', {
    status: rollback.status,
    action: rollback.data.action,
    state: rollback.data.state,
    result: rollback.data.result,
  });
  check('补偿恢复 200', rollback.status === 200, rollback.json);
  check(
    '恢复钩子走补偿（result.action=compensated）',
    ((rollback.data.result ?? {}) as Record<string, unknown>).action === 'compensated',
    rollback.data,
  );
  check('实例进入 compensated', rollback.data.state === 'compensated', rollback.data);
  const ledger3 = await ledgerRows(rollbackInstance);
  evidence('回滚后账本行', ledger3.rows);
  check('已产生的两条副作用被冲销', ledger3.rows.filter((row) => row.status === 'reverted').length === 2, ledger3.rows);
  const probeAudit = await queryDb<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM kernel_audit_events
     WHERE tenant_id = $1 AND instance_id = $2 AND action = 'checkpoint.probed'
     ORDER BY created_at DESC LIMIT 1`,
    [TENANT, rollbackInstance],
  );
  evidence('恢复钩子审计', probeAudit.rows[0]?.payload ?? null);
  check(
    '恢复钩子先查真实状态（审计含 side_effects + request.rollback）',
    Array.isArray(probeAudit.rows[0]?.payload?.side_effects) &&
      (probeAudit.rows[0]?.payload?.request as Record<string, unknown>)?.rollback === true,
    probeAudit.rows[0]?.payload ?? null,
  );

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
