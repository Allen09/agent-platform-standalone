/**
 * 双轨切换验收：画布只当编辑器，执行一律走内核。
 *
 *   pnpm dlx tsx scripts/kernel-t4-canvas-e2e.ts
 *
 * 前置：pnpm db:init && pnpm run build:standalone && pnpm start
 *
 * 覆盖：
 *   1. 画布保存 → 导出 manifest（步骤/形态/flows/策略与工具可映射部分）并落库；
 *   2. 导出结果通过现有内核准入校验（dry-run），失败时返回具体原因；
 *   3. 画布执行走内核：POST /workflows/:id/run 返回 krun_/instance_id，
 *      运行明细只落 kernel_instances + scn_canvas_workflow_runs，不写旧 workflow_runs；
 *   4. 运行历史接口不再回放旧表，未命中旧记录时不报错；
 *   5. 静态证据：形态 A 不再调用 executeWorkflow，入口不再调用 startWorkflowRun。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from 'pg';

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

const BASE = process.env.T4_E2E_BASE_URL ?? 'http://localhost:3000';
const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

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

async function http(
  method: string,
  path: string,
  cookie: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // 非 JSON 响应
  }
  return { status: res.status, json, text };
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

function simpleGraph(): Record<string, unknown> {
  return {
    nodes: [
      {
        id: 'start',
        type: 'start',
        position: { x: 0, y: 0 },
        data: {
          label: '开始',
          type: 'start',
          input_vars: [{ name: 'amount', type: 'string', required: true }],
        },
      },
      {
        id: 'end',
        type: 'end',
        position: { x: 240, y: 0 },
        data: { label: '结束', type: 'end', output_expr: '{{amount}}' },
      },
    ],
    edges: [{ id: 'e1', source: 'start', target: 'end', sourceHandle: null, targetHandle: null }],
  };
}

async function waitForRun(cookie: string, runId: string, timeoutMs = 20000): Promise<Record<string, unknown> | null> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> | null = null;
  while (Date.now() < deadline) {
    const res = await http('GET', `/api/v1/workflows/runs/${runId}`, cookie);
    last = res.json;
    const data = (res.json.data ?? {}) as Record<string, unknown>;
    const status = String(data.status ?? '');
    if (['success', 'failed', 'rejected', 'cancelled'].includes(status)) return data;
    await new Promise((r) => setTimeout(r, 400));
  }
  return last;
}

async function main(): Promise<void> {
  const cookie = await login('admin@platform.local', 'Admin@2026');

  console.log('\n[1] 保存画布 → 导出 manifest');
  const wfId = `wf-t4-${stamp}`;
  const create = await http('POST', '/api/v1/workflows', cookie, {
    id: wfId,
    name: `T4 画布 ${stamp}`,
    description: '双轨验收',
    graph_json: simpleGraph(),
  });
  const createData = (create.json.data ?? {}) as Record<string, unknown>;
  const manifestExport = (createData.manifest_export ?? {}) as Record<string, unknown>;
  const manifest = (manifestExport.manifest ?? {}) as Record<string, unknown>;
  evidence('POST /api/v1/workflows', {
    status: create.status,
    manifest_status: manifestExport.status,
    checksum: manifestExport.checksum,
    issues: manifestExport.issues,
  });
  check('保存返回 200', create.status === 200, create.json);
  check('导出通过准入校验', manifestExport.status === 'valid', manifestExport.issues);
  check('manifest.key = canvas.workflow', manifest.key === 'canvas.workflow', manifest.key);
  const shapes = (manifest.shapes ?? []) as Array<Record<string, unknown>>;
  check('形态 A 绑定真实 workflow_id', shapes[0]?.workflow_id === wfId, shapes);
  const flows = (manifest.flows ?? []) as Array<Record<string, unknown>>;
  check('声明了一个默认流程', flows.length === 1 && flows[0]?.default === true, flows);
  evidence('manifest', manifest);

  console.log('\n[2] 读取保存后的导出物');
  const got = await http('GET', `/api/v1/workflows/${wfId}`, cookie);
  const gotData = (got.json.data ?? {}) as Record<string, unknown>;
  check('GET 返回保存的 manifest', gotData.manifest_checksum === manifestExport.checksum, {
    saved: gotData.manifest_checksum,
    exported: manifestExport.checksum,
  });
  check('manifest_error 为空', gotData.manifest_error === null, gotData.manifest_error);

  console.log('\n[3] 画布执行 → 内核实例');
  const runRes = await http('POST', `/api/v1/workflows/${wfId}/run`, cookie, {
    input: { amount: '128.00' },
  });
  const runData = (runRes.json.data ?? {}) as Record<string, unknown>;
  evidence('POST /run', {
    status: runRes.status,
    run_id: runData.run_id,
    instance_id: runData.instance_id,
    status_field: runData.status,
    manifest_checksum: runData.manifest_checksum,
  });
  check('运行入口返回 200', runRes.status === 200, runRes.json);
  check('run_id 是内核运行标识', String(runData.run_id ?? '').startsWith('krun_'), runData.run_id);
  check('返回内核实例 id', typeof runData.instance_id === 'string' && runData.instance_id.length > 0, runData);

  const runId = String(runData.run_id ?? '');
  const instanceId = String(runData.instance_id ?? '');
  const detail = await waitForRun(cookie, runId);
  evidence('GET /runs/{runId}', detail);
  check('运行详情不报错', detail !== null && detail.id === runId, detail);
  check('运行成功收敛', detail?.status === 'success', detail?.status);
  check('运行明细空（不再回放旧 node_runs）', Array.isArray(detail?.node_runs) && (detail?.node_runs as unknown[]).length === 0, detail?.node_runs);
  check('历史策略标记', detail?.history_policy === 'purged', detail?.history_policy);

  console.log('\n[4] 运行历史列表只来自内核映射');
  const list = await http('GET', `/api/v1/workflows/${wfId}/runs`, cookie);
  const listData = (list.json.data ?? []) as Array<Record<string, unknown>>;
  evidence('GET /runs', listData);
  check('列表包含本次内核运行', listData.some((r) => r.id === runId), listData);

  console.log('\n[5] 数据库落库证据');
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const inst = await db.query('SELECT id, scenario_key, state, outcome FROM kernel_instances WHERE id = $1', [instanceId]);
    check('kernel_instances 有本次实例', inst.rows.length === 1, inst.rows);
    evidence('kernel_instances', inst.rows[0]);

    const mapped = await db.query(
      'SELECT workflow_id, instance_id, run_id, status, manifest_checksum FROM scn_canvas_workflow_runs WHERE run_id = $1',
      [runId],
    );
    check('画布映射表有记录', mapped.rows.length === 1, mapped.rows);
    check('映射状态 success', mapped.rows[0]?.status === 'success', mapped.rows[0]?.status);
    evidence('scn_canvas_workflow_runs', mapped.rows[0]);

    const shapeA = await db.query('SELECT workflow_id, run_id, status FROM shape_a_runs WHERE run_id = $1', [runId]);
    check('形态 A 映射到同一内核 run', shapeA.rows.length === 1 && shapeA.rows[0]?.workflow_id === wfId, shapeA.rows);

    const oldRuns = await db.query('SELECT COUNT(*)::int AS n FROM workflow_runs WHERE workflow_id = $1', [wfId]);
    check('旧 workflow_runs 没有新记录', Number(oldRuns.rows[0]?.n) === 0, oldRuns.rows[0]);
    evidence('workflow_runs(workflow_id) count', oldRuns.rows[0]);

    const wfRow = await db.query('SELECT manifest_checksum, manifest_error FROM workflows WHERE id = $1', [wfId]);
    check('workflow 行保存了 manifest 摘要', wfRow.rows[0]?.manifest_checksum === manifestExport.checksum, wfRow.rows[0]);
  } finally {
    await db.end();
  }

  console.log('\n[6] 导出不通过时返回具体原因（不静默失败）');
  const badId = `wf-t4-bad-${stamp}`;
  const badGraph = simpleGraph();
  (badGraph as { kernel?: unknown }).kernel = {
    tools: [
      {
        name: 'danger.write',
        mode: 'write',
        side_effect: 'write',
        risk_level: 'high',
        description: '缺少幂等键声明的写工具',
      },
    ],
  };
  const badCreate = await http('POST', '/api/v1/workflows', cookie, {
    id: badId,
    name: `T4 非法导出 ${stamp}`,
    graph_json: badGraph,
  });
  const badData = (badCreate.json.data ?? {}) as Record<string, unknown>;
  const badExport = (badData.manifest_export ?? {}) as Record<string, unknown>;
  const badIssues = (badExport.issues ?? []) as Array<Record<string, unknown>>;
  evidence('bad manifest_export', { status: badExport.status, issues: badIssues });
  check('非法导出标记 invalid', badExport.status === 'invalid', badExport.status);
  check(
    '给出具体拒绝码',
    badIssues.some((i) => String(i.code ?? '').includes('MANIFEST_MISSING_DECLARATION')),
    badIssues,
  );

  const badRun = await http('POST', `/api/v1/workflows/${badId}/run`, cookie, {
    input: { amount: '1' },
  });
  const badRunData = (badRun.json.data ?? {}) as Record<string, unknown>;
  evidence('POST /run (invalid manifest)', { status: badRun.status, data: badRunData });
  check('运行入口返回 400', badRun.status === 400, badRun.status);
  check('错误码 CANVAS_MANIFEST_INVALID', badRunData.error_code === 'CANVAS_MANIFEST_INVALID', badRunData);

  console.log('\n[7] 静态证据：旧引擎不在执行链路');
  const aShape = readFileSync(resolve(process.cwd(), 'src/shapes/a-deterministic/index.ts'), 'utf8');
  check('形态 A 不调用 executeWorkflow', !aShape.includes('import { executeWorkflow') && !aShape.includes('executeWorkflow('), null);
  check('形态 A 使用 runWorkflowGraph', aShape.includes('runWorkflowGraph'), null);

  const runRoute = readFileSync(resolve(process.cwd(), 'src/app/api/v1/workflows/[id]/run/route.ts'), 'utf8');
  check('画布运行入口不调用 startWorkflowRun', !runRoute.includes('startWorkflowRun'), null);
  check('画布运行入口走 canvas-runner', runRoute.includes('runCanvasWorkflow'), null);

  const scheduler = readFileSync(resolve(process.cwd(), 'src/lib/scheduler.ts'), 'utf8');
  check('定时入口不调用 startWorkflowRun', !scheduler.includes('startWorkflowRun'), null);
  check('定时入口走 runCanvasWorkflow', scheduler.includes('runCanvasWorkflow'), null);

  console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILED`}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error('e2e failed:', err);
  process.exitCode = 1;
});
