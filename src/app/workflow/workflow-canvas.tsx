'use client';

import { useCallback, useRef, useState, useEffect } from 'react';
import ReactFlow, {
  Background,
  Controls,
  MiniMap,
  useNodesState,
  useEdgesState,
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
} from 'reactflow';
import 'reactflow/dist/style.css';
import { NodePalette } from './node-palette';
import { ConfigPanel } from './config-panel';
import CustomNode from './custom-node';
import { useWorkflowStore } from './workflow-store';
import type { NodeData, NodeType } from '@/lib/types';
import {
  Play,
  Save,
  CheckCircle2,
  ZoomIn,
  ZoomOut,
  Maximize2,
  AlertTriangle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { Badge } from '@/components/ui/badge';

const nodeTypes: NodeTypes = {
  start: CustomNode,
  end: CustomNode,
  llm: CustomNode,
  tool: CustomNode,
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
    validateGraph,
    validationErrors,
  } = useWorkflowStore();

  const [nodes, setNodes] = useNodesState(storeNodes);
  const [edges, setEdges] = useEdgesState(storeEdges);
  const [executionLog, setExecutionLog] = useState<string[]>([]);

  // 同步 store 到本地
  useEffect(() => {
    setNodes(storeNodes);
  }, [storeNodes, setNodes]);

  useEffect(() => {
    setEdges(storeEdges);
  }, [storeEdges, setEdges]);

  // 本地变化同步到 store
  const onNodesChange = useCallback(
    (changes: NodeChange[]) => {
      const next = applyNodeChanges(changes, nodes);
      setNodes(next);
      setStoreNodes(next);
    },
    [nodes, setNodes, setStoreNodes]
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => {
      const next = applyEdgeChanges(changes, edges);
      setEdges(next);
      setStoreEdges(next);
    },
    [edges, setEdges, setStoreEdges]
  );

  const onConnect = useCallback(
    (params: Connection) => {
      const next = addEdge({ ...params, animated: true, style: { stroke: '#6366f1', strokeWidth: 2 } }, edges);
      setEdges(next);
      setStoreEdges(next);
    },
    [edges, setEdges, setStoreEdges]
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
      const newNode: Node<NodeData> = {
        id,
        type,
        position,
        data: {
          label: `${type === 'start' ? '开始' : type === 'end' ? '结束' : type === 'llm' ? 'LLM 节点' : '工具节点'}`,
        },
      };

      const next = [...nodes, newNode];
      setNodes(next);
      setStoreNodes(next);
    },
    [reactFlowInstance, nodes, setNodes, setStoreNodes]
  );

  const onNodeClick = useCallback((_: React.MouseEvent, node: Node) => {
    setSelectedNodeId(node.id);
  }, [setSelectedNodeId]);

  const onPaneClick = useCallback(() => {
    setSelectedNodeId(null);
  }, [setSelectedNodeId]);

  const handleSave = useCallback(() => {
    validateGraph();
    if (validationErrors.length === 0) {
      alert('工作流保存成功！');
    } else {
      alert(`保存失败：${validationErrors.length} 个错误`);
    }
  }, [validateGraph, validationErrors]);

  const handleExecute = useCallback(async () => {
    setExecutionLog([]);
    const logs: string[] = [];
    const addLog = (msg: string) => {
      const time = new Date().toLocaleTimeString();
      logs.push(`[${time}] ${msg}`);
      setExecutionLog([...logs]);
    };

    addLog('开始执行工作流...');
    const success = await executeWorkflow(addLog);
    if (success) {
      addLog('执行完成！');
    }
  }, [executeWorkflow]);

  return (
    <div className="flex flex-col h-full">
      {/* 顶部工具栏 */}
      <div className="h-14 border-b bg-background flex items-center px-4 gap-3 flex-shrink-0">
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="h-6">
            v1.0.0
          </Badge>
          <span className="font-medium">示例工作流</span>
        </div>

        <div className="flex-1" />

        {validationErrors.length > 0 && (
          <Badge variant="destructive" className="gap-1.5">
            <AlertTriangle className="h-3 w-3" />
            {validationErrors.length} 个错误
          </Badge>
        )}

        <Button variant="outline" size="sm" onClick={handleSave}>
          <Save className="h-4 w-4 mr-1.5" />
          保存
        </Button>
        <Button size="sm" onClick={handleExecute}>
          <Play className="h-4 w-4 mr-1.5" />
          执行
        </Button>

        <Separator orientation="vertical" className="h-6 mx-1" />

        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => reactFlowInstance?.zoomIn()}
          >
            <ZoomIn className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => reactFlowInstance?.zoomOut()}
          >
            <ZoomOut className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => reactFlowInstance?.fitView()}
          >
            <Maximize2 className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* 主体三栏布局 */}
      <div className="flex-1 flex overflow-hidden">
        {/* 左侧节点库 */}
        <div className="w-64 flex-shrink-0">
          <NodePalette />
        </div>

        {/* 中间画布 */}
        <div className="flex-1 flex flex-col">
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
              }}
            >
              <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="#334155" />
              <Controls
                className="!bg-slate-800 !border-slate-700"
                position="bottom-right"
              />
              <MiniMap
                className="!bg-slate-800 !border-slate-700"
                position="bottom-left"
                nodeColor={(node) => {
                  switch (node.type) {
                    case 'start': return '#10b981';
                    case 'end': return '#f43f5e';
                    case 'llm': return '#8b5cf6';
                    case 'tool': return '#f59e0b';
                    default: return '#64748b';
                  }
                }}
                maskColor="rgba(15, 23, 42, 0.8)"
              />
            </ReactFlow>
          </div>

          {/* 底部执行日志 */}
          <div className="h-36 border-t bg-slate-900/50 flex-shrink-0 flex flex-col">
            <div className="h-7 px-3 flex items-center border-b bg-muted/30">
              <span className="text-xs font-medium text-muted-foreground">执行日志</span>
            </div>
            <div className="flex-1 overflow-y-auto p-2 font-mono text-xs space-y-0.5">
              {executionLog.length === 0 ? (
                <p className="text-muted-foreground/50">点击「执行」按钮运行工作流...</p>
              ) : (
                executionLog.map((log, i) => (
                  <p key={i} className="text-muted-foreground">{log}</p>
                ))
              )}
            </div>
          </div>
        </div>

        {/* 右侧配置面板 */}
        <div className="w-80 flex-shrink-0">
          <ConfigPanel />
        </div>
      </div>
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
