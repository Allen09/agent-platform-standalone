/**
 * P1-6 断点续跑「真实崩溃」脚本（手工运行，服务必须处于停止状态）
 *
 *   $env:KERNEL_FAULT_INJECT='1'; pnpm dlx tsx scripts/kernel-p1-resume-crash.ts
 *
 * 作用：
 *   1. 预创建实例（写入 var/resume-<suffix>.json，供恢复脚本使用）；
 *   2. 以 resume_demo 流程启动：第一步写账本，第二步写账本后进程直接退出（exit 137），
 *      不做任何收尾 / close —— 等价于进程在事务中途崩溃；
 *   3. 崩溃后 checkpoint 里保留「当前步骤 + 已产生副作用清单」，供服务重启后恢复。
 *
 * 注意：绝不能在本进程内跑完整流程；崩溃由场景处理器在 KERNEL_FAULT_INJECT=1 时触发。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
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
  console.error('DATABASE_URL 缺失，无法运行断点崩溃脚本');
  process.exit(1);
}

const TENANT = 't-default';
const suffix = (process.env.RESUME_SUFFIX ?? String(Date.now())).trim();
const actor = { id: 'u-resume-e2e', role: 'member' as const, teamId: null, tenantId: TENANT };

async function main(): Promise<void> {
  const { ensureKernelBooted } = await import('@/scenarios/bootstrap');
  const { expensePack } = await import('@/scenarios/expense');
  const { createKernelContext, startScenario } = await import('@/kernel');
  const { getDbPool } = await import('@/lib/db');

  await ensureKernelBooted();

  const payload: Record<string, unknown> = {
    mode: 'resume_demo',
    amount_cents: 12345,
    currency: 'CNY',
    invoice_no: `RESUME-${suffix}`,
    routing_key: `resume:${suffix}`,
    // 第二步产生账本副作用后模拟进程崩溃
    crash_after: true,
  };

  const { ctx } = await createKernelContext({ pack: expensePack, actor });
  const instance = await ctx.instances.create({ payload, actor, orgUnitId: null });

  const statePath = resolve(process.cwd(), 'var', `resume-${suffix}.json`);
  mkdirSync(resolve(process.cwd(), 'var'), { recursive: true });
  writeFileSync(
    statePath,
    JSON.stringify({ instanceId: instance.id, suffix, invoice_no: payload.invoice_no, tenant: TENANT }),
    'utf8',
  );
  console.log(`[crash] instance=${instance.id} state_file=${statePath}`);

  // 第二步产生真实账本副作用后，场景处理器在 KERNEL_FAULT_INJECT=1 时直接退出进程
  process.env.KERNEL_FAULT_INJECT = '1';
  await startScenario(expensePack, actor, payload, { instanceId: instance.id });

  // 走到这里说明崩溃没有触发（异常情况，明确报出来）
  console.error('[crash] 流程没有按预期崩溃');
  await getDbPool().end().catch(() => undefined);
  process.exitCode = 2;
}

main().catch(async (err) => {
  console.error('[crash] 启动失败', err);
  process.exitCode = 1;
});
