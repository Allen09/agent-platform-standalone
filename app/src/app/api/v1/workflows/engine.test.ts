import { test } from "node:test";
import assert from "node:assert/strict";
import { validateGraph, type GraphData, type GraphNode, type GraphEdge } from "./engine";
import { pickDeterministicGraph } from "@/shapes/a-deterministic";
import { buildCanvasPack } from "@/scenarios/canvas";
import type { ScenarioManifest } from "@/kernel/contracts";

// ---------- 测试夹具构造助手 ----------
function node(id: string, type: string, data: Record<string, unknown> = {}): GraphNode {
  return { id, type, data: { label: id, ...data } };
}

function edge(id: string, source: string, target: string, extra: Partial<GraphEdge> = {}): GraphEdge {
  return { id, source, target, ...extra };
}

function graph(nodes: GraphNode[], edges: GraphEdge[] = []): GraphData {
  return { nodes, edges };
}

// 一个最小可通过校验的 start -> llm -> end 链路
function minimalValidGraph(): GraphData {
  return graph(
    [
      node("s", "start"),
      node("l", "llm", { model_alias: "gpt-4o" }),
      node("e", "end"),
    ],
    [edge("e1", "s", "l"), edge("e2", "l", "e")],
  );
}

// ============ 基础结构校验 ============

test("validateGraph: 空画布报错", () => {
  const errs = validateGraph(graph([]));
  assert.ok(errs.some((e) => e.includes("画布为空")), errs.join(";"));
});

test("validateGraph: 缺少 Start 节点", () => {
  const g = graph([node("l", "llm", { model_alias: "m" }), node("e", "end")], [edge("e1", "l", "e")]);
  assert.ok(validateGraph(g).some((e) => e.includes("缺少 Start")));
});

test("validateGraph: 多个 Start 节点", () => {
  const g = graph([node("s1", "start"), node("s2", "start"), node("e", "end")], []);
  assert.ok(validateGraph(g).some((e) => e.includes("只允许 1 个")));
});

test("validateGraph: 缺少 End 节点", () => {
  const g = graph([node("s", "start")], []);
  assert.ok(validateGraph(g).some((e) => e.includes("End 节点")));
});

test("validateGraph: 重复节点 ID", () => {
  const g = graph([node("s", "start"), node("s", "start")], []);
  assert.ok(validateGraph(g).some((e) => e.includes("重复")));
});

test("validateGraph: 边指向不存在的节点", () => {
  const g = graph([node("s", "start"), node("e", "end")], [edge("e1", "s", "ghost")]);
  assert.ok(validateGraph(g).some((e) => e.includes("ghost")));
});

test("validateGraph: Start 节点没有出边", () => {
  const g = graph([node("s", "start"), node("e", "end")], []);
  assert.ok(validateGraph(g).some((e) => e.includes("没有出边")));
});

test("validateGraph: LLM 节点未配置模型别名", () => {
  const g = graph(
    [node("s", "start"), node("l", "llm"), node("e", "end")],
    [edge("e1", "s", "l"), edge("e2", "l", "e")],
  );
  assert.ok(validateGraph(g).some((e) => e.includes("未选择模型别名")));
});

test("validateGraph: 不支持的节点类型", () => {
  const g = graph(
    [node("s", "start"), node("x", "unknown_type"), node("e", "end")],
    [edge("e1", "s", "x"), edge("e2", "x", "e")],
  );
  assert.ok(validateGraph(g).some((e) => e.includes("不支持执行")));
});

test("validateGraph: 最小合法图无错误", () => {
  assert.deepEqual(validateGraph(minimalValidGraph()), []);
});

// ============ Parallel / Join 收敛策略校验 ============

test("validateGraph: Parallel 少于 2 个分支报错", () => {
  const g = graph(
    [node("s", "start"), node("p", "parallel", { branches: [] }), node("e", "end")],
    [edge("e1", "s", "p"), edge("e2", "p", "e")],
  );
  assert.ok(validateGraph(g).some((e) => e.includes("至少需要 2 个分支")));
});

test("validateGraph: Parallel 并发策略非法", () => {
  const g = graph(
    [
      node("s", "start"),
      node("p", "parallel", {
        branches: [
          { id: "b1", index: 0, headId: "n1" },
          { id: "b2", index: 1, headId: "n2" },
        ],
        concurrency_policy: "bogus",
      }),
      node("n1", "llm", { model_alias: "m" }),
      node("n2", "llm", { model_alias: "m" }),
      node("e", "end"),
    ],
    [edge("e1", "s", "p"), edge("e2", "p", "e")],
  );
  assert.ok(validateGraph(g).some((e) => e.includes("并发策略非法")));
});

test("validateGraph: Parallel wait_n_count 越界", () => {
  const g = graph(
    [
      node("s", "start"),
      node("p", "parallel", {
        branches: [
          { id: "b1", index: 0, headId: "n1" },
          { id: "b2", index: 1, headId: "n2" },
        ],
        concurrency_policy: "wait_n",
        wait_n_count: 5, // 超过分支数
      }),
      node("n1", "llm", { model_alias: "m" }),
      node("n2", "llm", { model_alias: "m" }),
      node("e", "end"),
    ],
    [edge("e1", "s", "p"), edge("e2", "p", "e")],
  );
  assert.ok(validateGraph(g).some((e) => e.includes("wait_n_count")));
});

test("validateGraph: Parallel 分支入口节点不存在", () => {
  const g = graph(
    [
      node("s", "start"),
      node("p", "parallel", {
        branches: [
          { id: "b1", index: 0, headId: "ghost" },
          { id: "b2", index: 1, headId: "n2" },
        ],
      }),
      node("n2", "llm", { model_alias: "m" }),
      node("e", "end"),
    ],
    [edge("e1", "s", "p"), edge("e2", "p", "e")],
  );
  assert.ok(validateGraph(g).some((e) => e.includes("ghost")));
});

test("validateGraph: Join 少于 2 条入边报错", () => {
  const g = graph(
    [
      node("s", "start"),
      node("p", "parallel", {
        branches: [
          { id: "b1", index: 0, headId: "n1" },
          { id: "b2", index: 1, headId: "n2" },
        ],
        join_for: "j",
      }),
      node("n1", "llm", { model_alias: "m" }),
      node("n2", "llm", { model_alias: "m" }),
      node("j", "join"),
      node("e", "end"),
    ],
    [edge("e1", "s", "p"), edge("e2", "n1", "j"), edge("e3", "j", "e")],
  );
  // n2 未连入 join → join 只有 1 条入边
  assert.ok(validateGraph(g).some((e) => e.includes("至少需要 2 条入边")));
});

test("validateGraph: Join 汇聚策略非法", () => {
  const g = graph(
    [
      node("s", "start"),
      node("p", "parallel", {
        branches: [
          { id: "b1", index: 0, headId: "n1" },
          { id: "b2", index: 1, headId: "n2" },
        ],
        join_for: "j",
      }),
      node("n1", "llm", { model_alias: "m" }),
      node("n2", "llm", { model_alias: "m" }),
      node("j", "join", { join_policy: "bogus" }),
      node("e", "end"),
    ],
    [
      edge("e1", "s", "p"),
      edge("e2", "n1", "j"),
      edge("e3", "n2", "j"),
      edge("e4", "j", "e"),
    ],
  );
  assert.ok(validateGraph(g).some((e) => e.includes("汇聚策略非法")));
});

test("validateGraph: Parallel 未绑定 Join 报错", () => {
  const g = graph(
    [
      node("s", "start"),
      node("p", "parallel", {
        branches: [
          { id: "b1", index: 0, headId: "n1" },
          { id: "b2", index: 1, headId: "n2" },
        ],
      }),
      node("n1", "llm", { model_alias: "m" }),
      node("n2", "llm", { model_alias: "m" }),
      node("e", "end"),
    ],
    [edge("e1", "s", "p"), edge("e2", "p", "e")],
  );
  assert.ok(validateGraph(g).some((e) => e.includes("没有绑定任何 Join")));
});

test("validateGraph: 合法 Parallel+Join 无错误", () => {
  const g = graph(
    [
      node("s", "start"),
      node("p", "parallel", {
        branches: [
          { id: "b1", index: 0, headId: "n1" },
          { id: "b2", index: 1, headId: "n2" },
        ],
        join_for: "j",
      }),
      node("n1", "llm", { model_alias: "m" }),
      node("n2", "llm", { model_alias: "m" }),
      node("j", "join"),
      node("e", "end"),
    ],
    [
      edge("e1", "s", "p"),
      edge("e2", "p", "n1", { sourceHandle: "b1" }),
      edge("e3", "p", "n2", { sourceHandle: "b2" }),
      edge("e4", "n1", "j"),
      edge("e5", "n2", "j"),
      edge("e6", "j", "e"),
    ],
  );
  assert.deepEqual(validateGraph(g), []);
});

test("validateGraph: Parallel 分支未汇入 Join 报错", () => {
  const g = graph(
    [
      node("s", "start"),
      node("p", "parallel", {
        branches: [
          { id: "b1", index: 0, headId: "n1" },
          { id: "b2", index: 1, headId: "n2" },
        ],
        join_for: "j",
      }),
      node("n1", "llm", { model_alias: "m" }),
      node("n2", "llm", { model_alias: "m" }),
      node("j", "join"),
      node("e", "end"),
    ],
    [
      edge("e1", "s", "p"),
      edge("e2", "n1", "j"),
      // n2 直接连到 end，未汇入 join
      edge("e3", "n2", "e"),
      edge("e4", "j", "e"),
    ],
  );
  assert.ok(validateGraph(g).some((e) => e.includes("未汇入其绑定的 Join")));
});

// ============ Subgraph 引用校验 ============

test("validateGraph: Subgraph 引用自身报错", () => {
  const g = graph(
    [
      node("s", "start"),
      node("sub", "subgraph", { sub_workflow_id: "wf-self" }),
      node("e", "end"),
    ],
    [edge("e1", "s", "sub"), edge("e2", "sub", "e")],
  );
  assert.ok(
    validateGraph(g, { currentWorkflowId: "wf-self" }).some((e) =>
      e.includes("不能引用工作流自身"),
    ),
  );
});

test("validateGraph: Subgraph 引用不存在的工作流", () => {
  const g = graph(
    [
      node("s", "start"),
      node("sub", "subgraph", { sub_workflow_id: "wf-ghost" }),
      node("e", "end"),
    ],
    [edge("e1", "s", "sub"), edge("e2", "sub", "e")],
  );
  assert.ok(
    validateGraph(g, { currentWorkflowId: "wf-current", knownWorkflowIds: new Set(["wf-other"]) }).some(
      (e) => e.includes("引用的工作流不存在"),
    ),
  );
});

test("validateGraph: Subgraph 引用已知工作流通过", () => {
  const g = graph(
    [
      node("s", "start"),
      node("sub", "subgraph", { sub_workflow_id: "wf-known" }),
      node("e", "end"),
    ],
    [edge("e1", "s", "sub"), edge("e2", "sub", "e")],
  );
  assert.deepEqual(
    validateGraph(g, { currentWorkflowId: "wf-current", knownWorkflowIds: new Set(["wf-known"]) }),
    [],
  );
});

// ============ hybrid_model 节点 ============

function hybridGraph(type: "hybrid_model" | "mechanism_model", modelId: string): GraphData {
  return graph(
    [
      node("s", "start"),
      node("h", type, {
        mechanism_model_id: modelId,
        version_policy: "latest_published",
      }),
      node("e", "end"),
    ],
    [edge("e1", "s", "h"), edge("e2", "h", "e")],
  );
}

test("validateGraph: hybrid_model 属于受支持节点类型", () => {
  const errs = validateGraph(hybridGraph("hybrid_model", "hyb_1"), {
    knownHybridModelIds: new Set(["hyb_1"]),
  });
  assert.deepEqual(errs, []);
});

test("validateGraph: hybrid_model 绑定机理模型被拒绝", () => {
  const errs = validateGraph(hybridGraph("hybrid_model", "mech_1"), {
    knownMechanismModelIds: new Set(["mech_1"]),
    knownHybridModelIds: new Set(["hyb_1"]),
  });
  assert.ok(errs.some((e) => e.includes("只能使用 mechanism_model 节点")), errs.join(";"));
});

test("validateGraph: mechanism_model 绑定 hybrid 模型被拒绝", () => {
  const errs = validateGraph(hybridGraph("mechanism_model", "hyb_1"), {
    knownMechanismModelIds: new Set(["mech_1"]),
    knownHybridModelIds: new Set(["hyb_1"]),
  });
  assert.ok(errs.some((e) => e.includes("只能使用 hybrid_model 节点")), errs.join(";"));
});

test("validateGraph: hybrid_model 引用未发布 hybrid 模型被拒绝", () => {
  const errs = validateGraph(hybridGraph("hybrid_model", "hyb_ghost"), {
    knownHybridModelIds: new Set(["hyb_1"]),
  });
  assert.ok(errs.some((e) => e.includes("引用的模型不存在、未发布或不是 hybrid")), errs.join(";"));
});

// ============ 机理 / hybrid 节点数据源校验 ============

function dataSourceGraph(
  type: "hybrid_model" | "mechanism_model",
  dataSourceId: string,
  extra: Record<string, unknown> = {},
): GraphData {
  return graph(
    [
      node("s", "start"),
      node("m", type, {
        mechanism_model_id: type === "hybrid_model" ? "hyb_1" : "mech_1",
        version_policy: "latest_published",
        mechanism_data_source_id: dataSourceId,
        ...extra,
      }),
      node("e", "end"),
    ],
    [edge("e1", "s", "m"), edge("e2", "m", "e")],
  );
}

test("validateGraph: 数据源不存在被拒绝", () => {
  const errs = validateGraph(dataSourceGraph("mechanism_model", "ds_missing"), {
    knownMechanismModelIds: new Set(["mech_1"]),
    knownDataSourceEnabled: new Map([["ds_on", true]]),
  });
  assert.ok(errs.some((e) => e.includes("引用的数据源不存在：ds_missing")), errs.join(";"));
});

test("validateGraph: 数据源已停用被拒绝", () => {
  const errs = validateGraph(dataSourceGraph("mechanism_model", "ds_off"), {
    knownMechanismModelIds: new Set(["mech_1"]),
    knownDataSourceEnabled: new Map([["ds_off", false]]),
  });
  assert.ok(errs.some((e) => e.includes("引用的数据源已停用：ds_off")), errs.join(";"));
});

test("validateGraph: 启用中的数据源通过（hybrid 节点同样生效）", () => {
  const errs = validateGraph(dataSourceGraph("hybrid_model", "ds_on", { mechanism_source_query: { batch_no: "B1" } }), {
    knownHybridModelIds: new Set(["hyb_1"]),
    knownDataSourceEnabled: new Map([["ds_on", true]]),
  });
  assert.deepEqual(errs, []);
});

test("validateGraph: mechanism_source_query 必须为对象", () => {
  const errs = validateGraph(dataSourceGraph("mechanism_model", "", { mechanism_source_query: "bad" }), {
    knownMechanismModelIds: new Set(["mech_1"]),
    knownDataSourceEnabled: new Map<string, boolean>(),
  });
  assert.ok(errs.some((e) => e.includes("mechanism_source_query 必须为对象")), errs.join(";"));
});

test("validateGraph: mechanism_source_values 必须是 JSON 对象（数组/字符串被拒绝，对象通过）", () => {
  for (const bad of [[1, 2], "{\"temperature\":1600}"]) {
    const errs = validateGraph(dataSourceGraph("mechanism_model", "ds_on", { mechanism_source_values: bad }), {
      knownMechanismModelIds: new Set(["mech_1"]),
      knownDataSourceEnabled: new Map([["ds_on", true]]),
    });
    assert.ok(errs.some((e) => e.includes("mechanism_source_values 必须是 JSON 对象")), errs.join(";"));
  }
  const okErrs = validateGraph(
    dataSourceGraph("hybrid_model", "ds_on", { mechanism_source_values: { temperature: 1600 } }),
    {
      knownHybridModelIds: new Set(["hyb_1"]),
      knownDataSourceEnabled: new Map([["ds_on", true]]),
    },
  );
  assert.deepEqual(okErrs, []);
});

test("形态 A：显式传入的锁定版图必须覆盖当前图", () => {
  const locked = graph(
    [node("s", "start"), node("e", "end", { output_expr: "LOCKED_GRAPH" })],
    [edge("e1", "s", "e")],
  );
  const current = graph(
    [node("s", "start"), node("e", "end", { output_expr: "CURRENT_GRAPH" })],
    [edge("e1", "s", "e")],
  );

  assert.equal(pickDeterministicGraph(locked, current), locked);
  assert.equal(pickDeterministicGraph(null, current), current);
  assert.equal(pickDeterministicGraph({}, current), current);
  assert.equal(pickDeterministicGraph(undefined, undefined), null);

  const manifest = {
    key: "canvas.workflow",
    version: "1.0.1",
    kernel_api: ">=1.0.0 <2.0.0",
    primary_shape: "A",
    entry: "canvas_entry",
    shapes: [{ id: "graph", type: "A", workflow_id: "wf_locked" }],
    flows: [{ key: "default", default: true, steps: [{ step: "graph" }] }],
  } as unknown as ScenarioManifest;
  assert.equal(buildCanvasPack(manifest, locked).graph, locked);
});
