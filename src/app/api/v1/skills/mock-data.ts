import type { Skill, SkillVersion, SkillStatus } from '@/lib/types';

export const mockSkills: Skill[] = [
  {
    id: 'skill-001',
    name: 'code-review',
    description: '专业代码审查技能，支持多种编程语言的代码质量分析、最佳实践建议和安全漏洞检测',
    version: '2.1.0',
    category: 'development',
    tags: ['code', 'review', 'quality', 'security'],
    author: 'platform',
    status: 'published',
    content: `# 代码审查技能

## 概述
本技能提供专业的代码审查能力，支持代码质量分析、最佳实践建议和安全漏洞检测。

## 功能
- 代码风格检查
- 安全漏洞扫描
- 性能优化建议
- 最佳实践指导

## 使用示例
\`\`\`
请审查以下代码...
\`\`\`
`,
    last_modified: '2024-03-20T14:30:00Z',
    references: [],
    scripts: [],
    assets: [],
  },
  {
    id: 'skill-002',
    name: 'data-analysis',
    description: '数据分析技能，提供数据清洗、统计分析、可视化和报告生成能力',
    version: '1.5.2',
    category: 'data',
    tags: ['data', 'analysis', 'statistics', 'visualization'],
    author: 'data-team',
    status: 'published',
    content: '# 数据分析技能\n\n## 功能\n- 数据清洗\n- 统计分析\n- 数据可视化\n',
    last_modified: '2024-03-18T10:15:00Z',
    references: [{ name: 'analysis-guide.md', size: 4096, type: 'reference', updated_at: '2024-03-15T09:00:00Z' }],
    scripts: [{ name: 'clean_data.py', size: 2048, type: 'script', updated_at: '2024-03-10T11:00:00Z' }],
    assets: [],
  },
  {
    id: 'skill-003',
    name: 'customer-service',
    description: '客服技能，处理常见客户问题、订单查询和售后服务',
    version: '3.0.0',
    category: 'business',
    tags: ['customer-service', 'support', 'FAQ'],
    author: 'service-team',
    status: 'published',
    content: '# 客服技能\n\n## 职责\n- 解答客户常见问题\n- 处理订单查询\n- 售后服务支持\n',
    last_modified: '2024-03-19T16:45:00Z',
    references: [],
    scripts: [],
    assets: [],
  },
  {
    id: 'skill-004',
    name: 'doc-translator',
    description: '文档翻译技能，支持中英互译，保持技术术语准确性和文档格式',
    version: '1.0.0',
    category: 'language',
    tags: ['translation', 'documentation', 'i18n'],
    author: 'lang-team',
    status: 'draft',
    content: '# 文档翻译技能（草稿）\n\n开发中...\n',
    last_modified: '2024-03-21T09:00:00Z',
    references: [],
    scripts: [],
    assets: [],
  },
  {
    id: 'skill-005',
    name: 'sql-assistant',
    description: 'SQL 编写助手，帮助生成、优化和解释 SQL 查询语句',
    version: '2.0.1',
    category: 'development',
    tags: ['sql', 'database', 'query'],
    author: 'dba-team',
    status: 'published',
    content: '# SQL 助手技能\n\n## 支持的数据库\n- PostgreSQL\n- MySQL\n- SQL Server\n',
    last_modified: '2024-03-17T13:20:00Z',
    references: [],
    scripts: [],
    assets: [],
  },
  {
    id: 'skill-006',
    name: 'marketing-copy',
    description: '营销文案生成技能，支持各种场景的创意文案撰写',
    version: '0.9.0',
    category: 'marketing',
    tags: ['marketing', 'copywriting', 'creative'],
    author: 'marketing',
    status: 'draft',
    content: '# 营销文案技能（草稿）\n\n待完善...\n',
    last_modified: '2024-03-22T11:30:00Z',
    references: [],
    scripts: [],
    assets: [],
  },
];

export const mockVersions: Record<string, SkillVersion[]> = {
  'skill-001': [
    { version: '2.1.0', changelog: '新增安全漏洞检测功能', author: 'platform', created_at: '2024-03-20T14:30:00Z' },
    { version: '2.0.0', changelog: '重构审查逻辑，支持多语言', author: 'platform', created_at: '2024-02-15T10:00:00Z' },
    { version: '1.5.0', changelog: '新增性能优化建议', author: 'dev-team', created_at: '2024-01-20T08:00:00Z' },
  ],
  'skill-002': [
    { version: '1.5.2', changelog: '修复统计计算 bug', author: 'data-team', created_at: '2024-03-18T10:15:00Z' },
    { version: '1.5.0', changelog: '新增可视化支持', author: 'data-team', created_at: '2024-02-28T09:00:00Z' },
  ],
};

export const categories = [
  { id: 'development', name: '开发' },
  { id: 'data', name: '数据' },
  { id: 'business', name: '业务' },
  { id: 'language', name: '语言' },
  { id: 'marketing', name: '营销' },
];

let nextSkillId = 7;

export function getNextSkillId() {
  return `skill-${String(nextSkillId++).padStart(3, '0')}`;
}

export type { SkillStatus };
