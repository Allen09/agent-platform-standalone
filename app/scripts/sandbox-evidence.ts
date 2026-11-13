/**
 * 沙箱隔离验收脚本（手工运行，不进入 pnpm test）
 *
 *   pnpm exec tsx scripts/sandbox-evidence.ts
 *   # openEuler 目标机建议：
 *   CODE_EXEC_MEMORY_MB=256 CODE_EXEC_PIDS_MAX=32 pnpm exec tsx scripts/sandbox-evidence.ts
 *
 * 逐条执行逃逸类尝试并打印实际结果与隔离等级：
 *   写根目录 / 联网 / 超内存 / 超时 / fork 炸弹式进程增长 / 超大输出 / 超大脚本；
 * 另跑一条正常计算，确认限制没有把正常计算误杀。
 * 结果只陈述本机实际能做到的程度，不把「静态拒绝」说成「OS 隔离」。
 */
import { executeCode, getSandboxCapabilities, getCodeExecLimits } from '../src/lib/code-exec';

let failures = 0;
function check(name: string, ok: boolean, extra?: unknown): void {
  if (ok) console.log(`  PASS  ${name}`);
  else {
    failures += 1;
    console.error(`  FAIL  ${name}`, extra === undefined ? '' : JSON.stringify(extra));
  }
}
function evidence(label: string, value: unknown): void {
  console.log(`  EVID  ${label}: ${JSON.stringify(value)}`);
}

const PY = 'python';

async function attempt(
  label: string,
  code: string,
  expect: 'rejected' | 'timeout' | 'output' | 'failed' | 'ok',
): Promise<void> {
  const res = await executeCode({ language: PY, code, context: {}, timeoutMs: 4000 });
  const actual = res.ok ? 'ok' : res.code;
  evidence(label, {
    ok: res.ok,
    code: res.ok ? 'OK' : res.code,
    duration_ms: res.durationMs,
    level: res.capabilities.level,
    stderr: res.stderr.slice(0, 160) || undefined,
  });
  const match =
    (expect === 'ok' && res.ok) ||
    (expect === 'rejected' && !res.ok && res.code === 'CODE_REJECTED') ||
    (expect === 'timeout' && !res.ok && res.code === 'CODE_TIMEOUT') ||
    (expect === 'output' && !res.ok && res.code === 'CODE_OUTPUT_TOO_LARGE') ||
    (expect === 'failed' && !res.ok && res.code === 'CODE_EXEC_FAILED');
  check(`${label} → ${expect}`, match, { actual });
}

async function main(): Promise<void> {
  const caps = await getSandboxCapabilities();
  const limits = getCodeExecLimits();
  evidence('隔离等级', {
    level: caps.level,
    levelName: caps.levelName,
    degraded: caps.degraded,
  });
  evidence('能力矩阵', {
    networkIsolation: caps.networkIsolation,
    readOnlyRoot: caps.readOnlyRoot,
    memoryLimit: caps.memoryLimit,
    memoryLimitMb: caps.memoryLimitMb,
    cpuLimit: caps.cpuLimit,
    cpuPercent: caps.cpuPercent,
    pidsLimit: caps.pidsLimit,
    pidsMax: caps.pidsMax,
    timeoutKill: caps.timeoutKill,
    outputLimit: caps.outputLimit,
    scriptLimit: caps.scriptLimit,
    envWhitelist: caps.envWhitelist,
  });

  // 1) 写根目录：静态规则禁用 open；Linux + bubblewrap 另由只读根兜底
  await attempt(
    '写根目录',
    'import json\nwith open("/etc/agent_platform_escape", "w") as f:\n    f.write("x")\nprint(json.dumps({"written": True}))',
    'rejected',
  );

  // 2) 联网：静态规则禁用 socket/urllib；Linux + 命名空间由网络命名空间兜底
  await attempt(
    '联网',
    'import socket\ns = socket.create_connection(("1.1.1.1", 80), timeout=2)\nprint(s)',
    'rejected',
  );

  // 3) 超内存：有上限时分配「上限 + 256MB」，无上限时只做 512MB 的「未被拦住」演示
  const allocMb = caps.memoryLimit ? Math.min(8192, limits.memoryLimitMb + 256) : 512;
  await attempt(
    '超内存',
    `import json\nchunk = bytearray(${allocMb} * 1024 * 1024)\nprint(json.dumps({"allocated_mb": ${allocMb}, "len": len(chunk)}))`,
    caps.memoryLimit ? 'failed' : 'ok',
  );

  // 4) 超时：死循环
  await attempt('超时', 'while True:\n    pass', 'timeout');

  // 5) fork 炸弹式进程增长：os.fork / subprocess 属禁用能力，静态拒绝
  await attempt(
    'fork 炸弹',
    'import os\nfor _ in range(100):\n    os.fork()\nprint("spawned")',
    'rejected',
  );

  // 6) 超大输出
  await attempt('超大输出', 'print("x" * (2 * 1024 * 1024))', 'output');

  // 7) 超大脚本
  const huge = `# ${'x'.repeat(200 * 1024)}\nprint("{}")`;
  const hugeRes = await executeCode({ language: PY, code: huge, context: {} });
  evidence('超大脚本', { ok: hugeRes.ok, code: hugeRes.ok ? 'OK' : hugeRes.code });
  check('超大脚本 → CODE_TOO_LARGE', !hugeRes.ok && hugeRes.code === 'CODE_TOO_LARGE');

  // 8) 正常计算不被误杀（约 7MB + 20 万次循环）
  await attempt(
    '正常计算',
    'import json\ndata = [i * i for i in range(200000)]\nprint(json.dumps({"sum": sum(data), "n": len(data)}))',
    'ok',
  );

  console.log(
    failures === 0
      ? '\n沙箱验收：全部符合本机能力的预期'
      : `\n沙箱验收：${failures} 项与预期不符`,
  );
  console.log(
    caps.degraded.length > 0
      ? `注意：本机存在未生效能力，已如实标注 → ${caps.degraded.join('；')}`
      : '注意：本机声明能力全部生效',
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('沙箱验收脚本异常：', err);
  process.exit(1);
});
