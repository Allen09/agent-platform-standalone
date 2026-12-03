'use client';

import { useEffect, useState } from 'react';

export interface CurrentUser {
  id: string;
  email: string;
  display_name: string;
  role: 'admin' | 'member' | 'viewer';
  assigned_role?: 'admin' | 'member' | 'viewer' | 'support' | 'compliance' | 'quality_admin';
  permissions?: string[];
  status: string;
  team_id?: string | null;
}

// 模块级缓存：所有页面共享同一次 /api/v1/auth/me 结果，避免每个组件重复请求
let cachedUser: CurrentUser | null = null;
let inflight: Promise<CurrentUser | null> | null = null;

async function loadCurrentUser(): Promise<CurrentUser | null> {
  if (cachedUser) return cachedUser;
  if (!inflight) {
    inflight = fetch('/api/v1/auth/me')
      .then((r) => r.json())
      .then((data) => {
        if (data?.code === 0 && data.data?.role) {
          cachedUser = data.data as CurrentUser;
          return cachedUser;
        }
        return null;
      })
      .catch(() => null)
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** 读取当前登录用户（复用现有 GET /api/v1/auth/me，模块级缓存去重） */
export function useCurrentUser(): { user: CurrentUser | null; loading: boolean } {
  const [user, setUser] = useState<CurrentUser | null>(cachedUser);
  const [loading, setLoading] = useState(!cachedUser);

  useEffect(() => {
    let alive = true;
    if (cachedUser) {
      setUser(cachedUser);
      setLoading(false);
      return;
    }
    void loadCurrentUser().then((u) => {
      if (!alive) return;
      setUser(u);
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, []);

  return { user, loading };
}
