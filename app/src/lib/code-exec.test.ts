import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeCode,
  buildSandboxCommand,
  degradeSandbox,
  executeCode,
  getCodeExecLimits,
  isolationLevelName,
  pythonExecPath,
  resetInterpreterCacheForTest,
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
