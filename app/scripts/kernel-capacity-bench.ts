/**
 * 容量基线压测（手工运行，不进入 pnpm test）
 *
 *   pnpm dlx tsx scripts/kernel-capacity-bench.ts
 *
 * 输出 JSON：探针延迟、实例启动延迟、并发拒绝快速失败延迟、
 * 单实例工具调用速率、DB 往返延迟。用于 docs/capacity-baseline.md 的取值依据。
 *
 * 测试条件：单机单进程（Next standalone, Node 20）、PostgreSQL 本机、
 * 无外部 LLM 调用、租户 t-default、场景 expense.reimburse。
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

const BASE = process.env.P1_E2E_BASE_URL ?? 'http://localhost:3000';
const SCENARIO_KEY = 'expense.reimburse';

function pct(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[index] * 100) / 100;
}
function avg(values: number[]): number {
  return values.length === 0 ? 0 : Math.round((values.reduce((s, v) => s + v, 0) / values.length) * 100) / 100;
}

async function login(): Promise<string> {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@platform.local', password: 'Admin@2026' }),
  });
  if (res.status !== 200) throw new Error(`login ${res.status}`);
  const cookies = res.headers.getSetCookie?.() ?? [];
  const fallback = res.headers.get('set-cookie');
  return (cookies.length > 0 ? cookies : fallback ? [fallback] : []).map((c) => c.split(';')[0]).join('; ');
}

async function timed(url: string, cookie = ''): Promise<number> {
  const start = performance.now();
  const res = await fetch(`${BASE}${url}`, { headers: cookie ? { cookie } : {} });
  await res.text();
  if (res.status >= 500) throw new Error(`${url} -> ${res.status}`);
  return performance.now() - start;
}

async function main(): Promise<void> {
  const { getDbPool, queryDb } = await import('@/lib/db');
  const cookie = await login();
  const userRow = await queryDb<{ id: string; tenant_id: string }>(
    `SELECT id, tenant_id FROM users WHERE email = 'admin@platform.local' LIMIT 1`,
  );
  const tenantId = userRow.rows[0]?.tenant_id ?? 't-default';
  const stamp = Date.now();

  // 清理配额与历史槽位
  await queryDb(
    `DELETE FROM kernel_quota_usage WHERE tenant_id = $1 AND policy_id LIKE 'kqp_expense_reimburse_runs%'`,
    [tenantId],
  );
  const stale = await queryDb<{ instance_id: string }>(
    `SELECT instance_id FROM kernel_concurrency_leases WHERE tenant_id = $1 AND released_at IS NULL`,
    [tenantId],
  );
  await queryDb(
    `UPDATE kernel_concurrency_leases SET released_at = NOW() WHERE tenant_id = $1 AND released_at IS NULL`,
    [tenantId],
  );
  for (const row of stale.rows) {
    await queryDb(
      `UPDATE kernel_instances SET outcome = COALESCE(outcome,'cancelled'), closed_at = COALESCE(closed_at,NOW())
       WHERE id = $1 AND tenant_id = $2 AND closed_at IS NULL`,
      [row.instance_id, tenantId],
    );
  }

  const result: Record<string, unknown> = {
    generated_at: new Date().toISOString(),
    base_url: BASE,
    tenant_id: tenantId,
    conditions: {
      runtime: 'Next.js standalone, single process',
      node: process.version,
      scenario: SCENARIO_KEY,
      db: 'PostgreSQL local',
    },
  };

  // ---- A. liveness 延迟/吞吐 ----
  const liveLatency: number[] = [];
  for (let i = 0; i < 50; i += 1) liveLatency.push(await timed('/api/v1/health/live'));
  const liveStart = performance.now();
  await Promise.all(Array.from({ length: 50 }, () => timed('/api/v1/health/live')));
  const liveWall = performance.now() - liveStart;
  result.liveness = {
    samples: 50,
    avg_ms: avg(liveLatency),
    p50_ms: pct(liveLatency, 50),
    p95_ms: pct(liveLatency, 95),
    parallel_50_wall_ms: Math.round(liveWall),
    parallel_rps: Math.round((50 / liveWall) * 1000),
  };

  // ---- B. readiness 延迟 ----
  const readyLatency: number[] = [];
  for (let i = 0; i < 10; i += 1) readyLatency.push(await timed('/api/v1/health/ready'));
  result.readiness = {
    samples: 10,
    avg_ms: avg(readyLatency),
    p95_ms: pct(readyLatency, 95),
  };

  // ---- C. DB 往返 ----
  const dbLatency: number[] = [];
  for (let i = 0; i < 100; i += 1) {
    const start = performance.now();
    await queryDb('SELECT 1 AS ok');
    dbLatency.push(performance.now() - start);
  }
  result.db_roundtrip = { samples: 100, avg_ms: avg(dbLatency), p95_ms: pct(dbLatency, 95) };

  // ---- D. 单实例工具调用速率（bounded 流程） ----
  const before = await queryDb<{ m: string }>(
    `SELECT COALESCE(MAX(seq),0)::text AS m FROM kernel_audit_events WHERE tenant_id = $1`,
    [tenantId],
  );
  const toolStart = performance.now();
  const boundedStarts: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 5; i += 1) {
    const res = await fetch(`${BASE}/api/v1/kernel/scenarios/${SCENARIO_KEY}/instances`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'bounded',
        amount_cents: 128800,
        category: 'travel',
        currency: 'CNY',
        invoice_no: `BENCH-${stamp}-${i}`,
      }),
    });
    boundedStarts.push({ status: res.status });
    await res.text();
  }
  const toolWall = performance.now() - toolStart;
  const toolRows = await queryDb<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM kernel_audit_events
     WHERE tenant_id = $1 AND action = 'tool.invoked' AND seq > $2`,
    [tenantId, Number(before.rows[0]?.m ?? 0)],
  );
  const toolCount = Number(toolRows.rows[0]?.n ?? 0);
  result.bounded_flow = {
    starts: boundedStarts,
    wall_ms: Math.round(toolWall),
    tool_invocations: toolCount,
    tool_invocations_per_second: toolWall > 0 ? Math.round((toolCount / toolWall) * 1000 * 10) / 10 : 0,
    tool_calls_per_instance: toolCount / 5,
    start_avg_ms: Math.round(toolWall / 5),
  };

  // ---- E. 并发拒绝快速失败延迟 ----
  await fetch(`${BASE}/api/v1/kernel/limits`, {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ scenario_key: SCENARIO_KEY, max_instances: 1, max_tool_qps: 100000 }),
  });
  // 占满 1 个槽位
  const occupy = await fetch(`${BASE}/api/v1/kernel/scenarios/${SCENARIO_KEY}/instances`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      amount_cents: 128800,
      category: 'travel',
      currency: 'CNY',
      invoice_no: `BENCH-HOLD-${stamp}`,
    }),
  });
  await occupy.text();
  const rejectLatency: number[] = [];
  let rejectStatus = 0;
  for (let i = 0; i < 20; i += 1) {
    const start = performance.now();
    const res = await fetch(`${BASE}/api/v1/kernel/scenarios/${SCENARIO_KEY}/instances`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        amount_cents: 128800,
        category: 'travel',
        currency: 'CNY',
        invoice_no: `BENCH-REJ-${stamp}-${i}`,
      }),
    });
    await res.text();
    rejectStatus = res.status;
    rejectLatency.push(performance.now() - start);
  }
  result.concurrency_reject = {
    http_status: rejectStatus,
    samples: 20,
    avg_ms: avg(rejectLatency),
    p95_ms: pct(rejectLatency, 95),
  };

  // ---- 恢复默认上限并清理 ----
  await fetch(`${BASE}/api/v1/kernel/limits`, {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ scenario_key: SCENARIO_KEY }),
  });
  const leases = await queryDb<{ instance_id: string }>(
    `SELECT instance_id FROM kernel_concurrency_leases WHERE tenant_id = $1 AND released_at IS NULL`,
    [tenantId],
  );
  for (const row of leases.rows) {
    await queryDb(
      `UPDATE kernel_instances SET outcome = COALESCE(outcome,'cancelled'), closed_at = COALESCE(closed_at,NOW())
       WHERE id = $1 AND tenant_id = $2 AND closed_at IS NULL`,
      [row.instance_id, tenantId],
    );
  }
  await queryDb(
    `UPDATE kernel_concurrency_leases SET released_at = NOW() WHERE tenant_id = $1 AND released_at IS NULL`,
    [tenantId],
  );

  console.log(JSON.stringify(result, null, 2));
  await getDbPool().end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
