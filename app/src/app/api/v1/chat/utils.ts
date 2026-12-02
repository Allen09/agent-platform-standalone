import { queryDb, apiSuccess, apiError, snakeToCamel } from '@/lib/db';

export interface ChatSessionRow {
  id: string;
  title: string;
  model: string | null;
  system_prompt: string | null;
  agent_id: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ChatMessageRow {
  id: string;
  session_id: string;
  role: string;
  content: string;
  model: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  latency_ms: number | null;
  created_at: Date;
}

function rowToSession(row: Record<string, unknown>) {
  const r = snakeToCamel(row);
  return {
    id: r.id as string,
    title: r.title as string,
    model: (r.model as string) || 'default-model',
    system_prompt: (r.systemPrompt as string) || '',
    agent_id: (r.agentId as string) || null,
    created_by: (r.createdBy as string) || '',
    created_at: row.created_at ? new Date(row.created_at as string).toISOString() : '',
    updated_at: row.updated_at ? new Date(row.updated_at as string).toISOString() : '',
  };
}

function parseCitations(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value as Array<Record<string, unknown>>;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function rowToMessage(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    role: row.role as 'user' | 'assistant' | 'system',
    content: row.content as string,
    model: (row.model as string) || undefined,
    prompt_tokens: (row.prompt_tokens as number) ?? undefined,
    completion_tokens: (row.completion_tokens as number) ?? undefined,
    total_tokens: (row.total_tokens as number) ?? undefined,
    latency_ms: (row.latency_ms as number) ?? undefined,
    citations: parseCitations(row.citations),
    created_at: row.created_at ? new Date(row.created_at as string).toISOString() : '',
  };
}

export { rowToSession, rowToMessage };
