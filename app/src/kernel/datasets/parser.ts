import { deparse, loadModule, parse } from 'pgsql-parser';

let ready: Promise<void> | null = null;

export async function ensureParser(): Promise<void> {
  if (!ready) ready = loadModule();
  return ready;
}

export async function parseSql(sql: string): Promise<Awaited<ReturnType<typeof parse>>> {
  await ensureParser();
  return parse(sql);
}

export async function deparseSql(ast: Awaited<ReturnType<typeof parse>>): Promise<string> {
  await ensureParser();
  return deparse(ast);
}
