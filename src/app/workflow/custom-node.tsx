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
  },
  end: {
    icon: StopCircle,
    label: '结束',
    color: 'from-rose-500 to-pink-500',
    border: 'border-rose-500/50',
    bg: 'bg-rose-500/10',
  },
  llm: {
    icon: Bot,
    label: 'LLM',
    color: 'from-violet-500 to-blue-500',
    border: 'border-violet-500/50',
    bg: 'bg-violet-500/10',
  },
  tool: {
    icon: Wrench,
    label: 'Tool',
    color: 'from-amber-500 to-orange-500',
    border: 'border-amber-500/50',
    bg: 'bg-amber-500/10',
  },
};

const statusConfig = {
  idle: { icon: null, color: '' },
  running: { icon: Loader2, color: 'text-blue-400 animate-spin' },
  success: { icon: CheckCircle2, color: 'text-emerald-400' },
  error: { icon: XCircle, color: 'text-red-400' },
};

function CustomNode({ data, type, selected, id }: NodeProps<NodeData>) {
  const config = typeConfig[type as keyof typeof typeConfig] || typeConfig.llm;
  const Icon = config.icon;
  const status = data._status || 'idle';
  const statusConf = statusConfig[status];
  const StatusIcon = statusConf.icon;

  return (
    <div
      className={cn(
        'relative min-w-[180px] rounded-lg border-2 bg-slate-900/90 backdrop-blur-sm shadow-lg transition-all',
        config.border,
        selected && 'ring-2 ring-blue-500 ring-offset-2 ring-offset-slate-900 scale-105',
        data.disabled && 'opacity-50',
        status === 'running' && 'shadow-blue-500/30',
        status === 'success' && 'shadow-emerald-500/30',
        status === 'error' && 'shadow-red-500/30'
      )}
    >
      {/* 顶部色条 */}
      <div
        className={cn(
          'h-1.5 rounded-t-md bg-gradient-to-r',
          config.color
        )}
      />

      {/* 节点内容 */}
      <div className="p-3">
        <div className="flex items-center gap-2.5">
          <div className={cn('p-1.5 rounded-md', config.bg)}>
            <Icon className={cn('h-4 w-4', config.border.replace('border-', 'text-').replace('/50', ''))} />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium truncate">{data.label}</p>
            <p className="text-[10px] text-muted-foreground font-mono">
              {type}
            </p>
          </div>
          {StatusIcon && (
            <StatusIcon className={cn('h-4 w-4', statusConf.color)} />
          )}
        </div>

        {/* 简要信息 */}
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
        {type === 'start' && data.input_vars && (
          <div className="mt-2 text-[10px] text-muted-foreground">
            {data.input_vars.length} 个输入变量
          </div>
        )}
      </div>

      {/* 禁用标识 */}
      {data.disabled && (
        <div className="absolute inset-0 flex items-center justify-center bg-background/60 backdrop-blur-[1px] rounded-lg">
          <span className="text-xs text-muted-foreground font-medium">已禁用</span>
        </div>
      )}

      {/* 连接点 - 左输入 */}
      {type !== 'start' && (
        <Handle
          type="target"
          position={Position.Left}
          className="!w-3 !h-3 !bg-slate-700 !border-2 !border-slate-500 hover:!bg-blue-500 hover:!border-blue-400 transition-colors"
        />
      )}

      {/* 连接点 - 右输出 */}
      {type !== 'end' && (
        <Handle
          type="source"
          position={Position.Right}
          className="!w-3 !h-3 !bg-slate-700 !border-2 !border-slate-500 hover:!bg-blue-500 hover:!border-blue-400 transition-colors"
        />
      )}
    </div>
  );
}

export default memo(CustomNode);
