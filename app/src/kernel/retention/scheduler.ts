import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { PLATFORM_TENANT_ID } from '../policy/access';
import { runRetention, RETENTION_RESOURCES, type RetentionResource } from './index';

/**
 * 保留策略定时执行（自动归档）。
 *
 * 设计要点：
 *   - 复用主调度器的 60s tick，但按 `interval_ms` 在进程内节流：默认 6 小时跑一轮；
 *   - 总开关：KERNEL_RETENTION_DISABLED=1（兼容 KERNEL_RETENTION_SCHEDULER_DISABLED）；
 *   - 间隔：KERNEL_RETENTION_INTERVAL_MS（>=1s，默认 6h）；
 *   - 单批上限：KERNEL_RETENTION_BATCH_SIZE（默认 200，上限 2000），避免长事务；
 *   - 按租户隔离：单个租户失败只记审计与指标，不影响其它租户和下一轮；
 *   - 法律保留/审计 append-only 的语义由 runRetention 保证，这里只负责调度与汇总。
 */

export const RETENTION_TICK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const RETENTION_BATCH_SIZE = 200;
export const RETENTION_MAX_BATCH_SIZE = 2000;
const MIN_RETENTION_INTERVAL_MS = 1_000;

function isTruthyFlag(value: string | undefined): boolean {
  const normalized = (value ?? '').trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === 'yes';
}

export interface RetentionSchedulerConfig {
  enabled: boolean;
  interval_ms: number;
  batch_size: number;
  disabled_reason: string | null;
}

/** 解析调度配置（纯函数，便于测试；非法值回退默认值） */
export function resolveRetentionSchedulerConfig(
  env: Record<string, string | undefined> = process.env,
): RetentionSchedulerConfig {
  const disabled = isTruthyFlag(
    env.KERNEL_RETENTION_SCHEDULER_DISABLED ??
      env.KERNEL_RETENTION_DISABLED ??
      env.RETENTION_SCHEDULER_DISABLED ??
      env.RETENTION_DISABLED,
  );
  const rawInterval = Number(
    env.KERNEL_RETENTION_INTERVAL_MS ?? env.RETENTION_INTERVAL_MS ?? '',
  );
  const intervalMs =
    Number.isFinite(rawInterval) && rawInterval >= MIN_RETENTION_INTERVAL_MS
      ? Math.trunc(rawInterval)
      : RETENTION_TICK_INTERVAL_MS;
  const rawBatch = Number(env.KERNEL_RETENTION_BATCH_SIZE ?? env.RETENTION_BATCH_SIZE ?? '');
  const batchSize =
    Number.isFinite(rawBatch) && rawBatch >= 1
      ? Math.min(Math.trunc(rawBatch), RETENTION_MAX_BATCH_SIZE)
      : RETENTION_BATCH_SIZE;
  return {
    enabled: !disabled,
    interval_ms: intervalMs,
    batch_size: batchSize,
    disabled_reason: disabled ? 'disabled_by_env' : null,
  };
}

export interface RetentionTenantOutcome {
  tenant_id: string;
  ok: boolean;
  status: 'success' | 'partial' | 'failed';
  archived: number;
  deleted: number;
  held: number;
  remaining: number;
  failed_resources: RetentionResource[];
  error?: string;
  started_at: string;
  finished_at: string;
}

export interface RetentionTickResult {
  enabled: boolean;
  skipped: 'disabled' | 'interval' | 'running' | null;
  interval_ms: number;
  batch_size: number;
  tenants: number;
  succeeded: number;
  failed: number;
  archived: number;
  deleted: number;
  held: number;
  remaining: number;
  started_at: string | null;
  finished_at: string | null;
  outcomes: RetentionTenantOutcome[];
}

/** 进程内调度状态（用于状态接口与日志；重启归零） */
export interface RetentionSchedulerStatus {
  enabled: boolean;
  interval_ms: number;
  batch_size: number;
  disabled_reason: string | null;
  running: boolean;
  last_tick_at: string | null;
  next_tick_at: string | null;
  last_error: string | null;
  last_result: RetentionTickResult | null;
}

interface RetentionSchedulerState {
  lastTickAt: number;
  running: boolean;
  lastResult: RetentionTickResult | null;
  lastError: string | null;
}

/**
 * 状态挂在 globalThis：Next.js 的 instrumentation 与路由处理器可能各自打包出
 * 独立的模块实例，模块级变量不可靠；挂全局对象后状态接口能读到调度器写入的指标。
 */
function schedulerState(): RetentionSchedulerState {
  const g = globalThis as typeof globalThis & {
    __kernelRetentionSchedulerState?: RetentionSchedulerState;
  };
  if (!g.__kernelRetentionSchedulerState) {
    g.__kernelRetentionSchedulerState = {
      lastTickAt: 0,
      running: false,
      lastResult: null,
      lastError: null,
    };
  }
  return g.__kernelRetentionSchedulerState;
}

/** 测试辅助：重置进程内节流状态 */
export function resetRetentionSchedulerState(): void {
  const state = schedulerState();
  state.lastTickAt = 0;
  state.running = false;
  state.lastResult = null;
  state.lastError = null;
}

function emptyResult(
  config: RetentionSchedulerConfig,
  skipped: RetentionTickResult['skipped'],
  now: number,
): RetentionTickResult {
  return {
    enabled: config.enabled,
    skipped,
    interval_ms: config.interval_ms,
    batch_size: config.batch_size,
    tenants: 0,
    succeeded: 0,
    failed: 0,
    archived: 0,
    deleted: 0,
    held: 0,
    remaining: 0,
    started_at: skipped === null ? new Date(now).toISOString() : null,
    finished_at: skipped === null ? new Date(now).toISOString() : null,
    outcomes: [],
  };
}

/**
 * 需要执行保留策略的租户：
 *   - users.tenant_id 是租户事实来源（默认 t-default）；
 *   - 额外并入已配置保留策略覆盖的租户，避免“有策略但暂时没有活跃用户”时漏跑；
 *   - 平台的默认租户始终包含。
 */
export async function listRetentionTenants(): Promise<string[]> {
  try {
    const { rows } = await queryDb<{ tenant_id: string }>(
      `SELECT DISTINCT tenant_id FROM public.users WHERE tenant_id IS NOT NULL
       UNION
       SELECT DISTINCT tenant_id FROM public.kernel_retention_policies
       UNION
       SELECT $1::text`,
      [PLATFORM_TENANT_ID],
    );
    const tenants = rows.map((row) => String(row.tenant_id)).filter(Boolean);
    if (!tenants.includes(PLATFORM_TENANT_ID)) tenants.push(PLATFORM_TENANT_ID);
    return tenants.sort();
  } catch (err) {
    console.warn(
      '[retention] 租户枚举失败，回退为仅处理平台租户：',
      err instanceof Error ? err.message : String(err),
    );
    return [PLATFORM_TENANT_ID];
  }
}

function outcomeOf(result: Awaited<ReturnType<typeof runRetention>>): RetentionTenantOutcome {
  return {
    tenant_id: result.tenant_id,
    ok: result.status === 'success',
    status: result.status,
    archived: result.resources.reduce((sum, item) => sum + item.archived, 0),
    deleted: result.resources.reduce((sum, item) => sum + item.deleted, 0),
    held: result.resources.reduce((sum, item) => sum + (item.held ?? 0), 0),
    remaining: result.resources.reduce((sum, item) => sum + item.remaining, 0),
    failed_resources: result.failed_resources,
    started_at: result.started_at,
    finished_at: result.finished_at,
  };
}

async function recordTenantFailure(input: {
  tenantId: string;
  startedAt: string;
  error: unknown;
}): Promise<void> {
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  try {
    await createAuditApi({ scenarioKey: 'kernel.retention', tenantId: input.tenantId }).append({
      category: 'error',
      action: 'retention.failed',
      actor: { id: 'system:scheduler', role: 'admin' },
      resourceType: 'kernel_retention_run',
      resourceId: input.tenantId,
      result: 'failure',
      payload: {
        source: 'schedule',
        started_at: input.startedAt,
        error: message.slice(0, 500),
      },
    });
  } catch (auditErr) {
    console.warn(
      '[retention] 写入失败审计失败：',
      auditErr instanceof Error ? auditErr.message : String(auditErr),
    );
  }
}

/**
 * 执行一轮自动归档（按租户串行，单租户失败隔离）。
 *
 * 返回值同时作为指标：archived/deleted/held/remaining/failed 等计数可直接抓取。
 */
export async function tickRetention(now = Date.now()): Promise<RetentionTickResult> {
  const config = resolveRetentionSchedulerConfig();
  const state = schedulerState();
  if (!config.enabled) return emptyResult(config, 'disabled', now);
  if (state.running) return emptyResult(config, 'running', now);
  if (state.lastTickAt > 0 && now - state.lastTickAt < config.interval_ms) {
    return emptyResult(config, 'interval', now);
  }

  state.running = true;
  state.lastTickAt = now;
  const startedAt = new Date(now).toISOString();
  const outcomes: RetentionTenantOutcome[] = [];
  let tenants: string[] = [];
  try {
    tenants = await listRetentionTenants();
    for (const tenantId of tenants) {
      const tenantStartedAt = new Date().toISOString();
      try {
        const result = await runRetention({
          tenantId,
          actor: { id: 'system:scheduler', role: 'admin' },
          batchSize: config.batch_size,
          source: 'schedule',
        });
        outcomes.push(outcomeOf(result));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[retention] 租户 ${tenantId} 自动归档失败：`, message);
        await recordTenantFailure({ tenantId, startedAt: tenantStartedAt, error: err });
        outcomes.push({
          tenant_id: tenantId,
          ok: false,
          status: 'failed',
          archived: 0,
          deleted: 0,
          held: 0,
          remaining: 0,
          failed_resources: [...RETENTION_RESOURCES],
          error: message.slice(0, 500),
          started_at: tenantStartedAt,
          finished_at: new Date().toISOString(),
        });
      }
    }
  } finally {
    state.running = false;
  }

  const result: RetentionTickResult = {
    enabled: true,
    skipped: null,
    interval_ms: config.interval_ms,
    batch_size: config.batch_size,
    tenants: tenants.length,
    succeeded: outcomes.filter((item) => item.ok).length,
    failed: outcomes.filter((item) => !item.ok).length,
    archived: outcomes.reduce((sum, item) => sum + item.archived, 0),
    deleted: outcomes.reduce((sum, item) => sum + item.deleted, 0),
    held: outcomes.reduce((sum, item) => sum + item.held, 0),
    remaining: outcomes.reduce((sum, item) => sum + item.remaining, 0),
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    outcomes,
  };
  const failedOutcome = outcomes.find((item) => !item.ok);
  state.lastResult = result;
  state.lastError = failedOutcome
    ? failedOutcome.error ??
      `资源执行失败：${failedOutcome.failed_resources.join(',') || 'unknown'}`
    : null;
  if (result.tenants > 0) {
    console.log(
      '[retention] scheduled tick:',
      JSON.stringify({
        tenants: result.tenants,
        succeeded: result.succeeded,
        failed: result.failed,
        archived: result.archived,
        deleted: result.deleted,
        held: result.held,
        remaining: result.remaining,
      }),
    );
  }
  return result;
}

/** 调度状态与最近一轮指标（供状态接口/运维查看） */
export function getRetentionSchedulerStatus(now = Date.now()): RetentionSchedulerStatus {
  const config = resolveRetentionSchedulerConfig();
  const state = schedulerState();
  return {
    enabled: config.enabled,
    interval_ms: config.interval_ms,
    batch_size: config.batch_size,
    disabled_reason: config.disabled_reason,
    running: state.running,
    last_tick_at: state.lastTickAt > 0 ? new Date(state.lastTickAt).toISOString() : null,
    next_tick_at:
      config.enabled && state.lastTickAt > 0
        ? new Date(state.lastTickAt + config.interval_ms).toISOString()
        : config.enabled
          ? new Date(now).toISOString()
          : null,
    last_error: state.lastError,
    last_result: state.lastResult,
  };
}
