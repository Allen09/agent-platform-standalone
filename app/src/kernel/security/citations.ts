/**
 * 引用溯源：模型只能引用服务端给出的来源集。
 *
 * 约定：正文里使用 `[[cite:ref]]` 标记；未知 ref 会被移除并记录，
 * 需要引用但没有有效引用时降级为 medium（提示不可溯源）。
 */
import type { SecurityFinding } from './types';

export const CITATION_PATTERN = /\[\[cite:([^\]\n]{1,200})\]\]/g;

export interface CitationSource {
  ref: string;
  kind?: string;
  title?: string;
  locator?: string;
  hash?: string;
}

export interface CitationValidationResult {
  text: string;
  citations: string[];
  invalid: string[];
  findings: SecurityFinding[];
}

function toAllowedSet(allowed: Array<string | CitationSource>): Set<string> {
  return new Set(
    allowed
      .map((item) => (typeof item === 'string' ? item : item.ref))
      .filter((ref): ref is string => typeof ref === 'string' && ref.length > 0),
  );
}

export function extractCitations(text: string): string[] {
  const refs: string[] = [];
  const pattern = new RegExp(CITATION_PATTERN.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(String(text ?? ''))) !== null) {
    refs.push(match[1].trim());
  }
  return refs;
}

export function validateCitations(
  text: string,
  allowed: Array<string | CitationSource>,
  options: { required?: boolean } = {},
): CitationValidationResult {
  const input = String(text ?? '');
  const allowedSet = toAllowedSet(allowed);
  const invalid: string[] = [];
  const citations: string[] = [];

  const pattern = new RegExp(CITATION_PATTERN.source, 'g');
  const filtered = input.replace(pattern, (marker, rawRef: string) => {
    const ref = String(rawRef).trim();
    if (allowedSet.has(ref)) {
      if (!citations.includes(ref)) citations.push(ref);
      return marker;
    }
    if (!invalid.includes(ref)) invalid.push(ref);
    return '';
  });

  const findings: SecurityFinding[] = [];
  if (invalid.length > 0) {
    findings.push({
      rule: 'citation_invalid',
      severity: 'medium',
      detail: `移除了 ${invalid.length} 个未知引用`,
    });
  }
  if (options.required && citations.length === 0) {
    findings.push({
      rule: 'citation_missing',
      severity: 'medium',
      detail: '需要引用的回答没有有效来源',
    });
  }

  return { text: filtered, citations, invalid, findings };
}

export function formatCitation(ref: string): string {
  return `[[cite:${ref}]]`;
}
