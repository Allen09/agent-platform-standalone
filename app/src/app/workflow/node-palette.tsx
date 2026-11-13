'use client';

import {
  PlayCircle,
  StopCircle,
  Bot,
  Wrench,
  Sparkles,
  GitBranch,
  Repeat,
  UserCheck,
  Code2,
  Layers,
  GripVertical,
  SplitSquareHorizontal,
  Combine,
  MessagesSquare,
  ClipboardList,
  FileText,
  Upload,
  Gauge,
} from 'lucide-react';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion';
import { cn } from '@/lib/utils';
import type { NodeType } from '@/lib/types';

interface NodePaletteProps {
  onDragStart: (event: React.DragEvent, nodeType: NodeType) => void;
}

const categories = [
  {
    id: 'basic',
    label: '基础节点',
    items: [
      { type: 'start' as NodeType, icon: PlayCircle, label: '开始', color: 'text-emerald-400', bg: 'bg-emerald-500/10' },
      { type: 'end' as NodeType, icon: StopCircle, label: '结束', color: 'text-rose-400', bg: 'bg-rose-500/10' },
    ],
  },
  {
    id: 'ai',
    label: 'AI 节点',
    items: [
      { type: 'llm' as NodeType, icon: Bot, label: 'LLM 模型', color: 'text-violet-400', bg: 'bg-violet-500/10' },
      { type: 'skill' as NodeType, icon: Sparkles, label: '技能加载', color: 'text-purple-400', bg: 'bg-purple-500/10' },
      { type: 'tool' as NodeType, icon: Wrench, label: 'MCP 工具', color: 'text-amber-400', bg: 'bg-amber-500/10' },
      { type: 'file_upload' as NodeType, icon: Upload, label: '文件上传', color: 'text-teal-400', bg: 'bg-teal-500/10' },
      { type: 'file_parse' as NodeType, icon: FileText, label: '文件解析', color: 'text-blue-400', bg: 'bg-blue-500/10' },
    ],
  },
  {
    id: 'mechanism',
    label: '行业机理',
    items: [
      { type: 'mechanism_model' as NodeType, icon: Gauge, label: '机理模型', color: 'text-emerald-400', bg: 'bg-emerald-500/10' },
      { type: 'hybrid_model' as NodeType, icon: Sparkles, label: 'Hybrid 组合', color: 'text-violet-400', bg: 'bg-violet-500/10' },
    ],
  },
  {
    id: 'control',
    label: '控制流',
    items: [
      { type: 'condition' as NodeType, icon: GitBranch, label: '条件分支', color: 'text-cyan-400', bg: 'bg-cyan-500/10' },
      { type: 'loop' as NodeType, icon: Repeat, label: '循环控制', color: 'text-lime-400', bg: 'bg-lime-500/10' },
      { type: 'parallel' as NodeType, icon: SplitSquareHorizontal, label: '并行分支', color: 'text-fuchsia-400', bg: 'bg-fuchsia-500/10' },
      { type: 'join' as NodeType, icon: Combine, label: '汇聚 Join', color: 'text-teal-400', bg: 'bg-teal-500/10' },
    ],
  },
  {
    id: 'human',
    label: '人工介入',
    items: [
      { type: 'human' as NodeType, icon: UserCheck, label: '人工审批', color: 'text-orange-400', bg: 'bg-orange-500/10' },
    ],
  },
  {
    id: 'advanced',
    label: '高级节点',
    items: [
      { type: 'code' as NodeType, icon: Code2, label: '代码执行', color: 'text-indigo-400', bg: 'bg-indigo-500/10' },
      { type: 'subgraph' as NodeType, icon: Layers, label: '子图', color: 'text-slate-400', bg: 'bg-slate-500/10' },
      { type: 'agent_call' as NodeType, icon: MessagesSquare, label: '调用 Agent', color: 'text-sky-400', bg: 'bg-sky-500/10' },
      { type: 'blackboard' as NodeType, icon: ClipboardList, label: '共享黑板', color: 'text-yellow-400', bg: 'bg-yellow-500/10' },
    ],
  },
];

export default function NodePalette({ onDragStart }: NodePaletteProps) {
  return (
    <div className="w-56 border-r border-slate-800 bg-slate-900/50 flex flex-col h-full overflow-hidden">
      <div className="p-3 border-b border-slate-800">
        <h3 className="text-sm font-semibold text-slate-200">节点库</h3>
        <p className="text-[11px] text-slate-500 mt-0.5">拖拽节点到画布</p>
      </div>

      <div className="flex-1 overflow-y-auto">
        <Accordion type="multiple" defaultValue={['basic', 'ai', 'mechanism', 'control', 'human', 'advanced']} className="px-2">
          {categories.map((cat) => (
            <AccordionItem key={cat.id} value={cat.id} className="border-none">
              <AccordionTrigger className="py-2 text-[11px] font-medium text-slate-400 hover:text-slate-200 hover:no-underline">
                {cat.label}
              </AccordionTrigger>
              <AccordionContent className="space-y-1 pt-0 pb-2">
                {cat.items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <div
                      key={item.type}
                      draggable
                      onDragStart={(e) => onDragStart(e, item.type)}
                      className={cn(
                        'flex items-center gap-2 px-2 py-1.5 rounded-md cursor-grab active:cursor-grabbing',
                        'bg-slate-800/50 hover:bg-slate-800 border border-slate-700/50 hover:border-slate-600',
                        'transition-colors group'
                      )}
                    >
                      <GripVertical className="h-3 w-3 text-slate-600 group-hover:text-slate-400" />
                      <div className={cn('p-1 rounded', item.bg)}>
                        <Icon className={cn('h-3.5 w-3.5', item.color)} />
                      </div>
                      <span className="text-xs text-slate-300">{item.label}</span>
                    </div>
                  );
                })}
              </AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
      </div>

      <div className="p-3 border-t border-slate-800 bg-slate-900/80">
        <div className="text-[10px] text-slate-500 space-y-1 leading-relaxed">
          <p>💡 拖拽节点到画布添加</p>
          <p>🔗 拖节点右侧 ● 到下一个节点左侧 ● 建立连线</p>
          <p>🗑️ 选中节点或连线后按 Backspace / Delete 删除</p>
          <p>⚡ Ctrl+滚轮 缩放画布</p>
          <p>🎯 空格+拖拽 平移画布</p>
        </div>
      </div>
    </div>
  );
}
