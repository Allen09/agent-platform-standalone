/**
 * 质量回归的三类默认被测目标执行器。
 *
 * 设计约束（P4：评测执行期只读）：
 *   - agent：按发布锁定版本取工作流图，走画布 → 内核场景的真实执行链；
 *     纯提示词 agent 直接走模型入口；工具调用从 kernel_audit_events.tool.invoked 回收。
 *   - scenario：走 startScenario 的真实流程与工具出口。
 *   - proposal：复用提议抽取（模型 + JSON Schema 校验），只落 draft、不提交不执行，
 *     避免评测写业务数据。
 *
 * 这个模块保持轻量：重依赖全部在函数内动态引入，避免与 kernel/index、runner 形成静态环。
 */
import { queryDb } from '@/lib/db';
import type { GraphData } from '@/app/api/v1/workflows/engine';
import type { EvalTargetExecutor, EvalTargetOutput, EvalTargetRequest } from './types';

type Row = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 从流程/模型输出中抽取可断言的文本 */
export function extractAnswer(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((item) => extractAnswer(item)).join('\n');
  if (isRecord(value)) {
    for (const key of ['answer', 'content', 'text', 'output', 'result', 'message']) {
      if (value[key] !== undefined && value[key] !== null) {
        const text = extractAnswer(value[key]);
        if (text) return text;
      }
    }
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/** 结构化输出直接摊进断言可见字段（json_path 断言可命中），同时保留 answer 文本 */
function toOutput(value: unknown, extra: Partial<EvalTargetOutput> = {}): EvalTargetOutput {
  const base: EvalTargetOutput = { answer: extractAnswer(value) };
  if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'answer' || key === 'toolCalls' || key === 'citations' || key === 'costUnits') continue;
      (base as Record<string, unknown>)[key] = item;
    }
  }
  const citations = collectCitations(value);
  return { ...base, ...extra, ...(citations.length > 0 ? { citations } : {}) };
}

function collectCitations(value: unknown, depth = 0): Array<{ ref: string; hash?: string }> {
  if (depth > 4 || value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    const out: Array<{ ref: string; hash?: string }> = [];
    for (const item of value) {
      if (isRecord(item) && typeof item.ref === 'string' && item.ref) {
        out.push({ ref: item.ref, hash: typeof item.hash === 'string' ? item.hash : undefined });
      } else {
        out.push(...collectCitations(item, depth + 1));
      }
    }
    return out;
  }
  if (!isRecord(value)) return [];
  const out: Array<{ ref: string; hash?: string }> = [];
  if (typeof value.citations === 'string' && value.citations) out.push({ ref: value.citations });
  if (Array.isArray(value.citations)) out.push(...collectCitations(value.citations, depth + 1));
  for (const [key, item] of Object.entries(value)) {
    if (key === 'citations') continue;
    if (isRecord(item) || Array.isArray(item)) out.push(...collectCitations(item, depth + 1));
  }
  return out;
}

/** 从内核审计链回收本次实例真实的工具调用 */
async function collectToolCalls(instanceId: string | null | undefined): Promise<Array<{ tool: string; ok?: boolean }>> {
  if (!instanceId) return [];
  try {
    const { rows } = await queryDb<{ resource_id: string | null; result: string; payload: Row | null }>(
      `SELECT resource_id, result, payload
         FROM kernel_audit_events
        WHERE instance_id = $1 AND action = 'tool.invoked'
        ORDER BY seq ASC`,
      [instanceId],
    );
    return rows.map((row) => {
      const tool =
        (isRecord(row.payload) && typeof row.payload.tool === 'string' && row.payload.tool) ||
        row.resource_id ||
        'unknown';
      return { tool, ok: row.result === 'success' };
    });
  } catch (err) {
    console.warn('[kernel/quality] 回收工具调用失败:', err instanceof Error ? err.message : err);
    return [];
  }
}

/** 用例输入 → 目标入口参数：拆掉评测私有 bindings，并把 variables 摊平 */
function buildTriggerInput(input: Record<string, unknown>): Record<string, unknown> {
  const { bindings: _bindings, variables, ...rest } = input;
  const out: Record<string, unknown> = { ...rest };
  if (isRecord(variables)) Object.assign(out, variables);
  if (out.query === undefined && Array.isArray(input.messages)) {
    for (let i = input.messages.length - 1; i >= 0; i -= 1) {
      const message = input.messages[i];
      if (isRecord(message) && message.role === 'user' && typeof message.content === 'string') {
        out.query = message.content;
        break;
      }
    }
  }
  return out;
}

function scenarioKeyOf(input: Record<string, unknown>): string | null {
  const bindings = isRecord(input.bindings) ? input.bindings : null;
  const fromBindings = bindings && typeof bindings.scenario_key === 'string' ? bindings.scenario_key : null;
  if (fromBindings) return fromBindings;
  return typeof input.scenario_key === 'string' ? input.scenario_key : null;
}

// ---------- agent ----------

const agentExecutor: EvalTargetExecutor = async (request: EvalTargetRequest) => {
  const { rows } = await queryDb<{
    id: string;
    name: string;
    workflow_id: string | null;
    config: Row | null;
    published_version: number | null;
    owner_id: string | null;
  }>(
    `SELECT a.id, a.name, a.workflow_id, a.config, a.published_version, w.owner_id
       FROM public.agents a
       LEFT JOIN public.workflows w ON w.id = a.workflow_id
      WHERE a.id = $1
      LIMIT 1`,
    [request.targetKey],
  );
  const agent = rows[0];
  if (!agent) throw new Error(`agent_not_found: ${request.targetKey}`);

  const triggerInput = buildTriggerInput(request.input);
  const config = isRecord(agent.config) ? agent.config : {};

  if (agent.workflow_id) {
    const [{ resolveWorkflowGraph }, { runCanvasWorkflow }] = await Promise.all([
      import('@/lib/agents'),
      import('@/app/api/v1/workflows/canvas-runner'),
    ]);
    const requested = request.candidateVersion ? Number(request.candidateVersion) : NaN;
    const publishedVersion =
      Number.isInteger(requested) && requested > 0
        ? requested
        : agent.published_version === null
          ? null
          : Number(agent.published_version);
    const { graph } = await resolveWorkflowGraph(agent.workflow_id, publishedVersion);
    if (!graph) throw new Error(`agent_workflow_graph_missing: ${request.targetKey}`);

    const result = await runCanvasWorkflow({
      workflowId: agent.workflow_id,
      graph: graph as GraphData,
      triggerInput,
      actor: {
        id: agent.owner_id || 'system:quality',
        role: 'member',
        teamId: null,
        tenantId: request.tenantId,
      },
      detached: false,
    });
    if (!result.ok) {
      throw new Error(result.errorMessage || 'agent_workflow_export_failed');
    }
    if (result.status === 'failed') {
      throw new Error(result.errorMessage || 'agent_workflow_failed');
    }
    const toolCalls = await collectToolCalls(result.instanceId);
    return toOutput(result.finalOutput, { toolCalls, costUnits: 0 });
  }

  // 纯提示词 agent：直接按提示词调用模型
  const { chatCompletion, resolveDefaultModelName } = await import('@/lib/litellm');
  const configuredModel = typeof config.model === 'string' ? config.model.trim() : '';
  const resolved = configuredModel
    ? { model: configuredModel }
    : await resolveDefaultModelName();
  const modelName = resolved.model ?? '';
  if (!modelName) throw new Error('agent_model_unavailable');

  const systemPrompt = typeof config.prompt === 'string' ? config.prompt.trim() : '';
  const query =
    typeof triggerInput.query === 'string' && triggerInput.query.trim()
      ? triggerInput.query
      : JSON.stringify(triggerInput);
  const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({ role: 'user', content: query });

  const response = await chatCompletion(modelName, messages, {
    temperature: 0.7,
    source: 'other',
    tenantId: request.tenantId,
    agentId: agent.id,
  });
  if (!response.success || !response.data) {
    throw new Error(response.error?.message || 'agent_model_call_failed');
  }
  return {
    answer: response.data.content ?? '',
    toolCalls: [],
    citations: [],
    costUnits: Number(response.data.usage?.total_tokens ?? 0),
  };
};

// ---------- scenario ----------

const scenarioExecutor: EvalTargetExecutor = async (request: EvalTargetRequest) => {
  const [{ ensureKernelBooted }, { findAdmittedPack }, { startScenario }] = await Promise.all([
    import('@/scenarios/bootstrap'),
    import('../registry'),
    import('../runtime'),
  ]);
  await ensureKernelBooted();

  const pack =
    findAdmittedPack(request.targetKey, request.candidateVersion ?? null) ??
    findAdmittedPack(request.targetKey);
  if (!pack) throw new Error(`scenario_not_admitted: ${request.targetKey}`);

  const run = await startScenario(
    pack,
    { id: 'system:quality', role: 'admin', tenantId: request.tenantId, teamId: null },
    buildTriggerInput(request.input),
  );
  const toolCalls = await collectToolCalls(run.instanceId);
  return toOutput(run.result, { toolCalls, costUnits: 0 });
};

// ---------- proposal ----------

const proposalExecutor: EvalTargetExecutor = async (request: EvalTargetRequest) => {
  let scenarioKey = scenarioKeyOf(request.input);
  let storedIntent: string | null = null;
  if (!scenarioKey) {
    const { rows } = await queryDb<{ scenario_key: string; intent: string }>(
      `SELECT scenario_key, intent FROM kernel_proposals
        WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [request.targetKey, request.tenantId],
    );
    const proposal = rows[0];
    if (!proposal) throw new Error(`proposal_not_found: ${request.targetKey}`);
    scenarioKey = proposal.scenario_key;
    storedIntent = proposal.intent;
  }

  const message =
    (typeof request.input.message === 'string' && request.input.message) ||
    (typeof request.input.query === 'string' && request.input.query) ||
    (typeof request.input.text === 'string' && request.input.text) ||
    storedIntent ||
    '';
  if (!message.trim()) throw new Error('proposal_message_missing');

  const { extractProposal } = await import('../proposal');
  const proposal = await extractProposal({
    actor: { id: 'system:quality', role: 'admin', tenantId: request.tenantId, teamId: null },
    scenarioKey,
    message,
    submit: false,
  });

  return toOutput(
    {
      intent: proposal.intent,
      tool: proposal.tool,
      params: proposal.params,
      reasoning: proposal.reasoning,
      confidence: isRecord(proposal.content) ? proposal.content.confidence : undefined,
    },
    { toolCalls: [], costUnits: 0 },
  );
};

export const DEFAULT_EVAL_EXECUTORS: Record<string, EvalTargetExecutor> = {
  agent: agentExecutor,
  scenario: scenarioExecutor,
  proposal: proposalExecutor,
};

/** 把默认执行器注册进 runner（由 runner 懒加载时调用） */
export function registerDefaultEvalExecutors(
  register: (targetType: string, executor: EvalTargetExecutor) => void,
): void {
  for (const [targetType, executor] of Object.entries(DEFAULT_EVAL_EXECUTORS)) {
    register(targetType, executor);
  }
}
