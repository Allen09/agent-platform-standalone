import type { VirtualKey } from '@/lib/types';

export const mockVirtualKeys: VirtualKey[] = [
  {
    id: 'vk-001',
    key: 'sk-proj-abc123def456ghi789',
    name: '团队 A 生产密钥',
    team_id: 'team-a',
    monthly_budget: 5000,
    used_budget: 3248.5,
    call_count: 125430,
    enabled: true,
    created_at: '2024-01-15T10:00:00Z',
    expires_at: '2024-12-31T23:59:59Z',
  },
  {
    id: 'vk-002',
    key: 'sk-proj-xyz987uvw654rts321',
    name: '测试环境密钥',
    user_id: 'user-001',
    monthly_budget: 200,
    used_budget: 45.2,
    call_count: 3200,
    enabled: true,
    created_at: '2024-02-01T08:00:00Z',
  },
  {
    id: 'vk-003',
    key: 'sk-proj-mno456pqr789stu012',
    name: '数据分析团队',
    team_id: 'team-data',
    monthly_budget: 2000,
    used_budget: 1890.3,
    call_count: 45600,
    enabled: false,
    created_at: '2024-02-15T13:00:00Z',
  },
];

let nextKeyId = 4;

export function getNextKeyId() {
  return `vk-${String(nextKeyId++).padStart(3, '0')}`;
}
