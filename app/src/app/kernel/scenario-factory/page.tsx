'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  AlertCircle,
  Boxes,
  CheckCircle2,
  FlaskConical,
  RefreshCw,
  Rocket,
  ScrollText,
} from 'lucide-react';

interface ApiEnvelope<T> {
  code: number;
  msg?: string;
  data: T;
}

interface TemplateParam {
  name: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'select';
  required?: boolean;
  default?: string | number | boolean;
  options?: Array<{ value: string; label: string }>;
  placeholder?: string;
  help?: string;
}

interface TemplateItem {
  key: string;
  label: string;
  description: string;
  shape: string;
  params: TemplateParam[];
  example: Record<string, unknown>;
}

interface Admission {
  admitted: boolean;
  scenarioKey: string;
  version: string;
  shapes: string[];
  capabilities: string[];
  checkedAt: string;
}

interface PreviewResult {
  template: string;
  checksum: string;
  manifest: Record<string, unknown>;
  tables_ddl: string[];
  admission: Admission;
  output_contract?: {
    source: 'global' | 'scenario';
    digest: string;
    extra_fields: string[];
    merged_schema: Record<string, unknown>;
  };
}

interface ContractRow {
  id: string;
  field: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array';
  required: boolean;
  enumText: string;
  description: string;
}

interface DraftItem {
  scenario_key: string;
  version: string;
  checksum: string;
  primary_shape: string | null;
  created_at: string;
}

interface VersionItem {
  scenario_key: string;
  version: string;
  checksum: string;
  status: string;
  enabled: boolean;
  gray_percent: number;
  gray_status: string;
  is_current: boolean;
  approved_at: string | null;
  output_contract?: {
    configured: boolean;
    source: 'global' | 'scenario';
    digest: string;
    fields: string[];
    required: string[];
  };
}

const SHAPE_LABELS: Record<string, string> = {
  A: '确定性编排',
  B: '有界自主循环',
  C: '长事务',
  D: '事件驱动',
  E: '人在环审批',
  F: '批量作业',
};

function fmtTime(value: string | null): string {
  if (!value) return '-';
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function shortChecksum(value: string): string {
  return value ? `${value.slice(0, 12)}…` : '-';
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { cache: 'no-store' });
  const body = (await response.json().catch(() => null)) as ApiEnvelope<T> | null;
  if (!response.ok || !body || body.code !== 0) {
    throw new Error(body?.msg ?? `请求失败（HTTP ${response.status}）`);
  }
  return body.data;
}

async function postJson<T>(url: string, payload: unknown): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  });
  const body = (await response.json().catch(() => null)) as ApiEnvelope<T> | null;
  if (!response.ok || !body || body.code !== 0) {
    const error = new Error(body?.msg ?? `请求失败（HTTP ${response.status}）`);
    const details = (body as { data?: { errors?: string[] } } | null)?.data;
    if (details?.errors) (error as Error & { details?: string[] }).details = details.errors;
    throw error;
  }
  return body.data;
}

/** 契约表格 → model_output（空表返回 undefined，表示使用平台全局契约） */
function buildModelOutput(rows: ContractRow[]): Record<string, unknown> | undefined {
  const active = rows.filter((row) => row.field.trim());
  if (active.length === 0) return undefined;
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const row of active) {
    const field = row.field.trim();
    const schema: Record<string, unknown> = { type: row.type };
    if (row.type === 'string' && row.enumText.trim()) {
      schema.enum = row.enumText.split(',').map((item) => item.trim()).filter(Boolean);
    }
    if ((row.type === 'number' || row.type === 'integer') && row.enumText.trim()) {
      schema.enum = row.enumText.split(',').map((item) => Number(item.trim())).filter((n) => Number.isFinite(n));
    }
    if (row.description.trim()) schema.description = row.description.trim();
    properties[field] = schema;
    if (row.required) required.push(field);
  }
  return { proposal: { properties, required, strict: true, additionalProperties: false } };
}

function defaultsOf(template: TemplateItem): Record<string, unknown> {
  const params: Record<string, unknown> = { ...template.example };
  for (const param of template.params) {
    if (params[param.name] === undefined && param.default !== undefined) {
      params[param.name] = param.default;
    }
  }
  return params;
}

export default function ScenarioFactoryPage() {
  const [templates, setTemplates] = useState<TemplateItem[]>([]);
  const [selectedKey, setSelectedKey] = useState('');
  const [params, setParams] = useState<Record<string, unknown>>({});
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [drafts, setDrafts] = useState<DraftItem[]>([]);
  const [versions, setVersions] = useState<VersionItem[]>([]);
  const [activeKey, setActiveKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [contractRows, setContractRows] = useState<ContractRow[]>([
    { id: 'row-1', field: '', type: 'string', required: false, enumText: '', description: '' },
  ]);
  const [contractErrors, setContractErrors] = useState<string[]>([]);
  const [carriers, setCarriers] = useState<Record<string, 'code' | 'declarative'>>({});

  const contractPayload = useMemo(() => buildModelOutput(contractRows), [contractRows]);
  const payloadParams = useMemo(
    () => (contractPayload ? { ...params, model_output: contractPayload } : params),
    [params, contractPayload],
  );

  const selectedTemplate = useMemo(
    () => templates.find((item) => item.key === selectedKey) ?? null,
    [templates, selectedKey],
  );

  const loadDrafts = useCallback(async () => {
    const data = await getJson<{ items: DraftItem[] }>('/api/v1/kernel/scenario-drafts');
    setDrafts(data.items);
    return data.items;
  }, []);

  const loadVersions = useCallback(async (key: string) => {
    if (!key) {
      setVersions([]);
      return;
    }
    const data = await getJson<{ versions: VersionItem[] }>(
      `/api/v1/kernel/scenarios/${encodeURIComponent(key)}/versions`,
    );
    setVersions(data.versions);
  }, []);

  const refresh = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await loadDrafts();
      if (activeKey) await loadVersions(activeKey);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [loadDrafts, loadVersions, activeKey]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await getJson<{ items: TemplateItem[] }>('/api/v1/kernel/scenario-templates');
        if (cancelled) return;
        setTemplates(data.items);
        if (data.items.length > 0) {
          setSelectedKey(data.items[0].key);
          setParams(defaultsOf(data.items[0]));
        }
        await loadDrafts();
        // 接口返回 { scenarios }（历史版本曾用 { items }），两者都兼容，避免 undefined.filter
        type ScenarioRef = { key: string; carrier?: 'code' | 'declarative' };
        const scenarios = await getJson<{ scenarios?: ScenarioRef[]; items?: ScenarioRef[] }>(
          '/api/v1/kernel/scenarios',
        ).catch((): { scenarios: ScenarioRef[]; items: ScenarioRef[] } => ({ scenarios: [], items: [] }));
        if (cancelled) return;
        const scenarioList = scenarios.scenarios ?? scenarios.items ?? [];
        setCarriers(
          Object.fromEntries(
            scenarioList
              .filter((item) => item.carrier)
              .map((item) => [item.key, item.carrier as 'code' | 'declarative']),
          ),
        );
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadDrafts]);

  const chooseTemplate = (template: TemplateItem) => {
    setSelectedKey(template.key);
    setParams(defaultsOf(template));
    setPreview(null);
    setNotice(null);
    setError(null);
    setContractErrors([]);
  };

  const setParam = (name: string, value: unknown) => {
    setParams((current) => ({ ...current, [name]: value }));
  };

  const runPreview = async () => {
    if (!selectedTemplate) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setPreview(null);
    setContractErrors([]);
    try {
      const data = await postJson<PreviewResult>('/api/v1/kernel/scenario-templates', {
        template: selectedTemplate.key,
        params: payloadParams,
      });
      setPreview(data);
      setNotice(
        `预检通过：${data.admission.scenarioKey}@${data.admission.version}，形态 ${data.admission.shapes
          .map((shape) => SHAPE_LABELS[shape] ?? shape)
          .join('/')}，checksum ${shortChecksum(data.checksum)}`,
      );
    } catch (err) {
      setContractErrors((err as { details?: string[] }).details ?? []);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const createDraft = async () => {
    if (!selectedTemplate) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setContractErrors([]);
    try {
      const data = await postJson<{
        scenario_key: string;
        version: string;
        checksum: string;
        status: string;
        tables: string[];
      }>('/api/v1/kernel/scenario-drafts', { template: selectedTemplate.key, params: payloadParams });
      setNotice(
        `草稿已保存：${data.scenario_key}@${data.version}（${data.status}，checksum ${shortChecksum(
          data.checksum,
        )}）。下一步：在下方版本列表中批准，之后可灰度/回滚。`,
      );
      setActiveKey(data.scenario_key);
      await loadDrafts();
      await loadVersions(data.scenario_key);
    } catch (err) {
      setContractErrors((err as { details?: string[] }).details ?? []);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const versionAction = async (
    key: string,
    version: string,
    action: 'approve' | 'gray' | 'rollback',
  ) => {
    let percent: number | undefined;
    if (action === 'gray') {
      const raw = window.prompt('灰度比例（0-100）', '10');
      if (raw === null) return;
      percent = Number(raw);
      if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
        setError('灰度比例必须是 0-100 的整数');
        return;
      }
    }
    if (action === 'rollback' && !window.confirm(`确认把当前指针回滚到 ${key}@${version}？`)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await postJson(`/api/v1/kernel/scenarios/${encodeURIComponent(key)}/versions`, {
        action,
        version,
        percent,
      });
      const labels = { approve: '已批准并重新加载', gray: '灰度比例已更新', rollback: '已回滚当前指针' };
      setNotice(`${labels[action]}：${key}@${version}`);
      await loadVersions(key);
      await loadDrafts();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="p-6 space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <Boxes className="h-6 w-6 text-blue-500" />
            场景工坊
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            选模板 → 填参数 → 预检（现有准入）→ 保存草稿 → 批准 → 灰度 → 回滚。全程不写代码、不发版；
            工具调用仍走统一出口（策略闸门、幂等、限幅、限速、重试、熔断、回读、预演、审计）。
          </p>
        </div>
        <Button variant="outline" onClick={() => void refresh()} disabled={busy}>
          <RefreshCw className={`h-4 w-4 mr-2 ${busy ? 'animate-spin' : ''}`} />
          刷新
        </Button>
      </div>

      {notice && (
        <div className="rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-800 flex items-start gap-2">
          <CheckCircle2 className="h-4 w-4 mt-0.5" />
          <span>{notice}</span>
        </div>
      )}
      {error && (
        <div className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 flex items-start gap-2">
          <AlertCircle className="h-4 w-4 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <Card className="xl:col-span-4">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">场景模板</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {templates.map((template) => (
              <button
                key={template.key}
                type="button"
                onClick={() => chooseTemplate(template)}
                className={`w-full rounded-lg border p-3 text-left transition-colors ${
                  selectedKey === template.key ? 'border-blue-400 bg-blue-50' : 'hover:bg-muted/60'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-sm">{template.label}</span>
                  <Badge variant="outline">{SHAPE_LABELS[template.shape] ?? template.shape}</Badge>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">{template.description}</p>
              </button>
            ))}
            {templates.length === 0 && (
              <p className="text-sm text-muted-foreground py-4 text-center">加载模板中…</p>
            )}
          </CardContent>
        </Card>

        <Card className="xl:col-span-8">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">
              参数 {selectedTemplate ? `· ${selectedTemplate.label}` : ''}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {selectedTemplate && (
              <>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {selectedTemplate.params.map((param) => (
                    <label key={param.name} className="text-sm space-y-1">
                      <span className="text-muted-foreground">
                        {param.label}
                        {param.required && <span className="text-red-500 ml-1">*</span>}
                      </span>
                      {param.type === 'select' ? (
                        <select
                          className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                          value={String(params[param.name] ?? param.default ?? '')}
                          onChange={(event) => setParam(param.name, event.target.value)}
                        >
                          {(param.options ?? []).map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                      ) : param.type === 'boolean' ? (
                        <label className="flex h-9 items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={Boolean(params[param.name])}
                            onChange={(event) => setParam(param.name, event.target.checked)}
                          />
                          {Boolean(params[param.name]) ? '是' : '否'}
                        </label>
                      ) : (
                        <Input
                          type={param.type === 'number' ? 'number' : 'text'}
                          placeholder={param.placeholder}
                          value={String(params[param.name] ?? '')}
                          onChange={(event) =>
                            setParam(
                              param.name,
                              param.type === 'number' ? Number(event.target.value) : event.target.value,
                            )
                          }
                        />
                      )}
                      {param.help && <span className="text-[11px] text-muted-foreground">{param.help}</span>}
                    </label>
                  ))}
                </div>

                <div className="rounded-md border p-3 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-sm font-medium">模型输出契约（可选）</div>
                      <p className="text-[11px] text-muted-foreground">
                        仅对工坊新建的声明式场景生效。只能新增字段或收窄全局契约（类型子集、枚举子集、更紧的边界）；
                        intent / tool / params / reasoning / confidence 与 params 内部结构锁定，strict=true、
                        additionalProperties=false 不可放宽。
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        setContractRows((rows) => [
                          ...rows,
                          {
                            id: `row-${Date.now()}-${rows.length}`,
                            field: '',
                            type: 'string',
                            required: false,
                            enumText: '',
                            description: '',
                          },
                        ])
                      }
                    >
                      添加字段
                    </Button>
                  </div>
                  <div className="rounded border overflow-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>字段</TableHead>
                          <TableHead>类型</TableHead>
                          <TableHead>必填</TableHead>
                          <TableHead>枚举（逗号分隔）</TableHead>
                          <TableHead>说明</TableHead>
                          <TableHead className="text-right">操作</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {contractRows.map((row, index) => (
                          <TableRow key={row.id}>
                            <TableCell>
                              <Input
                                value={row.field}
                                placeholder="reimbursement_type"
                                onChange={(event) =>
                                  setContractRows((rows) =>
                                    rows.map((item, i) =>
                                      i === index ? { ...item, field: event.target.value } : item,
                                    ),
                                  )
                                }
                              />
                            </TableCell>
                            <TableCell>
                              <select
                                className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                                value={row.type}
                                onChange={(event) =>
                                  setContractRows((rows) =>
                                    rows.map((item, i) =>
                                      i === index
                                        ? { ...item, type: event.target.value as ContractRow['type'] }
                                        : item,
                                    ),
                                  )
                                }
                              >
                                {['string', 'number', 'integer', 'boolean', 'object', 'array'].map((type) => (
                                  <option key={type} value={type}>
                                    {type}
                                  </option>
                                ))}
                              </select>
                            </TableCell>
                            <TableCell>
                              <input
                                type="checkbox"
                                checked={row.required}
                                onChange={(event) =>
                                  setContractRows((rows) =>
                                    rows.map((item, i) =>
                                      i === index ? { ...item, required: event.target.checked } : item,
                                    ),
                                  )
                                }
                              />
                            </TableCell>
                            <TableCell>
                              <Input
                                value={row.enumText}
                                placeholder="travel, meal"
                                onChange={(event) =>
                                  setContractRows((rows) =>
                                    rows.map((item, i) =>
                                      i === index ? { ...item, enumText: event.target.value } : item,
                                    ),
                                  )
                                }
                              />
                            </TableCell>
                            <TableCell>
                              <Input
                                value={row.description}
                                placeholder="可选说明"
                                onChange={(event) =>
                                  setContractRows((rows) =>
                                    rows.map((item, i) =>
                                      i === index ? { ...item, description: event.target.value } : item,
                                    ),
                                  )
                                }
                              />
                            </TableCell>
                            <TableCell className="text-right">
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                  setContractRows((rows) => rows.filter((_, i) => i !== index))
                                }
                              >
                                删除
                              </Button>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                  {contractRows.every((row) => !row.field.trim()) && (
                    <p className="text-[11px] text-muted-foreground">
                      留空表示不配置场景契约，运行时使用平台全局契约。
                    </p>
                  )}
                  {contractErrors.length > 0 && (
                    <div className="rounded border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800">
                      <div className="font-medium mb-1">契约校验未通过：</div>
                      <ul className="list-disc pl-4 space-y-0.5">
                        {contractErrors.map((item) => (
                          <li key={item}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {preview?.output_contract && (
                    <details className="text-xs">
                      <summary className="cursor-pointer text-muted-foreground">
                        合并预览：{preview.output_contract.source === 'scenario' ? '场景契约 + 全局契约' : '平台全局契约'}
                        （digest {preview.output_contract.digest.slice(0, 12)}…）
                      </summary>
                      <pre className="mt-2 max-h-72 overflow-auto rounded bg-muted p-2 text-[11px]">
                        {JSON.stringify(preview.output_contract.merged_schema, null, 2)}
                      </pre>
                    </details>
                  )}
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button onClick={() => void runPreview()} disabled={busy}>
                    <FlaskConical className="h-4 w-4 mr-2" />
                    预检（走现有准入）
                  </Button>
                  <Button variant="outline" onClick={() => void createDraft()} disabled={busy}>
                    <ScrollText className="h-4 w-4 mr-2" />
                    保存为草稿
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  预检会在库中创建本场景自己的 <span className="font-mono">scn_&lt;key&gt;_*</span> 表（幂等），
                  不登记版本；保存草稿只写入 pending，必须经下方「批准」才会被加载。
                </p>

                {preview && (
                  <div className="rounded-md border p-3 space-y-2">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <Badge>{preview.admission.admitted ? '准入通过' : '未通过'}</Badge>
                      <span className="text-muted-foreground">
                        {preview.admission.scenarioKey}@{preview.admission.version} · checksum{' '}
                        {shortChecksum(preview.checksum)}
                      </span>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      形态：{preview.admission.shapes.map((shape) => SHAPE_LABELS[shape] ?? shape).join(' / ')}；
                      能力：{preview.admission.capabilities.join(', ')}
                    </div>
                    <div className="text-xs">
                      表：
                      {preview.tables_ddl
                        .filter((statement) => /^CREATE TABLE/i.test(statement.trim()))
                        .map((statement) => statement.match(/IF NOT EXISTS\s+([a-z0-9_]+)/i)?.[1])
                        .filter(Boolean)
                        .join(', ') || '-'}
                    </div>
                    <details className="text-xs">
                      <summary className="cursor-pointer text-muted-foreground">查看生成的 manifest</summary>
                      <pre className="mt-2 max-h-72 overflow-auto rounded bg-muted p-2 text-[11px]">
                        {JSON.stringify(preview.manifest, null, 2)}
                      </pre>
                    </details>
                  </div>
                )}
              </>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="pb-2 flex flex-row items-center justify-between">
          <CardTitle className="text-base">待审批草稿（{drafts.length}）</CardTitle>
          <Button size="sm" variant="outline" onClick={() => void refresh()} disabled={busy}>
            <RefreshCw className="h-3.5 w-3.5 mr-1" />
            刷新
          </Button>
        </CardHeader>
        <CardContent>
          <div className="rounded border overflow-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>场景</TableHead>
                  <TableHead>版本</TableHead>
                  <TableHead>形态</TableHead>
                  <TableHead>checksum</TableHead>
                  <TableHead>创建时间</TableHead>
                  <TableHead className="text-right">版本与发布</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {drafts.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="text-center text-muted-foreground py-5">
                      暂无待审批草稿
                    </TableCell>
                  </TableRow>
                )}
                {drafts.map((draft) => (
                  <TableRow key={`${draft.scenario_key}@${draft.version}`}>
                    <TableCell className="text-sm">{draft.scenario_key}</TableCell>
                    <TableCell className="font-mono text-xs">{draft.version}</TableCell>
                    <TableCell className="text-xs">
                      {draft.primary_shape ? SHAPE_LABELS[draft.primary_shape] ?? draft.primary_shape : '-'}
                    </TableCell>
                    <TableCell className="text-[11px] font-mono">{shortChecksum(draft.checksum)}</TableCell>
                    <TableCell className="text-xs">{fmtTime(draft.created_at)}</TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setActiveKey(draft.scenario_key);
                            void loadVersions(draft.scenario_key);
                          }}
                        >
                          查看版本
                        </Button>
                        <Button
                          size="sm"
                          onClick={() =>
                            void versionAction(draft.scenario_key, draft.version, 'approve')
                          }
                          disabled={busy}
                        >
                          <Rocket className="h-3.5 w-3.5 mr-1" />
                          批准
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      {activeKey && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">
              版本与发布 · <span className="font-mono">{activeKey}</span>
            </CardTitle>
          </CardHeader>
          <CardContent>
            {carriers[activeKey] === 'code' && (
              <div className="mb-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                该场景由代码包提供，模型输出契约固定为平台全局契约（只读）；场景级契约仅对工坊新建的声明式场景开放。
              </div>
            )}
            <div className="rounded border overflow-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>版本</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead>当前指针</TableHead>
                    <TableHead>灰度</TableHead>
                    <TableHead>checksum</TableHead>
                    <TableHead>输出契约</TableHead>
                    <TableHead className="text-right">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {versions.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={7} className="text-center text-muted-foreground py-5">
                        暂无版本记录
                      </TableCell>
                    </TableRow>
                  )}
                  {versions.map((row) => (
                    <TableRow key={row.version}>
                      <TableCell className="font-mono text-xs">{row.version}</TableCell>
                      <TableCell className="text-xs">
                        <Badge variant={row.status === 'approved' ? 'default' : 'outline'}>
                          {row.status === 'approved' ? '已批准' : row.status === 'pending' ? '待审批' : '已撤销'}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-xs">{row.is_current ? '是' : '-'}</TableCell>
                      <TableCell className="text-xs">
                        {row.gray_percent}% · {row.gray_status}
                      </TableCell>
                      <TableCell className="text-[11px] font-mono">{shortChecksum(row.checksum)}</TableCell>
                      <TableCell className="text-xs">
                        {row.output_contract?.configured ? (
                          <span title={row.output_contract.fields.join(', ')}>
                            场景 · {row.output_contract.fields.length} 字段 / {row.output_contract.required.length} 必填
                            <span className="block text-[10px] text-muted-foreground font-mono">
                              {row.output_contract.digest.slice(0, 12)}…
                            </span>
                          </span>
                        ) : (
                          '全局'
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-2">
                          {row.status === 'pending' && (
                            <Button
                              size="sm"
                              onClick={() => void versionAction(activeKey, row.version, 'approve')}
                              disabled={busy}
                            >
                              批准
                            </Button>
                          )}
                          {row.status === 'approved' && (
                            <>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => void versionAction(activeKey, row.version, 'gray')}
                                disabled={busy}
                              >
                                灰度
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => void versionAction(activeKey, row.version, 'rollback')}
                                disabled={busy || row.is_current}
                              >
                                回滚到此版本
                              </Button>
                            </>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
