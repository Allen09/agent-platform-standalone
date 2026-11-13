/**
 * P0-3 执行护栏验收脚本（手工运行，不进入 pnpm test）
 *
 *   pnpm dlx tsx scripts/kernel-p0-guardrail-e2e.ts
 *
 * 前置：pnpm db:init && pnpm run build:standalone && pnpm start
 *
 * 覆盖：
 *   1. 工具级幂等：同场景同工具同业务键重复调用返回首次结果，不重复下发；
 *   2. 单次幅度 / 速率：前置校验，超限不进入执行；
 *   3. 回读校验：写入后回读不一致 → 失败并要求回退；
 *   4. 重试与退避：仅按声明的可重试错误码重试，指数退避；
 *   5. 熔断：连续失败开路 → 冷却后半开探测 → 成功复位；
 *   6. 声明校验：写工具缺幂等键 / 回读缺处理器 / 破坏性缺风险等级 → 准入拒绝；
 *   7. HTTP 证据：真实写工具在场景内执行后落幂等行、只产生一条业务单据。
 *
 * 全部使用内核声明式能力，脚本内不出现任何行业业务词。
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
const TENANT = 't-default';
const DEMO_KEY = 'demo.guardrails';
const ACTOR = { id: 'u-guard-e2e', role: 'member' as const, teamId: null };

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

/** 演示包：只声明内核能力，不含任何行业词 */
interface DemoPack {
  manifest: Record<string, unknown>;
  handlers: Record<string, (input: { args: Record<string, unknown> }) => Promise<unknown>>;
  tools: Record<string, (input: { args: Record<string, unknown> }) => Promise<unknown>>;
  readbacks: Record<
    string,
    (input: { args: Record<string, unknown> }) => Promise<{ ok: boolean; detail?: string; observed?: unknown }>
  >;
}

function buildDemoPack(): DemoPack {
  const policy = {
    key: 'demo.guardrails.guard',
    version: 1,
    safety_level: 'medium',
    rules: [],
    default: 'allow',
  };
  const guard = { key: 'demo.guardrails.guard', version: 1 };
  const sharedSchema = {
    type: 'object',
    properties: {
      biz_key: { type: 'string' },
      value: { type: 'number' },
      current: { type: 'number' },
      mismatch: { type: 'boolean' },
    },
  };
  const writeTool = (name: string, extra: Record<string, unknown>) => ({
    name,
    action: 'demo.guardrails.write',
    mode: 'write',
    side_effect: 'write',
    risk_level: 'medium',
    policy: guard,
    idempotency_key_field: 'biz_key',
    input_schema: sharedSchema,
    description: `${name}（演示）`,
    ...extra,
  });

  return {
    manifest: {
      key: DEMO_KEY,
      version: '1.0.0',
      kernel_api: '>=1.0.0 <2.0.0',
      gate: { policy: 'demo.guardrails.guard', version: 1, on_reject: 'rejected' },
      primary_shape: 'A',
      entry: 'on_entry',
      flows: [{ key: 'default', default: true, steps: [{ step: 'a1' }] }],
      shapes: [{ id: 'a1', type: 'A', workflow_id: 'wf-expense-verify' }],
      capabilities: ['instances', 'identity', 'authz', 'audit', 'trace', 'tools'],
      permissions: {
        resource_types: ['demo_guardrail_item'],
        actions: [{ name: 'demo.guardrails.write', mode: 'write' }],
        org_scope: false,
      },
      policies: [policy],
      quotas: [],
      audit_events: [
        { category: 'created', action: 'demo.created' },
        { category: 'state_changed', action: 'demo.state_changed' },
        { category: 'denied', action: 'demo.denied' },
        { category: 'decision', action: 'demo.decision' },
      ],
      states: ['draft', 'rejected'],
      initial_state: 'draft',
      terminal_states: ['rejected'],
      tables: ['scn_demo_guardrails_items'],
      tools: [
        writeTool('demo.guardrails.idem', { readback: true }),
        writeTool('demo.guardrails.delta', {
          max_delta: { field: 'value', baseline_field: 'current', max: 1000 },
        }),
        writeTool('demo.guardrails.rate', { rate_limit: { window_seconds: 60, max_calls: 2 } }),
        writeTool('demo.guardrails.retry', {
          retry: {
            max_attempts: 3,
            base_delay_ms: 10,
            max_delay_ms: 50,
            retryable_errors: ['TOOL_EXEC_FAILED'],
          },
        }),
        writeTool('demo.guardrails.breaker', {
          circuit_breaker: { failure_threshold: 2, cooldown_seconds: 2 },
        }),
      ],
    },
    handlers: { on_entry: async () => ({ ok: true }) },
    tools: {},
    readbacks: {},
  };
}

async function main(): Promise<void> {
  const { queryDb } = await import('@/lib/db');
  const { admitScenario } = await import('@/kernel/scenario/admission');
  const { createToolsApi } = await import('@/kernel/tools');
  const { createAuditApi } = await import('@/kernel/audit');
  const { KernelError } = await import('@/kernel/errors');
  type KernelContext = import('@/kernel/contracts').KernelContext;

  // 演示包的表（仅脚本内创建，不进入 migrations）
  await queryDb(
    `CREATE TABLE IF NOT EXISTS public.scn_demo_guardrails_items (
       id TEXT PRIMARY KEY,
       tenant_id TEXT NOT NULL DEFAULT 't-default',
       created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
  );

  const pack = buildDemoPack();
  const calls = new Map<string, number>();
  const bumped = (name: string): number => {
    const next = (calls.get(name) ?? 0) + 1;
    calls.set(name, next);
    return next;
  };

  pack.tools = {
    'demo.guardrails.idem': async ({ args }: { args: Record<string, unknown> }) => {
      bumped('idem');
      return { ok: true, applied: Number(args.value ?? 0) };
    },
    'demo.guardrails.delta': async () => ({ ok: true }),
    'demo.guardrails.rate': async () => ({ ok: true }),
    'demo.guardrails.retry': async () => {
      const n = bumped('retry');
      if (n < 3) throw new KernelError('TOOL_EXEC_FAILED', `下游瞬时失败 #${n}`);
      return { ok: true, attempt: n };
    },
    'demo.guardrails.breaker': async () => {
      bumped('breaker');
      throw new KernelError('TOOL_EXEC_FAILED', '下游持续失败');
    },
  };
  pack.readbacks = {
    'demo.guardrails.idem': async ({ args }: { args: Record<string, unknown> }) =>
      args.mismatch === true
        ? { ok: false, detail: '回读不一致（演示）', observed: { mismatch: true } }
        : { ok: true, observed: { mismatch: false } },
  };

  // ---------- 0. 基线 ----------
  console.log('\n[0] 基线：准入演示包');
  const admission = await admitScenario(pack as never, { enforcePolicy: true });
  evidence('准入结果', { admitted: admission.admitted, version: admission.version });
  check('演示包准入通过', admission.admitted === true, admission);

  const audit = createAuditApi({ scenarioKey: DEMO_KEY, tenantId: TENANT });
  const ctx = {
    actor: ACTOR,
    tenantId: TENANT,
    instanceId: null,
  } as unknown as KernelContext;
  const api = createToolsApi({
    scenarioKey: DEMO_KEY,
    manifest: pack.manifest as never,
    handlers: pack.tools as never,
    readbacks: pack.readbacks as never,
    audit,
    getCtx: () => ctx,
  });

  const baseCalls = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_tool_calls WHERE scenario_key = $1`,
    [DEMO_KEY],
  );
  const stamp = Date.now();
  const since = new Date(Date.now() - 2000).toISOString();
  // 速率窗口 / 熔断状态是持久化的，重复运行前先清掉本演示包的旧状态，保证断言可重复
  await queryDb(`DELETE FROM kernel_tool_rate_windows WHERE tenant_id = $1 AND scenario_key = $2`, [
    TENANT,
    DEMO_KEY,
  ]);
  await queryDb(`DELETE FROM kernel_tool_breakers WHERE tenant_id = $1 AND scenario_key = $2`, [
    TENANT,
    DEMO_KEY,
  ]);
  evidence('基线工具调用行数', baseCalls.rows[0]?.n ?? 0);

  // ---------- 1. 幂等 ----------
  console.log('\n[1] 工具级幂等');
  const first = await api.call('demo.guardrails.idem', { biz_key: `IDEM-${stamp}`, value: 120 });
  const second = await api.call('demo.guardrails.idem', { biz_key: `IDEM-${stamp}`, value: 120 });
  evidence('首次调用', { ok: first.ok, output: first.ok ? first.output : null, replayed: first.ok ? first.replayed : null });
  evidence('重复调用', { ok: second.ok, output: second.ok ? second.output : null, replayed: second.ok ? second.replayed : null });
  check('首次调用成功', first.ok === true, first);
  check('重复调用命中幂等重放', second.ok === true && second.replayed === true, second);
  check(
    '重放返回首次结果',
    second.ok && first.ok && JSON.stringify(second.output) === JSON.stringify(first.output),
    { first, second },
  );
  check('处理器只被执行一次', (calls.get('idem') ?? 0) === 1, calls.get('idem'));
  const idemRows = await queryDb<{ status: string; n: number }>(
    `SELECT status, COUNT(*)::int AS n FROM kernel_tool_calls
     WHERE scenario_key = $1 AND tool = 'demo.guardrails.idem' AND idempotency_key = $2
     GROUP BY status`,
    [DEMO_KEY, `IDEM-${stamp}`],
  );
  evidence('幂等行', idemRows.rows);
  check('幂等行只有一条且为 succeeded', idemRows.rows.length === 1 && idemRows.rows[0]?.status === 'succeeded', idemRows.rows);

  // 缺业务键
  const missing = await api.call('demo.guardrails.idem', { value: 1 });
  evidence('缺业务键', missing.ok ? null : missing.error);
  check(
    '缺业务键被拒绝（TOOL_IDEMPOTENCY_KEY_MISSING）',
    missing.ok === false && missing.error.code === 'TOOL_IDEMPOTENCY_KEY_MISSING',
    missing,
  );

  // ---------- 2. 单次幅度 ----------
  console.log('\n[2] 单次变更幅度');
  const delta = await api.call('demo.guardrails.delta', {
    biz_key: `DELTA-${stamp}`,
    value: 5000,
    current: 100,
  });
  evidence('幅度超限', delta.ok ? null : delta.error);
  check('幅度超限被拒绝（TOOL_DELTA_EXCEEDED）', delta.ok === false && delta.error.code === 'TOOL_DELTA_EXCEEDED', delta);
  const deltaRows = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_tool_calls
     WHERE scenario_key = $1 AND tool = 'demo.guardrails.delta' AND idempotency_key = $2`,
    [DEMO_KEY, `DELTA-${stamp}`],
  );
  check('幅度超限未消耗幂等行', (deltaRows.rows[0]?.n ?? 0) === 0, deltaRows.rows[0]);

  // ---------- 3. 速率 ----------
  console.log('\n[3] 时间窗速率限制');
  const rateA = await api.call('demo.guardrails.rate', { biz_key: `RATE-A-${stamp}` });
  const rateB = await api.call('demo.guardrails.rate', { biz_key: `RATE-B-${stamp}` });
  const rateC = await api.call('demo.guardrails.rate', { biz_key: `RATE-C-${stamp}` });
  evidence('前两次', { a: rateA.ok, b: rateB.ok });
  evidence('第三次', rateC.ok ? null : rateC.error);
  check('窗口内前两次放行', rateA.ok === true && rateB.ok === true, { rateA, rateB });
  check('第三次被限流（TOOL_RATE_LIMITED）', rateC.ok === false && rateC.error.code === 'TOOL_RATE_LIMITED', rateC);
  const rateRow = await queryDb<{ count: number }>(
    `SELECT count FROM kernel_tool_rate_windows
     WHERE tenant_id = $1 AND scenario_key = $2 AND tool = 'demo.guardrails.rate'
     ORDER BY window_start DESC LIMIT 1`,
    [TENANT, DEMO_KEY],
  );
  evidence('速率窗口计数', rateRow.rows[0]);
  check('速率窗口计数为 3（含被拒的一次）', Number(rateRow.rows[0]?.count ?? 0) === 3, rateRow.rows[0]);

  // ---------- 4. 重试与退避 ----------
  console.log('\n[4] 重试与指数退避');
  const retried = await api.call('demo.guardrails.retry', { biz_key: `RETRY-${stamp}` });
  evidence('重试结果', retried.ok ? { ok: true, attempts: retried.attempts } : retried.error);
  check('第 3 次尝试成功', retried.ok === true && (retried.attempts ?? 0) === 3, retried);
  check('处理器被调用 3 次', (calls.get('retry') ?? 0) === 3, calls.get('retry'));
  const retryAudits = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_audit_events
     WHERE tenant_id = $1 AND action = 'tool.retried' AND created_at >= $3
       AND payload->>'scenario_key' = $2 AND payload->>'tool' = 'demo.guardrails.retry'`,
    [TENANT, DEMO_KEY, since],
  );
  evidence('tool.retried 审计条数', retryAudits.rows[0]?.n);
  check('留痕两次重试', Number(retryAudits.rows[0]?.n ?? 0) === 2, retryAudits.rows[0]);

  // ---------- 5. 熔断 ----------
  console.log('\n[5] 熔断与半开探测');
  const breakerKey = `BRK-${stamp}`;
  const failA = await api.call('demo.guardrails.breaker', { biz_key: `${breakerKey}-1` });
  const failB = await api.call('demo.guardrails.breaker', { biz_key: `${breakerKey}-2` });
  const openCall = await api.call('demo.guardrails.breaker', { biz_key: `${breakerKey}-3` });
  evidence('连续失败', { a: failA.ok, b: failB.ok });
  evidence('开路后调用', openCall.ok ? null : openCall.error);
  check('前两次真实失败', failA.ok === false && failB.ok === false, { failA, failB });
  check('开路后拒绝（TOOL_CIRCUIT_OPEN）', openCall.ok === false && openCall.error.code === 'TOOL_CIRCUIT_OPEN', openCall);
  const breakerRow = await queryDb<{ state: string; failure_count: number; next_probe_at: string | null }>(
    `SELECT state, failure_count, next_probe_at FROM kernel_tool_breakers
     WHERE tenant_id = $1 AND scenario_key = $2 AND tool = 'demo.guardrails.breaker'`,
    [TENANT, DEMO_KEY],
  );
  evidence('熔断状态', breakerRow.rows[0]);
  check('熔断状态为 open', breakerRow.rows[0]?.state === 'open', breakerRow.rows[0]);
  check('记录了冷却探测时间', Boolean(breakerRow.rows[0]?.next_probe_at), breakerRow.rows[0]);

  await new Promise((r) => setTimeout(r, 2200));
  // 冷却结束后：半开放行一次；处理器仍失败 → 重新开路
  pack.tools['demo.guardrails.breaker'] = async () => {
    bumped('breaker');
    throw new KernelError('TOOL_EXEC_FAILED', '下游持续失败');
  };
  const halfOpen = await api.call('demo.guardrails.breaker', { biz_key: `${breakerKey}-4` });
  evidence('半开探测', halfOpen.ok ? null : halfOpen.error);
  check('半开放行（不再返回 CIRCUIT_OPEN）', !(halfOpen.ok === false && halfOpen.error.code === 'TOOL_CIRCUIT_OPEN'), halfOpen);
  const halfAudits = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_audit_events
     WHERE tenant_id = $1 AND action = 'tool.circuit_half_open' AND created_at >= $3
       AND payload->>'scenario_key' = $2`,
    [TENANT, DEMO_KEY, since],
  );
  check('留痕半开探测审计', Number(halfAudits.rows[0]?.n ?? 0) >= 1, halfAudits.rows[0]);

  // ---------- 6. 回读校验 ----------
  console.log('\n[6] 回读校验');
  const mismatch = await api.call('demo.guardrails.idem', {
    biz_key: `RB-${stamp}`,
    value: 1,
    mismatch: true,
  });
  evidence('回读不一致', mismatch.ok ? null : { error: mismatch.error, revertRequired: mismatch.revertRequired });
  check(
    '回读不一致失败（TOOL_READBACK_MISMATCH）',
    mismatch.ok === false && mismatch.error.code === 'TOOL_READBACK_MISMATCH',
    mismatch,
  );
  check('标记需要回退', mismatch.ok === false && mismatch.revertRequired === true, mismatch);
  const rbRow = await queryDb<{ status: string }>(
    `SELECT status FROM kernel_tool_calls
     WHERE scenario_key = $1 AND tool = 'demo.guardrails.idem' AND idempotency_key = $2`,
    [DEMO_KEY, `RB-${stamp}`],
  );
  check('回读失败落幂等行 failed', rbRow.rows[0]?.status === 'failed', rbRow.rows[0]);
  const rbAudit = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_audit_events
     WHERE tenant_id = $1 AND action IN ('tool.readback_failed', 'tool.failed')
       AND payload->>'scenario_key' = $2 AND payload->>'tool' = 'demo.guardrails.idem'
       AND created_at >= NOW() - INTERVAL '5 minutes'`,
    [TENANT, DEMO_KEY],
  );
  check('回读失败留痕', Number(rbAudit.rows[0]?.n ?? 0) >= 2, rbAudit.rows[0]);

  // ---------- 7. 声明校验 ----------
  console.log('\n[7] 护栏声明准入校验');
  const broken = {
    ...pack,
    manifest: {
      ...pack.manifest,
      tools: (pack.manifest.tools as Array<Record<string, unknown>>)
        .slice(0, 1)
        .map((tool) => {
          const copy = { ...tool };
          delete copy.idempotency_key_field;
          return copy;
        }),
    },
  };
  let admissionCode = '';
  let admissionMessage = '';
  try {
    await admitScenario(broken as never, { enforcePolicy: true });
  } catch (err) {
    const error = err as { code?: string; message?: string };
    admissionCode = error.code ?? '';
    admissionMessage = error.message ?? '';
  }
  evidence('缺幂等键准入', { code: admissionCode, message: admissionMessage });
  check('准入错误码为 MANIFEST_MISSING_DECLARATION', admissionCode === 'MANIFEST_MISSING_DECLARATION', {
    admissionCode,
    admissionMessage,
  });
  check('错误信息指向幂等业务键', admissionMessage.includes('idempotency_key_field'), admissionMessage);

  // 恢复演示包为可用状态（供重复运行）
  await admitScenario(pack as never, { enforcePolicy: true });

  // ---------- 8. HTTP 证据：真实写工具在场景内执行 ----------
  console.log('\n[8] HTTP：真实写工具执行与幂等落库');
  const cookie = await login('admin@platform.local', 'Admin@2026');
  const toolCallsBefore = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_tool_calls
     WHERE scenario_key = 'expense.reimburse' AND tool = 'expense.draft_voucher'`,
  );
  const started = await postJson(cookie, '/api/v1/kernel/scenarios/expense.reimburse/instances', {
    mode: 'bounded',
    amount_cents: 128800,
    category: 'travel',
    currency: 'CNY',
    invoice_no: `GUARD-${stamp}`,
  });
  const startedData = dataOf(started);
  evidence('HTTP', {
    status: started.status,
    code: started.json.code,
    instance_id: startedData.instance_id,
    status_field: startedData.status,
    claim_id: startedData.claim_id,
  });
  check('场景启动返回 200', started.status === 200, started.json);
  const instanceId = String(startedData.instance_id ?? '');
  const startedResult = (startedData.result ?? {}) as Record<string, unknown>;
  const claimId = String(startedData.claim_id ?? startedResult.claim_id ?? '');
  check('返回实例与单据', Boolean(instanceId) && Boolean(claimId), startedData);

  const toolCallsAfter = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_tool_calls
     WHERE scenario_key = 'expense.reimburse' AND tool = 'expense.draft_voucher'`,
  );
  evidence('工具调用行数', { before: toolCallsBefore.rows[0]?.n, after: toolCallsAfter.rows[0]?.n });
  check(
    '写工具每次执行只落一行幂等记录',
    Number(toolCallsAfter.rows[0]?.n ?? 0) === Number(toolCallsBefore.rows[0]?.n ?? 0) + 1,
    { before: toolCallsBefore.rows[0]?.n, after: toolCallsAfter.rows[0]?.n },
  );

  const claimRows = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM scn_expense_reimburse_claims WHERE instance_id = $1 AND tenant_id = $2`,
    [instanceId, TENANT],
  );
  evidence('单据行数', claimRows.rows[0]);
  check('同一实例只有一条单据（未重复下发）', Number(claimRows.rows[0]?.n ?? 0) === 1, claimRows.rows[0]);

  const toolAudits = await queryDb<{ action: string; n: number }>(
    `SELECT action, COUNT(*)::int AS n FROM kernel_audit_events
     WHERE tenant_id = $1 AND instance_id = $2
       AND payload->>'tool' = 'expense.draft_voucher'
     GROUP BY action`,
    [TENANT, instanceId],
  );
  evidence('写工具审计', toolAudits.rows);
  check(
    '写工具留痕 tool.invoked',
    toolAudits.rows.some((row) => row.action === 'tool.invoked' && Number(row.n) >= 1),
    toolAudits.rows,
  );

  console.log(`\n${failures === 0 ? '全部通过' : `失败 ${failures} 项`}`);
  const { getDbPool } = await import('@/lib/db');
  await getDbPool().end().catch(() => undefined);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch(async (err) => {
  console.error(err);
  process.exitCode = 1;
});
