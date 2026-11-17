'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useCurrentUser } from '@/hooks/use-current-user';
import { canWrite, canWriteResource } from '@/lib/roles';
import {
  ArrowLeft,
  Archive,
  Gauge,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  Save,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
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
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { toast } from 'sonner';
import { apiGet, apiPost, apiPut, apiDelete } from '@/lib/api';
import { DriftPanel, HybridPlanPanel } from '@/components/mechanism/phase3-panels';

interface MechanismModel {
  id: string;
  code: string;
  name: string;
  description?: string | null;
  kind?: string;
  process_code: string;
  process_name?: string | null;
  line_id?: string | null;
  line_name?: string | null;
  mechanism_type: string;
  status: string;
  enabled: boolean;
  latest_version: number;
  published_version?: number | null;
  gray_version?: number | null;
  owner_id?: string | null;
  owner_name?: string | null;
  tags: string[];
  updated_at: string;
}

interface MechanismVersion {
  id: string;
  model_id: string;
  version: number;
  status: string;
  execution_mode: string;
  runtime_id?: string | null;
  runtime_config?: Record<string, unknown>;
  gray_config: Record<string, unknown>;
  hybrid_plan?: Record<string, unknown>;
  change_summary?: string | null;
  validation_result: Record<string, unknown>;
  published_at?: string | null;
  created_at: string;
}

interface MechanismVariable {
  id?: string;
  direction: 'input' | 'output' | 'parameter' | 'constant';
  code: string;
  name: string;
  unit?: string | null;
  dimension?: string | null;
  data_type?: string;
  required?: boolean;
  default_value?: unknown;
  min_value?: number | null;
  max_value?: number | null;
  enum_values?: unknown[];
  source_type?: string | null;
  source_tag?: string | null;
  tunable?: boolean;
  description?: string | null;
  sort_order?: number;
}

interface MechanismFormula {
  id?: string;
  output_code: string;
  expression: string;
  expression_lang?: string;
  unit?: string | null;
  depends_on?: string[];
  description?: string | null;
  sort_order?: number;
}

interface VersionDetail {
  version: MechanismVersion;
  variables: MechanismVariable[];
  formulas: MechanismFormula[];
}

interface ModelDetail {
  model: MechanismModel;
  versions: MechanismVersion[];
  bindings: Array<Record<string, unknown>>;
  invocation_count: number;
}

interface DataSourceOption {
  id: string;
  name: string;
  provider: string;
  enabled?: boolean;
}

interface ValidationIssue {
  level: 'error' | 'warning';
  code?: string;
  variable?: string;
  message: string;
}

interface LineRow {
  id: string;
  code: string;
  name: string;
  process_code: string;
}

interface RuntimeRow {
  id: string;
  name: string;
  type: string;
  base_url?: string | null;
  method?: string | null;
  status?: string | null;
  auth_type?: string | null;
}

interface RuntimeTestResult {
  ok: boolean;
  runtime_type: string;
  outputs?: Record<string, number>;
  raw_response?: string | null;
  http_status?: number | null;
  latency_ms?: number | null;
  error_code?: string | null;
  error?: string | null;
}

interface RuntimeHealthResult {
  ok: boolean;
  status: string;
  latency_ms: number | null;
  http_status: number | null;
  error_code: string | null;
  error: string | null;
}

interface DiffFieldChange {
  field: string;
  from: unknown;
  to: unknown;
}

interface DiffVariableChange {
  key: string;
  direction: string;
  code: string;
  changes: DiffFieldChange[];
}

interface DiffVariableGroup {
  added: Array<Record<string, unknown>>;
  removed: Array<Record<string, unknown>>;
  modified: DiffVariableChange[];
}

interface DiffFormulaGroup {
  added: Array<Record<string, unknown>>;
  removed: Array<Record<string, unknown>>;
  modified: Array<{ output_code: string; changes: DiffFieldChange[] }>;
}

interface DiffResult {
  left: { id: string; version: number };
  right: { id: string; version: number };
  variables: DiffVariableGroup;
  parameters: DiffVariableGroup;
  formulas: DiffFormulaGroup;
  execution: { changes: DiffFieldChange[] };
  summary: Record<string, number>;
}

interface GrayLineStats {
  line_id: string;
  calls: number;
  error_rate: number;
  p50_latency_ms: number | null;
  p95_latency_ms: number | null;
  p99_latency_ms: number | null;
  latency_max_ms: number | null;
}

interface GrayVersionMetrics {
  version: number;
  calls: number;
  errors: number;
  error_rate: number;
  p50_latency_ms: number | null;
  p95_latency_ms: number | null;
  p99_latency_ms: number | null;
  latency_max_ms: number | null;
  lines: GrayLineStats[];
}

interface GrayOutputDeviation {
  output_code: string;
  baseline_mean: number | null;
  current_mean: number | null;
  delta: number | null;
  delta_percent: number | null;
  over_threshold_count: number;
  over_threshold_denominator: number;
  over_threshold_ratio: number | null;
}

interface GrayMetricsResult {
  gray_version: number | null;
  baseline_version: number | null;
  threshold_percent: number;
  sample_size: number;
  window_days: number;
  versions: GrayVersionMetrics[];
  outputs: GrayOutputDeviation[];
  over_threshold_since: string | null;
  over_threshold_legacy_rows: number;
  over_threshold_transition_date: string | null;
  over_threshold_partial_rows: number;
}

const typeLabels: Record<string, string> = {
  physical: '物理机理',
  empirical: '经验模型',
  data_driven: '数据驱动',
  hybrid: '混合模型',
};

const statusLabels: Record<string, string> = {
  draft: '草稿',
  validated: '已校验',
  published: '已发布',
  offline: '已下架',
};

const directionLabels: Record<string, string> = {
  input: '输入',
  output: '输出',
  parameter: '参数',
  constant: '常量',
};

function statusClass(status: string): string {
  switch (status) {
    case 'published':
      return 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20';
    case 'validated':
      return 'bg-blue-500/10 text-blue-400 border-blue-500/20';
    case 'offline':
      return 'bg-slate-500/10 text-slate-400 border-slate-500/20';
    default:
      return 'bg-amber-500/10 text-amber-400 border-amber-500/20';
  }
}

export default function MechanismModelDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const modelId = String(params?.id ?? '');
  const { user } = useCurrentUser();
  // viewer 无调用/写权限；member 仅能写自己创建的模型；admin 不受限
  const canInvoke = canWrite(user);

  const [detail, setDetail] = useState<ModelDetail | null>(null);
  const canManageModel = canWriteResource(user, detail?.model.owner_id);
  const [loading, setLoading] = useState(true);
  const [activeVersionId, setActiveVersionId] = useState('');
  const [variables, setVariables] = useState<MechanismVariable[]>([]);
  const [formulas, setFormulas] = useState<MechanismFormula[]>([]);
  const [dirty, setDirty] = useState(false);
  const [tab, setTab] = useState('variables');
  const [issues, setIssues] = useState<ValidationIssue[]>([]);
  const [busy, setBusy] = useState(false);

  const [testValues, setTestValues] = useState<Record<string, string>>({});
  const [strictUnit, setStrictUnit] = useState(false);
  const [testResult, setTestResult] = useState<Record<string, unknown> | null>(null);
  const [dataSources, setDataSources] = useState<DataSourceOption[]>([]);
  const [testDataSourceId, setTestDataSourceId] = useState('__none__');
  const [testSourceQuery, setTestSourceQuery] = useState('');
  const [testSourceValues, setTestSourceValues] = useState('');
  // 记录当前选中的数据源，供版本切换后初始化输入值时判断是否保留默认值
  const testDataSourceIdRef = useRef('__none__');

  const [lines, setLines] = useState<LineRow[]>([]);
  const [bindings, setBindings] = useState<Array<Record<string, unknown>>>([]);
  const [bindingLine, setBindingLine] = useState('');
  const [bindingVersion, setBindingVersion] = useState('');

  const [invocations, setInvocations] = useState<Array<Record<string, unknown>>>([]);
  const [invDetail, setInvDetail] = useState<Record<string, unknown> | null>(null);
  const [diffResult, setDiffResult] = useState<DiffResult | null>(null);
  const [runtimes, setRuntimes] = useState<RuntimeRow[]>([]);
  const [executionMode, setExecutionMode] = useState('formula');
  const [runtimeId, setRuntimeId] = useState('');
  const [runtimeConfigText, setRuntimeConfigText] = useState('{}');
  const [runtimeFeedback, setRuntimeFeedback] = useState<RuntimeTestResult | RuntimeHealthResult | null>(null);
  const [grayMetrics, setGrayMetrics] = useState<GrayMetricsResult | null>(null);
  const [metricsDays, setMetricsDays] = useState('7');

  const fetchDetail = useCallback(async () => {
    if (!modelId) return;
    setLoading(true);
    try {
      const res = await apiGet<ModelDetail>(`/mechanism-models/${modelId}`);
      if (res.code === 0 && res.data) {
        setDetail(res.data);
        setBindings(res.data.bindings || []);
        setActiveVersionId((prev) => {
          if (prev && res.data.versions.some((v) => v.id === prev)) return prev;
          const published = res.data.versions.find((v) => v.status === 'published');
          return published?.id ?? res.data.versions[0]?.id ?? '';
        });
      } else {
        toast.error(res.msg || '加载模型失败');
      }
    } catch (e) {
      toast.error('加载模型失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setLoading(false);
    }
  }, [modelId]);

  useEffect(() => {
    void fetchDetail();
    apiGet<LineRow[]>('/steel/lines')
      .then((res) => {
        if (res.code === 0) setLines(res.data || []);
      })
      .catch(() => {});
    apiGet<RuntimeRow[]>('/mechanism-runtimes')
      .then((res) => {
        if (res.code === 0) setRuntimes(res.data || []);
      })
      .catch(() => {});
    // 数据源列表：全部加载（调用记录需要用停用/已删源的历史名称）
    apiGet<DataSourceOption[]>('/mechanism-data-sources')
      .then((res) => {
        if (res.code === 0) setDataSources(res.data || []);
      })
      .catch(() => {});
  }, [fetchDetail]);

  const fetchVersion = useCallback(async (versionId: string) => {
    if (!modelId || !versionId) {
      setVariables([]);
      setFormulas([]);
      return;
    }
    try {
      const res = await apiGet<VersionDetail>(`/mechanism-models/${modelId}/versions/${versionId}`);
      if (res.code === 0 && res.data) {
        setVariables(res.data.variables || []);
        setFormulas(res.data.formulas || []);
        setDirty(false);
        const init: Record<string, string> = {};
        // 已选中数据源时不预填默认值，避免默认值覆盖数据源铺底
        if (testDataSourceIdRef.current === '__none__') {
          for (const v of res.data.variables || []) {
            if (v.direction === 'input' || v.direction === 'parameter') {
              init[v.code] = v.default_value === null || v.default_value === undefined ? '' : String(v.default_value);
            }
          }
        }
        setTestValues(init);
        setTestResult(null);
      } else {
        toast.error(res.msg || '加载版本失败');
      }
    } catch (e) {
      toast.error('加载版本失败：' + (e instanceof Error ? e.message : String(e)));
    }
  }, [modelId]);

  useEffect(() => {
    void fetchVersion(activeVersionId);
  }, [activeVersionId, fetchVersion]);

  const fetchInvocations = useCallback(async () => {
    if (!modelId) return;
    try {
      const res = await apiGet<{ list: Array<Record<string, unknown>>; total: number }>(
        `/mechanism-models/${modelId}/invocations`,
        { page_size: 20 },
      );
      if (res.code === 0) setInvocations(res.data.list || []);
    } catch {
      /* ignore */
    }
  }, [modelId]);

  const openInvocationDetail = async (invocationId: string) => {
    try {
      const res = await apiGet<Record<string, unknown>>(`/mechanism-models/${modelId}/invocations/${invocationId}`);
      if (res.code === 0) setInvDetail(res.data);
      else toast.error(res.msg || '加载调用详情失败');
    } catch (e) {
      toast.error('加载调用详情失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  useEffect(() => {
    if (tab === 'invocations') void fetchInvocations();
  }, [tab, fetchInvocations]);

  const activeVersion = useMemo(
    () => (detail?.versions || []).find((v) => v.id === activeVersionId) || null,
    [detail, activeVersionId],
  );

  useEffect(() => {
    if (!activeVersion) return;
    setExecutionMode(activeVersion.execution_mode || 'formula');
    setRuntimeId(activeVersion.runtime_id || '');
    setRuntimeConfigText(JSON.stringify(activeVersion.runtime_config || {}, null, 2));
    setRuntimeFeedback(null);
  }, [activeVersion]);

  useEffect(() => {
    if (tab !== 'metrics' || !modelId) return;
    apiGet<GrayMetricsResult>(`/mechanism-models/${modelId}/gray-metrics`, {
      days: metricsDays,
    })
      .then((res) => {
        if (res.code === 0) setGrayMetrics(res.data);
      })
      .catch(() => {});
  }, [tab, modelId, metricsDays]);

  const editable = canManageModel && (activeVersion ? activeVersion.status === 'draft' || activeVersion.status === 'validated' : false);
  const updateVariable = (index: number, patch: Partial<MechanismVariable>) => {
    setVariables((prev) => prev.map((v, i) => (i === index ? { ...v, ...patch } : v)));
    setDirty(true);
  };

  const updateFormula = (index: number, patch: Partial<MechanismFormula>) => {
    setFormulas((prev) => prev.map((f, i) => (i === index ? { ...f, ...patch } : f)));
    setDirty(true);
  };

  const handleSave = async () => {
    if (!activeVersion || !editable) return;
    setBusy(true);
    try {
      const res = await apiPut<VersionDetail>(
        `/mechanism-models/${modelId}/versions/${activeVersion.id}`,
        { variables, formulas },
      );
      if (res.code === 0 && res.data) {
        setVariables(res.data.variables || []);
        setFormulas(res.data.formulas || []);
        setDirty(false);
        toast.success('保存成功');
      } else {
        toast.error(res.msg || '保存失败');
      }
    } catch (e) {
      toast.error('保存失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const handleValidate = async () => {
    if (!activeVersion) return;
    setBusy(true);
    try {
      const res = await apiPost<{ ok: boolean; issues: ValidationIssue[] }>(
        `/mechanism-models/${modelId}/versions/${activeVersion.id}/validate`,
      );
      const result = res.data;
      setIssues(result?.issues || []);
      if (res.code === 0 && result?.ok) {
        toast.success('校验通过');
      } else {
        toast.error(res.msg || '校验未通过');
      }
      void fetchDetail();
      void fetchVersion(activeVersion.id);
    } catch (e) {
      toast.error('校验失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  // 切换数据源：选中数据源时清空自动填充的默认值（留空即由数据源铺底），
  // 切回“不使用数据源”时恢复默认值，保证不选数据源时行为与原来一致。
  const handleTestDataSourceChange = (value: string) => {
    setTestDataSourceId(value);
    testDataSourceIdRef.current = value;
    const init: Record<string, string> = {};
    if (value === '__none__') {
      for (const v of variables) {
        if (v.direction === 'input' || v.direction === 'parameter') {
          init[v.code] =
            v.default_value === null || v.default_value === undefined ? '' : String(v.default_value);
        }
      }
    }
    setTestValues(init);
    setTestSourceValues('');
    setTestResult(null);
  };

  const handleTest = async () => {
    if (!activeVersion) return;
    setBusy(true);
    try {
      const inputs: Record<string, unknown> = {};
      const params: Record<string, unknown> = {};
      for (const v of variables) {
        const raw = testValues[v.code];
        if (raw === undefined || raw === '') continue;
        const num = Number(raw);
        const value = Number.isFinite(num) ? num : raw;
        if (v.direction === 'input') inputs[v.code] = value;
        else if (v.direction === 'parameter') params[v.code] = value;
      }
      const payload: Record<string, unknown> = { inputs, params, strict_unit: strictUnit };
      if (testDataSourceId && testDataSourceId !== '__none__') {
        payload.data_source_id = testDataSourceId;
        const queryText = testSourceQuery.trim();
        if (queryText) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(queryText);
          } catch {
            toast.error('数据源查询参数必须是合法 JSON');
            setBusy(false);
            return;
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            toast.error('数据源查询参数必须是 JSON 对象');
            setBusy(false);
            return;
          }
          payload.source_query = parsed;
        }
        // 仅 manual/workflow 数据源认自带值；http 等由远端拉取，此处不生效
        const provider = dataSources.find((d) => d.id === testDataSourceId)?.provider ?? '';
        if (provider === 'manual' || provider === 'workflow') {
          const valuesText = testSourceValues.trim();
          if (valuesText) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(valuesText);
            } catch {
              toast.error('数据源自带值必须是合法 JSON');
              setBusy(false);
              return;
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              toast.error('数据源自带值必须是 JSON 对象（变量编码 → 值）');
              setBusy(false);
              return;
            }
            payload.source_values = parsed;
          }
        }
      }
      const res = await apiPost<Record<string, unknown>>(
        `/mechanism-models/${modelId}/versions/${activeVersion.id}/test`,
        payload,
      );
      if (res.code === 0) {
        setTestResult(res.data);
        const dsName = res.data?.data_source_name ? String(res.data.data_source_name) : '';
        toast.success(dsName ? `试算完成（数据源：${dsName}）` : '试算完成');
        void fetchInvocations();
      } else {
        setTestResult({
          error: res.msg,
          error_code: (res.data as Record<string, unknown> | null)?.error_code ?? null,
        });
        toast.error(res.msg || '试算失败');
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setTestResult({ error: msg });
      toast.error('试算失败：' + msg);
    } finally {
      setBusy(false);
    }
  };

  const handlePublish = async () => {
    if (!activeVersion) return;
    setBusy(true);
    try {
      const res = await apiPost(
        `/mechanism-models/${modelId}/versions/${activeVersion.id}/publish`,
      );
      if (res.code === 0) {
        toast.success('发布成功');
        void fetchDetail();
      } else {
        toast.error(res.msg || '发布失败');
      }
    } catch (e) {
      toast.error('发布失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const handleOffline = async () => {
    if (!activeVersion) return;
    if (!window.confirm(`确认下架 v${activeVersion.version}？`)) return;
    setBusy(true);
    try {
      const res = await apiPost(
        `/mechanism-models/${modelId}/versions/${activeVersion.id}/offline`,
      );
      if (res.code === 0) {
        toast.success('已下架');
        void fetchDetail();
      } else {
        toast.error(res.msg || '下架失败');
      }
    } catch (e) {
      toast.error('下架失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const handleGray = async () => {
    if (!activeVersion) return;
    const input = window.prompt('灰度比例（0-100，按产线命中时全部命中该版本）：', '10');
    if (input === null) return;
    const percent = Number(input);
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      toast.error('灰度比例需为 0-100 的数字');
      return;
    }
    try {
      const res = await apiPost(
        `/mechanism-models/${modelId}/versions/${activeVersion.id}/gray`,
        { enabled: 1, percent },
      );
      if (res.code === 0) {
        toast.success('灰度配置已更新');
        void fetchDetail();
      } else {
        toast.error(res.msg || '灰度配置失败');
      }
    } catch (e) {
      toast.error('灰度配置失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleSaveRuntime = async () => {
    if (!activeVersion) return;
    if (!editable) {
      toast.error('只有草稿/已验证版本可切换执行方式');
      return;
    }
    let config: Record<string, unknown>;
    try {
      const parsed = JSON.parse(runtimeConfigText || '{}') as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        toast.error('runtime_config 必须是 JSON 对象');
        return;
      }
      config = parsed as Record<string, unknown>;
    } catch {
      toast.error('runtime_config 不是合法 JSON');
      return;
    }
    if (executionMode === 'runtime' && !runtimeId) {
      toast.error('请选择运行服务');
      return;
    }
    setBusy(true);
    try {
      const res = await apiPut(
        `/mechanism-models/${modelId}/versions/${activeVersion.id}/runtime`,
        {
          execution_mode: executionMode,
          runtime_id: executionMode === 'runtime' ? runtimeId : null,
          runtime_config: config,
        },
      );
      if (res.code === 0) {
        toast.success('执行方式已更新');
        await fetchDetail();
        await fetchVersion(activeVersion.id);
      } else {
        toast.error(res.msg || '更新失败');
      }
    } catch (e) {
      toast.error('更新失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const handleRuntimeHealth = async () => {
    if (!runtimeId) {
      toast.error('请选择运行服务');
      return;
    }
    try {
      const res = await apiPost<RuntimeHealthResult>(`/mechanism-runtimes/${runtimeId}/health`);
      if (res.code === 0 && res.data) {
        setRuntimeFeedback(res.data);
        toast[res.data.ok ? 'success' : 'error'](
          res.data.ok ? `健康检查通过（${res.data.latency_ms ?? 0}ms）` : res.data.error || '健康检查失败',
        );
      } else {
        toast.error(res.msg || '健康检查失败');
      }
    } catch (e) {
      toast.error('健康检查失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleRuntimeTest = async () => {
    if (!runtimeId) {
      toast.error('请选择运行服务');
      return;
    }
    const inputs: Record<string, unknown> = {};
    const params: Record<string, unknown> = {};
    for (const v of variables) {
      const raw = testValues[v.code];
      if (raw === undefined || raw === '') continue;
      const num = Number(raw);
      const value = Number.isFinite(num) ? num : raw;
      if (v.direction === 'input') inputs[v.code] = value;
      else if (v.direction === 'parameter') params[v.code] = value;
    }
    try {
      const res = await apiPost<RuntimeTestResult>(`/mechanism-runtimes/${runtimeId}/test`, {
        inputs,
        params,
        output_codes: variables.filter((v) => v.direction === 'output').map((v) => v.code),
      });
      if (res.code === 0 && res.data) {
        setRuntimeFeedback(res.data);
        toast[res.data.ok ? 'success' : 'error'](
          res.data.ok ? `测试连接成功（${res.data.latency_ms ?? 0}ms）` : res.data.error || '测试连接失败',
        );
      } else {
        toast.error(res.msg || '测试连接失败');
      }
    } catch (e) {
      toast.error('测试连接失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handlePromote = async () => {
    if (!activeVersion) return;
    if (!window.confirm(`确认把 v${activeVersion.version} 提升为全量（取消灰度）？`)) return;
    try {
      const res = await apiPost(
        `/mechanism-models/${modelId}/versions/${activeVersion.id}/promote`,
      );
      if (res.code === 0) {
        toast.success('已提升为全量');
        void fetchDetail();
      } else {
        toast.error(res.msg || '提升失败');
      }
    } catch (e) {
      toast.error('提升失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleRollback = async () => {
    if (!activeVersion) return;
    const line = window.prompt(
      `回滚到 v${activeVersion.version}：留空=全量回滚；填写产线 ID=仅该产线切回`,
      '',
    );
    if (line === null) return;
    const scopeText = line.trim() ? `产线 ${line.trim()}` : '全量';
    if (!window.confirm(`确认把${scopeText}回滚到 v${activeVersion.version}？`)) return;
    try {
      const res = await apiPost(
        `/mechanism-models/${modelId}/versions/${activeVersion.id}/rollback`,
        { line_id: line.trim() || null, reason: '手动回滚' },
      );
      if (res.code === 0) {
        toast.success('回滚成功');
        void fetchDetail();
      } else {
        toast.error(res.msg || '回滚失败');
      }
    } catch (e) {
      toast.error('回滚失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleNewVersion = async () => {
    setBusy(true);
    try {
      const res = await apiPost<{ version: MechanismVersion }>(
        `/mechanism-models/${modelId}/versions`,
        { base_version: detail?.model.latest_version },
      );
      if (res.code === 0 && res.data) {
        toast.success(`已创建草稿 v${res.data.version.version}`);
        await fetchDetail();
        setActiveVersionId(res.data.version.id);
      } else {
        toast.error(res.msg || '创建版本失败');
      }
    } catch (e) {
      toast.error('创建版本失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEnabled = async (enabled: boolean) => {
    try {
      const res = await apiPost(`/mechanism-models/${modelId}/enable`, { enabled });
      if (res.code === 0) {
        toast.success(enabled ? '已启用' : '已停用');
        void fetchDetail();
      } else {
        toast.error(res.msg || '操作失败');
      }
    } catch (e) {
      toast.error('操作失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleAddBinding = async () => {
    if (!bindingLine) {
      toast.error('请选择产线');
      return;
    }
    try {
      const res = await apiPost(`/mechanism-models/${modelId}/bindings`, {
        line_id: bindingLine,
        version_id: bindingVersion || null,
        role: 'primary',
      });
      if (res.code === 0) {
        toast.success('绑定成功');
        setBindingLine('');
        setBindingVersion('');
        void fetchDetail();
      } else {
        toast.error(res.msg || '绑定失败');
      }
    } catch (e) {
      toast.error('绑定失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleDeleteBinding = async (bindingId: string) => {
    try {
      const res = await apiDelete(`/mechanism-models/${modelId}/bindings/${bindingId}`);
      if (res.code === 0) {
        toast.success('已删除绑定');
        void fetchDetail();
      } else {
        toast.error(res.msg || '删除失败');
      }
    } catch (e) {
      toast.error('删除失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleDiff = async () => {
    if (!activeVersion) return;
    const previous = (detail?.versions || []).find((v) => v.version === activeVersion.version - 1);
    if (!previous) {
      toast.error('没有上一版本可对比');
      return;
    }
    try {
      const res = await apiGet<DiffResult>(
        `/mechanism-models/${modelId}/versions/${activeVersion.id}/diff`,
        { against: previous.id },
      );
      if (res.code === 0) setDiffResult(res.data);
      else toast.error(res.msg || '对比失败');
    } catch (e) {
      toast.error('对比失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  if (loading) {
    return <div className="p-6 text-sm text-slate-500">加载中…</div>;
  }

  if (!detail) {
    return (
      <div className="p-6 space-y-3">
        <Button variant="ghost" size="sm" onClick={() => router.push('/mechanism-models')}>
          <ArrowLeft className="h-3.5 w-3.5 mr-1" /> 返回列表
        </Button>
        <div className="text-sm text-slate-500">模型不存在或已被删除</div>
      </div>
    );
  }

  const model = detail.model;
  const testVars = variables.filter((v) => v.direction === 'input' || v.direction === 'parameter');
  const enabledDataSources = dataSources.filter((d) => d.enabled !== false);
  const dataSourceNameMap = new Map(dataSources.map((d) => [d.id, d.name]));
  // 数据源自带值仅对 manual/workflow 生效；http 等由远端拉取，输入框隐藏
  const testDataSourceProvider =
    dataSources.find((d) => d.id === testDataSourceId)?.provider ?? '';
  const testSourceValuesEnabled =
    testDataSourceId !== '__none__' && (testDataSourceProvider === 'manual' || testDataSourceProvider === 'workflow');

  return (
    <div className="p-6 space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="sm" className="h-7" onClick={() => router.push('/mechanism-models')}>
            <ArrowLeft className="h-3.5 w-3.5" />
          </Button>
          <div>
            <div className="flex items-center gap-2">
              <Gauge className="h-5 w-5 text-emerald-400" />
              <h1 className="text-xl font-semibold text-slate-100">{model.name}</h1>
              <Badge variant="outline" className={`text-[10px] ${statusClass(model.status)}`}>
                {statusLabels[model.status] || model.status}
              </Badge>
              {model.kind === 'hybrid' ? (
                <Badge variant="outline" className="text-[10px] text-violet-400 border-violet-500/20">
                  hybrid 组合
                </Badge>
              ) : null}
            </div>
            <p className="text-xs text-slate-500 mt-1 font-mono">
              {model.code} · {model.process_name || model.process_code}
              {model.line_name ? ` · ${model.line_name}` : ''} · {typeLabels[model.mechanism_type] || model.mechanism_type}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            {canManageModel && (
              <>
                <span className="text-xs text-slate-500">启用</span>
                <Switch checked={model.enabled} onCheckedChange={(v) => void handleToggleEnabled(v)} />
              </>
            )}
          </div>
          <Button variant="outline" size="sm" className="h-8 border-slate-700" onClick={() => void fetchDetail()}>
            <RefreshCw className="h-3.5 w-3.5 mr-1" /> 刷新
          </Button>
          {canManageModel && (
            <Button size="sm" className="h-8" onClick={() => void handleNewVersion()} disabled={busy}>
              <Plus className="h-3.5 w-3.5 mr-1" /> 新建版本
            </Button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-[1fr_360px] gap-4">
        <div className="space-y-4 min-w-0">
          <Card className="bg-slate-900/50 border-slate-800">
            <CardContent className="py-3 px-4 flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2">
                <span className="text-xs text-slate-500">版本</span>
                <Select value={activeVersionId} onValueChange={setActiveVersionId}>
                  <SelectTrigger className="h-8 w-48 text-xs bg-slate-800 border-slate-700">
                    <SelectValue placeholder="选择版本" />
                  </SelectTrigger>
                  <SelectContent>
                    {detail.versions.map((v) => (
                      <SelectItem key={v.id} value={v.id}>
                        v{v.version} · {statusLabels[v.status] || v.status}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {activeVersion && (
                <>
                  <Badge variant="outline" className={`text-[10px] ${statusClass(activeVersion.status)}`}>
                    {statusLabels[activeVersion.status] || activeVersion.status}
                  </Badge>
                  {activeVersion.gray_config && Object.keys(activeVersion.gray_config).length > 0 ? (
                    <Badge variant="outline" className="text-[10px] text-amber-400 border-amber-500/20">
                      {(() => {
                        // 灰度可能是产线/租户/用户/批次白名单 + 多维百分比，这里给出一句摘要
                        const cfg = activeVersion.gray_config;
                        const percent = Number(cfg.percent ?? 0) || Number(cfg.line_percent ?? 0);
                        const whitelist = ['tenant_ids', 'user_ids', 'line_ids', 'tag_values'].reduce(
                          (n, key) => n + (Array.isArray(cfg[key]) ? (cfg[key] as unknown[]).length : 0),
                          0,
                        );
                        const bits: string[] = [];
                        if (percent > 0) bits.push(`${percent}%`);
                        if (whitelist > 0) bits.push(`${whitelist} 个白名单`);
                        return `灰度 ${bits.length ? bits.join(' / ') : '已启用'}`;
                      })()}
                    </Badge>
                  ) : null}
                </>
              )}
              <div className="flex-1" />
              {canManageModel && (
                <>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs border-slate-700"
                onClick={() => void handleSave()}
                disabled={!editable || !dirty || busy}
              >
                <Save className="h-3 w-3 mr-1" /> 保存
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs border-slate-700"
                onClick={() => void handleValidate()}
                disabled={!activeVersion || busy}
              >
                <ShieldCheck className="h-3 w-3 mr-1" /> 校验
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs border-slate-700"
                onClick={() => void handlePublish()}
                disabled={!activeVersion || busy}
              >
                <Rocket className="h-3 w-3 mr-1" /> 发布
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs border-slate-700"
                onClick={() => void handleGray()}
                disabled={!activeVersion || activeVersion.status !== 'published' || busy}
              >
                灰度
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs border-slate-700"
                onClick={() => void handlePromote()}
                disabled={!activeVersion || activeVersion.status !== 'published' || busy}
              >
                提升全量
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs border-slate-700 text-amber-400"
                onClick={() => void handleRollback()}
                disabled={!activeVersion || activeVersion.status !== 'published' || busy}
              >
                回滚到此版本
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs border-slate-700 text-rose-400"
                onClick={() => void handleOffline()}
                disabled={!activeVersion || activeVersion.status !== 'published' || busy}
              >
                <Archive className="h-3 w-3 mr-1" /> 下架
              </Button>
                </>
              )}
              <Button
                variant="ghost"
                size="sm"
                className="h-7 text-xs"
                onClick={() => void handleDiff()}
                disabled={!activeVersion}
              >
                <Layers className="h-3 w-3 mr-1" /> Diff
              </Button>
            </CardContent>
          </Card>

          {issues.length > 0 && (
            <Card className="bg-slate-900/50 border-slate-800">
              <CardHeader className="py-2 px-4">
                <CardTitle className="text-xs text-slate-300">校验结果</CardTitle>
              </CardHeader>
              <CardContent className="px-4 pb-3 space-y-1">
                {issues.map((it, i) => (
                  <div
                    key={i}
                    className={`text-xs ${it.level === 'error' ? 'text-rose-400' : 'text-amber-400'}`}
                  >
                    [{it.level}] {it.variable ? `${it.variable}: ` : ''}
                    {it.message}
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          <Tabs value={tab} onValueChange={setTab}>
            <TabsList className="bg-slate-900 border border-slate-800">
              <TabsTrigger value="variables" className="text-xs">变量</TabsTrigger>
              <TabsTrigger value="formulas" className="text-xs">公式</TabsTrigger>
              <TabsTrigger value="versions" className="text-xs">版本</TabsTrigger>
              <TabsTrigger value="bindings" className="text-xs">产线绑定</TabsTrigger>
              <TabsTrigger value="runtime" className="text-xs">运行方式</TabsTrigger>
              {model.kind === 'hybrid' ? (
                <TabsTrigger value="hybrid" className="text-xs">组合编排</TabsTrigger>
              ) : null}
              <TabsTrigger value="drift" className="text-xs">精度漂移</TabsTrigger>
              <TabsTrigger value="metrics" className="text-xs">灰度指标</TabsTrigger>
              <TabsTrigger value="invocations" className="text-xs">调用记录</TabsTrigger>
            </TabsList>

            <TabsContent value="variables">
              <Card className="bg-slate-900/50 border-slate-800">
                <CardHeader className="py-2 px-4 flex flex-row items-center justify-between">
                  <CardTitle className="text-xs text-slate-300">变量定义</CardTitle>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs border-slate-700"
                    disabled={!editable}
                    onClick={() => {
                      setVariables((prev) => [
                        ...prev,
                        {
                          direction: 'input',
                          code: '',
                          name: '',
                          unit: '',
                          required: true,
                          sort_order: prev.length * 10,
                        },
                      ]);
                      setDirty(true);
                    }}
                  >
                    <Plus className="h-3 w-3 mr-1" /> 添加
                  </Button>
                </CardHeader>
                <CardContent className="p-0">
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow className="border-slate-800 hover:bg-transparent">
                          <TableHead className="text-xs text-slate-400">方向</TableHead>
                          <TableHead className="text-xs text-slate-400">编码</TableHead>
                          <TableHead className="text-xs text-slate-400">名称</TableHead>
                          <TableHead className="text-xs text-slate-400">单位</TableHead>
                          <TableHead className="text-xs text-slate-400">默认值</TableHead>
                          <TableHead className="text-xs text-slate-400">最小</TableHead>
                          <TableHead className="text-xs text-slate-400">最大</TableHead>
                          <TableHead className="text-xs text-slate-400 w-10" />
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {variables.length === 0 ? (
                          <TableRow className="border-slate-800">
                            <TableCell colSpan={8} className="text-xs text-slate-500 py-8 text-center">
                              暂无变量，点击「添加」
                            </TableCell>
                          </TableRow>
                        ) : (
                          variables.map((v, idx) => (
                            <TableRow key={v.id || `new-${idx}`} className="border-slate-800">
                              <TableCell>
                                <Select
                                  value={v.direction}
                                  onValueChange={(val) =>
                                    updateVariable(idx, { direction: val as MechanismVariable['direction'] })
                                  }
                                  disabled={!editable}
                                >
                                  <SelectTrigger className="h-7 w-20 text-xs bg-slate-800 border-slate-700">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {Object.entries(directionLabels).map(([k, label]) => (
                                      <SelectItem key={k} value={k}>
                                        {label}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </TableCell>
                              <TableCell>
                                <Input
                                  value={v.code}
                                  onChange={(e) => updateVariable(idx, { code: e.target.value })}
                                  className="h-7 w-32 text-xs font-mono bg-slate-800 border-slate-700"
                                  disabled={!editable}
                                  placeholder="temperature"
                                />
                              </TableCell>
                              <TableCell>
                                <Input
                                  value={v.name}
                                  onChange={(e) => updateVariable(idx, { name: e.target.value })}
                                  className="h-7 w-32 text-xs bg-slate-800 border-slate-700"
                                  disabled={!editable}
                                  placeholder="温度"
                                />
                              </TableCell>
                              <TableCell>
                                <Input
                                  value={v.unit ?? ''}
                                  onChange={(e) => updateVariable(idx, { unit: e.target.value })}
                                  className="h-7 w-20 text-xs font-mono bg-slate-800 border-slate-700"
                                  disabled={!editable}
                                  placeholder="℃"
                                />
                              </TableCell>
                              <TableCell>
                                <Input
                                  value={v.default_value === null || v.default_value === undefined ? '' : String(v.default_value)}
                                  onChange={(e) => updateVariable(idx, { default_value: e.target.value })}
                                  className="h-7 w-20 text-xs bg-slate-800 border-slate-700"
                                  disabled={!editable}
                                />
                              </TableCell>
                              <TableCell>
                                <Input
                                  value={v.min_value ?? ''}
                                  onChange={(e) =>
                                    updateVariable(idx, {
                                      min_value: e.target.value === '' ? null : Number(e.target.value),
                                    })
                                  }
                                  className="h-7 w-20 text-xs bg-slate-800 border-slate-700"
                                  disabled={!editable}
                                />
                              </TableCell>
                              <TableCell>
                                <Input
                                  value={v.max_value ?? ''}
                                  onChange={(e) =>
                                    updateVariable(idx, {
                                      max_value: e.target.value === '' ? null : Number(e.target.value),
                                    })
                                  }
                                  className="h-7 w-20 text-xs bg-slate-800 border-slate-700"
                                  disabled={!editable}
                                />
                              </TableCell>
                              <TableCell>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 w-7 p-0 text-rose-400"
                                  disabled={!editable}
                                  onClick={() => {
                                    setVariables((prev) => prev.filter((_, i) => i !== idx));
                                    setDirty(true);
                                  }}
                                >
                                  <Trash2 className="h-3 w-3" />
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
            </TabsContent>

            <TabsContent value="formulas">
              <Card className="bg-slate-900/50 border-slate-800">
                <CardHeader className="py-2 px-4 flex flex-row items-center justify-between">
                  <CardTitle className="text-xs text-slate-300">输出公式</CardTitle>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs border-slate-700"
                    disabled={!editable}
                    onClick={() => {
                      setFormulas((prev) => [
                        ...prev,
                        {
                          output_code: variables.find((v) => v.direction === 'output')?.code || '',
                          expression: '',
                          unit: '',
                          depends_on: [],
                          sort_order: prev.length * 10,
                        },
                      ]);
                      setDirty(true);
                    }}
                  >
                    <Plus className="h-3 w-3 mr-1" /> 添加
                  </Button>
                </CardHeader>
                <CardContent className="p-0">
                  <Table>
                    <TableHeader>
                      <TableRow className="border-slate-800 hover:bg-transparent">
                        <TableHead className="text-xs text-slate-400">输出编码</TableHead>
                        <TableHead className="text-xs text-slate-400">表达式</TableHead>
                        <TableHead className="text-xs text-slate-400">单位</TableHead>
                        <TableHead className="text-xs text-slate-400 w-10" />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {formulas.length === 0 ? (
                        <TableRow className="border-slate-800">
                          <TableCell colSpan={4} className="text-xs text-slate-500 py-8 text-center">
                            暂无公式，点击「添加」
                          </TableCell>
                        </TableRow>
                      ) : (
                        formulas.map((f, idx) => (
                          <TableRow key={f.id || `new-f-${idx}`} className="border-slate-800">
                            <TableCell>
                              <Input
                                value={f.output_code}
                                onChange={(e) => updateFormula(idx, { output_code: e.target.value })}
                                className="h-7 w-32 text-xs font-mono bg-slate-800 border-slate-700"
                                disabled={!editable}
                                placeholder="endpoint_temp"
                              />
                            </TableCell>
                            <TableCell>
                              <Input
                                value={f.expression}
                                onChange={(e) => updateFormula(idx, { expression: e.target.value })}
                                className="h-7 w-full text-xs font-mono bg-slate-800 border-slate-700"
                                disabled={!editable}
                                placeholder="temperature + 0.05 * heat_loss_coef"
                              />
                            </TableCell>
                            <TableCell>
                              <Input
                                value={f.unit ?? ''}
                                onChange={(e) => updateFormula(idx, { unit: e.target.value })}
                                className="h-7 w-20 text-xs font-mono bg-slate-800 border-slate-700"
                                disabled={!editable}
                                placeholder="℃"
                              />
                            </TableCell>
                            <TableCell>
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 w-7 p-0 text-rose-400"
                                disabled={!editable}
                                onClick={() => {
                                  setFormulas((prev) => prev.filter((_, i) => i !== idx));
                                  setDirty(true);
                                }}
                              >
                                <Trash2 className="h-3 w-3" />
                              </Button>
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                  <div className="px-4 py-2 text-[10px] text-slate-500">
                    仅支持白名单函数（abs/min/max/mean/sum/sqrt/pow/exp/ln/log10/sin/cos/tan/round/ceil/floor/clamp/sign），禁止 eval 与动态脚本
                  </div>
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="versions">
              <Card className="bg-slate-900/50 border-slate-800">
                <CardContent className="p-0">
                  <Table>
                    <TableHeader>
                      <TableRow className="border-slate-800 hover:bg-transparent">
                        <TableHead className="text-xs text-slate-400">版本</TableHead>
                        <TableHead className="text-xs text-slate-400">状态</TableHead>
                        <TableHead className="text-xs text-slate-400">变更说明</TableHead>
                        <TableHead className="text-xs text-slate-400">创建时间</TableHead>
                        <TableHead className="text-xs text-slate-400 text-right">操作</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {detail.versions.map((v) => (
                        <TableRow key={v.id} className="border-slate-800">
                          <TableCell className="text-xs text-slate-300">v{v.version}</TableCell>
                          <TableCell>
                            <Badge variant="outline" className={`text-[10px] ${statusClass(v.status)}`}>
                              {statusLabels[v.status] || v.status}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-xs text-slate-400">{v.change_summary || '—'}</TableCell>
                          <TableCell className="text-xs text-slate-500">
                            {v.created_at ? new Date(v.created_at).toLocaleString() : '—'}
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 text-xs"
                              onClick={() => {
                                setActiveVersionId(v.id);
                                setTab('variables');
                              }}
                            >
                              打开
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="bindings">
              <Card className="bg-slate-900/50 border-slate-800">
                <CardHeader className="py-2 px-4">
                  <CardTitle className="text-xs text-slate-300">版本级产线绑定</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="flex items-center gap-2">
                    <Select value={bindingLine} onValueChange={setBindingLine}>
                      <SelectTrigger className="h-8 w-48 text-xs bg-slate-800 border-slate-700">
                        <SelectValue placeholder="选择产线" />
                      </SelectTrigger>
                      <SelectContent>
                        {lines.map((l) => (
                          <SelectItem key={l.id} value={l.id}>
                            {l.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Select value={bindingVersion || '__default__'} onValueChange={(v) => setBindingVersion(v === '__default__' ? '' : v)}>
                      <SelectTrigger className="h-8 w-48 text-xs bg-slate-800 border-slate-700">
                        <SelectValue placeholder="绑定版本" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__default__">跟随模型发布版</SelectItem>
                        {detail.versions
                          .filter((v) => v.status === 'published' || v.status === 'validated')
                          .map((v) => (
                            <SelectItem key={v.id} value={v.id}>
                              v{v.version}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                    <Button size="sm" className="h-8" onClick={() => void handleAddBinding()} disabled={!canManageModel}>
                      <Plus className="h-3 w-3 mr-1" /> 绑定
                    </Button>
                  </div>
                  <Table>
                    <TableHeader>
                      <TableRow className="border-slate-800 hover:bg-transparent">
                        <TableHead className="text-xs text-slate-400">产线</TableHead>
                        <TableHead className="text-xs text-slate-400">角色</TableHead>
                        <TableHead className="text-xs text-slate-400">生效时间</TableHead>
                        <TableHead className="text-xs text-slate-400 w-10" />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {bindings.length === 0 ? (
                        <TableRow className="border-slate-800">
                          <TableCell colSpan={4} className="text-xs text-slate-500 py-6 text-center">
                            暂无绑定
                          </TableCell>
                        </TableRow>
                      ) : (
                        bindings.map((b, i) => (
                          <TableRow key={String(b.id) || i} className="border-slate-800">
                            <TableCell className="text-xs text-slate-300">
                              {String(b.line_name || b.line_code || b.line_id || '—')}
                            </TableCell>
                            <TableCell className="text-xs text-slate-400">{String(b.role || '—')}</TableCell>
                            <TableCell className="text-xs text-slate-500">
                              {b.effective_from ? new Date(String(b.effective_from)).toLocaleDateString() : '—'}
                            </TableCell>
                            <TableCell>
                              {canManageModel && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 w-7 p-0 text-rose-400"
                                  onClick={() => void handleDeleteBinding(String(b.id))}
                                >
                                  <Trash2 className="h-3 w-3" />
                                </Button>
                              )}
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="runtime">
              <Card className="bg-slate-900/50 border-slate-800">
                <CardHeader className="py-3 px-4">
                  <CardTitle className="text-xs text-slate-300">
                    运行方式（仅草稿/已验证版本可修改；已发布版本请新建版本后切换）
                  </CardTitle>
                </CardHeader>
                <CardContent className="px-4 pb-4 space-y-3">
                  <div className="flex flex-wrap items-end gap-3">
                    <div>
                      <Label className="text-[11px] text-slate-400">执行方式</Label>
                      <Select value={executionMode} onValueChange={setExecutionMode} disabled={!editable || !canManageModel}>
                        <SelectTrigger className="h-8 w-[180px] bg-slate-800 border-slate-700 mt-1 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="formula">内置公式引擎</SelectItem>
                          <SelectItem value="runtime">外部 runtime</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div>
                      <Label className="text-[11px] text-slate-400">运行服务</Label>
                      <Select
                        value={runtimeId || undefined}
                        onValueChange={setRuntimeId}
                        disabled={!editable || !canManageModel || executionMode !== 'runtime'}
                      >
                        <SelectTrigger className="h-8 w-[300px] bg-slate-800 border-slate-700 mt-1 text-xs">
                          <SelectValue placeholder="选择已登记的运行服务" />
                        </SelectTrigger>
                        <SelectContent>
                          {runtimes.length === 0 ? (
                            <SelectItem value="__empty__" disabled>
                              尚无运行服务，请先在运行服务管理中登记
                            </SelectItem>
                          ) : (
                            runtimes.map((r) => (
                              <SelectItem key={r.id} value={r.id}>
                                {r.name}（{r.type} / {r.status || 'unknown'}）
                              </SelectItem>
                            ))
                          )}
                        </SelectContent>
                      </Select>
                    </div>
                    {canInvoke && (
                      <>
                        <Button variant="outline" size="sm" className="h-8 text-xs border-slate-700" onClick={() => void handleRuntimeHealth()} disabled={!runtimeId}>
                          健康检查
                        </Button>
                        <Button variant="outline" size="sm" className="h-8 text-xs border-slate-700" onClick={() => void handleRuntimeTest()} disabled={!runtimeId}>
                          测试连接
                        </Button>
                      </>
                    )}
                  </div>
                  <div>
                    <Label className="text-[11px] text-slate-400">runtime_config（JSON）</Label>
                    <Textarea
                      value={runtimeConfigText}
                      onChange={(e) => setRuntimeConfigText(e.target.value)}
                      rows={9}
                      disabled={!editable || !canManageModel}
                      className="mt-1 bg-slate-800 border-slate-700 font-mono text-xs"
                    />
                    <div className="text-[11px] text-slate-500 mt-1">
                      支持 path / method / timeout_ms / retries / request_mapping / response_mapping / headers；密钥只放 auth_ref（env:NAME）。
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button size="sm" className="h-8 text-xs" onClick={() => void handleSaveRuntime()} disabled={!activeVersion || !editable || !canManageModel || busy}>
                      <Save className="h-3 w-3 mr-1" /> 保存执行方式
                    </Button>
                    {activeVersion ? (
                      <span className="text-[11px] text-slate-500">
                        当前：{activeVersion.execution_mode} {activeVersion.runtime_id ? `/ ${activeVersion.runtime_id}` : ''}
                      </span>
                    ) : null}
                  </div>
                  {runtimeFeedback ? (
                    <pre className="text-xs bg-slate-950/60 border border-slate-800 rounded p-2 overflow-x-auto text-emerald-300 max-h-64">
                      {JSON.stringify(runtimeFeedback, null, 2)}
                    </pre>
                  ) : null}
                  <div className="text-[11px] text-slate-500">
                    外部调用失败会写入调用记录（runtime_type / http_status / error_code / 脱敏 raw_response），并向调用方返回可读错误，不抛栈。
                  </div>
                </CardContent>
              </Card>
            </TabsContent>

            {model.kind === 'hybrid' ? (
              <TabsContent value="hybrid">
                {activeVersion ? (
                  <HybridPlanPanel
                    modelId={modelId}
                    versionId={activeVersion.id}
                    versionNo={activeVersion.version}
                    plan={activeVersion.hybrid_plan}
                    editable={editable && canManageModel}
                    onSaved={async () => {
                      await fetchDetail();
                      await fetchVersion(activeVersion.id);
                    }}
                  />
                ) : (
                  <div className="text-xs text-slate-500 py-6 text-center">请先选择版本</div>
                )}
              </TabsContent>
            ) : null}

            <TabsContent value="drift">
              <DriftPanel modelId={modelId} canWrite={canManageModel} />
            </TabsContent>

            <TabsContent value="metrics">
              <Card className="bg-slate-900/50 border-slate-800">
                <CardHeader className="py-2 px-4 flex flex-row items-center justify-between">
                  <CardTitle className="text-xs text-slate-300">灰度观测指标</CardTitle>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-slate-500">最近</span>
                    <Input
                      value={metricsDays}
                      onChange={(e) => setMetricsDays(e.target.value)}
                      className="h-7 w-16 text-xs bg-slate-800 border-slate-700"
                    />
                    <span className="text-[11px] text-slate-500">天</span>
                  </div>
                </CardHeader>
                <CardContent className="px-4 pb-4 space-y-3">
                  {!grayMetrics ? (
                    <div className="text-xs text-slate-500 py-6 text-center">暂无指标数据</div>
                  ) : (
                    <>
                      <div className="flex flex-wrap gap-4 text-[11px] text-slate-400">
                        <span>灰度版本：v{grayMetrics.gray_version ?? '—'}</span>
                        <span>基准版本：v{grayMetrics.baseline_version ?? '—'}</span>
                        <span>样本量：{grayMetrics.sample_size}</span>
                        <span>偏差阈值：{grayMetrics.threshold_percent}%</span>
                      </div>
                      <div className="overflow-x-auto">
                        <Table>
                          <TableHeader>
                            <TableRow className="border-slate-800 hover:bg-transparent">
                              <TableHead className="text-xs text-slate-400">版本 / 产线</TableHead>
                              <TableHead className="text-xs text-slate-400">调用量</TableHead>
                              <TableHead className="text-xs text-slate-400">错误率</TableHead>
                              <TableHead className="text-xs text-slate-400">P50</TableHead>
                              <TableHead className="text-xs text-slate-400">P95</TableHead>
                              <TableHead className="text-xs text-slate-400">P99</TableHead>
                              <TableHead className="text-xs text-slate-400">最大</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {grayMetrics.versions.length === 0 ? (
                              <TableRow className="border-slate-800">
                                <TableCell colSpan={7} className="text-xs text-slate-500 py-6 text-center">
                                  窗口内暂无调用
                                </TableCell>
                              </TableRow>
                            ) : (
                              grayMetrics.versions.flatMap((v) => [
                                <TableRow key={`v-${v.version}`} className="border-slate-800">
                                  <TableCell className="text-xs text-slate-200">v{v.version}（全部）</TableCell>
                                  <TableCell className="text-xs text-slate-400">{v.calls}</TableCell>
                                  <TableCell className={`text-xs ${v.error_rate > 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
                                    {(v.error_rate * 100).toFixed(2)}%
                                  </TableCell>
                                  <TableCell className="text-xs text-slate-400">{v.p50_latency_ms === null ? '—' : `${Math.round(v.p50_latency_ms)}ms`}</TableCell>
                                  <TableCell className="text-xs text-slate-400">{v.p95_latency_ms === null ? '—' : `${Math.round(v.p95_latency_ms)}ms`}</TableCell>
                                  <TableCell className="text-xs text-slate-400">{v.p99_latency_ms === null ? '—' : `${Math.round(v.p99_latency_ms)}ms`}</TableCell>
                                  <TableCell className="text-xs text-slate-400">{v.latency_max_ms === null ? '—' : `${Math.round(v.latency_max_ms)}ms`}</TableCell>
                                </TableRow>,
                                ...v.lines.map((line) => (
                                  <TableRow key={`v-${v.version}-l-${line.line_id}`} className="border-slate-800">
                                    <TableCell className="text-xs text-slate-500 pl-8">产线 {line.line_id}</TableCell>
                                    <TableCell className="text-xs text-slate-500">{line.calls}</TableCell>
                                    <TableCell className="text-xs text-slate-500">{(line.error_rate * 100).toFixed(2)}%</TableCell>
                                    <TableCell className="text-xs text-slate-500">{line.p50_latency_ms === null ? '—' : `${Math.round(line.p50_latency_ms)}ms`}</TableCell>
                                    <TableCell className="text-xs text-slate-500">{line.p95_latency_ms === null ? '—' : `${Math.round(line.p95_latency_ms)}ms`}</TableCell>
                                    <TableCell className="text-xs text-slate-500">{line.p99_latency_ms === null ? '—' : `${Math.round(line.p99_latency_ms)}ms`}</TableCell>
                                    <TableCell className="text-xs text-slate-500">{line.latency_max_ms === null ? '—' : `${Math.round(line.latency_max_ms)}ms`}</TableCell>
                                  </TableRow>
                                )),
                              ])
                            )}
                          </TableBody>
                        </Table>
                      </div>
                      <div className="text-[11px] text-slate-400">输出偏差（灰度 vs 基准）</div>
                      <div className="overflow-x-auto">
                        <Table>
                          <TableHeader>
                            <TableRow className="border-slate-800 hover:bg-transparent">
                              <TableHead className="text-xs text-slate-400">输出</TableHead>
                              <TableHead className="text-xs text-slate-400">基准均值</TableHead>
                              <TableHead className="text-xs text-slate-400">灰度均值</TableHead>
                              <TableHead className="text-xs text-slate-400">均值差</TableHead>
                              <TableHead className="text-xs text-slate-400">偏差%</TableHead>
                              <TableHead className="text-xs text-slate-400">超阈值次数</TableHead>
                              <TableHead className="text-xs text-slate-400">超阈比例</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {grayMetrics.outputs.length === 0 ? (
                              <TableRow className="border-slate-800">
                                <TableCell colSpan={7} className="text-xs text-slate-500 py-4 text-center">
                                  需要灰度版本与基准版本都有调用数据才可计算偏差
                                </TableCell>
                              </TableRow>
                            ) : (
                              grayMetrics.outputs.map((o) => (
                                <TableRow key={o.output_code} className="border-slate-800">
                                  <TableCell className="text-xs text-slate-300 font-mono">{o.output_code}</TableCell>
                                  <TableCell className="text-xs text-slate-400">{o.baseline_mean === null ? '—' : o.baseline_mean.toFixed(3)}</TableCell>
                                  <TableCell className="text-xs text-slate-400">{o.current_mean === null ? '—' : o.current_mean.toFixed(3)}</TableCell>
                                  <TableCell className="text-xs text-slate-400">{o.delta === null ? '—' : o.delta.toFixed(3)}</TableCell>
                                  <TableCell className="text-xs text-slate-400">{o.delta_percent === null ? '—' : `${o.delta_percent.toFixed(2)}%`}</TableCell>
                                  <TableCell className={`text-xs ${o.over_threshold_count > 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
                                    {o.over_threshold_count}
                                    <span className="text-slate-500"> / {o.over_threshold_denominator}</span>
                                  </TableCell>
                                  <TableCell className="text-xs text-slate-400">
                                    {o.over_threshold_ratio === null ? '—' : `${(o.over_threshold_ratio * 100).toFixed(2)}%`}
                                  </TableCell>
                                </TableRow>
                              ))
                            )}
                          </TableBody>
                        </Table>
                      </div>
                      <div className="text-[11px] text-slate-500">
                        超阈次数为逐条调用累计（分母=灰度版本产出该输出的调用数）
                        {grayMetrics.over_threshold_since ? `，口径起始 ${grayMetrics.over_threshold_since}` : ''}
                        {grayMetrics.over_threshold_legacy_rows > 0
                          ? `；${grayMetrics.over_threshold_legacy_rows} 行历史数据为旧口径，已排除`
                          : ''}
                        {grayMetrics.over_threshold_partial_rows > 0
                          ? `；${grayMetrics.over_threshold_partial_rows} 行为过渡口径（${grayMetrics.over_threshold_transition_date ?? '迁移当天'} 迁移前调用未逐条计数），当天比例可能偏低`
                          : ''}
                      </div>
                    </>
                  )}
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="invocations">
              <Card className="bg-slate-900/50 border-slate-800">
                <CardHeader className="py-2 px-4 flex flex-row items-center justify-between">
                  <CardTitle className="text-xs text-slate-300">
                    调用记录（共 {detail.invocation_count} 条）
                  </CardTitle>
                  <Button variant="outline" size="sm" className="h-7 text-xs border-slate-700" onClick={() => void fetchInvocations()}>
                    <RefreshCw className="h-3 w-3 mr-1" /> 刷新
                  </Button>
                </CardHeader>
                <CardContent className="p-0">
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow className="border-slate-800 hover:bg-transparent">
                          <TableHead className="text-xs text-slate-400">时间</TableHead>
                          <TableHead className="text-xs text-slate-400">来源</TableHead>
                          <TableHead className="text-xs text-slate-400">版本</TableHead>
                          <TableHead className="text-xs text-slate-400">执行方式</TableHead>
                          <TableHead className="text-xs text-slate-400">数据源</TableHead>
                          <TableHead className="text-xs text-slate-400">状态</TableHead>
                          <TableHead className="text-xs text-slate-400">耗时</TableHead>
                          <TableHead className="text-xs text-slate-400">HTTP/错误码</TableHead>
                          <TableHead className="text-xs text-slate-400">输出</TableHead>
                          <TableHead className="text-xs text-slate-400 w-16">步骤</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {invocations.length === 0 ? (
                          <TableRow className="border-slate-800">
                            <TableCell colSpan={10} className="text-xs text-slate-500 py-8 text-center">
                              暂无调用记录
                            </TableCell>
                          </TableRow>
                        ) : (
                          invocations.map((inv) => (
                            <TableRow key={String(inv.id)} className="border-slate-800">
                              <TableCell className="text-xs text-slate-500">
                                {inv.created_at ? new Date(String(inv.created_at)).toLocaleString() : '—'}
                              </TableCell>
                              <TableCell className="text-xs text-slate-400">{String(inv.source || '—')}</TableCell>
                              <TableCell className="text-xs text-slate-400">v{String(inv.version ?? '—')}</TableCell>
                              <TableCell className="text-xs text-slate-400">{String(inv.runtime_type || '—')}</TableCell>
                              <TableCell className="text-xs text-slate-400">
                                {inv.data_source_id ? (
                                  <div className="leading-tight">
                                    <div className="text-slate-300">
                                      {dataSourceNameMap.get(String(inv.data_source_id)) || '未知数据源'}
                                    </div>
                                    <div className="font-mono text-[10px] text-slate-500">
                                      {String(inv.data_source_id)}
                                    </div>
                                  </div>
                                ) : (
                                  '—'
                                )}
                              </TableCell>
                              <TableCell className="text-xs">
                                <span className={inv.status === 'success' ? 'text-emerald-400' : 'text-rose-400'}>
                                  {String(inv.status || '—')}
                                </span>
                              </TableCell>
                              <TableCell className="text-xs text-slate-400">
                                {inv.latency_ms === null || inv.latency_ms === undefined ? '—' : `${String(inv.latency_ms)}ms`}
                              </TableCell>
                              <TableCell className="text-xs text-slate-400">
                                {inv.http_status === null || inv.http_status === undefined ? '—' : `HTTP ${String(inv.http_status)}`}
                                {inv.error_code ? <span className="ml-1 text-rose-400">{String(inv.error_code)}</span> : null}
                              </TableCell>
                              <TableCell className="text-xs text-slate-400 max-w-[280px] truncate font-mono">
                                {inv.outputs ? JSON.stringify(inv.outputs) : '—'}
                              </TableCell>
                              <TableCell>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  className="h-6 text-[11px] border-slate-700"
                                  onClick={() => void openInvocationDetail(String(inv.id))}
                                >
                                  详情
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
            </TabsContent>
          </Tabs>
        </div>

        <Card className="bg-slate-900/50 border-slate-800 h-fit">
          <CardHeader className="py-3 px-4">
            <CardTitle className="text-sm text-slate-200 flex items-center gap-2">
              <Play className="h-3.5 w-3.5 text-emerald-400" /> 试算面板
            </CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-4 space-y-3">
            <div>
              <Label className="text-[11px] text-slate-400">数据源</Label>
              <Select value={testDataSourceId} onValueChange={handleTestDataSourceChange}>
                <SelectTrigger className="h-8 text-xs bg-slate-800 border-slate-700 mt-1">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">不使用数据源</SelectItem>
                  {enabledDataSources.length === 0 ? (
                    <SelectItem value="__none_enabled__" disabled>暂无启用中的数据源</SelectItem>
                  ) : (
                    enabledDataSources.map((d) => (
                      <SelectItem key={d.id} value={d.id}>
                        {d.name}
                        <span className="ml-2 text-[10px] text-slate-500">{d.provider}</span>
                      </SelectItem>
                    ))
                  )}
                </SelectContent>
              </Select>
            </div>
            {testDataSourceId !== '__none__' && (
              <div>
                <Label className="text-[11px] text-slate-400">数据源查询参数（JSON，可选）</Label>
                <Textarea
                  value={testSourceQuery}
                  onChange={(e) => setTestSourceQuery(e.target.value)}
                  className="h-16 text-xs font-mono bg-slate-800 border-slate-700 mt-1 resize-none"
                  placeholder="{}"
                />
                <p className="text-[10px] text-amber-400/90 mt-1">
                  数据源会先铺底，手工填写优先覆盖；未填写的变量由数据源提供
                </p>
              </div>
            )}
            {testSourceValuesEnabled && (
              <div>
                <Label className="text-[11px] text-slate-400">数据源自带值（JSON，变量编码 → 值）</Label>
                <Textarea
                  value={testSourceValues}
                  onChange={(e) => setTestSourceValues(e.target.value)}
                  data-testid="test-source-values"
                  className="h-16 text-xs font-mono bg-slate-800 border-slate-700 mt-1 resize-none"
                  placeholder={'{"temperature": 1600, "heat_loss_coef": 0.05}'}
                />
                <p className="text-[10px] text-slate-500 mt-1">
                  解析成对象后随请求提交；手工填写仍然优先覆盖
                </p>
              </div>
            )}
            {testDataSourceId !== '__none__' && !testSourceValuesEnabled && (
              <p className="text-[10px] text-slate-500" data-testid="test-source-values-disabled-hint">
                该数据源由远端拉取，此处不生效
              </p>
            )}
            {testVars.length === 0 ? (
              <div className="text-xs text-slate-500">当前版本没有输入变量或参数</div>
            ) : (
              testVars.map((v) => (
                <div key={v.code}>
                  <Label className="text-[11px] text-slate-400">
                    {v.name || v.code}
                    {v.unit ? ` (${v.unit})` : ''}
                    <span className="ml-1 text-[10px] text-slate-600">[{directionLabels[v.direction]}]</span>
                  </Label>
                  <Input
                    value={testValues[v.code] ?? ''}
                    onChange={(e) => setTestValues((prev) => ({ ...prev, [v.code]: e.target.value }))}
                    className="h-7 text-xs bg-slate-800 border-slate-700 mt-1"
                    placeholder="输入数值"
                  />
                </div>
              ))
            )}
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-slate-400">严格量纲校验</span>
              <Switch checked={strictUnit} onCheckedChange={setStrictUnit} />
            </div>
            {canInvoke && (
              <Button size="sm" className="w-full h-8" onClick={() => void handleTest()} disabled={!activeVersion || busy}>
                <Play className="h-3.5 w-3.5 mr-1" /> {busy ? '执行中…' : '运行试算'}
              </Button>
            )}
            {testResult && (
              <div className="space-y-2">
                {'error' in testResult ? (
                  <div className="space-y-1">
                    {testResult.error_code ? (
                      <div className="text-[10px] font-mono text-rose-500">{String(testResult.error_code)}</div>
                    ) : null}
                    <div className="text-xs text-rose-400 break-all">{String(testResult.error)}</div>
                  </div>
                ) : (
                  <>
                    {testResult.outputs ? (
                      <div>
                        <div className="text-[11px] text-slate-400 mb-1">输出</div>
                        <pre className="text-xs bg-slate-950/60 border border-slate-800 rounded p-2 overflow-x-auto text-emerald-300">
                          {JSON.stringify(testResult.outputs, null, 2)}
                        </pre>
                      </div>
                    ) : null}
                    {Array.isArray(testResult.unit_warnings) && testResult.unit_warnings.length > 0 ? (
                      <div className="text-[11px] text-amber-400">
                        量纲告警：{JSON.stringify(testResult.unit_warnings)}
                      </div>
                    ) : null}
                    {testResult.output_meta ? (
                      <div>
                        <div className="text-[11px] text-slate-400 mb-1">输出元信息</div>
                        <pre className="text-[10px] bg-slate-950/60 border border-slate-800 rounded p-2 overflow-x-auto text-slate-400">
                          {JSON.stringify(testResult.output_meta, null, 2)}
                        </pre>
                      </div>
                    ) : null}
                    {(testResult.intermediate as Record<string, unknown>) && (
                      <div>
                        <div className="text-[11px] text-slate-400 mb-1">中间变量</div>
                        <pre className="text-[10px] bg-slate-950/60 border border-slate-800 rounded p-2 overflow-x-auto text-slate-400">
                          {JSON.stringify(testResult.intermediate, null, 2)}
                        </pre>
                      </div>
                    )}
                    <div className="text-[10px] text-slate-400" data-testid="test-result-data-source">
                      数据源：
                      {testResult.data_source_id ? (
                        <span className="text-slate-300">
                          {String(testResult.data_source_name || '未知数据源')}
                          <span className="ml-1 font-mono text-slate-500">({String(testResult.data_source_id)})</span>
                        </span>
                      ) : (
                        <span className="text-slate-500">—</span>
                      )}
                    </div>
                    <div className="text-[10px] text-slate-500 font-mono">
                      invocation: {String(testResult.invocation_id ?? '')}
                    </div>
                  </>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <Dialog open={Boolean(invDetail)} onOpenChange={(open) => !open && setInvDetail(null)}>
        <DialogContent className="bg-slate-900 border-slate-800 max-w-4xl">
          <DialogHeader>
            <DialogTitle className="text-slate-100">调用详情</DialogTitle>
          </DialogHeader>
          {invDetail ? (
            <div className="max-h-[70vh] overflow-auto space-y-3">
              <div className="flex flex-wrap gap-3 text-[11px] text-slate-400">
                <span>状态：{String(invDetail.status ?? '—')}</span>
                <span>来源：{String(invDetail.source ?? '—')}</span>
                <span>版本：v{String(invDetail.version ?? '—')}</span>
                <span>执行方式：{String(invDetail.runtime_type ?? '—')}</span>
                <span>
                  数据源：
                  {invDetail.data_source_id
                    ? `${dataSourceNameMap.get(String(invDetail.data_source_id)) || '未知数据源'}（${String(invDetail.data_source_id)}）`
                    : '—'}
                </span>
                <span>耗时：{invDetail.latency_ms === null || invDetail.latency_ms === undefined ? '—' : `${String(invDetail.latency_ms)}ms`}</span>
                {invDetail.error_code ? <span className="text-rose-400">错误码：{String(invDetail.error_code)}</span> : null}
              </div>
              {invDetail.error_message ? (
                <div className="text-xs text-rose-400 break-all">{String(invDetail.error_message)}</div>
              ) : null}
              <div>
                <div className="text-[11px] text-slate-400 mb-1">输入</div>
                <pre className="text-xs bg-slate-950/60 border border-slate-800 rounded p-2 overflow-x-auto text-slate-300">
                  {JSON.stringify(invDetail.inputs ?? {}, null, 2)}
                </pre>
              </div>
              <div>
                <div className="text-[11px] text-slate-400 mb-1">输出</div>
                <pre className="text-xs bg-slate-950/60 border border-slate-800 rounded p-2 overflow-x-auto text-emerald-300">
                  {JSON.stringify(invDetail.outputs ?? {}, null, 2)}
                </pre>
              </div>
              <div>
                <div className="text-[11px] text-slate-400 mb-1">
                  执行步骤轨迹（{Array.isArray(invDetail.steps) ? (invDetail.steps as unknown[]).length : 0}）
                </div>
                {!Array.isArray(invDetail.steps) || (invDetail.steps as unknown[]).length === 0 ? (
                  <div className="text-xs text-slate-500 py-2">非 hybrid 调用，无分步轨迹</div>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow className="border-slate-800 hover:bg-transparent">
                        <TableHead className="text-xs text-slate-400">#</TableHead>
                        <TableHead className="text-xs text-slate-400">步骤</TableHead>
                        <TableHead className="text-xs text-slate-400">类型</TableHead>
                        <TableHead className="text-xs text-slate-400">模型/版本</TableHead>
                        <TableHead className="text-xs text-slate-400">状态</TableHead>
                        <TableHead className="text-xs text-slate-400">耗时</TableHead>
                        <TableHead className="text-xs text-slate-400">Tokens</TableHead>
                        <TableHead className="text-xs text-slate-400">降级</TableHead>
                        <TableHead className="text-xs text-slate-400">错误</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(invDetail.steps as Array<Record<string, unknown>>).map((s, idx) => (
                        <TableRow key={`${String(s.step_id)}-${idx}`} className="border-slate-800">
                          <TableCell className="text-xs text-slate-500">{String(s.step_index ?? idx)}</TableCell>
                          <TableCell className="text-xs text-slate-300">{String(s.step_id ?? '—')}</TableCell>
                          <TableCell className="text-xs text-slate-400">{String(s.step_kind ?? '—')}</TableCell>
                          <TableCell className="text-xs text-slate-400 font-mono">{String(s.model_ref ?? '—')}</TableCell>
                          <TableCell className={`text-xs ${s.status === 'success' ? 'text-emerald-400' : s.status === 'degraded' ? 'text-amber-400' : 'text-rose-400'}`}>
                            {String(s.status ?? '—')}
                          </TableCell>
                          <TableCell className="text-xs text-slate-400">{String(s.latency_ms ?? 0)}ms</TableCell>
                          <TableCell className="text-xs text-slate-400">
                            {String(s.prompt_tokens ?? 0)}/{String(s.completion_tokens ?? 0)}/{String(s.total_tokens ?? 0)}
                          </TableCell>
                          <TableCell className="text-xs text-slate-400">{String(s.fallback ?? '—')}</TableCell>
                          <TableCell className="text-xs text-rose-400 max-w-[200px] truncate">
                            {String(s.error_message ?? '—')}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(diffResult)} onOpenChange={(open) => !open && setDiffResult(null)}>
        <DialogContent className="bg-slate-900 border-slate-800 max-w-4xl">
          <DialogHeader>
            <DialogTitle className="text-slate-100">
              版本对比 v{diffResult?.left.version} ↔ v{diffResult?.right.version}
            </DialogTitle>
          </DialogHeader>
          {diffResult ? (
            <div className="max-h-[70vh] overflow-auto space-y-4">
              <div className="flex flex-wrap gap-3 text-[11px] text-slate-400">
                <span>变量 +{diffResult.summary.variables_added} / -{diffResult.summary.variables_removed} / ~{diffResult.summary.variables_modified}</span>
                <span>参数 +{diffResult.summary.parameters_added} / -{diffResult.summary.parameters_removed} / ~{diffResult.summary.parameters_modified}</span>
                <span>公式 +{diffResult.summary.formulas_added} / -{diffResult.summary.formulas_removed} / ~{diffResult.summary.formulas_modified}</span>
                <span>执行方式变更 {diffResult.summary.execution_changed}</span>
              </div>

              <section>
                <h4 className="text-xs text-slate-300 mb-1">变量差异</h4>
                <Table>
                  <TableHeader>
                    <TableRow className="border-slate-800 hover:bg-transparent">
                      <TableHead className="text-xs text-slate-400">类型</TableHead>
                      <TableHead className="text-xs text-slate-400">变量</TableHead>
                      <TableHead className="text-xs text-slate-400">字段变更</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {diffResult.variables.added.length === 0 &&
                    diffResult.variables.removed.length === 0 &&
                    diffResult.variables.modified.length === 0 ? (
                      <TableRow className="border-slate-800">
                        <TableCell colSpan={3} className="text-xs text-slate-500 py-3 text-center">无变量变更</TableCell>
                      </TableRow>
                    ) : null}
                    {diffResult.variables.added.map((v) => (
                      <TableRow key={`va-${String(v.direction)}-${String(v.code)}`} className="border-slate-800">
                        <TableCell className="text-xs text-emerald-400">新增</TableCell>
                        <TableCell className="text-xs text-slate-300">{String(v.direction)} / {String(v.code)}</TableCell>
                        <TableCell className="text-xs text-slate-400">
                          {String(v.name ?? '')}{v.unit ? ` · ${String(v.unit)}` : ''}
                        </TableCell>
                      </TableRow>
                    ))}
                    {diffResult.variables.removed.map((v) => (
                      <TableRow key={`vr-${String(v.direction)}-${String(v.code)}`} className="border-slate-800">
                        <TableCell className="text-xs text-rose-400">删除</TableCell>
                        <TableCell className="text-xs text-slate-300">{String(v.direction)} / {String(v.code)}</TableCell>
                        <TableCell className="text-xs text-slate-400">
                          {String(v.name ?? '')}{v.unit ? ` · ${String(v.unit)}` : ''}
                        </TableCell>
                      </TableRow>
                    ))}
                    {diffResult.variables.modified.map((v) => (
                      <TableRow key={`vm-${v.key}`} className="border-slate-800">
                        <TableCell className="text-xs text-amber-400">修改</TableCell>
                        <TableCell className="text-xs text-slate-300">{v.direction} / {v.code}</TableCell>
                        <TableCell className="text-xs text-slate-400">
                          {v.changes.map((c) => (
                            <div key={c.field} className="font-mono">
                              {c.field}: {JSON.stringify(c.from)} → {JSON.stringify(c.to)}
                            </div>
                          ))}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </section>

              <section>
                <h4 className="text-xs text-slate-300 mb-1">参数变更</h4>
                <Table>
                  <TableBody>
                    {diffResult.parameters.added.length === 0 &&
                    diffResult.parameters.removed.length === 0 &&
                    diffResult.parameters.modified.length === 0 ? (
                      <TableRow className="border-slate-800">
                        <TableCell className="text-xs text-slate-500 py-3 text-center">无参数变更</TableCell>
                      </TableRow>
                    ) : null}
                    {diffResult.parameters.added.map((v) => (
                      <TableRow key={`pa-${String(v.code)}`} className="border-slate-800">
                        <TableCell className="text-xs text-emerald-400">新增</TableCell>
                        <TableCell className="text-xs text-slate-300">{String(v.code)}</TableCell>
                        <TableCell className="text-xs text-slate-400">默认值 {JSON.stringify(v.default_value ?? null)}</TableCell>
                      </TableRow>
                    ))}
                    {diffResult.parameters.removed.map((v) => (
                      <TableRow key={`pr-${String(v.code)}`} className="border-slate-800">
                        <TableCell className="text-xs text-rose-400">删除</TableCell>
                        <TableCell className="text-xs text-slate-300">{String(v.code)}</TableCell>
                        <TableCell className="text-xs text-slate-400">默认值 {JSON.stringify(v.default_value ?? null)}</TableCell>
                      </TableRow>
                    ))}
                    {diffResult.parameters.modified.map((v) => (
                      <TableRow key={`pm-${v.key}`} className="border-slate-800">
                        <TableCell className="text-xs text-amber-400">修改</TableCell>
                        <TableCell className="text-xs text-slate-300">{v.code}</TableCell>
                        <TableCell className="text-xs text-slate-400">
                          {v.changes.map((c) => (
                            <div key={c.field} className="font-mono">
                              {c.field}: {JSON.stringify(c.from)} → {JSON.stringify(c.to)}
                            </div>
                          ))}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </section>

              <section>
                <h4 className="text-xs text-slate-300 mb-1">公式差异</h4>
                <Table>
                  <TableBody>
                    {diffResult.formulas.added.length === 0 &&
                    diffResult.formulas.removed.length === 0 &&
                    diffResult.formulas.modified.length === 0 ? (
                      <TableRow className="border-slate-800">
                        <TableCell className="text-xs text-slate-500 py-3 text-center">无公式变更</TableCell>
                      </TableRow>
                    ) : null}
                    {diffResult.formulas.added.map((f) => (
                      <TableRow key={`fa-${String(f.output_code)}`} className="border-slate-800">
                        <TableCell className="text-xs text-emerald-400">新增</TableCell>
                        <TableCell className="text-xs text-slate-300">{String(f.output_code)}</TableCell>
                        <TableCell className="text-xs text-slate-400 font-mono">{String(f.expression ?? '')}</TableCell>
                      </TableRow>
                    ))}
                    {diffResult.formulas.removed.map((f) => (
                      <TableRow key={`fr-${String(f.output_code)}`} className="border-slate-800">
                        <TableCell className="text-xs text-rose-400">删除</TableCell>
                        <TableCell className="text-xs text-slate-300">{String(f.output_code)}</TableCell>
                        <TableCell className="text-xs text-slate-400 font-mono">{String(f.expression ?? '')}</TableCell>
                      </TableRow>
                    ))}
                    {diffResult.formulas.modified.map((f) => (
                      <TableRow key={`fm-${f.output_code}`} className="border-slate-800">
                        <TableCell className="text-xs text-amber-400">修改</TableCell>
                        <TableCell className="text-xs text-slate-300">{f.output_code}</TableCell>
                        <TableCell className="text-xs text-slate-400">
                          {f.changes.map((c) => (
                            <div key={c.field} className="font-mono">
                              {c.field}: {JSON.stringify(c.from)} → {JSON.stringify(c.to)}
                            </div>
                          ))}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </section>

              <section>
                <h4 className="text-xs text-slate-300 mb-1">执行方式变更</h4>
                {diffResult.execution.changes.length === 0 ? (
                  <div className="text-xs text-slate-500 py-2">无执行方式变更</div>
                ) : (
                  diffResult.execution.changes.map((c) => (
                    <div key={c.field} className="text-xs text-slate-400 font-mono">
                      {c.field}: {JSON.stringify(c.from)} → {JSON.stringify(c.to)}
                    </div>
                  ))
                )}
              </section>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
