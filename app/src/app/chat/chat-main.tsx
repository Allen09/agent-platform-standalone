'use client';

import { useState, useRef, useEffect } from 'react';
import {
  Send,
  User,
  Bot,
  Loader2,
  Copy,
  RefreshCw,
  ThumbsUp,
  ThumbsDown,
  ChevronDown,
  ExternalLink,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Card } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useChatStore, type ChatCitation, type ChatMessage } from './chat-store';
import { IntentPanel } from './intent-panel';
import { cn } from '@/lib/utils';
import { apiGet } from '@/lib/api';
import { toast } from 'sonner';

export function ChatMain() {
  const {
    messages,
    isStreaming,
    sendMessage,
    activeSessionId,
    models,
    currentModel,
    changeModel,
    agents,
    currentAgentId,
    changeAgent,
  } = useChatStore();
  const [input, setInput] = useState('');
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const currentAgent = agents.find((a) => a.id === currentAgentId);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isStreaming]);

  const handleSend = () => {
    if (!input.trim() || isStreaming) return;
    const content = input.trim();
    setInput('');
    sendMessage(content);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const copyContent = (content: string) => {
    navigator.clipboard.writeText(content).then(() => {
      toast.success('已复制到剪贴板');
    }).catch(() => {
      toast.error('复制失败');
    });
  };

  return (
    <div className="flex-1 flex flex-col h-full">
      {/* 顶部工具栏 */}
      <div className="border-b px-4 py-2.5 flex items-center justify-between bg-background/80 backdrop-blur-sm">
        {currentAgent ? (
          <div className="flex min-w-0 items-center gap-2">
            <AgentAvatar agent={currentAgent} size={24} />
            <span className="truncate text-sm font-medium">{currentAgent.name}</span>
            <span className="text-xs text-muted-foreground">
              {activeSessionId ? '对话' : '新会话'}
            </span>
          </div>
        ) : (
          <div className="text-sm font-medium">
            {activeSessionId ? '对话' : '新会话'}
          </div>
        )}
        <div className="flex items-center gap-2">
          <Select
            value={currentAgentId || '__none__'}
            onValueChange={(v) => changeAgent(v === '__none__' ? null : v)}
          >
            <SelectTrigger className="w-44 h-8 text-xs">
              <SelectValue placeholder="选择智能体" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__none__" className="text-xs">
                通用助手
              </SelectItem>
              {agents.map((a) => (
                <SelectItem key={a.id} value={a.id} className="text-xs">
                  {a.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={currentModel} onValueChange={changeModel}>
            <SelectTrigger className="w-48 h-8 text-xs">
              <SelectValue placeholder="选择模型" />
            </SelectTrigger>
            <SelectContent>
              {models.map((m) => (
                <SelectItem key={m} value={m} className="text-xs">
                  {m}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* 消息列表 */}
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto py-6 px-4 space-y-6">
          {messages.length === 0 ? (
            <div className="h-full flex items-center justify-center min-h-[400px]">
              <div className="text-center">
                <div className="mx-auto mb-4 w-fit">
                  <AgentAvatar agent={currentAgent} size={64} />
                </div>
                <h2 className="text-xl font-semibold mb-2">
                  {currentAgent ? currentAgent.name : '智能助手'}
                </h2>
                <p className="text-muted-foreground text-sm max-w-md">
                  {currentAgent
                    ? currentAgent.description ||
                      '已选择该智能体，直接输入消息即可开始对话'
                    : '与 AI 进行对话，支持多种模型切换，历史自动保存'}
                </p>
                <div className="mt-6 grid grid-cols-2 gap-2 max-w-md mx-auto">
                  {[
                    '帮我分析一段代码的性能问题',
                    '写一个 React Hook 示例',
                    '解释一下什么是向量数据库',
                    '帮我写一个项目计划',
                  ].map((q) => (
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
              <MessageBubble
                key={msg.id}
                message={msg}
                agent={currentAgent}
                onCopy={copyContent}
              />
            ))
          )}
          <div ref={messagesEndRef} />
        </div>
      </div>

      {/* 输入区 */}
      <div className="border-t bg-background/95 backdrop-blur-sm">
        <div className="max-w-3xl mx-auto px-4 pt-3">
          <IntentPanel />
        </div>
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
            当前模型：{currentModel}
          </p>
        </div>
      </div>
    </div>
  );
}

function AgentAvatar({
  agent,
  size = 32,
}: {
  agent?: { icon?: string; name: string };
  size?: number;
}) {
  const style = { width: size, height: size };
  if (agent?.icon?.startsWith('data:image')) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={agent.icon}
        alt={agent.name}
        className="flex-shrink-0 rounded-full border border-border object-cover"
        style={style}
      />
    );
  }
  if (agent?.icon) {
    return (
      <div
        className="flex flex-shrink-0 items-center justify-center rounded-full bg-primary/10"
        style={style}
      >
        <span style={{ fontSize: size * 0.55, lineHeight: 1 }}>{agent.icon}</span>
      </div>
    );
  }
  return (
    <div
      className="flex flex-shrink-0 items-center justify-center rounded-full bg-primary/10"
      style={style}
    >
      <Bot className="text-primary" style={{ width: size * 0.55, height: size * 0.55 }} />
    </div>
  );
}

function MessageBubble({
  message,
  agent,
  onCopy,
}: {
  message: ChatMessage;
  agent?: { icon?: string; name: string };
  onCopy: (text: string) => void;
}) {
  const isUser = message.role === 'user';

  return (
    <div className={cn('flex gap-3', isUser ? 'justify-end' : 'justify-start')}>
      {!isUser && <AgentAvatar agent={agent} size={32} />}

      <div className={cn('max-w-[80%] space-y-2', isUser && 'order-first')}>
        <div
          className={cn(
            'rounded-2xl px-4 py-3',
            isUser
              ? 'bg-primary text-primary-foreground rounded-tr-md'
              : 'bg-muted rounded-tl-md'
          )}
        >
          <div className="text-sm whitespace-pre-wrap leading-relaxed">
            {message.content ? (
              renderCitationText(message.content, message.citations)
            ) : message.role === 'assistant' ? (
              <span className="animate-pulse">思考中...</span>
            ) : null}
          </div>
        </div>

        {/* 消息操作 */}
        {!isUser && message.content && (
          <div className="flex items-center gap-1 opacity-0 hover:opacity-100 transition-opacity">
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              onClick={() => onCopy(message.content)}
            >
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
            {message.model && (
              <span className="text-[10px] text-muted-foreground ml-2">
                {message.model}
              </span>
            )}
          </div>
        )}

        {!isUser && message.citations && message.citations.length > 0 && (
          <CitationList citations={message.citations} />
        )}
      </div>

      {isUser && (
        <div className="h-8 w-8 rounded-full bg-muted flex items-center justify-center flex-shrink-0">
          <User className="h-4 w-4 text-muted-foreground" />
        </div>
      )}
    </div>
  );
}

/** 把正文里的 [[cite:ref]] 替换为可读的引用编号 */
function renderCitationText(content: string, citations?: ChatCitation[]) {
  if (!citations || citations.length === 0) return content;
  const indexByRef = new Map(citations.map((item, index) => [item.ref, index + 1]));
  return content.split(/(\[\[cite:[^\]]+\]\])/g).map((part, index) => {
    const match = part.match(/^\[\[cite:([^\]]+)\]\]$/);
    if (!match) return <span key={index}>{part}</span>;
    const no = indexByRef.get(match[1].trim());
    return no ? (
      <sup key={index} className="mx-0.5 text-[10px] text-primary">
        [{no}]
      </sup>
    ) : null;
  });
}

interface ResolvedCitation {
  ref: string;
  kind: 'knowledge' | 'memory';
  title: string;
  locator?: string;
  snippet?: string;
  content?: string;
  deleted?: boolean;
}

function CitationList({ citations }: { citations: ChatCitation[] }) {
  const [expired, setExpired] = useState<Record<string, boolean>>({});
  const [resolving, setResolving] = useState<string | null>(null);
  const [detail, setDetail] = useState<ResolvedCitation | null>(null);
  const [open, setOpen] = useState(false);

  const handleOpen = async (citation: ChatCitation) => {
    if (expired[citation.ref] || resolving) return;
    setResolving(citation.ref);
    try {
      const res = await apiGet<ResolvedCitation>(
        `/kernel/retrieval/citations/${encodeURIComponent(citation.ref)}`,
        { include_content: 'true' },
      );
      if (res.code === 0 && res.data) {
        if (res.data.deleted) {
          setExpired((prev) => ({ ...prev, [citation.ref]: true }));
          return;
        }
        setDetail(res.data);
        setOpen(true);
      } else if (res.code === 404) {
        // 来源已删除或无权限：按失效展示，不弹错误
        setExpired((prev) => ({ ...prev, [citation.ref]: true }));
      } else {
        toast.error(res.msg || '引用校验失败');
      }
    } catch {
      toast.error('引用校验失败');
    } finally {
      setResolving(null);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs text-muted-foreground">引用</span>
      {citations.map((citation, index) => {
        const isExpired = Boolean(expired[citation.ref]);
        return (
          <button
            key={citation.ref}
            type="button"
            disabled={isExpired || resolving === citation.ref}
            onClick={() => void handleOpen(citation)}
            title={citation.ref}
            className={cn(
              'inline-flex max-w-[260px] items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors',
              isExpired
                ? 'cursor-not-allowed border-dashed text-muted-foreground opacity-70'
                : 'hover:border-primary/50 hover:bg-muted',
            )}
          >
            <span className={cn('font-medium', isExpired && 'line-through')}>[{index + 1}]</span>
            <span className={cn('truncate', isExpired && 'line-through')}>
              {citation.title || citation.ref}
            </span>
            {isExpired ? (
              <span className="shrink-0 text-[10px]">已失效</span>
            ) : resolving === citation.ref ? (
              <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
            ) : (
              <ExternalLink className="h-3 w-3 shrink-0" />
            )}
          </button>
        );
      })}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{detail?.title || '引用来源'}</DialogTitle>
          </DialogHeader>
          {detail && (
            <div className="space-y-3 text-sm">
              <div>
                <p className="text-xs text-muted-foreground">来源编号</p>
                <p className="break-all font-mono text-xs">{detail.ref}</p>
              </div>
              {detail.locator && (
                <div>
                  <p className="text-xs text-muted-foreground">位置</p>
                  <p>{detail.locator}</p>
                </div>
              )}
              <div>
                <p className="text-xs text-muted-foreground">片段</p>
                <p className="max-h-64 overflow-auto whitespace-pre-wrap">
                  {detail.content || detail.snippet || '（无可用内容）'}
                </p>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
