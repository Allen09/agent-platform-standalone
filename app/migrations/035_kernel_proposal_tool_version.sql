-- 工具契约版本化：记录提议创建时引用的工具版本。
-- 执行前与当前准入清单中的工具版本比对；不一致（含工具已下线）则拒绝执行，需重新提议。
ALTER TABLE kernel_proposals
  ADD COLUMN IF NOT EXISTS tool_version text;

COMMENT ON COLUMN kernel_proposals.tool_version IS '提议引用工具的契约版本（manifest.tools[].version）；执行前比对，不一致需重新提议';
