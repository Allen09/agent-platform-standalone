import { queryDb } from '@/lib/db';
import { startScenario, type KernelActor, type ScenarioPack } from '@/kernel';
import { newId } from '@/kernel/util';
import { ensureKernelBooted } from '@/scenarios/bootstrap';
import { CANVAS_TABLE, buildCanvasPack } from '@/scenarios/canvas';
import { exportCanvasManifest, type CanvasExportIssue } from './canvas-manifest';
import type { GraphData } from './workflow-graph';

export interface CanvasRunResult {
  ok: boolean;
  issues: CanvasExportIssue[];
  runId?: string;
  instanceId?: string;
  state?: string;
  gateDecision?: string;
  manifestChecksum?: string;
  /** 同步执行（外部 agent 调用）时有值 */
  finalOutput?: unknown;
  status?: string;
  errorMessage?: string;
}

export interface CanvasRunActor {
  id: string;
  role: string;
  teamId: string | null;
  tenantId?: string | null;
  email?: string | null;
}

function toKernelActor(actor: CanvasRunActor): KernelActor {
  return {
    id: actor.id,
    role: actor.role as KernelActor['role'],
    teamId: actor.teamId,
    tenantId: actor.tenantId ?? null,
    email: actor.email ?? null,
  };
}

async function loadGraph(workflowId: string): Promise<{ name: string; graph: GraphData } | null> {
  const { rows } = await queryDb<{ name: string; graph_json: GraphData }>(
    `SELECT name, graph_json FROM workflows WHERE id = $1`,
    [workflowId],
  );
  const row = rows[0];
  if (!row) return null;
  return { name: row.name, graph: row.graph_json };
}

/**
 * 导出画布 manifest（并落库）。
 *
 * 保存与运行共用同一段逻辑：运行前重新按「当前图」导出，保证存库的图与
 * manifest 不会漂移；准入校验不过时把具体原因返回给调用方。
 */
export async function ensureCanvasExport(input: {
  workflowId: string;
  name: string;
  graph: GraphData;
}): Promise<{ checksum: string; issues: CanvasExportIssue[]; pack: ScenarioPack | null }> {
  const exp = await exportCanvasManifest(input);
  if (exp.issues.length > 0) {
    await queryDb(
      `UPDATE workflows
          SET manifest_json = $2::jsonb,
              manifest_checksum = $3,
              manifest_error = $4,
              manifest_updated_at = NOW()
        WHERE id = $1`,
      [input.workflowId, JSON.stringify(exp.manifest), exp.checksum, JSON.stringify(exp.issues)],
    );
    return { checksum: exp.checksum, issues: exp.issues, pack: null };
  }

  await queryDb(
    `UPDATE workflows
        SET manifest_json = $2::jsonb,
            manifest_checksum = $3,
            manifest_error = NULL,
            manifest_updated_at = NOW()
      WHERE id = $1`,
    [input.workflowId, JSON.stringify(exp.manifest), exp.checksum],
  );
  return { checksum: exp.checksum, issues: [], pack: buildCanvasPack(exp.manifest, input.graph) };
}

/**
 * 画布执行统一入口：图 → manifest → 内核场景实例。
 *
 * 不再调用旧工作流引擎；运行记录只落 kernel_instances（+ 画布映射表）。
 * detached=true 时立即返回 runId，由前端订阅 SSE 进度。
 */
export async function runCanvasWorkflow(input: {
  workflowId: string;
  graph: GraphData;
  name?: string;
  triggerInput: Record<string, unknown>;
  actor: CanvasRunActor;
  detached: boolean;
}): Promise<CanvasRunResult> {
  const exported = await ensureCanvasExport({
    workflowId: input.workflowId,
    name: input.name ?? input.workflowId,
    graph: input.graph,
  });
  if (!exported.pack) {
    return { ok: false, issues: exported.issues, manifestChecksum: exported.checksum };
  }

  await ensureKernelBooted();
  const kernelActor = toKernelActor(input.actor);
  let settledInstanceId = '';
  const started = await startScenario(exported.pack, kernelActor, input.triggerInput, {
    packOverride: exported.pack,
    detached: input.detached,
    onSettled: async (status, detail) => {
      if (!input.detached || !settledInstanceId) return;
      const mapped = status === 'failed' ? 'failed' : status === 'running' ? 'running' : 'success';
      // 与下方首次 INSERT 存在竞态：这里用 upsert，保证先完成后写入也不会丢终态
      await queryDb(
        `INSERT INTO ${CANVAS_TABLE}
           (id, workflow_id, instance_id, run_id, tenant_id, actor_id, manifest_checksum, status, error_message, finished_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $8 = 'running' THEN NULL ELSE NOW() END)
         ON CONFLICT (instance_id) DO UPDATE
           SET status = EXCLUDED.status,
               error_message = EXCLUDED.error_message,
               finished_at = EXCLUDED.finished_at`,
        [
          newId('crun'),
          input.workflowId,
          settledInstanceId,
          `krun_${settledInstanceId}`,
          input.actor.tenantId ?? input.actor.teamId ?? 't-default',
          input.actor.id,
          exported.checksum,
          mapped,
          detail.error ?? null,
        ],
      ).catch(() => undefined);
    },
  });
  settledInstanceId = started.instanceId;

  const runId = `krun_${started.instanceId}`;
  // 首次登记；若后台已完成并先写入终态，DO NOTHING 保留终态
  await queryDb(
    `INSERT INTO ${CANVAS_TABLE}
       (id, workflow_id, instance_id, run_id, tenant_id, actor_id, manifest_checksum, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'running')
     ON CONFLICT (instance_id) DO NOTHING`,
    [
      newId('crun'),
      input.workflowId,
      started.instanceId,
      runId,
      input.actor.tenantId ?? input.actor.teamId ?? 't-default',
      input.actor.id,
      exported.checksum,
    ],
  );

  if (started.gate?.decision === 'reject') {
    await queryDb(
      `UPDATE ${CANVAS_TABLE}
          SET status = 'rejected', finished_at = NOW(), error_message = $2
        WHERE instance_id = $1`,
      [started.instanceId, started.gate.constraintNote ?? '策略拒绝'],
    );
    return {
      ok: false,
      issues: [],
      runId,
      instanceId: started.instanceId,
      state: started.state,
      gateDecision: 'reject',
      manifestChecksum: exported.checksum,
      status: 'rejected',
      errorMessage: started.gate.constraintNote ?? '场景启动被策略拒绝',
    };
  }

  const syncResult = started.result as Record<string, unknown> | undefined;
  const syncStatus = typeof syncResult?.status === 'string' ? syncResult.status : undefined;
  const finalOutput =
    syncStatus === 'completed'
      ? syncResult?.output
      : syncStatus === 'running'
        ? undefined
        : syncResult?.output;

  return {
    ok: true,
    issues: [],
    runId,
    instanceId: started.instanceId,
    state: started.state,
    gateDecision: started.gate?.decision,
    manifestChecksum: exported.checksum,
    finalOutput,
    status:
      syncStatus === 'failed'
        ? 'failed'
        : syncStatus === 'waiting_approval'
          ? 'waiting_human'
          : syncStatus === 'running'
            ? 'running'
            : 'success',
    errorMessage: typeof syncResult?.error === 'string' ? syncResult.error : undefined,
  };
}

/** 外部/定时入口：按 workflowId 读取当前图后走内核（带 actor 兜底查询） */
export async function loadCanvasWorkflowForRun(workflowId: string): Promise<{
  name: string;
  graph: GraphData;
} | null> {
  return loadGraph(workflowId);
}

/** 从用户表组装内核 actor（定时任务/外部调用没有登录态时使用） */
export async function actorFromUser(
  userId: string | null,
  fallback: { id: string; role: string; teamId?: string | null; tenantId?: string | null },
): Promise<CanvasRunActor> {
  if (userId) {
    const { rows } = await queryDb<{
      id: string;
      role: string;
      team_id: string | null;
      tenant_id: string | null;
      email: string | null;
    }>(
      `SELECT id, role, team_id, tenant_id, email FROM public.users WHERE id = $1 LIMIT 1`,
      [userId],
    );
    const user = rows[0];
    if (user) {
      return {
        id: user.id,
        role: user.role,
        teamId: user.team_id,
        tenantId: user.tenant_id,
        email: user.email,
      };
    }
  }
  return {
    id: fallback.id,
    role: fallback.role,
    teamId: fallback.teamId ?? null,
    tenantId: fallback.tenantId ?? null,
  };
}
