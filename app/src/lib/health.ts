import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { queryDb } from '@/lib/db';

/**
 * 健康与就绪探针的共用逻辑（应用层，不放进内核）。
 *
 * - liveness：只反映进程存活，不查任何外部依赖；
 * - readiness：数据库连接 / 迁移版本 / 场景 bootstrap / 队列可领取，四项全过才算可对外服务。
 *
 * 探针失败计数是进程内聚合（每次重启归零），容量接口会带上该计数。
 */

const MIGRATION_FILE = /^\d+[_-].*\.sql$/i;

/**
 * 从迁移目录动态推导「当前代码包应当应用到的最晚迁移」。
 *
 * 不写死文件名，新增迁移后无需改代码。生产 standalone 的 cwd 是 `.next/standalone`，
 * 所以按「cwd → 项目根 → 上层目录」依次探测；都找不到时返回 null（容器里只带产物、
 * 不带 migrations 目录的部署形态），此时迁移检查退化为只比对台账。
 */
function latestMigrationFile(): string | null {
  const candidates = [
    join(process.cwd(), 'migrations'),
    join(process.cwd(), '..', '..', 'migrations'),
    join(process.cwd(), '..', 'migrations'),
    join(process.cwd(), 'app', 'migrations'),
  ];
  for (const dir of candidates) {
    try {
      const files = readdirSync(dir).filter((name) => MIGRATION_FILE.test(name)).sort();
      if (files.length > 0) return files[files.length - 1];
    } catch {
      // 该候选目录不存在或无权限，继续下一个
    }
  }
  return null;
}

interface ProbeCounter {
  readiness_calls: number;
  readiness_failures: number;
  liveness_calls: number;
  last_failure_at: string | null;
  last_failure_checks: string[];
}

function counters(): ProbeCounter {
  const g = globalThis as { __kernelProbeCounter?: ProbeCounter };
  if (!g.__kernelProbeCounter) {
    g.__kernelProbeCounter = {
      readiness_calls: 0,
      readiness_failures: 0,
      liveness_calls: 0,
      last_failure_at: null,
      last_failure_checks: [],
    };
  }
  return g.__kernelProbeCounter;
}

export interface HealthCheck {
  name: 'database' | 'migrations' | 'scenarios' | 'queue';
  ok: boolean;
  detail: Record<string, unknown>;
  latency_ms: number;
}

export interface ReadinessResult {
  ready: boolean;
  checked_at: string;
  checks: HealthCheck[];
  failing: string[];
}

async function checkDatabase(): Promise<HealthCheck> {
  const started = Date.now();
  try {
    await queryDb('SELECT 1 AS ok');
    return {
      name: 'database',
      ok: true,
      detail: { connected: true },
      latency_ms: Date.now() - started,
    };
  } catch (err) {
    return {
      name: 'database',
      ok: false,
      detail: { connected: false, error: err instanceof Error ? err.message : String(err) },
      latency_ms: Date.now() - started,
    };
  }
}

async function checkMigrations(): Promise<HealthCheck> {
  const started = Date.now();
  try {
    const { rows } = await queryDb<{ latest: string | null }>(
      `SELECT MAX(version) AS latest FROM kernel_schema_migrations`,
    );
    const latest = rows[0]?.latest ?? null;
    // expected 的语义 = 当前代码包「应当」已应用到的最晚迁移，而不是台账里碰巧最新的一条；
    // applied = 该 expected 是否真的在台账里（没应用则为 null），ok 以它为准。
    const fromDir = latestMigrationFile();
    const expected = fromDir ?? latest;
    const applied = expected !== null && expected === latest ? expected : null;
    return {
      name: 'migrations',
      ok: applied !== null,
      detail: {
        expected,
        applied,
        latest,
        expected_source: fromDir ? 'migrations_dir' : 'ledger',
        up_to_date: expected !== null && latest === expected,
      },
      latency_ms: Date.now() - started,
    };
  } catch (err) {
    return {
      name: 'migrations',
      ok: false,
      detail: { error: err instanceof Error ? err.message : String(err) },
      latency_ms: Date.now() - started,
    };
  }
}

async function checkScenarios(): Promise<HealthCheck> {
  const started = Date.now();
  try {
    const [{ ensureKernelBooted }, { listAdmittedPacks }] = await Promise.all([
      import('@/scenarios/bootstrap'),
      import('@/kernel'),
    ]);
    await ensureKernelBooted();
    const admitted = listAdmittedPacks();
    const { rows } = await queryDb<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM kernel_scenario_registry
       WHERE status = 'active' AND enabled = TRUE`,
    );
    const active = Number(rows[0]?.n ?? 0);
    return {
      name: 'scenarios',
      ok: admitted.length > 0 && active > 0,
      detail: { admitted: admitted.length, registry_active: active },
      latency_ms: Date.now() - started,
    };
  } catch (err) {
    return {
      name: 'scenarios',
      ok: false,
      detail: { error: err instanceof Error ? err.message : String(err) },
      latency_ms: Date.now() - started,
    };
  }
}

async function checkQueue(): Promise<HealthCheck> {
  const started = Date.now();
  try {
    // 可领取 = 队列表可用且能按 run_at 正常扫描（SKIP LOCKED 路径依赖同一索引）
    const { rows } = await queryDb<{ due: string; claimable: boolean }>(
      `SELECT COUNT(*) FILTER (WHERE status = 'queued' AND run_at <= NOW())::int AS due,
              TRUE AS claimable
       FROM kernel_jobs`,
    );
    return {
      name: 'queue',
      ok: rows[0]?.claimable === true,
      detail: { claimable: rows[0]?.claimable === true, due: Number(rows[0]?.due ?? 0) },
      latency_ms: Date.now() - started,
    };
  } catch (err) {
    return {
      name: 'queue',
      ok: false,
      detail: { claimable: false, error: err instanceof Error ? err.message : String(err) },
      latency_ms: Date.now() - started,
    };
  }
}

export async function runReadinessChecks(): Promise<ReadinessResult> {
  const checks = await Promise.all([
    checkDatabase(),
    checkMigrations(),
    checkScenarios(),
    checkQueue(),
  ]);
  const failing = checks.filter((item) => !item.ok).map((item) => item.name);
  const counter = counters();
  counter.readiness_calls += 1;
  if (failing.length > 0) {
    counter.readiness_failures += 1;
    counter.last_failure_at = new Date().toISOString();
    counter.last_failure_checks = failing;
  }
  return {
    ready: failing.length === 0,
    checked_at: new Date().toISOString(),
    checks,
    failing,
  };
}

export function recordLivenessCall(): void {
  counters().liveness_calls += 1;
}

export function getProbeStats(): {
  readiness_calls: number;
  readiness_failures: number;
  liveness_calls: number;
  last_failure_at: string | null;
  last_failure_checks: string[];
} {
  return { ...counters() };
}
