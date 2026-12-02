'use client';

import { useEffect, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { NodeData } from '@/lib/types';

function safeStringify(v: unknown): string {
  if (v === undefined || v === null) return '';
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return '';
  }
}

function safeParseJSON(text: string, fallback: Record<string, unknown>): Record<string, unknown> {
  const t = text.trim();
  if (!t) return {};
  try {
    const parsed = JSON.parse(t);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : fallback;
  } catch {
    return fallback;
  }
}

interface AgentOption {
  id: string;
  name: string;
  status: string;
  callable: boolean;
}

interface ExtraProps {
  nodeId: string;
  data: NodeData;
  updateNodeData: (id: string, patch: Partial<NodeData>) => void;
}

function useAgentOptions(): { agents: AgentOption[] } {
  const [agents, setAgents] = useState<AgentOption[]>([]);
  useEffect(() => {
    let cancelled = false;
    fetch('/api/v1/agents?page_size=200')
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        if (cancelled || !res) return;
        const list: AgentOption[] = Array.isArray(res?.data?.list)
          ? res.data.list
              .map((a: { id: string; name: string; status: string; config?: { callable?: boolean } }) => ({
                id: a.id,
                name: a.name,
                status: a.status,
                callable: Boolean(a.config?.callable),
              }))
              .filter((a: AgentOption) => a.callable)
          : [];
        setAgents(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return { agents };
}

export function AgentCallConfig({ nodeId, data, updateNodeData }: ExtraProps) {
  const { agents } = useAgentOptions();
  const share = data.share_blackboard !== false;
  const errorStrategy = data.error_strategy === 'fallback' ? 'fallback' : 'abort';

  return (
    <div className="space-y-4">
      <div>
        <Label className="text-xs font-medium text-slate-300">被调 Agent</Label>
        <Select
          value={data.agent_id || ''}
          onValueChange={(v) => updateNodeData(nodeId, { agent_id: v })}
        >
          <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
            <SelectValue placeholder="选择 Agent" />
          </SelectTrigger>
          <SelectContent>
            {agents.map((a) => (
              <SelectItem key={a.id} value={a.id}>
                {a.name} <span className="text-slate-500 font-mono">({a.id})</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {agents.length === 0 && (
          <p className="text-[10px] text-amber-500 mt-1">
            暂无可被调用的 Agent，请先在 /agents 中开启「可被其他智能体调用」。
          </p>
        )}
        <p className="text-[10px] text-slate-500 mt-1">
          内部同步调用该 Agent：绑定工作流时执行工作流，未绑定时按提示词直接调用模型；draft/published/unpublished 均可被内部调用。
        </p>
      </div>

      <div>
        <Label className="text-xs font-medium text-slate-300">
          输入映射（JSON：被调入参 = {'{{外层表达式}}'}）
        </Label>
        <textarea
          value={safeStringify(data.input_mapping)}
          onChange={(e) =>
            updateNodeData(nodeId, {
              input_mapping: safeParseJSON(e.target.value, {}) as NodeData['input_mapping'],
            })
          }
          rows={4}
          className="w-full mt-1.5 text-[11px] font-mono bg-slate-800 border border-slate-700 rounded p-2 text-slate-200"
          spellCheck={false}
          placeholder={'{\n  "q": "{{sys.query}}"\n}'}
        />
      </div>

      <div>
        <Label className="text-xs font-medium text-slate-300">
          输出映射（JSON：本节点字段 = 被调结果，终值用 {'{{__finalOutput__}}'}）
        </Label>
        <textarea
          value={safeStringify(data.output_mapping)}
          onChange={(e) =>
            updateNodeData(nodeId, {
              output_mapping: safeParseJSON(e.target.value, {}) as NodeData['output_mapping'],
            })
          }
          rows={4}
          className="w-full mt-1.5 text-[11px] font-mono bg-slate-800 border border-slate-700 rounded p-2 text-slate-200"
          spellCheck={false}
          placeholder={'{\n  "answer": "{{__finalOutput__.output}}"\n}'}
        />
        <p className="text-[10px] text-slate-500 mt-1">留空时默认回传 {'{ output: 被调终态 }'}。</p>
      </div>

      <div className="flex items-center justify-between">
        <div>
          <Label className="text-xs font-medium text-slate-300">共享协作黑板</Label>
          <p className="text-[10px] text-slate-500">开启后被调 Agent 可读写同一 {'{{blackboard.*}}'}。</p>
        </div>
        <Switch
          checked={share}
          onCheckedChange={(v) => updateNodeData(nodeId, { share_blackboard: v })}
        />
      </div>

      <div>
        <Label className="text-xs font-medium text-slate-300">失败策略</Label>
        <Select
          value={errorStrategy}
          onValueChange={(v) =>
            updateNodeData(nodeId, { error_strategy: v as NodeData['error_strategy'] })
          }
        >
          <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="abort">中止运行（abort）</SelectItem>
            <SelectItem value="fallback">使用兜底值继续（fallback）</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {errorStrategy === 'fallback' && (
        <div>
          <Label className="text-xs font-medium text-slate-300">兜底值（JSON）</Label>
          <textarea
            value={
              typeof data.agent_fallback_value === 'string'
                ? data.agent_fallback_value
                : safeStringify(data.agent_fallback_value)
            }
            onChange={(e) =>
              updateNodeData(nodeId, {
                agent_fallback_value: safeParseJSON(e.target.value, {}) as NodeData['agent_fallback_value'],
              })
            }
            rows={3}
            className="w-full mt-1.5 text-[11px] font-mono bg-slate-800 border border-slate-700 rounded p-2 text-slate-200"
            spellCheck={false}
            placeholder={'{\n  "output": "N/A"\n}'}
          />
        </div>
      )}
    </div>
  );
}

export function BlackboardConfig({ nodeId, data, updateNodeData }: ExtraProps) {
  const action = data.action || 'set';
  return (
    <div className="space-y-4">
      <div>
        <Label className="text-xs font-medium text-slate-300">操作</Label>
        <Select
          value={action}
          onValueChange={(v) =>
            updateNodeData(nodeId, { action: v as NodeData['action'] })
          }
        >
          <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="set">set（覆盖写入）</SelectItem>
            <SelectItem value="append">append（数组追加）</SelectItem>
            <SelectItem value="merge">merge（对象深合并）</SelectItem>
            <SelectItem value="remove">remove（删除键）</SelectItem>
            <SelectItem value="get">get（读取）</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div>
        <Label className="text-xs font-medium text-slate-300">键 key</Label>
        <Input
          value={data.blackboard_key || ''}
          onChange={(e) => updateNodeData(nodeId, { blackboard_key: e.target.value })}
          className="h-8 text-sm font-mono bg-slate-800 border-slate-700 mt-1.5"
          placeholder="summary"
        />
        <p className="text-[10px] text-slate-500 mt-1">
          必填；其它节点可用 {'{{blackboard.key}}'} 或 {'{{blackboard["key"]}}'} 读取。
        </p>
      </div>

      {action !== 'remove' && action !== 'get' && (
        <div>
          <Label className="text-xs font-medium text-slate-300">
            value（字面量或 {'{{表达式}}'}）
          </Label>
          <textarea
            value={
              typeof data.value_expr === 'string'
                ? data.value_expr
                : safeStringify(data.value_expr)
            }
            onChange={(e) => updateNodeData(nodeId, { value_expr: e.target.value })}
            rows={4}
            className="w-full mt-1.5 text-[11px] font-mono bg-slate-800 border border-slate-700 rounded p-2 text-slate-200"
            spellCheck={false}
            placeholder={'{{sys.query}}'}
          />
        </div>
      )}

      {action === 'get' && (
        <div>
          <Label className="text-xs font-medium text-slate-300">缺省值 default（可选）</Label>
          <textarea
            value={
              typeof data.default_value === 'string'
                ? data.default_value
                : safeStringify(data.default_value)
            }
            onChange={(e) =>
              updateNodeData(nodeId, { default_value: e.target.value })
            }
            rows={3}
            className="w-full mt-1.5 text-[11px] font-mono bg-slate-800 border border-slate-700 rounded p-2 text-slate-200"
            spellCheck={false}
            placeholder={'null'}
          />
          <p className="text-[10px] text-slate-500 mt-1">键不存在时节点输出该默认值。</p>
        </div>
      )}
    </div>
  );
}
