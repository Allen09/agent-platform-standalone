/**
 * llm_judge 断言的真实执行入口。
 *
 * 约定：
 *   - judge 模型由断言 `model` 或环境变量 `QUALITY_JUDGE_MODEL` 指定；
 *   - 两者都没有时返回 null，由上层把该断言标记为 skipped（不伪造通过）；
 *   - 已配置但调用失败 / 输出不可解析时抛错，由 runner 把整条用例记为 error。
 *   - 温度固定 0，降低同题多次判定的漂移。
 */
import { chatCompletion } from '@/lib/litellm';
import type { EvalAssertion, EvalTargetOutput } from './types';

export interface JudgeResolution {
  ok: boolean;
  detail: string;
}

export interface LlmJudgeInput {
  assertion: EvalAssertion;
  output: EvalTargetOutput;
  expected: Record<string, unknown>;
}

export const JUDGE_MODEL_ENV = 'QUALITY_JUDGE_MODEL';
export const JUDGE_DISABLED_ENV = 'QUALITY_JUDGE_DISABLED';

/** 解析本次判定使用的模型；返回 null 表示未配置 judge */
export function resolveJudgeModel(assertion?: EvalAssertion | null): string | null {
  if (process.env[JUDGE_DISABLED_ENV] === '1') return null;
  const fromAssertion = typeof assertion?.model === 'string' ? assertion.model.trim() : '';
  if (fromAssertion) return fromAssertion;
  const fromEnv = (process.env[JUDGE_MODEL_ENV] ?? '').trim();
  return fromEnv || null;
}

function parseVerdict(content: string): JudgeResolution | null {
  const text = content.trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
      if (typeof parsed.pass === 'boolean') {
        const reason = typeof parsed.reason === 'string' ? parsed.reason : '';
        return { ok: parsed.pass, detail: reason ? `judge: ${reason}` : 'judge verdict' };
      }
    } catch {
      // 落到关键词兜底
    }
  }
  const lowered = text.toLowerCase();
  if (/\bpass\b|通过/.test(lowered)) return { ok: true, detail: 'judge: pass (text)' };
  if (/\bfail\b|不通过|失败/.test(lowered)) return { ok: false, detail: 'judge: fail (text)' };
  return null;
}

/**
 * 调用 judge 模型给单条断言下结论。
 * 返回 null 表示未配置 judge；配置后失败/输出非法会抛错（不伪装成通过）。
 */
export async function runLlmJudge(input: LlmJudgeInput): Promise<JudgeResolution | null> {
  const model = resolveJudgeModel(input.assertion);
  if (!model) return null;

  const rubric = input.assertion.rubric_key || input.assertion.value || 'answer_correctness';
  const reference =
    typeof input.expected.answer === 'string'
      ? input.expected.answer
      : JSON.stringify(input.expected.answer ?? input.expected);

  const messages = [
    {
      role: 'system' as const,
      content:
        '你是严格的答案评审员。根据评分要点判断被测回答是否通过。' +
        '只输出一个 JSON 对象：{"pass": true|false, "reason": "一句话理由"}，不要输出其它内容。',
    },
    {
      role: 'user' as const,
      content: [
        `评分要点(rubric)：${rubric}`,
        `参考答案：${reference}`,
        `被测回答：${input.output.answer}`,
      ].join('\n'),
    },
  ];

  const result = await chatCompletion(model, messages, {
    temperature: 0,
    source: 'other',
  });
  if (!result.success || !result.data) {
    throw new Error(`judge_unavailable: ${result.error?.message ?? '模型调用失败'}`);
  }
  const verdict = parseVerdict(result.data.content ?? '');
  if (!verdict) {
    throw new Error('judge_output_invalid: 无法从 judge 输出中解析 pass/fail');
  }
  return verdict;
}
