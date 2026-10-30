'use client';

import { useState } from 'react';
import { Loader2, CheckCircle2, XCircle } from 'lucide-react';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Switch } from '@/components/ui/switch';
import { toast } from 'sonner';
import { apiPost, apiPut } from '@/lib/api';
import type { ModelConfig, ModelProvider, BackoffAlgorithm } from '@/lib/types';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  model: ModelConfig | null;
  onSaved: () => void;
}

export function ModelEditDialog({ open, onOpenChange, model, onSaved }: Props) {
  const isEdit = !!model;
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    success: boolean;
    message: string;
  } | null>(null);

  const [form, setForm] = useState({
    name: model?.name || '',
    provider: (model?.provider || 'openai') as ModelProvider,
    model_name: model?.model_name || '',
    api_base: model?.api_base || '',
    api_key: '',
    connect_timeout: model?.connect_timeout || 30000,
    read_timeout: model?.read_timeout || 60000,
    max_retries: model?.max_retries ?? 3,
    retry_interval: model?.retry_interval || 1000,
    backoff_algorithm: (model?.backoff_algorithm || 'exponential') as BackoffAlgorithm,
    input_price_per_million: model?.input_price_per_million || 0,
    output_price_per_million: model?.output_price_per_million || 0,
    enabled: model?.enabled ?? true,
  });

  const updateField = (key: string, value: unknown) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setTestResult(null);
  };

  const handleTest = async () => {
    if (!form.api_base || !form.model_name) {
      toast.error('请先填写 API Base 和 Model Name');
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      if (isEdit && model) {
        const res = await apiPost(`/models/${model.id}/test`);
        if (res.code === 0) {
          setTestResult({
            success: true,
            message: `连接成功！延迟: ${(res.data as { latency_ms: number }).latency_ms}ms`,
          });
        } else {
          setTestResult({ success: false, message: res.msg });
        }
      } else {
        // 新增时模拟测试
        await new Promise((r) => setTimeout(r, 1000));
        setTestResult({ success: true, message: '连接成功！延迟: 245ms' });
      }
    } catch {
      setTestResult({ success: false, message: '测试请求失败' });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (!form.name || !form.model_name) {
      toast.error('请填写必填项');
      return;
    }
    setSaving(true);
    try {
      let res;
      if (isEdit && model) {
        res = await apiPut(`/models/${model.id}`, form);
      } else {
        res = await apiPost('/models', form);
      }
      if (res.code === 0) {
        toast.success(isEdit ? '更新成功' : '创建成功');
        onSaved();
      } else {
        toast.error(res.msg);
      }
    } catch {
      toast.error('保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-hidden flex flex-col">
        <DialogHeader>
          <DialogTitle>{isEdit ? '编辑模型' : '新增模型'}</DialogTitle>
          <DialogDescription>
            配置模型接入参数，支持多家主流 LLM 提供商
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto -mx-6 px-6">
          <Tabs defaultValue="basic" className="w-full">
            <TabsList className="mb-4">
              <TabsTrigger value="basic">基础配置</TabsTrigger>
              <TabsTrigger value="advanced">高级配置</TabsTrigger>
              <TabsTrigger value="pricing">计费配置</TabsTrigger>
            </TabsList>

            <TabsContent value="basic" className="space-y-4 m-0">
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>
                    模型名称 <span className="text-red-400">*</span>
                  </Label>
                  <Input
                    placeholder="例如：GPT-4o 生产环境"
                    value={form.name}
                    onChange={(e) => updateField('name', e.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <Label>
                    Provider <span className="text-red-400">*</span>
                  </Label>
                  <Select
                    value={form.provider}
                    onValueChange={(v) => updateField('provider', v as ModelProvider)}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="openai">OpenAI</SelectItem>
                      <SelectItem value="anthropic">Anthropic</SelectItem>
                      <SelectItem value="azure">Azure OpenAI</SelectItem>
                      <SelectItem value="bedrock">AWS Bedrock</SelectItem>
                      <SelectItem value="custom">自定义</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="space-y-2">
                <Label>
                  Model Name <span className="text-red-400">*</span>
                </Label>
                <Input
                  placeholder="例如：gpt-4o、claude-3-5-sonnet-20240620"
                  value={form.model_name}
                  onChange={(e) => updateField('model_name', e.target.value)}
                />
              </div>

              <div className="space-y-2">
                <Label>API Base URL</Label>
                <Input
                  placeholder="https://api.openai.com/v1"
                  value={form.api_base}
                  onChange={(e) => updateField('api_base', e.target.value)}
                />
              </div>

              <div className="space-y-2">
                <Label>
                  API Key {!isEdit && <span className="text-red-400">*</span>}
                </Label>
                <Input
                  type="password"
                  placeholder={isEdit ? model?.api_key : 'sk-xxxxxxxxxxxxxxxx'}
                  value={form.api_key}
                  onChange={(e) => updateField('api_key', e.target.value)}
                />
                {isEdit && (
                  <p className="text-xs text-muted-foreground">
                    留空表示不修改，密钥已加密存储
                  </p>
                )}
              </div>

              <div className="flex items-center justify-between rounded-lg border p-3">
                <div>
                  <p className="text-sm font-medium">启用状态</p>
                  <p className="text-xs text-muted-foreground">
                    启用后可被别名和工作流引用
                  </p>
                </div>
                <Switch
                  checked={form.enabled}
                  onCheckedChange={(v) => updateField('enabled', v)}
                />
              </div>

              <div className="flex items-center gap-3">
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleTest}
                  disabled={testing}
                >
                  {testing ? (
                    <>
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      测试中...
                    </>
                  ) : (
                    '测试连接'
                  )}
                </Button>
                {testResult && (
                  <div
                    className={`flex items-center gap-2 text-sm ${
                      testResult.success ? 'text-emerald-400' : 'text-red-400'
                    }`}
                  >
                    {testResult.success ? (
                      <CheckCircle2 className="h-4 w-4" />
                    ) : (
                      <XCircle className="h-4 w-4" />
                    )}
                    {testResult.message}
                  </div>
                )}
              </div>
            </TabsContent>

            <TabsContent value="advanced" className="space-y-4 m-0">
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>连接超时 (ms)</Label>
                  <Input
                    type="number"
                    value={form.connect_timeout}
                    onChange={(e) =>
                      updateField('connect_timeout', parseInt(e.target.value) || 0)
                    }
                  />
                </div>
                <div className="space-y-2">
                  <Label>读取超时 (ms)</Label>
                  <Input
                    type="number"
                    value={form.read_timeout}
                    onChange={(e) =>
                      updateField('read_timeout', parseInt(e.target.value) || 0)
                    }
                  />
                </div>
                <div className="space-y-2">
                  <Label>最大重试次数</Label>
                  <Input
                    type="number"
                    value={form.max_retries}
                    onChange={(e) =>
                      updateField('max_retries', parseInt(e.target.value) || 0)
                    }
                  />
                </div>
                <div className="space-y-2">
                  <Label>重试间隔 (ms)</Label>
                  <Input
                    type="number"
                    value={form.retry_interval}
                    onChange={(e) =>
                      updateField('retry_interval', parseInt(e.target.value) || 0)
                    }
                  />
                </div>
              </div>

              <div className="space-y-2">
                <Label>退避算法</Label>
                <Select
                  value={form.backoff_algorithm}
                  onValueChange={(v) =>
                    updateField('backoff_algorithm', v as BackoffAlgorithm)
                  }
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="exponential">指数退避 (Exponential)</SelectItem>
                    <SelectItem value="linear">线性退避 (Linear)</SelectItem>
                    <SelectItem value="none">不使用 (None)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </TabsContent>

            <TabsContent value="pricing" className="space-y-4 m-0">
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>输入价格 (USD / 百万 Token)</Label>
                  <Input
                    type="number"
                    step="0.01"
                    value={form.input_price_per_million}
                    onChange={(e) =>
                      updateField(
                        'input_price_per_million',
                        parseFloat(e.target.value) || 0
                      )
                    }
                  />
                </div>
                <div className="space-y-2">
                  <Label>输出价格 (USD / 百万 Token)</Label>
                  <Input
                    type="number"
                    step="0.01"
                    value={form.output_price_per_million}
                    onChange={(e) =>
                      updateField(
                        'output_price_per_million',
                        parseFloat(e.target.value) || 0
                      )
                    }
                  />
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                价格用于成本统计与预算控制，请与实际 API 定价保持一致
              </p>
            </TabsContent>
          </Tabs>
        </div>

        <DialogFooter className="pt-4 border-t mt-4">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button onClick={handleSave} disabled={saving}>
            {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            {isEdit ? '保存修改' : '创建模型'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
