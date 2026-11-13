-- 提议仲裁结论锁定：记录仲裁时策略正文的内容摘要。
-- 执行前重新加载策略并比对；正文被修改或灰度修订切换后，旧提议不能直接执行。
ALTER TABLE kernel_proposals
  ADD COLUMN IF NOT EXISTS policy_digest text;

COMMENT ON COLUMN kernel_proposals.policy_digest IS '仲裁时策略正文摘要（sha256），执行前比对；不一致需重新仲裁/报批';
