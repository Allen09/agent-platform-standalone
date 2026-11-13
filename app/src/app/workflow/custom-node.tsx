'use client';

import { memo } from 'react';
import { Handle, Position, type NodeProps } from 'reactflow';
import {
  PlayCircle,
  StopCircle,
  Bot,
  Wrench,
  AlertCircle,
  Loader2,
  CheckCircle2,
  XCircle,
  Sparkles,
  GitBranch,
  Repeat,
  UserCheck,
  Code2,
  Layers,
  Clock,
  PauseCircle,
  SplitSquareHorizontal,
  Combine,
  MessagesSquare,
  ClipboardList,
  FileText,
  Upload,
  Gauge,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import type { NodeData } from '@/lib/types';

const typeConfig = {
  start: {
    icon: PlayCircle,
    label: '开始',
    color: 'from-emerald-500 to-teal-500',
    border: 'border-emerald-500/50',
    bg: 'bg-emerald-500/10',
    textColor: 'text-emerald-400',
  },
  end: {
    icon: StopCircle,
    label: '结束',
    color: 'from-rose-500 to-pink-500',
    border: 'border-rose-500/50',
    bg: 'bg-rose-500/10',
    textColor: 'text-rose-400',
  },
  llm: {
    icon: Bot,
    label: 'LLM',
    color: 'from-violet-500 to-blue-500',
    border: 'border-violet-500/50',
    bg: 'bg-violet-500/10',
    textColor: 'text-violet-400',
  },
  tool: {
    icon: Wrench,
    label: 'Tool',
    color: 'from-amber-500 to-orange-500',
    border: 'border-amber-500/50',
    bg: 'bg-amber-500/10',
    textColor: 'text-amber-400',
  },
  skill: {
    icon: Sparkles,
    label: 'Skill',
    color: 'from-purple-500 to-fuchsia-500',
    border: 'border-purple-500/50',
    bg: 'bg-purple-500/10',
    textColor: 'text-purple-400',
  },
  condition: {
    icon: GitBranch,
    label: '条件',
    color: 'from-cyan-500 to-sky-500',
    border: 'border-cyan-500/50',
    bg: 'bg-cyan-500/10',
    textColor: 'text-cyan-400',
  },
  loop: {
    icon: Repeat,
    label: '循环',
    color: 'from-lime-500 to-green-500',
    border: 'border-lime-500/50',
    bg: 'bg-lime-500/10',
    textColor: 'text-lime-400',
  },
  human: {
    icon: UserCheck,
    label: '审批',
    color: 'from-orange-500 to-red-500',
    border: 'border-orange-500/50',
    bg: 'bg-orange-500/10',
    textColor: 'text-orange-400',
  },
  code: {
    icon: Code2,
    label: '代码',
    color: 'from-indigo-500 to-purple-500',
    border: 'border-indigo-500/50',
    bg: 'bg-indigo-500/10',
    textColor: 'text-indigo-400',
  },
  file_parse: {
    icon: FileText,
    label: '文件解析',
    color: 'from-blue-500 to-cyan-500',
    border: 'border-blue-500/50',
    bg: 'bg-blue-500/10',
    textColor: 'text-blue-400',
  },
  file_upload: {
    icon: Upload,
    label: '文件上传',
    color: 'from-teal-500 to-emerald-500',
    border: 'border-teal-500/50',
    bg: 'bg-teal-500/10',
    textColor: 'text-teal-400',
  },
  subgraph: {
    icon: Layers,
    label: '子图',
    color: 'from-slate-500 to-slate-400',
    border: 'border-slate-500/50',
    bg: 'bg-slate-500/10',
    textColor: 'text-slate-400',
  },
  parallel: {
    icon: SplitSquareHorizontal,
    label: '并行',
    color: 'from-fuchsia-500 to-pink-400',
    border: 'border-fuchsia-500/50',
    bg: 'bg-fuchsia-500/10',
    textColor: 'text-fuchsia-400',
  },
  join: {
    icon: Combine,
    label: '汇聚',
    color: 'from-teal-500 to-emerald-400',
    border: 'border-teal-500/50',
    bg: 'bg-teal-500/10',
    textColor: 'text-teal-400',
  },
  agent_call: {
    icon: MessagesSquare,
    label: '调用 Agent',
    color: 'from-sky-500 to-indigo-500',
    border: 'border-sky-500/50',
    bg: 'bg-sky-500/10',
    textColor: 'text-sky-400',
  },
  blackboard: {
    icon: ClipboardList,
    label: '黑板',
    color: 'from-yellow-500 to-amber-500',
    border: 'border-yellow-500/50',
    bg: 'bg-yellow-500/10',
    textColor: 'text-yellow-400',
  },
  mechanism_model: {
    icon: Gauge,
    label: '机理模型',
    color: 'from-emerald-500 to-green-500',
    border: 'border-emerald-500/50',
    bg: 'bg-emerald-500/10',
    textColor: 'text-emerald-400',
  },
  hybrid_model: {
    icon: Gauge,
    label: 'Hybrid 组合',
    color: 'from-violet-500 to-fuchsia-500',
    border: 'border-violet-500/50',
    bg: 'bg-violet-500/10',
    textColor: 'text-violet-400',
  },
};

const statusConfig = {
  idle: { icon: null, color: '' },
  running: { icon: Loader2, color: 'text-blue-400 animate-spin', ring: 'ring-blue-500/50' },
  success: { icon: CheckCircle2, color: 'text-emerald-400', ring: 'ring-emerald-500/50' },
  error: { icon: XCircle, color: 'text-red-400', ring: 'ring-red-500/50' },
  skipped: { icon: null, color: 'text-slate-500', ring: '' },
  pending_human: { icon: Clock, color: 'text-amber-400 animate-pulse', ring: 'ring-amber-500/50' },
  waiting_human: { icon: Clock, color: 'text-amber-400 animate-pulse', ring: 'ring-amber-500/50' },
};

function CustomNode({ data, type, selected, id }: NodeProps<NodeData>) {
  const config = typeConfig[type as keyof typeof typeConfig] || typeConfig.llm;
  const Icon = config.icon;
  const status = data._status || 'idle';
  const statusConf = statusConfig[status as keyof typeof statusConfig] || statusConfig.idle;
  const StatusIcon = statusConf.icon;

  // 多输出处理：condition 节点
  const isCondition = type === 'condition';
  const isLoop = type === 'loop';

  return (
    <div
      className={cn(
        'relative min-w-[200px] rounded-lg border-2 bg-slate-900/90 backdrop-blur-sm shadow-lg transition-all duration-200',
        config.border,
        selected && 'ring-2 ring-blue-500 ring-offset-2 ring-offset-slate-900 scale-[1.02]',
        data.disabled && 'opacity-50',
        status === 'running' && 'shadow-blue-500/40 shadow-lg',
        status === 'success' && 'shadow-emerald-500/40 shadow-lg',
        status === 'error' && 'shadow-red-500/40 shadow-lg',
        (status === 'pending_human' || status === 'waiting_human') && 'shadow-amber-500/40 shadow-lg'
      )}
    >
      {/* 顶部色条 */}
      <div className={cn('h-1.5 rounded-t-md bg-gradient-to-r', config.color)} />

      {/* 节点内容 */}
      <div className="p-3">
        <div className="flex items-center gap-2.5">
          <div className={cn('p-1.5 rounded-md', config.bg)}>
            <Icon className={cn('h-4 w-4', config.textColor)} />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium truncate">{data.label}</p>
            <p className="text-[10px] text-muted-foreground font-mono flex items-center gap-1.5">
              <span className="text-slate-500">{type}</span>
              <span className="text-slate-400/70 select-all">· {id}</span>
            </p>
          </div>
          {StatusIcon && <StatusIcon className={cn('h-4 w-4 shrink-0', statusConf.color)} />}
        </div>

        {/* 节点特定信息 */}
        {type === 'llm' && data.model_alias && (
          <div className="mt-2 px-2 py-1 rounded bg-muted/50 text-[10px] font-mono text-muted-foreground truncate">
            {data.model_alias}
          </div>
        )}
        {type === 'tool' && data.tool_id && (
          <div className="mt-2 px-2 py-1 rounded bg-muted/50 text-[10px] font-mono text-muted-foreground truncate">
            {data.tool_id}
          </div>
        )}
        {type === 'skill' && data.skill_id && (
          <div className="mt-2 px-2 py-1 rounded bg-muted/50 text-[10px] font-mono text-muted-foreground truncate">
            {data.skill_id}
          </div>
        )}
        {type === 'condition' && (
          <div className="mt-2 px-2 py-1 rounded bg-muted/50 text-[10px] font-mono text-muted-foreground">
            {data.condition_type === 'if_else' ? 'if/else 双分支' : `switch 多分支`}
          </div>
        )}
        {type === 'loop' && (
          <div className="mt-2 px-2 py-1 rounded bg-muted/50 text-[10px] font-mono text-muted-foreground flex items-center gap-1">
            <Repeat className="h-3 w-3 inline" />
            {data.loop_type === 'count' ? `${data.loop_count} 次` : '条件循环'}
            {typeof data._iteration === 'number' && (
              <span className="ml-auto">{data._iteration}/{data.loop_count}</span>
            )}
          </div>
        )}
        {type === 'parallel' && (
          <div className="mt-2 px-2 py-1 rounded bg-muted/50 text-[10px] font-mono text-muted-foreground flex items-center gap-1">
            <SplitSquareHorizontal className="h-3 w-3 inline" />
            {data.branches?.length || 0} 分支 · {data.concurrency_policy || 'wait_all'}
          </div>
        )}
        {type === 'join' && (
          <div className="mt-2 px-2 py-1 rounded bg-muted/50 text-[10px] font-mono text-muted-foreground flex items-center gap-1">
            <Combine className="h-3 w-3 inline" />
            {data.join_policy || 'wait_all'}
          </div>
        )}
        {type === 'agent_call' && (
          <div className="mt-2 px-2 py-1 rounded bg-muted/50 text-[10px] font-mono text-muted-foreground truncate">
            {data.agent_id ? `agent: ${data.agent_id}` : '未选择 Agent'}
          </div>
        )}
        {type === 'blackboard' && (
          <div className="mt-2 px-2 py-1 rounded bg-muted/50 text-[10px] font-mono text-muted-foreground truncate">
            {data.action || 'set'}{data.blackboard_key ? ` · ${data.blackboard_key}` : ''}
          </div>
        )}
        {type === 'file_upload' && (
          <div className="mt-2 px-2 py-1 rounded bg-muted/50 text-[10px] font-mono text-muted-foreground truncate">
            {data.upload_file_id ? data.upload_filename || data.upload_file_id : '未上传文件'}
          </div>
        )}
        {type === 'human' && (
          <div className="mt-2 px-2 py-1 rounded bg-muted/50 text-[10px] font-mono text-muted-foreground flex items-center gap-1">
            <Clock className="h-3 w-3 inline" />
            超时 {data.timeout_seconds || 3600}s
          </div>
        )}
        {type === 'code' && (
          <div className="mt-2 px-2 py-1 rounded bg-muted/50 text-[10px] font-mono text-muted-foreground">
            {data.code_language || 'javascript'}
          </div>
        )}
        {type === 'start' && data.input_vars && (
          <div className="mt-2 text-[10px] text-muted-foreground">
            {data.input_vars.length} 个输入变量
          </div>
        )}
        {type === 'end' && data.output_expr && (
          <div className="mt-2 px-2 py-1 rounded bg-muted/50 text-[10px] font-mono text-muted-foreground truncate">
            {data.output_expr}
          </div>
        )}

        {/* 流式输出进度 */}
        {status === 'running' && data._streaming_output && (
          <div className="mt-2 px-2 py-1 rounded bg-blue-500/10 text-[10px] text-blue-400 font-mono h-6 overflow-hidden">
            {(data._streaming_output || '').slice(-40)}
          </div>
        )}
      </div>

      {/* 禁用标识 */}
      {data.disabled && (
        <div className="absolute inset-0 flex items-center justify-center bg-background/60 backdrop-blur-[1px] rounded-lg">
          <span className="text-xs text-muted-foreground font-medium">已禁用</span>
        </div>
      )}

      {/* 错误信息 */}
      {status === 'error' && data._error && (
        <div className="absolute -top-2 -right-2">
          <AlertCircle className="h-5 w-5 text-red-500 fill-red-500/20" />
        </div>
      )}

      {/* 输入连接点 - 左侧 */}
      {type !== 'start' && !isLoop && (
        <Handle
          type="target"
          position={Position.Left}
          className="!w-3 !h-3 !bg-slate-700 !border-2 !border-slate-500 hover:!bg-blue-500 hover:!border-blue-400 transition-colors"
        />
      )}

      {/* Loop 节点：主输入 + loop_back 输入 */}
      {isLoop && (
        <>
          <Handle
            type="target"
            position={Position.Left}
            className="!w-3 !h-3 !bg-slate-700 !border-2 !border-slate-500 hover:!bg-blue-500 hover:!border-blue-400 transition-colors"
            style={{ top: '30%' }}
          />
          <Handle
            type="target"
            position={Position.Left}
            id="loop_back"
            className="!w-3 !h-3 !bg-amber-600 !border-2 !border-amber-400 hover:!bg-amber-500 transition-colors"
            style={{ top: '70%' }}
          />
        </>
      )}

      {/* 输出连接点 - 右侧（单输出） */}
      {!isCondition && !isLoop && type !== 'end' && (
        <Handle
          type="source"
          position={Position.Right}
          className="!w-3 !h-3 !bg-slate-700 !border-2 !border-slate-500 hover:!bg-blue-500 hover:!border-blue-400 transition-colors"
        />
      )}

      {/* 条件节点：多输出连接点 */}
      {isCondition && data.condition_type === 'if_else' && (
        <>
          <Handle
            type="source"
            position={Position.Right}
            id="true"
            className="!w-3 !h-3 !bg-emerald-600 !border-2 !border-emerald-400 hover:!bg-emerald-500 !-translate-y-3 transition-colors"
            style={{ top: '30%' }}
          />
          <Handle
            type="source"
            position={Position.Right}
            id="false"
            className="!w-3 !h-3 !bg-red-600 !border-2 !border-red-400 hover:!bg-red-500 !translate-y-3 transition-colors"
            style={{ top: '70%' }}
          />
        </>
      )}

      {isCondition && data.condition_type === 'switch' && data.switch_cases && (
        <>
          {data.switch_cases.map((sc, idx) => {
            const total = data.switch_cases!.length + 1; // +1 for default
            const topPercent = 15 + (idx / Math.max(total - 1, 1)) * 70;
            return (
              <Handle
                key={sc.id}
                type="source"
                position={Position.Right}
                id={sc.label || sc.id}
                className="!w-3 !h-3 !bg-cyan-600 !border-2 !border-cyan-400 hover:!bg-cyan-500 transition-colors"
                style={{ top: `${topPercent}%` }}
              />
            );
          })}
          {/* default 输出 handle */}
          <Handle
            type="source"
            position={Position.Right}
            id="default"
            className="!w-3 !h-3 !bg-slate-500 !border-2 !border-slate-300 hover:!bg-slate-400 transition-colors"
            style={{ top: '85%' }}
          />
        </>
      )}

      {/* Loop 节点：body/exit 输出 + loop_back 输入 */}
      {isLoop && (
        <>
          <Handle
            type="source"
            position={Position.Right}
            id="body"
            className="!w-3 !h-3 !bg-lime-600 !border-2 !border-lime-400 hover:!bg-lime-500 transition-colors"
            style={{ top: '30%' }}
          />
          <Handle
            type="source"
            position={Position.Right}
            id="exit"
            className="!w-3 !h-3 !bg-slate-500 !border-2 !border-slate-300 hover:!bg-slate-400 transition-colors"
            style={{ top: '70%' }}
          />
          <Handle
            type="target"
            position={Position.Left}
            id="loop_back"
            className="!w-3 !h-3 !bg-amber-600 !border-2 !border-amber-400 hover:!bg-amber-500 transition-colors"
            style={{ top: '50%' }}
          />
        </>
      )}
    </div>
  );
}

export default memo(CustomNode);
