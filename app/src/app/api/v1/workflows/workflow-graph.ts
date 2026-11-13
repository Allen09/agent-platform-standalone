// 工作流图：纯类型定义 + 纯校验函数（无 IO，可独立单测）
// 从 engine.ts 拆出，便于在不引入执行引擎依赖的情况下做结构校验。

export interface GraphNode {
  id: string;
  type: string;
  position?: { x: number; y: number };
  data: {
    label?: string;
    type?: string;
    // start
    input_vars?: Array<{ name: string; type: string; required?: boolean; default_value?: unknown }>;
    // llm
    model_alias?: string;
    prompt?: string;
    temperature?: number;
    // tool
    tool_id?: string;
    param_mapping?: Record<string, string>;
    // end
    output_expr?: string;
    // condition
    condition_type?: 'if_else' | 'switch';
    condition_expression?: string;
    condition_variable?: string;
    switch_key?: string;
    cases?: Array<{ id: string; value: string; label?: string }>;
    switch_cases?: Array<{ id: string; value: string; label?: string }>;
    // loop
    loop_type?: 'count' | 'condition';
    loop_count?: number;
    loop_condition?: string;
    max_iterations?: number;
    // 通用
    error_strategy?: string;
    error_retry_count?: number;
    error_retry_interval?: number;
    [key: string]: unknown;
  };
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/** parallel 节点的分支规格 */
export interface BranchSpec {
  id: string; // branch handle id
  index: number;
  headId: string;
  endId?: string;
}

/**
 * 校验工作流图结构，返回错误信息列表（空数组表示合法）。
 * 纯函数：不执行任何 IO，不修改输入。
 */
export function validateGraph(
  graph: GraphData,
  opts: {
    currentWorkflowId?: string;
    knownWorkflowIds?: Set<string>;
    knownAgentIds?: Set<string>;
    knownMechanismModelIds?: Set<string>;
    knownHybridModelIds?: Set<string>;
    /** 数据源 id → 是否启用；null/undefined 表示跳过存在性校验（如查询失败） */
    knownDataSourceEnabled?: Map<string, boolean>;
  } = {},
): string[] {
  const currentWorkflowId = opts.currentWorkflowId ?? '';
  const knownWorkflowIds = opts.knownWorkflowIds ?? new Set<string>();
  const knownAgentIds = opts.knownAgentIds ?? new Set<string>();
  const knownMechanismModelIds = opts.knownMechanismModelIds ?? new Set<string>();
  const knownHybridModelIds = opts.knownHybridModelIds ?? new Set<string>();
  const knownDataSourceEnabled = opts.knownDataSourceEnabled;
  const { nodes, edges } = graph;
  const errors: string[] = [];

  if (nodes.length === 0) {
    return ['画布为空，请添加节点'];
  }

  const nodeMap = new Map<string, GraphNode>();
  const nodeIds = new Set<string>();
  for (const n of nodes) {
    if (nodeIds.has(n.id)) {
      errors.push(`节点 ID 重复：${n.id}`);
    }
    nodeIds.add(n.id);
    nodeMap.set(n.id, n);
  }

  // 边引用检查
  for (const e of edges) {
    if (!nodeMap.has(e.source)) {
      errors.push(`边 ${e.id} 的源节点 ${e.source} 不存在`);
    }
    if (!nodeMap.has(e.target)) {
      errors.push(`边 ${e.id} 的目标节点 ${e.target} 不存在`);
    }
  }

  // Start / End 节点统计
  const startNodes = nodes.filter((n) => n.type === 'start');
  const endNodes = nodes.filter((n) => n.type === 'end');

  if (startNodes.length === 0) errors.push('缺少 Start 节点');
  if (startNodes.length > 1) errors.push(`有 ${startNodes.length} 个 Start 节点，只允许 1 个`);
  if (endNodes.length === 0) errors.push('至少需要 1 个 End 节点');

  // 统计入度/出度
  const inCount: Record<string, number> = {};
  const outCount: Record<string, number> = {};
  for (const n of nodes) {
    inCount[n.id] = 0;
    outCount[n.id] = 0;
  }
  for (const e of edges) {
    if (nodeMap.has(e.source) && nodeMap.has(e.target)) {
      outCount[e.source] = (outCount[e.source] || 0) + 1;
      inCount[e.target] = (inCount[e.target] || 0) + 1;
    }
  }

  // 分支校验：不同节点类型允许不同数量的出边/入边
  for (const node of nodes) {
    const type = node.type;
    const out = outCount[node.id] || 0;
    const inc = inCount[node.id] || 0;

    if (type === 'start') {
      if (out === 0) errors.push(`Start 节点「${node.data.label || node.id}」没有出边`);
      if (out > 1) errors.push(`Start 节点只能有 1 条出边，当前 ${out} 条`);
      if (inc > 0) errors.push('Start 节点不能有入边');
    } else if (type === 'end') {
      if (inc === 0) errors.push(`End 节点「${node.data.label || node.id}」没有入边`);
      if (out > 0) errors.push('End 节点不能有出边');
    } else if (type === 'condition') {
      const condType = node.data.condition_type || 'if_else';
      if (condType === 'if_else') {
        if (out < 2) errors.push(`if_else 条件节点「${node.data.label || node.id}」需要 2 条出边（true/false），当前 ${out} 条`);
        if (out > 2) errors.push(`if_else 条件节点最多 2 条出边，当前 ${out} 条`);
        // 检查 handle 名称
        const trueEdge = edges.find((e) => e.source === node.id && e.sourceHandle === 'true');
        const falseEdge = edges.find((e) => e.source === node.id && e.sourceHandle === 'false');
        if (!trueEdge) errors.push(`if_else 节点「${node.data.label || node.id}」缺少 true 分支连线`);
        if (!falseEdge) errors.push(`if_else 节点「${node.data.label || node.id}」缺少 false 分支连线`);
      } else if (condType === 'switch') {
        const cases = node.data.cases || node.data.switch_cases || [];
        const expectedMin = cases.length + 1; // cases + default
        if (out < expectedMin) {
          errors.push(`switch 节点「${node.data.label || node.id}」需要至少 ${expectedMin} 条出边（${cases.length} 个 case + 1 个 default），当前 ${out} 条`);
        }
        const defaultEdge = edges.find((e) => e.source === node.id && e.sourceHandle === 'default');
        if (!defaultEdge) errors.push(`switch 节点「${node.data.label || node.id}」缺少 default 分支连线`);
      }
    } else if (type === 'loop') {
      // loop 节点：
      // 入边：1 条正常入边 + 1 条 loop_back 回边（targetHandle='loop_back'）
      // 出边：1 条 body（进入循环体）+ 1 条 exit（退出后继）
      const loopBackIn = edges.filter((e) => e.target === node.id && e.targetHandle === 'loop_back');
      const normalIn = edges.filter((e) => e.target === node.id && e.targetHandle !== 'loop_back');
      const bodyOut = edges.filter((e) => e.source === node.id && e.sourceHandle === 'body');
      const exitOut = edges.filter((e) => e.source === node.id && e.sourceHandle === 'exit');

      if (normalIn.length === 0) errors.push(`Loop 节点「${node.data.label || node.id}」缺少进入的边`);
      if (bodyOut.length === 0) errors.push(`Loop 节点「${node.data.label || node.id}」缺少 body 出边`);
      if (bodyOut.length > 1) errors.push(`Loop 节点「${node.data.label || node.id}」body 出边只能有 1 条`);
      if (exitOut.length === 0) errors.push(`Loop 节点「${node.data.label || node.id}」缺少 exit 出边`);
      if (exitOut.length > 1) errors.push(`Loop 节点「${node.data.label || node.id}」exit 出边只能有 1 条`);
      if (loopBackIn.length === 0) errors.push(`Loop 节点「${node.data.label || node.id}」缺少 loop_back 回边（循环体末节点应连回 loop 节点的 loop_back）`);
      if (loopBackIn.length > 1) errors.push(`Loop 节点「${node.data.label || node.id}」loop_back 回边只能有 1 条`);
    } else if (type === 'llm' || type === 'tool' || type === 'code' || type === 'llm_node' || type === 'tool_node' || type === 'file_parse' || type === 'file_upload' || type === 'mechanism_model' || type === 'hybrid_model') {
      // 普通处理节点：入度任意（支持合并），出度最多 1
      if (out > 1) errors.push(`节点「${node.data.label || node.id}」有 ${out} 条出边，普通节点最多 1 条出边`);
      // LLM 节点必须配置模型别名
      if (type === 'llm' || type === 'llm_node') {
        const alias = String(node.data.model_alias || '').trim();
        if (!alias) {
          errors.push(`LLM 节点「${node.data.label || node.id}」未选择模型别名`);
        }
      }
    }
  }

  // 支持的节点类型
  const supportedTypes = new Set([
    'start', 'end', 'llm', 'tool', 'condition', 'loop', 'code', 'human',
    'parallel', 'join', 'subgraph', 'skill', 'agent_call', 'blackboard',
    'file_parse', 'file_upload', 'mechanism_model', 'hybrid_model',
  ]);
  for (const node of nodes) {
    if (!supportedTypes.has(node.type)) {
      errors.push(`节点「${node.data.label || node.id}」类型 ${node.type} 当前版本不支持执行`);
    }
  }

  // 检查可达性（排除 loop_back 回边，用正向遍历 DAG 视角）
  if (startNodes.length === 1 && endNodes.length > 0) {
    const visited = new Set<string>();
    const stack = [startNodes[0].id];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const e of edges) {
        // 排除 loop_back 回边（不参与可达性计算）
        if (e.source === cur && nodeMap.has(e.target)) {
          // loop 节点的 loop_back 是入边方向，不会出现在 source 侧；但保险起见这里按 source 侧判断
          stack.push(e.target);
        }
      }
    }
    const reachableEnd = endNodes.filter((e) => visited.has(e.id));
    if (reachableEnd.length === 0) {
      errors.push('Start 节点无法到达任何 End 节点，请检查连线');
    }
  }

  // Loop 回边合法性校验：
  // loop_back 边的 source（循环体末节点）必须从该 loop 节点 body 出边可达
  for (const node of nodes) {
    if (node.type !== 'loop') continue;
    const bodyEdge = edges.find((e) => e.source === node.id && e.sourceHandle === 'body');
    const loopBackEdge = edges.find((e) => e.target === node.id && e.targetHandle === 'loop_back');
    if (!bodyEdge || !loopBackEdge) continue;

    // 从 body 首节点出发，沿出边走（排除 loop_back 方向回 loop 节点自身），看能否到达 loopBack.source
    const bodyStartId = bodyEdge.target;
    const loopBackSource = loopBackEdge.source;
    const visited = new Set<string>();
    const stack = [bodyStartId];
    let reachable = false;
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      if (cur === loopBackSource) {
        reachable = true;
        break;
      }
      for (const e of edges) {
        if (e.source === cur) {
          // 不沿 loop 节点的 loop_back 入口进去（避免绕回自己）
          // 但可以沿其他边走
          const tgt = nodeMap.get(e.target);
          if (tgt && tgt.type === 'loop' && e.targetHandle === 'loop_back') continue;
          stack.push(e.target);
        }
      }
    }
    if (!reachable) {
      errors.push(`Loop 节点「${node.data.label || node.id}」的 body 出边无法到达 loop_back 回边的起点，请检查循环体连线`);
    }
  }

  // ====== Parallel / Join / Subgraph 结构校验 ======
  for (const node of nodes) {
    if (node.type === 'parallel') {
      const branches = (node.data.branches as BranchSpec[] | undefined) || [];
      if (branches.length < 2) {
        errors.push(`Parallel 节点「${node.data.label || node.id}」至少需要 2 个分支，当前 ${branches.length} 个`);
      }
      // 每条分支的入口节点必须存在
      for (const b of branches) {
        if (!nodeMap.has(b.headId)) {
          errors.push(`Parallel 节点「${node.data.label || node.id}」分支 ${b.id} 的入口节点 ${b.headId} 不存在`);
        }
      }
      // 并发策略合法性
      const policy: string = (node.data.concurrency_policy as string) || 'wait_all';
      if (!(['wait_all', 'wait_first', 'wait_n'] as string[]).includes(policy)) {
        errors.push(`Parallel 节点「${node.data.label || node.id}」并发策略非法：${policy}`);
      }
      if (policy === 'wait_n') {
        const n = Number(node.data.wait_n_count ?? 0);
        if (!Number.isInteger(n) || n <= 0 || n > branches.length) {
          errors.push(`Parallel 节点「${node.data.label || node.id}」wait_n_count 必须为 1..分支数 的整数`);
        }
      }
      // 可选 join：join_for 指定的 join 节点必须存在且类型为 join
      const joinFor = node.data.join_for as string | undefined;
      if (joinFor && (!nodeMap.has(joinFor) || nodeMap.get(joinFor)?.type !== 'join')) {
        errors.push(`Parallel 节点「${node.data.label || node.id}」绑定的 join 节点 ${joinFor} 不存在或类型错误`);
      }
    } else if (node.type === 'join') {
      const joinPolicyRaw: string = (node.data.join_policy as string) || (node.data.wait_type as string) || 'wait_all';
      const joinPolicy =
        joinPolicyRaw === 'race' ? 'wait_all' : joinPolicyRaw === 'wait_any' ? 'wait_first' : joinPolicyRaw;
      if (!(['wait_all', 'wait_first', 'wait_n'] as string[]).includes(joinPolicy)) {
        errors.push(`Join 节点「${node.data.label || node.id}」汇聚策略非法：${joinPolicyRaw}`);
      }
      if ((inCount[node.id] || 0) < 2) {
        errors.push(`Join 节点「${node.data.label || node.id}」至少需要 2 条入边，当前 ${inCount[node.id] || 0} 条`);
      }
    } else if (node.type === 'subgraph') {
      const subWorkflowId = node.data.sub_workflow_id as string | undefined;
      if (!subWorkflowId && node.data.subgraph_mode !== 'inline') {
        errors.push(`Subgraph 节点「${node.data.label || node.id}」未指定子工作流`);
      }
      if ((outCount[node.id] || 0) > 1) {
        errors.push(`Subgraph 节点「${node.data.label || node.id}」最多 1 条出边，当前 ${outCount[node.id] || 0} 条`);
      }
    }
  }

  // ====== Parallel ↔ Join 配对 / 分支汇入 校验 ======
  const parallelToJoin = new Map<string, string>();
  for (const node of nodes) {
    if (node.type !== 'parallel') continue;
    let jid: string | null = node.data.join_for as string | null;
    if (!jid) {
      const h = edges.find((e) => e.source === node.id && e.targetHandle === '__join__');
      if (h) jid = h.target;
    }
    if (!jid) {
      const joined = nodes.filter(
        (n) => n.type === 'join' && String(n.data.parallel_id || n.data.join_for || '') === node.id,
      );
      if (joined.length === 1) jid = joined[0].id;
    }
    if (!jid) {
      errors.push(`Parallel 节点「${node.data.label || node.id}」没有绑定任何 Join 节点`);
      continue;
    }
    if (!nodeMap.has(jid) || nodeMap.get(jid)?.type !== 'join') {
      errors.push(`Parallel 节点「${node.data.label || node.id}」绑定的 Join「${jid}」不存在或类型错误`);
      continue;
    }
    parallelToJoin.set(node.id, jid);

    // 每个显式分支的链必须能汇入该 join
    const branches = (node.data.branches as BranchSpec[] | undefined) || [];
    for (const b of branches) {
      if (!nodeMap.has(b.headId)) continue; // 入口缺失已报
      const visited = new Set<string>();
      const stack = [b.headId];
      let reachesJoin = false;
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        if (cur === jid) {
          reachesJoin = true;
          break;
        }
        for (const e of edges) {
          if (e.source === cur && nodeMap.has(e.target)) stack.push(e.target);
        }
      }
      if (!reachesJoin) {
        errors.push(`Parallel 节点「${node.data.label || node.id}」分支 ${b.id} 未汇入其绑定的 Join「${jid}」`);
      }
    }
  }
  // Join 必须能找到对应的 Parallel
  for (const node of nodes) {
    if (node.type !== 'join') continue;
    const hasParallel =
      Array.from(parallelToJoin.values()).includes(node.id) ||
      nodes.some(
        (p) =>
          p.type === 'parallel' &&
          (p.data.join_for === node.id ||
            edges.some((e) => e.source === p.id && e.target === node.id)),
      );
    if (!hasParallel) {
      errors.push(`Join 节点「${node.data.label || node.id}」找不到对应的 Parallel 节点`);
    }
  }

  // ====== Subgraph 引用存在性（引用不存在的工作流） ======
  for (const node of nodes) {
    if (node.type !== 'subgraph' || node.data.subgraph_mode === 'inline') continue;
    const refId = (node.data.sub_workflow_id as string | undefined) || (node.data.subgraph_id as string | undefined);
    if (!refId) continue;
    if (refId === currentWorkflowId) {
      errors.push(`Subgraph 节点「${node.data.label || node.id}」不能引用工作流自身：${refId}`);
    } else if (knownWorkflowIds.size > 0 && !knownWorkflowIds.has(refId)) {
      errors.push(`Subgraph 节点「${node.data.label || node.id}」引用的工作流不存在：${refId}`);
    }
  }

  // ====== Agent Call / Blackboard 节点结构校验 ======
  const bbActions = new Set(['set', 'append', 'merge', 'remove', 'get']);
  for (const node of nodes) {
    if (node.type === 'agent_call') {
      const agentId = (node.data.agent_id as string | undefined) || '';
      if (!agentId.trim()) {
        errors.push(`Agent Call 节点「${node.data.label || node.id}」未配置 agent_id`);
      } else if (knownAgentIds.size > 0 && !knownAgentIds.has(agentId)) {
        errors.push(`Agent Call 节点「${node.data.label || node.id}」引用的 Agent 不存在：${agentId}`);
      }
      const es = node.data.error_strategy as string | undefined;
      if (es !== undefined && es !== 'abort' && es !== 'fallback') {
        errors.push(`Agent Call 节点「${node.data.label || node.id}」的 error_strategy 仅支持 abort/fallback`);
      }
    }
    if (node.type === 'blackboard') {
      const action = String(node.data.action || '').trim();
      if (!bbActions.has(action)) {
        errors.push(`Blackboard 节点「${node.data.label || node.id}」action 非法：${action || '(空)'}（仅支持 set/get/append/merge/remove）`);
        continue;
      }
      const key = String(node.data.blackboard_key ?? '').trim();
      if (!key) {
        errors.push(`Blackboard 节点「${node.data.label || node.id}」缺少 blackboard_key`);
      }
      const hasValue =
        node.data.value_expr !== undefined && node.data.value_expr !== null && String(node.data.value_expr).trim() !== '';
      if ((action === 'set' || action === 'append' || action === 'merge') && !hasValue) {
        errors.push(`Blackboard 节点「${node.data.label || node.id}」action=${action} 必须提供 value_expr`);
      }
    }
  }

  // ====== 机理模型节点结构校验 ======
  const versionPolicies = new Set(['latest_published', 'pinned']);
  for (const node of nodes) {
    if (node.type !== 'mechanism_model') continue;
    const label = node.data.label || node.id;
    const modelId = String(node.data.mechanism_model_id ?? '').trim();
    if (!modelId) {
      errors.push(`机理模型节点「${label}」未选择模型`);
    } else if (knownHybridModelIds.has(modelId)) {
      errors.push(`机理模型节点「${label}」绑定的是 kind=hybrid 模型，只能使用 hybrid_model 节点：${modelId}`);
    } else if (knownMechanismModelIds.size > 0 && !knownMechanismModelIds.has(modelId)) {
      errors.push(`机理模型节点「${label}」引用的模型不存在或未发布：${modelId}`);
    }
    const policy = String(node.data.version_policy ?? 'latest_published').trim();
    if (!versionPolicies.has(policy)) {
      errors.push(`机理模型节点「${label}」version_policy 仅支持 latest_published/pinned，当前：${policy}`);
    }
    if (policy === 'pinned') {
      const pinned = String(node.data.pinned_version ?? '').trim();
      if (!pinned) {
        errors.push(`机理模型节点「${label}」version_policy=pinned 时必须指定 pinned_version`);
      }
    }
    const mapping = node.data.mechanism_input_mapping;
    if (mapping !== undefined && mapping !== null) {
      if (typeof mapping !== 'object' || Array.isArray(mapping)) {
        errors.push(`机理模型节点「${label}」mechanism_input_mapping 必须为对象`);
      }
    }
  }

  // ====== hybrid 模型节点结构校验（与 mechanism_model 节点独立） ======
  for (const node of nodes) {
    if (node.type !== 'hybrid_model') continue;
    const label = node.data.label || node.id;
    const modelId = String(node.data.mechanism_model_id ?? '').trim();
    if (!modelId) {
      errors.push(`hybrid 模型节点「${label}」未选择模型`);
    } else if (knownMechanismModelIds.has(modelId)) {
      errors.push(`hybrid 模型节点「${label}」绑定的是 kind=mechanism 模型，只能使用 mechanism_model 节点：${modelId}`);
    } else if (knownHybridModelIds.size > 0 && !knownHybridModelIds.has(modelId)) {
      errors.push(`hybrid 模型节点「${label}」引用的模型不存在、未发布或不是 hybrid：${modelId}`);
    }
    const policy = String(node.data.version_policy ?? 'latest_published').trim();
    if (!versionPolicies.has(policy)) {
      errors.push(`hybrid 模型节点「${label}」version_policy 仅支持 latest_published/pinned，当前：${policy}`);
    }
    if (policy === 'pinned' && !String(node.data.pinned_version ?? '').trim()) {
      errors.push(`hybrid 模型节点「${label}」version_policy=pinned 时必须指定 pinned_version`);
    }
  }

  // ====== 机理 / hybrid 节点数据源结构校验（必须存在且启用） ======
  for (const node of nodes) {
    if (node.type !== 'mechanism_model' && node.type !== 'hybrid_model') continue;
    const label = node.data.label || node.id;
    const kindLabel = node.type === 'hybrid_model' ? 'hybrid 模型节点' : '机理模型节点';
    const dsId = String(node.data.mechanism_data_source_id ?? '').trim();
    if (dsId && knownDataSourceEnabled) {
      const enabled = knownDataSourceEnabled.get(dsId);
      if (enabled === undefined) {
        errors.push(`${kindLabel}「${label}」引用的数据源不存在：${dsId}`);
      } else if (!enabled) {
        errors.push(`${kindLabel}「${label}」引用的数据源已停用：${dsId}`);
      }
    }
    const sourceQuery = node.data.mechanism_source_query;
    if (sourceQuery !== undefined && sourceQuery !== null) {
      if (typeof sourceQuery !== 'object' || Array.isArray(sourceQuery)) {
        errors.push(`${kindLabel}「${label}」mechanism_source_query 必须为对象`);
      }
    }
    const sourceValues = node.data.mechanism_source_values;
    if (sourceValues !== undefined && sourceValues !== null) {
      if (typeof sourceValues !== 'object' || Array.isArray(sourceValues)) {
        errors.push(`${kindLabel}「${label}」mechanism_source_values 必须是 JSON 对象（变量编码 → 值）`);
      }
    }
  }

  // ====== 文件上传节点：必须已上传文件 ======
  for (const node of nodes) {
    if (node.type !== 'file_upload') continue;
    const fileId = String(node.data.upload_file_id ?? '').trim();
    if (!fileId) {
      errors.push(`文件上传节点「${node.data.label || node.id}」未上传文件，请在配置面板上传后再保存`);
    }
  }

  return errors;
}
