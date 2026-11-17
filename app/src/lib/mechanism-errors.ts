/**
 * 机理模型公共错误类型（独立文件，避免 mechanism.ts 与 runtime/数据源模块循环依赖）。
 */

export interface ValidationIssue {
  level: 'error' | 'warning';
  code: string;
  field?: string;
  message: string;
}

export class MechanismError extends Error {
  status: number;
  issues?: ValidationIssue[];

  constructor(message: string, status = 400, issues?: ValidationIssue[]) {
    super(message);
    this.name = 'MechanismError';
    this.status = status;
    this.issues = issues;
  }
}
