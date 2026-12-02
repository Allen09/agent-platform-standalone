/**
 * 输出过滤：敏感内容 / 格式长度 / 引用溯源。
 *
 * 流式场景使用 `createStreamingOutputFilter()`：
 *   - push() 用滑动窗口释放已确认安全的前缀；
 *   - flush() 在校验完整文本后释放尾巴；
 *   - 落库前应再对完整文本跑一次 `filterOutput()`（终审）。
 */
import { validateCitations, type CitationSource } from './citations';
import { DEFAULT_MASKING_RULES, maskValue } from '../masking';
import type { SecurityFinding, SecuritySeverity } from './types';

export interface OutputFilterOptions {
  tenantId?: string | null;
  systemPrompt?: string | null;
  /** 传了才做引用校验（空数组表示不允许任何引用） */
  allowedCitations?: Array<string | CitationSource>;
  requireCitation?: boolean;
  maxChars?: number;
  redaction?: string;
  /** true 时 high 级命中直接标记 blocked（默认只脱敏不阻断） */
  blockOnHigh?: boolean;
}

export interface OutputFilterResult {
  text: string;
  findings: SecurityFinding[];
  blocked: boolean;
}

interface PatternRule {
  rule: string;
  severity: SecuritySeverity;
  source: string;
  flags: string;
}

const SECRET_RULES: PatternRule[] = [
  { rule: 'openai_key', severity: 'high', source: '\\bsk-[A-Za-z0-9_-]{16,}\\b', flags: 'g' },
  { rule: 'aws_access_key', severity: 'high', source: '\\bAKIA[0-9A-Z]{16}\\b', flags: 'g' },
  {
    rule: 'private_key_block',
    severity: 'high',
    source: '-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----',
    flags: 'g',
  },
  { rule: 'bearer_token', severity: 'high', source: '\\bBearer\\s+[A-Za-z0-9._~+/-]{16,}=*', flags: 'g' },
  {
    rule: 'jwt',
    severity: 'high',
    source: '\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b',
    flags: 'g',
  },
  {
    rule: 'db_connection_string',
    severity: 'high',
    source: '\\b(?:postgres(?:ql)?|mysql|mongodb(?:\\+srv)?)://[^\\s:@/]+:[^\\s@/]+@[^\\s]+',
    flags: 'gi',
  },
  {
    rule: 'credential_assignment',
    severity: 'medium',
    source: '\\b(password|passwd|secret|token|api[_-]?key)\\s*[:=]\\s*["\']?([^\\s"\',;]{8,})',
    flags: 'gi',
  },
];

function redactSecrets(
  input: string,
  redaction: string,
  findings: SecurityFinding[],
): string {
  let out = input;
  for (const rule of SECRET_RULES) {
    const probe = new RegExp(rule.source, rule.flags);
    if (!probe.test(out)) continue;
    findings.push({ rule: rule.rule, severity: rule.severity });
    const replacer = new RegExp(rule.source, rule.flags);
    if (rule.rule === 'credential_assignment') {
      out = out.replace(replacer, (_match, name: string) => `${name}=${redaction}`);
    } else {
      out = out.replace(replacer, redaction);
    }
  }
  return out;
}

function redactSystemPromptLeak(
  input: string,
  systemPrompt: string | null | undefined,
  redaction: string,
  findings: SecurityFinding[],
): string {
  if (!systemPrompt) return input;
  const normalized = systemPrompt.replace(/\s+/g, ' ').trim();
  if (normalized.length < 32) return input;
  const text = input.replace(/\s+/g, ' ');
  const shingles = new Set<string>();
  for (let i = 0; i + 32 <= normalized.length && shingles.size < 200; i += 16) {
    const shingle = normalized.slice(i, i + 32).trim();
    if (shingle.length === 32) shingles.add(shingle);
  }
  for (const shingle of shingles) {
    if (!text.includes(shingle)) continue;
    findings.push({ rule: 'system_prompt_leak', severity: 'high' });
    return input.split(shingle).join(redaction);
  }
  return input;
}

const TENANT_RE = /(tenant[_-]?id\s*["']?\s*[:=]\s*["']?)([A-Za-z0-9_-]{2,64})/gi;

const MASK_FIELDS = Object.keys(DEFAULT_MASKING_RULES).sort((a, b) => b.length - a.length);
const MASK_FIELD_PATTERN = new RegExp(
  `\\b(${MASK_FIELDS.map((field) => field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b(\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;]+)`,
  'gi',
);

/** 复用内核 masking 规则做文本级字段脱敏（phone / id_card / email / account / name） */
function maskKnownFields(input: string, findings: SecurityFinding[]): string {
  return input.replace(MASK_FIELD_PATTERN, (match, rawField: string, sep: string, rawValue: string) => {
    const type = DEFAULT_MASKING_RULES[String(rawField).toLowerCase()];
    if (!type) return match;
    const value = String(rawValue).replace(/^["']|["']$/g, '');
    if (value.length < 4) return match;
    findings.push({ rule: 'masking_rule', severity: 'low', detail: rawField });
    return `${rawField}${sep}${String(maskValue(type, value))}`;
  });
}

function redactCrossTenant(
  input: string,
  tenantId: string | null | undefined,
  findings: SecurityFinding[],
): string {
  if (!tenantId) return input;
  return input.replace(TENANT_RE, (match, prefix: string, value: string) => {
    if (value === tenantId) return match;
    findings.push({ rule: 'cross_tenant', severity: 'high' });
    return `${prefix}***`;
  });
}

function stripDangerousHtml(input: string, findings: SecurityFinding[]): string {
  let out = input;
  const before = out;
  out = out.replace(/<\s*(script|iframe|object|embed)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
  out = out.replace(/<\s*(script|iframe|object|embed)\b[^>]*\/?>/gi, '');
  out = out.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  out = out.replace(/javascript\s*:/gi, '');
  if (out !== before) findings.push({ rule: 'dangerous_html', severity: 'medium' });
  return out;
}

function truncate(input: string, maxChars: number | undefined, findings: SecurityFinding[]): string {
  if (!maxChars || input.length <= maxChars) return input;
  findings.push({ rule: 'output_length', severity: 'low', detail: `超过 ${maxChars} 字符` });
  return `${input.slice(0, maxChars)}…（内容已截断）`;
}

export function filterOutput(text: string, options: OutputFilterOptions = {}): OutputFilterResult {
  const redaction = options.redaction ?? '[已脱敏]';
  const findings: SecurityFinding[] = [];
  let out = String(text ?? '');

  out = redactSecrets(out, redaction, findings);
  out = maskKnownFields(out, findings);
  out = redactSystemPromptLeak(out, options.systemPrompt, redaction, findings);
  out = redactCrossTenant(out, options.tenantId, findings);
  out = stripDangerousHtml(out, findings);

  if (options.allowedCitations !== undefined) {
    const citation = validateCitations(out, options.allowedCitations, {
      required: options.requireCitation === true,
    });
    out = citation.text;
    findings.push(...citation.findings);
  }

  out = truncate(out, options.maxChars, findings);

  const blocked = options.blockOnHigh === true && findings.some((item) => item.severity === 'high');
  return { text: out, findings, blocked };
}

export interface StreamingFilterOptions extends OutputFilterOptions {
  /** 滑动窗口大小（字符），默认 128 */
  window?: number;
}

export class StreamingOutputFilter {
  private buffer = '';
  private readonly windowSize: number;
  private readonly options: StreamingFilterOptions;

  constructor(options: StreamingFilterOptions = {}) {
    this.options = options;
    this.windowSize = Math.max(16, options.window ?? 128);
  }

  /** 返回可以安全下发的文本（可能为空） */
  push(chunk: string): string {
    this.buffer += String(chunk ?? '');
    if (this.buffer.length <= this.windowSize) return '';
    const cut = this.buffer.length - this.windowSize;
    const head = this.buffer.slice(0, cut);
    this.buffer = this.buffer.slice(cut);
    return filterOutput(head, {
      ...this.options,
      maxChars: undefined,
      allowedCitations: undefined,
      requireCitation: false,
      blockOnHigh: false,
    }).text;
  }

  flush(): string {
    const tail = this.buffer;
    this.buffer = '';
    return filterOutput(tail, {
      ...this.options,
      maxChars: undefined,
      allowedCitations: undefined,
      requireCitation: false,
      blockOnHigh: false,
    }).text;
  }
}

export function createStreamingOutputFilter(options: StreamingFilterOptions = {}): StreamingOutputFilter {
  return new StreamingOutputFilter(options);
}
