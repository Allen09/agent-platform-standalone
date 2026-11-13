/**
 * P1 声明式流程编排验收脚本（手工运行，不进入 pnpm test）
 *
 *   pnpm dlx tsx scripts/kernel-flow-e2e.ts
 *
 * 前置：服务已在 http://localhost:3000 运行（pnpm run build:standalone && pnpm start）。
 *
 * 覆盖：
 *   1. 准入期组合校验：B 内嵌 C / 嵌套 3 层被真实拒绝并写入 registry；
 *   2. A / B / C / D / F 五条声明式流程的 HTTP 行为与落库；
 *   3. 跨形态组合 A→C（verify_post）真实跑通：HTTP 状态码、关键字段、账本行、审计；
 *   4. 租户隔离：同组织不同租户互不可见，跨租户访问被拒并留审计。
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

function start(cookie: string, body: Record<string, unknown>): Promise<HttpResult> {
  return postJson(cookie, `/api/v1/kernel/scenarios/${SCENARIO_KEY}/instances`, body);
}

function dataOf(result: HttpResult): Record<string, unknown> {
  return (result.json.data ?? {}) as Record<string, unknown>;
}

function resultOf(result: HttpResult): Record<string, unknown> {
  return (dataOf(result).result ?? {}) as Record<string, unknown>;
}

interface PackInput {
  key: string;
  flows: unknown[];
  shapes: unknown[];
  handlers: Record<string, unknown>;
}

function buildPack(input: PackInput): unknown {
  return {
    manifest: {
      key: input.key,
      version: '1.0.0',
      kernel_api: '>=1.0.0 <2.0.0',
      primary_shape: 'A',
      entry: 'on_entry',
      shapes: input.shapes,
      flows: input.flows,
      capabilities: [],
      permissions: { resource_types: ['demo_item'], actions: [], org_scope: false },
      policies: [],
      quotas: [],
      audit_events: [],
      states: ['draft'],
      initial_state: 'draft',
      terminal_states: [],
      tables: [`scn_${input.key.replace(/\./g, '_')}_claims`],
    },
    handlers: input.handlers,
  };
}

async function main(): Promise<void> {
  const { queryDb } = await import('@/lib/db');
  const { admitScenario } = await import('@/kernel');
  const { hashPassword } = await import('@/lib/auth');

  // ---------- 0. 租户测试账号（幂等） ----------
  const acmeEmail = 'tenant-admin@example.test';
  const acmePassword = 'Acme#2026Test';
  const acme = await queryDb<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [acmeEmail]);
  if (!acme.rows[0]) {
    const hash = hashPassword(acmePassword);
    await queryDb(
      `INSERT INTO users (id, email, display_name, role, status, team_id, tenant_id, password_hash, password_salt)
       VALUES ($1,$2,'Acme 租户管理员','admin','active','t-default','t-acme',$3,$4)
       ON CONFLICT (email) DO NOTHING`,
      ['u-tenant-acme', acmeEmail, hash.hash, hash.salt],
    );
  } else {
    // 确保密码与租户归属可用（P0-4 已创建该账号）
    const hash = hashPassword(acmePassword);
    await queryDb(
      `UPDATE users SET password_hash = $2, password_salt = $3, status = 'active', tenant_id = 't-acme'
       WHERE email = $1`,
      [acmeEmail, hash.hash, hash.salt],
    );
  }

  // ---------- 1. 准入期组合校验 ----------
  console.log('\n[1] 准入期组合校验');
  const noop = async () => ({ ok: true });
  const shapesBase = [
    { id: 'a1', type: 'A', workflow_id: 'wf-expense-verify' },
    { id: 'b1', type: 'B', handler: 'on_b' },
    { id: 'c1', type: 'C', handler: 'on_c', compensate: 'undo_c' },
  ];
  const illegalPacks: Array<{ name: string; reason: string; pack: unknown }> = [
    {
      name: 'B 内嵌 C',
      reason: 'b_embeds_c',
      pack: buildPack({
        key: 'demo.embed_bc',
        flows: [{ key: 'default', default: true, steps: [{ step: 'b1' }, { step: 'c1' }] }],
        shapes: shapesBase,
        handlers: { on_entry: noop, on_b: noop, on_c: noop },
      }),
    },
    {
      name: '嵌套超过 2 层',
      reason: 'nesting_too_deep',
      pack: buildPack({
        key: 'demo.deep_nest',
        flows: [
          { key: 'default', default: true, steps: [{ flow: 'l2' }] },
          { key: 'l2', when: { field: 'mode', equals: 'l2' }, steps: [{ flow: 'l3' }] },
          { key: 'l3', when: { field: 'mode', equals: 'l3' }, steps: [{ step: 'a1' }] },
        ],
        shapes: shapesBase,
        handlers: { on_entry: noop },
      }),
    },
  ];

  for (const item of illegalPacks) {
    let captured: { code?: string; message?: string; reason?: unknown } = {};
    try {
      await admitScenario(item.pack as never);
      check(`${item.name} 应被拒绝`, false, 'admission unexpectedly succeeded');
    } catch (err) {
      const e = err as { code?: string; message?: string; details?: Record<string, unknown> };
      captured = { code: e.code, message: e.message, reason: e.details?.reason };
      check(
        `${item.name} 准入被拒（FLOW_COMPOSITION_INVALID/${item.reason}）`,
        e.code === 'FLOW_COMPOSITION_INVALID' && e.details?.reason === item.reason,
        captured,
      );
    }
    const key = (item.pack as { manifest: { key: string } }).manifest.key;
    const row = await queryDb<{ status: string; enabled: boolean; last_error: string | null }>(
      `SELECT status, enabled, last_error FROM kernel_scenario_registry WHERE scenario_key = $1`,
      [key],
    );
    check(
      `${key} 注册表落 rejected 且 last_error 可查`,
      row.rows[0]?.status === 'rejected' &&
        row.rows[0]?.enabled === false &&
        String(row.rows[0]?.last_error ?? '').startsWith('FLOW_COMPOSITION_INVALID'),
      row.rows[0],
    );
    evidence(`${item.name} 真实错误`, captured);
  }

  const expenseRegistry = await queryDb<{ status: string; manifest: { flows?: Array<{ key: string }> } }>(
    `SELECT status, manifest FROM kernel_scenario_registry WHERE scenario_key = $1`,
    [SCENARIO_KEY],
  );
  const flowKeys = (expenseRegistry.rows[0]?.manifest?.flows ?? []).map((flow) => flow.key);
  check(
    'expense 已准入且声明了 A→C 合法组合流程',
    expenseRegistry.rows[0]?.status === 'active' && flowKeys.includes('verify_post'),
    { status: expenseRegistry.rows[0]?.status, flows: flowKeys },
  );

  // ---------- 2. 登录 ----------
  console.log('\n[2] 登录');
  const adminCookie = await login('admin@platform.local', 'Admin@2026');
  const acmeCookie = await login(acmeEmail, acmePassword);

  const stamp = Date.now();

  // ---------- 3. 默认流程：A → E ----------
  console.log('\n[3] 默认流程（A → E 审批）');
  const aRun = await start(adminCookie, {
    amount_cents: 88_000,
    invoice_no: `INV-A-${stamp}`,
    category: 'travel',
  });
  const aData = dataOf(aRun);
  const aResult = resultOf(aRun);
  evidence('A HTTP', { status: aRun.status, state: aData.state, result: aResult });
  check('A 路径 HTTP 200', aRun.status === 200);
  check('A 路径停在等待审批', aResult.status === 'waiting_approval' && aData.state === 'pending_manager');
  const aClaim = await queryDb<{ status: string; tenant_id: string }>(
    `SELECT status, tenant_id FROM scn_expense_reimburse_claims WHERE instance_id = $1 AND tenant_id = $2`,
    [aData.instance_id, 't-default'],
  );
  check('A 路径业务单落库 pending_manager', aClaim.rows[0]?.status === 'pending_manager', aClaim.rows[0]);
  const aApproval = await queryDb<{ status: string }>(
    `SELECT status FROM kernel_approvals WHERE instance_id = $1 AND tenant_id = $2`,
    [aData.instance_id, 't-default'],
  );
  check('A 路径生成 E 审批单', aApproval.rows[0]?.status === 'pending', aApproval.rows[0]);

  // ---------- 4. 形态 B ----------
  console.log('\n[4] 形态 B（有界自主预审）');
  const bRun = await start(adminCookie, {
    mode: 'bounded',
    amount_cents: 50_000,
    invoice_no: `INV-B-${stamp}`,
    category: 'meal',
  });
  const bResult = resultOf(bRun);
  evidence('B HTTP', { status: bRun.status, state: dataOf(bRun).state, result: bResult });
  check('B 路径 HTTP 200 且自动通过', bRun.status === 200 && bResult.status === 'approved');
  const bSession = await queryDb<{ status: string }>(
    `SELECT status FROM shape_b_sessions WHERE instance_id = $1 AND tenant_id = $2`,
    [dataOf(bRun).instance_id, 't-default'],
  );
  check('B 路径写入 shape_b_sessions', Boolean(bSession.rows[0]), bSession.rows[0]);

  // ---------- 5. 形态 F ----------
  console.log('\n[5] 形态 F（批量复核）');
  const fRun = await start(adminCookie, {
    mode: 'batch',
    items: [
      { itemKey: `F-${stamp}-1`, input: { invoice_no: `INV-F1-${stamp}`, amount_cents: 20_000, category: 'meal' } },
      { itemKey: `F-${stamp}-2`, input: { invoice_no: `INV-F2-${stamp}`, amount_cents: 30_000, category: 'travel' } },
    ],
  });
  const fResult = resultOf(fRun);
  evidence('F HTTP', { status: fRun.status, state: dataOf(fRun).state, result: fResult });
  check('F 路径 HTTP 200 且批次成功', fRun.status === 200 && fResult.status === 'succeeded');
  const fBatch = await queryDb<{ status: string; succeeded_items: number }>(
    `SELECT status, succeeded_items FROM shape_f_batches WHERE instance_id = $1 AND tenant_id = $2`,
    [dataOf(fRun).instance_id, 't-default'],
  );
  check('F 路径批次落库', fBatch.rows[0]?.status === 'succeeded' && Number(fBatch.rows[0]?.succeeded_items) === 2, fBatch.rows[0]);

  // ---------- 6. 形态 D ----------
  console.log('\n[6] 形态 D（事件驱动）');
  const dRun = await start(adminCookie, {
    mode: 'event',
    events: [
      {
        eventKey: 'invoice.received',
        idempotencyKey: `evt-${stamp}-1`,
        eventTime: new Date().toISOString(),
        payload: { invoice_no: `INV-D-${stamp}`, amount_cents: 40_000, category: 'travel' },
      },
    ],
  });
  const dResult = resultOf(dRun);
  evidence('D HTTP', { status: dRun.status, state: dataOf(dRun).state, result: dResult });
  check('D 路径 HTTP 200 且事件被消费', dRun.status === 200 && dResult.status === 'completed');
  const dEvent = await queryDb<{ status: string }>(
    `SELECT status FROM kernel_events WHERE instance_id = $1 AND tenant_id = $2`,
    [dataOf(dRun).instance_id, 't-default'],
  );
  check('D 路径事件落库并消费', dEvent.rows[0]?.status === 'consumed', dEvent.rows[0]);

  // ---------- 7. 形态 C（补偿） ----------
  console.log('\n[7] 形态 C（长事务补偿）');
  const cRun = await start(adminCookie, {
    mode: 'compensate',
    amount_cents: 66_000,
    invoice_no: `INV-C-${stamp}`,
    rollback: true,
  });
  const cResult = resultOf(cRun);
  evidence('C HTTP', { status: cRun.status, state: dataOf(cRun).state, result: cResult });
  const cSteps = Array.isArray(cResult.compensation)
    ? []
    : ((cResult.compensation as { steps?: unknown[] } | undefined)?.steps ?? []);
  check(
    'C 路径 HTTP 200 且补偿完成',
    cRun.status === 200 && cResult.outcome === 'compensated' && cSteps.length === 2,
    cResult,
  );
  const cRows = await queryDb<{ entry_type: string; status: string }>(
    `SELECT entry_type, status FROM scn_expense_reimburse_ledger
     WHERE instance_id = $1 AND tenant_id = $2 ORDER BY entry_type`,
    [dataOf(cRun).instance_id, 't-default'],
  );
  evidence('C 账本行', cRows.rows);
  const forwardEntries = cRows.rows.filter((row) => row.entry_type === 'budget_hold' || row.entry_type === 'voucher_posted');
  const reversalEntries = cRows.rows.filter(
    (row) => row.entry_type === 'budget_hold_reversal' || row.entry_type === 'voucher_reversal',
  );
  check(
    'C 两条正向账本副作用已回滚（含冲销行）',
    forwardEntries.length === 2 &&
      forwardEntries.every((row) => row.status === 'reverted') &&
      reversalEntries.length === 2 &&
      reversalEntries.every((row) => row.status === 'posted'),
    cRows.rows,
  );

  // ---------- 8. 跨形态组合 A→C ----------
  console.log('\n[8] 跨形态组合 A→C（verify_post）');
  const comboInvoice = `INV-AC-${stamp}`;
  const acRun = await start(adminCookie, {
    mode: 'verify_post',
    amount_cents: 128_800,
    invoice_no: comboInvoice,
    category: 'travel',
  });
  const acData = dataOf(acRun);
  const acResult = resultOf(acRun);
  evidence('A→C HTTP', { status: acRun.status, instance_id: acData.instance_id, state: acData.state, result: acResult });
  check('A→C HTTP 200', acRun.status === 200, acResult);
  check(
    'A→C 结果字段完整（status/claim_id/run_id/shapes/ledger）',
    acResult.status === 'verified_and_posted' &&
      typeof acResult.claim_id === 'string' &&
      typeof acResult.run_id === 'string' &&
      Array.isArray(acResult.shapes) &&
      (acResult.shapes as string[]).join(',') === 'A,C' &&
      typeof acResult.ledger === 'object',
    acResult,
  );
  const acInstance = await queryDb<{ state: string; outcome: string; tenant_id: string }>(
    `SELECT state, outcome, tenant_id FROM kernel_instances WHERE id = $1 AND tenant_id = $2`,
    [acData.instance_id, 't-default'],
  );
  check(
    'A→C 实例终态 approved/succeeded 且带租户',
    acInstance.rows[0]?.state === 'approved' &&
      acInstance.rows[0]?.outcome === 'succeeded' &&
      acInstance.rows[0]?.tenant_id === 't-default',
    acInstance.rows[0],
  );
  const acClaim = await queryDb<{ status: string; invoice_no: string }>(
    `SELECT status, invoice_no FROM scn_expense_reimburse_claims WHERE id = $1 AND tenant_id = $2`,
    [acResult.claim_id, 't-default'],
  );
  check('A→C 业务单 approved', acClaim.rows[0]?.status === 'approved', acClaim.rows[0]);
  const acLedger = await queryDb<{ entry_type: string; status: string; amount_cents: string | number }>(
    `SELECT entry_type, status, amount_cents FROM scn_expense_reimburse_ledger
     WHERE instance_id = $1 AND tenant_id = $2`,
    [acData.instance_id, 't-default'],
  );
  evidence('A→C 账本行', acLedger.rows);
  check(
    'A→C 写入 1 条 budget_hold 账本行',
    acLedger.rows.length === 1 &&
      acLedger.rows[0]?.entry_type === 'budget_hold' &&
      acLedger.rows[0]?.status === 'posted' &&
      Number(acLedger.rows[0]?.amount_cents) === 128_800,
    acLedger.rows,
  );
  const acShapeA = await queryDb<{ step_id: string; workflow_id: string; status: string }>(
    `SELECT step_id, workflow_id, status FROM shape_a_runs WHERE instance_id = $1 AND tenant_id = $2`,
    [acData.instance_id, 't-default'],
  );
  evidence('A→C 形态 A 运行记录', acShapeA.rows);
  check(
    'A→C 的 A 步骤使用 wf-expense-verify 且成功',
    acShapeA.rows[0]?.step_id === 'verify' &&
      acShapeA.rows[0]?.workflow_id === 'wf-expense-verify' &&
      acShapeA.rows[0]?.status === 'success',
    acShapeA.rows,
  );
  const acAudit = await queryDb<{ seq: string; action: string; tenant_id: string }>(
    `SELECT seq, action, tenant_id FROM kernel_audit_events
     WHERE instance_id = $1 AND tenant_id = $2 ORDER BY seq ASC`,
    [acData.instance_id, 't-default'],
  );
  const auditActions = acAudit.rows.map((row) => row.action);
  evidence('A→C 审计记录', acAudit.rows);
  check(
    'A→C 审计链含建单/策略/组合完成',
    auditActions.includes('expense.claim.created') &&
      auditActions.includes('expense.policy_evaluated') &&
      auditActions.includes('expense.combo.a_to_c.completed') &&
      acAudit.rows.every((row) => row.tenant_id === 't-default'),
    auditActions,
  );
  const acEvents = await queryDb<{ type: string; payload: { flow?: string } }>(
    `SELECT type, payload FROM kernel_run_events WHERE instance_id = $1 AND tenant_id = $2 AND name = 'kernel.flow'`,
    [acData.instance_id, 't-default'],
  );
  evidence('A→C 编排事件', acEvents.rows);
  check(
    'A→C 编排层记录 flow_started/flow_completed',
    acEvents.rows.some((row) => row.type === 'flow_started' && row.payload?.flow === 'verify_post') &&
      acEvents.rows.some((row) => row.type === 'flow_completed' && row.payload?.flow === 'verify_post'),
    acEvents.rows,
  );

  // ---------- 9. 租户隔离 ----------
  console.log('\n[9] 租户隔离（编排层不绕过）');
  // t-acme 有租户级 expense.gate 覆盖（soft lte=100，approvalRequiredBy=admin）：
  // 低于阈值的金额应正常执行，高于阈值必须被租户策略拦住——两条都要验，不能只验一条。
  const acmeRun = await start(acmeCookie, {
    mode: 'verify_post',
    amount_cents: 50,
    invoice_no: `INV-ACME-${stamp}`,
    category: 'meal',
  });
  const acmeResult = resultOf(acmeRun);
  evidence('Acme A→C HTTP', { status: acmeRun.status, state: dataOf(acmeRun).state, result: acmeResult });
  check('Acme 租户的 A→C 正常执行', acmeRun.status === 200 && acmeResult.status === 'verified_and_posted');

  const acmeGated = await start(acmeCookie, {
    mode: 'verify_post',
    amount_cents: 99_900,
    invoice_no: `INV-ACME-GATED-${stamp}`,
    category: 'meal',
  });
  evidence('Acme 超阈值金额', {
    status: acmeGated.status,
    code: (acmeGated.json.data as Record<string, unknown> | undefined)?.error_code ?? acmeGated.json.code,
  });
  check(
    'Acme 超阈值金额被租户策略拦住（409 POLICY_APPROVAL_REQUIRED）',
    acmeGated.status === 409 &&
      (acmeGated.json.data as Record<string, unknown> | undefined)?.error_code ===
        'POLICY_APPROVAL_REQUIRED',
    acmeGated.json,
  );

  const tenantRows = await queryDb<{ id: string; tenant_id: string }>(
    `SELECT id, tenant_id FROM kernel_instances WHERE id = ANY($1)`,
    [[acData.instance_id, dataOf(acmeRun).instance_id]],
  );
  evidence('实例租户归属', tenantRows.rows);
  check(
    '两个实例分别归属 t-default / t-acme',
    tenantRows.rows.length === 2 &&
      tenantRows.rows.find((row) => row.id === acData.instance_id)?.tenant_id === 't-default' &&
      tenantRows.rows.find((row) => row.id === dataOf(acmeRun).instance_id)?.tenant_id === 't-acme',
    tenantRows.rows,
  );

  const crossRead = await getJson(acmeCookie, `/api/v1/kernel/instances/${acData.instance_id}`);
  evidence('跨租户读取', { status: crossRead.status, body: crossRead.json });
  check('跨租户读取被拒绝（403）', crossRead.status === 403, crossRead.json);
  const crossAudit = await queryDb<{ seq: string; action: string; tenant_id: string }>(
    `SELECT seq, action, tenant_id FROM kernel_audit_events
     WHERE action = 'kernel.instance_cross_tenant_denied' AND tenant_id = 't-acme'
     ORDER BY seq DESC LIMIT 1`,
  );
  evidence('跨租户审计', crossAudit.rows[0]);
  check('跨租户拒绝写入审计', Boolean(crossAudit.rows[0]), crossAudit.rows[0]);

  const acmeLedger = await queryDb<{ count: string }>(
    `SELECT COUNT(*) AS count FROM scn_expense_reimburse_ledger
     WHERE instance_id = $1 AND tenant_id = 't-default'`,
    [dataOf(acmeRun).instance_id],
  );
  check('Acme 实例的账本行不会落在 t-default', acmeLedger.rows[0]?.count === '0', acmeLedger.rows[0]);

  console.log(`\n结果：${failures === 0 ? '全部通过' : `${failures} 项失败`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('P1 端到端脚本异常：', err);
  process.exit(1);
});
