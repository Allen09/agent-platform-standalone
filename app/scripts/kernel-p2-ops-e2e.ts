/**
 * P2 运维能力端到端验收（手工运行，不进入 pnpm test）
 *
 *   pnpm exec tsx scripts/kernel-p2-ops-e2e.ts
 *
 * 覆盖：
 *   1) 审计链校验接口：本租户校验、区间、断链字段、越租户 403 + 审计；
 *   2) 事件订阅管理：查询/新增/停用/删除、即时生效（停用后事件被拒、恢复后被消费）、
 *      越租户 403 + 审计；
 *   3) 策略试跑：命中规则/默认分支明细、候选规则不落库、无实例副作用、审计留痕。
 *
 * 需要服务已启动（默认 http://localhost:3000）。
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

const BASE = process.env.P2_E2E_BASE_URL ?? 'http://localhost:3000';
const SCENARIO = 'expense.reimburse';
const DECLARED_EVENT = 'invoice.received';
const EXTRA_EVENT = 'invoice.voided';
const POLICY = 'expense.rules';

let failures = 0;
function check(name: string, ok: boolean, extra?: unknown): void {
  if (ok) console.log(`  PASS  ${name}`);
  else {
    failures += 1;
    console.error(`  FAIL  ${name}`, extra === undefined ? '' : JSON.stringify(extra));
  }
}
function evid(label: string, value: unknown): void {
  console.log(`  EVID  ${label}:`, JSON.stringify(value));
}

async function login(email: string, password: string): Promise<string> {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  check(`登录 ${email} 返回 200`, res.status === 200, { status: res.status });
  const raw = res.headers.getSetCookie?.() ?? [];
  const fallback = res.headers.get('set-cookie');
  const cookies = raw.length > 0 ? raw : fallback ? [fallback] : [];
  return cookies.map((item) => item.split(';')[0]).join('; ');
}

interface HttpResult {
  status: number;
  json: Record<string, unknown>;
}

async function request(
  cookie: string,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<HttpResult> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json', cookie } : { cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

function dataOf(result: HttpResult): Record<string, unknown> {
  return (result.json.data ?? {}) as Record<string, unknown>;
}
function resultOf(result: HttpResult): Record<string, unknown> {
  return (dataOf(result).result ?? {}) as Record<string, unknown>;
}
function startInstance(cookie: string, body: Record<string, unknown>): Promise<HttpResult> {
  return request(cookie, 'POST', `/api/v1/kernel/scenarios/${SCENARIO}/instances`, body);
}

/** 订阅变更现在走审批闸门：提交后取 change.id，再以 admin 身份批准 */
async function submitAndApprove(
  cookie: string,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<{ submit: HttpResult; decide: HttpResult | null; changeId: string | null }> {
  const submit = await request(cookie, method, path, body);
  const change = dataOf(submit).change as Record<string, unknown> | undefined;
  const changeId = typeof change?.id === 'string' ? change.id : null;
  if (!changeId) return { submit, decide: null, changeId: null };
  const decide = await request(
    cookie,
    'POST',
    `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/changes/${changeId}/decide`,
    { decision: 'approved', comment: 'e2e 自动批准' },
  );
  return { submit, decide, changeId };
}

async function main(): Promise<void> {
  const { queryDb } = await import('@/lib/db');

  const admin = await login('admin@platform.local', 'Admin@2026');
  const acme = await login('tenant-admin@example.test', 'Acme#2026Test');

  // ---------- 1. 审计链校验接口 ----------
  console.log('\n[1] 审计链校验接口');
  const verify = await request(admin, 'GET', '/api/v1/kernel/audit/verify?from_seq=0');
  const verifyData = dataOf(verify);
  evid('审计校验 HTTP', {
    status: verify.status,
    ok: verifyData.ok,
    tenant_id: verifyData.tenant_id,
    checked: verifyData.checked,
    checked_all: verifyData.checked_all,
    first_seq: verifyData.first_seq,
    last_seq: verifyData.last_seq,
    broken_at: verifyData.broken_at,
  });
  check('审计校验 HTTP 200 且链完整', verify.status === 200 && verifyData.ok === true);
  check('审计校验带租户与检查条数', verifyData.tenant_id === 't-default' && Number(verifyData.checked) > 0);
  check(
    '审计校验返回可留档的链尾 hash',
    typeof verifyData.head_hash === 'string' && (verifyData.head_hash as string).length === 64,
  );

  const verifyRange = await request(admin, 'GET', '/api/v1/kernel/audit/verify?from_seq=1&to_seq=5');
  evid('审计区间校验 HTTP', { status: verifyRange.status, data: dataOf(verifyRange) });
  check('seq 区间校验 HTTP 200', verifyRange.status === 200);
  check('区间校验 checked_all <= 5', Number(dataOf(verifyRange).checked_all) <= 5);

  const beforeCrossAudit = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events
     WHERE action = 'audit.chain_verify_cross_tenant_denied'`,
  );
  const crossAudit = await request(admin, 'GET', '/api/v1/kernel/audit/verify?tenant_id=t-acme');
  evid('越租户校验 HTTP', { status: crossAudit.status, body: crossAudit.json });
  check('admin 跨租户校验被拒绝（403）', crossAudit.status === 403);
  const afterCrossAudit = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events
     WHERE action = 'audit.chain_verify_cross_tenant_denied'`,
  );
  check(
    '越租户校验留下审计',
    Number(afterCrossAudit.rows[0]?.count ?? 0) > Number(beforeCrossAudit.rows[0]?.count ?? 0),
    afterCrossAudit.rows[0],
  );

  const badRange = await request(admin, 'GET', '/api/v1/kernel/audit/verify?from_seq=10&to_seq=5');
  check('非法区间返回 400', badRange.status === 400, badRange.json);

  // ---------- 2. 事件订阅管理 ----------
  console.log('\n[2] 事件订阅管理（变更走审批闸门）');
  // 复位：删除历史增订 + 恢复声明订阅（提交后批准生效）
  await submitAndApprove(admin, 'DELETE', `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/${EXTRA_EVENT}`);
  await submitAndApprove(admin, 'PATCH', `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/${DECLARED_EVENT}`, {
    enabled: true,
  });

  const list0 = await request(admin, 'GET', `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions`);
  const list0Data = dataOf(list0);
  evid('订阅查询 HTTP', {
    status: list0.status,
    declared: list0Data.declared,
    effective: list0Data.effective,
    overrides: list0Data.overrides,
    pending_changes: list0Data.pending_changes,
  });
  check('订阅查询 HTTP 200', list0.status === 200 && list0Data.tenant_id === 't-default');
  check('场景包默认订阅可见', ((list0Data.declared as string[]) ?? []).includes(DECLARED_EVENT));
  check('默认订阅生效', ((list0Data.effective as string[]) ?? []).includes(DECLARED_EVENT));

  const added = await request(admin, 'POST', `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions`, {
    event_key: EXTRA_EVENT,
  });
  evid('新增订阅提交 HTTP', { status: added.status, data: dataOf(added) });
  check(
    '新增订阅提交后进入待审批（202，未生效）',
    added.status === 202 &&
      (dataOf(added).applied as boolean) === false &&
      !((dataOf(added).effective as string[]) ?? []).includes(EXTRA_EVENT),
  );
  const addedPendingId = String((dataOf(added).change as Record<string, unknown>)?.id ?? '');
  const addedDecided = await request(
    admin,
    'POST',
    `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/changes/${addedPendingId}/decide`,
    { decision: 'approved', comment: 'e2e 批准新增' },
  );
  evid('新增订阅批准 HTTP', { status: addedDecided.status, data: dataOf(addedDecided) });
  check(
    '批准后新增订阅生效',
    addedDecided.status === 200 && ((dataOf(addedDecided).effective as string[]) ?? []).includes(EXTRA_EVENT),
  );
  const addedRows = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_event_subscriptions
     WHERE tenant_id = 't-default' AND scenario_key = $1 AND event_key = $2 AND enabled = TRUE`,
    [SCENARIO, EXTRA_EVENT],
  );
  check('新增订阅落库（1 行）', Number(addedRows.rows[0]?.count ?? 0) === 1, addedRows.rows[0]);

  const disabledSubmit = await request(
    admin,
    'PATCH',
    `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/${DECLARED_EVENT}`,
    { enabled: false },
  );
  const disabledId = String((dataOf(disabledSubmit).change as Record<string, unknown>)?.id ?? '');
  const disabled = await request(
    admin,
    'POST',
    `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/changes/${disabledId}/decide`,
    { decision: 'approved', comment: 'e2e 批准停用' },
  );
  evid('停用默认订阅 HTTP', {
    submit_status: disabledSubmit.status,
    status: disabled.status,
    effective: dataOf(disabled).effective,
  });
  check(
    '停用后 effective 不再包含该事件',
    disabled.status === 200 && !((dataOf(disabled).effective as string[]) ?? []).includes(DECLARED_EVENT),
  );

  const stamp = Date.now();
  const rejectedRun = await startInstance(admin, {
    mode: 'event',
    events: [
      {
        eventKey: DECLARED_EVENT,
        idempotencyKey: `p2-rejected-${stamp}`,
        eventTime: new Date().toISOString(),
        payload: { invoice_no: `INV-P2-REJ-${stamp}`, amount_cents: 30_000 },
      },
    ],
  });
  const rejectedResult = resultOf(rejectedRun);
  evid('停用后投递 HTTP', {
    status: rejectedRun.status,
    instance_id: dataOf(rejectedRun).instance_id,
    ingested: rejectedResult.ingested,
  });
  check(
    '未订阅事件被拒（rejected=1，无 accepted）',
    rejectedRun.status === 200 &&
      Number((rejectedResult.ingested as Record<string, unknown>)?.rejected) === 1 &&
      Number((rejectedResult.ingested as Record<string, unknown>)?.accepted) === 0,
    rejectedResult.ingested,
  );
  const rejectedAudit = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events
     WHERE instance_id = $1 AND action = 'shape_d.event_rejected'
       AND payload->>'reason' = 'EVENT_NOT_SUBSCRIBED'`,
    [String(dataOf(rejectedRun).instance_id ?? '')],
  );
  check('拒绝行为留审计（EVENT_NOT_SUBSCRIBED）', Number(rejectedAudit.rows[0]?.count ?? 0) >= 1, rejectedAudit.rows[0]);

  const enabledBack = await submitAndApprove(
    admin,
    'PATCH',
    `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/${DECLARED_EVENT}`,
    { enabled: true },
  );
  check(
    '恢复订阅（批准后）effective 重新包含该事件',
    enabledBack.decide?.status === 200 &&
      ((dataOf(enabledBack.decide).effective as string[]) ?? []).includes(DECLARED_EVENT),
    enabledBack.decide?.json,
  );

  const consumedRun = await startInstance(admin, {
    mode: 'event',
    events: [
      {
        eventKey: DECLARED_EVENT,
        idempotencyKey: `p2-consumed-${stamp}`,
        eventTime: new Date().toISOString(),
        payload: { invoice_no: `INV-P2-OK-${stamp}`, amount_cents: 30_000 },
      },
    ],
  });
  const consumedResult = resultOf(consumedRun);
  evid('恢复后投递 HTTP', {
    status: consumedRun.status,
    instance_id: dataOf(consumedRun).instance_id,
    status_text: consumedResult.status,
    ingested: consumedResult.ingested,
  });
  check(
    '恢复后同一事件类型被消费（即时生效）',
    consumedRun.status === 200 &&
      String(consumedResult.status) === 'completed' &&
      Number((consumedResult.ingested as Record<string, unknown>)?.accepted) === 1,
    consumedResult,
  );
  const consumedRows = await queryDb<{ status: string }>(
    `SELECT status FROM kernel_events WHERE instance_id = $1 AND tenant_id = 't-default'`,
    [String(dataOf(consumedRun).instance_id ?? '')],
  );
  check('事件落库并消费', consumedRows.rows[0]?.status === 'consumed', consumedRows.rows[0]);

  const crossSub = await request(admin, 'POST', `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions`, {
    event_key: 'invoice.cross_tenant',
    tenant_id: 't-acme',
  });
  check('跨租户改订阅被拒绝（403）', crossSub.status === 403, crossSub.json);
  const crossSubAudit = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events
     WHERE action = 'event_subscription.cross_tenant_denied'
       AND payload->>'target_tenant_id' = 't-acme'`,
  );
  check('跨租户改订阅留审计', Number(crossSubAudit.rows[0]?.count ?? 0) >= 1, crossSubAudit.rows[0]);

  const crossRead = await request(
    admin,
    'GET',
    `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions?tenant_id=t-acme`,
  );
  check('跨租户查订阅被拒绝（403）', crossRead.status === 403, crossRead.json);

  const removed = await submitAndApprove(
    admin,
    'DELETE',
    `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/${EXTRA_EVENT}`,
  );
  evid('删除订阅 HTTP', {
    submit_status: removed.submit.status,
    decide_status: removed.decide?.status,
    data: removed.decide ? dataOf(removed.decide) : dataOf(removed.submit),
  });
  check(
    '删除增订（批准后）effective 回落',
    removed.decide?.status === 200 &&
      !((dataOf(removed.decide).effective as string[]) ?? []).includes(EXTRA_EVENT),
  );
  const removedRows = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_event_subscriptions
     WHERE tenant_id = 't-default' AND scenario_key = $1 AND event_key = $2`,
    [SCENARIO, EXTRA_EVENT],
  );
  check('删除后订阅行数归零', Number(removedRows.rows[0]?.count ?? 0) === 0, removedRows.rows[0]);

  // t-acme 视角：默认订阅可见（平台目录共享），覆盖互不影响
  const acmeList = await request(acme, 'GET', `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions`);
  evid('t-acme 订阅视图', { status: acmeList.status, data: dataOf(acmeList) });
  check(
    't-acme 看到自己的租户视图（互不影响）',
    acmeList.status === 200 && dataOf(acmeList).tenant_id === 't-acme',
  );

  // ---------- 3. 策略试跑 ----------
  console.log('\n[3] 策略试跑');
  const instancesBefore = await queryDb<{ count: string }>(`SELECT COUNT(*)::text AS count FROM kernel_instances`);
  const auditBefore = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events WHERE action = 'policy.dry_run'`,
  );

  const passRun = await request(
    admin,
    'POST',
    `/api/v1/kernel/scenarios/${SCENARIO}/policies/${POLICY}/dry-run`,
    { input: { amount_cents: 128_800 } },
  );
  const passData = dataOf(passRun);
  evid('试跑（通过）HTTP', {
    status: passRun.status,
    decision: passData.decision,
    decision_source: passData.decision_source,
    hit_count: passData.hit_count,
    rules: passData.rules,
  });
  check('试跑 HTTP 200 且判定 pass', passRun.status === 200 && passData.decision === 'pass');
  check(
    '无命中时走 no_hits_pass（默认分支未生效）',
    passData.decision_source === 'no_hits_pass' && passData.default_applied === false && passData.default_decision === 'reject',
  );
  check('返回每条规则的求值明细', Array.isArray(passData.rules) && (passData.rules as unknown[]).length === 2);

  const rejectRun = await request(
    admin,
    'POST',
    `/api/v1/kernel/scenarios/${SCENARIO}/policies/${POLICY}/dry-run`,
    { input: { amount_cents: 0 } },
  );
  const rejectData = dataOf(rejectRun);
  evid('试跑（拒绝）HTTP', {
    status: rejectRun.status,
    decision: rejectData.decision,
    decision_source: rejectData.decision_source,
    default_decision: rejectData.default_decision,
    default_applied: rejectData.default_applied,
    hits: rejectData.hits,
  });
  const hits = (rejectData.hits ?? []) as Array<Record<string, unknown>>;
  check('试跑 HTTP 200 且判定 reject', rejectRun.status === 200 && rejectData.decision === 'reject');
  check(
    '命中详情说明规则序号与字段',
    hits.length === 1 && hits[0]?.ruleIndex === 0 && hits[0]?.field === 'amount_cents',
    hits,
  );
  check(
    '说明走了默认分支',
    rejectData.decision_source === 'default' && rejectData.default_applied === true,
  );

  const candidateRun = await request(
    admin,
    'POST',
    `/api/v1/kernel/scenarios/${SCENARIO}/policies/${POLICY}/dry-run`,
    {
      input: { amount_cents: 128_800 },
      rules: [{ field: 'amount_cents', op: 'lte', value: 100, message: '候选收紧' }],
      default: 'need_approval',
    },
  );
  const candidateData = dataOf(candidateRun);
  evid('试跑（候选规则）HTTP', {
    status: candidateRun.status,
    decision: candidateData.decision,
    candidate_rules: candidateData.candidate_rules,
    hits: candidateData.hits,
  });
  check(
    '候选规则试跑命中新规则并走候选默认分支',
    candidateRun.status === 200 &&
      candidateData.decision === 'need_approval' &&
      candidateData.candidate_rules === true,
  );
  const manifestRules = await queryDb<{ rules: number }>(
    `SELECT jsonb_array_length(p->'rules') AS rules
     FROM kernel_scenario_versions v
     CROSS JOIN LATERAL jsonb_array_elements(v.manifest->'policies') p
     WHERE v.scenario_key = $1 AND v.is_current = TRUE AND p->>'key' = $2
     LIMIT 1`,
    [SCENARIO, POLICY],
  );
  check(
    '候选规则未落库（真实策略仍是 2 条规则）',
    Number(manifestRules.rows[0]?.rules ?? 0) === 2,
    manifestRules.rows[0],
  );

  const instancesAfter = await queryDb<{ count: string }>(`SELECT COUNT(*)::text AS count FROM kernel_instances`);
  check(
    '试跑不创建实例（无副作用）',
    Number(instancesAfter.rows[0]?.count ?? 0) === Number(instancesBefore.rows[0]?.count ?? 0),
    { before: instancesBefore.rows[0], after: instancesAfter.rows[0] },
  );
  const auditAfter = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events WHERE action = 'policy.dry_run'`,
  );
  check(
    '试跑写审计（policy.dry_run）',
    Number(auditAfter.rows[0]?.count ?? 0) >= Number(auditBefore.rows[0]?.count ?? 0) + 3,
    { before: auditBefore.rows[0], after: auditAfter.rows[0] },
  );

  const crossPolicy = await request(
    admin,
    'POST',
    `/api/v1/kernel/scenarios/${SCENARIO}/policies/${POLICY}/dry-run`,
    { input: { amount_cents: 1 }, tenant_id: 't-acme' },
  );
  check('跨租户试跑被拒绝（403）', crossPolicy.status === 403, crossPolicy.json);
  const crossPolicyAudit = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events
     WHERE action = 'policy.dry_run_cross_tenant_denied'`,
  );
  check('跨租户试跑留审计', Number(crossPolicyAudit.rows[0]?.count ?? 0) >= 1, crossPolicyAudit.rows[0]);

  const missingPolicy = await request(
    admin,
    'POST',
    `/api/v1/kernel/scenarios/${SCENARIO}/policies/unknown.rules/dry-run`,
    { input: { amount_cents: 1 } },
  );
  check('未声明策略返回 404', missingPolicy.status === 404, missingPolicy.json);

  console.log(`\n结果：${failures === 0 ? '全部通过' : `${failures} 项失败`}`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('\nE2E 运行失败:', err);
  process.exitCode = 1;
});
