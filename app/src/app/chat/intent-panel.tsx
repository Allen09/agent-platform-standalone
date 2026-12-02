'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Loader2, PlayCircle, ShieldAlert, CheckCircle2, XCircle, ChevronDown, ChevronUp } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { ApprovalCardView, type ApprovalCardShape } from '@/components/kernel/approval-card';
import { toast } from 'sonner';

interface ScenarioCandidate {
  scenario_key: string;
  version: string;
  primary_shape: string;
  score: number;
  reasons: string[];
}

interface IntentResponse {
  stage: 'needs_scenario' | 'needs_params' | 'executed' | 'awaiting_approval' | 'rejected';
  needs_confirmation?: boolean;
  reason?: string;
  message?: string;
  candidates?: ScenarioCandidate[];
  scenario?: { scenario_key: string; version: string; primary_shape: string };
  params?: Record<string, unknown>;
  missing?: string[];
  decision?: string;
  instance_id?: string | null;
  approval_id?: string | null;
  state?: string | null;
  proposal?: { id: string; policyDecision?: string | null; arbitration?: { constraintNote?: string | null } | null };
}

interface Envelope {
  code: number;
  msg?: string;
  data: IntentResponse | null;
}

interface ApprovalCardDetail {
  id: string;
  instance_id: string;
  scenario_key: string;
  node_id: string;
  status: string;
  prompt: string | null;
  draft_version: number;
  deadline_at: string | null;
  payload: { card?: ApprovalCardShape } & Record<string, unknown>;
}

async function postIntent(payload: Record<string, unknown>): Promise<IntentResponse> {
  const response = await fetch('/api/v1/kernel/intents', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = (await response.json().catch(() => null)) as Envelope | null;
  if (!response.ok || !body || body.code !== 0 || !body.data) {
    throw new Error(body?.msg ?? `请求失败（HTTP ${response.status}）`);
  }
  return body.data;
}

/**
 * 意图入口：一句话 → 场景与入参 → 提议 → 策略仲裁 → 实例。
 *
 * 解析不确定时只展示候选，不自动选；缺参时把缺的字段列出来让人补齐。
 */
export function IntentPanel() {
  const [open, setOpen] = useState(true);
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<IntentResponse | null>(null);
  const [scenarioKey, setScenarioKey] = useState<string>('');
  const [paramsText, setParamsText] = useState('');
  const [error, setError] = useState<string | null>(null);

  // 聊天内联审批卡：待审批时直接在本面板通过/拒绝/修正
  const [approval, setApproval] = useState<ApprovalCardDetail | null>(null);
  const [revised, setRevised] = useState<Record<string, unknown>>({});
  const [comment, setComment] = useState('');
  const [deciding, setDeciding] = useState(false);
  const [approvalNotice, setApprovalNotice] = useState<string | null>(null);

  const loadApproval = async (id: string) => {
    setApprovalNotice(null);
    try {
      const response = await fetch(`/api/v1/kernel/approvals/${id}`, { cache: 'no-store' });
      const body = (await response.json().catch(() => null)) as {
        code: number;
        msg?: string;
        data?: { approval: ApprovalCardDetail };
      } | null;
      if (!response.ok || !body || body.code !== 0 || !body.data) {
        throw new Error(body?.msg ?? `审批单加载失败（HTTP ${response.status}）`);
      }
      const detail = body.data.approval;
      setApproval(detail);
      const card = detail.payload?.card;
      setRevised((card?.current ?? card?.revised ?? card?.original ?? {}) as Record<string, unknown>);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const decide = async (decision: 'approved' | 'rejected') => {
    if (!approval) return;
    setDeciding(true);
    setError(null);
    setApprovalNotice(null);
    try {
      const response = await fetch(`/api/v1/kernel/approvals/${approval.id}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision,
          comment: comment.trim() ? comment.trim() : undefined,
          revised,
          expected_version: approval.draft_version,
        }),
      });
      const body = (await response.json().catch(() => null)) as { code: number; msg?: string } | null;
      if (!response.ok || !body || body.code !== 0) {
        // 无权限统一返回 403（后端已写 denied 审计）；这里只把结果如实告知用户
        throw new Error(
          response.status === 403
            ? body?.msg ?? '无权处理该审批单（403）'
            : body?.msg ?? `请求失败（HTTP ${response.status}）`,
        );
      }
      const nextStatus = decision === 'approved' ? 'approved' : 'rejected';
      setApproval((prev) => (prev ? { ...prev, status: nextStatus } : prev));
      setApprovalNotice(decision === 'approved' ? '审批已通过，修正值已写回' : '审批已拒绝');
      toast.success(decision === 'approved' ? '审批已通过' : '审批已拒绝');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeciding(false);
    }
  };

  const send = async (payload: Record<string, unknown>) => {
    setLoading(true);
    setError(null);
    setApproval(null);
    setApprovalNotice(null);
    setComment('');
    try {
      const data = await postIntent(payload);
      setResult(data);
      if (data.stage === 'needs_params') {
        setScenarioKey(data.scenario?.scenario_key ?? '');
        setParamsText(JSON.stringify(data.params ?? {}, null, 2));
      }
      if (data.stage === 'needs_scenario') {
        toast.info('需要先确认场景');
      }
      if (data.stage === 'executed') {
        toast.success('实例已启动');
      }
      if (data.stage === 'awaiting_approval') {
        toast.info('策略要求人工确认，审批卡已生成');
        if (data.approval_id) void loadApproval(data.approval_id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const parse = () => {
    if (!message.trim()) return;
    setResult(null);
    setParamsText('');
    void send({ message: message.trim() });
  };

  const chooseScenario = (candidate: ScenarioCandidate) => {
    setScenarioKey(candidate.scenario_key);
    void send({ message: message.trim(), scenario_key: candidate.scenario_key });
  };

  const confirm = () => {
    let params: Record<string, unknown>;
    try {
      params = paramsText.trim() ? (JSON.parse(paramsText) as Record<string, unknown>) : {};
    } catch {
      setError('入参不是合法 JSON，请修正后再提交');
      return;
    }
    void send({ message: message.trim(), scenario_key: scenarioKey, params, confirm: true });
  };

  return (
    <Card className="border-dashed">
      <CardHeader className="py-2 px-3 flex flex-row items-center justify-between">
        <CardTitle className="text-sm flex items-center gap-2">
          <PlayCircle className="h-4 w-4 text-blue-500" />
          意图起实例
          <span className="text-xs font-normal text-muted-foreground">
            一句话 → 场景/入参 → 提议 → 策略仲裁 → 实例
          </span>
        </CardTitle>
        <Button size="sm" variant="ghost" onClick={() => setOpen((value) => !value)}>
          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
        </Button>
      </CardHeader>
      {open && (
        <CardContent className="px-3 pb-3 space-y-2">
          <Textarea
            className="min-h-[64px] text-sm"
            placeholder="例如：发起一个需要管理员确认的审批，subject=机房扩容 或 直接写完整场景 key"
            value={message}
            onChange={(event) => setMessage(event.target.value)}
          />
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={parse} disabled={loading || !message.trim()}>
              {loading ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <PlayCircle className="h-3.5 w-3.5 mr-1" />}
              解析并起实例
            </Button>
            {scenarioKey && (
              <Badge variant="outline" className="text-xs">
                场景 {scenarioKey}
              </Badge>
            )}
          </div>
          {error && <div className="text-xs text-red-600">{error}</div>}

          {result?.stage === 'needs_scenario' && (
            <div className="space-y-1">
              <div className="text-xs text-muted-foreground">
                无法唯一确定场景，请选择一个（不会自动猜测）：
              </div>
              {(result.candidates ?? []).length === 0 && (
                <div className="text-xs text-muted-foreground">没有匹配到已启用的场景。</div>
              )}
              <div className="flex flex-wrap gap-2">
                {(result.candidates ?? []).map((candidate) => (
                  <Button
                    key={candidate.scenario_key}
                    size="sm"
                    variant="outline"
                    onClick={() => chooseScenario(candidate)}
                  >
                    {candidate.scenario_key}
                    <span className="ml-2 text-[10px] text-muted-foreground">
                      {candidate.primary_shape} · 置信 {candidate.score}
                    </span>
                  </Button>
                ))}
              </div>
            </div>
          )}

          {result?.stage === 'needs_params' && (
            <div className="space-y-1">
              <div className="text-xs text-amber-600">
                缺少必填入参：{(result.missing ?? []).join('、') || '-'}
              </div>
              <Textarea
                className="min-h-[120px] font-mono text-xs"
                value={paramsText}
                onChange={(event) => setParamsText(event.target.value)}
              />
              <Button size="sm" onClick={confirm} disabled={loading}>
                确认并起实例
              </Button>
            </div>
          )}

          {result?.stage === 'executed' && (
            <div className="rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs text-emerald-800 space-y-1">
              <div className="flex items-center gap-1 font-medium">
                <CheckCircle2 className="h-3.5 w-3.5" />
                实例已启动（策略放行）
              </div>
              <div>实例：{result.instance_id ?? '-'}</div>
              <div>状态：{result.state ?? '-'}</div>
              {result.proposal?.id && (
                <div>
                  提议：
                  <Link
                    className="text-blue-600 underline"
                    href={`/kernel/proposals/${result.proposal.id}`}
                  >
                    {result.proposal.id}
                  </Link>
                </div>
              )}
            </div>
          )}

          {result?.stage === 'awaiting_approval' && (
            <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 space-y-2">
              <div className="flex items-center gap-1 font-medium">
                <ShieldAlert className="h-3.5 w-3.5" />
                策略要求人工确认，审批卡已生成
              </div>
              <div>实例：{result.instance_id ?? '-'}</div>
              <div className="flex flex-wrap items-center gap-3">
                <span>审批单：{result.approval_id ?? '-'}</span>
                {result.proposal?.id && (
                  <Link
                    className="text-blue-600 underline"
                    href={`/kernel/proposals/${result.proposal.id}`}
                  >
                    查看提议详情
                  </Link>
                )}
                {result.proposal?.arbitration?.constraintNote && (
                  <span>（{result.proposal.arbitration.constraintNote}）</span>
                )}
              </div>

              {approvalNotice && (
                <div className="rounded border border-emerald-300 bg-emerald-50 px-2 py-1 text-emerald-700">
                  {approvalNotice}
                </div>
              )}

              {approval ? (
                approval.status === 'pending' ? (
                  <div className="space-y-2 rounded-md border border-amber-200 bg-white/70 p-2">
                    {approval.prompt && (
                      <p className="text-amber-800">{approval.prompt}</p>
                    )}
                    {approval.payload?.card ? (
                      <ApprovalCardView
                        card={approval.payload.card}
                        value={revised}
                        disabled={deciding}
                        onChange={setRevised}
                      />
                    ) : (
                      <div className="rounded border border-dashed p-2 text-muted-foreground">
                        该审批没有审批卡，请按提示人工判断。
                      </div>
                    )}
                    <Textarea
                      className="min-h-[52px] text-xs"
                      placeholder="审批意见（可选，写入审计）"
                      value={comment}
                      onChange={(event) => setComment(event.target.value)}
                      disabled={deciding}
                    />
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        disabled={deciding}
                        onClick={() => void decide('approved')}
                      >
                        {deciding ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : null}
                        通过
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={deciding}
                        onClick={() => void decide('rejected')}
                      >
                        拒绝
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="text-amber-700">
                    审批已完成：{approval.status === 'approved' ? '通过' : '拒绝'}
                  </div>
                )
              ) : (
                <div className="text-amber-700">
                  {result.approval_id
                    ? '正在加载审批卡…（无权限时后端返回 403 并写 denied 审计）'
                    : '未返回审批单 id，请到「治理内核 → 审批待办」处理。'}
                </div>
              )}
            </div>
          )}

          {result?.stage === 'rejected' && (
            <div className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800 space-y-1">
              <div className="flex items-center gap-1 font-medium">
                <XCircle className="h-3.5 w-3.5" />
                策略拒绝，未起实例
              </div>
              <div>{result.message ?? '-'}</div>
              {result.proposal?.arbitration?.constraintNote && (
                <div>原因：{result.proposal.arbitration.constraintNote}</div>
              )}
              {result.proposal?.id && (
                <div>
                  提议：
                  <Link
                    className="text-blue-600 underline"
                    href={`/kernel/proposals/${result.proposal.id}`}
                  >
                    {result.proposal.id}
                  </Link>
                </div>
              )}
            </div>
          )}
        </CardContent>
      )}
    </Card>
  );
}
