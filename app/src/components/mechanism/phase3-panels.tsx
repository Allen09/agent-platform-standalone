'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Lock, Play, RefreshCw, Save } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { apiGet, apiPost, apiPut } from '@/lib/api';
import { toast } from 'sonner';

/* ============================ hybrid 组合编排 ============================ */

interface ChildModel {
  id: string;
  code: string;
  name: string;
  kind?: string;
}

interface HybridForm {
  mode: string;
  childModelId: string;
  versionPolicy: string;
  version: string;
  inputMapping: string;
  params: string;
  strictUnit: boolean;
  mechanismOnFailure: string;
  fallbackOutputs: string;
  llmAlias: string;
  systemPrompt: string;
  promptTemplate: string;
  temperature: string;
  maxTokens: string;
  llmOnFailure: string;
  hypothesisSchema: string;
  hypothesisOutputVar: string;
  outputVar: string;
}

function str(v: unknown, fallback = ''): string {
  if (v === null || v === undefined) return fallback;
  return typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v);
}

function parsedPlan(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function buildForm(plan: Record<string, unknown>): HybridForm {
  const mechanism = parsedPlan(plan.mechanism);
  const llm = parsedPlan(plan.llm);
  const hypothesis = parsedPlan(plan.hypothesis);
  return {
    mode: str(plan.mode, 'mechanism_first'),
    childModelId: str(mechanism.model_id),
    versionPolicy: str(mechanism.version_policy, 'latest_published'),
    version: mechanism.version === undefined || mechanism.version === null ? '' : String(mechanism.version),
    inputMapping: JSON.stringify(mechanism.input_mapping ?? {}, null, 2),
    params: JSON.stringify(mechanism.params ?? {}, null, 2),
    strictUnit: Boolean(mechanism.strict_unit),
    mechanismOnFailure: str(mechanism.on_failure, 'degrade'),
    fallbackOutputs: JSON.stringify(mechanism.fallback_outputs ?? {}, null, 2),
    llmAlias: str(llm.model_alias),
    systemPrompt: str(llm.system_prompt),
    promptTemplate: str(llm.prompt_template),
    temperature: llm.temperature === undefined || llm.temperature === null ? '' : String(llm.temperature),
    maxTokens: llm.max_tokens === undefined || llm.max_tokens === null ? '' : String(llm.max_tokens),
    llmOnFailure: str(llm.on_failure, 'degrade'),
    hypothesisSchema: JSON.stringify(hypothesis.schema ?? [], null, 2),
    hypothesisOutputVar: str(hypothesis.output_var, 'llm_hypothesis'),
    outputVar: str(plan.output_var, 'llm_explanation'),
  };
}

function parseJsonField(text: string, label: string, expectArray = false): unknown {
  const trimmed = text.trim();
  if (!trimmed) return expectArray ? [] : {};
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    throw new Error(`${label} 不是合法 JSON`);
  }
  if (expectArray) {
    if (!Array.isArray(value)) throw new Error(`${label} 必须是数组`);
  } else if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} 必须是对象`);
  }
  return value;
}

export function HybridPlanPanel({
  modelId,
  versionId,
  versionNo,
  plan,
  editable,
  onSaved,
}: {
  modelId: string;
  versionId: string;
  versionNo: number;
  plan: unknown;
  editable: boolean;
  onSaved: () => void | Promise<void>;
}) {
  const [form, setForm] = useState<HybridForm>(() => buildForm(parsedPlan(plan)));
  const [children, setChildren] = useState<ChildModel[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setForm(buildForm(parsedPlan(plan)));
  }, [versionId, plan]);

  useEffect(() => {
    apiGet<{ list: ChildModel[] }>('/mechanism-models', { kind: 'mechanism', page_size: 200 })
      .then((res) => {
        if (res.code === 0) setChildren(res.data.list || []);
      })
      .catch(() => {});
  }, []);

  const patch = (p: Partial<HybridForm>) => setForm((prev) => ({ ...prev, ...p }));

  const handleSave = async () => {
    if (!editable) {
      toast.error('只有草稿/已验证版本可修改组合编排');
      return;
    }
    if (!form.childModelId) {
      toast.error('请选择子机理模型');
      return;
    }
    if (!form.llmAlias.trim()) {
      toast.error('请填写 LLM 模型别名');
      return;
    }
    const llmPayload: Record<string, unknown> = {
      model_alias: form.llmAlias.trim(),
      system_prompt: form.systemPrompt.trim() || undefined,
      prompt_template: form.promptTemplate.trim() || undefined,
      on_failure: form.llmOnFailure,
    };
    if (form.temperature.trim()) llmPayload.temperature = Number(form.temperature);
    if (form.maxTokens.trim()) llmPayload.max_tokens = Number(form.maxTokens);

    let payload: Record<string, unknown>;
    try {
      const mechanism: Record<string, unknown> = {
        model_id: form.childModelId,
        version_policy: form.versionPolicy,
        input_mapping: parseJsonField(form.inputMapping, 'input_mapping'),
        params: parseJsonField(form.params, 'mechanism.params'),
        strict_unit: form.strictUnit,
        on_failure: form.mechanismOnFailure,
        fallback_outputs: parseJsonField(form.fallbackOutputs, 'fallback_outputs'),
      };
      if (form.versionPolicy === 'pinned') {
        const v = Number(form.version);
        if (!Number.isFinite(v) || v <= 0) throw new Error('pinned 模式必须填写正数版本号');
        mechanism.version = v;
      }
      payload = {
        mode: form.mode,
        mechanism,
        llm: llmPayload,
        output_var: form.outputVar.trim() || 'llm_explanation',
      };
      if (form.mode === 'llm_first') {
        payload.hypothesis = {
          schema: parseJsonField(form.hypothesisSchema, 'hypothesis.schema', true),
          prompt_template: form.promptTemplate.trim() || undefined,
          output_var: form.hypothesisOutputVar.trim() || 'llm_hypothesis',
        };
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      return;
    }

    setBusy(true);
    try {
      const res = await apiPut(`/mechanism-models/${modelId}/versions/${versionId}/hybrid`, { plan: payload });
      if (res.code === 0) {
        toast.success('组合编排已保存');
        await onSaved();
      } else {
        toast.error(res.msg || '保存失败');
      }
    } catch (e) {
      toast.error('保存失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="bg-slate-900/50 border-slate-800">
      <CardHeader className="py-3 px-4 flex flex-row items-center justify-between">
        <CardTitle className="text-xs text-slate-300">
          hybrid 组合编排（v{versionNo}）
        </CardTitle>
        <Badge variant="outline" className="text-[10px] text-violet-400 border-violet-500/20">
          {form.mode === 'llm_first' ? 'LLM 假设 → 机理试算' : '机理计算 → LLM 解释'}
        </Badge>
      </CardHeader>
      <CardContent className="px-4 pb-4 space-y-3">
        {!editable ? (
          <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-300">
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              当前版本已发布，组合编排为只读；点击右上角「新建版本」创建草稿后即可切换组合模式。
            </span>
          </div>
        ) : null}
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-x-4 gap-y-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <Label className="text-[11px] text-slate-400">组合模式</Label>
              {!editable ? (
                <Badge variant="outline" className="h-4 px-1 text-[10px] text-amber-300 border-amber-500/30">
                  只读
                </Badge>
              ) : null}
            </div>
            <Select value={form.mode} onValueChange={(v) => patch({ mode: v })} disabled={!editable}>
              <SelectTrigger
                title={form.mode}
                className={`h-8 text-xs mt-1 w-full min-w-0 ${
                  editable ? 'bg-slate-800 border-slate-700' : 'bg-slate-900/60 border-dashed border-slate-700 text-slate-400'
                }`}
              >
                <SelectValue className="min-w-0 truncate" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="mechanism_first">mechanism_first（机理先算 → LLM 解释）</SelectItem>
                <SelectItem value="llm_first">llm_first（LLM 出假设 → 机理试算）</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-0">
            <Label className="text-[11px] text-slate-400">子机理模型</Label>
            <Select
              value={form.childModelId || undefined}
              onValueChange={(v) => patch({ childModelId: v })}
              disabled={!editable}
            >
              <SelectTrigger
                title={children.find((c) => c.id === form.childModelId)?.code}
                className="h-8 text-xs bg-slate-800 border-slate-700 mt-1 w-full min-w-0"
              >
                <SelectValue className="min-w-0 truncate" placeholder="选择 kind=mechanism 的模型" />
              </SelectTrigger>
              <SelectContent>
                {children.length === 0 ? (
                  <SelectItem value="__empty__" disabled>
                    暂无可用机理模型
                  </SelectItem>
                ) : (
                  children.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.code} · {c.name}
                    </SelectItem>
                  ))
                )}
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-0">
            <Label className="text-[11px] text-slate-400">子模型版本策略</Label>
            <div className="flex gap-2 mt-1 min-w-0">
              <Select value={form.versionPolicy} onValueChange={(v) => patch({ versionPolicy: v })} disabled={!editable}>
                <SelectTrigger
                  title={form.versionPolicy === 'pinned' ? 'pinned' : '跟随最新已发布'}
                  className="h-8 text-xs bg-slate-800 border-slate-700 w-full min-w-0"
                >
                  <SelectValue className="min-w-0 truncate" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="latest_published">跟随最新已发布</SelectItem>
                  <SelectItem value="pinned">固定版本</SelectItem>
                </SelectContent>
              </Select>
              {form.versionPolicy === 'pinned' ? (
                <Input
                  value={form.version}
                  onChange={(e) => patch({ version: e.target.value })}
                  disabled={!editable}
                  placeholder="版本号"
                  className="h-8 w-20 shrink-0 text-xs bg-slate-800 border-slate-700"
                />
              ) : null}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="min-w-0">
            <Label className="text-[11px] text-slate-400">input_mapping（子模型输入 code → 表达式，JSON）</Label>
            <Textarea
              value={form.inputMapping}
              onChange={(e) => patch({ inputMapping: e.target.value })}
              rows={6}
              disabled={!editable}
              className="mt-1 bg-slate-800 border-slate-700 font-mono text-xs"
            />
            <div className="text-[10px] text-slate-500 mt-1">
              支持 {'{{inputs.X}}'} / {'{{params.X}}'} / 常量；留空 {'{}'} 表示同名透传。
            </div>
          </div>
          <div className="min-w-0">
            <Label className="text-[11px] text-slate-400">mechanism.params（子模型参数覆盖，JSON）</Label>
            <Textarea
              value={form.params}
              onChange={(e) => patch({ params: e.target.value })}
              rows={6}
              disabled={!editable}
              className="mt-1 w-full bg-slate-800 border-slate-700 font-mono text-xs"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-x-4 gap-y-3">
          <div className="min-w-0">
            <Label className="text-[11px] text-slate-400">机理步骤失败策略</Label>
            <Select
              value={form.mechanismOnFailure}
              onValueChange={(v) => patch({ mechanismOnFailure: v })}
              disabled={!editable}
            >
              <SelectTrigger className="h-8 text-xs bg-slate-800 border-slate-700 mt-1 w-full min-w-0">
                <SelectValue className="min-w-0 truncate" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="degrade">degrade（降级继续）</SelectItem>
                <SelectItem value="abort">abort（整体失败）</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-0">
            <Label className="text-[11px] text-slate-400">fallback_outputs（降级兜底输出，JSON）</Label>
            <Input
              value={form.fallbackOutputs}
              onChange={(e) => patch({ fallbackOutputs: e.target.value })}
              disabled={!editable}
              className="h-8 w-full min-w-0 text-xs bg-slate-800 border-slate-700 mt-1 font-mono"
              placeholder='{"output_code": 0}'
            />
          </div>
          <div className="flex items-end gap-3 min-w-0">
            <div className="flex items-center justify-between flex-1 min-w-0 h-8 px-2 rounded border border-slate-700 bg-slate-800">
              <span className="text-[11px] text-slate-400">严格量纲校验</span>
              <Switch checked={form.strictUnit} onCheckedChange={(v) => patch({ strictUnit: v })} disabled={!editable} />
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="min-w-0">
            <Label className="text-[11px] text-slate-400">LLM 模型别名</Label>
            <Input
              value={form.llmAlias}
              onChange={(e) => patch({ llmAlias: e.target.value })}
              disabled={!editable}
              className="h-8 w-full min-w-0 text-xs bg-slate-800 border-slate-700 mt-1"
              placeholder="例如 steel-expert"
            />
          </div>
          <div className="grid grid-cols-3 gap-2 min-w-0">
            <div className="min-w-0">
              <Label className="text-[11px] text-slate-400">temperature</Label>
              <Input
                value={form.temperature}
                onChange={(e) => patch({ temperature: e.target.value })}
                disabled={!editable}
                className="h-8 w-full min-w-0 text-xs bg-slate-800 border-slate-700 mt-1"
              />
            </div>
            <div className="min-w-0">
              <Label className="text-[11px] text-slate-400">max_tokens</Label>
              <Input
                value={form.maxTokens}
                onChange={(e) => patch({ maxTokens: e.target.value })}
                disabled={!editable}
                className="h-8 w-full min-w-0 text-xs bg-slate-800 border-slate-700 mt-1"
              />
            </div>
            <div className="min-w-0">
              <Label className="text-[11px] text-slate-400">LLM 失败策略</Label>
              <Select value={form.llmOnFailure} onValueChange={(v) => patch({ llmOnFailure: v })} disabled={!editable}>
                <SelectTrigger className="h-8 text-xs bg-slate-800 border-slate-700 mt-1 w-full min-w-0">
                  <SelectValue className="min-w-0 truncate" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="degrade">degrade</SelectItem>
                  <SelectItem value="abort">abort</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>

        <div className="min-w-0">
          <Label className="text-[11px] text-slate-400">system_prompt</Label>
          <Textarea
            value={form.systemPrompt}
            onChange={(e) => patch({ systemPrompt: e.target.value })}
            rows={2}
            disabled={!editable}
            className="mt-1 w-full bg-slate-800 border-slate-700 text-xs"
          />
        </div>
        <div className="min-w-0">
          <Label className="text-[11px] text-slate-400">prompt_template</Label>
          <Textarea
            value={form.promptTemplate}
            onChange={(e) => patch({ promptTemplate: e.target.value })}
            rows={4}
            disabled={!editable}
            className="mt-1 w-full bg-slate-800 border-slate-700 font-mono text-xs"
            placeholder={
              form.mode === 'llm_first'
                ? '使用 {{inputs.X}} / {{params.X}} 描述工况，要求 LLM 只输出 JSON'
                : '使用 {{mechanism.outputs.X}} / {{mechanism.warnings}} 引用机理结果'
            }
          />
        </div>

        {form.mode === 'llm_first' ? (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="min-w-0">
              <Label className="text-[11px] text-slate-400">hypothesis.schema（JSON 数组）</Label>
              <Textarea
                value={form.hypothesisSchema}
                onChange={(e) => patch({ hypothesisSchema: e.target.value })}
                rows={5}
                disabled={!editable}
                className="mt-1 w-full bg-slate-800 border-slate-700 font-mono text-xs"
                placeholder='[{"code":"tapping_temp","unit":"℃","min":1600,"max":1750}]'
              />
            </div>
            <div className="space-y-3 min-w-0">
              <div className="min-w-0">
                <Label className="text-[11px] text-slate-400">假设输出变量名</Label>
                <Input
                  value={form.hypothesisOutputVar}
                  onChange={(e) => patch({ hypothesisOutputVar: e.target.value })}
                  disabled={!editable}
                  className="h-8 w-full min-w-0 text-xs bg-slate-800 border-slate-700 mt-1"
                />
              </div>
              <div className="min-w-0">
                <Label className="text-[11px] text-slate-400">LLM 文本输出变量名</Label>
                <Input
                  value={form.outputVar}
                  onChange={(e) => patch({ outputVar: e.target.value })}
                  disabled={!editable}
                  className="h-8 w-full min-w-0 text-xs bg-slate-800 border-slate-700 mt-1"
                />
              </div>
            </div>
          </div>
        ) : (
          <div className="min-w-0">
            <Label className="text-[11px] text-slate-400">LLM 文本输出变量名</Label>
            <Input
              value={form.outputVar}
              onChange={(e) => patch({ outputVar: e.target.value })}
              disabled={!editable}
              className="h-8 w-full min-w-0 text-xs bg-slate-800 border-slate-700 mt-1"
            />
          </div>
        )}

        <div className="flex items-center gap-2">
          <Button size="sm" className="h-8 text-xs" onClick={() => void handleSave()} disabled={!editable || busy}>
            <Save className="h-3 w-3 mr-1" /> 保存组合编排
          </Button>
          <span className="text-[11px] text-slate-500">
            每一步（机理/LLM、版本、耗时、token、降级原因）都会写入调用轨迹，可在调用记录中查看。
          </span>
        </div>
      </CardContent>
    </Card>
  );
}

/* ============================ 精度漂移监控 ============================ */

interface DriftMetrics {
  sample_size: number;
  mae: number | null;
  bias_mean: number | null;
  exceed_count: number;
  exceed_ratio: number | null;
  rmse: number | null;
  max_abs_error: number | null;
  status: 'insufficient' | 'ok' | 'alert';
  reasons: string[];
}

interface DriftGroup {
  key: Record<string, string | number | null>;
  metrics: DriftMetrics;
}

interface DriftResponse {
  window_days: number;
  sample_size: number;
  overall: DriftGroup[];
  by_version: DriftGroup[];
  by_line: DriftGroup[];
  trend: Array<{ day: string; metrics: DriftMetrics }>;
  open_alerts: Array<Record<string, unknown>>;
  open_alert_count: number;
}

interface DriftConfigRow {
  id?: string;
  output_code?: string;
  window_days?: number;
  error_threshold?: number | null;
  mae_threshold?: number | null;
  bias_threshold?: number | null;
  exceed_ratio_threshold?: number | null;
  min_samples?: number | null;
  enabled?: boolean;
  schedule_cron?: string | null;
  timezone?: string | null;
  next_run_at?: string | null;
  last_run_at?: string | null;
  last_status?: string | null;
  last_error?: string | null;
}

interface InvocationRow {
  id: string;
  version?: number | null;
  created_at?: string | null;
  outputs?: Record<string, unknown> | null;
}

const statusMeta: Record<string, { label: string; className: string }> = {
  insufficient: { label: '样本不足', className: 'bg-slate-500/10 text-slate-400 border-slate-500/20' },
  ok: { label: '正常', className: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20' },
  alert: { label: '超阈告警', className: 'bg-rose-500/10 text-rose-400 border-rose-500/20' },
};

function numText(v: number | null | undefined, digits = 4): string {
  return v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(digits);
}

function pctText(v: number | null | undefined): string {
  return v === null || v === undefined || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(2)}%`;
}

export function DriftPanel({ modelId, canWrite }: { modelId: string; canWrite: boolean }) {
  const [metrics, setMetrics] = useState<DriftResponse | null>(null);
  const [windowDays, setWindowDays] = useState('7');
  const [busy, setBusy] = useState(false);

  const [config, setConfig] = useState<DriftConfigRow>({
    output_code: '*',
    window_days: 7,
    error_threshold: 1,
    exceed_ratio_threshold: 0.3,
    min_samples: 5,
    enabled: true,
  });

  const [sample, setSample] = useState({
    output_code: '',
    actual_value: '',
    predicted_value: '',
    version: '',
    line_id: '',
    observed_at: '',
  });

  const [invocations, setInvocations] = useState<InvocationRow[]>([]);
  const [backfill, setBackfill] = useState({ invocation_id: '', actual: '{}' });

  const loadMetrics = useCallback(
    async (days: string) => {
      try {
        const res = await apiGet<DriftResponse>(`/mechanism-models/${modelId}/drift/metrics`, {
          window_days: days,
        });
        if (res.code === 0 && res.data) setMetrics(res.data);
      } catch {
        /* ignore */
      }
    },
    [modelId],
  );

  const loadConfig = useCallback(async () => {
    try {
      const res = await apiGet<DriftConfigRow[]>(`/mechanism-models/${modelId}/drift/config`);
      if (res.code === 0 && Array.isArray(res.data)) {
        const picked = res.data.find((c) => c.output_code === '*') ?? res.data[0];
        if (picked) setConfig(picked);
      }
    } catch {
      /* ignore */
    }
  }, [modelId]);

  const loadInvocations = useCallback(async () => {
    try {
      const res = await apiGet<{ list: InvocationRow[] }>(`/mechanism-models/${modelId}/invocations`, {
        page_size: 20,
      });
      if (res.code === 0) setInvocations(res.data.list || []);
    } catch {
      /* ignore */
    }
  }, [modelId]);

  useEffect(() => {
    void loadMetrics(windowDays);
    void loadConfig();
    void loadInvocations();
  }, [loadMetrics, loadConfig, loadInvocations, windowDays]);

  const overall = useMemo<DriftMetrics | null>(() => {
    if (!metrics || metrics.overall.length === 0) return null;
    return metrics.overall[0].metrics;
  }, [metrics]);

  const saveConfig = async () => {
    setBusy(true);
    try {
      const payload = {
        output_code: config.output_code || '*',
        window_days: Number(config.window_days ?? 7),
        error_threshold: config.error_threshold ?? null,
        mae_threshold: config.mae_threshold ?? null,
        bias_threshold: config.bias_threshold ?? null,
        exceed_ratio_threshold: config.exceed_ratio_threshold ?? null,
        min_samples: Number(config.min_samples ?? 5),
        enabled: config.enabled ?? true,
        schedule_cron: config.schedule_cron?.trim() || null,
        timezone: config.timezone?.trim() || 'UTC',
      };
      const res = await apiPut(`/mechanism-models/${modelId}/drift/config`, payload);
      if (res.code === 0) {
        toast.success('阈值配置已保存');
        await loadConfig();
        await loadMetrics(windowDays);
      } else {
        toast.error(res.msg || '保存失败');
      }
    } catch (e) {
      toast.error('保存失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const submitSample = async () => {
    if (!sample.output_code.trim()) {
      toast.error('请填写输出变量');
      return;
    }
    const actual = Number(sample.actual_value);
    const predicted = Number(sample.predicted_value);
    if (!Number.isFinite(actual) || !Number.isFinite(predicted)) {
      toast.error('实际值/模型输出必须是数字');
      return;
    }
    setBusy(true);
    try {
      const res = await apiPost(`/mechanism-models/${modelId}/drift/samples`, {
        output_code: sample.output_code.trim(),
        actual_value: actual,
        predicted_value: predicted,
        version: sample.version ? Number(sample.version) : null,
        line_id: sample.line_id.trim() || null,
        observed_at: sample.observed_at || null,
      });
      if (res.code === 0) {
        toast.success('样本已录入');
        setSample((prev) => ({ ...prev, actual_value: '', predicted_value: '' }));
        await loadMetrics(windowDays);
      } else {
        toast.error(res.msg || '录入失败');
      }
    } catch (e) {
      toast.error('录入失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const submitBackfill = async () => {
    if (!backfill.invocation_id) {
      toast.error('请选择调用记录');
      return;
    }
    let actual: Record<string, unknown>;
    try {
      actual = parseJsonField(backfill.actual, '实际值') as Record<string, unknown>;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      return;
    }
    setBusy(true);
    try {
      const res = await apiPost(`/mechanism-models/${modelId}/drift/samples`, {
        invocation_id: backfill.invocation_id,
        actual,
      });
      if (res.code === 0) {
        toast.success('调用回填完成');
        await loadMetrics(windowDays);
      } else {
        toast.error(res.msg || '回填失败');
      }
    } catch (e) {
      toast.error('回填失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const evaluate = async () => {
    setBusy(true);
    try {
      const res = await apiPost<{ alerts: unknown[]; sample_size: number }>(
        `/mechanism-models/${modelId}/drift/evaluate`,
        { window_days: Number(windowDays) },
      );
      if (res.code === 0) {
        toast.success(`评估完成，样本 ${res.data?.sample_size ?? 0}，新增告警 ${(res.data?.alerts || []).length}`);
        await loadMetrics(windowDays);
      } else {
        toast.error(res.msg || '评估失败');
      }
    } catch (e) {
      toast.error('评估失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const ackAlert = async (alertId: string) => {
    try {
      const res = await apiPost(`/mechanism-models/${modelId}/drift/alerts/${alertId}/ack`);
      if (res.code === 0) {
        toast.success('告警已确认');
        await loadMetrics(windowDays);
      } else {
        toast.error(res.msg || '确认失败');
      }
    } catch (e) {
      toast.error('确认失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const trendMax = useMemo(() => {
    if (!metrics) return 0;
    return Math.max(0, ...metrics.trend.map((t) => t.metrics.mae ?? 0));
  }, [metrics]);

  return (
    <div className="space-y-4">
      <Card className="bg-slate-900/50 border-slate-800">
        <CardHeader className="py-2 px-4 flex flex-row items-center justify-between">
          <CardTitle className="text-xs text-slate-300">当前漂移状态（窗口 {metrics?.window_days ?? windowDays} 天）</CardTitle>
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-slate-500">窗口</span>
            <Input
              value={windowDays}
              onChange={(e) => setWindowDays(e.target.value)}
              className="h-7 w-16 text-xs bg-slate-800 border-slate-700"
            />
            <span className="text-[11px] text-slate-500">天</span>
            <Button variant="outline" size="sm" className="h-7 text-xs border-slate-700" onClick={() => void loadMetrics(windowDays)}>
              <RefreshCw className="h-3 w-3 mr-1" /> 刷新
            </Button>
            <Button size="sm" className="h-7 text-xs" onClick={() => void evaluate()} disabled={busy || !canWrite}>
              <AlertTriangle className="h-3 w-3 mr-1" /> 手动评估
            </Button>
          </div>
        </CardHeader>
        <CardContent className="px-4 pb-4 space-y-3">
          {!metrics ? (
            <div className="text-xs text-slate-500 py-6 text-center">暂无漂移数据</div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-3">
                {overall ? (
                  <Badge variant="outline" className={`text-[10px] ${statusMeta[overall.status].className}`}>
                    {statusMeta[overall.status].label}
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-[10px] bg-slate-500/10 text-slate-400 border-slate-500/20">
                    无对照样本
                  </Badge>
                )}
                <span className="text-[11px] text-slate-400">样本 {overall?.sample_size ?? 0}</span>
                <span className="text-[11px] text-slate-400">MAE {numText(overall?.mae)}</span>
                <span className="text-[11px] text-slate-400">偏差均值 {numText(overall?.bias_mean)}</span>
                <span className="text-[11px] text-slate-400">超阈比例 {pctText(overall?.exceed_ratio)}</span>
                <span className="text-[11px] text-slate-400">RMSE {numText(overall?.rmse)}</span>
                <span className="text-[11px] text-slate-400">待确认告警 {metrics.open_alert_count}</span>
              </div>
              {overall && overall.reasons.length > 0 ? (
                <div className="text-[11px] text-amber-400">{overall.reasons.join('；')}</div>
              ) : null}

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div>
                  <div className="text-[11px] text-slate-400 mb-1">按版本</div>
                  <Table>
                    <TableHeader>
                      <TableRow className="border-slate-800 hover:bg-transparent">
                        <TableHead className="text-xs text-slate-400">版本</TableHead>
                        <TableHead className="text-xs text-slate-400">输出</TableHead>
                        <TableHead className="text-xs text-slate-400">样本</TableHead>
                        <TableHead className="text-xs text-slate-400">MAE</TableHead>
                        <TableHead className="text-xs text-slate-400">偏差</TableHead>
                        <TableHead className="text-xs text-slate-400">超阈%</TableHead>
                        <TableHead className="text-xs text-slate-400">状态</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {metrics.by_version.length === 0 ? (
                        <TableRow className="border-slate-800">
                          <TableCell colSpan={7} className="text-xs text-slate-500 py-4 text-center">
                            暂无样本
                          </TableCell>
                        </TableRow>
                      ) : (
                        metrics.by_version.map((g) => (
                          <TableRow key={JSON.stringify(g.key)} className="border-slate-800">
                            <TableCell className="text-xs text-slate-400">v{String(g.key.version ?? '—')}</TableCell>
                            <TableCell className="text-xs text-slate-400 font-mono">{String(g.key.output_code ?? '—')}</TableCell>
                            <TableCell className="text-xs text-slate-400">{g.metrics.sample_size}</TableCell>
                            <TableCell className="text-xs text-slate-400">{numText(g.metrics.mae)}</TableCell>
                            <TableCell className="text-xs text-slate-400">{numText(g.metrics.bias_mean)}</TableCell>
                            <TableCell className="text-xs text-slate-400">{pctText(g.metrics.exceed_ratio)}</TableCell>
                            <TableCell className={`text-xs ${g.metrics.status === 'alert' ? 'text-rose-400' : 'text-slate-400'}`}>
                              {statusMeta[g.metrics.status].label}
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                </div>
                <div>
                  <div className="text-[11px] text-slate-400 mb-1">按产线</div>
                  <Table>
                    <TableHeader>
                      <TableRow className="border-slate-800 hover:bg-transparent">
                        <TableHead className="text-xs text-slate-400">产线</TableHead>
                        <TableHead className="text-xs text-slate-400">输出</TableHead>
                        <TableHead className="text-xs text-slate-400">样本</TableHead>
                        <TableHead className="text-xs text-slate-400">MAE</TableHead>
                        <TableHead className="text-xs text-slate-400">偏差</TableHead>
                        <TableHead className="text-xs text-slate-400">超阈%</TableHead>
                        <TableHead className="text-xs text-slate-400">状态</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {metrics.by_line.length === 0 ? (
                        <TableRow className="border-slate-800">
                          <TableCell colSpan={7} className="text-xs text-slate-500 py-4 text-center">
                            暂无样本
                          </TableCell>
                        </TableRow>
                      ) : (
                        metrics.by_line.map((g) => (
                          <TableRow key={JSON.stringify(g.key)} className="border-slate-800">
                            <TableCell className="text-xs text-slate-400">{String(g.key.line_id || '未指定')}</TableCell>
                            <TableCell className="text-xs text-slate-400 font-mono">{String(g.key.output_code ?? '—')}</TableCell>
                            <TableCell className="text-xs text-slate-400">{g.metrics.sample_size}</TableCell>
                            <TableCell className="text-xs text-slate-400">{numText(g.metrics.mae)}</TableCell>
                            <TableCell className="text-xs text-slate-400">{numText(g.metrics.bias_mean)}</TableCell>
                            <TableCell className="text-xs text-slate-400">{pctText(g.metrics.exceed_ratio)}</TableCell>
                            <TableCell className={`text-xs ${g.metrics.status === 'alert' ? 'text-rose-400' : 'text-slate-400'}`}>
                              {statusMeta[g.metrics.status].label}
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                </div>
              </div>

              <div>
                <div className="text-[11px] text-slate-400 mb-1">按天趋势（MAE）</div>
                {metrics.trend.length === 0 ? (
                  <div className="text-xs text-slate-500 py-3">暂无趋势数据</div>
                ) : (
                  <div className="space-y-1">
                    {metrics.trend.map((t) => {
                      const ratio = trendMax > 0 ? (t.metrics.mae ?? 0) / trendMax : 0;
                      return (
                        <div key={t.day} className="flex items-center gap-2">
                          <span className="text-[11px] text-slate-500 w-24">{t.day}</span>
                          <div className="flex-1 h-2 rounded bg-slate-800 overflow-hidden">
                            <div
                              className={t.metrics.status === 'alert' ? 'h-full bg-rose-500' : 'h-full bg-emerald-500'}
                              style={{ width: `${Math.max(2, ratio * 100)}%` }}
                            />
                          </div>
                          <span className="text-[11px] text-slate-400 w-40 text-right">
                            n={t.metrics.sample_size} · MAE {numText(t.metrics.mae)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <Card className="bg-slate-900/50 border-slate-800">
        <CardHeader className="py-2 px-4">
          <CardTitle className="text-xs text-slate-300">阈值配置（output_code=* 为默认，可单独覆盖某输出）</CardTitle>
        </CardHeader>
        <CardContent className="px-4 pb-4 space-y-3">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div>
              <Label className="text-[11px] text-slate-400">输出变量</Label>
              <Input
                value={config.output_code ?? '*'}
                onChange={(e) => setConfig((p) => ({ ...p, output_code: e.target.value }))}
                className="h-8 text-xs bg-slate-800 border-slate-700 mt-1 font-mono"
              />
            </div>
            <div>
              <Label className="text-[11px] text-slate-400">窗口天数</Label>
              <Input
                value={String(config.window_days ?? 7)}
                onChange={(e) => setConfig((p) => ({ ...p, window_days: Number(e.target.value) }))}
                className="h-8 text-xs bg-slate-800 border-slate-700 mt-1"
              />
            </div>
            <div>
              <Label className="text-[11px] text-slate-400">单样本误差阈值</Label>
              <Input
                value={config.error_threshold === null || config.error_threshold === undefined ? '' : String(config.error_threshold)}
                onChange={(e) => setConfig((p) => ({ ...p, error_threshold: e.target.value === '' ? null : Number(e.target.value) }))}
                className="h-8 text-xs bg-slate-800 border-slate-700 mt-1"
              />
            </div>
            <div>
              <Label className="text-[11px] text-slate-400">MAE 阈值</Label>
              <Input
                value={config.mae_threshold === null || config.mae_threshold === undefined ? '' : String(config.mae_threshold)}
                onChange={(e) => setConfig((p) => ({ ...p, mae_threshold: e.target.value === '' ? null : Number(e.target.value) }))}
                className="h-8 text-xs bg-slate-800 border-slate-700 mt-1"
              />
            </div>
            <div>
              <Label className="text-[11px] text-slate-400">偏差均值阈值</Label>
              <Input
                value={config.bias_threshold === null || config.bias_threshold === undefined ? '' : String(config.bias_threshold)}
                onChange={(e) => setConfig((p) => ({ ...p, bias_threshold: e.target.value === '' ? null : Number(e.target.value) }))}
                className="h-8 text-xs bg-slate-800 border-slate-700 mt-1"
              />
            </div>
            <div>
              <Label className="text-[11px] text-slate-400">超阈比例阈值（0-1）</Label>
              <Input
                value={
                  config.exceed_ratio_threshold === null || config.exceed_ratio_threshold === undefined
                    ? ''
                    : String(config.exceed_ratio_threshold)
                }
                onChange={(e) =>
                  setConfig((p) => ({ ...p, exceed_ratio_threshold: e.target.value === '' ? null : Number(e.target.value) }))
                }
                className="h-8 text-xs bg-slate-800 border-slate-700 mt-1"
              />
            </div>
            <div>
              <Label className="text-[11px] text-slate-400">最小样本数</Label>
              <Input
                value={String(config.min_samples ?? 5)}
                onChange={(e) => setConfig((p) => ({ ...p, min_samples: Number(e.target.value) }))}
                className="h-8 text-xs bg-slate-800 border-slate-700 mt-1"
              />
            </div>
            <div>
              <Label className="text-[11px] text-slate-400">周期评估 cron（留空=仅手动）</Label>
              <Input
                value={config.schedule_cron ?? ''}
                onChange={(e) => setConfig((p) => ({ ...p, schedule_cron: e.target.value || null }))}
                placeholder="0 */6 * * *"
                className="h-8 text-xs bg-slate-800 border-slate-700 mt-1 font-mono"
              />
            </div>
            <div>
              <Label className="text-[11px] text-slate-400">时区</Label>
              <Input
                value={config.timezone ?? 'UTC'}
                onChange={(e) => setConfig((p) => ({ ...p, timezone: e.target.value || 'UTC' }))}
                placeholder="UTC"
                className="h-8 text-xs bg-slate-800 border-slate-700 mt-1 font-mono"
              />
            </div>
            <div className="flex items-end pb-1 gap-3">
              <div className="flex items-center justify-between flex-1 h-8 px-2 rounded border border-slate-700 bg-slate-800">
                <span className="text-[11px] text-slate-400">启用</span>
                <Switch checked={config.enabled ?? true} onCheckedChange={(v) => setConfig((p) => ({ ...p, enabled: v }))} />
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" className="h-8 text-xs" onClick={() => void saveConfig()} disabled={busy || !canWrite}>
              <Save className="h-3 w-3 mr-1" /> 保存阈值
            </Button>
            <span className="text-[11px] text-slate-500">
              留空 cron 时仅手动触发；填写后由进程内 scheduler 按周期评估
              {config.next_run_at ? `，下次 ${new Date(config.next_run_at).toLocaleString()}` : ''}
              {config.last_status ? `，上次 ${config.last_status}` : ''}
            </span>
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card className="bg-slate-900/50 border-slate-800">
          <CardHeader className="py-2 px-4">
            <CardTitle className="text-xs text-slate-300">手工录入对照样本</CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-4 space-y-2">
            <div className="grid grid-cols-2 gap-2">
              <div>
                <Label className="text-[11px] text-slate-400">输出变量</Label>
                <Input
                  value={sample.output_code}
                  onChange={(e) => setSample((p) => ({ ...p, output_code: e.target.value }))}
                  className="h-8 text-xs bg-slate-800 border-slate-700 mt-1 font-mono"
                />
              </div>
              <div>
                <Label className="text-[11px] text-slate-400">版本号（可选）</Label>
                <Input
                  value={sample.version}
                  onChange={(e) => setSample((p) => ({ ...p, version: e.target.value }))}
                  className="h-8 text-xs bg-slate-800 border-slate-700 mt-1"
                />
              </div>
              <div>
                <Label className="text-[11px] text-slate-400">实际值</Label>
                <Input
                  value={sample.actual_value}
                  onChange={(e) => setSample((p) => ({ ...p, actual_value: e.target.value }))}
                  className="h-8 text-xs bg-slate-800 border-slate-700 mt-1"
                />
              </div>
              <div>
                <Label className="text-[11px] text-slate-400">模型输出</Label>
                <Input
                  value={sample.predicted_value}
                  onChange={(e) => setSample((p) => ({ ...p, predicted_value: e.target.value }))}
                  className="h-8 text-xs bg-slate-800 border-slate-700 mt-1"
                />
              </div>
              <div>
                <Label className="text-[11px] text-slate-400">产线 ID（可选）</Label>
                <Input
                  value={sample.line_id}
                  onChange={(e) => setSample((p) => ({ ...p, line_id: e.target.value }))}
                  className="h-8 text-xs bg-slate-800 border-slate-700 mt-1"
                />
              </div>
              <div>
                <Label className="text-[11px] text-slate-400">观测时间（可选 ISO）</Label>
                <Input
                  value={sample.observed_at}
                  onChange={(e) => setSample((p) => ({ ...p, observed_at: e.target.value }))}
                  className="h-8 text-xs bg-slate-800 border-slate-700 mt-1"
                  placeholder="2026-11-03T08:00:00Z"
                />
              </div>
            </div>
            <Button size="sm" className="h-8 text-xs" onClick={() => void submitSample()} disabled={busy || !canWrite}>
              <Play className="h-3 w-3 mr-1" /> 录入样本
            </Button>
          </CardContent>
        </Card>

        <Card className="bg-slate-900/50 border-slate-800">
          <CardHeader className="py-2 px-4">
            <CardTitle className="text-xs text-slate-300">从调用记录回填实际值</CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-4 space-y-2">
            <div>
              <Label className="text-[11px] text-slate-400">调用记录</Label>
              <Select value={backfill.invocation_id || undefined} onValueChange={(v) => setBackfill((p) => ({ ...p, invocation_id: v }))}>
                <SelectTrigger className="h-8 text-xs bg-slate-800 border-slate-700 mt-1">
                  <SelectValue placeholder="选择最近调用" />
                </SelectTrigger>
                <SelectContent>
                  {invocations.length === 0 ? (
                    <SelectItem value="__empty__" disabled>
                      暂无调用记录
                    </SelectItem>
                  ) : (
                    invocations.map((inv) => (
                      <SelectItem key={inv.id} value={inv.id}>
                        v{inv.version ?? '—'} · {inv.created_at ? new Date(inv.created_at).toLocaleString() : inv.id}
                      </SelectItem>
                    ))
                  )}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label className="text-[11px] text-slate-400">actual（输出编码 → 实际值，JSON）</Label>
              <Textarea
                value={backfill.actual}
                onChange={(e) => setBackfill((p) => ({ ...p, actual: e.target.value }))}
                rows={4}
                className="mt-1 bg-slate-800 border-slate-700 font-mono text-xs"
                placeholder='{"output_code": 123.4}'
              />
            </div>
            <Button size="sm" className="h-8 text-xs" onClick={() => void submitBackfill()} disabled={busy || !canWrite}>
              回填并计算
            </Button>
          </CardContent>
        </Card>
      </div>

      <Card className="bg-slate-900/50 border-slate-800">
        <CardHeader className="py-2 px-4">
          <CardTitle className="text-xs text-slate-300">待确认告警（{metrics?.open_alert_count ?? 0}）</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="border-slate-800 hover:bg-transparent">
                  <TableHead className="text-xs text-slate-400">时间</TableHead>
                  <TableHead className="text-xs text-slate-400">输出</TableHead>
                  <TableHead className="text-xs text-slate-400">版本/产线</TableHead>
                  <TableHead className="text-xs text-slate-400">MAE</TableHead>
                  <TableHead className="text-xs text-slate-400">偏差</TableHead>
                  <TableHead className="text-xs text-slate-400">超阈%</TableHead>
                  <TableHead className="text-xs text-slate-400">原因</TableHead>
                  <TableHead className="text-xs text-slate-400 w-16" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {!metrics || metrics.open_alerts.length === 0 ? (
                  <TableRow className="border-slate-800">
                    <TableCell colSpan={8} className="text-xs text-slate-500 py-6 text-center">
                      暂无待确认告警
                    </TableCell>
                  </TableRow>
                ) : (
                  metrics.open_alerts.map((a) => (
                    <TableRow key={String(a.id)} className="border-slate-800">
                      <TableCell className="text-xs text-slate-500">
                        {a.created_at ? new Date(String(a.created_at)).toLocaleString() : '—'}
                      </TableCell>
                      <TableCell className="text-xs text-slate-400 font-mono">{String(a.output_code ?? '—')}</TableCell>
                      <TableCell className="text-xs text-slate-400">
                        {a.version === null || a.version === undefined ? '—' : `v${String(a.version)}`}
                        {a.line_id ? ` / ${String(a.line_id)}` : ''}
                      </TableCell>
                      <TableCell className="text-xs text-slate-400">{numText(Number(a.mae))}</TableCell>
                      <TableCell className="text-xs text-slate-400">{numText(Number(a.bias_mean))}</TableCell>
                      <TableCell className="text-xs text-slate-400">{pctText(Number(a.exceed_ratio))}</TableCell>
                      <TableCell className="text-xs text-rose-400 max-w-[260px] truncate">
                        {String(a.triggered_reason ?? '')}
                      </TableCell>
                      <TableCell>
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-6 text-[11px] border-slate-700"
                          onClick={() => void ackAlert(String(a.id))}
                          disabled={!canWrite}
                        >
                          确认
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
