-- 智能体升级：支持纯提示词智能体（不绑定工作流），并让对话会话可关联智能体
-- 1) agents.workflow_id 改为可空：新建智能体只配置提示词/工具，不再强制绑定工作流
ALTER TABLE public.agents ALTER COLUMN workflow_id DROP NOT NULL;

-- 2) chat_sessions 关联智能体：对话时按智能体的提示词/工具运行
ALTER TABLE public.chat_sessions ADD COLUMN IF NOT EXISTS agent_id TEXT;

CREATE INDEX IF NOT EXISTS idx_chat_sessions_agent ON public.chat_sessions(agent_id);
