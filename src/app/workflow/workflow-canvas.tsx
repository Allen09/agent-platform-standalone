'use client';

import { useCallback, useRef, useState, useEffect } from 'react';
import ReactFlow, {
  Background,
  Controls,
  MiniMap,
  addEdge,
  applyNodeChanges,
  applyEdgeChanges,
  type Node,
  type Edge,
  type Connection,
  type NodeTypes,
  type NodeChange,
  type EdgeChange,
  BackgroundVariant,
  ReactFlowProvider,
  MarkerType,
} from 'reactflow';
import 'reactflow/dist/style.css';
import NodePalette from './node-palette';
import { ConfigPanel } from './config-panel';
import CustomNode from './custom-node';
import { useWorkflowStore } from './workflow-store';
import type { NodeData, NodeType } from '@/lib/types';
import {
  Play,
  Save,
  ZoomIn,
  ZoomOut,
  Maximize2,
  AlertTriangle,
  History,
  GitBranch,
  X,
  CheckCircle2,
  XCircle,
  Clock,
  RotateCcw,
  ThumbsUp,
  ThumbsDown,
  Edit3,
  GripVertical,
  Pause,
  Copy,
  Loader2,
  Eye,
  GitCompare,
  PackageOpen,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/components/ui/collapsible';

// 单个节点执行结果（可展开）
function NodeRunItem({ nr }: {
  nr: { node_id: string; node_type: string; status: string; duration_ms?: number; output?: unknown; input?: unknown; error?: string; iteration?: number };
}) {
  const statusIcon = nr.status === 'success' ? (
    <CheckCircle2 className="h-3 w-3 text-emerald-400" />
  ) : nr.status === 'failed' ? (
    <XCircle className="h-3 w-3 text-red-400" />
  ) : (
    <Clock className="h-3 w-3 text-amber-400 animate-pulse" />
  );
  const text = (v: unknown): string => {
    if (v === undefined || v === null) return '';
    if (typeof v === 'string') return v;
    return JSON.stringify(v, null, 2);
  };

  // 提取 Condition/Loop 的摘要信息
  const outObj = nr.output && typeof nr.output === 'object' ? (nr.output as Record<string, unknown>) : null;
  const takenBranch = outObj?.taken_branch as string | undefined;
  const iterations = outObj?.iterations as number | undefined;
  const exitedBy = outObj?.exited_by as string | undefined;

  return (
    <Collapsible className="border border-slate-700 rounded-md bg-slate-800/40">
      <CollapsibleTrigger className="w-full flex items-center gap-2 px-2 py-1.5 text-left hover:bg-slate-700/40 transition-colors">
        {statusIcon}
        <span className="text-[11px] font-medium text-slate-200">{nr.node_id}</span>
        <Badge variant="outline" className="text-[9px] h-4 font-mono text-slate-400 border-slate-600">{nr.node_type}</Badge>
        {typeof nr.iteration === 'number' && nr.iteration > 0 && (
          <Badge variant="outline" className="text-[9px] h-4 font-mono text-amber-400 border-amber-600/50">#{nr.iteration}</Badge>
        )}
        {takenBranch && (
          <Badge variant="outline" className="text-[9px] h-4 font-mono text-cyan-400 border-cyan-600/50">
            → {takenBranch}
          </Badge>
        )}
        {typeof iterations === 'number' && (
          <Badge variant="outline" className="text-[9px] h-4 font-mono text-lime-400 border-lime-600/50">
            {iterations} 次
          </Badge>
        )}
        {exitedBy && (
          <Badge variant="outline" className="text-[9px] h-4 font-mono text-slate-300 border-slate-600">
            {exitedBy}
          </Badge>
        )}
        <span className="ml-auto text-[10px] text-slate-500 font-mono">
          {nr.duration_ms !== undefined ? `${nr.duration_ms}ms` : '-'}
        </span>
        <GripVertical className="h-3 w-3 text-slate-600" />
      </CollapsibleTrigger>
      <CollapsibleContent className="px-2 pb-2 space-y-1.5">
        {nr.error && (
          <div className="text-[10px] text-red-300 font-mono bg-red-900/20 px-2 py-1 rounded break-words">
            {nr.error}
          </div>
        )}
        {nr.input !== undefined && (
          <div>
            <div className="text-[10px] text-slate-500 mb-0.5">输入</div>
            <pre className="bg-slate-950/80 rounded p-1.5 text-[10px] font-mono text-slate-300 overflow-x-auto whitespace-pre-wrap break-words">
              {text(nr.input)}
            </pre>
          </div>
        )}
        {nr.output !== undefined && (
          <div>
            <div className="text-[10px] text-slate-500 mb-0.5">输出</div>
            <pre className="bg-slate-950/80 rounded p-1.5 text-[10px] font-mono text-slate-300 overflow-x-auto whitespace-pre-wrap break-words">
              {text(nr.output)}
            </pre>
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

const nodeTypes: NodeTypes = {
  start: CustomNode,
  end: CustomNode,
  llm: CustomNode,
  tool: CustomNode,
  skill: CustomNode,
  condition: CustomNode,
  loop: CustomNode,
  human: CustomNode,
  code: CustomNode,
  subgraph: CustomNode,
  parallel: CustomNode,
  join: CustomNode,
};

function WorkflowCanvasInner() {
  const reactFlowWrapper = useRef<HTMLDivElement>(null);
  const [reactFlowInstance, setReactFlowInstance] = useState<any>(null);
  const {
    nodes: storeNodes,
    edges: storeEdges,
    setNodes: setStoreNodes,
    setEdges: setStoreEdges,
    selectedNodeId,
    setSelectedNodeId,
    executeWorkflow,
    resumeFromCheckpoint,
    validateGraph,
    validationErrors,
    executionLog,
    addLog,
    clearLogs,
    isRunning,
    isSuspended,
    checkpoints,
    saveVersion,
    versions,
    currentVersion,
    rollbackToVersion,
    versionPanelOpen,
    setVersionPanelOpen,
    draftStatus,
    saveDraft,
    viewVersion,
    viewingVersionId,
    diffFromId,
    diffToId,
    diffResult,
    setDiffPair,
    loadVersions,
    workflowName,
    executionHistory,
    replayExecution,
    resetNodeStatuses,
    runWorkflowRemote,
    saveWorkflowRemote,
    loadRunsRemote,
    runDetail,
    finalOutput,
    waitingHumanNodeId,
    waitingHumanPrompt,
    waitingHumanMode,
    waitingHumanModifySchema,
  } = useWorkflowStore();

  const [nodes, setNodes] = useState<Node<NodeData>[]>(storeNodes);
  const [edges, setEdges] = useState<Edge[]>(storeEdges);
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [versionSummary, setVersionSummary] = useState('');
  const [historyPanelOpen, setHistoryPanelOpen] = useState(false);
  const [approvalNote, setApprovalNote] = useState('');
  const [approvalModifications, setApprovalModifications] = useState<Record<string, string>>({});
  const [approvalLoading, setApprovalLoading] = useState(false);
  const [runDialogOpen, setRunDialogOpen] = useState(false);
  const [runInput, setRunInput] = useState('');

  // 同步 store 到本地
  useEffect(() => {
    setNodes(storeNodes);
  }, [storeNodes]);

  useEffect(() => {
    setEdges(storeEdges);
  }, [storeEdges]);

  // 本地变化同步到 store
  const onNodesChange = useCallback(
    (changes: NodeChange[]) => {
      const next = applyNodeChanges(changes, nodes);
      setNodes(next);
      setStoreNodes(next);
      if (!viewingVersionId) saveDraft(true);
    },
    [nodes, setStoreNodes, viewingVersionId, saveDraft]
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => {
      const next = applyEdgeChanges(changes, edges);
      setEdges(next);
      setStoreEdges(next);
      if (!viewingVersionId) saveDraft(true);
    },
    [edges, setStoreEdges, viewingVersionId, saveDraft]
  );

  const onConnect = useCallback(
    (params: Connection) => {
      const newEdge: Edge = {
        id: `e_${Date.now()}`,
        source: params.source || '',
        target: params.target || '',
        sourceHandle: params.sourceHandle || undefined,
        targetHandle: params.targetHandle || undefined,
        animated: true,
        style: { stroke: '#6366f1', strokeWidth: 2 },
        markerEnd: { type: MarkerType.ArrowClosed, color: '#6366f1' },
      };
      // 条件边样式
      if (params.sourceHandle === 'true') {
        newEdge.style = { stroke: '#10b981', strokeWidth: 2 };
        newEdge.markerEnd = { type: MarkerType.ArrowClosed, color: '#10b981' };
        newEdge.label = '是';
        newEdge.labelStyle = { fill: '#10b981', fontSize: 10 };
      } else if (params.sourceHandle === 'false') {
        newEdge.style = { stroke: '#ef4444', strokeWidth: 2 };
        newEdge.markerEnd = { type: MarkerType.ArrowClosed, color: '#ef4444' };
        newEdge.label = '否';
        newEdge.labelStyle = { fill: '#ef4444', fontSize: 10 };
      }
      const next = addEdge(newEdge, edges);
      setEdges(next);
      setStoreEdges(next);
    },
    [edges, setStoreEdges]
  );

  const onDragOver = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  }, []);

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      const type = event.dataTransfer.getData('application/reactflow') as NodeType;
      if (!type || !reactFlowWrapper.current || !reactFlowInstance) return;

      const position = reactFlowInstance.screenToFlowPosition({
        x: event.clientX,
        y: event.clientY,
      });

      const id = `${type}_${Date.now().toString(36)}`;
      const labelMap: Record<string, string> = {
        start: '开始', end: '结束', llm: 'LLM 节点', tool: '工具节点',
        skill: '技能节点', condition: '条件分支', loop: '循环控制',
        human: '人工审批', code: '代码节点', subgraph: '子图',
      };

      const newNode: Node<NodeData> = {
        id,
        type,
        position,
        data: { label: labelMap[type] || type, error_strategy: 'abort' },
      };

      const next = [...nodes, newNode];
      setNodes(next);
      setStoreNodes(next);
    },
    [reactFlowInstance, nodes, setStoreNodes]
  );

  const onNodeClick = useCallback((_: React.MouseEvent, node: Node) => {
    setSelectedNodeId(node.id);
  }, [setSelectedNodeId]);

  const onPaneClick = useCallback(() => {
    setSelectedNodeId(null);
  }, [setSelectedNodeId]);

  // 保存版本
  const handleSave = useCallback(() => {
    validateGraph();
    if (validationErrors.length > 0) {
      addLog(`保存失败：${validationErrors.length} 个错误`);
      return;
    }
    setSaveDialogOpen(true);
  }, [validateGraph, validationErrors, addLog]);

  const confirmSave = useCallback(async () => {
    const ok = await saveVersion(versionSummary || '更新工作流');
    setSaveDialogOpen(false);
    setVersionSummary('');
    if (ok) {
      addLog('版本保存成功');
    } else {
      addLog('版本保存失败');
    }
  }, [saveVersion, versionSummary, addLog]);

  // 执行 - 打开输入弹窗
  const handleExecute = useCallback(() => {
    setRunInput('你好，请介绍一下自己');
    setRunDialogOpen(true);
  }, []);

  const confirmRun = useCallback(async () => {
    setRunDialogOpen(false);
    clearLogs();
    resetNodeStatuses();
    await runWorkflowRemote({ query: runInput });
    // 刷新历史
    loadRunsRemote();
  }, [runWorkflowRemote, clearLogs, resetNodeStatuses, runInput, loadRunsRemote]);

  // 历史面板打开时刷新
  useEffect(() => {
    if (historyPanelOpen) {
      loadRunsRemote();
    }
  }, [historyPanelOpen, loadRunsRemote]);

  // 版本面板打开时刷新版本列表
  useEffect(() => {
    if (versionPanelOpen) {
      loadVersions();
    }
  }, [versionPanelOpen, loadVersions]);

  // 保存到服务端
  const handleSaveRemote = useCallback(async () => {
    await saveWorkflowRemote();
  }, [saveWorkflowRemote]);

  // 恢复执行（审批通过）
  const handleApprove = useCallback(async () => {
    const lastCp = checkpoints[checkpoints.length - 1];
    if (lastCp) {
      await resumeFromCheckpoint(lastCp.checkpoint_id, { note: approvalNote });
    }
  }, [checkpoints, resumeFromCheckpoint, approvalNote]);

  const handleReject = useCallback(() => {
    addLog('审批被拒绝，工作流终止');
    resetNodeStatuses();
  }, [addLog, resetNodeStatuses]);

  // 拖拽开始
  const handleDragStart = useCallback((event: React.DragEvent, nodeType: NodeType) => {
    event.dataTransfer.setData('application/reactflow', nodeType);
    event.dataTransfer.effectAllowed = 'move';
  }, []);

  return (
    <div className="flex flex-col h-full">
      {/* 顶部工具栏 */}
      <div className="h-12 border-b border-slate-800 bg-slate-900/80 backdrop-blur-sm flex items-center px-3 gap-2 flex-shrink-0">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-md bg-gradient-to-br from-violet-500 to-blue-500 flex items-center justify-center">
            <GitBranch className="h-4 w-4 text-white" />
          </div>
          <div>
            <div className="text-sm font-medium leading-tight flex items-center gap-2">
              {workflowName || '未命名工作流'}
              {viewingVersionId && (
                <Badge variant="outline" className="text-[9px] font-mono text-amber-400 border-amber-500/50 h-4 px-1">只读</Badge>
              )}
            </div>
            <div className="text-[10px] text-slate-500 font-mono flex items-center gap-1.5">
              {currentVersion > 0 ? `v${currentVersion}` : '未保存版本'}
              {draftStatus === 'saving' && <span className="text-blue-400">保存中...</span>}
              {draftStatus === 'saved' && <span className="text-emerald-400">草稿已保存</span>}
              {draftStatus === 'unsaved' && <span className="text-amber-400">未保存</span>}
            </div>
          </div>
        </div>

        <div className="flex-1" />

        {validationErrors.length > 0 && (
          <Badge variant="destructive" className="gap-1 h-6 text-[11px]">
            <AlertTriangle className="h-3 w-3" />
            {validationErrors.length} 个错误
          </Badge>
        )}

        <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setVersionPanelOpen(!versionPanelOpen)}>
          <History className="h-3.5 w-3.5 mr-1.5" />
          版本
        </Button>
        <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setHistoryPanelOpen(!historyPanelOpen)}>
          <Clock className="h-3.5 w-3.5 mr-1.5" />
          历史
        </Button>
        <Button variant="outline" size="sm" className="h-8 text-xs" onClick={handleSaveRemote}>
          <Save className="h-3.5 w-3.5 mr-1.5" />
          保存
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="h-8 text-xs text-violet-300 border-violet-500/40 hover:bg-violet-500/10"
          onClick={() => {
            location.href = "/marketplace?kind=workflow_template&publish=1";
          }}
        >
          <PackageOpen className="h-3.5 w-3.5 mr-1.5" />
          发布为模板
        </Button>
        {isRunning ? (
          <Button size="sm" className="h-8 text-xs bg-amber-600 hover:bg-amber-700" disabled>
            <Pause className="h-3.5 w-3.5 mr-1.5 animate-pulse" />
            执行中...
          </Button>
        ) : isSuspended ? (
          <Button size="sm" className="h-8 text-xs bg-amber-600 hover:bg-amber-700" onClick={handleApprove}>
            <ThumbsUp className="h-3.5 w-3.5 mr-1.5" />
            审批恢复
          </Button>
        ) : (
          <Button size="sm" className="h-8 text-xs bg-emerald-600 hover:bg-emerald-700" onClick={handleExecute}>
            <Play className="h-3.5 w-3.5 mr-1.5" />
            执行
          </Button>
        )}

        <Separator orientation="vertical" className="h-5 mx-0.5" />

        <div className="flex items-center gap-0.5">
          <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => reactFlowInstance?.zoomIn()}>
            <ZoomIn className="h-4 w-4" />
          </Button>
          <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => reactFlowInstance?.zoomOut()}>
            <ZoomOut className="h-4 w-4" />
          </Button>
          <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => reactFlowInstance?.fitView()}>
            <Maximize2 className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* 主体三栏布局 */}
      <div className="flex-1 flex overflow-hidden">
        {/* 左侧节点库 */}
        <NodePalette onDragStart={handleDragStart} />

        {/* 中间画布 + 底部日志 */}
        <div className="flex-1 flex flex-col relative">
          <div ref={reactFlowWrapper} className="flex-1 relative">
            <ReactFlow
              nodes={nodes}
              edges={edges}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onConnect={onConnect}
              onInit={setReactFlowInstance}
              onDrop={onDrop}
              onDragOver={onDragOver}
              onNodeClick={onNodeClick}
              onPaneClick={onPaneClick}
              nodeTypes={nodeTypes}
              fitView
              attributionPosition="bottom-right"
              proOptions={{ hideAttribution: true }}
              defaultEdgeOptions={{
                animated: true,
                style: { stroke: '#6366f1', strokeWidth: 2 },
                markerEnd: { type: MarkerType.ArrowClosed, color: '#6366f1' },
              }}
            >
              <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="#334155" />
              <Controls className="!bg-slate-800 !border-slate-700 !rounded-lg" position="bottom-right" />
              <MiniMap
                className="!bg-slate-800 !border-slate-700 !rounded-lg"
                position="bottom-left"
                nodeColor={(node) => {
                  switch (node.type) {
                    case 'start': return '#10b981';
                    case 'end': return '#f43f5e';
                    case 'llm': return '#8b5cf6';
                    case 'tool': return '#f59e0b';
                    case 'skill': return '#a855f7';
                    case 'condition': return '#06b6d4';
                    case 'loop': return '#84cc16';
                    case 'human': return '#f97316';
                    case 'code': return '#6366f1';
                    case 'subgraph': return '#64748b';
                    default: return '#64748b';
                  }
                }}
                maskColor="rgba(15, 23, 42, 0.8)"
              />
            </ReactFlow>

            {/* 版本面板浮层 */}
            {versionPanelOpen && (
              <div className="absolute top-2 right-2 w-80 max-h-[70vh] bg-slate-900/95 border border-slate-700 rounded-lg shadow-xl backdrop-blur-sm z-10 overflow-hidden flex flex-col">
                <div className="flex items-center justify-between px-3 py-2 border-b border-slate-800">
                  <span className="text-sm font-medium">版本历史</span>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 text-[10px]"
                      onClick={() => {
                        setDiffPair(null, null);
                        setSaveDialogOpen(true);
                      }}
                    >
                      <Save className="h-3 w-3 mr-1" />保存
                    </Button>
                    <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => setVersionPanelOpen(false)}>
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
                {diffFromId && diffToId && (
                  <div className="px-3 py-2 border-b border-slate-800 bg-slate-800/50 text-xs">
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-slate-400">对比 v{versions.find(v=>v.id===diffFromId)?.version || '-'} → v{versions.find(v=>v.id===diffToId)?.version || '-'}</span>
                      <Button variant="ghost" size="sm" className="h-5 text-[10px]" onClick={() => setDiffPair(null, null)}>关闭</Button>
                    </div>
                    {diffResult && (
                      <div className="space-y-1 font-mono text-[10px]">
                        {diffResult.nodes_added.length > 0 && (
                          <div className="text-emerald-400">+ 新增节点 {diffResult.nodes_added.length} 个 ({diffResult.nodes_added.map(n => n.id).join(', ')})</div>
                        )}
                        {diffResult.nodes_removed.length > 0 && (
                          <div className="text-red-400">- 删除节点 {diffResult.nodes_removed.length} 个 ({diffResult.nodes_removed.map(n => n.id).join(', ')})</div>
                        )}
                        {diffResult.nodes_modified.length > 0 && (
                          <div className="text-amber-400">~ 修改节点 {diffResult.nodes_modified.length} 个 ({diffResult.nodes_modified.map(n => n.id).join(', ')})</div>
                        )}
                        {diffResult.edges_added.length > 0 && (
                          <div className="text-emerald-400">+ 新增连线 {diffResult.edges_added.length} 条</div>
                        )}
                        {diffResult.edges_removed.length > 0 && (
                          <div className="text-red-400">- 删除连线 {diffResult.edges_removed.length} 条</div>
                        )}
                      </div>
                    )}
                    {!diffResult && (
                      <div className="text-slate-500 text-[10px]">对比中...</div>
                    )}
                  </div>
                )}
                {viewingVersionId && (
                  <div className="px-3 py-2 border-b border-slate-800 bg-amber-950/30 text-xs flex items-center justify-between">
                    <span className="text-amber-300">正在查看历史版本（只读）</span>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-6 text-[10px] border-amber-500/40 text-amber-300"
                      onClick={() => viewVersion(null)}
                    >
                      返回编辑
                    </Button>
                  </div>
                )}
                <div className="flex-1 overflow-y-auto">
                  {versions.length === 0 ? (
                    <div className="p-4 text-center text-xs text-slate-500">暂无版本记录，点击"保存"创建第一个版本</div>
                  ) : (
                    <div className="divide-y divide-slate-800">
                      {versions.map((v) => {
                        const isCurrent = v.version === currentVersion;
                        const isSelected = viewingVersionId === v.id;
                        const isFrom = diffFromId === v.id;
                        const isTo = diffToId === v.id;
                        return (
                          <div
                            key={v.id}
                            className={`p-3 hover:bg-slate-800/50 ${isSelected ? 'bg-blue-900/20' : ''} ${isFrom || isTo ? 'bg-violet-900/20' : ''}`}
                          >
                            <div className="flex items-center justify-between">
                              <div className="flex items-center gap-2">
                                <Badge variant="outline" className={`text-[10px] font-mono ${isCurrent ? 'border-emerald-500/50 text-emerald-400' : ''}`}>
                                  v{v.version}
                                </Badge>
                                {isCurrent && <span className="text-[9px] text-emerald-400">当前</span>}
                              </div>
                              <div className="flex items-center gap-0.5">
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-6 w-6"
                                  onClick={() => viewVersion(isSelected ? null : v.id)}
                                  title={isSelected ? '关闭预览' : '查看此版本'}
                                >
                                  <Eye className="h-3 w-3" />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-6 w-6"
                                  onClick={() => {
                                    if (!diffFromId) { setDiffPair(v.id, null); return; }
                                    if (!diffToId && diffFromId !== v.id) { setDiffPair(diffFromId, v.id); return; }
                                    setDiffPair(v.id, null);
                                  }}
                                  title="选择对比"
                                >
                                  <GitCompare className="h-3 w-3" />
                                </Button>
                                {!isCurrent && (
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-6 w-6"
                                    onClick={() => rollbackToVersion(v.id, '回滚到此版本')}
                                    title="回滚到此版本"
                                  >
                                    <RotateCcw className="h-3 w-3" />
                                  </Button>
                                )}
                              </div>
                            </div>
                            <p className="text-xs text-slate-300 mt-1.5 line-clamp-2">{v.change_summary}</p>
                            <p className="text-[10px] text-slate-500 mt-1 font-mono">
                              {new Date(v.created_at).toLocaleString('zh-CN')}
                            </p>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* 历史面板浮层 */}
            {historyPanelOpen && (
              <div className="absolute top-2 right-2 w-80 max-h-96 bg-slate-900/95 border border-slate-700 rounded-lg shadow-xl backdrop-blur-sm z-10 overflow-hidden flex flex-col">
                <div className="flex items-center justify-between px-3 py-2 border-b border-slate-800">
                  <span className="text-sm font-medium">执行历史</span>
                  <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => setHistoryPanelOpen(false)}>
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
                <div className="flex-1 overflow-y-auto">
                  {executionHistory.length === 0 ? (
                    <div className="p-4 text-center text-xs text-slate-500">暂无执行记录</div>
                  ) : (
                    <div className="divide-y divide-slate-800">
                      {executionHistory.map((r) => (
                        <div key={r.execution_id} className="p-3 hover:bg-slate-800/50">
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-mono truncate max-w-[60%]">{r.execution_id}</span>
                            <Badge className={
                              r.status === 'success' ? 'bg-emerald-500/20 text-emerald-400 text-[10px]' :
                              r.status === 'failed' ? 'bg-red-500/20 text-red-400 text-[10px]' :
                              'bg-blue-500/20 text-blue-400 text-[10px]'
                            }>
                              {r.status === 'success' ? '成功' : r.status === 'failed' ? '失败' : '运行中'}
                            </Badge>
                          </div>
                          <div className="flex items-center gap-3 mt-1.5 text-[10px] text-slate-500">
                            <span>v{r.workflow_version}</span>
                            <span>{r.duration_ms}ms</span>
                          </div>
                          <p className="text-[10px] text-slate-500 mt-1 font-mono">{r.started_at}</p>
                          <div className="flex gap-2 mt-2">
                            <Button variant="outline" size="sm" className="h-6 text-[10px] flex-1" onClick={() => { replayExecution(r.execution_id); setHistoryPanelOpen(false); }}>
                              <RotateCcw className="h-3 w-3 mr-1" />重放
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* 底部面板：执行结果 + 执行日志 */}
          <div className="h-44 border-t border-slate-800 bg-slate-900/80 flex-shrink-0 flex flex-col">
            <div className="h-7 px-2 flex items-center justify-between border-b border-slate-800 bg-slate-800/30">
              <Tabs defaultValue="result" className="w-full" onValueChange={() => {}}>
                <TabsList className="h-6 bg-slate-800/60 gap-1 p-0.5">
                  <TabsTrigger value="result" className="h-5 text-[11px] data-[state=active]:bg-slate-700">执行结果</TabsTrigger>
                  <TabsTrigger value="log" className="h-5 text-[11px] data-[state=active]:bg-slate-700">
                    执行日志
                    <Badge variant="outline" className="ml-1 text-[9px] h-3 font-mono border-slate-600 text-slate-400">{executionLog.length}</Badge>
                  </TabsTrigger>
                </TabsList>
                <TabsContent value="result" className="mt-1 p-0 h-[calc(100%-28px)]">
                  {!runDetail ? (
                    <div className="h-full flex flex-col items-center justify-center text-slate-500 text-xs gap-1">
                      <Play className="h-4 w-4 text-slate-600" />
                      点击「运行」按钮查看执行结果
                    </div>
                  ) : (
                    <div className="h-full flex flex-col px-3 py-2 gap-2 overflow-y-auto">
                      {/* 整体状态 */}
                      <div className="flex items-center gap-3">
                        {runDetail.status === 'success' ? (
                          <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                        ) : runDetail.status === 'failed' ? (
                          <XCircle className="h-4 w-4 text-red-400" />
                        ) : runDetail.status === 'waiting_human' ? (
                          <Clock className="h-4 w-4 text-amber-400 animate-pulse" />
                        ) : (
                          <Loader2 className="h-4 w-4 text-blue-400 animate-spin" />
                        )}
                        <span className={`text-sm font-medium ${
                          runDetail.status === 'success' ? 'text-emerald-300' :
                          runDetail.status === 'failed' ? 'text-red-300' :
                          runDetail.status === 'waiting_human' ? 'text-amber-300' :
                          'text-blue-300'
                        }`}>
                          {runDetail.status === 'success' ? '执行成功' :
                           runDetail.status === 'failed' ? '执行失败' :
                           runDetail.status === 'waiting_human' ? '等待人工审批' :
                           runDetail.status === 'running' ? '执行中' : runDetail.status}
                        </span>
                        <Badge variant="outline" className="text-[10px] h-4 font-mono ml-auto text-slate-400 border-slate-700">
                          总耗时 {runDetail.duration_ms ?? 0}ms
                        </Badge>
                      </div>

                      {/* 错误信息 */}
                      {runDetail.status === 'failed' && (runDetail as { error_message?: string }).error_message && (
                        <div className="bg-red-900/20 border border-red-800/50 rounded-md px-3 py-2 text-xs text-red-300 font-mono break-words">
                          {runDetail.error_message}
                        </div>
                      )}

                      {/* 人工审批卡 */}
                      {(runDetail.status === 'waiting_human' || waitingHumanNodeId) && (() => {
                        const nodeId = waitingHumanNodeId || (runDetail as { waiting_node_id?: string }).waiting_node_id;
                        const humanNode = (runDetail.node_runs || []).find(
                          (nr: any) => nr.node_id === nodeId && nr.status === 'waiting_human',
                        );
                        const input = (humanNode?.input || {}) as Record<string, unknown>;
                        const approvalMode = waitingHumanMode || (input.approval_mode as string) || 'approve_reject';
                        const modifySchema = waitingHumanModifySchema.length > 0
                          ? waitingHumanModifySchema
                          : ((input.modify_schema as string[]) || []);
                        const prompt = waitingHumanPrompt || (input.approval_prompt as string) || '';

                        const handleApprove = async (decision: 'approved' | 'rejected') => {
                          if (!nodeId) return;
                          setApprovalLoading(true);
                          try {
                            const mods: Record<string, unknown> = {};
                            if (decision === 'approved' && approvalMode === 'approve_modify') {
                              for (const [k, v] of Object.entries(approvalModifications)) {
                                const num = Number(v);
                                mods[k] = v !== '' && !isNaN(num) ? num : v;
                              }
                            }
                            const res = await fetch(
                              `/api/v1/workflows/runs/${runDetail.run_id}/approve`,
                              {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                  node_id: nodeId,
                                  decision,
                                  comment: approvalNote,
                                  modifications: decision === 'approved' ? mods : {},
                                }),
                              },
                            );
                            const data = await res.json();
                            if (data.code !== 0) {
                              alert(data.msg || '操作失败');
                            }
                            setApprovalNote('');
                            setApprovalModifications({});
                          } catch (e) {
                            alert('网络错误');
                          } finally {
                            setApprovalLoading(false);
                          }
                        };

                        return (
                          <div className="border border-amber-700/50 bg-amber-900/10 rounded-lg p-3 space-y-3">
                            <div className="flex items-center gap-2">
                              <Clock className="h-4 w-4 text-amber-400" />
                              <span className="text-sm font-medium text-amber-300">人工审批</span>
                              <Badge variant="outline" className="text-[10px] h-4 ml-auto text-amber-400 border-amber-700/50 bg-amber-900/20">
                                {approvalMode === 'approve_modify' ? '可修改' : '批准/拒绝'}
                              </Badge>
                            </div>
                            <div className="bg-slate-950/50 border border-slate-700/50 rounded-md p-3 text-sm text-slate-200 whitespace-pre-wrap">
                              {prompt || '请审批此操作'}
                            </div>

                            {approvalMode === 'approve_modify' && modifySchema.length > 0 && (
                              <div className="space-y-2">
                                <div className="text-[11px] text-slate-400">可修改变量</div>
                                {modifySchema.map((key: string) => (
                                  <div key={key} className="flex items-center gap-2">
                                    <span className="text-[11px] font-mono text-slate-300 w-24 truncate">{key}</span>
                                    <Input
                                      type="text"
                                      value={approvalModifications[key] ?? ''}
                                      onChange={(e) =>
                                        setApprovalModifications((prev) => ({ ...prev, [key]: e.target.value }))
                                      }
                                      placeholder="留空则不修改"
                                      className="h-7 text-xs bg-slate-800 border-slate-700 flex-1"
                                    />
                                  </div>
                                ))}
                              </div>
                            )}

                            <div>
                              <div className="text-[11px] text-slate-400 mb-1">备注（可选）</div>
                              <Textarea
                                value={approvalNote}
                                onChange={(e) => setApprovalNote(e.target.value)}
                                placeholder="填写审批意见..."
                                className="h-16 text-xs bg-slate-800 border-slate-700 resize-none"
                              />
                            </div>

                            <div className="flex gap-2">
                              <Button
                                size="sm"
                                className="flex-1 h-8 text-xs bg-emerald-600 hover:bg-emerald-500"
                                disabled={approvalLoading}
                                onClick={() => handleApprove('approved')}
                              >
                                <ThumbsUp className="h-3.5 w-3.5 mr-1.5" />
                                批准
                              </Button>
                              <Button
                                size="sm"
                                variant="destructive"
                                className="flex-1 h-8 text-xs"
                                disabled={approvalLoading}
                                onClick={() => handleApprove('rejected')}
                              >
                                <ThumbsDown className="h-3.5 w-3.5 mr-1.5" />
                                拒绝
                              </Button>
                            </div>
                          </div>
                        );
                      })()}

                      {/* 最终输出 */}
                      <div>
                        <div className="text-[11px] text-slate-400 mb-1 flex items-center justify-between">
                          <span>最终输出</span>
                          {finalOutput !== undefined && finalOutput !== null && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-4 text-[10px] text-slate-400 hover:text-slate-200 px-1"
                              onClick={() => navigator.clipboard?.writeText(String(finalOutput))}
                            >
                              <Copy className="h-3 w-3 mr-1" />复制
                            </Button>
                          )}
                        </div>
                        <div className="bg-slate-950 border border-slate-700 rounded-md p-2 font-mono text-[11px] text-slate-200 max-h-24 overflow-y-auto whitespace-pre-wrap break-words">
                          {finalOutput === undefined || finalOutput === null ? (
                            <span className="text-slate-600">暂无输出</span>
                          ) : typeof finalOutput === 'string' ? (
                            finalOutput
                          ) : (
                            JSON.stringify(finalOutput, null, 2)
                          )}
                        </div>
                      </div>

                      {/* 节点列表 */}
                      <div className="mt-1">
                        <div className="text-[11px] text-slate-400 mb-1">节点执行顺序</div>
                        <div className="space-y-1">
                          {(runDetail.node_runs || []).map((nr: { node_id: string; node_type: string; status: string; duration_ms?: number; output?: unknown; input?: unknown; error?: string }) => (
                            <NodeRunItem key={nr.node_id} nr={nr} />
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </TabsContent>
                <TabsContent value="log" className="mt-1 p-0 h-[calc(100%-28px)]">
                  <div className="h-full overflow-y-auto p-2 font-mono text-[11px] space-y-0.5 leading-relaxed">
                    {executionLog.length === 0 ? (
                      <p className="text-slate-600">点击「运行」按钮运行工作流...</p>
                    ) : (
                      executionLog.map((log, i) => (
                        <p key={i} className={
                          log.includes('失败') || log.includes('错误') ? 'text-red-400' :
                          log.includes('成功') ? 'text-emerald-400' :
                          log.includes('审批') || log.includes('暂停') ? 'text-amber-400' :
                          'text-slate-400'
                        }>{log}</p>
                      ))
                    )}
                  </div>
                </TabsContent>
              </Tabs>
              <Button variant="ghost" size="sm" className="h-5 text-[10px] ml-2" onClick={clearLogs}>清空</Button>
            </div>
          </div>
        </div>

        {/* 右侧配置面板 */}
        <ConfigPanel />
      </div>

      {/* 运行输入对话框 */}
      <Dialog open={runDialogOpen} onOpenChange={setRunDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>运行工作流</DialogTitle>
            <DialogDescription>
              输入初始参数，将作为 Start 节点的输入传递给工作流。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div>
              <Label className="text-xs">query (输入文本)</Label>
              <Textarea
                value={runInput}
                onChange={(e) => setRunInput(e.target.value)}
                className="mt-1 h-28 text-sm resize-none font-mono"
                placeholder="输入你想发送给工作流的文本..."
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setRunDialogOpen(false)}>取消</Button>
            <Button size="sm" onClick={confirmRun} disabled={isRunning} className="bg-emerald-600 hover:bg-emerald-700">
              {isRunning ? '运行中...' : '开始运行'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 保存版本对话框 */}
      <Dialog open={saveDialogOpen} onOpenChange={setSaveDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>保存版本</DialogTitle>
            <DialogDescription>
              填写变更摘要，保存当前工作流为新版本。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div>
              <Label className="text-xs">新版本号</Label>
              <div className="mt-1 text-sm font-mono text-slate-300">
                v{currentVersion || '-'} → v{currentVersion + 1}
              </div>
            </div>
            <div>
              <Label className="text-xs">变更摘要</Label>
              <Textarea
                value={versionSummary}
                onChange={(e) => setVersionSummary(e.target.value)}
                className="mt-1 h-24 text-sm resize-none"
                placeholder="描述本次变更内容..."
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setSaveDialogOpen(false)}>取消</Button>
            <Button size="sm" onClick={confirmSave}>保存版本</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 人工审批对话框 */}
      {isSuspended && checkpoints.length > 0 && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50">
          <div className="w-[480px] bg-slate-900 border border-amber-500/50 rounded-xl shadow-2xl shadow-amber-500/20 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 bg-amber-500/5">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-amber-500/20 flex items-center justify-center">
                  <Pause className="h-5 w-5 text-amber-400 animate-pulse" />
                </div>
                <div>
                  <h3 className="font-semibold text-amber-200">人工审批</h3>
                  <p className="text-xs text-amber-300/70">工作流已暂停，等待人工确认</p>
                </div>
              </div>
            </div>
            <div className="p-5 space-y-4">
              <div className="p-3 bg-slate-800/50 rounded-lg border border-slate-700">
                <p className="text-xs text-slate-400 mb-1">审批消息</p>
                <p className="text-sm text-slate-200">请确认是否继续执行工作流？当前节点需要人工干预。</p>
              </div>
              <div>
                <Label className="text-xs text-slate-400">审批意见（可选）</Label>
                <Textarea
                  value={approvalNote}
                  onChange={(e) => setApprovalNote(e.target.value)}
                  className="mt-1 h-20 text-sm resize-none bg-slate-800 border-slate-700"
                  placeholder="输入审批意见..."
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Button
                  variant="outline"
                  className="border-red-500/50 text-red-400 hover:bg-red-500/10 hover:text-red-300"
                  onClick={handleReject}
                >
                  <ThumbsDown className="h-4 w-4 mr-2" /> 拒绝
                </Button>
                <Button
                  className="bg-emerald-600 hover:bg-emerald-700"
                  onClick={handleApprove}
                >
                  <ThumbsUp className="h-4 w-4 mr-2" /> 批准
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function WorkflowCanvas() {
  return (
    <ReactFlowProvider>
      <WorkflowCanvasInner />
    </ReactFlowProvider>
  );
}
