'use client';

import { useState, useCallback } from 'react';
import {
  Settings,
  FileText,
  MessageSquarePlus,
  Plus,
  Trash2,
  Copy,
  Ban,
  Edit3,
} from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Slider } from '@/components/ui/slider';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { useWorkflowStore } from './workflow-store';
import type { InputVar } from '@/lib/types';

export function ConfigPanel() {
  const { selectedNodeId, nodes, updateNodeData, deleteNode, duplicateNode, toggleNodeDisabled, renameNode } = useWorkflowStore();
  const node = nodes.find((n) => n.id === selectedNodeId);
  const [tab, setTab] = useState('params');

  const handleDelete = useCallback(() => {
    if (selectedNodeId && confirm('确定删除此节点？')) {
      deleteNode(selectedNodeId);
    }
  }, [selectedNodeId, deleteNode]);

  const handleDuplicate = useCallback(() => {
    if (selectedNodeId) {
      duplicateNode(selectedNodeId);
    }
  }, [selectedNodeId, duplicateNode]);

  const handleToggleDisabled = useCallback(() => {
    if (selectedNodeId) {
      toggleNodeDisabled(selectedNodeId);
    }
  }, [selectedNodeId, toggleNodeDisabled]);

  if (!node) {
    return (
      <Card className="border-0 rounded-none h-full border-l">
        <CardContent className="h-full flex items-center justify-center text-center">
          <div className="text-muted-foreground">
            <Settings className="h-10 w-10 mx-auto mb-3 opacity-30" />
            <p className="text-sm">选择一个节点以查看配置</p>
            <p className="text-xs mt-1 opacity-70">
              点击画布中的节点进行编辑
            </p>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="border-0 rounded-none h-full border-l flex flex-col">
      <CardHeader className="pb-3 border-b flex-shrink-0">
        <div className="flex items-center justify-between">
          <CardTitle className="text-sm flex items-center gap-2">
        <Edit3 className="h-4 w-4" />
        节点配置
        </CardTitle>
        </div>
        <div className="flex items-center gap-2 mt-2">
          <Input
            value={node.data.label}
            onChange={(e) => renameNode(node.id, e.target.value)}
            className="h-8 text-sm"
          />
          <Badge variant="outline" className="text-xs font-mono">
            {node.type}
          </Badge>
        </div>
      </CardHeader>

      <div className="flex-1 overflow-hidden flex flex-col">
        <Tabs value={tab} onValueChange={setTab} className="flex-1 flex flex-col">
          <div className="px-4 pt-2 border-b flex-shrink-0">
            <TabsList className="mb-0 bg-transparent h-9 p-0 gap-4 w-full justify-start">
              <TabsTrigger
                value="params"
                className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-9 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500 text-xs"
              >
                参数
              </TabsTrigger>
              <TabsTrigger
                value="settings"
                className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-9 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500 text-xs"
              >
                设置
              </TabsTrigger>
              <TabsTrigger
                value="remark"
                className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-9 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500 text-xs"
              >
                备注
              </TabsTrigger>
            </TabsList>
          </div>

          <div className="flex-1 overflow-y-auto p-4">
            <TabsContent value="params" className="m-0 space-y-4">
              {node.type === 'start' && (
                <StartNodeConfig node={node} updateNodeData={updateNodeData} />
              )}
              {node.type === 'end' && (
                <EndNodeConfig node={node} updateNodeData={updateNodeData} />
              )}
              {node.type === 'llm' && (
                <LLMNodeConfig node={node} updateNodeData={updateNodeData} />
              )}
              {node.type === 'tool' && (
                <ToolNodeConfig node={node} updateNodeData={updateNodeData} />
              )}
            </TabsContent>

            <TabsContent value="settings" className="m-0 space-y-4">
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium">节点ID</p>
                    <p className="text-xs text-muted-foreground font-mono">{node.id}</p>
                  </div>
                </div>
                <Separator />
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm">禁用节点</p>
                    <p className="text-xs text-muted-foreground">跳过此节点将不被执行</p>
                  </div>
                  <Switch
                    checked={!!node.data.disabled}
                    onCheckedChange={handleToggleDisabled}
                  />
                </div>
                <Separator />
                <div className="space-y-2">
                  <p className="text-sm font-medium">节点操作</p>
                  <div className="flex gap-2">
                    <Button variant="outline" size="sm" className="flex-1" onClick={handleDuplicate}>
                      <Copy className="h-3.5 w-3.5 mr-1.5" />
                      复制
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="flex-1 text-red-400"
                      onClick={handleDelete}
                    >
                      <Trash2 className="h-3.5 w-3.5 mr-1.5" />
                      删除
                    </Button>
                  </div>
                </div>
              </div>
            </TabsContent>

            <TabsContent value="remark" className="m-0">
              <div className="space-y-2">
                <Label>节点备注</Label>
                <Textarea
                  placeholder="添加节点说明或备注信息..."
                  value={node.data.remark || ''}
                  onChange={(e) => updateNodeData(node.id, { remark: e.target.value })}
                  className="min-h-[200px] resize-none"
                />
              </div>
            </TabsContent>
          </div>
        </Tabs>
      </div>
    </Card>
  );
}

function StartNodeConfig({ node, updateNodeData }: { node: { id: string; data: { input_vars?: InputVar[] } }; updateNodeData: (id: string, data: Partial<{ input_vars?: InputVar[] }>) => void }) {
  const vars = node.data.input_vars || [];

  const addVar = () => {
    updateNodeData(node.id, {
      input_vars: [...vars, { name: '', type: 'string', required: true, default_value: '' }],
    });
  };

  const updateVar = (idx: number, field: keyof InputVar, value: unknown) => {
    const newVars = [...vars];
    newVars[idx] = { ...newVars[idx], [field]: value };
    updateNodeData(node.id, { input_vars: newVars });
  };

  const removeVar = (idx: number) => {
    updateNodeData(node.id, {
      input_vars: vars.filter((_, i) => i !== idx),
    });
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <Label>输入变量</Label>
        <Button variant="outline" size="sm" onClick={addVar}>
          <Plus className="h-3 w-3 mr-1" />
          添加
        </Button>
      </div>
      <div className="space-y-2">
        {vars.map((v, idx) => (
          <div key={idx} className="p-3 rounded-lg border bg-muted/30 space-y-2">
            <div className="flex items-center gap-2">
              <Input
                placeholder="变量名"
                value={v.name}
                onChange={(e) => updateVar(idx, 'name', e.target.value)}
                className="flex-1 h-8 text-sm"
              />
              <select
                className="h-8 px-2 rounded-md border border-input bg-transparent text-sm"
                value={v.type}
                onChange={(e) => updateVar(idx, 'type', e.target.value)}
              >
                <option value="string">string</option>
                <option value="number">number</option>
                <option value="boolean">boolean</option>
                <option value="object">object</option>
              </select>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 text-red-400"
                onClick={() => removeVar(idx)}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
            <div className="flex items-center gap-3">
              <label className="flex items-center gap-1.5 text-xs">
                <input type="checkbox" checked={v.required} onChange={(e) => updateVar(idx, 'required', e.target.checked)} />
                必填
              </label>
              <Input
                placeholder="默认值"
                value={v.default_value || ''}
                onChange={(e) => updateVar(idx, 'default_value', e.target.value)}
                className="h-7 text-xs flex-1"
              />
            </div>
          </div>
        ))}
        {vars.length === 0 && (
          <div className="text-center py-4 text-sm text-muted-foreground">
          暂无变量，点击上方添加
          </div>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        变量引用方式: <code className="font-mono">{'{{node_id.field}}'}</code>
      </p>
    </div>
  );
}

function EndNodeConfig({ node, updateNodeData }: { node: { id: string; data: { output_expr?: string } }; updateNodeData: (id: string, data: Partial<{ output_expr?: string }>) => void }) {
  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <Label>输出表达式</Label>
        <Textarea
          placeholder="{{llm_1.output}}"
          value={node.data.output_expr || ''}
          onChange={(e) => updateNodeData(node.id, { output_expr: e.target.value })}
          className="min-h-[100px resize-none font-mono text-sm"
        />
      </div>
      <p className="text-xs text-muted-foreground">
        使用 {'{{node_id.field}}'} 语法引用其他节点的输出
      </p>
    </div>
  );
}

function LLMNodeConfig({ node, updateNodeData }: { node: { id: string; data: { model_alias?: string; skill_id?: string; prompt?: string; temperature?: number } }; updateNodeData: (id: string, data: Partial<{ model_alias?: string; skill_id?: string; prompt?: string; temperature?: number }>) => void }) {
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label>模型别名</Label>
        <Select
          value={node.data.model_alias || 'default-model'}
          onValueChange={(v) => updateNodeData(node.id, { model_alias: v })}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="default-model">default-model</SelectItem>
            <SelectItem value="fast-model">fast-model</SelectItem>
            <SelectItem value="coding-model">coding-model</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-2">
        <Label>关联技能</Label>
        <Select
          value={node.data.skill_id || ''}
          onValueChange={(v) => updateNodeData(node.id, { skill_id: v })}
        >
          <SelectTrigger>
            <SelectValue placeholder="选择技能（可选）" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="">无</SelectItem>
            <SelectItem value="skill-001">code-review</SelectItem>
            <SelectItem value="skill-002">data-analysis</SelectItem>
            <SelectItem value="skill-003">customer-service</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label>温度 (Temperature)</Label>
          <span className="text-sm font-mono">{node.data.temperature ?? 0.7}</span>
        </div>
        <Slider
          value={[(node.data.temperature ?? 0.7) * 100]}
          min={0}
          max={200}
          step={10}
          onValueChange={([v]) => updateNodeData(node.id, { temperature: v / 100 })}
        />
        <div className="flex justify-between text-xs text-muted-foreground">
          <span>精确</span>
          <span>创意</span>
        </div>
      </div>

      <div className="space-y-2">
        <Label>提示词</Label>
        <Textarea
          placeholder="你是一个有用的助手..."
          value={node.data.prompt || ''}
          onChange={(e) => updateNodeData(node.id, { prompt: e.target.value })}
          className="min-h-[120px] resize-none font-mono text-sm"
        />
        <p className="text-xs text-muted-foreground">
          支持变量引用: {'{{start_1.query}}'}、{'{{sys.query}}'}
        </p>
      </div>
    </div>
  );
}

function ToolNodeConfig({ node, updateNodeData }: { node: { id: string; data: { tool_id?: string; param_mapping?: Record<string, string> } }; updateNodeData: (id: string, data: Partial<{ tool_id?: string; param_mapping?: Record<string, string> }>) => void }) {
  const mapping = node.data.param_mapping || {};

  // 模拟工具参数
  const toolParams = [
    { name: 'query', type: 'string', required: true },
    { name: 'database', type: 'string', required: false },
  ];

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label>选择工具</Label>
        <Select
          value={node.data.tool_id || ''}
          onValueChange={(v) => updateNodeData(node.id, { tool_id: v })}
        >
          <SelectTrigger>
            <SelectValue placeholder="选择 MCP 工具" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="tool-001">database_query</SelectItem>
            <SelectItem value="tool-002">web_search</SelectItem>
            <SelectItem value="tool-003">file_read</SelectItem>
            <SelectItem value="tool-005">calculator</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {node.data.tool_id && (
        <div className="space-y-2">
          <Label>参数映射</Label>
          <div className="space-y-2">
            {toolParams.map((param) => (
            <div key={param.name} className="flex items-center gap-2">
              <span className="text-xs font-mono w-24 truncate" title={param.name}>
                {param.name}
              </span>
              <Badge variant="outline" className="text-xs h-6">
                {param.type}
              </Badge>
              <Input
                placeholder="{{node.field}}"
                value={mapping[param.name] || ''}
                onChange={(e) =>
                  updateNodeData(node.id, {
                    param_mapping: { ...mapping, [param.name]: e.target.value },
                  })
                }
                className="flex-1 h-8 text-xs font-mono"
              />
            </div>
          ))}
          </div>
          <p className="text-xs text-muted-foreground">
            使用 {'{{node_id.field}}'} 引用其他节点输出
          </p>
        </div>
      )}
    </div>
  );
}
