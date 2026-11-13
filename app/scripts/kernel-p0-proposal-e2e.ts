/**
 * P0-2 提议对象验收脚本（手工运行，不进入 pnpm test）
 *
 *   pnpm dlx tsx scripts/kernel-p0-proposal-e2e.ts
 *
 * 前置：pnpm db:init && pnpm run build:standalone && pnpm start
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
  console.error('DATABASE_URL 缺失');
  process.exit(1);
}

const BASE = process.env.P0_E2E_BASE_URL ?? 'http://localhost:3000';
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
  check(`登录 ${email}`, res.status === 200, { status: res.status, body });
  const raw = res.headers.getSetCookie?.() ?? [];
  const fallback = res.headers.get('set-cookie');
  const cookies = raw.length > 0 ? raw : fallback ? [fallback] : [];
  return cookies.map((item) => item.split(';')[0]).join('; ');
}

interface HttpResult {
  status: number;
  json: Record<string, unknown>;
}

async function post(cookie: string, path: string, body: Record<string, unknown>): Promise<HttpResult> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

async function get(cookie: string, path: string): Promise<HttpResult> {
  const res = await fetch(`${BASE}${path}`, { headers: { cookie } });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

function dataOf(result: HttpResult): Record<string, unknown> {
  return (result.json.data ?? {}) as Record<string, unknown>;
}

function proposalOf(result: HttpResult): Record<string, unknown> {
  return (dataOf(result).proposal ?? {}) as Record<string, unknown>;
}

async function main(): Promise<void> {
  const { queryDb } = await import('@/lib/db');
  const memberCookie = await login('member@platform.local', 'Member@2026');
  const adminCookie = await login('admin@platform.local', 'Admin@2026');
  const stamp = Date.now();
  const scenarioKey = 'expense.reimburse';

  const baseProps = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_proposals WHERE tenant_id = 't-default'`,
  );
  evidence('基线提议数', baseProps.rows[0]?.n ?? 0);

  // ---------- 1. 创建 → 提交 → 仲裁（allow） ----------
  console.log('\n[1] 创建 → 提交 → 仲裁（allow）');
  const created = await post(memberCookie, '/api/v1/kernel/proposals', {
    scenario_key: scenarioKey,
    intent: `报销差旅费 ${stamp}`,
    tool: 'expense.draft_voucher',
    params: {
      claim_id: `prp-claim-${stamp}`,
      invoice_no: `PRP-INV-${stamp}`,
      amount_cents: 128800,
      currency: 'CNY',
      category: 'travel',
      over_standard: false,
      standard_cents: 200000,
    },
  });
  const draft = proposalOf(created);
  evidence('创建', { status: created.status, id: draft.id, status_field: draft.status, revision: draft.revision });
  check('创建返回 201', created.status === 201, created.json);
  check('初始状态为 draft', draft.status === 'draft', draft);
  check('revision=0', draft.revision === 0, draft);

  const submitted = await post(memberCookie, `/api/v1/kernel/proposals/${draft.id}/actions`, {
    action: 'submit',
  });
  check('提交返回 200', submitted.status === 200, submitted.json);
  check('状态为 submitted', proposalOf(submitted).status === 'submitted', submitted.json);

  const arbitrated = await post(memberCookie, `/api/v1/kernel/proposals/${draft.id}/actions`, {
    action: 'arbitrate',
  });
  const arbitratedP = proposalOf(arbitrated);
  const arb = (arbitratedP.arbitration ?? {}) as Record<string, unknown>;
  evidence('仲裁', {
    status: arbitrated.status,
    proposal_status: arbitratedP.status,
    decision: arb.decision,
    policy: `${arbitratedP.policyKey}@${arbitratedP.policyVersion}`,
  });
  check('仲裁返回 200', arbitrated.status === 200, arbitrated.json);
  check('三态为 allow', arb.decision === 'allow', arb);
  check('提议状态为 approved', arbitratedP.status === 'approved', arbitratedP);

  // ---------- 2. 拒绝 + 修正链 ----------
  console.log('\n[2] 拒绝 → 修正再提交（revision 链）');
  const rejectedCreate = await post(memberCookie, '/api/v1/kernel/proposals', {
    scenario_key: scenarioKey,
    intent: `超额报销 ${stamp}`,
    tool: 'expense.draft_voucher',
    params: {
      claim_id: `prp-big-${stamp}`,
      invoice_no: `PRP-BIG-${stamp}`,
      amount_cents: 6000000,
      currency: 'CNY',
      category: 'travel',
      over_standard: true,
      standard_cents: 200000,
    },
  });
  const rejectedDraft = proposalOf(rejectedCreate);
  await post(memberCookie, `/api/v1/kernel/proposals/${rejectedDraft.id}/actions`, { action: 'submit' });
  const rejectedArb = await post(memberCookie, `/api/v1/kernel/proposals/${rejectedDraft.id}/actions`, {
    action: 'arbitrate',
  });
  const rejectedP = proposalOf(rejectedArb);
  const rejectedDecision = ((rejectedP.arbitration ?? {}) as Record<string, unknown>).decision;
  evidence('拒绝', {
    status: rejectedArb.status,
    proposal_status: rejectedP.status,
    decision: rejectedDecision,
    note: ((rejectedP.arbitration ?? {}) as Record<string, unknown>).constraintNote,
  });
  check('拒绝后状态为 rejected', rejectedP.status === 'rejected', rejectedP);
  check('拒绝原因可读', String(((rejectedP.arbitration ?? {}) as Record<string, unknown>).constraintNote ?? '').length > 0, rejectedP);

  const revised = await post(memberCookie, '/api/v1/kernel/proposals', {
    scenario_key: scenarioKey,
    intent: `按反馈修正后的报销 ${stamp}`,
    tool: 'expense.draft_voucher',
    params: {
      claim_id: `prp-big-${stamp}`,
      invoice_no: `PRP-BIG-${stamp}`,
      amount_cents: 128800,
      currency: 'CNY',
      category: 'travel',
      over_standard: false,
      standard_cents: 200000,
    },
    parent_id: rejectedDraft.id,
  });
  const revisedP = proposalOf(revised);
  evidence('修正提议', { id: revisedP.id, parent_id: revisedP.parentId, revision: revisedP.revision });
  check('修正链 parent_id 正确', revisedP.parentId === rejectedDraft.id, revisedP);
  check('修正后 revision=1', revisedP.revision === 1, revisedP);

  await post(memberCookie, `/api/v1/kernel/proposals/${revisedP.id}/actions`, { action: 'submit' });
  const revisedArb = await post(memberCookie, `/api/v1/kernel/proposals/${revisedP.id}/actions`, {
    action: 'arbitrate',
  });
  check('修正后重新仲裁通过', proposalOf(revisedArb).status === 'approved', revisedArb.json);

  // ---------- 3. 需人工确认 → 审批 → 执行 ----------
  console.log('\n[3] require_approval → 审批 → 执行（复用实例）');
  const instancesBefore = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_instances WHERE scenario_key = $1`,
    [scenarioKey],
  );
  const pendingCreate = await post(memberCookie, '/api/v1/kernel/proposals', {
    scenario_key: scenarioKey,
    intent: `大额报销需确认 ${stamp}`,
    tool: 'expense.draft_voucher',
    params: {
      claim_id: `prp-mid-${stamp}`,
      invoice_no: `PRP-MID-${stamp}`,
      amount_cents: 400000,
      currency: 'CNY',
      category: 'travel',
      over_standard: false,
      standard_cents: 200000,
    },
  });
  const pendingDraft = proposalOf(pendingCreate);
  await post(memberCookie, `/api/v1/kernel/proposals/${pendingDraft.id}/actions`, { action: 'submit' });
  const pendingArb = await post(memberCookie, `/api/v1/kernel/proposals/${pendingDraft.id}/actions`, {
    action: 'arbitrate',
  });
  const pendingP = proposalOf(pendingArb);
  const pendingDecision = ((pendingP.arbitration ?? {}) as Record<string, unknown>).decision;
  evidence('待审批', {
    status: pendingArb.status,
    proposal_status: pendingP.status,
    decision: pendingDecision,
    instance_id: pendingP.instanceId,
    approval_id: pendingP.approvalId,
  });
  check('三态为 require_approval', pendingDecision === 'require_approval', pendingP);
  check('状态为 arbitrated', pendingP.status === 'arbitrated', pendingP);
  check('已关联实例', typeof pendingP.instanceId === 'string', pendingP);
  check('已关联审批单', typeof pendingP.approvalId === 'string', pendingP);

  const decided = await post(adminCookie, `/api/v1/kernel/proposals/${pendingP.id}/actions`, {
    action: 'decide',
    decision: 'approve',
    comment: '金额合理，同意执行',
  });
  evidence('审批', { status: decided.status, proposal_status: proposalOf(decided).status });
  check('审批通过后状态为 approved', proposalOf(decided).status === 'approved', decided.json);

  const executed = await post(memberCookie, `/api/v1/kernel/proposals/${pendingP.id}/actions`, {
    action: 'execute',
  });
  const executedP = proposalOf(executed);
  evidence('执行', {
    status: executed.status,
    proposal_status: executedP.status,
    instance_id: executedP.instanceId,
    run_state: (dataOf(executed).run as Record<string, unknown> | undefined)?.state,
  });
  check('执行后状态为 executed', executedP.status === 'executed', executed.json);
  check('执行复用仲裁阶段实例', executedP.instanceId === pendingP.instanceId, {
    before: pendingP.instanceId,
    after: executedP.instanceId,
  });

  const instancesAfter = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_instances WHERE scenario_key = $1`,
    [scenarioKey],
  );
  check(
    '审批 + 执行全程只创建 1 个实例',
    (instancesAfter.rows[0]?.n ?? 0) === (instancesBefore.rows[0]?.n ?? 0) + 1,
    { before: instancesBefore.rows[0]?.n, after: instancesAfter.rows[0]?.n },
  );

  // ---------- 4. 全链路追溯 ----------
  console.log('\n[4] 追溯与事件流水');
  const detail = await get(memberCookie, `/api/v1/kernel/proposals/${pendingP.id}`);
  const detailData = dataOf(detail);
  const events = (detailData.events ?? []) as Array<Record<string, unknown>>;
  const audits = (detailData.audits ?? []) as Array<Record<string, unknown>>;
  evidence('事件流水', events.map((event) => event.type));
  evidence('审计条数', audits.length);
  check('详情返回 200', detail.status === 200, detail.json);
  check('事件覆盖创建/提交/仲裁/审批/执行', ['proposal.created', 'proposal.submitted', 'proposal.arbitrated', 'proposal.approved', 'proposal.executed'].every((type) => events.some((event) => event.type === type)), events);
  check('详情包含审批单', Boolean(detailData.approval), detailData.approval);
  check('详情包含实例', Boolean(detailData.instance), detailData.instance);
  check('详情包含审计引用', audits.length >= 3, audits.length);

  // ---------- 5. 自然语言通道 ----------
  console.log('\n[5] 自然语言 → 结构化提议');
  const extracted = await post(memberCookie, '/api/v1/kernel/proposals/extract', {
    scenario_key: scenarioKey,
    message: `我昨天出差打车花了 860 元，发票号 INV-NL-${stamp}，帮我提交报销`,
    submit: false,
  });
  if (extracted.status === 201) {
    const nl = proposalOf(extracted);
    evidence('抽取结果', {
      id: nl.id,
      intent: nl.intent,
      tool: nl.tool,
      params: nl.params,
      status: nl.status,
    });
    // 校验口径：模型可以选场景声明的任意工具（读/写），不限定为某一个
    const { SCENARIO_PACKS } = await import('@/scenarios/generated');
    const declaredTools = new Set(
      (SCENARIO_PACKS.find((pack) => pack.manifest.key === scenarioKey)?.manifest.tools ?? []).map(
        (tool) => tool.name,
      ),
    );
    check('自然语言提议已落库', nl.status === 'draft' && typeof nl.id === 'string', nl);
    check(
      '抽取出的工具在场景声明内',
      nl.tool === null || declaredTools.has(String(nl.tool)),
      { tool: nl.tool, declared: [...declaredTools] },
    );
  } else {
    evidence('HTTP 抽取未成功（网关未配置）', extracted.json);
    check('抽取失败必须是明确错误码', extracted.status === 422 || extracted.status === 502, extracted.json);
  }

  // 5b. 用注入的 completer 验证「解析 → 落库 → 提交 → 仲裁」整条通道（不依赖外部网关）
  const { extractProposal } = await import('@/kernel/proposal');
  const { ensureKernelBooted } = await import('@/scenarios/bootstrap');
  await ensureKernelBooted();
  const injected = await extractProposal({
    actor: { id: 'u-demo-member', role: 'member', teamId: null, tenantId: 't-default' },
    scenarioKey,
    message: `打车 860 元，发票 INV-STUB-${stamp}`,
    submit: true,
    completer: (async () => ({
      success: true,
      data: {
        content: JSON.stringify({
          intent: '提交一笔打车报销',
          tool: 'expense.draft_voucher',
          params: {
            claim_id: `prp-nl-${stamp}`,
            invoice_no: `INV-STUB-${stamp}`,
            amount_cents: 86000,
            currency: 'CNY',
            category: 'travel',
            over_standard: false,
            standard_cents: 200000,
          },
          reasoning: '用户描述了金额与发票号，选择报销草稿工具',
          confidence: 0.92,
        }),
        model: 'stub',
      },
    })) as never,
  });
  evidence('注入抽取结果', {
    id: injected.id,
    intent: injected.intent,
    tool: injected.tool,
    status: injected.status,
    decision: injected.arbitration?.decision,
  });
  check('自然语言通道落库并仲裁', injected.status === 'approved', injected);
  check('抽取工具与入参被结构化保留', injected.tool === 'expense.draft_voucher' && (injected.params as Record<string, unknown>).amount_cents === 86000, injected);

  // ---------- 6. 数据库汇总 ----------
  console.log('\n[6] 数据库汇总');
  const summary = await queryDb<{ status: string; n: number }>(
    `SELECT status, COUNT(*)::int AS n FROM kernel_proposals WHERE tenant_id = 't-default' GROUP BY status ORDER BY status`,
  );
  evidence('提议状态分布', summary.rows);
  const eventCount = await queryDb<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM kernel_proposal_events WHERE tenant_id = 't-default'`,
  );
  evidence('事件总数', eventCount.rows[0]?.n);
  check('状态覆盖 approved/executed/rejected', ['approved', 'executed', 'rejected'].every((s) => summary.rows.some((row) => row.status === s)), summary.rows);
  check('事件总数大于 0', (eventCount.rows[0]?.n ?? 0) > 0, eventCount.rows[0]);

  console.log(`\n${failures === 0 ? '全部通过' : `失败 ${failures} 项`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
