import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { KernelError } from '../errors';
import { filterOutput } from '../security';
import { newId, sha256, stableStringify } from '../util';
import { shouldEnqueueAnnotation } from './pure';
import {
  ANNOTATION_STATUSES,
  BADCASE_ROOT_CAUSES,
  BADCASE_STATUSES,
  EVAL_SEVERITIES,
  FEEDBACK_KINDS,
  FEEDBACK_STATUSES,
  type AnnotationPriority,
  type AnnotationStatus,
  type AnnotationTaskRecord,
  type BadcaseRecord,
  type BadcaseRootCause,
  type BadcaseStatus,
  type EvalSeverity,
  type FeedbackInput,
  type FeedbackKind,
  type FeedbackRecord,
  type FeedbackStatus,
} from './types';

const SNAPSHOT_TTL_DAYS = 90;
const GENESIS_HASH = sha256('kernel-feedback-genesis');

type Row = Record<string, unknown>;

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function mapFeedback(row: Row): FeedbackRecord {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    user_id: nullableString(row.user_id),
    kind: String(row.kind) as FeedbackKind,
    rating: nullableString(row.rating),
    target_type: String(row.target_type),
    target_id: String(row.target_id),
    session_id: nullableString(row.session_id),
    message_id: nullableString(row.message_id),
    instance_id: nullableString(row.instance_id),
    run_id: nullableString(row.run_id),
    scenario_key: nullableString(row.scenario_key),
    agent_id: nullableString(row.agent_id),
    model: nullableString(row.model),
    prompt_version: nullableString(row.prompt_version),
    reason_code: nullableString(row.reason_code),
    comment: nullableString(row.comment),
    citation_ref: nullableString(row.citation_ref),
    payload: (row.payload ?? {}) as Record<string, unknown>,
    input_hash: nullableString(row.input_hash),
    output_hash: nullableString(row.output_hash),
    snapshot_ref: nullableString(row.snapshot_ref),
    sensitivity: String(row.sensitivity ?? 'internal'),
    status: String(row.status) as FeedbackStatus,
    anchored_at: isoOrNull(row.anchored_at),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    withdrawn_at: isoOrNull(row.withdrawn_at),
  };
}

function mapAnnotation(row: Row): AnnotationTaskRecord {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    feedback_id: nullableString(row.feedback_id),
    eval_case_id: nullableString(row.eval_case_id),
    badcase_id: nullableString(row.badcase_id),
    status: String(row.status) as AnnotationStatus,
    priority: String(row.priority) as AnnotationPriority,
    assignee: nullableString(row.assignee),
    labels: Array.isArray(row.labels) ? (row.labels as string[]) : [],
    root_cause: nullableString(row.root_cause),
    note: nullableString(row.note),
    review_status: String(row.review_status ?? 'none'),
    reviewer_id: nullableString(row.reviewer_id),
    review_note: nullableString(row.review_note),
    deadline_at: isoOrNull(row.deadline_at),
    claimed_at: isoOrNull(row.claimed_at),
    labeled_at: isoOrNull(row.labeled_at),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

function mapBadcase(row: Row): BadcaseRecord {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    source: String(row.source),
    source_ref: nullableString(row.source_ref),
    target_type: String(row.target_type),
    target_key: String(row.target_key),
    target_version: nullableString(row.target_version),
    severity: String(row.severity) as EvalSeverity,
    root_cause: (nullableString(row.root_cause) as BadcaseRootCause | null) ?? null,
    status: String(row.status) as BadcaseStatus,
    owner: nullableString(row.owner),
    linked_eval_case_id: nullableString(row.linked_eval_case_id),
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    summary: nullableString(row.summary),
    created_by: nullableString(row.created_by),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    closed_at: isoOrNull(row.closed_at),
  };
}

/** 内容最小化：高危内容直接拒绝；PII 按掩码落库 */
function filterFeedbackText(tenantId: string, text: string | null | undefined): string | null {
  if (!text) return null;
  const result = filterOutput(text, { tenantId, blockOnHigh: true, maxChars: 8000 });
  if (result.blocked) {
    throw new KernelError('QUALITY_FEEDBACK_INVALID', '反馈内容包含敏感凭据，拒绝入库');
  }
  return result.text;
}

export async function createFeedback(input: {
  tenantId: string;
  userId?: string | null;
  feedback: FeedbackInput;
}): Promise<{ feedback: FeedbackRecord; annotationTaskId: string | null }> {
  const fb = input.feedback;
  if (!(FEEDBACK_KINDS as readonly string[]).includes(fb.kind)) {
    throw new KernelError('QUALITY_FEEDBACK_INVALID', `kind 不合法：${String(fb.kind)}`);
  }
  if (fb.kind === 'rating' && fb.rating !== 'up' && fb.rating !== 'down') {
    throw new KernelError('QUALITY_FEEDBACK_INVALID', 'rating 反馈必须带 up/down');
  }
  if (!fb.target_type || !fb.target_id) {
    throw new KernelError('QUALITY_FEEDBACK_INVALID', 'target_type / target_id 必填');
  }

  const comment = filterFeedbackText(input.tenantId, fb.comment);
  let snapshotRef: string | null = null;
  if (fb.input_text || fb.output_text) {
    const snapshotId = newId('kfs');
    await queryDb(
      `INSERT INTO kernel_feedback_snapshots
         (id, tenant_id, feedback_id, input_text, output_text, context, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,NOW() + ($7 || ' days')::interval)`,
      [
        snapshotId,
        input.tenantId,
        '',
        fb.input_text ?? null,
        fb.output_text ?? null,
        JSON.stringify(fb.snapshot ?? {}),
        String(SNAPSHOT_TTL_DAYS),
      ],
    );
    snapshotRef = snapshotId;
  }

  const id = newId('kfb');
  const { rows } = await queryDb<Row>(
    `INSERT INTO kernel_feedback
       (id, tenant_id, user_id, kind, rating, target_type, target_id, session_id, message_id,
        instance_id, run_id, scenario_key, agent_id, model, prompt_version, reason_code, comment,
        citation_ref, payload, input_hash, output_hash, snapshot_ref, sensitivity)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20,$21,$22,$23)
     ON CONFLICT (tenant_id, user_id, target_type, target_id, kind) WHERE withdrawn_at IS NULL
     DO UPDATE SET
       rating = EXCLUDED.rating,
       comment = EXCLUDED.comment,
       reason_code = EXCLUDED.reason_code,
       citation_ref = EXCLUDED.citation_ref,
       payload = EXCLUDED.payload,
       status = 'open',
       updated_at = NOW()
     RETURNING *`,
    [
      id,
      input.tenantId,
      input.userId ?? null,
      fb.kind,
      fb.rating ?? null,
      fb.target_type,
      fb.target_id,
      fb.session_id ?? null,
      fb.message_id ?? null,
      fb.instance_id ?? null,
      fb.run_id ?? null,
      fb.scenario_key ?? null,
      fb.agent_id ?? null,
      fb.model ?? null,
      fb.prompt_version ?? null,
      fb.reason_code ?? null,
      comment,
      fb.citation_ref ?? null,
      JSON.stringify(fb.metadata ?? {}),
      fb.input_hash ?? null,
      fb.output_hash ?? null,
      snapshotRef,
      'internal',
    ],
  );
  const record = mapFeedback(rows[0]);

  // 隔离原文表回填 feedback_id（快照先插入，避免长事务）
  if (snapshotRef) {
    await queryDb(`UPDATE kernel_feedback_snapshots SET feedback_id = $1 WHERE id = $2`, [record.id, snapshotRef]);
  }

  let annotationTaskId: string | null = null;
  if (shouldEnqueueAnnotation(record.kind, record.rating, record.id)) {
    const priority =
      record.kind === 'rating' ? (record.rating === 'down' ? 'high' : 'low') : 'normal';
    const task = await queryDb<{ id: string }>(
      `INSERT INTO kernel_annotation_tasks
         (id, tenant_id, feedback_id, priority, root_cause)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [newId('kat'), input.tenantId, record.id, priority, null],
    );
    annotationTaskId = task.rows[0]?.id ?? null;
  }

  return { feedback: record, annotationTaskId };
}

export async function getFeedback(tenantId: string, id: string): Promise<FeedbackRecord | null> {
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_feedback WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [id, tenantId],
  );
  return rows[0] ? mapFeedback(rows[0]) : null;
}

export async function listFeedback(input: {
  tenantId: string;
  status?: string | null;
  kind?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  limit?: number;
}): Promise<FeedbackRecord[]> {
  const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 100), 500));
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_feedback
      WHERE tenant_id = $1
        AND ($2::text IS NULL OR status = $2)
        AND ($3::text IS NULL OR kind = $3)
        AND ($4::text IS NULL OR target_type = $4)
        AND ($5::text IS NULL OR target_id = $5)
      ORDER BY created_at DESC
      LIMIT $6`,
    [
      input.tenantId,
      input.status ?? null,
      input.kind ?? null,
      input.targetType ?? null,
      input.targetId ?? null,
      limit,
    ],
  );
  return rows.map(mapFeedback);
}

export async function withdrawFeedback(input: {
  tenantId: string;
  id: string;
  actorId?: string | null;
  reason?: string | null;
}): Promise<FeedbackRecord> {
  const { rows } = await queryDb<Row>(
    `UPDATE kernel_feedback
        SET withdrawn_at = NOW(), status = 'ignored', updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2 AND withdrawn_at IS NULL
      RETURNING *`,
    [input.id, input.tenantId],
  );
  if (!rows[0]) {
    const existing = await getFeedback(input.tenantId, input.id);
    if (!existing) {
      throw new KernelError('QUALITY_FEEDBACK_NOT_FOUND', `反馈不存在：${input.id}`);
    }
    return existing;
  }
  try {
    await createAuditApi({ scenarioKey: 'kernel.quality', tenantId: input.tenantId }).append({
      category: 'state_changed',
      action: 'quality.feedback.withdrawn',
      actor: input.actorId ? { id: input.actorId, role: 'admin' } : null,
      resourceType: 'kernel_feedback',
      resourceId: input.id,
      payload: { reason: input.reason ?? null },
    });
  } catch (err) {
    console.warn('[kernel/quality] feedback audit failed:', err instanceof Error ? err.message : err);
  }
  return mapFeedback(rows[0]);
}

export async function updateFeedbackStatus(input: {
  tenantId: string;
  id: string;
  status: unknown;
  actorId?: string | null;
}): Promise<FeedbackRecord> {
  if (!(FEEDBACK_STATUSES as readonly string[]).includes(String(input.status))) {
    throw new KernelError('QUALITY_FEEDBACK_INVALID', `status 不合法：${String(input.status)}`);
  }
  const { rows } = await queryDb<Row>(
    `UPDATE kernel_feedback SET status = $3, updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2 AND withdrawn_at IS NULL
      RETURNING *`,
    [input.id, input.tenantId, input.status],
  );
  if (!rows[0]) throw new KernelError('QUALITY_FEEDBACK_NOT_FOUND', `反馈不存在：${input.id}`);
  return mapFeedback(rows[0]);
}

// ========== 反馈批量锚定 ==========

interface AnchorRow {
  id: string;
  from_id: string;
  to_id: string;
  from_at: Date | string;
  to_at: Date | string;
  feedback_ids: string[];
  item_count: number;
  head_hash: string;
  anchored_at: Date | string;
}

function feedbackDigest(row: {
  id: string;
  kind: string;
  target_type: string;
  target_id: string;
  created_at: string;
  comment: string | null;
}): string {
  return sha256(
    stableStringify({
      id: row.id,
      kind: row.kind,
      target_type: row.target_type,
      target_id: row.target_id,
      created_at: row.created_at,
      comment_hash: row.comment ? sha256(row.comment) : null,
    }),
  );
}

/** 把未锚定的反馈按批写进 kernel_feedback_anchors，并往主链写一条锚定记录 */
export async function anchorPendingFeedback(input: {
  tenantId: string;
  limit?: number;
  actorId?: string | null;
}): Promise<{ anchored: number; anchorId: string | null; headHash: string | null }> {
  const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 200), 1000));
  const claimed = await queryDb<Row>(
    `UPDATE kernel_feedback
        SET anchored_at = NOW()
      WHERE id IN (
        SELECT id FROM kernel_feedback
         WHERE tenant_id = $1 AND anchored_at IS NULL
         ORDER BY created_at ASC, id ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED
      )
      RETURNING id, kind, target_type, target_id, created_at, comment`,
    [input.tenantId, limit],
  );
  if (claimed.rows.length === 0) {
    return { anchored: 0, anchorId: null, headHash: null };
  }
  const rows = claimed.rows
    .map((row) => ({
      id: String(row.id),
      kind: String(row.kind),
      target_type: String(row.target_type),
      target_id: String(row.target_id),
      created_at: iso(row.created_at),
      comment: nullableString(row.comment),
    }))
    .sort((a, b) => (a.created_at === b.created_at ? a.id.localeCompare(b.id) : a.created_at.localeCompare(b.created_at)));

  const last = await queryDb<{ head_hash: string }>(
    `SELECT head_hash FROM kernel_feedback_anchors
      WHERE tenant_id = $1 ORDER BY anchored_at DESC, id DESC LIMIT 1`,
    [input.tenantId],
  );
  let head = last.rows[0]?.head_hash ?? GENESIS_HASH;
  for (const row of rows) {
    head = sha256(head + feedbackDigest(row));
  }

  const anchorId = newId('kfa');
  await queryDb(
    `INSERT INTO kernel_feedback_anchors
       (id, tenant_id, from_id, to_id, from_at, to_at, feedback_ids, item_count, head_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9)`,
    [
      anchorId,
      input.tenantId,
      rows[0].id,
      rows[rows.length - 1].id,
      rows[0].created_at,
      rows[rows.length - 1].created_at,
      JSON.stringify(rows.map((row) => row.id)),
      rows.length,
      head,
    ],
  );

  try {
    await createAuditApi({ scenarioKey: 'kernel.quality', tenantId: input.tenantId }).append({
      category: 'decision',
      action: 'data.feedback_anchored',
      actor: input.actorId ? { id: input.actorId, role: 'admin' } : null,
      resourceType: 'kernel_feedback_anchor',
      resourceId: anchorId,
      payload: {
        from_id: rows[0].id,
        to_id: rows[rows.length - 1].id,
        item_count: rows.length,
        head_hash: head,
      },
    });
  } catch (err) {
    console.warn('[kernel/quality] feedback anchor audit failed:', err instanceof Error ? err.message : err);
  }

  return { anchored: rows.length, anchorId, headHash: head };
}

export interface FeedbackAnchorVerifyResult {
  ok: boolean;
  checked: number;
  brokenAt?: string;
}

/** 逐锚点重算哈希链；篡改任何一条反馈都会在这里暴露 */
export async function verifyTenantFeedbackChain(
  tenantId: string,
  opts: { limit?: number } = {},
): Promise<FeedbackAnchorVerifyResult> {
  const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? 1000), 5000));
  const { rows } = await queryDb<AnchorRow>(
    `SELECT * FROM kernel_feedback_anchors
      WHERE tenant_id = $1 ORDER BY anchored_at ASC, id ASC LIMIT $2`,
    [tenantId, limit],
  );
  let head = GENESIS_HASH;
  let checked = 0;
  for (const anchor of rows) {
    const ids = Array.isArray(anchor.feedback_ids) ? anchor.feedback_ids.map(String) : [];
    const feedback = await queryDb<Row>(
      `SELECT id, kind, target_type, target_id, created_at, comment
         FROM kernel_feedback
        WHERE tenant_id = $1 AND id = ANY($2::text[])`,
      [tenantId, ids],
    );
    const digestRows = feedback.rows
      .map((row) => ({
        id: String(row.id),
        kind: String(row.kind),
        target_type: String(row.target_type),
        target_id: String(row.target_id),
        created_at: iso(row.created_at),
        comment: nullableString(row.comment),
      }))
      .sort((a, b) => (a.created_at === b.created_at ? a.id.localeCompare(b.id) : a.created_at.localeCompare(b.created_at)));
    for (const row of digestRows) {
      head = sha256(head + feedbackDigest(row));
    }
    checked += 1;
    if (head !== anchor.head_hash || digestRows.length !== Number(anchor.item_count)) {
      return { ok: false, checked, brokenAt: anchor.id };
    }
  }
  return { ok: true, checked };
}

// ========== 标注队列 ==========

export async function listAnnotationTasks(input: {
  tenantId: string;
  status?: string | null;
  limit?: number;
}): Promise<AnnotationTaskRecord[]> {
  const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 100), 500));
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_annotation_tasks
      WHERE tenant_id = $1 AND ($2::text IS NULL OR status = $2)
      ORDER BY
        CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
        created_at ASC
      LIMIT $3`,
    [input.tenantId, input.status ?? null, limit],
  );
  return rows.map(mapAnnotation);
}

export async function claimAnnotationTask(input: {
  tenantId: string;
  id: string;
  assignee: string;
}): Promise<AnnotationTaskRecord> {
  const { rows } = await queryDb<Row>(
    `UPDATE kernel_annotation_tasks
        SET status = 'claimed', assignee = $3, claimed_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2 AND status = 'pending'
      RETURNING *`,
    [input.id, input.tenantId, input.assignee],
  );
  if (!rows[0]) {
    throw new KernelError('QUALITY_ANNOTATION_STATE_INVALID', '任务不存在或已被领取');
  }
  return mapAnnotation(rows[0]);
}

export async function labelAnnotationTask(input: {
  tenantId: string;
  id: string;
  actorId: string;
  labels: unknown;
  rootCause?: unknown;
  note?: string | null;
  reviewerId?: string | null;
}): Promise<AnnotationTaskRecord> {
  const labels = Array.isArray(input.labels) ? input.labels.map(String).filter(Boolean).slice(0, 20) : [];
  if (labels.length === 0) {
    throw new KernelError('QUALITY_FEEDBACK_INVALID', 'labels 至少一项');
  }
  const rootCause =
    input.rootCause === undefined || input.rootCause === null
      ? null
      : String(input.rootCause);
  if (rootCause && !(BADCASE_ROOT_CAUSES as readonly string[]).includes(rootCause)) {
    throw new KernelError('QUALITY_FEEDBACK_INVALID', `root_cause 不合法：${rootCause}`);
  }
  if (input.reviewerId && input.reviewerId === input.actorId) {
    throw new KernelError('QUALITY_ANNOTATION_STATE_INVALID', '复核人不能与标注人相同');
  }
  const { rows } = await queryDb<Row>(
    `UPDATE kernel_annotation_tasks
        SET status = 'labeled',
            assignee = COALESCE(assignee, $3),
            labels = $4::jsonb,
            root_cause = $5,
            note = $6,
            review_status = CASE WHEN $7::text IS NULL THEN 'none' ELSE 'pending' END,
            reviewer_id = $7,
            labeled_at = NOW(),
            updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2 AND status IN ('pending','claimed','conflicted')
      RETURNING *`,
    [input.id, input.tenantId, input.actorId, JSON.stringify(labels), rootCause, input.note ?? null, input.reviewerId ?? null],
  );
  if (!rows[0]) {
    throw new KernelError('QUALITY_ANNOTATION_STATE_INVALID', '任务不存在或当前状态不允许标注');
  }
  const record = mapAnnotation(rows[0]);
  try {
    await createAuditApi({ scenarioKey: 'kernel.quality', tenantId: input.tenantId }).append({
      category: 'decision',
      action: 'quality.annotation.labeled',
      actor: { id: input.actorId, role: 'admin' },
      resourceType: 'kernel_annotation_task',
      resourceId: input.id,
      payload: { labels, root_cause: rootCause, feedback_id: record.feedback_id },
    });
  } catch (err) {
    console.warn('[kernel/quality] annotation audit failed:', err instanceof Error ? err.message : err);
  }
  return record;
}

export async function skipAnnotationTask(input: {
  tenantId: string;
  id: string;
}): Promise<AnnotationTaskRecord> {
  const { rows } = await queryDb<Row>(
    `UPDATE kernel_annotation_tasks
        SET status = 'skipped', updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2 AND status IN ('pending','claimed')
      RETURNING *`,
    [input.id, input.tenantId],
  );
  if (!rows[0]) {
    throw new KernelError('QUALITY_ANNOTATION_STATE_INVALID', '任务不存在或当前状态不允许跳过');
  }
  return mapAnnotation(rows[0]);
}

// ========== badcase ==========

const BADCASE_TRANSITIONS: Record<BadcaseStatus, BadcaseStatus[]> = {
  open: ['triaged', 'wontfix'],
  triaged: ['fixing', 'wontfix'],
  fixing: ['fixed', 'wontfix'],
  fixed: [],
  wontfix: [],
};

export async function createBadcase(input: {
  tenantId: string;
  source: string;
  sourceRef?: string | null;
  targetType: string;
  targetKey: string;
  targetVersion?: string | null;
  severity?: unknown;
  rootCause?: unknown;
  summary?: string | null;
  owner?: string | null;
  linkedEvalCaseId?: string | null;
  tags?: string[];
  createdBy?: string | null;
}): Promise<BadcaseRecord> {
  const severity = (EVAL_SEVERITIES as readonly string[]).includes(String(input.severity ?? 'normal'))
    ? (String(input.severity ?? 'normal') as EvalSeverity)
    : 'normal';
  const rootCause =
    input.rootCause === undefined || input.rootCause === null ? null : String(input.rootCause);
  if (rootCause && !(BADCASE_ROOT_CAUSES as readonly string[]).includes(rootCause)) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', `root_cause 不合法：${rootCause}`);
  }
  const summary = filterFeedbackText(input.tenantId, input.summary ?? null);
  const { rows } = await queryDb<Row>(
    `INSERT INTO kernel_badcases
       (id, tenant_id, source, source_ref, target_type, target_key, target_version, severity,
        root_cause, summary, owner, linked_eval_case_id, tags, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     RETURNING *`,
    [
      newId('kbc'),
      input.tenantId,
      input.source,
      input.sourceRef ?? null,
      input.targetType,
      input.targetKey,
      input.targetVersion ?? null,
      severity,
      rootCause,
      summary,
      input.owner ?? null,
      input.linkedEvalCaseId ?? null,
      input.tags ?? [],
      input.createdBy ?? null,
    ],
  );
  return mapBadcase(rows[0]);
}

export async function listBadcases(input: {
  tenantId: string;
  status?: string | null;
  severity?: string | null;
  limit?: number;
}): Promise<BadcaseRecord[]> {
  const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 100), 500));
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_badcases
      WHERE tenant_id = $1
        AND ($2::text IS NULL OR status = $2)
        AND ($3::text IS NULL OR severity = $3)
      ORDER BY
        CASE severity WHEN 'blocker' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
        created_at DESC
      LIMIT $4`,
    [input.tenantId, input.status ?? null, input.severity ?? null, limit],
  );
  return rows.map(mapBadcase);
}

export async function updateBadcase(input: {
  tenantId: string;
  id: string;
  status?: unknown;
  rootCause?: unknown;
  owner?: string | null;
  severity?: unknown;
  summary?: string | null;
  actorId?: string | null;
}): Promise<BadcaseRecord> {
  const { rows: current } = await queryDb<Row>(
    `SELECT * FROM kernel_badcases WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [input.id, input.tenantId],
  );
  if (!current[0]) {
    throw new KernelError('QUALITY_BADCASE_NOT_FOUND', `badcase 不存在：${input.id}`);
  }
  const existing = mapBadcase(current[0]);
  let nextStatus = existing.status;
  if (input.status !== undefined) {
    const status = String(input.status) as BadcaseStatus;
    if (!(BADCASE_STATUSES as readonly string[]).includes(status)) {
      throw new KernelError('QUALITY_EVAL_CASE_INVALID', `status 不合法：${status}`);
    }
    if (status !== existing.status && !BADCASE_TRANSITIONS[existing.status].includes(status)) {
      throw new KernelError(
        'QUALITY_ANNOTATION_STATE_INVALID',
        `badcase 状态不能从 ${existing.status} 变为 ${status}`,
      );
    }
    nextStatus = status;
  }
  const rootCause =
    input.rootCause === undefined || input.rootCause === null ? existing.root_cause : String(input.rootCause);
  if (rootCause && !(BADCASE_ROOT_CAUSES as readonly string[]).includes(rootCause)) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', `root_cause 不合法：${rootCause}`);
  }
  const severity =
    input.severity === undefined
      ? existing.severity
      : (String(input.severity) as EvalSeverity);
  if (!(EVAL_SEVERITIES as readonly string[]).includes(severity)) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', `severity 不合法：${severity}`);
  }
  const summary =
    input.summary === undefined ? existing.summary : filterFeedbackText(input.tenantId, input.summary);
  const { rows } = await queryDb<Row>(
    `UPDATE kernel_badcases
        SET status = $3,
            root_cause = $4,
            severity = $5,
            owner = $6,
            summary = $7,
            closed_at = CASE WHEN $3 IN ('fixed','wontfix') THEN NOW() ELSE NULL END,
            updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2
      RETURNING *`,
    [
      input.id,
      input.tenantId,
      nextStatus,
      rootCause,
      severity,
      input.owner === undefined ? existing.owner : input.owner,
      summary,
    ],
  );
  const record = mapBadcase(rows[0]);
  try {
    await createAuditApi({ scenarioKey: 'kernel.quality', tenantId: input.tenantId }).append({
      category: 'state_changed',
      action: 'quality.badcase.updated',
      actor: input.actorId ? { id: input.actorId, role: 'admin' } : null,
      resourceType: 'kernel_badcase',
      resourceId: input.id,
      payload: {
        from_status: existing.status,
        to_status: record.status,
        root_cause: record.root_cause,
        severity: record.severity,
      },
    });
  } catch (err) {
    console.warn('[kernel/quality] badcase audit failed:', err instanceof Error ? err.message : err);
  }
  return record;
}

export function isAnnotationStatus(value: unknown): value is AnnotationStatus {
  return (ANNOTATION_STATUSES as readonly string[]).includes(String(value));
}
