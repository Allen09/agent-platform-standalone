'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { CalendarClock, Play, Plus, RefreshCw, Trash2, X, Pencil, Check } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { useWorkflowStore } from './workflow-store';
import {
  fetchWorkflowSchedules,
  createWorkflowSchedule,
  updateWorkflowSchedule,
  deleteWorkflowSchedule,
  triggerWorkflowScheduleNow,
  previewSchedule,
  type WorkflowSchedule,
} from './workflow-api';

const TIMEZONES = ['Asia/Shanghai', 'UTC', 'Asia/Tokyo', 'Europe/London', 'America/New_York'];

/** 常见 cron 的中文描述；无法识别时原样返回 */
function describeCron(expr: string): string {
  const e = expr.trim();
  const map: Record<string, string> = {
    '* * * * *': '每分钟',
    '0 * * * *': '每小时整点',
    '0 0 * * *': '每天 00:00',
    '0 9 * * *': '每天 09:00',
    '0 0 * * 1': '每周一 00:00',
    '0 9 * * 1': '每周一 09:00',
    '0 9 * * 1-5': '工作日 09:00',
    '0 0 1 * *': '每月 1 日 00:00',
  };
  if (map[e]) return map[e];
  let m = /^\*\/(\d+) \* \* \* \*$/.exec(e);
  if (m) return `每 ${m[1]} 分钟`;
  m = /^0 \*\/(\d+) \* \* \*$/.exec(e);
  if (m) return `每 ${m[1]} 小时`;
  m = /^0 (\d+) \* \* \*$/.exec(e);
  if (m) return `每天 ${m[1].padStart(2, '0')}:00`;
  m = /^0 (\d+) \* \* ([\d,-]+)$/.exec(e);
  if (m) {
    const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const days = m[2]
      .split(',')
      .map((d) => names[Number(d)] ?? d)
      .join('、');
    return `${days} ${m[1].padStart(2, '0')}:00`;
  }
  return e;
}

function fmtTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', { hour12: false });
}

const QUICK_PRESETS = [
  { label: '每 5 分钟', cron: '*/5 * * * *' },
  { label: '每 30 分钟', cron: '*/30 * * * *' },
  { label: '每小时整点', cron: '0 * * * *' },
  { label: '每天 09:00', cron: '0 9 * * *' },
  { label: '工作日 09:00', cron: '0 9 * * 1-5' },
  { label: '每周一 09:00', cron: '0 9 * * 1' },
  { label: '每月 1 日 00:00', cron: '0 0 1 * *' },
];

export function SchedulePanel() {
  const workflowId = useWorkflowStore((s) => s.workflowId);

  const [open, setOpen] = useState(false);
  const [list, setList] = useState<WorkflowSchedule[]>([]);
  const [loading, setLoading] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [cronExpr, setCronExpr] = useState('0 9 * * *');
  const [timezone, setTimezone] = useState('Asia/Shanghai');
  const [inputText, setInputText] = useState('{}');
  const [overlap, setOverlap] = useState<'skip' | 'allow'>('skip');

  const [preview, setPreview] = useState<string[]>([]);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!workflowId) return;
    setLoading(true);
    const data = await fetchWorkflowSchedules(workflowId);
    setList(data ?? []);
    setLoading(false);
  }, [workflowId]);

  useEffect(() => {
    if (open) refresh();
  }, [open, refresh]);

  // cron / 时区变化时预演未来执行时间
  useEffect(() => {
    if (!open || !workflowId) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const res = await previewSchedule(workflowId, cronExpr, timezone);
      if (cancelled) return;
      if (!res) {
        setPreview([]);
        setPreviewError(null);
        return;
      }
      setPreview(res.next_runs ?? []);
      setPreviewError(res.ok ? null : res.error);
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, workflowId, cronExpr, timezone]);

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setCronExpr('0 9 * * *');
    setTimezone('Asia/Shanghai');
    setInputText('{}');
    setOverlap('skip');
    setFormError(null);
  };

  const handleSubmit = async () => {
    if (!workflowId) return;
    setFormError(null);
    setMessage(null);

    let parsedInput: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(inputText || '{}');
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('触发参数必须是 JSON 对象');
      }
      parsedInput = parsed as Record<string, unknown>;
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '触发参数不是合法 JSON');
      return;
    }

    setSubmitting(true);
    const payload = {
      name: name.trim() || null,
      cron_expr: cronExpr.trim(),
      timezone,
      input: parsedInput,
      // 编辑时保留原有启停状态，新建默认启用
      enabled: editingId ? undefined : true,
      overlap_policy: overlap,
    };

    const result = editingId
      ? await updateWorkflowSchedule(workflowId, editingId, payload)
      : await createWorkflowSchedule(workflowId, payload);

    setSubmitting(false);
    if (!result) {
      setFormError('保存失败，请检查 cron 表达式与服务端日志');
      return;
    }
    setMessage(editingId ? '已更新定时任务' : '已创建定时任务');
    resetForm();
    refresh();
  };

  const handleToggle = async (s: WorkflowSchedule, enabled: boolean) => {
    if (!workflowId) return;
    setBusyId(s.id);
    await updateWorkflowSchedule(workflowId, s.id, { enabled });
    setBusyId(null);
    refresh();
  };

  const handleTrigger = async (s: WorkflowSchedule) => {
    if (!workflowId) return;
    setBusyId(s.id);
    const res = await triggerWorkflowScheduleNow(workflowId, s.id);
    setBusyId(null);
    setMessage(res ? `已触发执行（${res.run_id}）` : '触发失败：可能有正在运行的实例');
    refresh();
  };

  const handleDelete = async (s: WorkflowSchedule) => {
    if (!workflowId) return;
    setBusyId(s.id);
    await deleteWorkflowSchedule(workflowId, s.id);
    setBusyId(null);
    if (editingId === s.id) resetForm();
    refresh();
  };

  const handleEdit = (s: WorkflowSchedule) => {
    setEditingId(s.id);
    setName(s.name ?? '');
    setCronExpr(s.cron_expr);
    setTimezone(s.timezone);
    setInputText(JSON.stringify(s.input ?? {}, null, 2));
    setOverlap(s.overlap_policy === 'allow' ? 'allow' : 'skip');
    setFormError(null);
  };

  const statusBadge = (s: WorkflowSchedule) => {
    if (!s.enabled) return <Badge variant="secondary">已停用</Badge>;
    if (s.last_status === 'success') return <Badge className="bg-emerald-600">成功</Badge>;
    if (s.last_status === 'failed') return <Badge variant="destructive">失败</Badge>;
    if (s.last_status === 'skipped') return <Badge className="bg-amber-600">已跳过</Badge>;
    return <Badge variant="outline">未执行</Badge>;
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" className="h-8 text-xs">
          <CalendarClock className="h-3.5 w-3.5 mr-1.5" />
          定时
        </Button>
      </DialogTrigger>

      {/* Radix Dialog 通过 Portal 渲染到 <body> 底部，
          天然在所有 stacking context 之上（包括 ReactFlow 画布节点） */}
      <DialogContent
        className="w-[46rem] max-w-[92vw] max-h-[80vh] bg-slate-900 border-slate-700 shadow-black/50 p-0 overflow-hidden flex flex-col"
        showCloseButton={false}
      >
        <DialogHeader className="px-3 py-2 border-b border-slate-800 !flex-row !items-center !justify-between">
          <DialogTitle className="text-sm font-medium text-slate-200 flex items-center gap-1.5 !mb-0">
            <CalendarClock className="h-3.5 w-3.5" />
            定时调度
          </DialogTitle>
          <div className="flex items-center gap-1">
            <Button variant="ghost" size="icon" className="h-6 w-6" onClick={refresh} title="刷新">
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </Button>
          </div>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto">
          {list.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-slate-500">
              {loading ? '加载中…' : '暂无定时任务，使用下方表单创建'}
            </div>
          ) : (
            list.map((s) => (
              <div
                key={s.id}
                className="px-3 py-2 border-b border-slate-800/60 last:border-b-0 flex items-start gap-2"
              >
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-slate-200 truncate">
                      {s.name || describeCron(s.cron_expr)}
                    </span>
                    {statusBadge(s)}
                    <span className="text-[10px] text-slate-500">{s.timezone}</span>
                  </div>
                  <div className="mt-1 text-[11px] text-slate-400 flex flex-wrap gap-x-3 gap-y-0.5">
                    <span className="font-mono text-slate-300">{s.cron_expr}</span>
                    <span>下次：{fmtTime(s.next_run_at)}</span>
                    <span>上次：{fmtTime(s.last_run_at)}</span>
                  </div>
                  {s.last_error && (
                    <div className="mt-1 text-[10px] text-rose-400 truncate">{s.last_error}</div>
                  )}
                </div>
                <div className="flex items-center gap-1 flex-shrink-0">
                  <Switch
                    checked={s.enabled}
                    disabled={busyId === s.id}
                    onCheckedChange={(v) => handleToggle(s, v)}
                  />
                  <Button variant="ghost" size="icon" className="h-6 w-6" title="立即执行" disabled={busyId === s.id} onClick={() => handleTrigger(s)}>
                    <Play className="h-3.5 w-3.5" />
                  </Button>
                  <Button variant="ghost" size="icon" className="h-6 w-6" title="编辑" onClick={() => handleEdit(s)}>
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button variant="ghost" size="icon" className="h-6 w-6 text-rose-400" title="删除" disabled={busyId === s.id} onClick={() => handleDelete(s)}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="border-t border-slate-800 px-3 py-2.5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-300">
                  {editingId ? '编辑定时任务' : '新建定时任务'}
                </span>
                {editingId && (
                  <Button variant="ghost" size="sm" className="h-6 text-[11px]" onClick={resetForm}>
                    取消编辑
                  </Button>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label className="text-[11px] text-slate-400">名称（可选）</Label>
                  <Input
                    className="h-7 text-xs"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="如：每日数据同步"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px] text-slate-400">快捷预设</Label>
                  <Select
                    value=""
                    onValueChange={(v) => {
                      if (v) setCronExpr(v);
                    }}
                  >
                    <SelectTrigger className="h-7 text-xs">
                      <SelectValue placeholder="选择常用周期" />
                    </SelectTrigger>
                    <SelectContent>
                      {QUICK_PRESETS.map((p) => (
                        <SelectItem key={p.cron} value={p.cron}>
                          {p.label}（{p.cron}）
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div className="space-y-1 col-span-2">
                  <Label className="text-[11px] text-slate-400">cron 表达式（分 时 日 月 周）</Label>
                  <Input
                    className="h-7 text-xs font-mono"
                    value={cronExpr}
                    onChange={(e) => setCronExpr(e.target.value)}
                    placeholder="0 9 * * 1-5"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px] text-slate-400">时区</Label>
                  <Select value={timezone} onValueChange={setTimezone}>
                    <SelectTrigger className="h-7 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {TIMEZONES.map((tz) => (
                        <SelectItem key={tz} value={tz}>
                          {tz}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="text-[11px] text-slate-400">
                {previewError ? (
                  <span className="text-rose-400">cron 无效：{previewError}</span>
                ) : preview.length > 0 ? (
                  <>
                    <span className="text-slate-500">未来执行：</span>
                    {preview.slice(0, 3).map((t) => fmtTime(t)).join(' · ')}
                  </>
                ) : (
                  <span className="text-slate-600">—</span>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label className="text-[11px] text-slate-400">触发参数（JSON 对象）</Label>
                  <Textarea
                    className="text-xs font-mono min-h-[52px]"
                    value={inputText}
                    onChange={(e) => setInputText(e.target.value)}
                    placeholder='{"key": "value"}'
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px] text-slate-400">重叠策略</Label>
                  <Select value={overlap} onValueChange={(v) => setOverlap(v as 'skip' | 'allow')}>
                    <SelectTrigger className="h-7 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="skip">跳过（上次未结束时不再触发）</SelectItem>
                      <SelectItem value="allow">允许并行</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-[10px] text-slate-500 leading-tight">
                    补跑策略固定为「只补最近一次」：停机恢复后仅补执行一次。
                  </p>
                </div>
              </div>

              {formError && <div className="text-[11px] text-rose-400">{formError}</div>}
              {message && (
                <div className="text-[11px] text-emerald-400 flex items-center gap-1">
                  <Check className="h-3 w-3" />
                  {message}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-0.5">
                <Button
                  size="sm"
                  className="h-7 text-xs bg-emerald-600 hover:bg-emerald-700"
                  disabled={submitting || !!previewError}
                  onClick={handleSubmit}
                >
                  {editingId ? <Check className="h-3.5 w-3.5 mr-1" /> : <Plus className="h-3.5 w-3.5 mr-1" />}
                  {submitting ? '保存中…' : editingId ? '保存修改' : '创建'}
                </Button>
              </div>
            </div>
        </DialogContent>
      </Dialog>
  );
}
