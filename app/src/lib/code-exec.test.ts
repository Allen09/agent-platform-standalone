import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeCode,
  buildSandboxCommand,
  classifyResourceLimit,
  degradeSandbox,
  executeCode,
  getCodeExecLimits,
  getSandboxCapabilities,
  isolationLevelName,
  pythonExecPath,
  resetInterpreterCacheForTest,
  resetSandboxCapabilitiesForTest,
  resolveResourceLimitMode,
  runChildInWorker,
  validateCodeNode,
  validateCodeNodesInGraph,
  type SandboxCapabilities,
} from './code-exec';

const PY_READ_INPUT = `
import json, sys
payload = json.load(sys.stdin)
context = payload.get("context") or {}
inputs = payload.get("inputs") or {}
`;

test('code-exec: Python 正常读取 stdin 并输出单个 JSON 对象', async () => {
  const res = await executeCode({
    language: 'python',
    code: `${PY_READ_INPUT}
n = context.get("query")
print(json.dumps({"doubled": n * 2, "inputs_echo": inputs}))
`,
    context: { query: 21 },
    inputs: { tag: 'ok' },
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.deepEqual(res.output, { doubled: 42, inputs_echo: { tag: 'ok' } });
  assert.equal(res.stderr, '');
  assert.ok(res.durationMs > 0);
  assert.equal(res.capabilities.processIsolation, true);
  assert.equal(res.capabilities.tempWorkdir, true);
});

test('code-exec: 非 JSON 输出被拒绝', async () => {
  const res = await executeCode({
    language: 'python',
    code: 'print("hello")\n',
    context: {},
  });
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.code, 'CODE_INVALID_OUTPUT');
  assert.match(res.message, /不是合法 JSON/);
});

test('code-exec: 多行杂讯（JSON 前后有调试输出）被拒绝', async () => {
  const res = await executeCode({
    language: 'python',
    code: 'print("debug")\nprint(\'{"ok": true}\')\n',
    context: {},
  });
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.code, 'CODE_INVALID_OUTPUT');
});

test('code-exec: 输出数组（非对象）被拒绝', async () => {
  const res = await executeCode({
    language: 'python',
    code: 'print("[1,2,3]")\n',
    context: {},
  });
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.code, 'CODE_INVALID_OUTPUT');
  assert.match(res.message, /array/);
});

test('code-exec: Python 语法错误返回 CODE_SYNTAX_ERROR', async () => {
  const res = await executeCode({
    language: 'python',
    code: 'def broken(:\n  pass\n',
    context: {},
  });
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.code, 'CODE_SYNTAX_ERROR');
});

test('code-exec: 被静态检查拒绝的 import（socket）', async () => {
  const res = await executeCode({
    language: 'python',
    code: 'import socket\nprint("{}")\n',
    context: {},
  });
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.code, 'CODE_REJECTED');
  assert.match(res.message, /import:socket/);
  assert.equal(res.rule, 'import:socket');
});

test('code-exec: 被静态检查拒绝的 os.system', async () => {
  const res = await executeCode({
    language: 'python',
    code: 'import os\nos.system("echo hi")\nprint("{}")\n',
    context: {},
  });
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.code, 'CODE_REJECTED');
  assert.match(res.message, /os\.system/);
});

test('code-exec: 超时返回 CODE_TIMEOUT 并强制终止', async () => {
  const started = Date.now();
  const res = await executeCode({
    language: 'python',
    code: 'import time\ntime.sleep(5)\nprint("{}")\n',
    context: {},
    timeoutMs: 300,
  });
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.code, 'CODE_TIMEOUT');
  assert.ok(Date.now() - started < 4500, '超时后应在合理时间内返回');
});

test('code-exec: 超大输出返回 CODE_OUTPUT_TOO_LARGE', async () => {
  const res = await executeCode({
    language: 'python',
    code: 'import json\nprint(json.dumps({"blob": "x" * 5000}))\n',
    context: {},
    maxOutputBytes: 1024,
  });
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.code, 'CODE_OUTPUT_TOO_LARGE');
});

test('code-exec: 解释器缺失返回 PYTHON_UNAVAILABLE（不回退成桩）', async () => {
  const old = process.env.PYTHON_EXEC_PATH;
  process.env.PYTHON_EXEC_PATH = `__missing_python_${Date.now()}__`;
  resetInterpreterCacheForTest();
  try {
    const res = await executeCode({
      language: 'python',
      code: 'print("{}")\n',
      context: {},
    });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.code, 'PYTHON_UNAVAILABLE');
    assert.match(res.message, /Python 解释器不可用/);
  } finally {
    if (old === undefined) delete process.env.PYTHON_EXEC_PATH;
    else process.env.PYTHON_EXEC_PATH = old;
    resetInterpreterCacheForTest();
  }
});

test('code-exec: JavaScript 正常执行与禁用模块拒绝', async () => {
  const ok = await executeCode({
    language: 'javascript',
    code: `let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const payload = JSON.parse(raw);
process.stdout.write(JSON.stringify({ query: payload.context.query }));
`,
    context: { query: 'js-ok' },
  });
  assert.equal(ok.ok, true);
  if (!ok.ok) return;
  assert.deepEqual(ok.output, { query: 'js-ok' });

  const rejected = await executeCode({
    language: 'javascript',
    code: `const cp = require('child_process');\nprocess.stdout.write(JSON.stringify({}));\n`,
    context: {},
  });
  assert.equal(rejected.ok, false);
  if (rejected.ok) return;
  assert.equal(rejected.code, 'CODE_REJECTED');
  assert.match(rejected.message, /require:禁用模块/);
});

test('code-exec: 保存期校验（空脚本 / 超大 / 静态检查）', async () => {
  const empty = await validateCodeNode('   ', 'python', '代码 1');
  assert.equal(empty?.code, 'CODE_EMPTY');

  const tooLarge = await validateCodeNode('x'.repeat(200 * 1024), 'python', '代码 1');
  assert.equal(tooLarge?.code, 'CODE_TOO_LARGE');

  const rejected = await validateCodeNode('import requests\n', 'python', '代码 1');
  assert.equal(rejected?.code, 'CODE_REJECTED');

  const ok = await validateCodeNode('print("{}")\n', 'python', '代码 1');
  assert.equal(ok, null);

  const graphErrors = await validateCodeNodesInGraph({
    nodes: [
      { id: 'c1', type: 'code', data: { label: '危险', code_language: 'python', code_content: 'import socket' } },
    ],
  });
  assert.equal(graphErrors.length, 1);
  assert.match(graphErrors[0], /危险/);
  assert.match(graphErrors[0], /import:socket/);
});

test('code-exec: analyzeCode Python 走 AST；解释器路径存在时不误报', async () => {
  const analysis = await analyzeCode('python', 'import json\nprint(json.dumps({}))\n');
  assert.equal(analysis.mode, pythonExecPath() ? 'ast' : 'text');
  assert.equal(analysis.ok, true);
  assert.deepEqual(analysis.violations, []);
});

// ========== 沙箱命令组装与降级标注（纯函数，不依赖目标机） ==========

function capsOf(overrides: Partial<SandboxCapabilities>): SandboxCapabilities {
  return {
    platform: 'linux',
    level: 'L2_namespace',
    levelName: 'L2',
    processIsolation: true,
    tempWorkdir: true,
    envWhitelist: ['PATH'],
    networkIsolation: true,
    networkIsolationDetail: 'unshare -n',
    memoryLimit: true,
    memoryLimitDetail: 'ulimit -v',
    memoryLimitMb: 2048,
    cpuLimit: false,
    cpuLimitDetail: 'no cgroup',
    cpuPercent: 200,
    pidsLimit: true,
    pidsLimitDetail: 'ulimit -u 64',
    pidsMax: 64,
    readOnlyRoot: false,
    readOnlyRootDetail: 'none',
    timeoutKill: true,
    outputLimit: true,
    scriptLimit: true,
    staticAnalysis: 'ast',
    bwrapAvailable: false,
    unshareAvailable: true,
    ulimitAvailable: true,
    cgroupUsable: false,
    resourceLimitMode: 'logical',
    workerIsolated: true,
    workerDetail: '独立 worker',
    degraded: [],
    ...overrides,
  };
}

const TEST_LIMITS = {
  timeoutMs: 10_000,
  maxOutputBytes: 1024,
  maxCodeBytes: 1024,
  memoryLimitMb: 2048,
  cpuPercent: 200,
  pidsMax: 64,
};

test('sandbox: L2 走 unshare -n 并叠加 ulimit 内存/进程数', () => {
  const plan = buildSandboxCommand({
    execPath: '/usr/bin/python3',
    scriptPath: '/tmp/work/main.py',
    workDir: '/tmp/work',
    caps: capsOf({}),
    limits: TEST_LIMITS,
    memoryByCgroup: false,
  });
  assert.equal(plan.cmd, 'unshare');
  assert.deepEqual(plan.args.slice(0, 2), ['-n', 'sh']);
  assert.equal(plan.usesUnshare, true);
  assert.equal(plan.usesBubblewrap, false);
  assert.equal(plan.usesUlimitMemory, true);
  assert.equal(plan.usesUlimitPids, true);
  const shellScript = plan.args[3];
  assert.match(shellScript, /ulimit -v 2097152/);
  assert.match(shellScript, /ulimit -u 64/);
});

test('sandbox: L3 走 bubblewrap，只读根 + 私有工作目录 + 强制断网', () => {
  const plan = buildSandboxCommand({
    execPath: '/usr/bin/python3',
    scriptPath: '/tmp/work/main.py',
    workDir: '/tmp/work',
    caps: capsOf({ level: 'L3_bubblewrap', readOnlyRoot: true, bwrapAvailable: true }),
    limits: TEST_LIMITS,
    memoryByCgroup: false,
  });
  assert.equal(plan.cmd, 'bwrap');
  assert.equal(plan.usesBubblewrap, true);
  assert.ok(plan.args.includes('--ro-bind'));
  assert.ok(plan.args.includes('--unshare-net'));
  assert.ok(plan.args.includes('--unshare-pid'));
  assert.ok(plan.args.includes('--tmpfs'));
  assert.ok(plan.args.includes('--die-with-parent'));
  assert.deepEqual(plan.args.slice(plan.args.indexOf('--bind'), plan.args.indexOf('--bind') + 3), ['--bind', '/tmp/work', '/work']);
  assert.equal(plan.scriptPathInSandbox, '/work/main.py');
  assert.match(plan.args[plan.args.indexOf('-c') + 1], /ulimit -v/);
});

test('sandbox: L4 内存交给 cgroup，不再叠加 ulimit -v（避免误杀）', () => {
  const plan = buildSandboxCommand({
    execPath: '/usr/bin/python3',
    scriptPath: '/tmp/work/main.py',
    workDir: '/tmp/work',
    caps: capsOf({ level: 'L4_cgroup', readOnlyRoot: true, bwrapAvailable: true, cgroupUsable: true, cpuLimit: true }),
    limits: TEST_LIMITS,
    memoryByCgroup: true,
  });
  assert.equal(plan.cmd, 'bwrap');
  assert.equal(plan.level, 'L4_cgroup');
  assert.equal(plan.usesUlimitMemory, false);
  assert.equal(plan.usesUlimitPids, true);
  assert.doesNotMatch(plan.args[plan.args.indexOf('-c') + 1], /ulimit -v/);
});

test('sandbox: Windows/无命名空间时降为 L1，不拼任何包装命令', () => {
  const plan = buildSandboxCommand({
    execPath: 'C:\\python.exe',
    scriptPath: 'C:\\tmp\\main.py',
    workDir: 'C:\\tmp',
    caps: capsOf({
      platform: 'win32',
      level: 'L1_process',
      networkIsolation: false,
      memoryLimit: false,
      pidsLimit: false,
      unshareAvailable: false,
      ulimitAvailable: false,
    }),
    limits: TEST_LIMITS,
    memoryByCgroup: false,
  });
  assert.equal(plan.cmd, 'C:\\python.exe');
  assert.deepEqual(plan.args, ['C:\\tmp\\main.py']);
  assert.equal(plan.level, 'L1_process');
  assert.equal(plan.usesUlimitMemory, false);
});

test('sandbox: ulimit 缺失时如实标注内存/进程数未生效', () => {
  const plan = buildSandboxCommand({
    execPath: '/usr/bin/python3',
    scriptPath: '/tmp/work/main.py',
    workDir: '/tmp/work',
    caps: capsOf({ ulimitAvailable: false, pidsLimit: false, memoryLimit: false }),
    limits: TEST_LIMITS,
    memoryByCgroup: false,
  });
  assert.equal(plan.usesUlimitMemory, false);
  assert.equal(plan.usesUlimitPids, false);
  // 能力矩阵里已无内存/进程数上限，命令不再拼接对应 ulimit（不假装限制已生效）
  assert.equal(plan.cmd, 'unshare');
  assert.doesNotMatch(plan.args[3], /ulimit/);
});

test('sandbox: 运行期 cgroup 失败时等级降为 L3 且能力标注为未生效', () => {
  const caps = capsOf({
    level: 'L4_cgroup',
    readOnlyRoot: true,
    bwrapAvailable: true,
    cgroupUsable: true,
    cpuLimit: true,
  });
  const degraded = degradeSandbox(caps, ['cgroup v2 挂载失败：permission denied'], {
    level: 'L3_bubblewrap',
    networkIsolation: true,
    memoryLimit: false,
    cpuLimit: false,
    pidsLimit: true,
    readOnlyRoot: true,
  });
  assert.equal(degraded.level, 'L3_bubblewrap');
  assert.equal(degraded.cpuLimit, false);
  assert.equal(degraded.memoryLimit, false);
  assert.equal(degraded.readOnlyRoot, true);
  assert.ok(degraded.degraded.some((item) => item.includes('挂载失败')));
  assert.match(degraded.cpuLimitDetail, /未生效/);
});

test('sandbox: 等级名称与内存下限（防止科学计算库被误杀）', () => {
  assert.match(isolationLevelName('L4_cgroup'), /cgroup/);
  assert.match(isolationLevelName('L1_process'), /进程/);
  const limits = getCodeExecLimits();
  assert.ok(limits.memoryLimitMb >= 256, '内存下限必须 >= 256MiB');
  assert.ok(limits.pidsMax >= 8);
  assert.ok(limits.cpuPercent >= 25);
});

// ========== 独立 worker：拆进程 / 超限杀进程 / 降级路径 ==========

const JS_ECHO = `let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const payload = JSON.parse(raw);
process.stdout.write(JSON.stringify({ echoed: payload.context.query }));
`;

test('sandbox worker: 执行在独立 worker 进程中完成（pid 不同于主进程）', async () => {
  const res = await executeCode({
    language: 'javascript',
    code: JS_ECHO,
    context: { query: 'worker-ok' },
    timeoutMs: 5000,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.deepEqual(res.output, { echoed: 'worker-ok' });
  assert.ok(res.worker, '必须返回 worker 元信息');
  assert.equal(res.worker?.isolated, true);
  assert.ok(Number.isFinite(res.worker?.pid ?? NaN), 'worker 必须有 pid');
  assert.notEqual(res.worker?.pid, process.pid, '执行进程不能是主进程');
  assert.equal(res.worker?.reaped, true);
});

test('sandbox worker: 超时强制杀掉 worker 与脚本进程并返回 CODE_TIMEOUT', async () => {
  const started = Date.now();
  const res = await executeCode({
    language: 'javascript',
    code: 'while (true) {}\n',
    context: {},
    timeoutMs: 400,
  });
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.code, 'CODE_TIMEOUT');
  assert.ok(Date.now() - started < 8000, '超时后应被看门狗及时回收');
  assert.equal(res.worker?.reaped, true);
});

test('sandbox worker: worker 崩溃不影响主进程，并自动回收后继续服务', async () => {
  const events: string[] = [];
  const crashed = await executeCode(
    { language: 'javascript', code: JS_ECHO, context: { query: 'x' }, timeoutMs: 5000 },
    { worker: 'crash', onAudit: (e) => { events.push(e.action); } },
  );
  assert.equal(crashed.ok, false);
  if (crashed.ok) return;
  assert.equal(crashed.code, 'CODE_EXEC_FAILED');
  assert.match(crashed.message, /worker/);
  assert.equal(crashed.worker?.crashed, true);
  assert.ok(events.includes('sandbox.worker_crashed'), 'worker 崩溃必须记审计');

  // 主进程仍存活，后续执行正常（自动回收后可继续服务）
  const ok = await executeCode({
    language: 'javascript',
    code: JS_ECHO,
    context: { query: 'after-crash' },
    timeoutMs: 5000,
  });
  assert.equal(ok.ok, true);
  if (!ok.ok) return;
  assert.deepEqual(ok.output, { echoed: 'after-crash' });
});

test('sandbox worker: 资源超限分类（内存 OOM / 进程数触顶 / CPU 配额耗尽）', () => {
  const memory = classifyResourceLimit({
    cgroup: { attached: true, oomKill: 1, pidsMaxHit: 0, cpuThrottled: 0 },
  });
  assert.equal(memory.exceeded, true);
  assert.equal(memory.resource, 'memory');
  assert.match(memory.detail ?? '', /OOM/);

  const pids = classifyResourceLimit({
    cgroup: { attached: true, oomKill: 0, pidsMaxHit: 3, cpuThrottled: 0 },
  });
  assert.equal(pids.resource, 'pids');

  const cpu = classifyResourceLimit({
    timedOut: true,
    cgroup: { attached: true, oomKill: 0, pidsMaxHit: 0, cpuThrottled: 5 },
  });
  assert.equal(cpu.resource, 'cpu');

  const none = classifyResourceLimit({
    cgroup: { attached: true, oomKill: 0, pidsMaxHit: 0, cpuThrottled: 0 },
  });
  assert.equal(none.exceeded, false);

  const notAttached = classifyResourceLimit({
    cgroup: { attached: false, oomKill: 9, pidsMaxHit: 9, cpuThrottled: 9 },
  });
  assert.equal(notAttached.exceeded, false, 'cgroup 未挂载时不能误报超限');
});

test('sandbox: 无 cgroup 时降级为逻辑限制并明确告警，执行仍可用', async () => {
  resetSandboxCapabilitiesForTest();
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((a) => String(a)).join(' '));
  };
  try {
    const caps = await getSandboxCapabilities();
    if (!caps.cgroupUsable) {
      assert.equal(caps.resourceLimitMode, 'logical');
      assert.ok(
        caps.degraded.some((item) => /cgroup|cgroup v2/i.test(item)),
        '降级原因必须如实暴露',
      );
      assert.ok(
        warnings.some((w) => /cgroup/i.test(w)),
        'cgroup 不可用时必须输出明确告警',
      );
    }
    assert.equal(resolveResourceLimitMode({ cgroupUsable: true }), 'cgroup');
    assert.equal(resolveResourceLimitMode({ cgroupUsable: false }), 'logical');

    const events: string[] = [];
    const res = await executeCode(
      { language: 'javascript', code: JS_ECHO, context: { query: 'degraded' }, timeoutMs: 5000 },
      { onAudit: (e) => { events.push(e.action); } },
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.deepEqual(res.output, { echoed: 'degraded' });
    assert.equal(
      res.worker?.resourceLimitMode,
      caps.cgroupUsable ? 'cgroup' : 'logical',
      '结果必须标注实际生效的限制方式',
    );
    if (!caps.cgroupUsable) {
      assert.ok(events.includes('sandbox.cgroup_unavailable'), '降级路径必须记审计');
    }
  } finally {
    console.warn = originalWarn;
    resetSandboxCapabilitiesForTest();
  }
});

test('sandbox worker: worker 启动失败时回退主进程执行并明确标注', async () => {
  const events: string[] = [];
  const res = await executeCode(
    { language: 'javascript', code: JS_ECHO, context: { query: 'fallback' }, timeoutMs: 5000 },
    { worker: 'off', onAudit: (e) => { events.push(e.action); } },
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.deepEqual(res.output, { echoed: 'fallback' });
  assert.equal(res.worker?.isolated, false);
  assert.ok((res.worker?.fallbackReason ?? '').length > 0);
  assert.ok(events.includes('sandbox.worker_unavailable'), '回退必须记审计');
});

test('sandbox worker: runChildInWorker 对不存在的命令返回结构化 spawn 错误而非崩溃', async () => {
  const outcome = await runChildInWorker(
    { cmd: '__definitely_missing_cmd__', args: [] },
    process.cwd(),
    '{}',
    { ...getCodeExecLimits(), timeoutMs: 2000 },
    { enabled: false, dir: '' },
  );
  assert.equal(outcome.worker?.isolated, true);
  assert.equal(outcome.worker?.reaped, true);
  assert.equal((outcome.spawnError as NodeJS.ErrnoException | undefined)?.code, 'ENOENT');
});
