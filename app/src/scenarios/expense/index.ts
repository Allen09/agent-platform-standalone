import type { ScenarioManifest, ScenarioPack } from '@/kernel/contracts';
import manifestJson from './manifest.json';
import { ensureExpenseWorkflowDefinition } from './definitions/fill-workflow';
import { onApproval } from './handlers/on-approval';
import { onBatchRecheck } from './handlers/on-batch';
import { onBoundedReview } from './handlers/on-bounded';
import {
  onCompensationReview,
  onHoldBudget,
  onPostVoucher,
  undoBudgetHold,
  undoVoucherPost,
} from './handlers/on-compensation';
import { onEnter, onFillFinalize, onVerifyPostFinalize } from './handlers/on-enter';
import {
  onResumeDemo,
  onResumeDemoFinalize,
  onResumeHold,
  onResumeProbe,
  onResumeVoucher,
  undoResumeHold,
  undoResumeProbe,
  undoResumeVoucher,
} from './handlers/on-resume';
import { preflightDraftVoucher } from './handlers/preflight-draft-voucher';
import { readbackDraftVoucher } from './handlers/readback-draft-voucher';
import { EXPENSE_EVENT_KEY, onEventReactor } from './handlers/on-event';
import { onSafeRevert } from './handlers/on-safe-revert';
import { expenseTools } from './tools';

/**
 * 报销场景包：新增场景只提供 manifest + handlers + definitions，
 * 不修改 kernel / shapes 任何代码。
 */
export const expenseManifest = manifestJson as unknown as ScenarioManifest;

export const expensePack: ScenarioPack = {
  manifest: expenseManifest,
  handlers: {
    on_enter: onEnter,
    on_fill_finalize: onFillFinalize,
    on_verify_post_finalize: onVerifyPostFinalize,
    on_approval: onApproval,
    on_bounded_review: onBoundedReview,
    on_event_reactor: onEventReactor,
    on_batch_recheck: onBatchRecheck,
    on_compensation_review: onCompensationReview,
    on_hold_budget: onHoldBudget,
    on_post_voucher: onPostVoucher,
    on_resume_hold: onResumeHold,
    on_resume_probe: onResumeProbe,
    on_resume_voucher: onResumeVoucher,
    on_resume_demo: onResumeDemo,
    on_resume_demo_finalize: onResumeDemoFinalize,
    on_safe_revert: onSafeRevert,
  },
  tools: expenseTools,
  readbacks: {
    'expense.draft_voucher': readbackDraftVoucher,
  },
  preflights: {
    'expense.draft_voucher': preflightDraftVoucher,
  },
  subscriptions: [EXPENSE_EVENT_KEY],
  compensations: {
    undo_budget_hold: undoBudgetHold,
    undo_voucher_post: undoVoucherPost,
    undo_resume_hold: undoResumeHold,
    undo_resume_probe: undoResumeProbe,
    undo_resume_voucher: undoResumeVoucher,
  },
  ensureDefinitions: ensureExpenseWorkflowDefinition,
};
