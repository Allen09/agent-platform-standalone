import { queryDb } from '@/lib/db';
import type {
  AuditApi,
  InstanceApi,
  InstanceRecord,
  KernelActor,
  ManifestStateTransition,
  PolicyOperator,
  ScenarioManifest,
} from '../contracts';
import { KernelError } from '../errors';
import { newId, pickField, stableStringify } from '../util';
import { evaluateGrayHealth } from '../scenario/gray';
import { releaseInstanceSlot } from '../concurrency';
import { loadReleaseGate } from '../release';

interface InstanceRow {
  id: string;
  scenario_key: string;
  scenario_version: string;
  state: string;
  outcome: string | null;
  initiator_user_id: string | null;
  org_unit_id: string | null;
  payload: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
  closed_at: Date | string | null;
}

function mapInstance(row: InstanceRow): InstanceRecord {
  return {
    id: row.id,
    scenarioKey: row.scenario_key,
    scenarioVersion: row.scenario_version,
    state: row.state,
    outcome: row.outcome,
    initiatorUserId: row.initiator_user_id,
    orgUnitId: row.org_unit_id,
    payload: row.payload ?? {},
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    closedAt: row.closed_at ? new Date(row.closed_at).toISOString() : null,
  };
}

const SELECT_COLUMNS = `id, scenario_key, scenario_version, state, outcome, initiator_user_id,
  org_unit_id, payload, created_at, updated_at, closed_at`;

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function equals(a: unknown, b: unknown): boolean {
  const na = asNumber(a);
  const nb = asNumber(b);
  if (na !== null && nb !== null) return na === nb;
  return stableStringify(a) === stableStringify(b);
}

/**
 * 状态转换守卫求值（与策略规则同构，内核不引入业务分支）。
 * 返回 true 表示放行。
 */
export function guardPasses(
  guard: NonNullable<ManifestStateTransition['guard']>,
  input: Record<string, unknown>,
): boolean {
  const actual = pickField(input, guard.field);
  const expected = guard.value;
  const op: PolicyOperator = guard.op;
  switch (op) {
    case 'exists':
      return actual !== undefined && actual !== null;
    case 'absent':
      return actual === undefined || actual === null;
    case 'eq':
      return equals(actual, expected);
    case 'neq':
      return !equals(actual, expected);
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const a = asNumber(actual);
      const b = asNumber(expected);
      if (a === null || b === null) return false;
      if (op === 'gt') return a > b;
      if (op === 'gte') return a >= b;
      if (op === 'lt') return a < b;
      return a <= b;
    }
    case 'in':
      return Array.isArray(expected) && expected.some((item) => equals(actual, item));
    case 'not_in':
      return Array.isArray(expected) && !expected.some((item) => equals(actual, item));
    case 'contains':
      if (typeof actual === 'string') return String(expected ?? '').length > 0 && actual.includes(String(expected));
      if (Array.isArray(actual)) return actual.some((item) => equals(item, expected));
      return false;
    default:
      return false;
  }
}

/**
 * 实例（治理对象的统一生命周期）。
 *
 * 内核只承诺三件事：初始状态、状态白名单、终态与 outcome 的一致性。
 * 状态名由场景定义（manifest.states），内核不枚举业务状态。
 *
 * 场景不关心：状态怎么落库、谁能改、怎么留证。
 * 场景必须做：只用 manifest 里声明过的状态名；终态只能通过 close 进入。
 */
export function createInstanceApi(input: {
  manifest: ScenarioManifest;
  audit: AuditApi;
  tenantId: string;
}): InstanceApi {
  const { manifest, audit, tenantId } = input;

  async function load(id: string): Promise<InstanceRecord> {
    const { rows } = await queryDb<InstanceRow>(
      `SELECT ${SELECT_COLUMNS} FROM kernel_instances WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [id, tenantId],
    );
    if (!rows[0]) {
      throw new KernelError('INSTANCE_NOT_FOUND', `实例不存在：${id}`, { details: { instanceId: id } });
    }
    return mapInstance(rows[0]);
  }

  return {
    async create({ payload, actor, orgUnitId }) {
      // 发布控制面：scenario / shape(含 shape_flags) / metric 三作用域统一判定
      const denial = await loadReleaseGate(manifest, orgUnitId ?? null);
      if (denial) {
        await audit.append({
          category: 'denied',
          action: 'instance.create_denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_instance',
          result: 'denied',
          payload: {
            scenario_key: manifest.key,
            shape: manifest.primary_shape,
            org_unit_id: orgUnitId ?? null,
            scope: denial.scope,
            scope_key: denial.scope_key,
            reason: denial.reason,
          },
        });
        throw new KernelError(
          'KILL_SWITCH_ACTIVE',
          `新实例创建被拒绝（${denial.scope}:${denial.scope_key}）`,
          { details: { scope: denial.scope, scopeKey: denial.scope_key, reason: denial.reason } },
        );
      }

      const id = newId('kin');
      const { rows } = await queryDb<InstanceRow>(
        `INSERT INTO kernel_instances
           (id, scenario_key, scenario_version, state, outcome, initiator_user_id, org_unit_id, payload, tenant_id)
         VALUES ($1,$2,$3,$4,'running',$5,$6,$7::jsonb,$8)
         RETURNING ${SELECT_COLUMNS}`,
        [
          id,
          manifest.key,
          manifest.version,
          manifest.initial_state,
          actor.id,
          orgUnitId ?? null,
          JSON.stringify(payload ?? {}),
          tenantId,
        ],
      );
      const instance = mapInstance(rows[0]);
      await audit.append({
        category: 'created',
        action: 'instance.created',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_instance',
        resourceId: instance.id,
        instanceId: instance.id,
        payload: { scenario_key: manifest.key, initial_state: instance.state },
      });
      return instance;
    },

    async get(id) {
      const { rows } = await queryDb<InstanceRow>(
        `SELECT ${SELECT_COLUMNS} FROM kernel_instances WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
        [id, tenantId],
      );
      return rows[0] ? mapInstance(rows[0]) : null;
    },

    async transition(id, toState, opts) {
      if (!manifest.states.includes(toState)) {
        throw new KernelError('STATE_INVALID', `状态不在场景白名单内：${toState}`, {
          details: { scenarioKey: manifest.key, state: toState, allowed: manifest.states },
        });
      }
      const current = await load(id);
      if (current.closedAt) {
        throw new KernelError('STATE_INVALID', '实例已关闭，不能再流转状态', {
          details: { instanceId: id, state: current.state },
        });
      }

      // ---------- 声明式状态机（manifest.transitions） ----------
      // 场景只声明转换表；运行期未命中 / guard 不通过 / 事件缺失一律拒绝并留审计。
      const transitions = manifest.transitions ?? [];
      let matchedTransition: ManifestStateTransition | null = null;
      if (transitions.length > 0) {
        const event = opts?.event;
        const denied = async (
          action: string,
          code: 'STATE_EVENT_REQUIRED' | 'STATE_TRANSITION_INVALID',
          message: string,
          extra: Record<string, unknown>,
        ): Promise<never> => {
          await audit.append({
            category: 'denied',
            action,
            actor: opts?.actor ? { id: opts.actor.id, role: opts.actor.role } : null,
            resourceType: 'kernel_instance',
            resourceId: id,
            instanceId: id,
            result: 'denied',
            payload: {
              scenario_key: manifest.key,
              from: current.state,
              to: toState,
              event: event ?? null,
              reason: extra.reason ?? null,
              detail: extra,
            },
          });
          throw new KernelError(code, message, {
            details: {
              scenarioKey: manifest.key,
              instanceId: id,
              from: current.state,
              to: toState,
              event: event ?? null,
              ...extra,
            },
          });
        };

        if (!event) {
          return denied(
            'instance.transition_denied',
            'STATE_EVENT_REQUIRED',
            '场景声明了状态转换表，流转必须携带 event',
            { reason: 'event_missing' },
          );
        }

        matchedTransition =
          transitions.find(
            (item) => item.from === current.state && item.event === event && item.to === toState,
          ) ?? null;
        if (!matchedTransition) {
          return denied(
            'instance.transition_denied',
            'STATE_TRANSITION_INVALID',
            `非法状态转换：${current.state} --${event}--> ${toState}`,
            {
              reason: 'transition_not_declared',
              declared: transitions
                .filter((item) => item.from === current.state)
                .map((item) => `${item.event}->${item.to}`),
            },
          );
        }
        if (matchedTransition.guard) {
          const guardInput = {
            ...(current.payload ?? {}),
            ...(opts?.context ?? {}),
            actor_id: opts?.actor?.id ?? null,
            actor_role: opts?.actor?.role ?? null,
            tenant_id: tenantId,
          };
          if (!guardPasses(matchedTransition.guard, guardInput)) {
            return denied(
              'instance.transition_denied',
              'STATE_TRANSITION_INVALID',
              `状态转换守卫未通过：${current.state} --${event}--> ${toState}`,
              {
                reason: 'guard_failed',
                guard: matchedTransition.guard,
                actual: pickField(guardInput, matchedTransition.guard.field) ?? null,
              },
            );
          }
        }
      }

      // 声明了转换表时用 CAS（WHERE state = 当前状态）防止并发写入非法状态
      const { rows } =
        transitions.length > 0
          ? await queryDb<InstanceRow>(
              `UPDATE kernel_instances
               SET state = $2, updated_at = NOW()
               WHERE id = $1 AND tenant_id = $3 AND state = $4
               RETURNING ${SELECT_COLUMNS}`,
              [id, toState, tenantId, current.state],
            )
          : await queryDb<InstanceRow>(
              `UPDATE kernel_instances
               SET state = $2, updated_at = NOW()
               WHERE id = $1 AND tenant_id = $3
               RETURNING ${SELECT_COLUMNS}`,
              [id, toState, tenantId],
            );
      if (!rows[0]) {
        throw new KernelError('STATE_TRANSITION_INVALID', '并发状态变更：实例状态已被其他流转修改', {
          details: { scenarioKey: manifest.key, instanceId: id, expectedFrom: current.state, to: toState },
        });
      }
      const instance = mapInstance(rows[0]);
      await audit.append({
        category: 'state_changed',
        action: 'instance.state_changed',
        actor: opts?.actor ? { id: opts.actor.id, role: opts.actor.role } : null,
        resourceType: 'kernel_instance',
        resourceId: id,
        instanceId: id,
        payload: {
          from: current.state,
          to: toState,
          reason: opts?.reason ?? null,
          event: opts?.event ?? null,
          guarded: Boolean(matchedTransition?.guard),
        },
      });
      return instance;
    },

    async close(id, outcome) {
      const current = await load(id);
      if (current.closedAt) return current;
      if (current.outcome && current.outcome !== 'running') return current;
      // CAS：只有「还没写终态」的实例能被关单，并发下后到者拿到既有结果，不覆盖先到的终态。
      const { rows } = await queryDb<InstanceRow>(
        `UPDATE kernel_instances
         SET outcome = $2, closed_at = COALESCE(closed_at, NOW()), updated_at = NOW()
         WHERE id = $1 AND tenant_id = $3 AND (outcome IS NULL OR outcome = 'running')
         RETURNING ${SELECT_COLUMNS}`,
        [id, outcome, tenantId],
      );
      if (!rows[0]) {
        const latest = await load(id);
        await audit.append({
          category: 'state_changed',
          action: 'instance.close_skipped',
          actor: null,
          resourceType: 'kernel_instance',
          resourceId: id,
          instanceId: id,
          payload: { requested_outcome: outcome, existing_outcome: latest.outcome },
        });
        return latest;
      }
      const instance = mapInstance(rows[0]);
      // 实例已关单：它名下的挂起审批不可能再得到有效的业务决策，
      // 统一收敛为 cancelled，避免留下永远 pending 的审批单被超时扫描反复命中。
      await queryDb(
        `UPDATE kernel_approvals
         SET status = 'cancelled', updated_at = NOW()
         WHERE instance_id = $1 AND tenant_id = $2 AND status = 'pending'`,
        [id, tenantId],
      ).catch((err) => {
        console.warn(
          '[kernel/instances] cancel pending approvals failed:',
          err instanceof Error ? err.message : String(err),
        );
      });
      // 实例结束即释放并发槽位（幂等；无槽位时为 no-op）
      await releaseInstanceSlot({ tenantId, instanceId: id }).catch((err) => {
        console.warn(
          '[kernel/instances] release concurrency slot failed:',
          err instanceof Error ? err.message : String(err),
        );
      });
      await audit.append({
        category: 'state_changed',
        action: 'instance.closed',
        actor: null,
        resourceType: 'kernel_instance',
        resourceId: id,
        instanceId: id,
        payload: { outcome, final_state: instance.state },
      });
      // 实例结束是灰度健康评估的天然触发点：只影响 running 中的灰度版本，
      // 失败不阻断关单（观测问题不能反过来影响业务结论）。
      try {
        await evaluateGrayHealth(manifest.key);
      } catch (err) {
        console.warn(
          '[kernel/instances] gray evaluation failed:',
          err instanceof Error ? err.message : String(err),
        );
      }
      return instance;
    },
  };
}
