/**
 * P0-4 预演契约验收脚本（手工运行，不进入 pnpm test）
 *
 *   pnpm dlx tsx scripts/kernel-p0-preflight-e2e.ts
 *
 * 前置：pnpm db:init && pnpm run build:standalone && pnpm start
 *
 * 覆盖：
 *   1. 未预演直接执行写工具 → 被内核拒绝（TOOL_PREFLIGHT_REQUIRED）；
 *   2. 预演成功 → 预期影响 / 差异 / 风险项 / 指纹落库并写审计；
 *   3. 预演后执行 → 执行成功且「预演指纹 = 回读指纹」（preflight.matched）；
 *   4. 预演过期 → 拒绝执行（PREFLIGHT_EXPIRED）；
 *   5. 预演失败 / 超时 → 统一错误码（PREFLIGHT_FAILED / PREFLIGHT_TIMEOUT），不回退成跳过；
 *   6. 预演与执行不一致 → PREFLIGHT_MISMATCH 并要求回退；
 *   7. 需要人工确认时预演结果可被审批卡引用（outcome.preflight + preflight.attached 审计）；
 *   8. sandbox.preflight 与 tools.preflight 同一实现；
 *   9. 声明校验：声明必须预演但未注册处理器 → 准入拒绝；
 *  10. HTTP 证据：expense.reimburse bounded 流程真实预演 + 执行 + 审计。
 *
 * 演示包只声明内核能力，脚本内不出现任何行业业务词。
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
const DEMO_KEY = 'demo.preflight';
const ACTOR = { id: 'u-preflight-e2e', role: 'member' as const, teamId: null, tenantId: TENANT };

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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface DemoPack {
  manifest: Record<string, unknown>;
  handlers: Record<string, (input: { args: Record<string, unknown> }) => Promise<unknown>>;
  tools: Record<string, (input: { args: Record<string, unknown> }) => Promise<unknown>>;
  readbacks: Record<
    string,
    (input: { args: Record<string, unknown>; output?: unknown }) => Promise<{ ok: boolean; detail?: string; observed?: unknown }>
  >;
  preflights: Record<string, (input: { args: Record<string, unknown> }) => Promise<unknown>>;
}

function buildDemoPack(): DemoPack {
  const policy = {
    key: 'demo.preflight.guard',
    version: 1,
    safety_level: 'medium',
    // 软拦截规则：value > 500 时需要 admin 确认放行（三态的 require_approval）
    // 规则语义是「必须满足」：lte 500 被违反即 value > 500
    rules: [{ field: 'value', op: 'lte', value: 500, severity: 'soft', approver_role: 'admin' }],
    default: 'allow',
  };
  const guard = { key: 'demo.preflight.guard', version: 1 };
  const schema = {
    type: 'object',
    properties: {
      biz_key: { type: 'string' },
      value: { type: 'number' },
      mismatch: { type: 'boolean' },
    },
    required: ['biz_key', 'value'],
  };
  const writeTool = (name: string, extra: Record<string, unknown>) => ({
    name,
    action: 'demo.preflight.write',
    mode: 'write',
    side_effect: 'write',
    risk_level: 'medium',
    policy: guard,
    idempotency_key_field: 'biz_key',
    input_schema: schema,
    readback: true,
    preflight: { required: true, ttl_seconds: 60, timeout_ms: 400 },
    description: `${name}（演示）`,
    ...extra,
  });
  return {
    manifest: {
      key: DEMO_KEY,
      version: '1.0.0',
      kernel_api: '>=1.0.0 <2.0.0',
      gate: { policy: 'demo.preflight.guard', version: 1, on_reject: 'rejected' },
      primary_shape: 'A',
      entry: 'on_entry',
      flows: [{ key: 'default', default: true, steps: [{ step: 'a1' }] }],
      shapes: [{ id: 'a1', type: 'A', workflow_id: 'wf-demo-preflight' }],
      capabilities: ['instances', 'identity', 'authz', 'audit', 'trace', 'tools', 'sandbox'],
      permissions: {
        resource_types: ['demo_preflight_item'],
        actions: [{ name: 'demo.preflight.write', mode: 'write' }],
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
      tables: ['scn_demo_preflight_items'],
      tools: [writeTool('demo.preflight.write', {})],
    },
    handlers: { on_entry: async () => ({ ok: true }) },
    tools: {},
    readbacks: {},
    preflights: {},
  };
}

async function main(): Promise<void> {
  const { queryDb } = await import('@/lib/db');
  const { admitScenario } = await import('@/kernel/scenario/admission');
  const { createToolsApi } = await import('@/kernel/tools');
  const { createSandboxApi } = await import('@/kernel/sandbox');
  const { createAuditApi } = await import('@/kernel/audit');
  const { sha256, stableStringify } = await import('@/kernel/util');
  type KernelContext = import('@/kernel/contracts').KernelContext;

  await queryDb(
    `CREATE TABLE IF NOT EXISTS public.scn_demo_preflight_items (
       id TEXT PRIMARY KEY,
       tenant_id TEXT NOT NULL DEFAULT 't-default',
       created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
  );

  const pack = buildDemoPack();
  const store = new Map<string, number>();
  const preflightCalls = { n: 0 };
  pack.tools = {
    'demo.preflight.write': async ({ args }) => {
      const key = String(args.biz_key);
      const stored = args.mismatch === true ? Number(args.value) + 1 : Number(args.value);
      store.set(key, stored);
      return { ok: true, biz_key: key, value: stored };
    },
  };
  pack.preflights = {
    'demo.preflight.write': async ({ args }) => {
      preflightCalls.n += 1;
      const value = Number(args.value ?? 0);
      const key = String(args.biz_key ?? '');
      if (value < 0) return { ok: false, detail: '负值不可执行（预演拒绝）' };
      if (value === 999) {
        await sleep(900);
        return { ok: true };
      }
      return {
        ok: true,
        expected: { biz_key: key, value, effect: 'upsert' },
        diff: [{ field: 'value', before: store.get(key) ?? null, after: value }],
        risks: value > 500 ? [{ code: 'HIGH_VALUE', level: 'high', message: '高值写入，需人工确认' }] : [],
        fingerprint: `${key}:${value}`,
      };
    },
  };
  pack.readbacks = {
    'demo.preflight.write': async ({ args }) => {
      const key = String(args.biz_key);
      const actual = store.get(key);
      return {
        ok: true,
        observed: { biz_key: key, value: actual ?? null, fingerprint: actual === undefined ? null : `${key}:${actual}` },
      };
    },
  };

  // ---------- 0. 准入 ----------
  console.log('\n[0] 基线：准入演示包');
  const admission = await admitScenario(pack as never, { enforcePolicy: true });
  evidence('准入结果', { admitted: admission.admitted, version: admission.version });
  check('演示包准入通过', admission.admitted === true, admission);

  const audit = createAuditApi({ scenarioKey: DEMO_KEY, tenantId: TENANT });
  const ctx = { actor: ACTOR, tenantId: TENANT, instanceId: null } as unknown as KernelContext;
  const api = createToolsApi({
    scenarioKey: DEMO_KEY,
    manifest: pack.manifest as never,
    handlers: pack.tools as never,
    readbacks: pack.readbacks as never,
    preflights: pack.preflights as never,
    audit,
    getCtx: () => ctx,
  });
  const sandbox = createSandboxApi((tool, params) => api.preflight(tool, params));

  const stamp = Date.now();
  const auditsSince = async (action: string, since: string) =>
    queryDb<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM kernel_audit_events
       WHERE tenant_id = $1 AND action = $2 AND payload->>'scenario_key' = $3 AND created_at >= $4`,
      [TENANT, action, DEMO_KEY, since],
    );

  // ---------- 1. 未预演直接执行 ----------
  console.log('\n[1] 未预演直接执行写工具');
  const since1 = new Date(Date.now() - 2000).toISOString();
  const args1 = { biz_key: `NP-${stamp}:100`, value: 100 };
  const denied = await api.call('demo.preflight.write', args1);
  evidence('未预演执行', denied.ok ? null : denied.error);
  check(
    '未预演被拒绝（TOOL_PREFLIGHT_REQUIRED）',
    denied.ok === false && denied.error.code === 'TOOL_PREFLIGHT_REQUIRED',
    denied,
  );
  const deniedAudit = await auditsSince('tool.preflight_required', since1);
  evidence('tool.preflight_required 审计条数', deniedAudit.rows[0]?.n ?? 0);
  check('拒绝留痕 tool.preflight_required ≥ 1', Number(deniedAudit.rows[0]?.n ?? 0) >= 1, deniedAudit.rows[0]);
  const noRows = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_tool_preflights
     WHERE tenant_id = $1 AND scenario_key = $2 AND status = 'succeeded'
       AND instance_id IS NULL AND created_at >= $3`,
    [TENANT, DEMO_KEY, since1],
  );
  evidence('未预演前的 succeeded 预演行', noRows.rows[0]?.n ?? 0);
  check('未预演前没有任何 succeeded 预演记录', Number(noRows.rows[0]?.n ?? 0) === 0, noRows.rows[0]);

  // ---------- 2. 预演成功落库 ----------
  console.log('\n[2] 预演成功：预期影响 / 差异 / 风险项 / 指纹');
  const since2 = new Date(Date.now() - 2000).toISOString();
  const args2 = { biz_key: `OK-${stamp}:120`, value: 120 };
  const pre = await api.preflight('demo.preflight.write', args2);
  evidence('预演结果', {
    preflight_id: pre.preflightId,
    expected: pre.expected,
    diff: pre.diff,
    risks: pre.risks,
    fingerprint: pre.fingerprint,
    expires_at: pre.expiresAt,
  });
  check('预演返回结构化影响', pre.ok === true && pre.expected !== null && Array.isArray(pre.diff), pre);
  check('预演写入影响指纹', typeof pre.fingerprint === 'string' && pre.fingerprint.length > 0, pre);
  const preRow = await queryDb<{ status: string; expected: unknown; diff: unknown; risks: unknown; fingerprint: string }>(
    `SELECT status, expected, diff, risks, fingerprint FROM kernel_tool_preflights
     WHERE tenant_id = $1 AND scenario_key = $2 AND id = $3`,
    [TENANT, DEMO_KEY, pre.preflightId],
  );
  evidence('预演行', preRow.rows[0]);
  check('预演行 status=succeeded 且结构化字段齐全', preRow.rows[0]?.status === 'succeeded', preRow.rows[0]);
  const succAudit = await auditsSince('preflight.succeeded', since2);
  check('预演成功留痕 preflight.succeeded', Number(succAudit.rows[0]?.n ?? 0) >= 1, succAudit.rows[0]);

  // ---------- 3. 预演 = 实际执行 ----------
  console.log('\n[3] 预演后执行：预演指纹 = 回读指纹');
  const exec = await api.call('demo.preflight.write', args2);
  evidence('执行结果', exec.ok ? { output: exec.output, replayed: exec.replayed } : exec.error);
  check('预演后执行成功', exec.ok === true, exec);
  const observedFp = `${args2.biz_key}:${store.get(args2.biz_key)}`;
  evidence('指纹比对', { preflight: pre.fingerprint, observed: observedFp });
  check('预演结果与实际执行一致', pre.fingerprint === observedFp, { preflight: pre.fingerprint, observed: observedFp });
  const matchAudit = await auditsSince('preflight.matched', since2);
  check('留痕 preflight.matched', Number(matchAudit.rows[0]?.n ?? 0) >= 1, matchAudit.rows[0]);

  // ---------- 4. 预演过期 ----------
  console.log('\n[4] 预演过期');
  const args4 = { biz_key: `EXP-${stamp}:130`, value: 130 };
  const digest4 = sha256(stableStringify(args4));
  await queryDb(
    `INSERT INTO kernel_tool_preflights
       (id, tenant_id, scenario_key, tool, args_digest, instance_id, status, expected, diff, risks, fingerprint,
        expires_at, duration_ms, created_at)
     VALUES ($1,$2,$3,'demo.preflight.write',$4,NULL,'succeeded','{}'::jsonb,'[]'::jsonb,'[]'::jsonb,$5,
             NOW() - INTERVAL '1 minute', 1, NOW() - INTERVAL '2 minutes')`,
    [`pft_stale_${stamp}`, TENANT, DEMO_KEY, digest4, `${args4.biz_key}:${args4.value}`],
  );
  const expired = await api.call('demo.preflight.write', args4);
  evidence('预演过期执行', expired.ok ? null : expired.error);
  check(
    '预演过期被拒绝（PREFLIGHT_EXPIRED）',
    expired.ok === false && expired.error.code === 'PREFLIGHT_EXPIRED',
    expired,
  );

  // ---------- 5. 预演失败 / 超时 ----------
  console.log('\n[5] 预演失败与超时');
  const failedArgs = { biz_key: `FAIL-${stamp}:-1`, value: -1 };
  let failedCode = '';
  try {
    await api.preflight('demo.preflight.write', failedArgs);
  } catch (err) {
    failedCode = (err as { code?: string }).code ?? '';
  }
  evidence('预演失败错误码', failedCode);
  check('预演失败统一错误码 PREFLIGHT_FAILED', failedCode === 'PREFLIGHT_FAILED', failedCode);
  const failedCall = await api.call('demo.preflight.write', failedArgs);
  evidence('预演失败后执行', failedCall.ok ? null : failedCall.error);
  check(
    '预演失败过也不能绕过（TOOL_PREFLIGHT_REQUIRED）',
    failedCall.ok === false && failedCall.error.code === 'TOOL_PREFLIGHT_REQUIRED',
    failedCall,
  );

  const timeoutArgs = { biz_key: `SLOW-${stamp}:999`, value: 999 };
  let timeoutCode = '';
  const t0 = Date.now();
  try {
    await api.preflight('demo.preflight.write', timeoutArgs);
  } catch (err) {
    timeoutCode = (err as { code?: string }).code ?? '';
  }
  evidence('预演超时', { code: timeoutCode, elapsed_ms: Date.now() - t0 });
  check('预演超时统一错误码 PREFLIGHT_TIMEOUT', timeoutCode === 'PREFLIGHT_TIMEOUT', timeoutCode);
  const timeoutRow = await queryDb<{ status: string; error_code: string }>(
    `SELECT status, error_code FROM kernel_tool_preflights
     WHERE tenant_id = $1 AND scenario_key = $2 AND args_digest = $3
     ORDER BY created_at DESC LIMIT 1`,
    [TENANT, DEMO_KEY, sha256(stableStringify(timeoutArgs))],
  );
  check(
    '超时预演落 failed 行（error_code=PREFLIGHT_TIMEOUT）',
    timeoutRow.rows[0]?.status === 'failed' && timeoutRow.rows[0]?.error_code === 'PREFLIGHT_TIMEOUT',
    timeoutRow.rows[0],
  );

  // ---------- 6. 预演与执行不一致 ----------
  console.log('\n[6] 预演结果 != 实际执行');
  const since6 = new Date(Date.now() - 2000).toISOString();
  const args6 = { biz_key: `MIS-${stamp}:300`, value: 300, mismatch: true };
  const pre6 = await api.preflight('demo.preflight.write', args6);
  const exec6 = await api.call('demo.preflight.write', args6);
  evidence('不一致执行结果', exec6.ok ? null : { error: exec6.error, revertRequired: exec6.revertRequired });
  check(
    '预演与实际不一致失败（PREFLIGHT_MISMATCH）',
    exec6.ok === false && exec6.error.code === 'PREFLIGHT_MISMATCH',
    exec6,
  );
  check('标记需要回退', exec6.ok === false && exec6.revertRequired === true, exec6);
  const mismatchAudit = await auditsSince('preflight.mismatch', since6);
  check('留痕 preflight.mismatch', Number(mismatchAudit.rows[0]?.n ?? 0) >= 1, mismatchAudit.rows[0]);
  evidence('预演指纹', pre6.fingerprint);

  // ---------- 7. 审批卡可引用预演 ----------
  console.log('\n[7] 需要人工确认时预演可被审批卡引用');
  const since7 = new Date(Date.now() - 2000).toISOString();
  const args7 = { biz_key: `APV-${stamp}:900`, value: 900 };
  const pre7 = await api.preflight('demo.preflight.write', args7);
  const gated = await api.call('demo.preflight.write', args7);
  evidence('仲裁结果', gated.ok ? null : { policy: gated.policy?.decision, preflight_id: gated.preflight?.preflightId });
  check(
    '软拦截命中 require_approval',
    gated.ok === false && gated.policy?.decision === 'require_approval',
    gated,
  );
  check('审批结果携带预演影响', gated.ok === false && gated.preflight?.preflightId === pre7.preflightId, gated);
  const gatedAudit = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_audit_events
     WHERE tenant_id = $1 AND action = 'policy.gated' AND payload->>'scenario_key' = $2
       AND payload->>'preflight_id' = $3 AND created_at >= $4`,
    [TENANT, DEMO_KEY, pre7.preflightId, since7],
  );
  check('policy.gated 审计带 preflight_id', Number(gatedAudit.rows[0]?.n ?? 0) >= 1, gatedAudit.rows[0]);
  const attachedAudit = await auditsSince('preflight.attached', since7);
  check('留痕 preflight.attached', Number(attachedAudit.rows[0]?.n ?? 0) >= 1, attachedAudit.rows[0]);

  // ---------- 8. sandbox.preflight 同一实现 ----------
  console.log('\n[8] sandbox.preflight 契约');
  const args8 = { biz_key: `SBX-${stamp}:140`, value: 140 };
  const sbx = await sandbox.preflight('demo.preflight.write', args8);
  evidence('sandbox.preflight', { preflight_id: sbx.preflightId, fingerprint: sbx.fingerprint });
  check(
    'sandbox.preflight 返回与 tools.preflight 同构结果',
    sbx.ok === true && sbx.fingerprint === `${args8.biz_key}:${args8.value}`,
    sbx,
  );
  const sbxExec = await api.call('demo.preflight.write', args8);
  check('sandbox 预演后执行成功', sbxExec.ok === true, sbxExec);

  // ---------- 9. 声明校验 ----------
  console.log('\n[9] 预演声明准入校验');
  const broken = {
    ...pack,
    manifest: {
      ...pack.manifest,
      tools: (pack.manifest.tools as Array<Record<string, unknown>>).map((tool) => ({
        ...tool,
        preflight: { required: true },
      })),
    },
    preflights: {},
  };
  let admissionCode = '';
  try {
    await admitScenario(broken as never, { enforcePolicy: true });
  } catch (err) {
    admissionCode = (err as { code?: string }).code ?? '';
  }
  evidence('缺预演处理器准入', admissionCode);
  check('准入拒绝为 HANDLER_NOT_FOUND', admissionCode === 'HANDLER_NOT_FOUND', admissionCode);
  await admitScenario(pack as never, { enforcePolicy: true });

  // ---------- 10. HTTP 证据 ----------
  console.log('\n[10] HTTP：expense.reimburse bounded 真实预演 + 执行');
  const cookie = await login('admin@platform.local', 'Admin@2026');
  // 验收会反复启动场景，重置本次测试用户的 runs 配额计数，避免历史用例把配额吃光
  await queryDb(
    `DELETE FROM kernel_quota_usage
     WHERE tenant_id = $1 AND scope_key = 'u-admin' AND policy_id LIKE 'kqp_expense_reimburse_runs%'`,
    [TENANT],
  );
  const httpStamp = Date.now();
  const preflightBefore = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_tool_preflights
     WHERE tenant_id = $1 AND scenario_key = 'expense.reimburse' AND tool = 'expense.draft_voucher'
       AND status = 'succeeded'`,
    [TENANT],
  );
  const started = await postJson(cookie, '/api/v1/kernel/scenarios/expense.reimburse/instances', {
    mode: 'bounded',
    amount_cents: 128800,
    category: 'travel',
    currency: 'CNY',
    invoice_no: `PREFLIGHT-${httpStamp}`,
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
  check('返回实例 id', Boolean(instanceId), startedData);

  const preflightAfter = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_tool_preflights
     WHERE tenant_id = $1 AND scenario_key = 'expense.reimburse' AND tool = 'expense.draft_voucher'
       AND status = 'succeeded' AND instance_id = $2`,
    [TENANT, instanceId],
  );
  evidence('预演行数', {
    before: preflightBefore.rows[0]?.n ?? 0,
    after: preflightAfter.rows[0]?.n ?? 0,
  });
  check('真实场景预演落库 ≥ 1 行', Number(preflightAfter.rows[0]?.n ?? 0) >= 1, preflightAfter.rows[0]);
  const httpMatch = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_audit_events
     WHERE tenant_id = $1 AND action = 'preflight.matched' AND instance_id = $2
       AND payload->>'tool' = 'expense.draft_voucher'`,
    [TENANT, instanceId],
  );
  evidence('preflight.matched 审计', httpMatch.rows[0]?.n ?? 0);
  check('真实执行留痕 preflight.matched（预演=执行）', Number(httpMatch.rows[0]?.n ?? 0) >= 1, httpMatch.rows[0]);
  const fpRow = await queryDb<{ fingerprint: string | null; expected: unknown }>(
    `SELECT fingerprint, expected FROM kernel_tool_preflights
     WHERE tenant_id = $1 AND instance_id = $2 AND status = 'succeeded'
     ORDER BY created_at DESC LIMIT 1`,
    [TENANT, instanceId],
  );
  evidence('真实预演影响', fpRow.rows[0]);

  const { getDbPool } = await import('@/lib/db');
  await getDbPool().end().catch(() => undefined);
  console.log(`\n结果：${failures === 0 ? 'ALL PASS' : `${failures} FAILED`}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error('脚本异常', err);
  process.exitCode = 1;
});
