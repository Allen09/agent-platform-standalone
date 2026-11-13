/**
 * P1-8 通知外发通道验收脚本（手工运行，不进入 pnpm test）
 *
 *   pnpm dlx tsx scripts/kernel-p1-notify-e2e.ts
 *
 * 前置：pnpm db:init && pnpm run build:standalone && pnpm start
 *
 * 覆盖：
 *   1. 渠道适配：webhook（本地 mock 接收端）、凭据 env 引用（不落明文）；
 *   2. 真实投递：审批待办触发 → 收到带 Bearer 凭据的 POST；
 *   3. 失败退避重试：mock 返回 500 → retrying → 再试 → dead；
 *   4. 死信人工重发：重发后 mock 转成功 → succeeded；
 *   5. 触发点：approval.pending（真实启动场景）+ jobs.dead_letter_backlog（内核 fail 路径）；
 *   6. 可观测：按渠道/状态统计与最近失败；站内通知同步落库；
 *   7. 跨租户配置 403；明文凭据 400。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer, type Server } from 'node:http';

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
const TOKEN = 'local-e2e-token';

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

interface Captured {
  path: string;
  authorization: string | null;
  body: Record<string, unknown>;
}

interface MockState {
  failures: Captured[];
  failMode: boolean;
}

function startMock(port: number, state: MockState): Promise<Server> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        body = { raw };
      }
      state.failures.push({
        path: req.url ?? '',
        authorization: req.headers.authorization ?? null,
        body,
      });
      if ((req.url ?? '').startsWith('/fail') && state.failMode) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'mock failure' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolveListen(server));
  });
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

async function main(): Promise<void> {
  const { queryDb, getDbPool } = await import('@/lib/db');
  const { createJobsApi } = await import('@/kernel/jobs');

  const state: MockState = { failures: [], failMode: true };
  const port = Number(process.env.P1_NOTIFY_MOCK_PORT ?? 4319);
  const server = await startMock(port, state);
  evidence('mock webhook', `http://127.0.0.1:${port}`);

  const cookie = await login('admin@platform.local', 'Admin@2026');
  const stamp = Date.now();
  const userRow = await queryDb<{ id: string; tenant_id: string }>(
    `SELECT id, tenant_id FROM users WHERE email = 'admin@platform.local' LIMIT 1`,
  );
  const userId = userRow.rows[0]?.id ?? 'u-admin';
  const tenantId = userRow.rows[0]?.tenant_id ?? 't-default';
  evidence('租户/用户', { tenant_id: tenantId, user_id: userId });

  // 清掉当天 runs 配额，避免历史 e2e 累积导致 429
  await queryDb(
    `DELETE FROM kernel_quota_usage
     WHERE tenant_id = $1 AND policy_id LIKE 'kqp_expense_reimburse_runs%'`,
    [tenantId],
  );

  // ---------- 0. 清理旧渠道，配置两个 mock 渠道 ----------
  console.log('\n[0] 渠道配置');
  const existing = await http(cookie, '/api/v1/kernel/notifications/channels');
  const oldChannels = ((dataOf(existing).items ?? []) as Array<Record<string, unknown>>).filter(
    (item) => String(item.endpoint ?? '').includes(`127.0.0.1:${port}`),
  );
  for (const channel of oldChannels) {
    await http(cookie, '/api/v1/kernel/notifications/channels', {
      method: 'PUT',
      body: {
        channel: channel.channel,
        endpoint: channel.endpoint,
        credential_ref: channel.credential_ref,
        events: channel.events,
        enabled: false,
        max_attempts: channel.max_attempts,
        backoff_ms: channel.backoff_ms,
      },
    });
  }
  // 清掉本 mock 端口的历史投递，避免上一轮 e2e 的死信去重影响本轮断言
  await queryDb(
    `DELETE FROM kernel_notification_deliveries
     WHERE tenant_id = $1 AND channel_id IN (
       SELECT id FROM kernel_notification_channels
       WHERE tenant_id = $1 AND endpoint LIKE $2
     )`,
    [tenantId, `%127.0.0.1:${port}%`],
  );

  const okChannel = await http(cookie, '/api/v1/kernel/notifications/channels', {    method: 'PUT',
    body: {
      channel: 'webhook',
      endpoint: `http://127.0.0.1:${port}/ok`,
      credential_ref: 'env:KERNEL_NOTIFY_E2E_TOKEN',
      events: ['approval.pending'],
      enabled: true,
      max_attempts: 3,
      backoff_ms: 50,
    },
  });
  const okChannelId = String((dataOf(okChannel).channel as Record<string, unknown> | undefined)?.id ?? '');
  check('webhook 渠道配置 200', okChannel.status === 200, okChannel.json);
  check(
    '凭据以 env 引用落库',
    (dataOf(okChannel).channel as Record<string, unknown> | undefined)?.credential_ref ===
      'env:KERNEL_NOTIFY_E2E_TOKEN',
    okChannel.json,
  );
  evidence('渠道 A', dataOf(okChannel).channel);

  const failChannel = await http(cookie, '/api/v1/kernel/notifications/channels', {
    method: 'PUT',
    body: {
      channel: 'webhook',
      endpoint: `http://127.0.0.1:${port}/fail`,
      credential_ref: 'env:KERNEL_NOTIFY_E2E_TOKEN',
      events: ['jobs.dead_letter_backlog'],
      enabled: true,
      max_attempts: 2,
      backoff_ms: 50,
    },
  });
  const failChannelId = String((dataOf(failChannel).channel as Record<string, unknown> | undefined)?.id ?? '');
  check('失败渠道配置 200', failChannel.status === 200, failChannel.json);
  evidence('渠道 B', dataOf(failChannel).channel);

  const emailChannel = await http(cookie, '/api/v1/kernel/notifications/channels', {
    method: 'PUT',
    body: {
      channel: 'email',
      endpoint: `http://127.0.0.1:${port}/ok`,
      credential_ref: 'env:KERNEL_NOTIFY_E2E_TOKEN',
      events: ['compensation.manual_required'],
      enabled: true,
      max_attempts: 2,
      backoff_ms: 50,
    },
  });
  const emailChannelId = String(
    (dataOf(emailChannel).channel as Record<string, unknown> | undefined)?.id ?? '',
  );
  check('邮件渠道配置 200', emailChannel.status === 200, emailChannel.json);
  evidence('渠道 C(邮件)', dataOf(emailChannel).channel);

  const plainCred = await http(cookie, '/api/v1/kernel/notifications/channels', {
    method: 'PUT',
    body: {
      channel: 'webhook',
      endpoint: `http://127.0.0.1:${port}/plain`,
      credential_ref: 'plain-secret-value',
    },
  });
  check('明文凭据被 400 拒绝', plainCred.status === 400, plainCred.json);

  const crossChannel = await http(cookie, '/api/v1/kernel/notifications/channels', {
    method: 'PUT',
    body: {
      tenant_id: 't-other',
      channel: 'webhook',
      endpoint: `http://127.0.0.1:${port}/ok`,
    },
  });
  check('跨租户配置渠道 403', crossChannel.status === 403, crossChannel.json);

  // ---------- 1. 触发点：审批待办 ----------
  console.log('\n[1] 触发点 approval.pending（真实场景启动）');
  const start = await http(cookie, `/api/v1/kernel/scenarios/${SCENARIO_KEY}/instances`, {
    method: 'POST',
    body: {
      amount_cents: 128800,
      category: 'travel',
      currency: 'CNY',
      invoice_no: `NTF-${stamp}`,
    },
  });
  const startData = dataOf(start);
  check('场景启动 200', start.status === 200, start.json);
  const instanceId = String(startData.instance_id ?? '');
  check('生成实例', instanceId.length > 0, startData);

  const approvals = await queryDb<{ id: string; assignee_user_id: string | null }>(
    `SELECT id, assignee_user_id FROM kernel_approvals
     WHERE instance_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [instanceId],
  );
  check('审批待办已创建', approvals.rows.length === 1, approvals.rows);
  evidence('审批记录', approvals.rows[0]);

  const inApp = await queryDb<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM kernel_notifications
     WHERE tenant_id = $1 AND instance_id = $2 AND kind = 'approval.pending'`,
    [tenantId, instanceId],
  );
  evidence('站内通知行数', inApp.rows[0]);
  check('站内通知已落库', Number(inApp.rows[0]?.n ?? 0) >= 1, inApp.rows[0]);

  const deliveryRows = await queryDb<{
    id: string;
    status: string;
    attempts: number;
    max_attempts: number;
    last_error: string | null;
    channel_id: string;
  }>(
    `SELECT id, status, attempts, max_attempts, last_error, channel_id
     FROM kernel_notification_deliveries
     WHERE tenant_id = $1 AND event_key = 'approval.pending' AND channel_id = $2
     ORDER BY created_at DESC LIMIT 1`,
    [tenantId, okChannelId],
  );
  check('审批待办生成投递记录', deliveryRows.rows.length === 1, deliveryRows.rows);
  evidence('投递记录(待发)', deliveryRows.rows[0]);

  const dispatch1 = await http(cookie, '/api/v1/kernel/notifications/dispatch', {
    method: 'POST',
    body: { limit: 50 },
  });
  const dispatch1Data = dataOf(dispatch1).dispatch as Record<string, unknown> | undefined;
  evidence('第一次投递', dispatch1Data);
  check('投递接口 200', dispatch1.status === 200, dispatch1.json);
  check('审批通知投递成功', Number(dispatch1Data?.succeeded ?? 0) >= 1, dispatch1Data);

  const approvalDelivery = await queryDb<{
    status: string;
    attempts: number;
    response_status: number | null;
  }>(
    `SELECT status, attempts, response_status FROM kernel_notification_deliveries
     WHERE tenant_id = $1 AND event_key = 'approval.pending' AND channel_id = $2
     ORDER BY created_at DESC LIMIT 1`,
    [tenantId, okChannelId],
  );
  evidence('审批投递落库状态', approvalDelivery.rows[0]);
  check(
    '投递状态 succeeded / attempts=1 / 200',
    approvalDelivery.rows[0]?.status === 'succeeded' &&
      Number(approvalDelivery.rows[0]?.attempts) === 1 &&
      Number(approvalDelivery.rows[0]?.response_status) === 200,
    approvalDelivery.rows[0],
  );

  const capturedApproval = state.failures.find(
    (item) => item.path.startsWith('/ok') && item.body.event === 'approval.pending',
  );
  check('mock 接收端收到审批通知', Boolean(capturedApproval), state.failures.map((i) => i.path));
  check(
    '投递携带 env 凭据（Bearer）',
    capturedApproval?.authorization === `Bearer ${TOKEN}`,
    capturedApproval?.authorization,
  );
  evidence('mock 收到内容', capturedApproval?.body);

  // ---------- 2. 触发点：死信积压 + 退避重试 + 死信 ----------
  console.log('\n[2] 触发点 jobs.dead_letter_backlog（内核 fail 路径）');
  const jobKind = `e2e.notify.deadletter.${stamp}`;
  const jobIds: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const id = `kjb_${stamp}_${i}`;
    await queryDb(
      `INSERT INTO kernel_jobs
         (id, tenant_id, kind, payload, status, run_at, attempts, max_attempts)
       VALUES ($1,$2,$3,'{}'::jsonb,'running',NOW(),3,3)`,
      [id, tenantId, jobKind],
    );
    jobIds.push(id);
  }
  const jobs = createJobsApi(tenantId);
  for (const id of jobIds) {
    await jobs.fail(id, 'e2e forced failure');
  }
  const deadCount = await queryDb<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM kernel_jobs
     WHERE tenant_id = $1 AND kind = $2 AND status = 'dead'`,
    [tenantId, jobKind],
  );
  evidence('死信任务数', { kind: jobKind, dead: deadCount.rows[0] });
  check('3 条任务进入死信', Number(deadCount.rows[0]?.n ?? 0) === 3, deadCount.rows[0]);

  const backlogDelivery = await queryDb<{
    id: string;
    status: string;
    attempts: number;
    last_error: string | null;
  }>(
    `SELECT id, status, attempts, last_error FROM kernel_notification_deliveries
     WHERE tenant_id = $1 AND event_key = 'jobs.dead_letter_backlog' AND channel_id = $2
     ORDER BY created_at DESC LIMIT 1`,
    [tenantId, failChannelId],
  );
  check('死信积压触发通知入队', backlogDelivery.rows.length === 1, backlogDelivery.rows);
  evidence('积压通知(待发)', backlogDelivery.rows[0]);

  const attempt1 = await http(cookie, '/api/v1/kernel/notifications/dispatch', {
    method: 'POST',
    body: { limit: 50 },
  });
  evidence('失败第一次', dataOf(attempt1).dispatch);
  await new Promise((r) => setTimeout(r, 200));
  const attempt2 = await http(cookie, '/api/v1/kernel/notifications/dispatch', {
    method: 'POST',
    body: { limit: 50 },
  });
  evidence('失败第二次', dataOf(attempt2).dispatch);

  const deadDelivery = await queryDb<{
    id: string;
    status: string;
    attempts: number;
    max_attempts: number;
    last_error: string | null;
    next_attempt_at: string;
  }>(
    `SELECT id, status, attempts, max_attempts, last_error, next_attempt_at::text AS next_attempt_at
     FROM kernel_notification_deliveries
     WHERE tenant_id = $1 AND event_key = 'jobs.dead_letter_backlog' AND channel_id = $2
     ORDER BY created_at DESC LIMIT 1`,
    [tenantId, failChannelId],
  );
  const deadRow = deadDelivery.rows[0];
  evidence('死信投递状态', deadRow);
  check('达到上限进入 dead', deadRow?.status === 'dead', deadRow);
  check('尝试次数 = max_attempts', Number(deadRow?.attempts) === Number(deadRow?.max_attempts), deadRow);
  check('最后错误包含 500', String(deadRow?.last_error ?? '').includes('500'), deadRow);

  // ---------- 2.5 邮件渠道适配 ----------
  console.log('\n[2.5] 邮件渠道（HTTP 邮件网关适配）');
  const { notifyEvent } = await import('@/kernel/notify');
  const emailQueued = await notifyEvent({
    tenantId,
    eventKey: 'compensation.manual_required',
    title: `补偿失败转人工：E2E-${stamp}`,
    body: '邮件渠道适配验证',
    payload: { to: ['ops@example.test'], compensation_id: `cmp_${stamp}` },
    resourceType: 'kernel_compensation',
    resourceId: `cmp_${stamp}`,
  });
  evidence('邮件事件入队', emailQueued);
  const emailDispatch = await http(cookie, '/api/v1/kernel/notifications/dispatch', {
    method: 'POST',
    body: { limit: 50 },
  });
  evidence('邮件投递结果', dataOf(emailDispatch).dispatch);
  const emailRow = await queryDb<{ status: string; attempts: number; response_status: number | null }>(
    `SELECT status, attempts, response_status FROM kernel_notification_deliveries
     WHERE tenant_id = $1 AND channel = 'email' AND channel_id = $2
     ORDER BY created_at DESC LIMIT 1`,
    [tenantId, emailChannelId],
  );
  evidence('邮件投递落库状态', emailRow.rows[0]);
  check(
    '邮件渠道投递成功',
    emailRow.rows[0]?.status === 'succeeded' && Number(emailRow.rows[0]?.response_status) === 200,
    emailRow.rows[0],
  );
  const capturedEmail = state.failures.find(
    (item) => item.path.startsWith('/ok') && item.body.subject === `补偿失败转人工：E2E-${stamp}`,
  );
  check(
    '邮件网关收到 to/subject',
    Array.isArray(capturedEmail?.body.to) &&
      (capturedEmail?.body.to as string[]).includes('ops@example.test'),
    capturedEmail?.body,
  );

  // ---------- 3. 人工重发 ----------
  console.log('\n[3] 死信人工重发');
  state.failMode = false;
  const resend = await http(
    cookie,
    `/api/v1/kernel/notifications/deliveries/${deadRow?.id}/resend`,
    { method: 'POST' },
  );
  check('重发接口 200', resend.status === 200, resend.json);
  const resendDispatch = await http(cookie, '/api/v1/kernel/notifications/dispatch', {
    method: 'POST',
    body: { limit: 50 },
  });
  evidence('重发后投递', dataOf(resendDispatch).dispatch);
  const resent = await queryDb<{ status: string; attempts: number; last_error: string | null }>(
    `SELECT status, attempts, last_error FROM kernel_notification_deliveries WHERE id = $1 AND tenant_id = $2`,
    [deadRow?.id, tenantId],
  );
  evidence('重发后状态', resent.rows[0]);
  check(
    '重发后 succeeded',
    resent.rows[0]?.status === 'succeeded' && Number(resent.rows[0]?.attempts) === 1,
    resent.rows[0],
  );

  const resendAudit = await queryDb<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM kernel_audit_events
     WHERE tenant_id = $1 AND action = 'notification.delivery_resent'
       AND payload->>'delivery_id' = $2`,
    [tenantId, deadRow?.id],
  );
  check('人工重发写审计', Number(resendAudit.rows[0]?.n ?? 0) === 1, resendAudit.rows[0]);

  // ---------- 4. 可观测 ----------
  console.log('\n[4] 投递可观测');
  const stats = await http(cookie, '/api/v1/kernel/notifications/stats');
  const statsData = dataOf(stats);
  evidence('统计', {
    by_channel: statsData.by_channel,
    totals: statsData.totals,
    recent_failures: (statsData.recent_failures as unknown[] | undefined)?.length,
  });
  check('统计接口 200', stats.status === 200, stats.json);
  check(
    '按渠道统计包含 webhook succeeded',
    ((statsData.by_channel ?? []) as Array<Record<string, unknown>>).some(
      (item) => item.channel === 'webhook' && item.status === 'succeeded' && Number(item.count) >= 1,
    ),
    statsData.by_channel,
  );
  const deliveriesList = await http(
    cookie,
    '/api/v1/kernel/notifications/deliveries?channel=webhook&status=succeeded',
  );
  check('投递列表接口 200', deliveriesList.status === 200, deliveriesList.json);
  evidence(
    '已成功投递(样本)',
    (((dataOf(deliveriesList).items ?? []) as Array<Record<string, unknown>>).slice(0, 2)),
  );

  // ---------- 5. 清理 ----------
  console.log('\n[5] 关闭测试渠道');
  for (const channelId of [okChannelId, failChannelId, emailChannelId]) {
    if (!channelId) continue;
    const rows = await queryDb<{
      channel: string;
      endpoint: string;
      credential_ref: string | null;
      events: string[];
      max_attempts: number;
      backoff_ms: number;
    }>(
      `SELECT channel, endpoint, credential_ref, events, max_attempts, backoff_ms
       FROM kernel_notification_channels WHERE id = $1 AND tenant_id = $2`,
      [channelId, tenantId],
    );
    const row = rows.rows[0];
    if (!row) continue;
    await http(cookie, '/api/v1/kernel/notifications/channels', {
      method: 'PUT',
      body: {
        channel: row.channel,
        endpoint: row.endpoint,
        credential_ref: row.credential_ref,
        events: row.events,
        enabled: false,
        max_attempts: row.max_attempts,
        backoff_ms: row.backoff_ms,
      },
    });
  }

  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  await getDbPool().end();
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`);
  if (failures > 0) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  process.exit(1);
});
