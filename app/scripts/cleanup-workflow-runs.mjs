// 旧运行历史清理脚本（双轨切换收尾用）。
//
// 背景：画布只当编辑器、执行一律走内核；旧 workflow_runs 及其节点/分支/检查点
// 明细不再迁移、不再保留。本脚本默认 **dry-run**：只打印影响范围（表名、行数、
// 外键引用），一行都不删；必须显式加 --execute 才真正删除。
//
// 用法：
//   node scripts/cleanup-workflow-runs.mjs                 # dry-run（默认）
//   node scripts/cleanup-workflow-runs.mjs --execute       # 真正删除（事务内）
//   node scripts/cleanup-workflow-runs.mjs --execute --keep-recent 30
//
// 安全约束：
//   - 绝不 DROP / TRUNCATE，只按 workflow_runs.id 关联 DELETE；
//   - 额外处理「孤儿明细」：父 run 已不存在（run_id NOT EXISTS workflow_runs）的历史行，
//     先打印待删清单再删除；默认 dry-run 同样只打印不删；
//   - 不触碰 kernel_instances / kernel_approvals / scn_canvas_workflow_runs /
//     shape_a_runs（这些是内核运行记录，不是旧历史）；
//   - 获取 advisory lock，避免并发重复执行；
//   - 执行前后都打印内核实例行数，证明内核记录未受影响。
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadEnvFile(file) {
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let value = m[2].trim();
    if (!/^['"]/.test(value)) value = value.replace(/\s+#.*$/, '');
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadEnvFile(resolve(root, '.env'));
loadEnvFile(resolve(root, '.env.local'));

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('[cleanup] DATABASE_URL is missing.');
  process.exit(1);
}

const args = process.argv.slice(2);
const execute = args.includes('--execute');
const keepRecentIdx = args.indexOf('--keep-recent');
const keepRecent = keepRecentIdx >= 0 ? Math.max(0, Number(args[keepRecentIdx + 1] || 0) || 0) : 0;

const KERNEL_TABLES = [
  'kernel_instances',
  'kernel_checkpoints',
  'kernel_approvals',
  'kernel_audit_events',
  'kernel_audit_archives',
  'kernel_audit_exports',
  'shape_a_runs',
  'scn_canvas_workflow_runs',
];

// 逻辑引用（没有外键但按 run_id 归集的旧明细表）
const LOGICAL_CHILD_TABLES = [
  { table: 'workflow_node_runs', column: 'run_id' },
  { table: 'workflow_branch_runs', column: 'run_id' },
  { table: 'workflow_checkpoints', column: 'run_id' },
  { table: 'blackboard_ops', column: 'run_id' },
];

// 孤儿判定：父 run 已不存在（历史遗留或更早清理的残留）
function orphanCondition(table) {
  return `run_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.workflow_runs r WHERE r.id = public.${table}.run_id
  )`;
}

async function tableExists(client, table) {
  const res = await client.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=$1 LIMIT 1`,
    [table],
  );
  return res.rows.length > 0;
}

async function count(client, table) {
  if (!(await tableExists(client, table))) return null;
  const res = await client.query(`SELECT COUNT(*)::bigint AS n FROM public.${table}`);
  return Number(res.rows[0].n);
}

async function main() {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    console.log(`[cleanup] mode=${execute ? 'EXECUTE' : 'DRY-RUN'} keep_recent=${keepRecent}`);

    const beforeKernel = {};
    for (const t of KERNEL_TABLES) beforeKernel[t] = await count(client, t);
    console.log('[cleanup] kernel/canvas 记录（不会被本脚本删除）：');
    for (const [t, n] of Object.entries(beforeKernel)) {
      console.log(`  - ${t}: ${n === null ? '（表不存在）' : n}`);
    }

    if (!(await tableExists(client, 'workflow_runs'))) {
      console.log('[cleanup] workflow_runs 不存在，无需清理。');
      return;
    }

    // 1) 外键引用（pg_constraint 动态发现）
    const fkRes = await client.query(
      `SELECT conrelid::regclass::text AS table_name, a.attname AS column_name
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'f' AND c.confrelid = 'public.workflow_runs'::regclass
        ORDER BY 1, 2`,
    );
    console.log('[cleanup] 外键引用 workflow_runs 的表：');
    if (fkRes.rows.length === 0) console.log('  - （无）');
    for (const row of fkRes.rows) {
      const n = await count(client, row.table_name.replace('public.', ''));
      console.log(`  - ${row.table_name}.${row.column_name}（${n === null ? '?' : n} 行）`);
    }

    // 2) 旧明细表行数（逻辑引用）
    const where = keepRecent > 0
      ? `WHERE run_id IN (
           SELECT id FROM public.workflow_runs
            ORDER BY started_at DESC OFFSET ${keepRecent}
         )`
      : '';
    const plan = [];
    for (const child of LOGICAL_CHILD_TABLES) {
      if (!(await tableExists(client, child.table))) continue;
      const res = await client.query(
        `SELECT COUNT(*)::bigint AS n FROM public.${child.table} ${where}`,
      );
      plan.push({ ...child, rows: Number(res.rows[0].n) });
    }

    const runCountRes = await client.query(
      keepRecent > 0
        ? `SELECT COUNT(*)::bigint AS n FROM (
             SELECT id FROM public.workflow_runs ORDER BY started_at DESC OFFSET ${keepRecent}
           ) x`
        : `SELECT COUNT(*)::bigint AS n FROM public.workflow_runs`,
    );
    const runCount = Number(runCountRes.rows[0].n);

    // 孤儿明细：父 run 已不存在。按父 id 圈定的删除条件永远覆盖不到这类行，
    // 所以单独统计、单独打印待删清单，执行时也单独删除。
    const orphanPlan = [];
    for (const child of LOGICAL_CHILD_TABLES) {
      if (!(await tableExists(client, child.table))) continue;
      const res = await client.query(
        `SELECT COUNT(*)::bigint AS n FROM public.${child.table} WHERE ${orphanCondition(child.table)}`,
      );
      const rows = Number(res.rows[0].n);
      if (rows > 0) orphanPlan.push({ ...child, rows });
    }

    console.log('[cleanup] 影响范围：');
    console.log(`  - workflow_runs: ${runCount} 行`);
    for (const item of plan) console.log(`  - ${item.table}: ${item.rows} 行`);

    if (orphanPlan.length === 0) {
      console.log('[cleanup] 孤儿明细：无（所有旧明细都能挂到现存 workflow_runs）。');
    } else {
      console.log('[cleanup] 孤儿明细（父 run 已不存在）：');
      for (const item of orphanPlan) console.log(`  - ${item.table}: ${item.rows} 行`);
      if (await tableExists(client, 'workflow_node_runs')) {
        const sample = await client.query(
          `SELECT run_id, node_id, node_type, status, started_at
             FROM public.workflow_node_runs
            WHERE ${orphanCondition('workflow_node_runs')}
            ORDER BY started_at ASC
            LIMIT 50`,
        );
        console.log('[cleanup] 待删清单（workflow_node_runs）：');
        for (const row of sample.rows) {
          const at = row.started_at instanceof Date ? row.started_at.toISOString() : row.started_at;
          console.log(
            `  - run_id=${row.run_id} node=${row.node_id} type=${row.node_type} status=${row.status} at=${at}`,
          );
        }
      }
    }

    if (!execute) {
      console.log('[cleanup] DRY-RUN：未删除任何数据。确认后加 --execute 再执行。');
      return;
    }

    // 3) 真正执行（事务 + advisory lock）
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('cleanup-workflow-runs'))`);

    const runIdFilter = keepRecent > 0
      ? `SELECT id FROM public.workflow_runs ORDER BY started_at DESC OFFSET ${keepRecent}`
      : `SELECT id FROM public.workflow_runs`;

    // 先删有外键的子表（动态发现），再删逻辑明细，最后删主表
    const fkTables = fkRes.rows
      .map((r) => ({ table: r.table_name.replace('public.', ''), column: r.column_name }))
      .filter((r) => !LOGICAL_CHILD_TABLES.some((c) => c.table === r.table));
    const deleted = [];
    for (const child of [...fkTables, ...LOGICAL_CHILD_TABLES]) {
      if (!(await tableExists(client, child.table))) continue;
      const res = await client.query(
        `DELETE FROM public.${child.table} WHERE ${child.column} IN (${runIdFilter})`,
      );
      deleted.push({ table: child.table, rows: res.rowCount ?? 0 });
    }
    const runDelete = await client.query(
      keepRecent > 0
        ? `DELETE FROM public.workflow_runs WHERE id IN (${runIdFilter})`
        : `DELETE FROM public.workflow_runs`,
    );
    deleted.push({ table: 'workflow_runs', rows: runDelete.rowCount ?? 0 });

    // 孤儿清理：父 run 已不存在的历史明细（同样只 DELETE，不 DROP/TRUNCATE）
    for (const child of LOGICAL_CHILD_TABLES) {
      if (!(await tableExists(client, child.table))) continue;
      const res = await client.query(
        `DELETE FROM public.${child.table} WHERE ${orphanCondition(child.table)}`,
      );
      if ((res.rowCount ?? 0) > 0) {
        deleted.push({ table: `${child.table}（孤儿）`, rows: res.rowCount ?? 0 });
      }
    }

    await client.query('COMMIT');

    console.log('[cleanup] 实际删除：');
    for (const d of deleted) console.log(`  - ${d.table}: ${d.rows} 行`);
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore
    }
    console.error('[cleanup] failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  } finally {
    const afterKernel = {};
    try {
      for (const t of KERNEL_TABLES) afterKernel[t] = await count(client, t);
      console.log('[cleanup] 内核/画布记录（执行后）：');
      for (const [t, n] of Object.entries(afterKernel)) {
        console.log(`  - ${t}: ${n === null ? '（表不存在）' : n}`);
      }
    } finally {
      await client.end();
    }
  }
}

main();
