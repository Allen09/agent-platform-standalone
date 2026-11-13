import type { ScenarioManifest } from '../contracts';
import { listAdmittedPacks } from '../registry';
import { isScenarioEnabledForTenant } from '../scenario/versions';

/**
 * 意图入口（自然语言 → 场景 + 入参）。
 *
 * 两条约束：
 *   1. 不猜场景：命中不唯一或置信不足时返回候选，由人确认；
 *   2. 不编参数：只接收消息里显式写出的 `key=value` / `key: value` 或调用方显式传入的 params，
 *      缺失的必填项原样报出来，不填默认值。
 *
 * 本模块不执行任何动作；提议创建、仲裁、执行仍走 `kernel/proposal` 既有链路。
 */

export interface ScenarioCandidate {
  scenario_key: string;
  version: string;
  primary_shape: string;
  score: number;
  reasons: string[];
}

/** 只做结构语义提示（审批/事件/长事务/HTTP/SQL/流程），不引入任何行业词。 */
const STRUCTURAL_ALIASES: Array<{ token: RegExp; aliases: string[] }> = [
  { token: /approval/i, aliases: ['审批', '批准', '确认'] },
  { token: /event/i, aliases: ['事件', '消息'] },
  { token: /long/i, aliases: ['长事务', '事务', '补偿'] },
  { token: /http/i, aliases: ['http', '接口', '外部地址'] },
  { token: /sql/i, aliases: ['sql', '数据库'] },
  { token: /workflow/i, aliases: ['流程', '工作流'] },
  { token: /guardrail/i, aliases: ['护栏', '守卫'] },
  { token: /approval|event|long/i, aliases: ['发起', '起一个', '创建'] },
];

/** 这些片段是模板前缀/测试前缀，不参与关键词匹配 */
const IGNORE_SEGMENTS = new Set(['demo', 'tpl', 'test', 'v1']);

/** 内核自己生成的入参，不需要业务方填 */
const GENERATED_FIELDS = new Set(['item_id', 'event_id', 'instance_id', 'tenant_id', 'proposal_id']);

export function requiredInputFields(manifest: ScenarioManifest): string[] {
  const writeTool = (manifest.tools ?? []).find((tool) => tool.mode === 'write' && tool.input_schema);
  const required = (writeTool?.input_schema?.required ?? []) as string[];
  return required.filter((field) => !GENERATED_FIELDS.has(field));
}

/** 按场景 key 的片段与结构语义给候选打分；租户未启用的场景不参与候选。 */
export async function resolveScenarioCandidates(
  message: string,
  tenantId: string,
): Promise<ScenarioCandidate[]> {
  const text = message.toLowerCase();
  const candidates: ScenarioCandidate[] = [];
  for (const pack of listAdmittedPacks()) {
    const key = pack.key.toLowerCase();
    const segments = key.split(/[._-]/).filter((part) => part && !IGNORE_SEGMENTS.has(part));
    let score = 0;
    const reasons: string[] = [];
    if (key.length > 2 && text.includes(key)) {
      score += 100;
      reasons.push('消息包含完整场景 key');
    }
    for (const segment of segments) {
      if (segment.length >= 3 && text.includes(segment)) {
        score += 20;
        reasons.push(`命中关键词 ${segment}`);
      }
    }
    for (const alias of STRUCTURAL_ALIASES) {
      if (!segments.some((segment) => alias.token.test(segment))) continue;
      const hit = alias.aliases.find((word) => message.includes(word));
      if (hit) {
        score += 15;
        reasons.push(`语义提示 ${hit}`);
      }
    }
    if (score <= 0) continue;
    if (!(await isScenarioEnabledForTenant(pack.key, tenantId))) continue;
    candidates.push({
      scenario_key: pack.key,
      version: pack.version,
      primary_shape: pack.primaryShape,
      score,
      reasons,
    });
  }
  return candidates.sort((a, b) => b.score - a.score || a.scenario_key.localeCompare(b.scenario_key));
}

export function parseIntentParams(
  message: string,
  requiredFields: string[],
): { params: Record<string, unknown>; missing: string[] } {
  const params: Record<string, unknown> = {};
  // key=value / key:value / key：value，值支持引号
  const pair = /([A-Za-z_][A-Za-z0-9_]*)\s*[=:：]\s*("[^"]*"|'[^']*'|“[^”]*”|[^\s,，;；]+)/g;
  let match: RegExpExecArray | null;
  while ((match = pair.exec(message))) {
    const key = match[1];
    const raw = match[2].replace(/^["'“”]+|["'“”]+$/g, '').trim();
    if (!raw) continue;
    params[key] = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
  }
  const quoted = message.match(/[“"]([^”"]{2,200})[”"]/);
  if (quoted && params.subject === undefined) params.subject = quoted[1].trim();
  // 没有显式 subject 时用整句原文（原文照抄，不做语义改写）
  if (params.subject === undefined) params.subject = message.trim().slice(0, 200);
  const missing = requiredFields.filter((field) => {
    const value = params[field];
    return value === undefined || value === null || value === '';
  });
  return { params, missing };
}
