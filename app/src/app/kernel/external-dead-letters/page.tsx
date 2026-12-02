'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useCurrentUser } from '@/hooks/use-current-user';
import { canWrite } from '@/lib/roles';
import { Eye, Inbox, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import { toast } from 'sonner';
import { apiGet, apiPost } from '@/lib/api';

interface DeadLetterRow {
  id: string;
  connection_id: string;
  connection_key: string | null;
  protocol: string;
  operation: string;
  payload: unknown;
  error_code: string;
  error_message: string | null;
  attempts: number;
  status: string;
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
}

interface ConnectionRow {
  id: string;
  key: string;
  protocol: string;
}

const STATUS_LABEL: Record<string, string> = {
  open: '待处理',
  replayed: '已重放',
  discarded: '已丢弃',
};

const STATUS_CLASS: Record<string, string> = {
  open: 'border-amber-500/40 text-amber-300',
  replayed: 'border-emerald-500/40 text-emerald-300',
  discarded: 'border-slate-500/50 text-slate-400',
};

function formatTime(value: string | null): string {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false });
}

function payloadText(payload: unknown): string {
  if (payload === null || payload === undefined) return '（无载荷）';
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
}

export default function ExternalDeadLettersPage() {
  const { user } = useCurrentUser();
  const canHandle = canWrite(user);
  const [rows, setRows] = useState<DeadLetterRow[]>([]);
  const [connections, setConnections] = useState<ConnectionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState('open');
  const [connectionId, setConnectionId] = useState('all');
  const [limit, setLimit] = useState('50');
  const [fromTime, setFromTime] = useState('');
  const [toTime, setToTime] = useState('');
  const [viewing, setViewing] = useState<DeadLetterRow | null>(null);
  const [actingId, setActingId] = useState<string | null>(null);

  const fetchRows = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiGet<{ items: DeadLetterRow[] }>('/kernel/external-dead-letters', {
        status,
        connection_id: connectionId === 'all' ? undefined : connectionId,
        limit,
      });
      if (res.code === 0) setRows(res.data?.items ?? []);
      else toast.error(res.msg || '加载死信失败');
    } catch (e) {
      toast.error('加载死信失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setLoading(false);
    }
  }, [status, connectionId, limit]);

  const fetchConnections = useCallback(async () => {
    try {
      const res = await apiGet<{ items: ConnectionRow[] }>('/kernel/external-connections');
      if (res.code === 0) setConnections(res.data?.items ?? []);
    } catch {
      // 连接列表只用于筛选标签，失败不阻塞死信列表
    }
  }, []);

  useEffect(() => { void fetchRows(); }, [fetchRows]);
  useEffect(() => { void fetchConnections(); }, [fetchConnections]);

  // 时间筛选在前端做：接口只支持 status / connection_id / limit
  const visibleRows = useMemo(() => {
    const from = fromTime ? new Date(fromTime).getTime() : null;
    const to = toTime ? new Date(toTime).getTime() : null;
    return rows.filter((row) => {
      const time = new Date(row.created_at).getTime();
      if (Number.isNaN(time)) return true;
      if (from !== null && time < from) return false;
      if (to !== null && time > to) return false;
      return true;
    });
  }, [rows, fromTime, toTime]);

  const connectionLabel = (row: DeadLetterRow): string => {
    if (row.connection_key) return row.connection_key;
    const found = connections.find((item) => item.id === row.connection_id);
    return found?.key ?? row.connection_id;
  };

  const handleReplay = async (row: DeadLetterRow) => {
    if (!window.confirm(`确认重放「${connectionLabel(row)} / ${row.operation}」这条死信？`)) return;
    setActingId(row.id);
    try {
      const res = await apiPost<{ dead_letter: DeadLetterRow; result?: unknown }>(
        `/kernel/external-dead-letters/${row.id}`,
        { action: 'replay' },
      );
      if (res.code === 0 && res.data) {
        if (res.data.dead_letter.status === 'replayed') toast.success('重放成功');
        else toast.error(`重放失败：${res.data.dead_letter.error_message || '仍不可达'}`);
        void fetchRows();
      } else {
        toast.error(res.msg || '重放失败');
      }
    } catch (e) {
      toast.error('重放失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setActingId(null);
    }
  };

  const handleDiscard = async (row: DeadLetterRow) => {
    if (!window.confirm(`确认丢弃「${connectionLabel(row)} / ${row.operation}」这条死信？`)) return;
    setActingId(row.id);
    try {
      const res = await apiPost(`/kernel/external-dead-letters/${row.id}`, { action: 'discard' });
      if (res.code === 0) {
        toast.success('已丢弃');
        void fetchRows();
      } else {
        toast.error(res.msg || '丢弃失败');
      }
    } catch (e) {
      toast.error('丢弃失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setActingId(null);
    }
  };

  return (
    <div className="space-y-6 p-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold">
            <Inbox className="h-6 w-6" /> 外部连接死信
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            展示连接测试 / 通用调用失败后落下的死信；载荷已脱敏，可直接重放或丢弃。
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void fetchRows()} disabled={loading}>
          <RefreshCw className="mr-1 h-4 w-4" /> 刷新
        </Button>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">筛选</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-5">
            <div className="space-y-1">
              <Label>状态</Label>
              <Select value={status} onValueChange={setStatus}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="open">待处理</SelectItem>
                  <SelectItem value="replayed">已重放</SelectItem>
                  <SelectItem value="discarded">已丢弃</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>连接</Label>
              <Select value={connectionId} onValueChange={setConnectionId}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部连接</SelectItem>
                  {connections.map((item) => (
                    <SelectItem key={item.id} value={item.id}>{item.key}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>开始时间</Label>
              <Input type="datetime-local" value={fromTime} onChange={(e) => setFromTime(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>结束时间</Label>
              <Input type="datetime-local" value={toTime} onChange={(e) => setToTime(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>条数上限</Label>
              <Select value={limit} onValueChange={setLimit}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="50">50</SelectItem>
                  <SelectItem value="100">100</SelectItem>
                  <SelectItem value="200">200</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">死信列表（{visibleRows.length}）</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>时间</TableHead>
                <TableHead>连接</TableHead>
                <TableHead>协议</TableHead>
                <TableHead>操作</TableHead>
                <TableHead>错误</TableHead>
                <TableHead>次数</TableHead>
                <TableHead>状态</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleRows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={8} className="py-8 text-center text-sm text-muted-foreground">
                    {loading ? '加载中…' : '没有符合条件的死信'}
                  </TableCell>
                </TableRow>
              ) : (
                visibleRows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className="whitespace-nowrap text-xs">{formatTime(row.created_at)}</TableCell>
                    <TableCell>
                      <div className="font-medium">{connectionLabel(row)}</div>
                      <div className="max-w-[160px] truncate text-[11px] text-muted-foreground" title={row.connection_id}>
                        {row.connection_id}
                      </div>
                    </TableCell>
                    <TableCell><Badge variant="outline">{row.protocol}</Badge></TableCell>
                    <TableCell className="text-xs">{row.operation}</TableCell>
                    <TableCell>
                      <div className="font-mono text-xs">{row.error_code}</div>
                      {row.error_message ? (
                        <div className="max-w-[220px] truncate text-xs text-muted-foreground" title={row.error_message}>
                          {row.error_message}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-xs">{row.attempts}</TableCell>
                    <TableCell>
                      <Badge variant="outline" className={STATUS_CLASS[row.status] ?? ''}>
                        {STATUS_LABEL[row.status] ?? row.status}
                      </Badge>
                      {row.resolved_at ? (
                        <div className="mt-1 text-[11px] text-muted-foreground">{formatTime(row.resolved_at)}</div>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1">
                        <Button size="sm" variant="outline" onClick={() => setViewing(row)}>
                          <Eye className="mr-1 h-3.5 w-3.5" /> 载荷
                        </Button>
                        {canHandle && row.status === 'open' && (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={actingId === row.id}
                              onClick={() => void handleReplay(row)}
                            >
                              <RotateCcw className="mr-1 h-3.5 w-3.5" />
                              {actingId === row.id ? '处理中' : '重放'}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={actingId === row.id}
                              onClick={() => void handleDiscard(row)}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Dialog open={viewing !== null} onOpenChange={(open) => { if (!open) setViewing(null); }}>
        <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>死信载荷（已脱敏）</DialogTitle>
          </DialogHeader>
          {viewing ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2 text-sm">
                <div><span className="text-muted-foreground">连接：</span>{connectionLabel(viewing)}</div>
                <div><span className="text-muted-foreground">协议：</span>{viewing.protocol}</div>
                <div><span className="text-muted-foreground">操作：</span>{viewing.operation}</div>
                <div><span className="text-muted-foreground">状态：</span>{STATUS_LABEL[viewing.status] ?? viewing.status}</div>
                <div className="col-span-2"><span className="text-muted-foreground">错误：</span>{viewing.error_code} {viewing.error_message ?? ''}</div>
              </div>
              <pre className="max-h-[45vh] overflow-auto rounded-md border bg-muted/40 p-3 text-xs">
                {payloadText(viewing.payload)}
              </pre>
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setViewing(null)}>关闭</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
