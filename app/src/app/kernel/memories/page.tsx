'use client';

import { useCallback, useEffect, useState } from 'react';
import { Brain, Eye, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from 'sonner';
import { apiDelete, apiGet, apiPost } from '@/lib/api';

interface MemoryRow {
  id: string;
  tenant_id: string;
  user_id: string | null;
  org_id: string | null;
  scope: string;
  scope_key: string | null;
  kind: string;
  content: string;
  structured: Record<string, unknown> | null;
  source: string;
  source_ref: string | null;
  confidence: number;
  sensitivity: string;
  content_hash: string;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

const PAGE_SIZE = 50;

const SCOPES = [
  { value: 'user', label: '用户' },
  { value: 'session', label: '会话' },
  { value: 'org', label: '组织' },
  { value: 'scenario', label: '场景' },
];

const KINDS = [
  { value: 'fact', label: '事实' },
  { value: 'preference', label: '偏好' },
  { value: 'task', label: '任务' },
  { value: 'summary', label: '摘要' },
];

const SENSITIVITIES = [
  { value: 'public', label: '公开' },
  { value: 'internal', label: '内部' },
  { value: 'confidential', label: '机密' },
  { value: 'restricted', label: '受限' },
];

const SOURCES: Record<string, string> = {
  manual: '手动录入',
  chat: '对话沉淀',
  proposal: '提议',
  job: '任务',
};

function labelOf(list: Array<{ value: string; label: string }>, value: string): string {
  return list.find((item) => item.value === value)?.label ?? value;
}

function formatTime(value: string | null): string {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false });
}

function ttlText(expiresAt: string | null): { text: string; expired: boolean } {
  if (!expiresAt) return { text: '不过期', expired: false };
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return { text: expiresAt, expired: false };
  const days = Math.ceil((date.getTime() - Date.now()) / 86_400_000);
  const time = formatTime(expiresAt);
  if (days <= 0) return { text: `已过期（${time}）`, expired: true };
  return { text: `${time}（剩 ${days} 天）`, expired: false };
}

/** 错误响应可读文案：带上接口 msg 与真实 HTTP 状态码 */
function responseErrorText(
  prefix: string,
  res: { msg?: string; httpStatus?: number },
): string {
  const status =
    typeof res.httpStatus === 'number' && res.httpStatus >= 400
      ? `（HTTP ${res.httpStatus}）`
      : '';
  return `${prefix}：${res.msg || '未知错误'}${status}`;
}

/** 异常文案：ApiHttpError 等已包含状态码，直接透出 */
function thrownErrorText(prefix: string, error: unknown): string {
  return `${prefix}：${error instanceof Error ? error.message : String(error)}`;
}

function structureText(value: Record<string, unknown> | null): string {
  if (!value || Object.keys(value).length === 0) return '（无结构化字段）';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export default function MemoriesPage() {
  const [rows, setRows] = useState<MemoryRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [scope, setScope] = useState('all');
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const [viewing, setViewing] = useState<MemoryRow | null>(null);
  const [actingId, setActingId] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    content: '',
    scope: 'user',
    scopeKey: '',
    kind: 'fact',
    sensitivity: 'internal',
    ttl: '',
  });

  const fetchRows = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await apiGet<{ items: MemoryRow[] }>('/kernel/memories', {
        scope: scope === 'all' ? undefined : scope,
        page,
        page_size: PAGE_SIZE,
      });
      if (res.code === 0) {
        setRows(res.data?.items ?? []);
      } else {
        setRows([]);
        const msg = responseErrorText('加载记忆失败', res);
        setError(msg);
        toast.error(msg);
      }
    } catch (e) {
      setRows([]);
      const msg = thrownErrorText('加载记忆失败', e);
      setError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, [scope, page]);

  useEffect(() => {
    void fetchRows();
  }, [fetchRows]);

  const handleCreate = async () => {
    if (!form.content.trim()) {
      toast.error('记忆内容不能为空');
      return;
    }
    if (form.scope !== 'user' && !form.scopeKey.trim()) {
      toast.error('该作用域需要填写作用域标识');
      return;
    }
    setSaving(true);
    try {
      const res = await apiPost<{ item: MemoryRow }>('/kernel/memories', {
        content: form.content,
        scope: form.scope,
        scope_key: form.scope === 'user' ? null : form.scopeKey.trim(),
        kind: form.kind,
        sensitivity: form.sensitivity,
        ttl_days: form.ttl === '' ? undefined : Number(form.ttl),
      });
      if (res.code === 0) {
        toast.success('记忆已创建');
        setCreating(false);
        setForm({ content: '', scope: 'user', scopeKey: '', kind: 'fact', sensitivity: 'internal', ttl: '' });
        void fetchRows();
      } else {
        toast.error(responseErrorText('创建记忆失败', res));
      }
    } catch (e) {
      toast.error(thrownErrorText('创建记忆失败', e));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (row: MemoryRow) => {
    const preview = row.content.length > 40 ? `${row.content.slice(0, 40)}…` : row.content;
    if (!window.confirm(`确认删除记忆「${preview}」？该操作为软删除。`)) return;
    setActingId(row.id);
    try {
      const res = await apiDelete<{ deleted: boolean; legal_hold?: boolean }>(
        `/kernel/memories/${row.id}`,
      );
      if (res.code === 0) {
        toast.success('记忆已删除');
        void fetchRows();
      } else {
        const msg = responseErrorText('删除记忆失败', res);
        setError(msg);
        toast.error(msg);
      }
    } catch (e) {
      const msg = thrownErrorText('删除记忆失败', e);
      setError(msg);
      toast.error(msg);
    } finally {
      setActingId(null);
    }
  };

  return (
    <div className="space-y-6 p-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold">
            <Brain className="h-6 w-6" /> 记忆管理
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            查看当前账号可见的长期记忆，按作用域筛选；删除为软删除，命中法律保留时会被拒绝。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void fetchRows()} disabled={loading}>
            <RefreshCw className="mr-1 h-4 w-4" /> 刷新
          </Button>
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus className="mr-1 h-4 w-4" /> 新建记忆
          </Button>
        </div>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">筛选</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
            <div className="space-y-1">
              <Label>作用域</Label>
              <Select
                value={scope}
                onValueChange={(value) => {
                  setScope(value);
                  setPage(1);
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部</SelectItem>
                  {SCOPES.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">记忆列表</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>内容</TableHead>
                <TableHead>作用域</TableHead>
                <TableHead>类型</TableHead>
                <TableHead>敏感级别</TableHead>
                <TableHead>来源</TableHead>
                <TableHead>TTL</TableHead>
                <TableHead>更新时间</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading ? (
                <TableRow>
                  <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                    加载中...
                  </TableCell>
                </TableRow>
              ) : rows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                    暂无记忆
                  </TableCell>
                </TableRow>
              ) : (
                rows.map((row) => {
                  const ttl = ttlText(row.expires_at);
                  return (
                    <TableRow key={row.id}>
                      <TableCell className="max-w-[320px]">
                        <p className="line-clamp-2 whitespace-pre-wrap text-sm">{row.content}</p>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-col gap-1">
                          <Badge variant="outline">{labelOf(SCOPES, row.scope)}</Badge>
                          {row.scope_key && (
                            <span className="max-w-[160px] truncate font-mono text-xs text-muted-foreground">
                              {row.scope_key}
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>{labelOf(KINDS, row.kind)}</TableCell>
                      <TableCell>{labelOf(SENSITIVITIES, row.sensitivity)}</TableCell>
                      <TableCell>
                        <div className="flex flex-col">
                          <span>{SOURCES[row.source] ?? row.source}</span>
                          {row.source_ref && (
                            <span className="max-w-[160px] truncate font-mono text-xs text-muted-foreground">
                              {row.source_ref}
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        <span className={ttl.expired ? 'text-destructive' : 'text-muted-foreground'}>
                          {ttl.text}
                        </span>
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {formatTime(row.updated_at)}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-1">
                          <Button variant="ghost" size="icon" onClick={() => setViewing(row)}>
                            <Eye className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => void handleDelete(row)}
                            disabled={actingId === row.id}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>

          <div className="mt-4 flex items-center justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage((value) => Math.max(1, value - 1))}
              disabled={page <= 1 || loading}
            >
              上一页
            </Button>
            <span className="text-sm text-muted-foreground">第 {page} 页</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage((value) => value + 1)}
              disabled={rows.length < PAGE_SIZE || loading}
            >
              下一页
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* 详情 */}
      <Dialog open={Boolean(viewing)} onOpenChange={(open) => !open && setViewing(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>记忆详情</DialogTitle>
          </DialogHeader>
          {viewing && (
            <div className="space-y-3 text-sm">
              <div>
                <p className="text-xs text-muted-foreground">内容</p>
                <p className="whitespace-pre-wrap">{viewing.content}</p>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <p className="text-xs text-muted-foreground">作用域</p>
                  <p>
                    {labelOf(SCOPES, viewing.scope)}
                    {viewing.scope_key ? ` / ${viewing.scope_key}` : ''}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">类型</p>
                  <p>{labelOf(KINDS, viewing.kind)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">敏感级别</p>
                  <p>{labelOf(SENSITIVITIES, viewing.sensitivity)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">来源</p>
                  <p>
                    {SOURCES[viewing.source] ?? viewing.source}
                    {viewing.source_ref ? ` / ${viewing.source_ref}` : ''}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">TTL</p>
                  <p>{ttlText(viewing.expires_at).text}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">置信度</p>
                  <p>{viewing.confidence}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">创建时间</p>
                  <p>{formatTime(viewing.created_at)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">更新时间</p>
                  <p>{formatTime(viewing.updated_at)}</p>
                </div>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">结构化字段</p>
                <pre className="max-h-48 overflow-auto rounded-md bg-muted p-2 text-xs">
                  {structureText(viewing.structured)}
                </pre>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">记忆 ID / 内容哈希</p>
                <p className="break-all font-mono text-xs text-muted-foreground">
                  {viewing.id}
                  <br />
                  {viewing.content_hash}
                </p>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setViewing(null)}>
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 新建 */}
      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>新建记忆</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>内容</Label>
              <Textarea
                value={form.content}
                onChange={(e) => setForm((prev) => ({ ...prev, content: e.target.value }))}
                placeholder="要长期记住的内容"
                className="min-h-[100px]"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>作用域</Label>
                <Select
                  value={form.scope}
                  onValueChange={(value) => setForm((prev) => ({ ...prev, scope: value }))}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SCOPES.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>类型</Label>
                <Select
                  value={form.kind}
                  onValueChange={(value) => setForm((prev) => ({ ...prev, kind: value }))}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {KINDS.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {form.scope !== 'user' && (
                <div className="space-y-1">
                  <Label>作用域标识</Label>
                  <Input
                    value={form.scopeKey}
                    onChange={(e) => setForm((prev) => ({ ...prev, scopeKey: e.target.value }))}
                    placeholder="会话 / 组织 / 场景 ID"
                  />
                </div>
              )}
              <div className="space-y-1">
                <Label>敏感级别</Label>
                <Select
                  value={form.sensitivity}
                  onValueChange={(value) => setForm((prev) => ({ ...prev, sensitivity: value }))}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SENSITIVITIES.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>TTL（天）</Label>
                <Input
                  type="number"
                  min={0}
                  value={form.ttl}
                  onChange={(e) => setForm((prev) => ({ ...prev, ttl: e.target.value }))}
                  placeholder="留空用默认；0 表示不过期"
                />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreating(false)} disabled={saving}>
              取消
            </Button>
            <Button onClick={() => void handleCreate()} disabled={saving}>
              {saving ? '保存中...' : '创建'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
