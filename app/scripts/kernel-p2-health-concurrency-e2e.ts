/**
 * P2-10 健康探针与并发闸门验收脚本（手工运行，不进入 pnpm test）
 *
 *   pnpm dlx tsx scripts/kernel-p2-health-concurrency-e2e.ts
 *
 * 前置：pnpm db:init && pnpm run build:standalone && pnpm start
 *
 * 覆盖：
 *   1. liveness / readiness 探针（四项依赖）；
 *   2. 探针失败实例：迁移台账缺失 → readiness 503 + failing=migrations；
 *   3. 并发实例闸门触顶：max_instances=1 时第二个实例 429 CONCURRENCY_LIMIT_EXCEEDED；
 *   4. 工具 QPS 闸门：max_tool_qps=1 时同秒第二次调用被拒（TOOL_QPS_EXCEEDED）；
 *   5. 容量聚合：队列深度、并发占用、拒绝计数/拒绝率、吞吐、告警阈值形态；
 *   6. 闸门与业务计量配额分表（kernel_quota_* 不受影响）。
 */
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
const SCENARIO_KEY = 'expense.reimburse';

let failures = 0;
function check(name: string, ok: boolean, extra?: unknown): void {
  if (ok) console.log(`  PASS  ${name}`);
  else {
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

async function http(
  cookie: string,
  path: string,
  init: { method?: string; body?: Record<string, unknown> } = {},
): Promise<HttpResult> {
  const res = await fetch(`${BASE}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      cookie,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

function dataOf(result: HttpResult): Record<string, unknown> {
  return (result.json.data ?? {}) as Record<string, unknown>;
}

function errorCode(result: HttpResult): string {
  const data = dataOf(result);
  return String(data.error_code ?? result.json.error_code ?? '');
}

async function startExpense(
  cookie: string,
  stamp: number,
  suffix: string,
  mode?: string,
): Promise<HttpResult> {
  return http(cookie, `/api/v1/kernel/scenarios/${SCENARIO_KEY}/instances`, {
    method: 'POST',
    body: {
      ...(mode ? { mode } : {}),
      amount_cents: 128800,
      category: 'travel',
      currency: 'CNY',
      invoice_no: `HC-${stamp}-${suffix}`,
    },
  });
}

async function main(): Promise<void> {
  const { queryDb, getDbPool } = await import('@/lib/db');

  const cookie = await login('admin@platform.local', 'Admin@2026');
  const stamp = Date.now();
  const userRow = await queryDb<{ id: string; tenant_id: string }>(
    `SELECT id, tenant_id FROM users WHERE email = 'admin@platform.local' LIMIT 1`,
  );
  const tenantId = userRow.rows[0]?.tenant_id ?? 't-default';
  evidence('租户', { tenant_id: tenantId });

  await queryDb(
    `DELETE FROM kernel_quota_usage
     WHERE tenant_id = $1 AND policy_id LIKE 'kqp_expense_reimburse_runs%'`,
    [tenantId],
  );

  // 清理历史用例遗留的运行中实例与槽位，保证本轮从 0 开始
  const stale = await queryDb<{ instance_id: string }>(
    `SELECT instance_id FROM kernel_concurrency_leases
     WHERE tenant_id = $1 AND released_at IS NULL`,
    [tenantId],
  );
  for (const row of stale.rows) {
    await queryDb(
      `UPDATE kernel_instances
       SET outcome = COALESCE(outcome, 'cancelled'), closed_at = COALESCE(closed_at, NOW()), updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2 AND closed_at IS NULL`,
      [row.instance_id, tenantId],
    );
  }
  await queryDb(
    `UPDATE kernel_concurrency_leases SET released_at = NOW()
     WHERE tenant_id = $1 AND released_at IS NULL`,
    [tenantId],
  );

  // ---------- 1. 探针正常 ----------
  console.log('\n[1] liveness / readiness');
  const live = await http('', '/api/v1/health/live');
  check('liveness 200', live.status === 200, live.json);
  evidence('liveness', live.json);
  const ready = await http('', '/api/v1/health/ready');
  const readyData = dataOf(ready).checks ?? ready.json.checks;
  check('readiness 200', ready.status === 200, ready.json);
  check(
    'readiness 四项检查全过',
    Array.isArray(readyData) && (readyData as Array<Record<string, unknown>>).every((c) => c.ok === true),
    readyData,
  );
  evidence(
    'readiness checks',
    (readyData as Array<Record<string, unknown>>).map((c) => ({
      name: c.name,
      ok: c.ok,
      latency_ms: c.latency_ms,
      detail: c.detail,
    })),
  );

  // ---------- 2. 探针失败实例 ----------
  console.log('\n[2] 探针失败实例（迁移台账缺失）');
  await queryDb('ALTER TABLE public.kernel_schema_migrations RENAME TO kernel_schema_migrations_e2e');
  const broken = await http('', '/api/v1/health/ready');
  await queryDb('ALTER TABLE public.kernel_schema_migrations_e2e RENAME TO kernel_schema_migrations');
  const brokenBody = (broken.json ?? {}) as Record<string, unknown>;
  const brokenFailing = (brokenBody.failing ?? dataOf(broken).failing) as string[] | undefined;
  evidence('readiness 失败响应', {
    status: broken.status,
    failing: brokenFailing,
    checks: (brokenBody.checks ?? dataOf(broken).checks) as unknown,
  });
  check('readiness 返回 503', broken.status === 503, broken.json);
  check('失败项为 migrations', Array.isArray(brokenFailing) && brokenFailing.includes('migrations'), brokenFailing);
  const recovered = await http('', '/api/v1/health/ready');
  check('恢复后 readiness 200', recovered.status === 200, recovered.json);

  // ---------- 3. 并发实例闸门 ----------
  console.log('\n[3] 并发实例闸门');
  const limitSet = await http(cookie, '/api/v1/kernel/limits', {
    method: 'PUT',
    body: { scenario_key: SCENARIO_KEY, max_instances: 1, max_tool_qps: 200 },
  });
  check('并发上限配置 200', limitSet.status === 200, limitSet.json);
  evidence('并发上限', dataOf(limitSet).limits);

  const first = await startExpense(cookie, stamp, 'first');
  const firstData = dataOf(first);
  check('第一个实例启动 200', first.status === 200, first.json);
  const firstInstance = String(firstData.instance_id ?? '');
  const lease = await queryDb<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM kernel_concurrency_leases
     WHERE tenant_id = $1 AND scenario_key = $2 AND released_at IS NULL`,
    [tenantId, SCENARIO_KEY],
  );
  evidence('活跃并发槽位', lease.rows[0]);
  check('槽位占用 = 1', Number(lease.rows[0]?.n ?? 0) === 1, lease.rows[0]);

  const second = await startExpense(cookie, stamp, 'second');
  evidence('第二个实例响应', { status: second.status, error_code: errorCode(second), data: dataOf(second) });
  check('第二个实例 429', second.status === 429, second.json);
  check('错误码 CONCURRENCY_LIMIT_EXCEEDED', errorCode(second) === 'CONCURRENCY_LIMIT_EXCEEDED', second.json);
  const limitDetail = (dataOf(second).details ?? {}) as Record<string, unknown>;
  check('拒绝详情含 active/limit', limitDetail.active === 1 && limitDetail.limit === 1, limitDetail);

  const concurrencyAudit = await queryDb<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM kernel_audit_events
     WHERE tenant_id = $1 AND action = 'concurrency.limit_exceeded'
       AND created_at > NOW() - INTERVAL '10 minutes'`,
    [tenantId],
  );
  check('并发拒绝写审计', Number(concurrencyAudit.rows[0]?.n ?? 0) >= 1, concurrencyAudit.rows[0]);

  // ---------- 4. 工具 QPS 闸门 ----------
  console.log('\n[4] 工具 QPS 闸门');
  const qpsSet = await http(cookie, '/api/v1/kernel/limits', {
    method: 'PUT',
    body: { scenario_key: SCENARIO_KEY, max_instances: 10, max_tool_qps: 1 },
  });
  check('QPS 上限配置 200', qpsSet.status === 200, qpsSet.json);
  evidence('QPS 上限', dataOf(qpsSet).limits);

  const [a, b] = await Promise.all([
    startExpense(cookie, stamp, 'qps-a', 'bounded'),
    startExpense(cookie, stamp, 'qps-b', 'bounded'),
  ]);
  evidence('QPS 并发启动响应', [
    { status: a.status, error_code: errorCode(a), data: dataOf(a) },
    { status: b.status, error_code: errorCode(b), data: dataOf(b) },
  ]);
  let qpsRows: Array<{ action: string; n: string }> = [];
  for (let i = 0; i < 10; i += 1) {
    const probe = await queryDb<{ action: string; n: string }>(
      `SELECT action, COUNT(*)::int AS n
       FROM kernel_audit_events
       WHERE tenant_id = $1 AND action = 'tool.qps_exceeded'
         AND created_at > NOW() - INTERVAL '10 minutes'
       GROUP BY action`,
      [tenantId],
    );
    qpsRows = probe.rows;
    if (qpsRows.length > 0) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  const qpsSample = await queryDb<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM kernel_audit_events
     WHERE tenant_id = $1 AND action = 'tool.qps_exceeded'
     ORDER BY seq DESC LIMIT 1`,
    [tenantId],
  );
  evidence('QPS 拒绝审计', { rows: qpsRows, sample: qpsSample.rows[0] });
  check('工具 QPS 超限被拒并留痕', Number(qpsRows[0]?.n ?? 0) >= 1, qpsRows[0]);
  check(
    'QPS 拒绝审计带明确上限与工具名',
    Number(qpsSample.rows[0]?.payload?.limit ?? 0) === 1 &&
      typeof qpsSample.rows[0]?.payload?.tool === 'string',
    qpsSample.rows[0],
  );

  const raiseAgain = await http(cookie, '/api/v1/kernel/limits', {
    method: 'PUT',
    body: { scenario_key: SCENARIO_KEY, max_instances: 10, max_tool_qps: 200 },
  });
  check('恢复 QPS 上限 200', raiseAgain.status === 200, raiseAgain.json);

  // ---------- 5. 容量与告警聚合 ----------
  console.log('\n[5] 容量与告警聚合');
  const capacity = await http(cookie, '/api/v1/kernel/capacity');
  const cap = dataOf(capacity);
  check('容量接口 200', capacity.status === 200, capacity.json);
  evidence('容量快照', {
    queue: cap.queue,
    concurrency: cap.concurrency,
    throughput: cap.throughput,
    rejections: cap.rejections,
    probes: cap.probes,
  });
  const alerts = (cap.alerts ?? []) as Array<Record<string, unknown>>;
  evidence('告警阈值形态', cap.alert_thresholds);
  evidence('告警状态', alerts.map((item) => ({ name: item.name, current: item.current, threshold: item.threshold, breached: item.breached })));
  check(
    '告警项覆盖死信/拒绝率/队列/探针',
    ['dead_letter_backlog', 'rejection_rate', 'queue_depth', 'probe_failures'].every((name) =>
      alerts.some((item) => item.name === name),
    ),
    alerts,
  );
  check(
    '探针失败已计数并触发告警',
    Number((cap.probes as Record<string, unknown> | undefined)?.readiness_failures ?? 0) >= 1 &&
      alerts.some((item) => item.name === 'probe_failures' && item.breached === true),
    { probes: cap.probes, alerts },
  );
  check(
    '并发拒绝与 QPS 拒绝进入拒绝统计',
    Number((cap.rejections as Record<string, unknown> | undefined)?.last_1h ?? 0) >= 2,
    cap.rejections,
  );
  check(
    '并发占用 >= 1',
    Number((cap.concurrency as Record<string, unknown> | undefined)?.active ?? 0) >= 1,
    cap.concurrency,
  );

  // 配额与并发闸门分表：配额使用表不被闸门写入
  const quotaTables = await queryDb<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM kernel_quota_usage WHERE tenant_id = $1`,
    [tenantId],
  );
  evidence('业务配额行数（与闸门无关）', quotaTables.rows[0]);

  // ---------- 6. 清理 ----------
  console.log('\n[6] 恢复配置与清理测试实例');
  await http(cookie, '/api/v1/kernel/limits', {
    method: 'PUT',
    body: { scenario_key: SCENARIO_KEY },
  });
  const resetLimits = await http(cookie, '/api/v1/kernel/limits');
  evidence('恢复后的上限', dataOf(resetLimits).items);
  const leftovers = await queryDb<{ id: string }>(
    `SELECT instance_id AS id FROM kernel_concurrency_leases
     WHERE tenant_id = $1 AND released_at IS NULL`,
    [tenantId],
  );
  for (const row of leftovers.rows) {
    await queryDb(
      `UPDATE kernel_instances SET state = CASE WHEN state IN ('approved','rejected','archived','compensated') THEN state ELSE 'rejected' END,
              outcome = COALESCE(outcome, 'cancelled'), closed_at = COALESCE(closed_at, NOW()), updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2 AND closed_at IS NULL`,
      [row.id, tenantId],
    );
  }
  await queryDb(
    `UPDATE kernel_concurrency_leases SET released_at = NOW()
     WHERE tenant_id = $1 AND released_at IS NULL`,
    [tenantId],
  );
  const afterLease = await queryDb<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM kernel_concurrency_leases
     WHERE tenant_id = $1 AND released_at IS NULL`,
    [tenantId],
  );
  check('清理后无活跃槽位', Number(afterLease.rows[0]?.n ?? 0) === 0, afterLease.rows[0]);

  await getDbPool().end();
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`);
  if (failures > 0) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  process.exit(1);
});
