/**
 * P0-1 策略闸门验收脚本（手工运行，不进入 pnpm test）
 *
 *   pnpm dlx tsx scripts/kernel-p0-gate-e2e.ts
 *
 * 前置：pnpm db:init && pnpm run build:standalone && pnpm start
 *
 * 覆盖：
 *   1. 场景启动闸门三态：allow(200) / reject(403) / require_approval(409)；
 *   2. 写工具未绑定策略 → 准入直接拒绝，并落 registry.last_error；
 *   3. 每次求值写 policy.gated 审计；聚合接口能统计命中率与拒绝原因；
 *   4. 拒绝路径实例进入 on_reject 状态并关单；需确认路径不创建实例。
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

const BASE = process.env.P0_E2E_BASE_URL ?? 'http://localhost:3000';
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

async function getJson(cookie: string, path: string): Promise<HttpResult> {
  const res = await fetch(`${BASE}${path}`, { headers: { cookie } });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

function dataOf(result: HttpResult): Record<string, unknown> {
  return (result.json.data ?? {}) as Record<string, unknown>;
}

function start(cookie: string, body: Record<string, unknown>): Promise<HttpResult> {
  return postJson(cookie, `/api/v1/kernel/scenarios/${SCENARIO_KEY}/instances`, body);
}

async function main(): Promise<void> {
  const { queryDb } = await import('@/lib/db');
  const { admitScenario } = await import('@/kernel');

  const cookie = await login('admin@platform.local', 'Admin@2026');
  const stamp = Date.now();
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();

  // ---------- 0. 基线 ----------
  console.log('\n[0] 基线');
  const baseInstances = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_instances WHERE scenario_key = $1`,
    [SCENARIO_KEY],
  );
  const baseCount = baseInstances.rows[0]?.n ?? 0;
  evidence('启动前实例数', baseCount);

  // ---------- 1. 三态：allow ----------
  console.log('\n[1] 场景启动闸门：allow');
  const allowed = await start(cookie, {
    amount_cents: 128800,
    category: 'travel',
    currency: 'CNY',
    invoice_no: `GATE-OK-${stamp}`,
  });
  const allowedData = dataOf(allowed);
  const allowedGate = (allowedData.gate ?? {}) as Record<string, unknown>;
  evidence('HTTP', { status: allowed.status, code: allowed.json.code, gate: allowedGate.decision });
  check('allow 返回 200', allowed.status === 200, allowed.json);
  check('allow 仲裁为 allow', allowedGate.decision === 'allow', allowedGate);
  check('allow 生成实例', typeof allowedData.instance_id === 'string', allowedData);
  check('allow 安全等级为 high', allowedGate.safetyLevel === 'high', allowedGate);

  // ---------- 2. 三态：reject ----------
  console.log('\n[2] 场景启动闸门：reject');
  const rejected = await start(cookie, {
    amount_cents: 6000000,
    category: 'travel',
    currency: 'CNY',
    invoice_no: `GATE-REJECT-${stamp}`,
  });
  const rejectedData = dataOf(rejected);
  const rejectedDetails = (rejectedData.details ?? {}) as Record<string, unknown>;
  const rejectedArb = (rejectedDetails.arbitration ?? {}) as Record<string, unknown>;
  evidence('HTTP', {
    status: rejected.status,
    error_code: rejectedData.error_code,
    state: rejectedData.state,
    decision: rejectedArb.decision,
    note: rejectedArb.constraintNote,
  });
  check('reject 返回 403', rejected.status === 403, rejected.json);
  check('错误码为 POLICY_REJECTED', rejectedData.error_code === 'POLICY_REJECTED', rejectedData);
  check('仲裁为 reject', rejectedArb.decision === 'reject', rejectedArb);
  check('实例进入 rejected 状态', rejectedData.state === 'rejected', rejectedData);
  check('约束说明包含上限原因', String(rejectedArb.constraintNote ?? '').includes('50000'), rejectedArb);

  const rejectedInstanceId = String(rejectedData.instance_id ?? '');
  const rejectedRow = await queryDb<{ state: string; outcome: string | null }>(
    `SELECT state, outcome FROM kernel_instances WHERE id = $1 AND tenant_id = 't-default'`,
    [rejectedInstanceId],
  );
  evidence('拒绝实例落库', rejectedRow.rows[0]);
  check('拒绝实例 outcome=failed', rejectedRow.rows[0]?.outcome === 'failed', rejectedRow.rows[0]);
  const rejectedApprovals = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_approvals WHERE instance_id = $1`,
    [rejectedInstanceId],
  );
  check('拒绝路径不产生审批', (rejectedApprovals.rows[0]?.n ?? 0) === 0, rejectedApprovals.rows[0]);

  // ---------- 3. 三态：require_approval（软拦截） ----------
  console.log('\n[3] 场景启动闸门：require_approval（软拦截）');
  const pending = await start(cookie, {
    amount_cents: 400000,
    category: 'travel',
    currency: 'CNY',
    invoice_no: `GATE-PENDING-${stamp}`,
  });
  const pendingData = dataOf(pending);
  const pendingDetails = (pendingData.details ?? {}) as Record<string, unknown>;
  const pendingArb = (pendingDetails.arbitration ?? {}) as Record<string, unknown>;
  evidence('HTTP', {
    status: pending.status,
    error_code: pendingData.error_code,
    decision: pendingArb.decision,
    soft_blocked: pendingArb.softBlocked,
    approval_required_by: pendingArb.approvalRequiredBy,
    note: pendingArb.constraintNote,
  });
  check('require_approval 返回 409', pending.status === 409, pending.json);
  check('错误码为 POLICY_APPROVAL_REQUIRED', pendingData.error_code === 'POLICY_APPROVAL_REQUIRED', pendingData);
  check('仲裁为 require_approval', pendingArb.decision === 'require_approval', pendingArb);
  check('软拦截标记为 true', pendingArb.softBlocked === true, pendingArb);
  check('要求审批角色为 admin', pendingArb.approvalRequiredBy === 'admin', pendingArb);

  const afterPending = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_instances WHERE scenario_key = $1`,
    [SCENARIO_KEY],
  );
  check(
    '需确认路径不创建实例（实例数 = 基线 + allow + reject）',
    (afterPending.rows[0]?.n ?? 0) === baseCount + 2,
    { before: baseCount, after: afterPending.rows[0]?.n },
  );

  // ---------- 4. 审计与聚合 ----------
  console.log('\n[4] 审计与聚合');
  const gateAudits = await queryDb<{
    seq: string;
    decision: string;
    policy_key: string;
    instance_id: string | null;
    created_at: string;
  }>(
    `SELECT seq::text, payload->>'decision' AS decision, payload->>'policy_key' AS policy_key,
            instance_id, created_at
     FROM kernel_audit_events
     WHERE tenant_id = 't-default'
       AND action = 'policy.gated'
       AND payload->>'gate' = 'scenario_start'
       AND created_at >= $1
     ORDER BY seq ASC`,
    [since],
  );
  evidence('policy.gated 审计（最近 1 小时，scenario_start）', gateAudits.rows);
  const decisions = new Set(gateAudits.rows.map((row) => row.decision));
  check('审计覆盖三态', ['allow', 'reject', 'require_approval'].every((d) => decisions.has(d)), [...decisions]);

  const stats = await getJson(cookie, `/api/v1/kernel/policies/stats?from=${encodeURIComponent(since)}`);
  const statsTotals = ((dataOf(stats).totals ?? {}) as Record<string, unknown>) ?? {};
  evidence('统计接口 totals', statsTotals);
  check('统计接口返回 200', stats.status === 200, stats.json);
  check('统计到 allow', Number(statsTotals.allow ?? 0) >= 1, statsTotals);
  check('统计到 reject', Number(statsTotals.reject ?? 0) >= 1, statsTotals);
  check('统计到 require_approval', Number(statsTotals.require_approval ?? 0) >= 1, statsTotals);
  check('拒绝原因可见', Array.isArray(dataOf(stats).recent_non_allow) && (dataOf(stats).recent_non_allow as unknown[]).length >= 2, dataOf(stats).recent_non_allow);

  // ---------- 5. 写工具未绑定策略 → 准入拒绝 ----------
  console.log('\n[5] 写工具未绑定策略：准入拒绝');
  const guardPolicy = {
    key: 'demo.gatecheck.guard',
    version: 1,
    safety_level: 'high',
    rules: [{ field: 'amount_cents', op: 'lte', value: 100, message: 'demo 上限' }],
    default: 'reject',
  };
  const demoPack = {
    manifest: {
      key: 'demo.gatecheck',
      version: '1.0.0',
      kernel_api: '>=1.0.0 <2.0.0',
      primary_shape: 'A',
      gate: { policy: 'demo.gatecheck.guard', version: 1, on_reject: 'rejected' },
      entry: 'on_entry',
      shapes: [{ id: 'a1', type: 'A', workflow_id: 'wf-expense-verify' }],
      flows: [{ key: 'default', default: true, steps: [{ step: 'a1' }] }],
      capabilities: ['identity', 'authz', 'audit', 'instances', 'trace', 'tools'],
      permissions: {
        resource_types: ['demo_item'],
        actions: [{ name: 'demo.gatecheck.write', mode: 'write' }],
        org_scope: false,
      },
      policies: [guardPolicy],
      quotas: [],
      audit_events: [
        { category: 'created', actions: [] },
        { category: 'state_changed', actions: [] },
        { category: 'denied', actions: [] },
        { category: 'decision', actions: [] },
      ],
      states: ['draft', 'rejected'],
      initial_state: 'draft',
      terminal_states: ['rejected'],
      tables: ['scn_demo_gatecheck_claims'],
      tools: [{ name: 'demo.gatecheck.write', action: 'demo.gatecheck.write', mode: 'write' }],
    },
    handlers: {
      on_entry: async () => ({ ok: true }),
    },
    tools: {
      'demo.gatecheck.write': async () => ({ ok: true }),
    },
  };

  let admissionCode = '';
  let admissionMessage = '';
  try {
    await admitScenario(demoPack as never, { enforcePolicy: true });
  } catch (err) {
    const error = err as { code?: string; message?: string };
    admissionCode = error.code ?? '';
    admissionMessage = error.message ?? '';
  }
  evidence('准入结果', { code: admissionCode, message: admissionMessage });
  check('准入错误码为 MANIFEST_MISSING_DECLARATION', admissionCode === 'MANIFEST_MISSING_DECLARATION', {
    admissionCode,
    admissionMessage,
  });
  check('错误信息指向写工具未绑定策略', admissionMessage.includes('未绑定策略'), admissionMessage);

  const registryRow = await queryDb<{ status: string; last_error: string | null }>(
    `SELECT status, last_error FROM kernel_scenario_registry WHERE scenario_key = 'demo.gatecheck'`,
  );
  evidence('registry 落库', registryRow.rows[0]);
  check('registry 状态为 rejected', registryRow.rows[0]?.status === 'rejected', registryRow.rows[0]);
  check('registry.last_error 记录原因', String(registryRow.rows[0]?.last_error ?? '').includes('未绑定策略'), registryRow.rows[0]);

  console.log(`\n${failures === 0 ? '全部通过' : `失败 ${failures} 项`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
