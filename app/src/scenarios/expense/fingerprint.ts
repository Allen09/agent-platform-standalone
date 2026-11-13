import { createHash } from 'node:crypto';

function str(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

/** 草稿影响指纹：预演与实际回读用同一算法，保证「预演 = 执行」可核对 */
export function draftFingerprint(input: {
  invoice_no: unknown;
  amount_cents: unknown;
  currency: unknown;
}): string {
  const basis = `${str(input.invoice_no)}|${Number(input.amount_cents ?? 0)}|${str(input.currency) || 'CNY'}`;
  return createHash('sha256').update(basis).digest('hex');
}
