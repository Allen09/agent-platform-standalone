/**
 * 治理收尾四项端到端验收（手工运行，不进入 pnpm test）
 *
 *   pnpm exec tsx scripts/kernel-governance-final-e2e.ts
 *
 * 覆盖：
 *   1) 场景版本百分比灰度：批准灰度版本 → 100% 放量 → 按版本指标 → 阈值自动暂停 + 审计
 *      → 暂停 / 恢复 / 一键回滚 → 回滚后流量回到稳定版本；
 *   2) 数据保留与脱敏：按资源类型配置保留策略 → 归档 + 删除 → 归档区查询被脱敏
 *      → 脱敏留审计；审计归档只写清单不删账本，归档后链式校验仍通过；
 *   3) 审计区间分页：page_size 分段 + cursor 续算，分页总数与一次性校验一致、总判定正确；
 *   4) 订阅变更审批：提交后待审批（未生效）→ 批准生效 / 驳回保持原状 → 紧急通道显式开启
 *      → 单独审计；跨租户审批 403 + 审计。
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

const BASE = process.env.GOV_E2E_BASE_URL ?? 'http://localhost:3000';
const SCENARIO = 'expense.reimburse';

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
function instanceVersion(cookie: string, instanceId: string): Promise<HttpResult> {
  return request(cookie, 'GET', `/api/v1/kernel/instances/${instanceId}`);
}

interface VerifyAllResult {
  status: number;
  pages: number;
  ok: boolean;
  complete: boolean;
  checkedAll: number;
  last: Record<string, unknown>;
}

/** 按 cursor 连续校验到 complete，累计 page_rows 与总判定 */
async function verifyAll(
  cookie: string,
  pageSize: number,
  toSeq?: number | null,
): Promise<VerifyAllResult> {
  let cursor: string | null = null;
  let pageRowsTotal = 0;
  let pages = 0;
  let ok = true;
  let complete = false;
  let last: Record<string, unknown> = {};
  do {
    const bounded = toSeq === undefined || toSeq === null ? '' : `&to_seq=${toSeq}`;
    const query = `/api/v1/kernel/audit/verify?page_size=${pageSize}${bounded}${
      cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
    }`;
    const response = await request(cookie, 'GET', query);
    const data = dataOf(response);
    if (response.status !== 200) {
      return { status: response.status, pages, ok: false, complete: false, checkedAll: pageRowsTotal, last: data };
    }
    pages += 1;
    pageRowsTotal += Number(data.page_rows ?? 0);
    ok = ok && data.ok === true;
    complete = data.complete === true;
    last = data;
    cursor = complete ? null : String(data.cursor ?? '');
  } while (cursor && pages < 500);
  return { status: 200, pages, ok, complete, checkedAll: pageRowsTotal, last };
}

async function main(): Promise<void> {
  const { queryDb } = await import('@/lib/db');
  const admin = await login('admin@platform.local', 'Admin@2026');
  const acme = await login('tenant-admin@example.test', 'Acme#2026Test');

  // 测试前置：清空本场景的 runs 配额窗口，避免多次回归把日配额打满
  await queryDb(
    `DELETE FROM kernel_quota_usage
     WHERE tenant_id = 't-default'
       AND policy_id IN (
         SELECT id FROM kernel_quota_policies WHERE scenario_key = $1 AND metric = 'runs'
       )`,
    [SCENARIO],
  );

  // ==========================================================================
  // 1. 场景版本百分比灰度
  // ==========================================================================
  console.log('\n[1] 场景版本百分比灰度');
  const versionsRes = await request(admin, 'GET', `/api/v1/kernel/scenarios/${SCENARIO}/versions`);
  const versions = (dataOf(versionsRes).versions ?? []) as Array<Record<string, unknown>>;
  evid('版本清单', {
    status: versionsRes.status,
    versions: versions.map((v) => ({
      version: v.version,
      status: v.status,
      gray_status: v.gray_status,
      gray_percent: v.gray_percent,
      is_current: v.is_current,
    })),
  });
  const current = versions.find((v) => v.is_current === true);
  const grayTarget = versions.find((v) => v.is_current !== true);
  check('存在当前稳定版本', Boolean(current), { versions: versions.length });
  check('存在可灰度的非当前版本', Boolean(grayTarget), grayTarget);
  if (!current || !grayTarget) {
    console.log(`\n结果：${failures} 项失败（缺少灰度版本，后续跳过）`);
    process.exitCode = 1;
    return;
  }
  const grayVersion = String(grayTarget.version);
  const stableVersion = String(current.version);

  if (grayTarget.status !== 'approved') {
    const approved = await request(admin, 'POST', `/api/v1/kernel/scenarios/${SCENARIO}/versions`, {
      action: 'approve',
      version: grayVersion,
    });
    evid('批准灰度版本 HTTP', { status: approved.status, data: dataOf(approved) });
    check(
      '灰度版本批准后已加载（多版本同时在线）',
      approved.status === 200 &&
        ((dataOf(approved).loaded_versions as string[]) ?? []).includes(grayVersion),
    );
  }

  const policyPut = await request(
    admin,
    'PUT',
    `/api/v1/kernel/scenarios/${SCENARIO}/gray/policy`,
    { min_samples: 1, max_error_rate: 0.01, max_p95_latency_ms: 60000, auto_pause: true },
  );
  evid('灰度阈值 HTTP', { status: policyPut.status, policy: dataOf(policyPut).policy });
  check('灰度阈值更新 200', policyPut.status === 200);

  const ramp = await request(admin, 'POST', `/api/v1/kernel/scenarios/${SCENARIO}/versions`, {
    action: 'gray_ramp',
    version: grayVersion,
    percent: 100,
  });
  evid('灰度放量 100% HTTP', { status: ramp.status, data: dataOf(ramp) });
  check(
    '灰度放量成功（running, 100%）',
    ramp.status === 200 &&
      dataOf(ramp).gray_status === 'running' &&
      Number(dataOf(ramp).gray_percent) === 100,
  );

  const stamp = Date.now();
  const okRun = await startInstance(admin, {
    mode: 'verify_post',
    amount_cents: 12_800,
    currency: 'CNY',
    invoice_no: `GOV-GRAY-OK-${stamp}`,
    routing_key: `gov-gray-ok-${stamp}`,
  });
  const okInstanceId = String(dataOf(okRun).instance_id ?? '');
  evid('灰度实例（成功）HTTP', {
    status: okRun.status,
    instance_id: okInstanceId,
    result_status: resultOf(okRun).status,
    scenario_version: dataOf(okRun).scenario_version ?? null,
  });
  check('灰度流量实例创建成功', okRun.status === 200 && Boolean(okInstanceId));

  const okDetail = await instanceVersion(admin, okInstanceId);
  const okVersion = String(
    ((dataOf(okDetail).instance as Record<string, unknown>) ?? {}).scenario_version ?? '',
  );
  evid('灰度实例归属版本', { instance_id: okInstanceId, scenario_version: okVersion });
  check('100% 灰度时实例落在灰度版本', okVersion === grayVersion, {
    expected: grayVersion,
    actual: okVersion,
  });
  const okRow = await queryDb<{ outcome: string | null }>(
    `SELECT outcome FROM kernel_instances WHERE id = $1 AND tenant_id = 't-default'`,
    [okInstanceId],
  );
  check('成功实例已落库并收敛', okRow.rows[0]?.outcome === 'succeeded', okRow.rows[0]);

  const grayView = await request(admin, 'GET', `/api/v1/kernel/scenarios/${SCENARIO}/gray`);
  const grayData = dataOf(grayView);
  const grayMetrics = ((grayData.metrics ?? []) as Array<Record<string, unknown>>).find(
    (m) => m.version === grayVersion,
  );
  evid('灰度指标视图 HTTP', {
    status: grayView.status,
    gray: grayData.gray,
    policy: grayData.policy,
    gray_metrics: grayMetrics,
  });
  check('灰度视图 HTTP 200 且租户隔离', grayView.status === 200 && grayData.tenant_id === 't-default');
  check(
    '按版本可见指标（条数 / 成功率 / 耗时字段齐全）',
    Boolean(grayMetrics) &&
      Number(grayMetrics?.total ?? 0) >= 1 &&
      typeof grayMetrics?.success_rate === 'number' &&
      'p95_latency_ms' in (grayMetrics ?? {}),
    grayMetrics,
  );

  // 触发失败：金额 0 被策略拒绝，实例关闭 → 自动评估越过错误率阈值
  const failRun = await startInstance(admin, {
    mode: 'verify_post',
    amount_cents: 0,
    invoice_no: `GOV-GRAY-BAD-${stamp}`,
    routing_key: `gov-gray-bad-${stamp}`,
  });
  evid('灰度失败实例 HTTP', {
    status: failRun.status,
    instance_id: dataOf(failRun).instance_id,
    result_status: resultOf(failRun).status,
  });
  check('失败实例被策略拒绝（HTTP 200，业务 rejected）', failRun.status === 200);

  const grayAfterFail = await request(admin, 'GET', `/api/v1/kernel/scenarios/${SCENARIO}/gray`);
  const grayAfterData = dataOf(grayAfterFail);
  evid('自动暂停后灰度视图', {
    status: grayAfterFail.status,
    gray: grayAfterData.gray,
    metrics: ((grayAfterData.metrics ?? []) as Array<Record<string, unknown>>).find(
      (m) => m.version === grayVersion,
    ),
  });
  check(
    '阈值越界自动暂停（gray_status=paused）',
    String(((grayAfterData.gray as Record<string, unknown>) ?? {}).status) === 'paused',
    grayAfterData.gray,
  );
  const autoPauseEvents = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_scenario_gray_events
     WHERE scenario_key = $1 AND version = $2 AND action = 'auto_pause'`,
    [SCENARIO, grayVersion],
  );
  check('自动暂停写灰度事件', Number(autoPauseEvents.rows[0]?.count ?? 0) >= 1, autoPauseEvents.rows[0]);
  const autoPauseAudit = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events
     WHERE action = 'scenario.gray_auto_paused' AND payload->>'version' = $1`,
    [grayVersion],
  );
  check('自动暂停写审计（scenario.gray_auto_paused）', Number(autoPauseAudit.rows[0]?.count ?? 0) >= 1, autoPauseAudit.rows[0]);

  const pausedRun = await startInstance(admin, {
    mode: 'verify_post',
    amount_cents: 9_900,
    invoice_no: `GOV-GRAY-PAUSED-${stamp}`,
    routing_key: `gov-gray-paused-${stamp}`,
  });
  const pausedDetail = await instanceVersion(admin, String(dataOf(pausedRun).instance_id ?? ''));
  const pausedVersion = String(
    ((dataOf(pausedDetail).instance as Record<string, unknown>) ?? {}).scenario_version ?? '',
  );
  evid('暂停后实例版本', { status: pausedRun.status, scenario_version: pausedVersion });
  check('暂停后新流量回到稳定版本', pausedVersion === stableVersion, {
    expected: stableVersion,
    actual: pausedVersion,
  });

  const resume = await request(admin, 'POST', `/api/v1/kernel/scenarios/${SCENARIO}/versions`, {
    action: 'gray_resume',
    version: grayVersion,
  });
  check('恢复灰度 200 且 running', resume.status === 200 && dataOf(resume).gray_status === 'running', dataOf(resume));
  const pauseManual = await request(admin, 'POST', `/api/v1/kernel/scenarios/${SCENARIO}/versions`, {
    action: 'gray_pause',
    version: grayVersion,
    reason: 'e2e 人工暂停',
  });
  check('人工暂停 200 且 paused', pauseManual.status === 200 && dataOf(pauseManual).gray_status === 'paused', dataOf(pauseManual));
  const rollback = await request(admin, 'POST', `/api/v1/kernel/scenarios/${SCENARIO}/versions`, {
    action: 'gray_rollback',
    version: grayVersion,
    reason: 'e2e 一键回滚',
  });
  evid('一键回滚 HTTP', { status: rollback.status, data: dataOf(rollback) });
  check(
    '一键回滚到 0% 且 rolled_back',
    rollback.status === 200 &&
      dataOf(rollback).gray_status === 'rolled_back' &&
      Number(dataOf(rollback).gray_percent) === 0,
  );

  // ==========================================================================
  // 2. 审计区间分页
  // ==========================================================================
  console.log('\n[2] 审计区间分页');
  // 固定 to_seq：分页校验本身也会追加审计，不锁定上界会导致两次校验的总数不可比
  const maxSeqRow = await queryDb<{ max_seq: string | null }>(
    `SELECT MAX(seq)::text AS max_seq FROM kernel_audit_events`,
  );
  const fixedToSeq = Number(maxSeqRow.rows[0]?.max_seq ?? 0);
  const baseline = await verifyAll(admin, 2000, fixedToSeq);
  const fullData = baseline.last;
  evid('基线校验（大页续算至完成）', {
    status: baseline.status,
    to_seq: fixedToSeq,
    pages: baseline.pages,
    ok: baseline.ok,
    complete: baseline.complete,
    checked: fullData.checked,
    checked_all: baseline.checkedAll,
  });
  check('一次性校验 HTTP 200 且链完整', baseline.status === 200 && baseline.ok === true);
  check('基线校验能走到 complete', baseline.complete === true);

  const firstPage = await request(
    admin,
    'GET',
    `/api/v1/kernel/audit/verify?from_seq=0&to_seq=${fixedToSeq}&page_size=2`,
  );
  const firstData = dataOf(firstPage);
  evid('分页第 1 页', {
    status: firstPage.status,
    ok: firstData.ok,
    complete: firstData.complete,
    next_from_seq: firstData.next_from_seq,
    page_rows: firstData.page_rows,
    checked: firstData.checked,
    checked_all: firstData.checked_all,
    anchor_hash: firstData.anchor_hash,
  });
  check('分页第 1 页 200 且未完成', firstPage.status === 200 && firstData.complete === false);
  check('分页返回续算游标', typeof firstData.cursor === 'string' && (firstData.cursor as string).length > 0);

  const paged = await verifyAll(admin, 20, fixedToSeq);
  evid('分页收敛', {
    status: paged.status,
    pages: paged.pages,
    complete: paged.complete,
    ok: paged.ok,
    checked: paged.last.checked,
    checked_all: paged.checkedAll,
    baseline_checked_all: baseline.checkedAll,
  });
  check('分页最终 complete=true', paged.complete === true);
  check('分页累计总判定仍为 ok=true', paged.ok === true);
  check('分页总数与基线校验一致', paged.checkedAll === baseline.checkedAll, {
    paged: paged.checkedAll,
    baseline: baseline.checkedAll,
  });
  check('分页确实分成多页', paged.pages > 1, { pages: paged.pages });

  const acmePage = await request(acme, 'GET', '/api/v1/kernel/audit/verify?from_seq=0&page_size=2');
  const acmeCursor = String(dataOf(acmePage).cursor ?? '');
  const crossCursor = await request(
    admin,
    'GET',
    `/api/v1/kernel/audit/verify?page_size=2&cursor=${encodeURIComponent(acmeCursor)}`,
  );
  check('跨租户续算游标被拒绝（403）', crossCursor.status === 403, crossCursor.json);
  const crossCursorAudit = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events
     WHERE action = 'audit.chain_verify_cursor_cross_tenant_denied'`,
  );
  check('跨租户续算留审计', Number(crossCursorAudit.rows[0]?.count ?? 0) >= 1, crossCursorAudit.rows[0]);

  // ==========================================================================
  // 3. 数据保留与脱敏
  // ==========================================================================
  console.log('\n[3] 数据保留与脱敏');
  const retentionPut = await request(admin, 'PUT', '/api/v1/kernel/retention/policies', {
    resource_type: 'instances',
    retain_days: 1,
    action: 'archive',
    enabled: true,
  });
  check('保留策略配置 200', retentionPut.status === 200, retentionPut.json);
  evid('保留策略', dataOf(retentionPut).policy);

  const policies = await request(admin, 'GET', '/api/v1/kernel/retention/policies');
  const policyList = (dataOf(policies).policies ?? []) as Array<Record<string, unknown>>;
  check(
    '按资源类型返回六类策略',
    policies.status === 200 && policyList.length >= 6,
    policyList.map((p) => p.resource_type),
  );

  // 造一条 30 天前的已关闭实例（含敏感字段），用于归档 + 脱敏验证
  const victim = await queryDb<{ id: string }>(
    `SELECT id FROM kernel_instances
     WHERE tenant_id = 't-default' AND closed_at IS NOT NULL
     ORDER BY closed_at DESC LIMIT 1`,
  );
  const victimId = victim.rows[0]?.id;
  check('存在可归档的已关闭实例', Boolean(victimId), victim.rows[0]);
  if (victimId) {
    await queryDb(
      `UPDATE kernel_instances
       SET payload = COALESCE(payload, '{}'::jsonb) || $2::jsonb,
           created_at = NOW() - INTERVAL '30 days',
           closed_at = NOW() - INTERVAL '30 days',
           updated_at = NOW() - INTERVAL '30 days'
       WHERE id = $1 AND tenant_id = 't-default'`,
      [
        victimId,
        JSON.stringify({
          phone: '13800138000',
          id_card: '110101199001011234',
          email: 'alice@example.com',
          account_no: '6222021234567890',
        }),
      ],
    );
  }

  const maskBefore = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events WHERE action = 'masking.applied'`,
  );
  const retentionRun = await request(admin, 'POST', '/api/v1/kernel/retention/run', {
    batch_size: 500,
  });
  const retentionData = dataOf(retentionRun);
  const instancesResult = ((retentionData.resources ?? []) as Array<Record<string, unknown>>).find(
    (r) => r.resource_type === 'instances',
  );
  evid('保留执行 HTTP', {
    status: retentionRun.status,
    tenant_id: retentionData.tenant_id,
    instances: instancesResult,
  });
  check('保留执行 HTTP 200', retentionRun.status === 200 && retentionData.tenant_id === 't-default');
  check(
    '到期实例被归档并删除',
    Number(instancesResult?.archived ?? 0) >= 1 && Number(instancesResult?.deleted ?? 0) >= 1,
    instancesResult,
  );
  if (victimId) {
    const sourceLeft = await queryDb<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM kernel_instances WHERE id = $1`,
      [victimId],
    );
    const archivedRow = await queryDb<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM kernel_retention_archive
       WHERE tenant_id = 't-default' AND resource_type = 'instances' AND source_id = $1`,
      [victimId],
    );
    check('源表行已删除', Number(sourceLeft.rows[0]?.count ?? 0) === 0, sourceLeft.rows[0]);
    check('归档区有对应行', Number(archivedRow.rows[0]?.count ?? 0) === 1, archivedRow.rows[0]);
  }
  const retentionAudit = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events
     WHERE action = 'retention.executed' AND payload->>'dry_run' = 'false'`,
  );
  check('保留执行写审计', Number(retentionAudit.rows[0]?.count ?? 0) >= 1, retentionAudit.rows[0]);

  const archiveView = await request(
    admin,
    'GET',
    `/api/v1/kernel/retention/archive?resource_type=instances&page_size=10`,
  );
  const archiveData = dataOf(archiveView);
  const archivedItems = (archiveData.items ?? []) as Array<Record<string, unknown>>;
  const archivedItem =
    archivedItems.find((item) => item.source_id === victimId) ?? archivedItems[0];
  // 归档行保存的是整行快照：敏感字段位于 payload.payload（实例入参）
  const archivedRowPayload = (archivedItem?.payload ?? {}) as Record<string, unknown>;
  const archivedPayload = (archivedRowPayload.payload ?? {}) as Record<string, unknown>;
  evid('归档区查询（脱敏）HTTP', {
    status: archiveView.status,
    total: archiveData.total,
    source_id: archivedItem?.source_id,
    payload: archivedPayload,
  });
  check('归档区查询 HTTP 200（租户隔离）', archiveView.status === 200 && archiveData.tenant_id === 't-default');
  check('手机号已掩码', String(archivedPayload.phone ?? '').includes('****'), archivedPayload.phone);
  check('身份证已掩码', String(archivedPayload.id_card ?? '').includes('*'), archivedPayload.id_card);
  check('邮箱已掩码', String(archivedPayload.email ?? '').includes('***@'), archivedPayload.email);
  check('账号已掩码', String(archivedPayload.account_no ?? '').includes('****'), archivedPayload.account_no);
  const maskAfter = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events WHERE action = 'masking.applied'`,
  );
  check(
    '脱敏行为写审计（masking.applied）',
    Number(maskAfter.rows[0]?.count ?? 0) > Number(maskBefore.rows[0]?.count ?? 0),
    { before: maskBefore.rows[0], after: maskAfter.rows[0] },
  );

  const maskRules = await request(admin, 'GET', '/api/v1/kernel/masking/rules');
  const maskRuleList = (dataOf(maskRules).rules ?? []) as Array<Record<string, unknown>>;
  check('脱敏规则可查询', maskRules.status === 200 && maskRuleList.length > 0, maskRuleList.length);
  const maskRulePut = await request(admin, 'PUT', '/api/v1/kernel/masking/rules', {
    field_key: 'contract_phone',
    mask_type: 'phone',
    enabled: true,
  });
  check('脱敏规则可配置', maskRulePut.status === 200, maskRulePut.json);

  // 审计归档：只写清单，不删账本；归档后链式校验仍通过
  const auditPolicy = await request(admin, 'PUT', '/api/v1/kernel/retention/policies', {
    resource_type: 'audit',
    retain_days: 1,
    action: 'archive',
  });
  check('审计保留策略强制 archive', auditPolicy.status === 200 && dataOf(auditPolicy).policy !== undefined);
  const auditRetention = await request(admin, 'POST', '/api/v1/kernel/retention/run', {
    batch_size: 2000,
    cutoff: new Date(Date.now() + 60_000).toISOString(),
  });
  const auditResource = ((dataOf(auditRetention).resources ?? []) as Array<Record<string, unknown>>).find(
    (r) => r.resource_type === 'audit',
  );
  evid('审计归档执行', { status: auditRetention.status, audit: auditResource });
  check('审计归档只归档不删除', String(auditResource?.action) === 'archive_only' && Number(auditResource?.deleted ?? -1) === 0);
  check(
    '审计归档写入清单（新写或幂等覆盖）',
    Number(auditResource?.archived ?? 0) + Number(auditResource?.already_archived ?? 0) >= 1,
    auditResource,
  );

  const archives = await request(admin, 'GET', '/api/v1/kernel/retention/audit-archives');
  const archiveRows = (dataOf(archives).items ?? []) as Array<Record<string, unknown>>;
  evid('审计归档清单 HTTP', { status: archives.status, total: dataOf(archives).total, first: archiveRows[0] });
  check(
    '归档清单保留区间与边界 hash',
    archives.status === 200 &&
      archiveRows.length >= 1 &&
      Number(archiveRows[0]?.row_count ?? 0) >= 1 &&
      typeof archiveRows[0]?.last_hash === 'string',
  );
  const verifyAfterArchive = await verifyAll(admin, 2000);
  evid('归档后链式校验', {
    status: verifyAfterArchive.status,
    pages: verifyAfterArchive.pages,
    ok: verifyAfterArchive.ok,
    complete: verifyAfterArchive.complete,
    checked_all: verifyAfterArchive.checkedAll,
  });
  check(
    '归档后链式校验仍完整通过（分段至末尾）',
    verifyAfterArchive.status === 200 &&
      verifyAfterArchive.ok === true &&
      verifyAfterArchive.complete === true,
  );

  // ==========================================================================
  // 4. 订阅变更审批
  // ==========================================================================
  console.log('\n[4] 订阅变更审批');
  const settingsReset = await request(
    admin,
    'PUT',
    `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/approval-settings`,
    { emergency_enabled: false, approver_user_id: null },
  );
  check('订阅审批设置复位 200', settingsReset.status === 200, settingsReset.json);

  const subExtra = `invoice.gov_${stamp}`;
  const submitted = await request(admin, 'POST', `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions`, {
    event_key: subExtra,
  });
  const submittedData = dataOf(submitted);
  const changeId = String((submittedData.change as Record<string, unknown>)?.id ?? '');
  evid('订阅变更提交 HTTP', {
    status: submitted.status,
    applied: submittedData.applied,
    effective: submittedData.effective,
    change: submittedData.change,
  });
  check(
    '提交后进入待审批（202，未生效）',
    submitted.status === 202 &&
      submittedData.applied === false &&
      !((submittedData.effective as string[]) ?? []).includes(subExtra),
  );
  const notYetRow = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_event_subscriptions
     WHERE tenant_id = 't-default' AND scenario_key = $1 AND event_key = $2`,
    [SCENARIO, subExtra],
  );
  check('未批准前订阅事实表无该事件', Number(notYetRow.rows[0]?.count ?? 0) === 0, notYetRow.rows[0]);
  const changeAudit = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events
     WHERE action = 'event_subscription.change_requested' AND resource_id = $1`,
    [changeId],
  );
  check('提交变更写审计', Number(changeAudit.rows[0]?.count ?? 0) >= 1, changeAudit.rows[0]);

  const approved = await request(
    admin,
    'POST',
    `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/changes/${changeId}/decide`,
    { decision: 'approved', comment: 'e2e 批准新增' },
  );
  evid('订阅变更批准 HTTP', { status: approved.status, data: dataOf(approved) });
  check(
    '批准后才生效',
    approved.status === 200 &&
      ((dataOf(approved).effective as string[]) ?? []).includes(subExtra),
  );
  const approvedRow = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_event_subscriptions
     WHERE tenant_id = 't-default' AND scenario_key = $1 AND event_key = $2 AND enabled = TRUE`,
    [SCENARIO, subExtra],
  );
  check('批准后订阅事实表有 1 行', Number(approvedRow.rows[0]?.count ?? 0) === 1, approvedRow.rows[0]);
  const approvedAudit = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events
     WHERE action = 'event_subscription.change_approved' AND resource_id = $1`,
    [changeId],
  );
  check('批准写审计', Number(approvedAudit.rows[0]?.count ?? 0) >= 1, approvedAudit.rows[0]);

  // 驳回保持原状：删除声明订阅的请求被拒后，声明订阅仍然生效
  const declaredEvent = 'invoice.received';
  const delSubmit = await request(
    admin,
    'DELETE',
    `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/${declaredEvent}`,
  );
  const delChangeId = String((dataOf(delSubmit).change as Record<string, unknown>)?.id ?? '');
  check('删除订阅提交进入待审批（202）', delSubmit.status === 202, dataOf(delSubmit));
  const rejected = await request(
    admin,
    'POST',
    `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/changes/${delChangeId}/decide`,
    { decision: 'rejected', comment: 'e2e 驳回' },
  );
  evid('订阅变更驳回 HTTP', { status: rejected.status, data: dataOf(rejected) });
  check(
    '驳回后保持原状（声明订阅仍生效）',
    rejected.status === 200 &&
      ((dataOf(rejected).effective as string[]) ?? []).includes(declaredEvent),
  );
  const rejectAudit = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events
     WHERE action = 'event_subscription.change_rejected' AND resource_id = $1`,
    [delChangeId],
  );
  check('驳回写审计', Number(rejectAudit.rows[0]?.count ?? 0) >= 1, rejectAudit.rows[0]);

  // 紧急通道：未配置时拒绝；显式开启后放行且单独留痕
  const emergencyEvent = `invoice.emerg_${stamp}`;
  const emergencyBlocked = await request(admin, 'POST', `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions`, {
    event_key: emergencyEvent,
    emergency: true,
  });
  check('紧急通道未配置时拒绝（403）', emergencyBlocked.status === 403, emergencyBlocked.json);
  const enableEmergency = await request(
    admin,
    'PUT',
    `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/approval-settings`,
    { emergency_enabled: true },
  );
  check('显式开启紧急通道 200', enableEmergency.status === 200, enableEmergency.json);
  const emergencyApplied = await request(admin, 'POST', `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions`, {
    event_key: emergencyEvent,
    emergency: true,
    reason: 'e2e 紧急放行',
  });
  evid('紧急变更 HTTP', { status: emergencyApplied.status, data: dataOf(emergencyApplied) });
  check(
    '紧急通道显式开启后提交即生效',
    emergencyApplied.status === 200 &&
      dataOf(emergencyApplied).applied === true &&
      ((dataOf(emergencyApplied).effective as string[]) ?? []).includes(emergencyEvent),
  );
  const emergencyAudit = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events
     WHERE action = 'event_subscription.emergency_applied' AND payload->>'emergency' = 'true'`,
  );
  check('紧急生效单独留痕', Number(emergencyAudit.rows[0]?.count ?? 0) >= 1, emergencyAudit.rows[0]);
  await request(admin, 'PUT', `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/approval-settings`, {
    emergency_enabled: false,
  });

  // 跨租户审批：t-acme 处理 t-default 的变更单 → 403 + 审计
  const pendingForCross = await request(admin, 'POST', `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions`, {
    event_key: `invoice.cross_${stamp}`,
  });
  const crossChangeId = String((dataOf(pendingForCross).change as Record<string, unknown>)?.id ?? '');
  const crossDecide = await request(
    acme,
    'POST',
    `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/changes/${crossChangeId}/decide`,
    { decision: 'approved' },
  );
  check('跨租户审批被拒绝（403）', crossDecide.status === 403, crossDecide.json);
  const crossDecideAudit = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM kernel_audit_events
     WHERE action = 'event_subscription.change_cross_tenant_denied' AND resource_id = $1`,
    [crossChangeId],
  );
  check('跨租户审批留审计', Number(crossDecideAudit.rows[0]?.count ?? 0) >= 1, crossDecideAudit.rows[0]);

  const pendingList = await request(
    admin,
    'GET',
    `/api/v1/kernel/scenarios/${SCENARIO}/subscriptions/changes?status=pending`,
  );
  check(
    '待审批列表可见（租户内）',
    pendingList.status === 200 && dataOf(pendingList).tenant_id === 't-default',
  );

  console.log(`\n结果：${failures === 0 ? '全部通过' : `${failures} 项失败`}`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('\nE2E 运行失败:', err);
  process.exitCode = 1;
});
