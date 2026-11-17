/**
 * hybrid 组合编排（大模型 + 机理模型）。
 *
 * 设计要点：
 * - 编排描述存放在版本级 hybrid_plan（jsonb），不引入第二种运行时；
 * - 两种组合：mechanism_first（先机理→LLM 解释）、llm_first（LLM 出假设→机理试算）；
 * - 每个步骤写入 mechanism_hybrid_step_runs（模型/版本/耗时/token/降级原因）；
 * - 本文件不直接 import mechanism.ts（避免循环依赖），机理执行由调用方注入 runMechanism。
 */
import { randomBytes } from 'crypto';
import { queryDb } from '@/lib/db';
import { chatCompletion, type ChatMessage } from '@/lib/litellm';

export type HybridMode = 'mechanism_first' | 'llm_first';

export interface HybridMechanismPlan {
  model_id: string;
  version_policy?: 'latest_published' | 'pinned';
  version?: number;
  /** 子模型输入 code → 父级表达式（{{inputs.X}} / {{params.X}} / 常量） */
  input_mapping?: Record<string, string | number>;
  params?: Record<string, unknown>;
  strict_unit?: boolean;
  /** 机理步骤失败策略：degrade 用 fallback_outputs 继续；abort 直接失败 */
  on_failure?: 'degrade' | 'abort';
  fallback_outputs?: Record<string, number>;
}

export interface HybridLlmPlan {
  model_alias: string;
  system_prompt?: string;
  /** 支持 {{inputs.X}} / {{mechanism.outputs.X}} / {{mechanism.intermediate.X}} / {{mechanism.warnings}} */
  prompt_template?: string;
  temperature?: number;
  max_tokens?: number;
  /** LLM 不可用时：degrade 返回机理结果；abort 整体失败 */
  on_failure?: 'degrade' | 'abort';
}

export interface HybridHypothesisField {
  code: string;
  description?: string;
  unit?: string;
  min?: number;
  max?: number;
}

export interface HybridPlan {
  mode: HybridMode;
  mechanism: HybridMechanismPlan;
  llm: HybridLlmPlan;
  /** llm_first 时 LLM 需要产出的假设字段 */
  hypothesis?: {
    schema?: HybridHypothesisField[];
    prompt_template?: string;
    output_var?: string;
  };
  /** LLM 文本写入的输出变量名，默认 llm_explanation */
  output_var?: string;
}

export interface HybridStepTrace {
  step_index: number;
  step_id: string;
  step_kind: 'mechanism' | 'llm';
  model_ref: string;
  status: 'success' | 'failed' | 'degraded';
  degraded: boolean;
  fallback: string | null;
  latency_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  error_message: string | null;
}

export interface HybridExecutionResult {
  outputs: Record<string, unknown>;
  output_meta: Record<string, { unit: string | null; dimension: string | null }>;
  intermediate: Record<string, number>;
  unit_warnings: string[];
  degraded: boolean;
  fallback_used: string | null;
  llm_output: string | null;
  llm_model: string | null;
  hypothesis: Record<string, unknown> | null;
  steps: HybridStepTrace[];
}

type ChatFn = (
  model: string,
  messages: ChatMessage[],
  options?: { temperature?: number; max_tokens?: number; source?: 'other' },
) => Promise<{
  success: boolean;
  data?: {
    model: string;
    content: string;
    usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    latency_ms: number;
  };
  error?: { message: string; type?: string };
}>;

export interface RunMechanismFn {
  (p: {
    modelId: string;
    versionPolicy: 'latest_published' | 'pinned';
    version?: number;
    inputs: Record<string, unknown>;
    params: Record<string, unknown>;
    strictUnit: boolean;
  }): Promise<{
    outputs: Record<string, unknown>;
    output_meta?: Record<string, { unit: string | null; dimension: string | null }>;
    intermediate?: Record<string, number>;
    unit_warnings?: string[];
    version: { id: string; version: number };
    invocation_id: string;
  }>;
}

const MODES = new Set<HybridMode>(['mechanism_first', 'llm_first']);

function genId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
}

/** 解析编排描述；返回 null 表示合法，否则返回问题列表 */
export function validateHybridPlan(raw: unknown): string[] {
  const issues: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['hybrid_plan 必须是对象'];
  const plan = raw as Record<string, unknown>;
  const mode = String(plan.mode ?? '');
  if (!MODES.has(mode as HybridMode)) {
    issues.push(`mode 仅支持 mechanism_first / llm_first，当前：${mode || '(空)'}`);
  }
  const mech = plan.mechanism as Record<string, unknown> | undefined;
  if (!mech || typeof mech !== 'object') {
    issues.push('缺少 mechanism 子步骤配置');
  } else {
    if (!String(mech.model_id ?? '').trim()) issues.push('mechanism.model_id 不能为空');
    const policy = String(mech.version_policy ?? 'latest_published');
    if (!['latest_published', 'pinned'].includes(policy)) {
      issues.push(`mechanism.version_policy 仅支持 latest_published/pinned，当前：${policy}`);
    }
    if (policy === 'pinned' && !mech.version) issues.push('mechanism.version_policy=pinned 时必须指定 version');
    const fail = String(mech.on_failure ?? 'degrade');
    if (!['degrade', 'abort'].includes(fail)) issues.push(`mechanism.on_failure 仅支持 degrade/abort`);
    if (mech.input_mapping !== undefined && mech.input_mapping !== null) {
      if (typeof mech.input_mapping !== 'object' || Array.isArray(mech.input_mapping)) {
        issues.push('mechanism.input_mapping 必须是对象');
      }
    }
  }
  const llm = plan.llm as Record<string, unknown> | undefined;
  if (!llm || typeof llm !== 'object') {
    issues.push('缺少 llm 子步骤配置');
  } else {
    if (!String(llm.model_alias ?? '').trim()) issues.push('llm.model_alias 不能为空');
    const fail = String(llm.on_failure ?? 'degrade');
    if (!['degrade', 'abort'].includes(fail)) issues.push(`llm.on_failure 仅支持 degrade/abort`);
  }
  if (mode === 'llm_first') {
    const hyp = plan.hypothesis as Record<string, unknown> | undefined;
    if (hyp && Array.isArray(hyp.schema)) {
      const seen = new Set<string>();
      for (const f of hyp.schema as Array<Record<string, unknown>>) {
        const code = String(f?.code ?? '').trim();
        if (!code) issues.push('hypothesis.schema 存在空的 code');
        if (seen.has(code)) issues.push(`hypothesis.schema 存在重复 code：${code}`);
        seen.add(code);
      }
    }
  }
  return issues;
}

export function parseHybridPlan(raw: unknown): HybridPlan {
  const issues = validateHybridPlan(raw);
  if (issues.length > 0) throw new Error(issues.join('；'));
  return raw as HybridPlan;
}

/** 解析编排中的简单表达式：{{inputs.X}} / {{params.X}} / {{child.X}} / 常量 */
export function resolveHybridExpression(
  expr: unknown,
  inputs: Record<string, unknown>,
  params: Record<string, unknown>,
): unknown {
  if (typeof expr !== 'string') return expr;
  const text = expr.trim();
  const m = text.match(/^\{\{\s*([^}]+)\s*\}\}$/);
  if (!m) {
    if (text !== '' && Number.isFinite(Number(text))) return Number(text);
    return expr;
  }
  const path = m[1].trim();
  const pick = (obj: Record<string, unknown>, key: string) => obj[key];
  if (path.startsWith('inputs.')) return pick(inputs, path.slice(7));
  if (path.startsWith('params.')) return pick(params, path.slice(7));
  if (path.startsWith('mechanism.')) return undefined;
  if (Object.prototype.hasOwnProperty.call(inputs, path)) return inputs[path];
  if (Object.prototype.hasOwnProperty.call(params, path)) return params[path];
  return undefined;
}

/** 子模型输入：显式 mapping 优先，未配置时同名透传 */
export function resolveHybridMechanismInputs(
  plan: HybridMechanismPlan,
  inputs: Record<string, unknown>,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const mapping = plan.input_mapping ?? {};
  const out: Record<string, unknown> = {};
  if (Object.keys(mapping).length === 0) {
    for (const [k, v] of Object.entries(inputs)) out[k] = v;
    return out;
  }
  for (const [code, expr] of Object.entries(mapping)) {
    const v = resolveHybridExpression(expr, inputs, params);
    if (v !== undefined) out[code] = v;
  }
  return out;
}

/** 模板渲染：{{a.b}} 从 scope 取值，对象/数组转 JSON */
export function renderHybridTemplate(template: string, scope: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([^}]+)\s*\}\}/g, (_m, rawPath: string) => {
    const path = String(rawPath).trim();
    const parts = path.split('.');
    let cur: unknown = scope;
    for (const p of parts) {
      if (cur === null || cur === undefined) return '';
      cur = (cur as Record<string, unknown>)[p];
    }
    if (cur === undefined || cur === null) return '';
    if (typeof cur === 'object') return JSON.stringify(cur);
    return String(cur);
  });
}

/** 从 LLM 文本中提取 JSON 对象（容忍 ```json 代码块） */
export function parseJsonObject(content: string): Record<string, unknown> | null {
  const text = String(content ?? '').trim();
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function defaultSystemPrompt(): string {
  return '你是钢铁冶金工艺专家。回答必须基于给定的机理模型计算结果，不得编造未提供的数据；必要时指出数据缺失与风险。';
}

function defaultMechanismFirstPrompt(scope: Record<string, unknown>): string {
  return [
    '请基于以下机理模型计算结果，用中文给出：',
    '1) 结果解释；2) 异常诊断（若存在）；3) 可执行的工况调整建议。',
    '',
    `输入：${JSON.stringify(scope.inputs ?? {})}`,
    `机理输出：${JSON.stringify(scope.mechanismOutputs ?? {})}`,
    `量纲/数据告警：${JSON.stringify(scope.mechanismWarnings ?? [])}`,
  ].join('\n');
}

function defaultLlmFirstPrompt(scope: Record<string, unknown>, fields: HybridHypothesisField[]): string {
  const keys = fields.length > 0
    ? fields.map((f) => `- ${f.code}${f.unit ? `（${f.unit}）` : ''}${f.description ? `：${f.description}` : ''}`).join('\n')
    : '- 按机理模型的输入变量名给出参数';
  return [
    '请根据以下工况输入，给出用于机理模型试算的参数/工况假设。',
    '只输出一个 JSON 对象，不要输出多余文字。',
    '需要包含的键：',
    keys,
    '',
    `工况输入：${JSON.stringify(scope.inputs ?? {})}`,
    `当前参数：${JSON.stringify(scope.params ?? {})}`,
  ].join('\n');
}

async function recordHybridSteps(
  invocationId: string,
  model: { id: string; code: string },
  version: { id: string; version: number },
  steps: HybridStepTrace[],
): Promise<void> {
  if (steps.length === 0) return;
  try {
    for (const s of steps) {
      await queryDb(
        `INSERT INTO mechanism_hybrid_step_runs
           (id, invocation_id, model_id, version_id, version, step_index, step_id, step_kind, model_ref,
            status, degraded, fallback, latency_ms, prompt_tokens, completion_tokens, total_tokens,
            input, output, error_message)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb,$19)`,
        [
          genId('mmhs'),
          invocationId,
          model.id,
          version.id,
          version.version,
          s.step_index,
          s.step_id,
          s.step_kind,
          s.model_ref,
          s.status,
          s.degraded,
          s.fallback,
          s.latency_ms,
          s.prompt_tokens,
          s.completion_tokens,
          s.total_tokens,
          JSON.stringify(s.input),
          JSON.stringify(s.output),
          s.error_message,
        ],
      );
    }
  } catch (e) {
    console.warn('[mechanism-hybrid] 步骤轨迹写入失败：', e instanceof Error ? e.message : String(e));
  }
}

export async function executeHybridVersion(args: {
  invocationId: string;
  model: { id: string; code: string };
  version: { id: string; version: number; hybrid_plan: unknown };
  inputs: Record<string, unknown>;
  params: Record<string, unknown>;
  runMechanism: RunMechanismFn;
  chat?: ChatFn;
  /** 测试注入：默认写入 mechanism_hybrid_step_runs */
  persistSteps?: typeof recordHybridSteps;
}): Promise<HybridExecutionResult> {
  const plan = parseHybridPlan(args.version.hybrid_plan);
  const chat: ChatFn = args.chat ?? (chatCompletion as unknown as ChatFn);
  const persist = args.persistSteps ?? recordHybridSteps;
  const inputs = args.inputs ?? {};
  const params = args.params ?? {};
  const steps: HybridStepTrace[] = [];
  const llmVar = plan.output_var || 'llm_explanation';
  let degraded = false;
  let fallbackUsed: string | null = null;
  const llmFailMode = plan.llm.on_failure ?? 'degrade';
  const mechFailMode = plan.mechanism.on_failure ?? 'degrade';
  const mechanismInputs = resolveHybridMechanismInputs(plan.mechanism, inputs, params);

  const runMech = async (stepIndex: number, childInputs: Record<string, unknown>, stepId: string): Promise<{
    outputs: Record<string, unknown>;
    outputMeta: Record<string, { unit: string | null; dimension: string | null }>;
    intermediate: Record<string, number>;
    warnings: string[];
    error: string | null;
  }> => {
    const started = Date.now();
    try {
      const r = await args.runMechanism({
        modelId: plan.mechanism.model_id,
        versionPolicy: plan.mechanism.version_policy ?? 'latest_published',
        version: plan.mechanism.version,
        inputs: childInputs,
        params: { ...(plan.mechanism.params ?? {}), ...params },
        strictUnit: Boolean(plan.mechanism.strict_unit),
      });
      steps.push({
        step_index: stepIndex,
        step_id: stepId,
        step_kind: 'mechanism',
        model_ref: `mechanism:${plan.mechanism.model_id}@v${r.version.version}`,
        status: 'success',
        degraded: false,
        fallback: null,
        latency_ms: Date.now() - started,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        input: childInputs,
        output: { ...r.outputs, invocation_id: r.invocation_id, version: r.version.version },
        error_message: null,
      });
      return {
        outputs: r.outputs,
        outputMeta: r.output_meta ?? {},
        intermediate: r.intermediate ?? {},
        warnings: r.unit_warnings ?? [],
        error: null,
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      steps.push({
        step_index: stepIndex,
        step_id: stepId,
        step_kind: 'mechanism',
        model_ref: `mechanism:${plan.mechanism.model_id}`,
        status: mechFailMode === 'abort' ? 'failed' : 'degraded',
        degraded: true,
        fallback: mechFailMode === 'degrade' ? 'mechanism_failed' : null,
        latency_ms: Date.now() - started,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        input: childInputs,
        output: {},
        error_message: message,
      });
      if (mechFailMode === 'abort') throw new Error(`机理模型步骤失败：${message}`);
      return { outputs: {}, outputMeta: {}, intermediate: {}, warnings: [], error: message };
    }
  };

  const callLlm = async (
    stepIndex: number,
    stepId: string,
    scope: Record<string, unknown>,
    promptTemplate: string,
    fields: HybridHypothesisField[],
  ): Promise<{ text: string | null; model: string | null; error: string | null }> => {
    const messages: ChatMessage[] = [
      { role: 'system', content: plan.llm.system_prompt ?? defaultSystemPrompt() },
      {
        role: 'user',
        content: promptTemplate || (plan.mode === 'llm_first'
          ? defaultLlmFirstPrompt(scope, fields)
          : defaultMechanismFirstPrompt(scope)),
      },
    ];
    const started = Date.now();
    const r = await chat(plan.llm.model_alias, messages, {
      temperature: plan.llm.temperature,
      max_tokens: plan.llm.max_tokens,
      source: 'other',
    });
    if (r.success && r.data) {
      steps.push({
        step_index: stepIndex,
        step_id: stepId,
        step_kind: 'llm',
        model_ref: `llm:${plan.llm.model_alias}`,
        status: 'success',
        degraded: false,
        fallback: null,
        latency_ms: r.data.latency_ms ?? Date.now() - started,
        prompt_tokens: Number(r.data.usage?.prompt_tokens ?? 0),
        completion_tokens: Number(r.data.usage?.completion_tokens ?? 0),
        total_tokens: Number(r.data.usage?.total_tokens ?? 0),
        input: { messages },
        output: { content: r.data.content, model: r.data.model },
        error_message: null,
      });
      return { text: r.data.content, model: r.data.model ?? null, error: null };
    }
    const message = r.error?.message ?? 'LLM 调用失败';
    steps.push({
      step_index: stepIndex,
      step_id: stepId,
      step_kind: 'llm',
      model_ref: `llm:${plan.llm.model_alias}`,
      status: llmFailMode === 'abort' ? 'failed' : 'degraded',
      degraded: true,
      fallback: llmFailMode === 'degrade' ? 'llm_unavailable' : null,
      latency_ms: Date.now() - started,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      input: { messages },
      output: {},
      error_message: message,
    });
    if (llmFailMode === 'abort') throw new Error(`LLM 步骤失败：${message}`);
    return { text: null, model: null, error: message };
  };

  if (plan.mode === 'mechanism_first') {
    const mech = await runMech(0, mechanismInputs, 'mechanism_calc');
    if (mech.error) {
      degraded = true;
      fallbackUsed = 'mechanism_failed';
    }
    const scope = {
      inputs,
      params,
      mechanismOutputs: mech.outputs,
      mechanismIntermediate: mech.intermediate,
      mechanismWarnings: mech.warnings,
    };
    const llm = await callLlm(
      1,
      'llm_explain',
      scope,
      renderHybridTemplate(plan.llm.prompt_template ?? '', scope),
      [],
    );
    if (llm.error) {
      degraded = true;
      fallbackUsed = fallbackUsed ? `${fallbackUsed}+llm_unavailable` : 'llm_unavailable';
    }

    const outputs: Record<string, unknown> = { ...mech.outputs };
    if (mech.error && plan.mechanism.fallback_outputs) {
      Object.assign(outputs, plan.mechanism.fallback_outputs);
    }
    outputs[llmVar] = llm.text;
    if (llm.error) outputs['llm_error'] = llm.error;
    if (mech.error) outputs['mechanism_error'] = mech.error;

    const result: HybridExecutionResult = {
      outputs,
      output_meta: mech.outputMeta,
      intermediate: mech.intermediate,
      unit_warnings: mech.error ? [...mech.warnings, `机理步骤失败：${mech.error}`] : mech.warnings,
      degraded,
      fallback_used: fallbackUsed,
      llm_output: llm.text,
      llm_model: llm.model,
      hypothesis: null,
      steps,
    };
    await persist(args.invocationId, args.model, args.version, steps);
    return result;
  }

  // llm_first：LLM 产出参数/工况假设 → 机理试算校验
  const fields = plan.hypothesis?.schema ?? [];
  const prompt = renderHybridTemplate(plan.hypothesis?.prompt_template ?? plan.llm.prompt_template ?? '', {
    inputs,
    params,
  });
  const llm = await callLlm(0, 'llm_hypothesis', { inputs, params }, prompt, fields);
  if (llm.error) {
    degraded = true;
    fallbackUsed = 'llm_unavailable';
  }
  const hypothesis = llm.text ? parseJsonObject(llm.text) : null;
  if (llm.text && !hypothesis && llmFailMode === 'abort') {
    throw new Error('LLM 未返回合法 JSON 假设');
  }
  if (llm.text && !hypothesis) {
    degraded = true;
    fallbackUsed = fallbackUsed ?? 'llm_invalid_json';
  }

  const mergedInputs: Record<string, unknown> = { ...mechanismInputs };
  for (const [k, v] of Object.entries(hypothesis ?? {})) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') mergedInputs[k] = v;
  }

  const mech = await runMech(1, mergedInputs, 'mechanism_validate');
  if (mech.error) {
    degraded = true;
    fallbackUsed = fallbackUsed ? `${fallbackUsed}+mechanism_failed` : 'mechanism_failed';
  }

  const hypVar = plan.hypothesis?.output_var || 'llm_hypothesis';
  const outputs: Record<string, unknown> = { ...mech.outputs };
  outputs[llmVar] = llm.text;
  if (hypothesis) outputs[hypVar] = hypothesis;
  outputs['mechanism_status'] = mech.error ? 'failed' : 'success';
  if (mech.error) outputs['mechanism_error'] = mech.error;
  if (llm.error) outputs['llm_error'] = llm.error;

  const result: HybridExecutionResult = {
    outputs,
    output_meta: mech.outputMeta,
    intermediate: mech.intermediate,
    unit_warnings: mech.error ? [...mech.warnings, `机理步骤失败：${mech.error}`] : mech.warnings,
    degraded,
    fallback_used: fallbackUsed,
    llm_output: llm.text,
    llm_model: llm.model,
    hypothesis,
    steps,
  };
  await persist(args.invocationId, args.model, args.version, steps);
  return result;
}

/** 查询某次调用的 hybrid 步骤轨迹 */
export async function listHybridSteps(invocationId: string): Promise<Array<Record<string, unknown>>> {
  const { rows } = await queryDb(
    `SELECT * FROM mechanism_hybrid_step_runs
      WHERE invocation_id = $1 ORDER BY step_index, created_at`,
    [invocationId],
  );
  return rows as Array<Record<string, unknown>>;
}
