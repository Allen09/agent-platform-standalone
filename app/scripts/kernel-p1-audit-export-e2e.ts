/**
 * P1-7 合规级审计导出验收脚本（手工运行，不进入 pnpm test）
 *
 *   pnpm dlx tsx scripts/kernel-p1-audit-export-e2e.ts
 *
 * 前置：pnpm db:init && pnpm run build:standalone && pnpm start
 *
 * 覆盖：
 *   1. 区间导出 NDJSON/CSV：文件头含区间、首条 prev_hash、末条 head_hash，
 *      逐行 hash 可被脚本独立重算（不依赖服务端代码）；
 *   2. 导出动作写 kernel_audit_exports + audit.exported 审计；
 *   3. 导出复核接口重算内容哈希并校验全局链；
 *   4. 归档包下载（明细副本）与 verify 证明与链一致；
 *   5. legal hold：租户级/资源级冻结时保留策略不归档不删除；
 *   6. 跨租户导出/下载/复核一律 403 并写审计。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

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

/** 与 kernel/util.stableStringify 完全一致的独立实现（审计方视角） */
function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

function hashRow(row: Record<string, unknown>): string {
  return createHash('sha256')
    .update(
      stableStringify({
        id: row.id,
        scenario_key: row.scenario_key,
        category: row.category,
        action: row.action,
        actor_id: row.actor_id ?? null,
        actor_role: row.actor_role ?? null,
        resource_type: row.resource_type ?? null,
        resource_id: row.resource_id ?? null,
        instance_id: row.instance_id ?? null,
        run_id: row.run_id ?? null,
        result: row.result,
        payload: row.payload ?? null,
        prev_hash: row.prev_hash ?? null,
        created_at: row.created_at,
      }),
    )
    .digest('hex');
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
  headers: Headers;
  text: string;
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
    json = {};
  }
  return { status: res.status, json, headers: res.headers, text };
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      cells.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

async function main(): Promise<void> {
  const { queryDb, getDbPool } = await import('@/lib/db');
  const { createAuditApi } = await import('@/kernel/audit');

  const cookie = await login('admin@platform.local', 'Admin@2026');
  const stamp = Date.now();
  const tenantRow = await queryDb<{ tenant_id: string; id: string }>(
    `SELECT tenant_id, id FROM users WHERE email = 'admin@platform.local' LIMIT 1`,
  );
  const tenantId = tenantRow.rows[0]?.tenant_id ?? 't-default';
  evidence('租户', { tenant_id: tenantId, admin: tenantRow.rows[0]?.id });

  // ---------- 0. 产生新的审计事件 ----------
  console.log('\n[0] 生成审计事件');
  const verifySeed = await http(cookie, '/api/v1/kernel/audit/verify?page_size=5');
  check('审计链校验接口 200', verifySeed.status === 200, verifySeed.json);
  const maxRow = await queryDb<{ m: string }>(
    `SELECT COALESCE(MAX(seq),0)::text AS m FROM kernel_audit_events WHERE tenant_id = $1`,
    [tenantId],
  );
  const toSeq = Number(maxRow.rows[0]?.m ?? 0);
  const fromSeq = Math.max(0, toSeq - 30);
  evidence('导出区间', { from_seq: fromSeq, to_seq: toSeq });

  // ---------- 1. NDJSON 导出 + 独立重算 ----------
  console.log('\n[1] NDJSON 区间导出');
  const nd = await http(
    cookie,
    `/api/v1/kernel/audit/export?from_seq=${fromSeq}&to_seq=${toSeq}&format=ndjson`,
  );
  check('NDJSON 导出 200', nd.status === 200, nd.text.slice(0, 200));
  check(
    'content-type 为 ndjson',
    (nd.headers.get('content-type') ?? '').includes('ndjson'),
    nd.headers.get('content-type'),
  );
  const ndExportId = nd.headers.get('x-audit-export-id') ?? '';
  const ndSha = nd.headers.get('x-audit-content-sha256') ?? '';
  const ndLines = nd.text.trim().split('\n').filter(Boolean);
  const header = JSON.parse(ndLines[0]) as Record<string, unknown>;
  const ndRows = ndLines.slice(1).map((line) => JSON.parse(line) as Record<string, unknown>);
  evidence('文件头', {
    type: header.type,
    from_seq: header.from_seq,
    to_seq: header.to_seq,
    row_count: header.row_count,
    first_prev_hash: header.first_prev_hash,
    last_head_hash: header.last_head_hash,
    hash_input: header.hash_input,
  });
  check('文件头 type=header', header.type === 'header', header);
  check('文件头区间正确', header.from_seq === fromSeq && header.to_seq === toSeq, header);
  check('文件头行数 = 事件行数', header.row_count === ndRows.length, {
    header: header.row_count,
    lines: ndRows.length,
  });
  check('首条 prev_hash 与文件头一致', header.first_prev_hash === ndRows[0]?.prev_hash, {
    header: header.first_prev_hash,
    first: ndRows[0]?.prev_hash,
  });
  check('末条 hash 与文件头一致', header.last_head_hash === ndRows[ndRows.length - 1]?.hash, {
    header: header.last_head_hash,
    last: ndRows[ndRows.length - 1]?.hash,
  });

  let recomputeOk = 0;
  const recomputeBad: Array<Record<string, unknown>> = [];
  for (const row of ndRows) {
    if (hashRow(row) === row.hash) recomputeOk += 1;
    else recomputeBad.push({ seq: row.seq, expected: hashRow(row), actual: row.hash });
  }
  check('逐行 hash 可独立重算', recomputeBad.length === 0, recomputeBad.slice(0, 3));
  evidence('独立重算', { rows: ndRows.length, ok: recomputeOk, first_seq: ndRows[0]?.seq, last_seq: ndRows.at(-1)?.seq });
  evidence('文件片段（首行事件）', ndLines[1]);
  evidence('内容 sha256', ndSha);

  const dbHashes = await queryDb<{ seq: string; hash: string }>(
    `SELECT seq::text AS seq, hash FROM kernel_audit_events
     WHERE tenant_id = $1 AND seq >= $2 AND seq <= $3 ORDER BY seq ASC`,
    [tenantId, fromSeq, toSeq],
  );
  check(
    '导出哈希与库内一致',
    dbHashes.rows.every((row, index) => String(ndRows[index]?.hash) === row.hash),
    { db: dbHashes.rows.length, exported: ndRows.length },
  );

  // ---------- 2. CSV 导出 + 独立重算 ----------
  console.log('\n[2] CSV 区间导出');
  const csv = await http(
    cookie,
    `/api/v1/kernel/audit/export?from_seq=${fromSeq}&to_seq=${toSeq}&format=csv`,
  );
  check('CSV 导出 200', csv.status === 200, csv.text.slice(0, 200));
  const csvLines = csv.text.trim().split('\n');
  const meta = Object.fromEntries(
    csvLines
      .filter((line) => line.startsWith('# ') && line.includes('='))
      .map((line) => {
        const body = line.slice(2);
        const at = body.indexOf('=');
        return [body.slice(0, at), body.slice(at + 1)];
      }),
  );
  evidence('CSV 文件头', {
    tenant_id: meta.tenant_id,
    from_seq: meta.from_seq,
    to_seq: meta.to_seq,
    row_count: meta.row_count,
    first_prev_hash: meta.first_prev_hash,
    last_head_hash: meta.last_head_hash,
  });
  check('CSV 头包含区间', meta.from_seq === String(fromSeq) && meta.to_seq === String(toSeq), meta);
  const csvDataLines = csvLines.filter((line) => /^\d+,/.test(line));
  check('CSV 行数一致', csvDataLines.length === ndRows.length, {
    csv: csvDataLines.length,
    ndjson: ndRows.length,
  });
  const cells = parseCsvLine(csvDataLines[0]);
  const csvRow = {
    seq: Number(cells[0]),
    id: cells[1],
    tenant_id: cells[2],
    scenario_key: cells[3],
    category: cells[4],
    action: cells[5],
    actor_id: cells[6] || null,
    actor_role: cells[7] || null,
    resource_type: cells[8] || null,
    resource_id: cells[9] || null,
    instance_id: cells[10] || null,
    run_id: cells[11] || null,
    result: cells[12],
    payload: JSON.parse(cells[13] || 'null'),
    prev_hash: cells[14] || null,
    hash: cells[15],
    created_at: cells[16],
  };
  check('CSV 首行 hash 可独立重算', hashRow(csvRow) === csvRow.hash, {
    expected: hashRow(csvRow),
    actual: csvRow.hash,
  });
  evidence('CSV 首行片段', csvDataLines[0]);

  // ---------- 3. 导出留痕与复核 ----------
  console.log('\n[3] 导出留痕与复核');
  const exportRows = await queryDb<{ n: string; sha: string }>(
    `SELECT COUNT(*)::int AS n, MAX(content_sha256) AS sha FROM kernel_audit_exports
     WHERE tenant_id = $1 AND from_seq = $2 AND to_seq = $3`,
    [tenantId, fromSeq, toSeq],
  );
  check('导出记录已落库', Number(exportRows.rows[0]?.n ?? 0) >= 1, exportRows.rows[0]);
  const exportAudits = await queryDb<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM kernel_audit_events
     WHERE tenant_id = $1 AND action = 'audit.exported' AND payload->>'export_id' = $2`,
    [tenantId, ndExportId],
  );
  check('导出动作写审计', Number(exportAudits.rows[0]?.n ?? 0) === 1, exportAudits.rows[0]);
  const verifyExport = await http(cookie, `/api/v1/kernel/audit/exports/${ndExportId}/verify`);
  const verifyData = (verifyExport.json.data ?? {}) as Record<string, unknown>;
  check('导出复核 200', verifyExport.status === 200, verifyExport.json);
  check('内容哈希一致', verifyData.content_sha256_matches === true, verifyData);
  check('区间链校验通过', (verifyData.chain as Record<string, unknown> | undefined)?.ok === true, verifyData);
  evidence('复核结果', {
    ok: verifyData.ok,
    stored: verifyData.content_sha256,
    recomputed: verifyData.recomputed_sha256,
    chain: verifyData.chain,
  });

  // ---------- 4. 归档包下载与链一致性 ----------
  console.log('\n[4] 归档包下载与 verify');
  const policiesRes = await http(cookie, '/api/v1/kernel/retention/policies');
  const policies = ((policiesRes.json.data ?? {}) as Record<string, unknown>).policies as Array<
    Record<string, unknown>
  >;
  const disabled: Array<Record<string, unknown>> = [];
  for (const policy of policies) {
    if (policy.resource_type === 'audit') continue;
    if (policy.enabled === false) continue;
    const res = await http(cookie, '/api/v1/kernel/retention/policies', {
      method: 'PUT',
      body: {
        resource_type: policy.resource_type,
        retain_days: policy.retain_days,
        action: policy.action,
        enabled: false,
      },
    });
    if (res.status === 200) disabled.push(policy);
  }
  evidence('临时关闭非审计保留策略', disabled.map((item) => item.resource_type));

  // 再产生一条审计，确保本轮有可归档行
  await http(cookie, '/api/v1/kernel/audit/verify?page_size=2');
  const retention = await http(cookie, '/api/v1/kernel/retention/run', {
    method: 'POST',
    body: { cutoff: new Date().toISOString(), batch_size: 500 },
  });
  const retentionData = (retention.json.data ?? {}) as Record<string, unknown>;
  const auditResult = (retentionData.resources as Array<Record<string, unknown>> | undefined)?.find(
    (item) => item.resource_type === 'audit',
  );
  evidence('保留执行(审计)', auditResult);
  check('保留策略执行 200', retention.status === 200, retention.json);
  check('产生审计归档', Number(auditResult?.archived ?? 0) > 0, auditResult);

  const archives = await http(cookie, '/api/v1/kernel/audit/archives');
  const archiveItems = (((archives.json.data ?? {}) as Record<string, unknown>).items ?? []) as Array<
    Record<string, unknown>
  >;
  check('归档清单非空', archiveItems.length > 0, archives.json);
  const archive = archiveItems[0];
  evidence('归档清单首项', archive);

  const archiveDownload = await http(
    cookie,
    `/api/v1/kernel/audit/archives/${archive.id}?format=ndjson`,
  );
  check('归档包下载 200', archiveDownload.status === 200, archiveDownload.text.slice(0, 200));
  const archiveLines = archiveDownload.text.trim().split('\n').filter(Boolean);
  const archiveHeader = JSON.parse(archiveLines[0]) as Record<string, unknown>;
  const archiveRows = archiveLines.slice(1).map((line) => JSON.parse(line) as Record<string, unknown>);
  check('归档包来源为明细副本', archiveHeader.source === 'kernel_audit_archive_events', archiveHeader);
  check('归档包行数一致', archiveRows.length === Number(archive.row_count), {
    header: archive.row_count,
    lines: archiveRows.length,
  });
  check(
    '归档包逐行 hash 可重算',
    archiveRows.every((row) => hashRow(row) === row.hash),
    archiveRows.filter((row) => hashRow(row) !== row.hash).slice(0, 3),
  );
  evidence('归档包文件头', {
    archive_id: archiveHeader.archive_id,
    from_seq: archiveHeader.from_seq,
    to_seq: archiveHeader.to_seq,
    first_prev_hash: archiveHeader.first_prev_hash,
    last_head_hash: archiveHeader.last_head_hash,
  });

  const archiveVerify = await http(
    cookie,
    `/api/v1/kernel/audit/archives/${archive.id}/verify`,
  );
  const archiveVerifyData = (archiveVerify.json.data ?? {}) as Record<string, unknown>;
  check('归档 verify 200', archiveVerify.status === 200, archiveVerify.json);
  check('归档与链一致', archiveVerifyData.consistent === true, archiveVerifyData);
  check(
    '归档边界哈希一致',
    (archiveVerifyData.boundary as Record<string, unknown> | undefined)?.first_prev_hash_matches === true &&
      (archiveVerifyData.boundary as Record<string, unknown> | undefined)?.first_hash_matches === true &&
      (archiveVerifyData.boundary as Record<string, unknown> | undefined)?.last_hash_matches === true,
    archiveVerifyData.boundary,
  );
  evidence('归档 verify', {
    consistent: archiveVerifyData.consistent,
    archived_rows: archiveVerifyData.archived_rows,
    live_rows: archiveVerifyData.live_rows,
    chain: archiveVerifyData.chain,
  });

  // ---------- 5. legal hold ----------
  console.log('\n[5] legal hold 拦截保留策略');
  const tenantHold = await http(cookie, '/api/v1/kernel/legal-holds', {
    method: 'POST',
    body: { scope_type: 'tenant', reason: `e2e tenant hold ${stamp}` },
  });
  const tenantHoldId = String(
    ((tenantHold.json.data ?? {}) as Record<string, unknown>).hold
      ? (((tenantHold.json.data ?? {}) as Record<string, unknown>).hold as Record<string, unknown>).id
      : '',
  );
  check('租户级 hold 200', tenantHold.status === 200, tenantHold.json);
  await http(cookie, '/api/v1/kernel/audit/verify?page_size=2');
  const heldRun = await http(cookie, '/api/v1/kernel/retention/run', {
    method: 'POST',
    body: { cutoff: new Date().toISOString(), batch_size: 100 },
  });
  const heldData = (heldRun.json.data ?? {}) as Record<string, unknown>;
  const heldResources = (heldData.resources ?? []) as Array<Record<string, unknown>>;
  check('租户 hold 时保留执行 200', heldRun.status === 200, heldRun.json);
  check(
    '所有资源被 legal_hold 跳过',
    heldResources.length > 0 && heldResources.every((item) => item.skipped_reason === 'legal_hold'),
    heldResources,
  );
  evidence('租户 hold 下的保留结果', heldResources);

  const releaseTenant = await http(
    cookie,
    `/api/v1/kernel/legal-holds?id=${encodeURIComponent(tenantHoldId)}`,
    { method: 'DELETE' },
  );
  check('解除租户 hold 200', releaseTenant.status === 200, releaseTenant.json);

  const targetEvent = await queryDb<{ id: string; seq: string }>(
    `SELECT id, seq::text AS seq FROM kernel_audit_events
     WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1`,
    [tenantId],
  );
  const resourceHold = await http(cookie, '/api/v1/kernel/legal-holds', {
    method: 'POST',
    body: {
      scope_type: 'resource',
      resource_type: 'audit',
      resource_id: targetEvent.rows[0]?.id,
      reason: `e2e resource hold ${stamp}`,
    },
  });
  const resourceHoldId = String(
    (((resourceHold.json.data ?? {}) as Record<string, unknown>).hold as Record<string, unknown> | undefined)
      ?.id ?? '',
  );
  check('资源级 hold 200', resourceHold.status === 200, resourceHold.json);
  const resourceHeldRun = await http(cookie, '/api/v1/kernel/retention/run', {
    method: 'POST',
    body: { cutoff: new Date().toISOString(), batch_size: 500 },
  });
  const resourceHeldAudit = (
    (((resourceHeldRun.json.data ?? {}) as Record<string, unknown>).resources ?? []) as Array<
      Record<string, unknown>
    >
  ).find((item) => item.resource_type === 'audit');
  evidence('资源级 hold 下的审计保留结果', resourceHeldAudit);
  check(
    '资源级 hold 命中计数 > 0',
    Number(resourceHeldAudit?.held ?? 0) > 0,
    resourceHeldAudit,
  );
  const stillThere = await queryDb<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM kernel_audit_events WHERE id = $1 AND tenant_id = $2`,
    [targetEvent.rows[0]?.id, tenantId],
  );
  check('被 hold 的审计行仍在主账本', Number(stillThere.rows[0]?.n ?? 0) === 1, stillThere.rows[0]);
  await http(cookie, `/api/v1/kernel/legal-holds?id=${encodeURIComponent(resourceHoldId)}`, {
    method: 'DELETE',
  });

  // ---------- 6. 跨租户一律 403 ----------
  console.log('\n[6] 跨租户拦截');
  const crossExport = await http(cookie, '/api/v1/kernel/audit/export?tenant_id=t-other');
  check('跨租户导出 403', crossExport.status === 403, crossExport.json);
  const crossHold = await http(cookie, '/api/v1/kernel/legal-holds', {
    method: 'POST',
    body: { tenant_id: 't-other', scope_type: 'tenant', reason: 'e2e cross tenant' },
  });
  check('跨租户 hold 403', crossHold.status === 403, crossHold.json);

  const otherExportId = `kax_e2e_other_${stamp}`;
  await queryDb(
    `INSERT INTO kernel_audit_exports
       (id, tenant_id, format, from_seq, to_seq, row_count, first_prev_hash, last_head_hash,
        content_sha256, requested_by)
     VALUES ($1,'t-other','ndjson',1,1,0,NULL,NULL,'deadbeef','e2e')`,
    [otherExportId],
  );
  const crossVerify = await http(cookie, `/api/v1/kernel/audit/exports/${otherExportId}/verify`);
  check('跨租户导出复核 403', crossVerify.status === 403, crossVerify.json);

  const otherArchiveId = `kaa_e2e_other_${stamp}`;
  await queryDb(
    `INSERT INTO kernel_audit_archives
       (id, tenant_id, from_seq, to_seq, row_count, first_prev_hash, first_hash, last_hash)
     VALUES ($1,'t-other',1,1,0,NULL,NULL,NULL)`,
    [otherArchiveId],
  );
  const crossArchive = await http(
    cookie,
    `/api/v1/kernel/audit/archives/${otherArchiveId}?format=ndjson`,
  );
  check('跨租户归档下载 403', crossArchive.status === 403, crossArchive.json);
  const crossArchiveVerify = await http(
    cookie,
    `/api/v1/kernel/audit/archives/${otherArchiveId}/verify`,
  );
  check('跨租户归档校验 403', crossArchiveVerify.status === 403, crossArchiveVerify.json);

  const deniedAudits = await queryDb<{ action: string; n: string }>(
    `SELECT action, COUNT(*)::int AS n FROM kernel_audit_events
     WHERE tenant_id = $1 AND action IN (
       'audit.export_cross_tenant_denied',
       'audit.export_verify_cross_tenant_denied',
       'audit.archive_download_cross_tenant_denied',
       'audit.archive_verify_cross_tenant_denied',
       'legal_hold.cross_tenant_denied'
     ) AND created_at > NOW() - INTERVAL '10 minutes'
     GROUP BY action ORDER BY action`,
    [tenantId],
  );
  evidence('跨租户拒绝审计', deniedAudits.rows);
  check('跨租户拒绝均留审计', deniedAudits.rows.length >= 4, deniedAudits.rows);

  // ---------- 7. 恢复策略与清理 ----------
  console.log('\n[7] 恢复配置');
  for (const policy of disabled) {
    await http(cookie, '/api/v1/kernel/retention/policies', {
      method: 'PUT',
      body: {
        resource_type: policy.resource_type,
        retain_days: policy.retain_days,
        action: policy.action,
        enabled: true,
      },
    });
  }
  await queryDb(`DELETE FROM kernel_audit_exports WHERE id = $1`, [otherExportId]);
  await queryDb(`DELETE FROM kernel_audit_archives WHERE id = $1`, [otherArchiveId]);
  // 记录一条收尾审计，证明导出/回放路径可用（也便于下一轮区间非空）
  await createAuditApi({ scenarioKey: 'kernel.audit', tenantId }).append({
    category: 'decision',
    action: 'audit.export_e2e_finished',
    actor: { id: tenantRow.rows[0]?.id ?? 'e2e', role: 'admin' },
    resourceType: 'kernel_audit_export',
    resourceId: ndExportId,
    payload: { tenant_id: tenantId, stamp, rows: ndRows.length, sha256: ndSha },
  });
  evidence('恢复后的策略', (await http(cookie, '/api/v1/kernel/retention/policies')).json.data);

  await getDbPool().end();
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`);
  if (failures > 0) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  process.exit(1);
});
