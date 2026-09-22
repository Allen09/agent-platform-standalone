'use client';

import { create } from 'zustand';
import { apiGet, apiPost, apiFetch } from '@/lib/api';
import { toast } from 'sonner';

export interface ChatSession {
  id: string;
  title: string;
  model: string;
  system_prompt: string;
  created_at: string;
  updated_at: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  model?: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  latency_ms?: number;
  created_at: string;
}

interface ChatState {
  sessions: ChatSession[];
  activeSessionId: string | null;
  messages: ChatMessage[];
  isStreaming: boolean;
  models: string[]; // 网关可用模型列表
  currentModel: string;

  // actions
  loadSessions: () => Promise<void>;
  loadMessages: (sessionId: string) => Promise<void>;
  loadModels: () => Promise<void>;
  setActiveSession: (id: string) => Promise<void>;
  createSession: (model?: string) => Promise<string>;
  renameSession: (id: string, name: string) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  changeModel: (model: string) => Promise<void>;
  sendMessage: (content: string) => Promise<void>;
}

export const useChatStore = create<ChatState>((set, get) => ({
  sessions: [],
  activeSessionId: null,
  messages: [],
  isStreaming: false,
  models: ['deepseek-chat'],
  currentModel: 'deepseek-chat',

  loadModels: async () => {
    try {
      const res = await apiGet<{ models: Array<{ id: string }> }>('/gateway/health');
      if (res.code === 0 && res.data?.models) {
        const ids = res.data.models.map((m) => m.id);
        set({ models: ids.length > 0 ? ids : ['deepseek-chat'] });
      }
    } catch (err) {
      console.warn('加载网关模型列表失败', err);
    }
  },

  loadSessions: async () => {
    try {
      const res = await apiGet<ChatSession[]>('/chat/sessions');
      if (res.code === 0) {
        set({ sessions: res.data });
      }
    } catch {
      toast.error('加载会话列表失败');
    }
  },

  loadMessages: async (sessionId: string) => {
    try {
      const res = await apiGet<ChatMessage[]>(`/chat/sessions/${sessionId}/messages`);
      if (res.code === 0) {
        set({ messages: res.data });
      }
    } catch {
      toast.error('加载消息失败');
    }
  },

  setActiveSession: async (id: string) => {
    set({ activeSessionId: id });
    const session = get().sessions.find((s) => s.id === id);
    if (session) {
      set({ currentModel: session.model || 'deepseek-chat' });
    }
    await get().loadMessages(id);
  },

  createSession: async (model?: string) => {
    const useModel = model || get().currentModel || 'deepseek-chat';
    try {
      const res = await apiPost<ChatSession>('/chat/sessions', {
        title: '新会话',
        model: useModel,
      });
      if (res.code === 0 && res.data) {
        const newSession = res.data;
        set((state) => ({
          sessions: [newSession, ...state.sessions],
          activeSessionId: newSession.id,
          messages: [],
          currentModel: newSession.model || useModel,
        }));
        return newSession.id;
      }
      toast.error('创建会话失败');
      return '';
    } catch {
      toast.error('创建会话失败');
      return '';
    }
  },

  renameSession: async (id: string, name: string) => {
    try {
      const res = await apiFetch(`/chat/sessions/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: name }),
      });
      if (res.code === 0) {
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === id ? { ...s, title: name } : s
          ),
        }));
      } else {
        toast.error(res.msg);
      }
    } catch {
      toast.error('重命名失败');
    }
  },

  deleteSession: async (id: string) => {
    try {
      const res = await apiFetch(`/chat/sessions/${id}`, { method: 'DELETE' });
      if (res.code === 0) {
        const sessions = get().sessions.filter((s) => s.id !== id);
        const activeSessionId = get().activeSessionId === id
          ? sessions[0]?.id || null
          : get().activeSessionId;
        set({ sessions, activeSessionId });
        if (get().activeSessionId !== activeSessionId) {
          if (activeSessionId) {
            await get().loadMessages(activeSessionId);
          } else {
            set({ messages: [] });
          }
        }
      } else {
        toast.error(res.msg);
      }
    } catch {
      toast.error('删除失败');
    }
  },

  changeModel: async (model: string) => {
    set({ currentModel: model });
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    // 同步更新会话 model
    try {
      await apiFetch(`/chat/sessions/${sessionId}`, {
        method: 'PATCH',
        body: JSON.stringify({ model }),
      });
      set((state) => ({
        sessions: state.sessions.map((s) =>
          s.id === sessionId ? { ...s, model } : s
        ),
      }));
    } catch {
      // 静默失败
    }
  },

  sendMessage: async (content: string) => {
    const state = get();
    if (state.isStreaming) return;

    let sessionId = state.activeSessionId;

    // 若无当前会话，先创建一个
    if (!sessionId) {
      sessionId = await get().createSession();
      if (!sessionId) return;
    }

    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      content,
      created_at: new Date().toISOString(),
    };

    const assistantMsg: ChatMessage = {
      id: `assistant-${Date.now()}`,
      role: 'assistant',
      content: '',
      created_at: new Date().toISOString(),
    };

    set({
      messages: [...get().messages, userMsg, assistantMsg],
      isStreaming: true,
    });

    try {
      const model = get().currentModel;
      const resp = await fetch(`/api/v1/chat/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId, message: content, model }),
      });

      if (!resp.ok || !resp.body) {
        let errMsg = '请求失败，请稍后重试';
        try {
          const data = await resp.json();
          if (data.msg) errMsg = data.msg;
        } catch { /* noop */ }
        throw new Error(errMsg);
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let fullContent = '';
      let hasError = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value, { stream: true });
        buffer += chunk;

        const events = buffer.split('\n\n');
        buffer = events.pop() || '';

        for (const ev of events) {
          const lines = ev.split('\n');
          let eventType = 'message';
          let dataStr = '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            if (trimmed.startsWith('event: ')) {
              eventType = trimmed.slice(7).trim();
            } else if (trimmed.startsWith('data: ')) {
              dataStr = trimmed.slice(6).trim();
            }
          }

          if (eventType === 'error') {
            try {
              const errData = JSON.parse(dataStr);
              toast.error(errData.message || '调用失败');
            } catch {
              toast.error(dataStr || '调用失败');
            }
            hasError = true;
            continue;
          }

          if (!dataStr || dataStr === '[DONE]') continue;

          try {
            const data = JSON.parse(dataStr);
            const delta = data.choices?.[0]?.delta;
            if (delta?.content && typeof delta.content === 'string') {
              fullContent += delta.content;
              set((s) => ({
                messages: s.messages.map((m) =>
                  m.id === assistantMsg.id
                    ? { ...m, content: fullContent }
                    : m
                ),
              }));
            }
          } catch {
            // 忽略非 JSON 数据
          }
        }
      }

      if (hasError && !fullContent) {
        set((s) => ({
          messages: s.messages.filter((m) => m.id !== assistantMsg.id),
        }));
      }

      // 刷新会话列表（标题可能已自动更新）
      get().loadSessions();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '发送失败';
      toast.error(msg);
      // 移除空的助手消息
      set((s) => ({
        messages: s.messages.filter((m) => m.id !== assistantMsg.id),
      }));
    } finally {
      set({ isStreaming: false });
    }
  },
}));
