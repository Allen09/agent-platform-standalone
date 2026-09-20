'use client';

import { create } from 'zustand';
import type { ChatMessage, ChatSession, ToolCall } from '@/lib/types';

interface ChatState {
  sessions: ChatSession[];
  activeSessionId: string | null;
  messages: ChatMessage[];
  isStreaming: boolean;

  // actions
  setActiveSession: (id: string) => void;
  createSession: () => void;
  renameSession: (id: string, name: string) => void;
  deleteSession: (id: string) => void;
  sendMessage: (content: string) => Promise<void>;
  clearMessages: () => void;
}

// 模拟会话数据
const mockSessions: ChatSession[] = [
  {
    id: 'sess-001',
    title: '代码优化咨询',
    updated_at: '2024-01-15T10:30:00Z',
    message_count: 12,
  },
  {
    id: 'sess-002',
    title: '数据分析报告',
    updated_at: '2024-01-14T15:20:00Z',
    message_count: 8,
  },
  {
    id: 'sess-003',
    title: '新功能方案讨论',
    updated_at: '2024-01-13T09:00:00Z',
    message_count: 25,
  },
];

const mockMessages: ChatMessage[] = [
  {
    id: 'msg-001',
    role: 'user',
    content: '你好，请帮我分析一下这段代码的性能问题',
    created_at: '2024-01-15T10:30:00Z',
  },
  {
    id: 'msg-002',
    role: 'assistant',
    content: '好的，我来帮你分析。首先让我查看一下你的代码...',
    created_at: '2024-01-15T10:30:05Z',
    tool_calls: [
      {
        id: 'call-001',
        name: 'code_analyzer',
        arguments: { file: 'index.ts', mode: 'performance' },
        status: 'success',
        result: '{ "issues": ["循环内重复计算", "未使用缓存"], "suggestions": ["提取公共计算到循环外", "使用 Memoization"] }',
      },
    ],
  },
];

export const useChatStore = create<ChatState>((set, get) => ({
  sessions: mockSessions,
  activeSessionId: 'sess-001',
  messages: mockMessages,
  isStreaming: false,

  setActiveSession: (id) => {
    set({ activeSessionId: id });
    // 加载对应会话的消息（模拟）
    if (id === 'sess-001') {
      set({ messages: mockMessages });
    } else {
      set({ messages: [] });
    }
  },

  createSession: () => {
    const newId = `sess-${Date.now()}`;
    const newSession: ChatSession = {
      id: newId,
      title: '新会话',
      updated_at: new Date().toISOString(),
      message_count: 0,
    };
    set({
      sessions: [newSession, ...get().sessions],
      activeSessionId: newId,
      messages: [],
    });
  },

  renameSession: (id, name) => {
    set({
      sessions: get().sessions.map((s) =>
        s.id === id ? { ...s, title: name } : s
      ),
    });
  },

  deleteSession: (id) => {
    const sessions = get().sessions.filter((s) => s.id !== id);
    const activeSessionId = get().activeSessionId === id
      ? sessions[0]?.id || null
      : get().activeSessionId;
    set({ sessions, activeSessionId });
    if (get().activeSessionId !== activeSessionId) {
      set({ messages: [] });
    }
  },

  sendMessage: async (content) => {
    const userMsg: ChatMessage = {
      id: `msg-${Date.now()}`,
      role: 'user',
      content,
      created_at: new Date().toISOString(),
    };

    const assistantMsg: ChatMessage = {
      id: `msg-${Date.now() + 1}`,
      role: 'assistant',
      content: '',
      created_at: new Date().toISOString(),
      tool_calls: [],
    };

    set({
      messages: [...get().messages, userMsg, assistantMsg],
      isStreaming: true,
    });

    // 模拟工具调用
    await new Promise((resolve) => setTimeout(resolve, 500));
    const toolCall: ToolCall = {
      id: `call-${Date.now()}`,
      name: 'knowledge_search',
      arguments: { query: content, limit: 3 },
      status: 'running',
    };
    set({
      messages: get().messages.map((m) =>
        m.id === assistantMsg.id
          ? { ...m, tool_calls: [toolCall] }
          : m
      ),
    });

    // 工具调用完成
    await new Promise((resolve) => setTimeout(resolve, 800));
    set({
      messages: get().messages.map((m) =>
        m.id === assistantMsg.id
          ? {
              ...m,
              tool_calls: m.tool_calls?.map((tc) =>
                tc.id === toolCall.id
                  ? {
                      ...tc,
                      status: 'success',
                      result: '[\n  { "title": "相关文档1", "snippet": "...内容摘要..." },\n  { "title": "相关文档2", "snippet": "...内容摘要..." }\n]',
                    }
                  : tc
              ),
            }
          : m
      ),
    });

    // 模拟流式回复
    const fullResponse = `好的，我已经分析了你的问题「${content}」。\n\n基于知识库搜索结果，我为你整理了以下建议：\n\n1. **理解需求**：首先明确问题的核心要点\n2. **分析方案**：对比多种可能的实现路径\n3. **执行验证**：通过测试确保方案有效性\n\n如果你需要更详细的解释或有其他问题，请随时告诉我！`;

    for (let i = 0; i < fullResponse.length; i += 3) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const currentContent = fullResponse.slice(0, i + 3);
      set({
        messages: get().messages.map((m) =>
          m.id === assistantMsg.id ? { ...m, content: currentContent } : m
        ),
      });
    }

    set({ isStreaming: false });

    // 更新会话信息
    set({
      sessions: get().sessions.map((s) =>
        s.id === get().activeSessionId
          ? { ...s, message_count: s.message_count + 2, updated_at: new Date().toISOString(), title: s.title === '新会话' ? content.slice(0, 20) : s.title }
          : s
      ),
    });
  },

  clearMessages: () => set({ messages: [] }),
}));
