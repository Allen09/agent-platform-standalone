import type { ModelAlias, VirtualKey } from '@/lib/types';

// 别名 mock 数据
export const mockAliases: ModelAlias[] = [
  {
    id: 'alias-001',
    alias: 'default-model',
    description: '默认模型，适用于通用对话场景',
    models: [
      { model_id: 'model-001', model_name: 'GPT-4o', weight: 70, priority: 1 },
      { model_id: 'model-003', model_name: 'Claude 3.5 Sonnet', weight: 30, priority: 2 },
    ],
    created_at: '2024-01-16T10:00:00Z',
  },
  {
    id: 'alias-002',
    alias: 'fast-model',
    description: '快速响应模型，用于简单任务',
    models: [
      { model_id: 'model-002', model_name: 'GPT-4o Mini', weight: 100, priority: 1 },
    ],
    created_at: '2024-02-12T08:00:00Z',
  },
  {
    id: 'alias-003',
    alias: 'coding-model',
    description: '代码生成专用模型',
    models: [
      { model_id: 'model-001', model_name: 'GPT-4o', weight: 60, priority: 1 },
      { model_id: 'model-003', model_name: 'Claude 3.5 Sonnet', weight: 40, priority: 2 },
    ],
    created_at: '2024-02-20T11:00:00Z',
  },
];

// 虚拟密钥 mock 数据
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

let nextAliasId = 4;
let nextKeyId = 4;

export function getNextAliasId() {
  return `alias-${String(nextAliasId++).padStart(3, '0')}`;
}
export function getNextKeyId() {
  return `vk-${String(nextKeyId++).padStart(3, '0')}`;
}
