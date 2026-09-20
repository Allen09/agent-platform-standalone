'use client';

import { useState, useRef, useEffect } from 'react';
import {
  Send,
  User,
  Bot,
  Wrench,
  ChevronDown,
  ChevronRight,
  CheckCircle2,
  Loader2,
  XCircle,
  Copy,
  ThumbsUp,
  ThumbsDown,
  RefreshCw,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { useChatStore } from './chat-store';
import { cn } from '@/lib/utils';
import type { ChatMessage, ToolCall } from '@/lib/types';

export function ChatMain() {
  const { messages, isStreaming, sendMessage, activeSessionId } = useChatStore();
  const [input, setInput] = useState('');
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const handleSend = () => {
    if (!input.trim() || isStreaming) return;
    sendMessage(input.trim());
    setInput('');
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  return (
    <div className="flex-1 flex flex-col h-full">
      {/* 消息列表 */}
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto py-6 px-4 space-y-6">
          {messages.length === 0 ? (
            <div className="h-full flex items-center justify-center min-h-[400px]">
              <div className="text-center">
                <div className="h-16 w-16 rounded-full bg-primary/10 flex items-center justify-center mx-auto mb-4">
                  <Bot className="h-8 w-8 text-primary" />
                </div>
                <h2 className="text-xl font-semibold mb-2">智能助手</h2>
                <p className="text-muted-foreground text-sm max-w-md">
                  基于配置的 Agent 进行智能对话，支持工具调用和技能集成
                </p>
                <div className="mt-6 grid grid-cols-2 gap-2 max-w-md mx-auto">
                  {['帮我分析一段代码的性能问题', '写一个 React Hook 示例', '解释一下什么是向量数据库', '帮我写一个项目计划'].map((q) => (
                    <button
                      key={q}
                      onClick={() => {
                        setInput(q);
                        sendMessage(q);
                      }}
                      className="text-left text-sm p-3 rounded-lg border hover:border-primary/50 hover:bg-muted/50 transition-colors"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            messages.map((msg) => (
              <MessageBubble key={msg.id} message={msg} />
            ))
          )}
          <div ref={messagesEndRef} />
        </div>
      </div>

      {/* 输入区 */}
      <div className="border-t bg-background/95 backdrop-blur-sm">
        <div className="max-w-3xl mx-auto p-4">
          <div className="relative">
            <Textarea
              placeholder="输入消息，Enter 发送，Shift+Enter 换行..."
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              className="min-h-[80px] max-h-[200px] resize-none pr-12 pb-8"
              disabled={isStreaming}
            />
            <div className="absolute right-2 bottom-2 flex items-center gap-1">
              <Button
                size="icon"
                className="h-7 w-7"
                onClick={handleSend}
                disabled={!input.trim() || isStreaming}
              >
                {isStreaming ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
              </Button>
            </div>
          </div>
          <p className="text-xs text-muted-foreground mt-2 text-center">
            模型：default-model · 技能：已加载 3 个 · 工具：已连接 5 个
          </p>
        </div>
      </div>
    </div>
  );
}

function MessageBubble({ message }: { message: ChatMessage }) {
  const isUser = message.role === 'user';

  return (
    <div className={cn('flex gap-3', isUser ? 'justify-end' : 'justify-start')}>
      {!isUser && (
        <div className="h-8 w-8 rounded-full bg-primary/10 flex items-center justify-center flex-shrink-0">
          <Bot className="h-4 w-4 text-primary" />
        </div>
      )}

      <div className={cn('max-w-[80%] space-y-2', isUser && 'order-first')}>
        <div
          className={cn(
            'rounded-2xl px-4 py-3',
            isUser
              ? 'bg-primary text-primary-foreground rounded-tr-md'
              : 'bg-muted rounded-tl-md'
          )}
        >
          <p className="text-sm whitespace-pre-wrap leading-relaxed">
            {message.content ? (
              message.content
            ) : message.role === 'assistant' ? (
              <span className="animate-pulse">思考中...</span>
            ) : null}
          </p>
        </div>

        {/* 工具调用卡片 */}
        {message.tool_calls && message.tool_calls.length > 0 && (
          <div className="space-y-2">
            {message.tool_calls.map((tc) => (
              <ToolCallCard key={tc.id} toolCall={tc} />
            ))}
          </div>
        )}

        {/* 消息操作 */}
        {!isUser && message.content && (
          <div className="flex items-center gap-1 opacity-0 hover:opacity-100 transition-opacity">
            <Button variant="ghost" size="icon" className="h-6 w-6">
              <Copy className="h-3 w-3" />
            </Button>
            <Button variant="ghost" size="icon" className="h-6 w-6">
              <RefreshCw className="h-3 w-3" />
            </Button>
            <Button variant="ghost" size="icon" className="h-6 w-6">
              <ThumbsUp className="h-3 w-3" />
            </Button>
            <Button variant="ghost" size="icon" className="h-6 w-6">
              <ThumbsDown className="h-3 w-3" />
            </Button>
          </div>
        )}
      </div>

      {isUser && (
        <div className="h-8 w-8 rounded-full bg-secondary flex items-center justify-center flex-shrink-0">
          <User className="h-4 w-4" />
        </div>
      )}
    </div>
  );
}

function ToolCallCard({ toolCall }: { toolCall: ToolCall }) {
  const [expanded, setExpanded] = useState(true);

  const statusConfig: Record<string, { icon: typeof Loader2; color: string; label: string; spin: boolean }> = {
    running: { icon: Loader2, color: 'text-blue-400', label: '执行中', spin: true },
    success: { icon: CheckCircle2, color: 'text-emerald-400', label: '成功', spin: false },
    error: { icon: XCircle, color: 'text-red-400', label: '失败', spin: false },
    pending: { icon: Loader2, color: 'text-gray-400', label: '等待中', spin: true },
  };

  const status = statusConfig[toolCall.status];
  const StatusIcon = status.icon;

  return (
    <Card className="border-l-2 border-l-blue-500 overflow-hidden">
      <div
        className="flex items-center gap-2 px-3 py-2 bg-muted/50 cursor-pointer hover:bg-muted/80 transition-colors"
        onClick={() => setExpanded(!expanded)}
      >
        <Wrench className="h-4 w-4 text-blue-400" />
        <span className="text-sm font-mono font-medium flex-1">{toolCall.name}</span>
        <Badge variant="outline" className={cn('text-xs h-5', status.color)}>
          <StatusIcon className={cn('h-3 w-3 mr-1', status.spin && 'animate-spin')} />
          {status.label}
        </Badge>
        {expanded ? (
          <ChevronDown className="h-4 w-4 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-4 w-4 text-muted-foreground" />
        )}
      </div>

      {expanded && (
        <div className="p-3 space-y-2 border-t">
          <div>
            <p className="text-xs text-muted-foreground mb-1">参数</p>
            <pre className="text-xs bg-muted/50 p-2 rounded overflow-x-auto font-mono">
              {JSON.stringify(toolCall.arguments, null, 2)}
            </pre>
          </div>
          {toolCall.result !== undefined && toolCall.result !== null && (
            <div>
              <p className="text-xs text-muted-foreground mb-1">返回结果</p>
              <pre className="text-xs bg-emerald-500/5 border border-emerald-500/20 p-2 rounded overflow-x-auto font-mono text-emerald-200 max-h-40">
                {typeof toolCall.result === 'string' ? toolCall.result : JSON.stringify(toolCall.result, null, 2)}
              </pre>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
