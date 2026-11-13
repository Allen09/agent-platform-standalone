// LLM 调用记账：写入 llm_usage_logs，供成本监控使用
// 服务端专用。记账失败绝不阻断调用（fire-and-forget）。
import { randomUUID } from 'crypto';
import { queryDb, assertTablesExist } from '../db';
import type { LlmUsage, ProviderConfig } from './types';

export type UsageSource = 'chat' | 'workflow' | 'agent_call' | 'test' | 'other';

export interface UsageRecordInput {
  config: ProviderConfig;
  /** 调用方传入的原始模型引用（可能是别名） */
  modelAlias: string;
  source: UsageSource;
  status: 'success' | 'failed';
  stream?: boolean;
  usage?: LlmUsage;
  latencyMs?: number;
  errorType?: string;
  userId?: string;
  teamId?: string;
  agentId?: string;
  runId?: string;
  /** 租户与场景实例：LLM 成本按实例归集 */
  tenantId?: string;
  instanceId?: string;
}

// llm_usage_logs 表由 migrations/002_llm_usage_logs.sql 在部署期创建。
let schemaReady = false;

/** 首次写入前只读校验表是否存在。 */
async function ensureUsageSchema(): Promise<void> {
  if (schemaReady) return;
  await assertTablesExist(["llm_usage_logs"]);
  schemaReady = true;
}

/** 按 models 表单价（每百万 token）计算成本 */
export function computeCost(
  config: ProviderConfig,
  usage: LlmUsage | undefined,
): number {
  if (!usage) return 0;
  const prompt = Number(usage.prompt_tokens || 0);
  const completion = Number(usage.completion_tokens || 0);
  const reasoning = Number(usage.reasoning_tokens || 0);
  const cost =
    (prompt / 1_000_000) * (config.inputPrice || 0) +
    ((completion + reasoning) / 1_000_000) * (config.outputPrice || 0);
  return Number.isFinite(cost) ? Number(cost.toFixed(6)) : 0;
}

/**
 * 记录一次调用。调用方用 `void recordUsage(...)` 触发，异常由内部吞掉。
 */
export async function recordUsage(input: UsageRecordInput): Promise<void> {
  try {
    await ensureUsageSchema();
    const usage = input.usage;
    await queryDb(
      `INSERT INTO llm_usage_logs
        (id, model_name, model_alias, provider, source, stream,
         prompt_tokens, completion_tokens, reasoning_tokens, total_tokens,
         cost, latency_ms, status, error_type, user_id, team_id, agent_id, run_id,
         tenant_id, instance_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
      [
        randomUUID(),
        input.config.modelName,
        input.modelAlias || null,
        input.config.provider || null,
        input.source,
        Boolean(input.stream),
        Number(usage?.prompt_tokens || 0),
        Number(usage?.completion_tokens || 0),
        Number(usage?.reasoning_tokens || 0),
        Number(usage?.total_tokens || 0),
        computeCost(input.config, usage),
        input.latencyMs ?? null,
        input.status,
        input.errorType || null,
        input.userId || null,
        input.teamId || null,
        input.agentId || null,
        input.runId || null,
        input.tenantId || 't-default',
        input.instanceId || null,
      ],
    );
  } catch (e) {
    console.warn(
      '[llm] recordUsage skipped:',
      e instanceof Error ? e.message : String(e),
    );
  }
}
