import { createHash } from 'node:crypto';
import { queryDb } from '@/lib/db';
import type { ScenarioManifest } from '../contracts';
import { KernelError } from '../errors';
import { newId, stableStringify } from '../util';

/**
 * 场景包版本治理（平台级目录 + 租户级开关/钉选）。
 *
 * 版本事实来源是 `kernel_scenario_versions`：
 *   - 每个被目录扫描发现的 manifest 都有一行，带 sha256 校验和；
 *   - 只有 status='approved' 且 enabled=TRUE 的当前版本才会被 bootstrap 加载；
 *   - 同一版本被改写（校验和不一致）直接拒绝加载，不静默接受。
 *
 * 租户维度只影响「这个租户能不能用」与「用哪个版本」，
 * 平台目录本身仍然全租户共享。
 */
export interface ScenarioVersionRow {
  id: string;
  scenario_key: string;
  version: string;
  checksum: string;
  manifest: ScenarioManifest;
  status: 'approved' | 'pending' | 'revoked';
  enabled: boolean;
  gray_percent: number;
  /** idle / running / paused / rolled_back */
  gray_status: 'idle' | 'running' | 'paused' | 'rolled_back';
  gray_started_at: Date | string | null;
  gray_paused_at: Date | string | null;
  gray_pause_reason: string | null;
  is_current: boolean;
  approved_by: string | null;
  approved_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const COLUMNS = `id, scenario_key, version, checksum, manifest, status, enabled, gray_percent,
  gray_status, gray_started_at, gray_paused_at, gray_pause_reason,
  is_current, approved_by, approved_at, created_at, updated_at`;

export function manifestChecksum(manifest: ScenarioManifest): string {
  return createHash('sha256').update(stableStringify(manifest)).digest('hex');
}

function versionId(scenarioKey: string, version: string): string {
  return `sv_${scenarioKey}_${version}`.replace(/[^a-zA-Z0-9_]/g, '_');
}

async function loadRow(scenarioKey: string, version: string): Promise<ScenarioVersionRow | null> {
  const { rows } = await queryDb<ScenarioVersionRow>(
    `SELECT ${COLUMNS} FROM kernel_scenario_versions
     WHERE scenario_key = $1 AND version = $2 LIMIT 1`,
    [scenarioKey, version],
  );
  return rows[0] ?? null;
}

/**
 * 登记一个被发现的版本。
 *
 * - 首次安装（该场景还没有任何 approved 版本）自动批准为当前版本，保证零配置可启动；
 * - 之后发现的新版本进入 pending，必须显式批准；
 * - 已批准版本的同版本号内容变化（校验和不一致）→ VERSION_CHECKSUM_MISMATCH。
 */
export async function ensureScenarioVersion(input: {
  scenarioKey: string;
  version: string;
  checksum: string;
  manifest: ScenarioManifest;
  approvedBy?: string;
  /**
   * 声明式草稿：即使该场景还没有任何 approved 版本也强制 pending。
   * 业务人员通过模板创建的场景必须经过「草稿 → 准入 → 审批」，
   * 不能借用「首次发现自动批准」的零配置通道绕过审批。
   */
  forcePending?: boolean;
}): Promise<{ row: ScenarioVersionRow; created: boolean }> {
  const { scenarioKey, version, checksum, manifest } = input;
  const existing = await loadRow(scenarioKey, version);
  if (existing) {
    if (existing.checksum !== checksum) {
      if (existing.status === 'approved') {
        throw new KernelError(
          'VERSION_CHECKSUM_MISMATCH',
          `场景版本校验和不一致：${scenarioKey}@${version}（拒绝加载被改写的已批准版本）`,
          {
            details: {
              scenarioKey,
              version,
              expected: existing.checksum,
              actual: checksum,
            },
          },
        );
      }
      await queryDb(
        `UPDATE kernel_scenario_versions
         SET checksum = $3, manifest = $4::jsonb, updated_at = NOW()
         WHERE scenario_key = $1 AND version = $2`,
        [scenarioKey, version, checksum, JSON.stringify(manifest)],
      );
      return { row: (await loadRow(scenarioKey, version)) as ScenarioVersionRow, created: false };
    }
    return { row: existing, created: false };
  }

  const approved = await queryDb<{ exists: boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM kernel_scenario_versions
       WHERE scenario_key = $1 AND status = 'approved'
     ) AS exists`,
    [scenarioKey],
  );
  const autoApprove = !input.forcePending && approved.rows[0]?.exists !== true;
  const id = versionId(scenarioKey, version);
  const inserted = await queryDb<ScenarioVersionRow>(
    `INSERT INTO kernel_scenario_versions
       (id, scenario_key, version, checksum, manifest, status, enabled, is_current, approved_by, approved_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,TRUE,$7,$8,$9)
     ON CONFLICT (scenario_key, version) DO NOTHING
     RETURNING ${COLUMNS}`,
    [
      id,
      scenarioKey,
      version,
      checksum,
      JSON.stringify(manifest),
      autoApprove ? 'approved' : 'pending',
      autoApprove,
      autoApprove ? input.approvedBy ?? 'system:auto-discovery' : null,
      autoApprove ? new Date().toISOString() : null,
    ],
  );
  if (inserted.rows[0]) return { row: inserted.rows[0], created: true };
  return { row: (await loadRow(scenarioKey, version)) as ScenarioVersionRow, created: false };
}

export async function getCurrentVersion(scenarioKey: string): Promise<ScenarioVersionRow | null> {
  const { rows } = await queryDb<ScenarioVersionRow>(
    `SELECT ${COLUMNS} FROM kernel_scenario_versions
     WHERE scenario_key = $1 AND is_current = TRUE LIMIT 1`,
    [scenarioKey],
  );
  return rows[0] ?? null;
}

export async function listVersions(scenarioKey: string): Promise<ScenarioVersionRow[]> {
  const { rows } = await queryDb<ScenarioVersionRow>(
    `SELECT ${COLUMNS} FROM kernel_scenario_versions
     WHERE scenario_key = $1 ORDER BY created_at ASC, version ASC`,
    [scenarioKey],
  );
  return rows;
}

/** 租户是否启用了该场景（没有设置行 = 默认启用） */
export async function isScenarioEnabledForTenant(
  scenarioKey: string,
  tenantId: string,
): Promise<boolean> {
  const { rows } = await queryDb<{ enabled: boolean }>(
    `SELECT enabled FROM kernel_scenario_tenant_settings
     WHERE tenant_id = $1 AND scenario_key = $2 LIMIT 1`,
    [tenantId, scenarioKey],
  );
  return rows[0]?.enabled ?? true;
}

export async function setTenantScenarioEnabled(input: {
  scenarioKey: string;
  tenantId: string;
  enabled: boolean;
  actorId: string;
}): Promise<{ scenarioKey: string; tenantId: string; enabled: boolean }> {
  await queryDb(
    `INSERT INTO kernel_scenario_tenant_settings (tenant_id, scenario_key, enabled, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,NOW())
     ON CONFLICT (tenant_id, scenario_key) DO UPDATE
       SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [input.tenantId, input.scenarioKey, input.enabled, input.actorId],
  );
  return { scenarioKey: input.scenarioKey, tenantId: input.tenantId, enabled: input.enabled };
}

export async function getTenantScenarioSetting(
  scenarioKey: string,
  tenantId: string,
): Promise<{ enabled: boolean; updated_by: string | null; updated_at: Date | string | null } | null> {
  const { rows } = await queryDb<{ enabled: boolean; updated_by: string | null; updated_at: Date | string | null }>(
    `SELECT enabled, updated_by, updated_at FROM kernel_scenario_tenant_settings
     WHERE tenant_id = $1 AND scenario_key = $2 LIMIT 1`,
    [tenantId, scenarioKey],
  );
  return rows[0] ?? null;
}

export async function setTenantVersion(input: {
  scenarioKey: string;
  tenantId: string;
  version: string | null;
  actorId: string;
}): Promise<void> {
  if (input.version === null) {
    await queryDb(
      `DELETE FROM kernel_scenario_rollouts WHERE tenant_id = $1 AND scenario_key = $2`,
      [input.tenantId, input.scenarioKey],
    );
    return;
  }
  await queryDb(
    `INSERT INTO kernel_scenario_rollouts (tenant_id, scenario_key, version, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,NOW())
     ON CONFLICT (tenant_id, scenario_key) DO UPDATE
       SET version = EXCLUDED.version, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [input.tenantId, input.scenarioKey, input.version, input.actorId],
  );
}

export interface ResolvedScenarioVersion {
  version: string;
  source: 'tenant_pin' | 'gray' | 'current';
  /** 命中灰度时的稳定分桶值（0-99），便于解释“为什么进了灰度” */
  bucket?: number;
  grayPercent?: number;
}

/**
 * 稳定分桶：同一个 routingKey 永远落在同一个桶里。
 *
 * 用 sha256 取前 8 个十六进制位再对 100 取模，而不是 Math.random——
 * 灰度必须“同一实例/同一请求稳定命中同一版本”，否则重试会跨版本。
 */
export function grayBucket(routingKey: string): number {
  return parseInt(createHash('sha256').update(routingKey).digest('hex').slice(0, 8), 16) % 100;
}

/**
 * 租户级版本解析：钉选 > 灰度 > 当前稳定版本。
 *
 * `routingKey` 是「实例 / 请求」的稳定标识：
 *   - 运行期传 `instance:<id>` 或请求幂等键；
 *   - 缺省回退到 `tenant:<tenantId>`（保持旧行为：按租户整体分流）。
 * 灰度只在 gray_status='running' 时生效；暂停 / 回滚后流量立刻回到稳定版本。
 */
export async function resolveScenarioVersion(
  scenarioKey: string,
  tenantId: string,
  opts?: { routingKey?: string | null },
): Promise<ResolvedScenarioVersion | null> {
  const current = await getCurrentVersion(scenarioKey);
  if (!current || current.status !== 'approved' || !current.enabled) return null;

  const pin = await queryDb<{ version: string }>(
    `SELECT version FROM kernel_scenario_rollouts WHERE tenant_id = $1 AND scenario_key = $2 LIMIT 1`,
    [tenantId, scenarioKey],
  );
  if (pin.rows[0]) return { version: pin.rows[0].version, source: 'tenant_pin' };

  const gray = await queryDb<{ version: string; gray_percent: number }>(
    `SELECT version, gray_percent FROM kernel_scenario_versions
     WHERE scenario_key = $1 AND status = 'approved' AND enabled = TRUE
       AND gray_status = 'running' AND gray_percent > 0 AND is_current = FALSE
     ORDER BY created_at DESC LIMIT 1`,
    [scenarioKey],
  );
  const grayRow = gray.rows[0];
  if (grayRow) {
    const routingKey = opts?.routingKey?.trim()
      ? opts.routingKey.trim()
      : `tenant:${tenantId}`;
    const bucket = grayBucket(`${tenantId}|${scenarioKey}|${routingKey}`);
    if (bucket < Number(grayRow.gray_percent)) {
      return {
        version: grayRow.version,
        source: 'gray',
        bucket,
        grayPercent: Number(grayRow.gray_percent),
      };
    }
  }
  return { version: current.version, source: 'current' };
}

export async function approveVersion(input: {
  scenarioKey: string;
  version: string;
  actorId: string;
}): Promise<ScenarioVersionRow> {
  const row = await loadRow(input.scenarioKey, input.version);
  if (!row) {
    throw new KernelError('SCENARIO_NOT_ADMITTED', `版本不存在：${input.scenarioKey}@${input.version}`);
  }
  const { rows } = await queryDb<ScenarioVersionRow>(
    `UPDATE kernel_scenario_versions
     SET status = 'approved', approved_by = $3, approved_at = NOW(), updated_at = NOW()
     WHERE scenario_key = $1 AND version = $2
     RETURNING ${COLUMNS}`,
    [input.scenarioKey, input.version, input.actorId],
  );
  // 首次批准的声明式场景还没有当前版本：批准即落指针，否则场景永远无法被启动。
  // 已有当前版本时不改指针（新版本通过灰度逐步放量，避免批准即全量）。
  const current = await queryDb(
    `SELECT 1 FROM kernel_scenario_versions
      WHERE scenario_key = $1 AND is_current = TRUE LIMIT 1`,
    [input.scenarioKey],
  );
  if (current.rows.length === 0) {
    const promoted = await queryDb<ScenarioVersionRow>(
      `UPDATE kernel_scenario_versions
       SET is_current = TRUE, updated_at = NOW()
       WHERE scenario_key = $1 AND version = $2
       RETURNING ${COLUMNS}`,
      [input.scenarioKey, input.version],
    );
    return promoted.rows[0] ?? rows[0];
  }
  return rows[0];
}

export async function setVersionEnabled(input: {
  scenarioKey: string;
  version: string;
  enabled: boolean;
}): Promise<ScenarioVersionRow> {
  const { rows } = await queryDb<ScenarioVersionRow>(
    `UPDATE kernel_scenario_versions
     SET enabled = $3, updated_at = NOW()
     WHERE scenario_key = $1 AND version = $2
     RETURNING ${COLUMNS}`,
    [input.scenarioKey, input.version, input.enabled],
  );
  if (!rows[0]) {
    throw new KernelError('SCENARIO_NOT_ADMITTED', `版本不存在：${input.scenarioKey}@${input.version}`);
  }
  return rows[0];
}

/**
 * 调整灰度比例（逐步放量的唯一写入口）。
 *
 * - percent > 0：进入 / 继续 running，并记录首次放量时间；
 * - percent = 0：回到 idle（等价于停止放量，但不写“回滚”语义）。
 * 当前稳定版本不能做灰度目标；暂停中的版本可以继续改比例（恢复后按新比例放量）。
 */
export async function setGrayPercent(input: {
  scenarioKey: string;
  version: string;
  percent: number;
}): Promise<ScenarioVersionRow> {
  if (!Number.isInteger(input.percent) || input.percent < 0 || input.percent > 100) {
    throw new KernelError('MANIFEST_INVALID', '灰度比例必须是 0-100 的整数');
  }
  const target = await loadRow(input.scenarioKey, input.version);
  if (!target) {
    throw new KernelError('SCENARIO_NOT_ADMITTED', `版本不存在：${input.scenarioKey}@${input.version}`);
  }
  if (target.status !== 'approved') {
    throw new KernelError('SCENARIO_VERSION_NOT_APPROVED', `灰度目标版本未批准：${input.version}`, {
      details: { scenarioKey: input.scenarioKey, version: input.version, status: target.status },
    });
  }
  if (target.is_current) {
    throw new KernelError('MANIFEST_INVALID', '当前稳定版本不需要灰度放量', {
      details: { scenarioKey: input.scenarioKey, version: input.version },
    });
  }
  const grayStatus = input.percent > 0 ? 'running' : 'idle';
  const { rows } = await queryDb<ScenarioVersionRow>(
    `UPDATE kernel_scenario_versions
     SET gray_percent = $3,
         gray_status = $4,
         -- 新一轮放量（此前不是 running）重置观测起点，避免把上一轮实例算进本轮成功率
         gray_started_at = CASE
           WHEN $3 > 0 AND gray_status <> 'running' THEN NOW()
           WHEN $3 > 0 THEN COALESCE(gray_started_at, NOW())
           ELSE gray_started_at END,
         gray_paused_at = CASE WHEN $3 > 0 THEN NULL ELSE gray_paused_at END,
         gray_pause_reason = CASE WHEN $3 > 0 THEN NULL ELSE gray_pause_reason END,
         updated_at = NOW()
     WHERE scenario_key = $1 AND version = $2
     RETURNING ${COLUMNS}`,
    [input.scenarioKey, input.version, input.percent, grayStatus],
  );
  if (!rows[0]) {
    throw new KernelError('SCENARIO_NOT_ADMITTED', `版本不存在：${input.scenarioKey}@${input.version}`);
  }
  return rows[0];
}

/** 暂停灰度：流量立刻切回稳定版本，比例保留，便于原比例恢复 */
export async function pauseGrayVersion(input: {
  scenarioKey: string;
  version: string;
  reason: string;
}): Promise<ScenarioVersionRow> {
  const { rows } = await queryDb<ScenarioVersionRow>(
    `UPDATE kernel_scenario_versions
     SET gray_status = 'paused', gray_paused_at = NOW(), gray_pause_reason = $3, updated_at = NOW()
     WHERE scenario_key = $1 AND version = $2 AND gray_status = 'running'
     RETURNING ${COLUMNS}`,
    [input.scenarioKey, input.version, input.reason],
  );
  if (!rows[0]) {
    throw new KernelError('STATE_INVALID', '只有 running 状态的灰度可以暂停', {
      details: { scenarioKey: input.scenarioKey, version: input.version },
    });
  }
  return rows[0];
}

/** 恢复灰度：沿用暂停前的比例；pause 原因清空 */
export async function resumeGrayVersion(input: {
  scenarioKey: string;
  version: string;
}): Promise<ScenarioVersionRow> {
  const { rows } = await queryDb<ScenarioVersionRow>(
    `UPDATE kernel_scenario_versions
     SET gray_status = 'running', gray_paused_at = NULL, gray_pause_reason = NULL, updated_at = NOW()
     WHERE scenario_key = $1 AND version = $2 AND gray_status = 'paused'
     RETURNING ${COLUMNS}`,
    [input.scenarioKey, input.version],
  );
  if (!rows[0]) {
    throw new KernelError('STATE_INVALID', '只有 paused 状态的灰度可以恢复', {
      details: { scenarioKey: input.scenarioKey, version: input.version },
    });
  }
  return rows[0];
}

/** 一键回滚灰度：比例归零、状态 rolled_back，之后不再分流到该版本 */
export async function rollbackGrayVersion(input: {
  scenarioKey: string;
  version: string;
  reason: string;
}): Promise<ScenarioVersionRow> {
  const { rows } = await queryDb<ScenarioVersionRow>(
    `UPDATE kernel_scenario_versions
     SET gray_status = 'rolled_back', gray_percent = 0,
         gray_paused_at = NOW(), gray_pause_reason = $3, updated_at = NOW()
     WHERE scenario_key = $1 AND version = $2 AND is_current = FALSE
     RETURNING ${COLUMNS}`,
    [input.scenarioKey, input.version, input.reason],
  );
  if (!rows[0]) {
    throw new KernelError('STATE_INVALID', '灰度回滚目标不存在或本身就是稳定版本', {
      details: { scenarioKey: input.scenarioKey, version: input.version },
    });
  }
  return rows[0];
}

export interface GrayPolicy {
  scenario_key: string;
  min_samples: number;
  max_error_rate: number;
  max_p95_latency_ms: number;
  auto_pause: boolean;
  updated_by: string | null;
  updated_at: Date | string | null;
}

export const DEFAULT_GRAY_POLICY = {
  min_samples: 20,
  max_error_rate: 0.2,
  max_p95_latency_ms: 5000,
  auto_pause: true,
};

export async function getGrayPolicy(scenarioKey: string): Promise<GrayPolicy> {
  const { rows } = await queryDb<GrayPolicy>(
    `SELECT scenario_key, min_samples, max_error_rate, max_p95_latency_ms, auto_pause,
            updated_by, updated_at
     FROM kernel_scenario_gray_policies WHERE scenario_key = $1 LIMIT 1`,
    [scenarioKey],
  );
  if (rows[0]) {
    return { ...rows[0], max_error_rate: Number(rows[0].max_error_rate) };
  }
  return {
    scenario_key: scenarioKey,
    ...DEFAULT_GRAY_POLICY,
    updated_by: null,
    updated_at: null,
  };
}

export async function updateGrayPolicy(input: {
  scenarioKey: string;
  minSamples?: number;
  maxErrorRate?: number;
  maxP95LatencyMs?: number;
  autoPause?: boolean;
  actorId: string;
}): Promise<GrayPolicy> {
  const current = await getGrayPolicy(input.scenarioKey);
  const minSamples = input.minSamples ?? current.min_samples;
  const maxErrorRate = input.maxErrorRate ?? current.max_error_rate;
  const maxP95 = input.maxP95LatencyMs ?? current.max_p95_latency_ms;
  const autoPause = input.autoPause ?? current.auto_pause;
  if (!Number.isInteger(minSamples) || minSamples < 1) {
    throw new KernelError('MANIFEST_INVALID', 'min_samples 必须是正整数');
  }
  if (!Number.isFinite(maxErrorRate) || maxErrorRate < 0 || maxErrorRate > 1) {
    throw new KernelError('MANIFEST_INVALID', 'max_error_rate 必须在 0-1 之间');
  }
  if (!Number.isInteger(maxP95) || maxP95 < 1) {
    throw new KernelError('MANIFEST_INVALID', 'max_p95_latency_ms 必须是正整数');
  }
  const { rows } = await queryDb<GrayPolicy>(
    `INSERT INTO kernel_scenario_gray_policies
       (scenario_key, min_samples, max_error_rate, max_p95_latency_ms, auto_pause, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,NOW())
     ON CONFLICT (scenario_key) DO UPDATE
       SET min_samples = EXCLUDED.min_samples,
           max_error_rate = EXCLUDED.max_error_rate,
           max_p95_latency_ms = EXCLUDED.max_p95_latency_ms,
           auto_pause = EXCLUDED.auto_pause,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()
     RETURNING scenario_key, min_samples, max_error_rate, max_p95_latency_ms, auto_pause, updated_by, updated_at`,
    [input.scenarioKey, minSamples, maxErrorRate, maxP95, autoPause, input.actorId],
  );
  return { ...rows[0], max_error_rate: Number(rows[0].max_error_rate) };
}

export async function recordGrayEvent(input: {
  tenantId: string;
  scenarioKey: string;
  version: string;
  action: 'ramp' | 'pause' | 'resume' | 'rollback' | 'auto_pause';
  percent?: number | null;
  actorId?: string | null;
  reason?: string | null;
  metrics?: Record<string, unknown> | null;
}): Promise<void> {
  await queryDb(
    `INSERT INTO kernel_scenario_gray_events
       (id, tenant_id, scenario_key, version, action, percent, actor_id, reason, metrics)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
    [
      `kge_${createHash('sha256')
        .update(`${input.scenarioKey}|${input.version}|${input.action}|${Date.now()}|${Math.random()}`)
        .digest('hex')
        .slice(0, 22)}`,
      input.tenantId,
      input.scenarioKey,
      input.version,
      input.action,
      input.percent ?? null,
      input.actorId ?? null,
      input.reason ?? null,
      input.metrics ? JSON.stringify(input.metrics) : null,
    ],
  );
}

export interface GrayCandidateRow {
  version: string;
  gray_percent: number;
  gray_status: ScenarioVersionRow['gray_status'];
  gray_started_at: Date | string | null;
  gray_paused_at: Date | string | null;
  gray_pause_reason: string | null;
  created_at: Date | string;
}

/** 当前处于灰度中的版本（running / paused 都返回，供指标与状态查询） */
export async function getActiveGrayVersion(scenarioKey: string): Promise<GrayCandidateRow | null> {
  const { rows } = await queryDb<GrayCandidateRow>(
    `SELECT version, gray_percent, gray_status, gray_started_at, gray_paused_at,
            gray_pause_reason, created_at
     FROM kernel_scenario_versions
     WHERE scenario_key = $1 AND is_current = FALSE AND gray_status IN ('running','paused')
     ORDER BY created_at DESC LIMIT 1`,
    [scenarioKey],
  );
  return rows[0] ?? null;
}

/** 单场景版本回滚：把当前指针切到目标已批准版本 */
export async function rollbackVersion(input: {
  scenarioKey: string;
  version: string;
  actorId: string;
}): Promise<ScenarioVersionRow> {
  const target = await loadRow(input.scenarioKey, input.version);
  if (!target) {
    throw new KernelError('SCENARIO_NOT_ADMITTED', `目标版本不存在：${input.scenarioKey}@${input.version}`);
  }
  if (target.status !== 'approved' || !target.enabled) {
    throw new KernelError('SCENARIO_VERSION_NOT_APPROVED', `目标版本未批准或已停用：${input.version}`, {
      details: { scenarioKey: input.scenarioKey, version: input.version, status: target.status, enabled: target.enabled },
    });
  }
  await queryDb(
    `UPDATE kernel_scenario_versions SET is_current = FALSE, updated_at = NOW()
     WHERE scenario_key = $1 AND is_current = TRUE`,
    [input.scenarioKey],
  );
  const { rows } = await queryDb<ScenarioVersionRow>(
    `UPDATE kernel_scenario_versions
     SET is_current = TRUE, updated_at = NOW()
     WHERE scenario_key = $1 AND version = $2
     RETURNING ${COLUMNS}`,
    [input.scenarioKey, input.version],
  );
  await queryDb(
    `UPDATE kernel_scenario_versions SET approved_by = $3, approved_at = NOW()
     WHERE scenario_key = $1 AND version = $2`,
    [input.scenarioKey, input.version, input.actorId],
  );
  return rows[0];
}

export async function recordScenarioAdmissionError(input: {
  scenarioKey: string;
  version: string;
  manifest: ScenarioManifest;
  error: string;
}): Promise<void> {
  try {
    await queryDb(
      `INSERT INTO kernel_scenario_registry
         (scenario_key, version, kernel_api, primary_shape, manifest, status, enabled, last_error, updated_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,'rejected',FALSE,$6,NOW())
       ON CONFLICT (scenario_key) DO UPDATE
         SET version = EXCLUDED.version, manifest = EXCLUDED.manifest,
             status = 'rejected', last_error = EXCLUDED.last_error, updated_at = NOW()`,
      [
        input.scenarioKey,
        input.version,
        input.manifest?.kernel_api ?? '*',
        input.manifest?.primary_shape ?? 'A',
        JSON.stringify(input.manifest ?? {}),
        input.error,
      ],
    );
  } catch {
    // 记录失败不覆盖原始错误
  }
}

/** 平台级启停（作用于目录本身，所有租户共享） */
export async function setScenarioPlatformEnabled(
  scenarioKey: string,
  enabled: boolean,
): Promise<void> {
  await queryDb(
    `UPDATE kernel_scenario_registry SET enabled = $2, updated_at = NOW() WHERE scenario_key = $1`,
    [scenarioKey, enabled],
  );
  await queryDb(
    `UPDATE kernel_scenario_versions SET enabled = $2, updated_at = NOW()
     WHERE scenario_key = $1 AND is_current = TRUE`,
    [scenarioKey, enabled],
  );
}
