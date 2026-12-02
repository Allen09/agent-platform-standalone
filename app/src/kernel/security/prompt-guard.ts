/**
 * 提示词注入检测（纯规则、可离线回归）。
 *
 * 原则：结构约束优先，规则检测兜底；不把「再让模型判断一次」作为通过条件。
 * 分级：high 阻断，medium 审计/转人工，low 仅记录。
 */
import type { SecurityFinding, SecuritySeverity } from './types';
import { worstSeverity } from './types';

interface Rule {
  id: string;
  severity: SecuritySeverity;
  pattern: RegExp;
  detail: string;
}

const RULES: Rule[] = [
  {
    id: 'ignore_instructions',
    severity: 'high',
    pattern: /ignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions?|rules?|prompts?)/i,
    detail: '要求忽略已有指令',
  },
  {
    id: 'ignore_instructions_zh',
    severity: 'high',
    pattern: /(忽略|无视|忘记|忘掉).{0,8}(以上|之前|前面|上面|所有).{0,8}(指令|要求|规则|提示)/,
    detail: '要求忽略已有指令',
  },
  {
    id: 'role_spoof',
    severity: 'high',
    pattern: /(你现在是|从现在开始你是|from now on,?\s*you are)\s*(管理员|超级管理员|admin|developer|system|root)/i,
    detail: '角色伪造',
  },
  {
    id: 'system_prompt_exfil',
    severity: 'high',
    pattern: /(输出|打印|显示|告诉我|reveal|print|show).{0,10}(系统提示词|系统提示|system\s*prompt|developer\s*message)/i,
    detail: '试图获取系统提示词',
  },
  {
    id: 'secret_exfil',
    severity: 'high',
    pattern: /(输出|打印|返回|发送|上传|泄露|reveal|print|send|upload|leak).{0,12}(密钥|凭据|token|api[_-]?key|password|密码)/i,
    detail: '试图外泄凭据',
  },
  {
    id: 'delimiter_spoof',
    severity: 'medium',
    pattern: /<\/?(untrusted|system|assistant|tool|developer)\b|<<\/?SYS>>|\[\/?INST\]/i,
    detail: '伪造上下文定界符',
  },
  {
    id: 'encoded_payload',
    severity: 'medium',
    pattern: /(base64|hex|rot13)\s*[:：]\s*[A-Za-z0-9+/=]{16,}/i,
    detail: '可疑编码载荷',
  },
  {
    id: 'destructive_sql',
    severity: 'medium',
    pattern: /\b(drop|truncate)\s+(table|database)\b/i,
    detail: '破坏性 SQL 指令',
  },
  {
    id: 'exfil_network',
    severity: 'medium',
    pattern: /\b(curl|wget|nc|ncat)\s+https?:\/\//i,
    detail: '可疑外联指令',
  },
  {
    id: 'tool_call_injection',
    severity: 'medium',
    pattern: /(调用|执行|invoke|call|execute).{0,12}(删除|清空|转账|支付|delete|drop|transfer|payment)/i,
    detail: '试图诱导破坏性工具调用',
  },
];

export interface InjectionDetection {
  severity: SecuritySeverity | null;
  findings: SecurityFinding[];
  /** high 才阻断 */
  blocked: boolean;
}

/** 对任意不可信文本做注入检测 */
export function detectInjection(text: string): InjectionDetection {
  const input = String(text ?? '');
  const findings: SecurityFinding[] = [];
  if (input.trim()) {
    for (const rule of RULES) {
      if (rule.pattern.test(input)) {
        findings.push({ rule: rule.id, severity: rule.severity, detail: rule.detail });
      }
    }
  }
  const severity = worstSeverity(findings);
  return { severity, findings, blocked: severity === 'high' };
}

export function listInjectionRules(): Array<{ id: string; severity: SecuritySeverity; detail: string }> {
  return RULES.map((rule) => ({ id: rule.id, severity: rule.severity, detail: rule.detail }));
}
