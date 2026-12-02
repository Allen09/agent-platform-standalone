'use client';

import { create } from 'zustand';
import { apiGet, apiPost, apiFetch } from '@/lib/api';
import { toast } from 'sonner';

export interface ChatSession {
  id: string;
  title: string;
  model: string;
  system_prompt: string;
  agent_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ChatAgent {
  id: string;
  name: string;
  icon?: string;
  description?: string;
  callable: boolean;
  status: string;
}

export interface ChatCitation {
  ref: string;
  kind?: string;
  title?: string;
  locator?: string;
  hash?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  citations?: ChatCitation[];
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
  models: string[]; // 可用模型列表
  currentModel: string;
  agents: ChatAgent[]; // 可选智能体
  currentAgentId: string | null;

  // actions
  loadSessions: () => Promise<void>;
  loadMessages: (sessionId: string) => Promise<void>;
  loadModels: () => Promise<void>;
  loadAgents: () => Promise<void>;
  setActiveSession: (id: string) => Promise<void>;
  createSession: (model?: string) => Promise<string>;
  renameSession: (id: string, name: string) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  changeModel: (model: string) => Promise<void>;
  changeAgent: (agentId: string | null) => Promise<void>;
  sendMessage: (content: string) => Promise<void>;
}

export const useChatStore = create<ChatState>((set, get) => ({
  sessions: [],
  activeSessionId: null,
  messages: [],
  isStreaming: false,
  models: ['default-model'],
  currentModel: 'default-model',
  agents: [],
  currentAgentId: null,

  loadModels: async () => {
    try {
      // 1. 平台侧 models 表（仅 enabled，model_name 是发给模型服务的实际 model id）
      let platformModels: string[] = [];
      try {
        const mRes = await apiGet<Array<{ model_name: string; enabled: boolean }>>('/models');
        if (mRes.code === 0) {
          platformModels = (mRes.data || [])
            .filter((m) => m.enabled && m.model_name)
            .map((m) => m.model_name);
        }
      } catch { /* 平台 models 加载失败时忽略 */ }

      // 2. 平台侧 model_aliases（仅启用）
      let aliasModels: string[] = [];
      try {
        const aliasRes = await apiGet<Array<{ alias: string; enabled: boolean }>>('/model-aliases');
        if (aliasRes.code === 0) {
          aliasModels = (aliasRes.data || [])
            .filter((a) => a.enabled)
            .map((a) => a.alias);
        }
      } catch { /* 允许别名加载失败 */ }

      // 3. 合并去重：别名优先（语义化），平台 models 次之
      const seen = new Set<string>();
      const merged: string[] = [];
      for (const id of [...aliasModels, ...platformModels]) {
        if (id && !seen.has(id)) {
          seen.add(id);
          merged.push(id);
        }
      }

      set({ models: merged.length > 0 ? merged : ['default-model'] });
      // 如果当前选中已不在列表，切换到第一个
      const cur = get().currentModel;
      if (cur && !merged.includes(cur) && merged.length > 0) {
        set({ currentModel: merged[0] });
      }
    } catch (err) {
      console.warn('加载模型列表失败', err);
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

  loadAgents: async () => {
    try {
      const res = await apiGet<{
        list: Array<{
          id: string;
          name: string;
          description?: string;
          status: string;
          config?: { icon?: string; callable?: boolean };
        }>;
      }>('/agents', { page_size: 100 });
      if (res.code === 0) {
        const agents: ChatAgent[] = (res.data?.list || []).map((a) => ({
          id: a.id,
          name: a.name,
          icon: a.config?.icon,
          description: a.description,
          callable: Boolean(a.config?.callable),
          status: a.status,
        }));
        set({ agents });
        const cur = get().currentAgentId;
        if (cur && !agents.some((a) => a.id === cur)) {
          set({ currentAgentId: null });
        }
      }
    } catch {
      /* 智能体加载失败时保持通用助手 */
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
      set({
        currentModel: session.model || 'default-model',
        currentAgentId: session.agent_id || null,
      });
    }
    await get().loadMessages(id);
  },

  createSession: async (model?: string) => {
    const useModel = model || get().currentModel || 'default-model';
    const agentId = get().currentAgentId;
    try {
      const res = await apiPost<ChatSession>('/chat/sessions', {
        title: '新会话',
        model: useModel,
        agent_id: agentId,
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

  changeAgent: async (agentId: string | null) => {
    set({ currentAgentId: agentId });
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    // 同步更新会话绑定的智能体
    try {
      await apiFetch(`/chat/sessions/${sessionId}`, {
        method: 'PATCH',
        body: JSON.stringify({ agent_id: agentId }),
      });
      set((state) => ({
        sessions: state.sessions.map((s) =>
          s.id === sessionId ? { ...s, agent_id: agentId } : s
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

          if (eventType === 'citations') {
            try {
              const payload = JSON.parse(dataStr) as { citations?: ChatCitation[] };
              const list = Array.isArray(payload.citations) ? payload.citations : [];
              // 只展示正文实际引用到的来源；模型未引用时退回展示全部检索来源
              const usedRefs = new Set(
                Array.from(fullContent.matchAll(/\[\[cite:([^\]]+)\]\]/g)).map((m) => m[1].trim()),
              );
              const visible =
                usedRefs.size > 0 ? list.filter((item) => usedRefs.has(item.ref)) : list;
              if (visible.length > 0) {
                set((s) => ({
                  messages: s.messages.map((m) =>
                    m.id === assistantMsg.id ? { ...m, citations: visible } : m
                  ),
                }));
              }
            } catch {
              // 忽略无法解析的引用事件
            }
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
