import type { ApprovalRecord } from '@/kernel/contracts';

/**
 * 形态 E（人在环审批）契约。
 * 审批不是独立的业务对象，而是形态 A 的一次等待态：决定后由 E 负责恢复 A 的 run。
 */
export interface DecideApprovalInput {
  approvalId: string;
  decision: 'approve' | 'reject';
  comment?: string;
  modifications?: Record<string, unknown>;
  expectedVersion?: number;
}

export interface DecideApprovalResult {
  approval: ApprovalRecord;
  run: {
    runId: string;
    resumed: boolean;
    status?: string;
    error?: string;
  };
  handlerResult?: unknown;
}

export interface SweepResult {
  claimedJobs: number;
  scanned: number;
  decided: number;
  escalated: number;
  skipped: number;
  errors: string[];
}
