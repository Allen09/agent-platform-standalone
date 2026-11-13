import { queryDb } from '@/lib/db';
import type { TraceApi, TraceSpan } from '../contracts';
import { newId } from '../util';

/**
 * 可观测（K1：持久化事件 + 最小 span）。
 *
 * 现有 `workflow-events.ts` 是进程内 EventEmitter（重启即丢），只能做 SSE 推送通道；
 * 治理层的事实记录必须落库。两者的关系：SSE 是「看」，kernel_run_events 是「账」。
 */
export function createTraceApi(input: {
  scenarioKey: string;
  tenantId: string;
  getInstanceId: () => string | null;
  getRunId: () => string | null;
}): TraceApi {
  const { scenarioKey, tenantId, getInstanceId, getRunId } = input;
  const traceId = newId('trace');

  async function write(
    type: string,
    name: string,
    payload: Record<string, unknown>,
    durationMs?: number,
  ): Promise<void> {
    try {
      await queryDb(
        `INSERT INTO kernel_run_events
           (id, tenant_id, scenario_key, instance_id, run_id, trace_id, type, name, payload, duration_ms)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
        [
          newId('kre'),
          tenantId,
          scenarioKey,
          getInstanceId(),
          getRunId(),
          traceId,
          type,
          name,
          JSON.stringify(payload ?? {}),
          durationMs ?? null,
        ],
      );
    } catch (err) {
      // 可观测写入失败不阻断业务，但必须留痕到进程日志
      console.warn('[kernel/trace] write failed:', err instanceof Error ? err.message : String(err));
    }
  }

  return {
    traceId,

    async span(name, attrs, fn) {
      const started = Date.now();
      await write('span_started', name, attrs);
      let extra: Record<string, unknown> = {};
      const span: TraceSpan = {
        traceId,
        set(next) {
          extra = { ...extra, ...next };
        },
      };
      try {
        const result = await fn(span);
        await write('span_finished', name, { ...attrs, ...extra }, Date.now() - started);
        return result;
      } catch (err) {
        await write(
          'span_failed',
          name,
          { ...attrs, ...extra, error: err instanceof Error ? err.message : String(err) },
          Date.now() - started,
        );
        throw err;
      }
    },

    async event(type, name, payload) {
      await write(type, name, payload ?? {});
    },
  };
}
