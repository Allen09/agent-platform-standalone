'use client';

import { useState } from 'react';
import { Play, Loader2, CheckCircle2, XCircle, Clock, Copy } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ScrollArea } from '@/components/ui/scroll-area';
import { toast } from 'sonner';
import { apiPost } from '@/lib/api';
import type { MCPTool, ToolParam } from '@/lib/types';

interface Props {
  tool: MCPTool;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

interface DebugResult {
  success: boolean;
  result: unknown;
  latency_ms: number;
  error?: string;
}

export function ToolDebugPanel({ tool, open, onOpenChange }: Props) {
  const [params, setParams] = useState<Record<string, unknown>>({});
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<DebugResult | null>(null);
  const [batchMode, setBatchMode] = useState(false);
  const [batchInput, setBatchInput] = useState('[\n  {}\n]');

  const handleParamChange = (param: ToolParam, value: string) => {
    let parsed: unknown = value;
    if (param.type === 'number') {
      parsed = value ? parseFloat(value) : 0;
    } else if (param.type === 'boolean') {
      parsed = value === 'true';
    }
    setParams((prev) => ({ ...prev, [param.name]: parsed }));
  };

  const handleExecute = async () => {
    setRunning(true);
    setResult(null);
    try {
      const res = await apiPost<DebugResult>(`/mcp/tools/${tool.id}/execute`, params);
      if (res.code === 0) {
        setResult(res.data);
        toast.success('执行成功');
      } else {
        setResult({
          success: false,
          result: null,
          latency_ms: 0,
          error: res.msg,
        });
        toast.error('执行失败');
      }
    } catch {
      toast.error('请求失败');
    } finally {
      setRunning(false);
    }
  };

  const handleBatchExecute = async () => {
    try {
      const testCases = JSON.parse(batchInput);
      if (!Array.isArray(testCases)) {
        toast.error('批量测试输入必须是数组');
        return;
      }
      setRunning(true);
      const results: DebugResult[] = [];
      for (const tc of testCases) {
        const res = await apiPost<DebugResult>(`/mcp/tools/${tool.id}/execute`, tc);
        results.push(res.data as DebugResult);
      }
      setResult({
        success: results.every((r) => r.success),
        result: results,
        latency_ms: results.reduce((sum, r) => sum + r.latency_ms, 0),
      });
      toast.success(`批量测试完成：${results.length} 条用例`);
    } catch {
      toast.error('批量测试失败');
    } finally {
      setRunning(false);
    }
  };

  const copyResult = () => {
    if (result) {
      navigator.clipboard.writeText(JSON.stringify(result, null, 2));
      toast.success('已复制结果');
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl h-[80vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Play className="h-5 w-5 text-emerald-400" />
            工具调试
            <Badge variant="outline" className="font-mono ml-2">
              {tool.name}
            </Badge>
          </DialogTitle>
          <DialogDescription>
            根据参数 Schema 构造请求，在线调试工具
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-hidden flex flex-col">
          <Tabs defaultValue="single" className="flex-1 flex flex-col">
            <div className="flex items-center justify-between border-b">
              <TabsList className="mb-0 bg-transparent h-10 p-0 gap-6 ml-1">
                <TabsTrigger
                  value="single"
                  className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-10 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500"
                >
                  单次调用
                </TabsTrigger>
                <TabsTrigger
                  value="batch"
                  className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-10 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500"
                >
                  批量测试
                </TabsTrigger>
              </TabsList>
              <div className="flex items-center gap-2 pr-4">
                <span className="text-xs text-muted-foreground">批量模式</span>
                <Switch
                  checked={batchMode}
                  onCheckedChange={setBatchMode}
                />
              </div>
            </div>

            <div className="flex-1 flex overflow-hidden">
              {/* 左侧参数区 */}
              <div className="w-1/2 border-r overflow-y-auto p-4">
                <TabsContent value="single" className="m-0 space-y-4">
                  {tool.inputSchema.map((param) => (
                    <div key={param.name} className="space-y-1.5">
                      <Label className="flex items-center gap-2">
                        <span className="font-mono">{param.name}</span>
                        <Badge variant="outline" className="text-xs h-4 px-1">
                          {param.type}
                        </Badge>
                        {param.required && (
                          <span className="text-red-400 text-xs">*必填</span>
                        )}
                      </Label>
                      {param.type === 'boolean' ? (
                        <select
                          className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          value={(params[param.name] as string) || ''}
                          onChange={(e) => handleParamChange(param, e.target.value)}
                        >
                          <option value="">请选择</option>
                          <option value="true">true</option>
                          <option value="false">false</option>
                        </select>
                      ) : (
                        <Input
                          placeholder={param.description}
                          value={(params[param.name] as string) || ''}
                          onChange={(e) => handleParamChange(param, e.target.value)}
                        />
                      )}
                      <p className="text-xs text-muted-foreground">
                        {param.description}
                        {param.default !== undefined && (
                          <span> · 默认: {String(param.default)}</span>
                        )}
                      </p>
                    </div>
                  ))}
                </TabsContent>

                <TabsContent value="batch" className="m-0 h-full">
                  <div className="space-y-2 h-full flex flex-col">
                    <Label>批量测试用例 (JSON 数组)</Label>
                    <Textarea
                      value={batchInput}
                      onChange={(e) => setBatchInput(e.target.value)}
                      className="flex-1 font-mono text-sm resize-none"
                    />
                    <p className="text-xs text-muted-foreground">
                      每个数组元素为一组参数，按顺序依次执行
                    </p>
                  </div>
                </TabsContent>
              </div>

              {/* 右侧结果区 */}
              <div className="w-1/2 flex flex-col">
                <div className="flex items-center justify-between px-4 py-2 border-b">
                  <span className="text-sm font-medium">执行结果</span>
                  {result && (
                    <div className="flex items-center gap-3">
                      <span className="flex items-center gap-1 text-xs text-muted-foreground">
                        <Clock className="h-3 w-3" />
                        {result.latency_ms}ms
                      </span>
                      <Button variant="ghost" size="icon" className="h-7 w-7" onClick={copyResult}>
                        <Copy className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  )}
                </div>
                <ScrollArea className="flex-1">
                  <div className="p-4">
                    {running ? (
                      <div className="flex items-center justify-center py-12">
                        <div className="flex items-center gap-2 text-muted-foreground">
                          <Loader2 className="h-5 w-5 animate-spin" />
                          执行中...
                        </div>
                      </div>
                    ) : result ? (
                      <div className="space-y-3">
                        <div
                          className={`flex items-center gap-2 p-3 rounded-lg ${
                            result.success
                              ? 'bg-emerald-500/10 text-emerald-400'
                              : 'bg-red-500/10 text-red-400'
                          }`}
                        >
                          {result.success ? (
                            <CheckCircle2 className="h-5 w-5" />
                          ) : (
                            <XCircle className="h-5 w-5" />
                          )}
                          <span className="font-medium">
                            {result.success ? '执行成功' : '执行失败'}
                          </span>
                          {result.error && (
                            <span className="text-sm ml-2">{result.error}</span>
                          )}
                        </div>
                        <pre className="p-3 rounded-lg bg-muted/50 text-xs font-mono overflow-x-auto whitespace-pre-wrap">
                          {JSON.stringify(result.result, null, 2)}
                        </pre>
                      </div>
                    ) : (
                      <div className="text-center py-12 text-muted-foreground text-sm">
                        点击下方按钮执行工具
                      </div>
                    )}
                  </div>
                </ScrollArea>
              </div>
            </div>
          </Tabs>
        </div>

        <DialogFooter className="pt-4 border-t">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
          <Button onClick={batchMode ? handleBatchExecute : handleExecute} disabled={running}>
            {running ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                执行中...
              </>
            ) : (
              <>
                <Play className="h-4 w-4 mr-2" />
                {batchMode ? '批量执行' : '执行'}
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
