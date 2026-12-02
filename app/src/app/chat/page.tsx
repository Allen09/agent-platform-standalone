'use client';

import { useEffect } from 'react';
import { ChatSidebar } from './chat-sidebar';
import { ChatMain } from './chat-main';
import { useChatStore } from './chat-store';

export default function ChatPage() {
  const { loadModels, loadAgents } = useChatStore();

  useEffect(() => {
    loadModels();
    loadAgents();
  }, [loadModels, loadAgents]);

  return (
    <div className="h-full flex">
      {/* 左侧历史会话 */}
      <div className="w-72 flex-shrink-0">
        <ChatSidebar />
      </div>

      {/* 主聊天区 */}
      <ChatMain />
    </div>
  );
}
