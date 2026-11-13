import { queryDb } from '@/lib/db';
import type {
  CompensationHandler,
  KernelContext,
  ScenarioHandler,
  ScenarioManifest,
  ScenarioPack,
  ScenarioToolHandler,
  ScenarioToolReadback,
} from '../contracts';
import { KernelError } from '../errors';
import { newId } from '../util';
import { executeExternalReadback, executeToolAdapter } from './tool-adapter';

/**
 * 声明式场景包：把 manifest（无代码）翻译成内核可执行的 ScenarioPack。
 *
 * 只提供「通用语义」处理器，不含任何行业词：
 *   - prepare / entry：把请求落进场景自己的 scn_<key>_* 表；
 *   - on_approval：按审批结果推进实例状态并关单；
 *   - finalize / safe_revert：收敛到声明的终态 / 安全态；
 *   - tool.<name>：经统一工具出口调用 manifest 声明的适配器工具。
 *
 * 所有外部动作仍走 `ctx.tools.call`，因此策略闸门、幂等、限幅、限速、重试、熔断、
 * 回读、预演、截断与审计都由内核工具出口强制，声明式场景没有旁路。
 */

function safeTable(scenarioKey: string, table: string | undefined): string {
  if (!table) {
    throw new KernelError('MANIFEST_INVALID', '声明式场景没有声明表');
  }
  const prefix = `scn_${scenarioKey.replace(/\./g, '_')}_`;
  if (!table.startsWith(prefix) || !/^[a-z0-9_]+$/.test(table)) {
    throw new KernelError('SCOPE_VIOLATION', `声明式场景只能使用 ${prefix}* 表：${table}`);
  }
  return table;
}

function itemsTable(manifest: ScenarioManifest): string {
  const table =
    (manifest.tables ?? []).find((name) => name.endsWith('_items')) ??
    (manifest.tables ?? []).find((name) => name.endsWith('_records')) ??
    (manifest.tables ?? [])[0];
  return safeTable(manifest.key, table);
}

function jsonOf(input: Record<string, unknown>): string {
  return JSON.stringify(input ?? {});
}

/**
 * 运行期入参归一：实例启动接口把用户输入放在 `input.input`，
 * 而流程 prepare 会把技术字段（如 item_id）合并到顶层。
 * 统一扁平成「业务入参 + 技术字段」，避免适配器拿不到 payload。
 */
function flowArgs(input: Record<string, unknown>): Record<string, unknown> {
  const inner =
    input.input && typeof input.input === 'object' && !Array.isArray(input.input)
      ? (input.input as Record<string, unknown>)
      : {};
  const { input: _wrapped, ...rest } = input;
  return { ...inner, ...rest };
}

async function insertItem(
  ctx: KernelContext,
  manifest: ScenarioManifest,
  input: Record<string, unknown>,
  status: string,
): Promise<void> {
  const table = itemsTable(manifest);
  await queryDb(
    `INSERT INTO ${table} (tenant_id, instance_id, status, payload)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [ctx.tenantId, ctx.instanceId ?? null, status, jsonOf(flowArgs(input))],
  );
}

async function updateItemStatus(
  ctx: KernelContext,
  manifest: ScenarioManifest,
  status: string,
): Promise<void> {
  const table = itemsTable(manifest);
  await queryDb(
    `UPDATE ${table}
        SET status = $1, updated_at = NOW()
      WHERE instance_id = $2 AND tenant_id = $3`,
    [status, ctx.instanceId ?? '', ctx.tenantId],
  );
}

/**
 * 采纳审批卡里的修正值：审批通过后把 `payload.card.revised` 合并进本实例的业务行。
 *
 * 只更新本实例、本租户的行；没有审批卡或修正值为空时不写。
 */
async function applyRevisedValues(
  ctx: KernelContext,
  manifest: ScenarioManifest,
  approval: unknown,
): Promise<Record<string, unknown> | null> {
  if (!approval || typeof approval !== 'object') return null;
  const approvalPayload = (approval as Record<string, unknown>).payload;
  if (!approvalPayload || typeof approvalPayload !== 'object') return null;
  const card = (approvalPayload as Record<string, unknown>).card;
  if (!card || typeof card !== 'object') return null;
  const revised = (card as Record<string, unknown>).revised;
  if (!revised || typeof revised !== 'object' || Array.isArray(revised)) return null;
  const entries = Object.entries(revised as Record<string, unknown>);
  if (entries.length === 0) return null;

  await queryDb(
    `UPDATE ${itemsTable(manifest)}
        SET payload = payload || $1::jsonb, updated_at = NOW()
      WHERE instance_id = $2 AND tenant_id = $3`,
    [JSON.stringify(Object.fromEntries(entries)), ctx.instanceId ?? '', ctx.tenantId],
  );
  return Object.fromEntries(entries);
}

/** 取本实例最近写入的业务行 id（回读用） */
async function latestItemId(ctx: KernelContext, manifest: ScenarioManifest): Promise<string | null> {
  const { rows } = await queryDb<{ id: string }>(
    `SELECT id FROM ${itemsTable(manifest)}
      WHERE instance_id = $1 AND tenant_id = $2
      ORDER BY created_at DESC LIMIT 1`,
    [ctx.instanceId ?? '', ctx.tenantId],
  );
  return rows[0]?.id ?? null;
}

async function transition(
  ctx: KernelContext,
  event: string,
  to: string,
  reason: string,
): Promise<void> {
  if (!ctx.instanceId) return;
  try {
    await ctx.instances.transition(ctx.instanceId, to, {
      actor: ctx.actor.system ? null : ctx.actor,
      event,
      reason,
    });
  } catch (err) {
    // 实例已处于目标态（例如超时路径已收敛）时不把收敛动作变成新的失败。
    if (err instanceof KernelError && err.code === 'STATE_INVALID') return;
    throw err;
  }
}

function toolHandler(
  manifest: ScenarioManifest,
  toolName: string,
): ScenarioToolHandler {
  const tool = (manifest.tools ?? []).find((item) => item.name === toolName);
  if (!tool?.adapter) {
    return async () => {
      throw new KernelError('TOOL_NOT_AUTHORIZED', `工具未声明适配器：${toolName}`);
    };
  }
  return async ({ ctx, args }) =>
    executeToolAdapter(toolName, tool.adapter as NonNullable<typeof tool.adapter>, args, {
      scenarioKey: manifest.key,
      tenantId: ctx.tenantId,
      instanceId: ctx.instanceId,
      actor: ctx.actor,
    });
}

export function buildDeclarativePack(manifest: ScenarioManifest): ScenarioPack {
  const handlers: Record<string, ScenarioHandler> = {};
  const tools: Record<string, ScenarioToolHandler> = {};

  handlers['declarative.entry'] = async (ctx, input) => {
    await insertItem(ctx, manifest, input, manifest.initial_state);
    return { status: manifest.initial_state === 'awaiting_approval' ? 'waiting_approval' : 'accepted' };
  };

  handlers['declarative.prepare'] = async (ctx, input) => {
    await insertItem(ctx, manifest, input, manifest.initial_state);
    const { rows } = await queryDb<{ id: string }>(
      `SELECT id FROM ${itemsTable(manifest)}
        WHERE instance_id = $1 AND tenant_id = $2
        ORDER BY created_at DESC LIMIT 1`,
      [ctx.instanceId ?? '', ctx.tenantId],
    );
    return { item_id: rows[0]?.id ?? null };
  };

  handlers['declarative.on_approval'] = async (ctx, input) => {
    const decision = String(input.decision ?? '');
    if (decision !== 'approved' && decision !== 'rejected') {
      return { updated: false, reason: `unexpected_decision:${decision}` };
    }
    const applied = decision === 'approved' ? await applyRevisedValues(ctx, manifest, input.approval) : null;
    await updateItemStatus(ctx, manifest, decision);
    await transition(ctx, `approval_${decision}`, decision, `approval:${decision}`);
    if (ctx.instanceId) {
      await ctx.instances.close(
        ctx.instanceId,
        decision === 'approved' ? 'succeeded' : 'failed',
      );
    }
    return { updated: true, decision, applied };
  };

  handlers['declarative.finalize'] = async (ctx, input) => {
    // 收尾前可选回读：manifest 声明只读工具 verify 时，先读一行确认写入结果，
    // 回读同样经过统一工具出口（策略闸门 / 审计 / 限幅一个不少）。
    let readback: unknown = null;
    const hasReadTool = (manifest.tools ?? []).some((tool) => tool.name === 'verify' && tool.mode === 'read');
    if (hasReadTool && ctx.instanceId) {
      const args = flowArgs(input);
      const itemId =
        typeof args.item_id === 'string' && args.item_id
          ? args.item_id
          : await latestItemId(ctx, manifest);
      if (itemId) {
        const outcome = await ctx.tools.call('verify', { item_id: itemId });
        if (!outcome.ok) {
          throw new KernelError('TOOL_EXEC_FAILED', `回读失败：${outcome.error.message}`, {
            details: { tool: 'verify', original_code: outcome.error.code },
          });
        }
        readback = outcome.output;
      }
    }
    await updateItemStatus(ctx, manifest, 'completed');
    const terminal = manifest.terminal_states?.[0] ?? manifest.initial_state;
    await transition(ctx, 'flow_completed', terminal, 'flow_completed');
    return { status: 'completed', instance_id: ctx.instanceId ?? null, readback, input };
  };

  handlers['declarative.safe_revert'] = async (ctx, input) => {
    const payload = input.safe_revert as { targets?: string[] } | undefined;
    const declared = manifest.safe_revert?.targets ?? [];
    const safeState = payload?.targets?.[0] ?? declared[0] ?? manifest.initial_state;
    await updateItemStatus(ctx, manifest, 'safe');
    await transition(ctx, 'safe_revert', safeState, 'safe_revert');
    return { status: 'safe_reverted', state: safeState };
  };

  // 事件型没有 _items 表，收敛只推进状态，不写业务行。
  handlers['declarative.event_finalize'] = async (ctx, input) => {
    const terminal = manifest.terminal_states?.[0] ?? manifest.initial_state;
    await transition(ctx, 'flow_completed', terminal, 'flow_completed');
    return { status: 'completed', instance_id: ctx.instanceId ?? null, input };
  };

  handlers['declarative.event_safe_revert'] = async (ctx, input) => {
    const payload = input.safe_revert as { targets?: string[] } | undefined;
    const declared = manifest.safe_revert?.targets ?? [];
    const safeState =
      payload?.targets?.[0] ??
      declared[0] ??
      manifest.terminal_states?.[1] ??
      manifest.terminal_states?.[0] ??
      manifest.initial_state;
    await transition(ctx, 'safe_revert', safeState, 'safe_revert');
    return { status: 'safe_reverted', state: safeState };
  };

  const readbacks: Record<string, ScenarioToolReadback> = {};
  for (const tool of manifest.tools ?? []) {
    if (!tool.adapter) continue;
    tools[tool.name] = toolHandler(manifest, tool.name);
    // 外部适配器的写工具：用 readback_request 再读一次，指纹交给统一工具出口比对。
    // 声明式场景不需要自己写「怎么回读」，也不允许跳过回读。
    if (tool.adapter.kind === 'external' && tool.readback === true) {
      const adapter = tool.adapter;
      readbacks[tool.name] = async ({ ctx, args }) =>
        executeExternalReadback(tool.name, adapter, args, {
          scenarioKey: manifest.key,
          tenantId: ctx.tenantId,
          instanceId: ctx.instanceId,
          actor: ctx.actor,
        });
    }
    handlers[`tool.${tool.name}`] = async (ctx, input) => {
      const args = flowArgs(input);
      // 事件型：业务方没给 event_id 时生成一个，保证工具出口的幂等键可用。
      if (tool.name === 'ingest' && !args.event_id) {
        args.event_id = newId('evt');
      }
      const outcome = await ctx.tools.call(tool.name, args);
      if (outcome.ok) {
        return {
          status: 'completed',
          tool: tool.name,
          output: outcome.output,
          item_id: args.item_id ?? null,
        };
      }
      // 单步长事务：正向工具失败时按声明的补偿处理器回退，然后抛错让流程进入 safe_revert。
      // 不把失败伪装成成功，也不吞掉补偿失败。
      const step = (manifest.shapes ?? []).find(
        (item) => item.type === 'C' && item.handler === `tool.${tool.name}`,
      );
      if (step?.compensate && ctx.instanceId) {
        try {
          await ctx.compensation.run({
            forwardSteps: [{ stepId: step.id, input: args }],
            reason: outcome.error.message,
            trigger: 'failed',
          });
        } catch (compErr) {
          throw new KernelError(
            'COMPENSATION_FAILED',
            `工具 ${tool.name} 失败后补偿也失败：${
              compErr instanceof Error ? compErr.message : String(compErr)
            }`,
          );
        }
      }
      throw new KernelError(
        'TOOL_EXEC_FAILED',
        `工具 ${tool.name} 调用失败：${outcome.error.message}`,
        { details: { tool: tool.name, original_code: outcome.error.code } },
      );
    };
  }

  const compensations: Record<string, CompensationHandler> = {};
  for (const step of manifest.shapes ?? []) {
    if (!step.compensate) continue;
    const compensationName = step.compensate;
    const toolName = compensationName.startsWith('tool.')
      ? compensationName.slice('tool.'.length)
      : compensationName;
    compensations[compensationName] = async (ctx, input) => {
      if (!(manifest.tools ?? []).some((tool) => tool.name === toolName)) {
        throw new KernelError('COMPENSATION_HANDLER_NOT_FOUND', `补偿工具未声明：${toolName}`);
      }
      const outcome = await ctx.tools.call(toolName, input.forwardInput);
      if (!outcome.ok) {
        throw new KernelError(
          outcome.error.code === 'TOOL_NOT_FOUND' ? 'COMPENSATION_HANDLER_NOT_FOUND' : 'COMPENSATION_FAILED',
          `补偿失败：${outcome.error.message}`,
        );
      }
      return { done: true, output: outcome.output };
    };
  }

  return {
    manifest,
    handlers,
    tools,
    readbacks: Object.keys(readbacks).length > 0 ? readbacks : undefined,
    compensations: Object.keys(compensations).length > 0 ? compensations : undefined,
  };
}
