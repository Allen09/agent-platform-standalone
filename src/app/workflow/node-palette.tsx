'use client';

import { useRef } from 'react';
import {
  PlayCircle,
  StopCircle,
  Bot,
  Wrench,
  GripVertical,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import type { NodeType } from '@/lib/types';

const nodeTypes: { type: NodeType; label: string; desc: string; icon: typeof PlayCircle; color: string }[] = [
  { type: 'start', label: '开始节点', desc: '工作流入口，定义输入变量', icon: PlayCircle, color: 'text-emerald-400' },
  { type: 'end', label: '结束节点', desc: '工作流输出节点', icon: StopCircle, color: 'text-rose-400' },
  { type: 'llm', label: 'LLM 节点', desc: '调用大语言模型', icon: Bot, color: 'text-violet-400' },
  { type: 'tool', label: 'Tool 节点', desc: '调用 MCP 工具', icon: Wrench, color: 'text-amber-400' },
];

export function NodePalette() {
  const dragRef = useRef<HTMLDivElement | null>(null);

  const onDragStart = (event: React.DragEvent, nodeType: NodeType) => {
    event.dataTransfer.setData('application/reactflow', nodeType);
    event.dataTransfer.effectAllowed = 'move';
  };

  return (
    <Card className="border-0 rounded-none h-full border-r">
      <CardHeader className="pb-3 border-b">
        <CardTitle className="text-sm">节点库</CardTitle>
      </CardHeader>
      <CardContent className="p-3 space-y-2">
        {nodeTypes.map((node) => (
          <div
            key={node.type}
            draggable
            onDragStart={(e) => onDragStart(e, node.type)}
            className="flex items-center gap-3 p-3 rounded-lg border bg-card hover:bg-accent/50 hover:border-blue-500/50 cursor-grab active:cursor-grabbing transition-all group"
          >
            <GripVertical className="h-4 w-4 text-muted-foreground/50 group-hover:text-muted-foreground" />
            <div className={`p-1.5 rounded-md bg-muted ${node.color}`}>
              <node.icon className="h-4 w-4" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium">{node.label}</p>
              <p className="text-[10px] text-muted-foreground truncate">
                {node.desc}
              </p>
            </div>
          </div>
        ))}

        <div className="pt-3 mt-3 border-t">
          <p className="text-xs text-muted-foreground mb-2">快捷操作</p>
          <div className="space-y-1 text-xs text-muted-foreground">
            <p>• 拖拽节点到画布</p>
            <p>• 滚轮 + Ctrl 缩放</p>
            <p>• 空格 + 拖拽平移</p>
            <p>• 选中节点后按 Delete 删除</p>
            <p>• Ctrl+C / Ctrl+V 复制粘贴</p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
