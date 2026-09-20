'use client';

import { ChatSidebar } from './chat-sidebar';
import { ChatMain } from './chat-main';

export default function ChatPage() {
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
