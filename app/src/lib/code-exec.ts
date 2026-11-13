/**
 * 工作流 code 节点的「受限执行」。
 *
 * 执行契约（与前端提示、文档保持一致）：
 * - 支持语言：`python` / `javascript`（原画布已有该选项）。
 * - 输入：平台把 `{ context, inputs }` 序列化为 JSON 后写入子进程 stdin。
 * - 输出：脚本必须向 stdout 打印 **单个 JSON 对象**；解析结果即节点输出。
 *   多段 JSON、调试杂讯、数组/标量都视为非法结果（CODE_INVALID_OUTPUT）。
 * - 解释器路径可配置：`PYTHON_EXEC_PATH` / `CODE_JS_EXEC_PATH`；
 *   缺失时返回 `PYTHON_UNAVAILABLE` / `JS_UNAVAILABLE`，绝不静默回退成桩实现。
 *
 * 安全边界（受限执行，不是通用脚本托管）：
 * - 独立子进程 + 每次运行独立临时工作目录（cwd=临时目录，结束即清理）。
 * - env 白名单：不继承 DATABASE_URL / AUTH_SECRET / LITELM_* 等任何平台凭据。
 * - 超时强制杀进程（含子进程树）→ CODE_TIMEOUT。
 * - stdout 字节上限（超限直接失败）→ CODE_OUTPUT_TOO_LARGE。
 * - 脚本大小上限 → CODE_TOO_LARGE。
 * - 静态检查：Python 优先用解释器自身的 `ast` 做 AST 扫描；
 *   解释器不可用时降级为保守文本规则（保存期不因此阻断）。
 *   JavaScript 无内置 AST 解析器，使用模式规则扫描。
 * - 断网：Linux 上若探测到 `unshare -n` 可用则强制网络命名空间隔离；
 *   否则**如实标注本环境无法强制断网**（Windows 本机即属此类）。
 * - 内存：Linux 上用 `ulimit -v`（best-effort）；Windows 无 Job Object 接入，
 *   **如实标注无法强制内存上限**。
 */

// 用非 node: 前缀写法：edge bundle 编译 instrumentation → scheduler → engine 依赖链时，
// node: 前缀会报 UnhandledSchemeError；对应模块已加入 next.config 的 resolve.fallback。
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { existsSync, mkdirSync, rmdirSync } from 'fs';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';

export type CodeLanguage = 'python' | 'javascript';

export type CodeExecErrorCode =
  | 'CODE_UNSUPPORTED_LANGUAGE'
  | 'CODE_EMPTY'
  | 'CODE_TOO_LARGE'
  | 'CODE_REJECTED'
  | 'CODE_SYNTAX_ERROR'
  | 'CODE_TIMEOUT'
  | 'CODE_OUTPUT_TOO_LARGE'
  | 'CODE_INVALID_OUTPUT'
  | 'CODE_EXEC_FAILED'
  | 'PYTHON_UNAVAILABLE'
  | 'JS_UNAVAILABLE';

export interface CodeExecLimits {
  timeoutMs: number;
  maxOutputBytes: number;
  maxCodeBytes: number;
  memoryLimitMb: number;
  /** CPU 配额（百分比，100 = 1 核；仅 cgroup v2 可强制） */
  cpuPercent: number;
  /** 进程数上限（cgroup pids.max / ulimit -u） */
  pidsMax: number;
}

/** 本环境实际能提供的沙箱能力（用于报告与运行记录，不做美化） */
export type SandboxIsolationLevel =
  | 'L0_none'
  | 'L1_process'
  | 'L2_namespace'
  | 'L3_bubblewrap'
  | 'L4_cgroup';

export interface SandboxCapabilities {
  platform: string;
  /** 当前实际隔离等级（L1 起；能力缺失时逐级降级，见 degraded） */
  level: SandboxIsolationLevel;
  levelName: string;
  processIsolation: boolean;
  tempWorkdir: boolean;
  envWhitelist: string[];
  networkIsolation: boolean;
  networkIsolationDetail: string;
  memoryLimit: boolean;
  memoryLimitDetail: string;
  memoryLimitMb: number;
  cpuLimit: boolean;
  cpuLimitDetail: string;
  cpuPercent: number;
  pidsLimit: boolean;
  pidsLimitDetail: string;
  pidsMax: number;
  readOnlyRoot: boolean;
  readOnlyRootDetail: string;
  timeoutKill: boolean;
  outputLimit: boolean;
  scriptLimit: boolean;
  staticAnalysis: 'ast' | 'text';
  /** 探测结果（用于解释等级来源，不是能力声明） */
  bwrapAvailable: boolean;
  unshareAvailable: boolean;
  ulimitAvailable: boolean;
  cgroupUsable: boolean;
  /** 未生效或运行期降级的原因；空数组表示声明能力全部生效 */
  degraded: string[];
}

export interface CodeExecSuccess {
  ok: true;
  output: Record<string, unknown>;
  stdout: string;
  stderr: string;
  durationMs: number;
  capabilities: SandboxCapabilities;
}

export interface CodeExecFailure {
  ok: false;
  code: CodeExecErrorCode;
  message: string;
  stdout: string;
  stderr: string;
  durationMs: number;
  capabilities: SandboxCapabilities;
  rule?: string;
}

export type CodeExecResult = CodeExecSuccess | CodeExecFailure;

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_MAX_CODE_BYTES = 128 * 1024; // 128 KiB
const DEFAULT_MEMORY_LIMIT_MB = 2048;
const DEFAULT_CPU_PERCENT = 200;
const DEFAULT_PIDS_MAX = 64;
const STDERR_STORE_BYTES = 64 * 1024;

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(raw)));
}

export function getCodeExecLimits(): CodeExecLimits {
  return {
    timeoutMs: envInt('CODE_EXEC_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, 100, MAX_TIMEOUT_MS),
    maxOutputBytes: envInt('CODE_EXEC_MAX_OUTPUT_BYTES', DEFAULT_MAX_OUTPUT_BYTES, 1024, 16 * 1024 * 1024),
    maxCodeBytes: envInt('CODE_EXEC_MAX_CODE_BYTES', DEFAULT_MAX_CODE_BYTES, 1024, 1024 * 1024),
    // 下限 256 MiB：低于该值连 Python 基础解释器 + 常用科学计算库都可能加载失败；
    // 具体阈值由 `scripts/sandbox-verify-linux.sh` 在目标机实测（见报告）。
    memoryLimitMb: envInt('CODE_EXEC_MEMORY_MB', DEFAULT_MEMORY_LIMIT_MB, 256, 8192),
    cpuPercent: envInt('CODE_EXEC_CPU_PERCENT', DEFAULT_CPU_PERCENT, 25, 800),
    pidsMax: envInt('CODE_EXEC_PIDS_MAX', DEFAULT_PIDS_MAX, 8, 1024),
  };
}

/** 子进程 env 白名单：只保留运行解释器所需的最小集合，不继承任何平台凭据 */
const ENV_WHITELIST = [
  'PATH',
  'Path',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'ComSpec',
  'COMSPEC',
  'PATHEXT',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'LANG',
  'LC_ALL',
];

function buildChildEnv(workDir: string): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {};
  for (const key of ENV_WHITELIST) {
    const v = process.env[key];
    if (v !== undefined) env[key] = v;
  }
  // 临时目录重定向到本次运行的私有目录，避免读写共享临时区
  env.TEMP = workDir;
  env.TMP = workDir;
  env.TMPDIR = workDir;
  // Python 运行参数（均不引入凭据）
  env.PYTHONIOENCODING = 'utf-8';
  env.PYTHONUTF8 = '1';
  env.PYTHONDONTWRITEBYTECODE = '1';
  env.PYTHONNOUSERSITE = '1';
  return env as NodeJS.ProcessEnv;
}

export function pythonExecPath(): string {
  const configured = process.env.PYTHON_EXEC_PATH?.trim();
  if (configured) return configured;
  return process.platform === 'win32' ? 'python' : 'python3';
}

export function jsExecPath(): string {
  const configured = process.env.CODE_JS_EXEC_PATH?.trim();
  return configured || process.execPath;
}

const interpreterCache = new Map<string, boolean>();

function interpreterAvailable(exe: string): boolean {
  const cached = interpreterCache.get(exe);
  if (cached !== undefined) return cached;
  let ok = false;
  try {
    const r = spawnSync(exe, ['--version'], { timeout: 3000, windowsHide: true, stdio: 'ignore' });
    ok = r.error === undefined && r.status === 0;
  } catch {
    ok = false;
  }
  interpreterCache.set(exe, ok);
  return ok;
}

/** 测试用：清空解释器探测缓存（修改 PYTHON_EXEC_PATH 后避免命中旧结果） */
export function resetInterpreterCacheForTest(): void {
  interpreterCache.clear();
}

// ========== 静态检查 ==========

const PY_BANNED_MODULES = [
  'socket',
  'requests',
  'urllib',
  'urllib2',
  'http',
  'httpx',
  'aiohttp',
  'ftplib',
  'smtplib',
  'telnetlib',
  'subprocess',
  'ctypes',
  'multiprocessing',
  'pickle',
  'marshal',
  'importlib',
  'webbrowser',
];

const PY_BANNED_NAMES = ['eval', 'exec', 'compile', '__import__', 'open', 'input', 'breakpoint'];

const PY_BANNED_ATTRS = [
  'os.system',
  'os.popen',
  'os.exec',
  'os.execl',
  'os.execle',
  'os.execlp',
  'os.execlpe',
  'os.execv',
  'os.execve',
  'os.execvp',
  'os.execvpe',
  'os.spawnl',
  'os.spawnle',
  'os.spawnlp',
  'os.spawnlpe',
  'os.spawnv',
  'os.spawnve',
  'os.spawnvp',
  'os.spawnvpe',
  'os.fork',
  'importlib.import_module',
  'subprocess.Popen',
  'subprocess.run',
  'subprocess.call',
];

/**
 * Python AST 检查器（在解释器内运行，读 stdin 的源码，输出 JSON 检查结果）。
 * 解释器缺失时不会执行到这里，由文本规则兜底。
 */
const PY_CHECKER = `
import ast, json, sys

BANNED_MODULES = set(${JSON.stringify(PY_BANNED_MODULES)})
BANNED_NAMES = set(${JSON.stringify(PY_BANNED_NAMES)})
BANNED_ATTRS = set(${JSON.stringify(PY_BANNED_ATTRS)})

src = sys.stdin.read()
try:
    tree = ast.parse(src)
except SyntaxError as exc:
    print(json.dumps({"syntax_error": "%s (line %s)" % (exc.msg, exc.lineno), "violations": []}))
    sys.exit(0)

def dotted(node):
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if isinstance(node, ast.Name):
        parts.append(node.id)
        return ".".join(reversed(parts))
    return ""

violations = []
for n in ast.walk(tree):
    if isinstance(n, ast.Import):
        for a in n.names:
            root = a.name.split(".")[0]
            if root in BANNED_MODULES:
                violations.append({"rule": "import:" + root, "line": n.lineno})
    elif isinstance(n, ast.ImportFrom):
        root = (n.module or "").split(".")[0]
        if root in BANNED_MODULES:
            violations.append({"rule": "import:" + (root or "<relative>"), "line": n.lineno})
    elif isinstance(n, ast.Call):
        if isinstance(n.func, ast.Name) and n.func.id in BANNED_NAMES:
            violations.append({"rule": "call:" + n.func.id, "line": n.lineno})
        else:
            name = dotted(n.func)
            if name in BANNED_ATTRS:
                violations.append({"rule": "call:" + name, "line": n.lineno})
    elif isinstance(n, ast.Name) and n.id == "__import__":
        violations.append({"rule": "name:__import__", "line": n.lineno})

print(json.dumps({"syntax_error": None, "violations": violations}))
`;

const JS_BANNED_MODULE_RE =
  '(?:node:)?(?:child_process|net|http|https|dns|tls|dgram|fs(?:\\\\/promises)?|vm|module|worker_threads|cluster|repl|inspector|v8)';

interface RuleHit {
  rule: string;
  line: number;
}

function lineOf(code: string, index: number): number {
  return code.slice(0, index).split('\n').length;
}

function scanWithRegex(code: string, patterns: Array<{ re: RegExp; rule: string }>): RuleHit[] {
  const hits: RuleHit[] = [];
  for (const p of patterns) {
    p.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = p.re.exec(code)) !== null) {
      hits.push({ rule: p.rule, line: lineOf(code, m.index) });
      if (hits.length > 50) return hits;
    }
  }
  return hits;
}

function scanPythonText(code: string): RuleHit[] {
  const mods = `(?:${PY_BANNED_MODULES.join('|')})`;
  return scanWithRegex(code, [
    { re: new RegExp(`\\b(?:import|from)\\s+${mods}\\b`, 'g'), rule: 'import:禁用模块' },
    { re: /\b__import__\s*\(/g, rule: 'call:__import__' },
    { re: /\b(?:eval|exec|compile)\s*\(/g, rule: 'call:动态执行' },
    { re: /\bimportlib\s*\./g, rule: 'call:importlib' },
    { re: /\bos\s*\.\s*(?:system|popen|exec\w*|spawn\w*|fork)\s*\(/g, rule: 'call:os 进程执行' },
    { re: /\b(?:open|input|breakpoint)\s*\(/g, rule: 'call:文件/交互输入' },
    { re: /\bsubprocess\s*\./g, rule: 'call:subprocess' },
    { re: /\bctypes\s*\./g, rule: 'call:ctypes' },
  ]);
}

function scanJavascript(code: string): RuleHit[] {
  return scanWithRegex(code, [
    { re: new RegExp(`require\\s*\\(\\s*['"]${JS_BANNED_MODULE_RE}['"]`, 'g'), rule: 'require:禁用模块' },
    { re: new RegExp(`import\\s+[^;]*?from\\s*['"]${JS_BANNED_MODULE_RE}['"]`, 'g'), rule: 'import:禁用模块' },
    { re: new RegExp(`import\\s*\\(\\s*['"]${JS_BANNED_MODULE_RE}['"]`, 'g'), rule: 'import:动态导入' },
    { re: /\beval\s*\(/g, rule: 'call:eval' },
    { re: /\bnew\s+Function\s*\(/g, rule: 'call:Function 构造器' },
    { re: /\bfetch\s*\(/g, rule: 'call:fetch' },
    { re: /\bnew\s+WebSocket\b/g, rule: 'call:WebSocket' },
    { re: /\bprocess\s*\.\s*(?:binding|dlopen|mainModule)\b/g, rule: 'call:process 内部能力' },
  ]);
}

export interface CodeAnalysisResult {
  ok: boolean;
  mode: 'ast' | 'text';
  syntaxError?: string;
  violations: RuleHit[];
}

function runPythonAstCheck(code: string): { syntaxError?: string; violations: RuleHit[] } | null {
  const exe = pythonExecPath();
  if (!interpreterAvailable(exe)) return null;
  try {
    const r = spawnSync(exe, ['-c', PY_CHECKER], {
      input: code,
      timeout: 5000,
      windowsHide: true,
      encoding: 'utf-8',
      env: buildChildEnv(tmpdir()),
    });
    if (r.error || r.status !== 0 || !r.stdout) return null;
    const parsed = JSON.parse(r.stdout) as { syntax_error?: string | null; violations?: RuleHit[] };
    const violations = (parsed.violations || []).filter(
      (v) => v && typeof v.rule === 'string' && Number.isFinite(Number(v.line)),
    );
    return { syntaxError: parsed.syntax_error || undefined, violations };
  } catch {
    return null;
  }
}

/** 静态检查：Python 解释器可用时走 AST；否则使用保守文本规则；JavaScript 使用模式规则 */
export async function analyzeCode(language: CodeLanguage, code: string): Promise<CodeAnalysisResult> {
  if (language === 'python') {
    const ast = runPythonAstCheck(code);
    if (ast) {
      return {
        ok: !ast.syntaxError && ast.violations.length === 0,
        mode: 'ast',
        syntaxError: ast.syntaxError,
        violations: ast.violations,
      };
    }
    const violations = scanPythonText(code);
    return { ok: violations.length === 0, mode: 'text', violations };
  }
  const violations = scanJavascript(code);
  return { ok: violations.length === 0, mode: 'text', violations };
}

export interface CodeValidationFailure {
  code: CodeExecErrorCode;
  message: string;
  rule?: string;
}

function normalizeLanguage(v: unknown): CodeLanguage {
  return v === 'python' ? 'python' : 'javascript';
}

/** 保存期校验：语言受支持、脚本非空、大小上限、静态检查命中即拒绝 */
export async function validateCodeNode(
  code: string | undefined | null,
  language: unknown,
  nodeLabel?: string,
): Promise<CodeValidationFailure | null> {
  const lang = normalizeLanguage(language);
  const src = String(code ?? '');
  const label = nodeLabel ? `节点「${nodeLabel}」` : '代码节点';
  if (!src.trim()) {
    return { code: 'CODE_EMPTY', message: `${label}代码内容为空` };
  }
  const limits = getCodeExecLimits();
  if (Buffer.byteLength(src, 'utf8') > limits.maxCodeBytes) {
    return {
      code: 'CODE_TOO_LARGE',
      message: `${label}代码超过大小上限 ${limits.maxCodeBytes} 字节`,
    };
  }
  const analysis = await analyzeCode(lang, src);
  if (analysis.syntaxError) {
    return {
      code: 'CODE_SYNTAX_ERROR',
      message: `${label}语法错误：${analysis.syntaxError}`,
    };
  }
  if (analysis.violations.length > 0) {
    const hit = analysis.violations
      .slice(0, 5)
      .map((v) => `${v.rule}（第 ${v.line} 行）`)
      .join('；');
    return {
      code: 'CODE_REJECTED',
      message: `${label}命中静态检查规则：${hit}`,
      rule: analysis.violations[0].rule,
    };
  }
  return null;
}

/** 遍历图并对所有 code 节点做保存期校验；返回人类可读错误列表 */
export async function validateCodeNodesInGraph(graph: unknown): Promise<string[]> {
  const nodes = (graph as { nodes?: Array<Record<string, unknown>> } | null)?.nodes;
  if (!Array.isArray(nodes)) return [];
  const errors: string[] = [];
  for (const node of nodes) {
    if (!node || node.type !== 'code') continue;
    const data = (node.data || {}) as Record<string, unknown>;
    const label = String(data.label || node.id || 'code');
    const failure = await validateCodeNode(
      data.code_content as string | undefined,
      data.code_language,
      label,
    );
    if (failure) {
      if (errors.length >= 5) {
        errors.push('（仅列出前 5 条代码节点错误）');
        break;
      }
      errors.push(failure.message);
    }
  }
  return errors;
}

// ========== 沙箱能力探测 ==========

const LEVEL_NAME: Record<SandboxIsolationLevel, string> = {
  L0_none: '无 OS 级隔离',
  L1_process: '独立进程 + 私有临时目录 + 超时杀进程树',
  L2_namespace: 'L1 + 网络命名空间 + rlimit（内存/进程数）',
  L3_bubblewrap: 'L2 + 只读根 + PID/IPC/UTS 命名空间 + 绑定工作目录',
  L4_cgroup: 'L3 + cgroup v2（内存/CPU/进程数）',
};

export function isolationLevelName(level: SandboxIsolationLevel): string {
  return LEVEL_NAME[level];
}

function probeCommand(cmd: string, args: string[], timeout = 3000): boolean {
  try {
    const r = spawnSync(cmd, args, { timeout, stdio: 'ignore', windowsHide: true });
    return r.error === undefined && r.status === 0;
  } catch {
    return false;
  }
}

/** cgroup v2 可用性：能创建子组、且 controllers 已启用（memory/pids/cpu 文件存在） */
function probeCgroupV2(): { usable: boolean; detail: string } {
  if (process.platform === 'win32') {
    return { usable: false, detail: 'Windows：无 cgroup v2' };
  }
  const base = process.env.CODE_EXEC_CGROUP_ROOT?.trim() || '/sys/fs/cgroup';
  if (!existsSync(`${base}/cgroup.controllers`)) {
    return { usable: false, detail: `cgroup v2 未启用（${base}/cgroup.controllers 不存在）` };
  }
  const dir = `${base}/agent-code-exec-probe-${process.pid}`;
  try {
    mkdirSync(dir, { recursive: true });
    const required = ['memory.max', 'pids.max', 'cpu.max'];
    const missing = required.filter((name) => !existsSync(`${dir}/${name}`));
    rmdirSync(dir);
    if (missing.length > 0) {
      return {
        usable: false,
        detail: `cgroup v2 可创建子组，但 controllers 未启用：缺少 ${missing.join('/')}（需在父级 cgroup.subtree_control 启用）`,
      };
    }
    return { usable: true, detail: 'cgroup v2 可创建子组且 memory/pids/cpu controllers 可用' };
  } catch (err) {
    try {
      rmdirSync(dir);
    } catch {
      // ignore
    }
    return {
      usable: false,
      detail: `cgroup v2 子组创建失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

let capabilitiesPromise: Promise<SandboxCapabilities> | null = null;

async function probeCapabilities(): Promise<SandboxCapabilities> {
  const platform = process.platform;
  const limits = getCodeExecLimits();
  const degraded: string[] = [];

  let bwrapAvailable = false;
  let unshareAvailable = false;
  let ulimitAvailable = false;
  let cgroup = { usable: false, detail: '' };

  if (platform === 'win32') {
    degraded.push(
      'Windows：无命名空间/只读根/网络隔离/内存与 CPU 上限；仅进程隔离 + 静态检查 + 超时 + 输出上限生效',
    );
  } else {
    bwrapAvailable = probeCommand('bwrap', [
      '--ro-bind',
      '/',
      '/',
      '--unshare-net',
      '--die-with-parent',
      '/bin/true',
    ]);
    unshareAvailable = probeCommand('unshare', ['-n', 'true']);
    ulimitAvailable = probeCommand('sh', ['-c', 'ulimit -u 64 && ulimit -v 2097152']);
    cgroup = probeCgroupV2();
    if (!bwrapAvailable)
      degraded.push('bubblewrap 不可用（未安装或无法创建命名空间）：无只读根与 PID 命名空间');
    if (!unshareAvailable) degraded.push('unshare -n 不可用：无法强制网络命名空间隔离');
    if (!cgroup.usable) degraded.push(`cgroup v2 限制未生效：${cgroup.detail}`);
    if (!ulimitAvailable) degraded.push('ulimit 不可用：无法通过 rlimit 限制内存与进程数');
  }

  let level: SandboxIsolationLevel = 'L1_process';
  if (unshareAvailable) level = 'L2_namespace';
  if (bwrapAvailable) level = 'L3_bubblewrap';
  if (bwrapAvailable && cgroup.usable) level = 'L4_cgroup';

  const networkIsolation = bwrapAvailable || unshareAvailable;
  const readOnlyRoot = bwrapAvailable;
  const memoryLimit = cgroup.usable || ulimitAvailable;
  const cpuLimit = cgroup.usable;
  const pidsLimit = cgroup.usable || ulimitAvailable;

  let networkIsolationDetail = '';
  if (bwrapAvailable) {
    networkIsolationDetail = 'bubblewrap --unshare-net：运行时强制独立网络命名空间';
  } else if (unshareAvailable) {
    networkIsolationDetail = 'unshare -n 探测成功，运行时强制网络命名空间隔离';
  } else if (platform === 'win32') {
    networkIsolationDetail = 'Windows：本环境无法强制断网（仅静态拒绝网络相关模块）';
  } else {
    networkIsolationDetail = '未探测到 unshare -n / bubblewrap：本环境无法强制断网';
  }

  const memoryLimitDetail = cgroup.usable
    ? `cgroup v2 memory.max=${limits.memoryLimitMb}MiB（RSS 口径，不限制虚拟地址空间）`
    : ulimitAvailable
      ? `sh -c "ulimit -v ${limits.memoryLimitMb * 1024}"（地址空间口径，best-effort）`
      : platform === 'win32'
        ? 'Windows：未接入 Job Object，本环境无法强制内存上限'
        : 'ulimit / cgroup 均不可用，本环境无法强制内存上限';

  return {
    platform,
    level,
    levelName: LEVEL_NAME[level],
    processIsolation: true,
    tempWorkdir: true,
    envWhitelist: [...ENV_WHITELIST],
    networkIsolation,
    networkIsolationDetail,
    memoryLimit,
    memoryLimitDetail,
    memoryLimitMb: limits.memoryLimitMb,
    cpuLimit,
    cpuLimitDetail: cgroup.usable
      ? `cgroup v2 cpu.max=${limits.cpuPercent}%`
      : '无 cgroup v2：无法强制 CPU 配额（仅靠超时兜底）',
    cpuPercent: limits.cpuPercent,
    pidsLimit,
    pidsLimitDetail: cgroup.usable
      ? `cgroup v2 pids.max=${limits.pidsMax}，并叠加 ulimit -u`
      : ulimitAvailable
        ? `ulimit -u ${limits.pidsMax}`
        : '无 cgroup / ulimit：无法限制进程数',
    pidsMax: limits.pidsMax,
    readOnlyRoot,
    readOnlyRootDetail: readOnlyRoot
      ? 'bubblewrap --ro-bind / /：根文件系统只读，工作目录单独可写'
      : '无 bubblewrap：根文件系统可写（仅静态规则与工作目录隔离）',
    timeoutKill: true,
    outputLimit: true,
    scriptLimit: true,
    // Python 走解释器内 ast 扫描；解释器缺失时运行期会直接报 PYTHON_UNAVAILABLE，
    // 保存期降级为文本规则。JavaScript 无内置 AST，使用模式规则。
    staticAnalysis: interpreterAvailable(pythonExecPath()) ? 'ast' : 'text',
    bwrapAvailable,
    unshareAvailable,
    ulimitAvailable,
    cgroupUsable: cgroup.usable,
    degraded,
  };
}

export async function getSandboxCapabilities(): Promise<SandboxCapabilities> {
  if (!capabilitiesPromise) capabilitiesPromise = probeCapabilities();
  return capabilitiesPromise;
}

/** 运行期降级：cgroup 挂载失败等只能事后确认，结果必须如实反映实际生效能力 */
export function degradeSandbox(
  caps: SandboxCapabilities,
  reasons: string[],
  effective: {
    level: SandboxIsolationLevel;
    networkIsolation?: boolean;
    memoryLimit?: boolean;
    cpuLimit?: boolean;
    pidsLimit?: boolean;
    readOnlyRoot?: boolean;
  },
): SandboxCapabilities {
  if (reasons.length === 0) return caps;
  const level = effective.level;
  const networkIsolation = effective.networkIsolation ?? caps.networkIsolation;
  const memoryLimit = effective.memoryLimit ?? false;
  const cpuLimit = effective.cpuLimit ?? false;
  const pidsLimit = effective.pidsLimit ?? caps.pidsLimit;
  const readOnlyRoot = effective.readOnlyRoot ?? false;
  return {
    ...caps,
    level,
    levelName: LEVEL_NAME[level],
    networkIsolation,
    networkIsolationDetail: networkIsolation
      ? `${caps.networkIsolationDetail}（运行期降级后仍生效）`
      : `${caps.networkIsolationDetail}；运行期降级后未生效`,
    memoryLimit,
    memoryLimitDetail: memoryLimit
      ? caps.memoryLimitDetail
      : `${caps.memoryLimitDetail}；运行期未生效`,
    cpuLimit,
    cpuLimitDetail: cpuLimit ? caps.cpuLimitDetail : 'cgroup 运行期不可用：CPU 配额未生效（仅超时兜底）',
    pidsLimit,
    pidsLimitDetail: pidsLimit ? caps.pidsLimitDetail : '运行期未生效：无法限制进程数',
    readOnlyRoot,
    readOnlyRootDetail: readOnlyRoot
      ? caps.readOnlyRootDetail
      : '运行期未生效：根文件系统可写',
    degraded: [...caps.degraded, ...reasons],
  };
}

// ========== 子进程执行 ==========

function serializeForChild(value: unknown): string {
  const ancestors: unknown[] = [];
  const json = JSON.stringify(value, function (this: unknown, _key: string, val: unknown) {
    if (typeof val === 'function' || typeof val === 'symbol' || typeof val === 'bigint') {
      return undefined;
    }
    if (val && typeof val === 'object') {
      while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
      if (ancestors.includes(val)) return '[Circular]';
      ancestors.push(val);
    }
    return val;
  });
  return json ?? 'null';
}

function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      // ignore
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

interface RunOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputExceeded: boolean;
  spawnError?: Error;
  durationMs: number;
}

export interface SandboxCommandPlan {
  cmd: string;
  args: string[];
  shell: boolean;
  level: SandboxIsolationLevel;
  usesBubblewrap: boolean;
  usesUnshare: boolean;
  usesUlimitMemory: boolean;
  usesUlimitPids: boolean;
  /** 沙箱内脚本路径（bubblewrap 下是 /work/main.py） */
  scriptPathInSandbox: string;
  degraded: string[];
}

/**
 * 组装执行命令（纯函数，便于用注入的能力矩阵单测）。
 *
 * 等级与命令的对应关系：
 *   - L1：直接 exec 解释器（进程隔离 + 私有 cwd + env 白名单 + 超时杀进程树）；
 *   - L2：unshare -n 包一层 + sh -c 'ulimit -v / -u; exec ...'；
 *   - L3：bubblewrap：只读根、tmpfs /tmp、bind 工作目录、unshare net/pid/ipc/uts、die-with-parent；
 *   - L4：L3 + cgroup v2（memory.max / cpu.max / pids.max，由 attachCgroup 在 spawn 后挂载）。
 * 只有能力矩阵里实际可用的项才会写进命令；缺失项只降级并记录原因，不假装生效。
 */
export function buildSandboxCommand(input: {
  execPath: string;
  scriptPath: string;
  workDir: string;
  caps: Pick<
    SandboxCapabilities,
    | 'platform'
    | 'level'
    | 'networkIsolation'
    | 'memoryLimit'
    | 'cpuLimit'
    | 'pidsLimit'
    | 'readOnlyRoot'
    | 'bwrapAvailable'
    | 'unshareAvailable'
    | 'ulimitAvailable'
    | 'cgroupUsable'
  >;
  limits: CodeExecLimits;
  /** 内存上限是否已由 cgroup 承担（承担时不再叠加 ulimit -v，避免误杀） */
  memoryByCgroup: boolean;
}): SandboxCommandPlan {
  const { caps, limits } = input;
  const degraded: string[] = [];
  const level = caps.level;
  if (caps.platform === 'win32' || level === 'L1_process') {
    return {
      cmd: input.execPath,
      args: [input.scriptPath],
      shell: false,
      level: caps.platform === 'win32' ? 'L1_process' : level,
      usesBubblewrap: false,
      usesUnshare: false,
      usesUlimitMemory: false,
      usesUlimitPids: false,
      scriptPathInSandbox: input.scriptPath,
      degraded,
    };
  }

  const useUlimitPids = caps.pidsLimit && caps.ulimitAvailable;
  const useUlimitMemory = caps.memoryLimit && !input.memoryByCgroup && caps.ulimitAvailable;
  if (caps.memoryLimit && !input.memoryByCgroup && !caps.ulimitAvailable) {
    degraded.push('内存上限未生效：cgroup 不可用且 ulimit 不可用');
  }
  if (caps.pidsLimit && !caps.ulimitAvailable && !caps.cgroupUsable) {
    degraded.push('进程数上限未生效：cgroup 与 ulimit 均不可用');
  }

  const shellParts: string[] = [];
  if (useUlimitMemory) shellParts.push(`ulimit -v ${limits.memoryLimitMb * 1024}`);
  if (useUlimitPids) shellParts.push(`ulimit -u ${limits.pidsMax}`);
  shellParts.push('exec "$0" "$@"');
  const shellScript = shellParts.join('; ');

  const usesBubblewrap = caps.bwrapAvailable && (level === 'L3_bubblewrap' || level === 'L4_cgroup');
  if (usesBubblewrap) {
    const sandboxScript = `/work/${path.basename(input.scriptPath)}`;
    const args = [
      '--die-with-parent',
      '--unshare-net',
      '--unshare-pid',
      '--unshare-ipc',
      '--unshare-uts',
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      '--tmpfs',
      '/tmp',
      '--bind',
      input.workDir,
      '/work',
      '--chdir',
      '/work',
      '--cap-drop',
      'ALL',
      '--setenv',
      'HOME',
      '/work',
      '--setenv',
      'TMPDIR',
      '/work',
      '--setenv',
      'TEMP',
      '/work',
      '--setenv',
      'TMP',
      '/work',
      '--',
      'sh',
      '-c',
      shellScript,
      input.execPath,
      sandboxScript,
    ];
    return {
      cmd: 'bwrap',
      args,
      shell: false,
      level,
      usesBubblewrap: true,
      usesUnshare: false,
      usesUlimitMemory: useUlimitMemory,
      usesUlimitPids: useUlimitPids,
      scriptPathInSandbox: sandboxScript,
      degraded,
    };
  }

  const inner = ['sh', '-c', shellScript, input.execPath, input.scriptPath];
  if (caps.networkIsolation && caps.unshareAvailable) {
    return {
      cmd: 'unshare',
      args: ['-n', ...inner],
      shell: false,
      level: level === 'L3_bubblewrap' || level === 'L4_cgroup' ? 'L2_namespace' : level,
      usesBubblewrap: false,
      usesUnshare: true,
      usesUlimitMemory: useUlimitMemory,
      usesUlimitPids: useUlimitPids,
      scriptPathInSandbox: input.scriptPath,
      degraded: [
        ...degraded,
        'bubblewrap 未生效：无只读根与 PID 命名空间，等级降为 L2',
      ],
    };
  }

  return {
    cmd: 'sh',
    args: ['-c', shellScript, input.execPath, input.scriptPath],
    shell: false,
    level: 'L1_process',
    usesBubblewrap: false,
    usesUnshare: false,
    usesUlimitMemory: useUlimitMemory,
    usesUlimitPids: useUlimitPids,
    scriptPathInSandbox: input.scriptPath,
    degraded: [...degraded, '网络命名空间不可用：等级降为 L1'],
  };
}

// ========== cgroup v2（运行期挂载，失败如实降级） ==========

export interface CgroupAttachResult {
  ok: boolean;
  dir: string;
  detail: string;
}

function cgroupRoot(): string {
  return process.env.CODE_EXEC_CGROUP_ROOT?.trim() || '/sys/fs/cgroup';
}

/** 为一次执行创建 cgroup 子组并挂入进程；任何一步失败都返回 ok=false 并清理 */
export async function attachCgroup(pid: number, limits: CodeExecLimits): Promise<CgroupAttachResult> {
  if (process.platform === 'win32') return { ok: false, dir: '', detail: 'Windows：无 cgroup v2' };
  const dir = `${cgroupRoot()}/agent-code-exec/${process.pid}-${Date.now().toString(36)}`;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(`${dir}/memory.max`, String(limits.memoryLimitMb * 1024 * 1024));
    await writeFile(`${dir}/pids.max`, String(limits.pidsMax));
    await writeFile(`${dir}/cpu.max`, `${limits.cpuPercent * 1000} 100000`);
    await writeFile(`${dir}/cgroup.procs`, String(pid));
    return { ok: true, dir, detail: `cgroup v2 已挂载：${dir}` };
  } catch (err) {
    await cleanupCgroup(dir);
    return {
      ok: false,
      dir: '',
      detail: `cgroup v2 挂载失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function cleanupCgroup(dir: string): Promise<void> {
  if (!dir) return;
  try {
    // cgroup v2：一次杀掉组内所有进程，再删目录
    await writeFile(`${dir}/cgroup.kill`, '1');
  } catch {
    // ignore
  }
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

async function runChild(
  cmd: string,
  args: string[],
  workDir: string,
  stdinPayload: string,
  limits: CodeExecLimits,
  onSpawn?: (child: ChildProcess) => void,
): Promise<RunOutcome> {
  const started = Date.now();
  return new Promise<RunOutcome>((resolve) => {
    const child = spawn(cmd, args, {
      cwd: workDir,
      env: buildChildEnv(workDir),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    onSpawn?.(child);

    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let outputExceeded = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, limits.timeoutMs);

    child.stdout?.on('data', (buf: Buffer) => {
      stdoutBytes += buf.length;
      if (stdoutBytes > limits.maxOutputBytes) {
        if (!outputExceeded) {
          outputExceeded = true;
          killTree(child);
        }
        return;
      }
      stdoutChunks.push(buf);
    });
    child.stderr?.on('data', (buf: Buffer) => {
      if (stderrBytes >= STDERR_STORE_BYTES) return;
      stderrBytes += buf.length;
      stderrChunks.push(buf);
    });

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null, spawnError?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        outputExceeded,
        spawnError,
        durationMs: Date.now() - started,
      });
    };

    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, signal) => finish(code, signal));

    try {
      child.stdin?.end(stdinPayload);
    } catch {
      // 子进程已退出时忽略 EPIPE
    }
  });
}

function stderrSnippet(stderr: string): string {
  const s = stderr.trim();
  if (!s) return '';
  const clipped = s.length > 2000 ? `${s.slice(0, 2000)}…（已截断）` : s;
  return `；stderr: ${clipped}`;
}

export interface ExecuteCodeParams {
  language: CodeLanguage | string;
  code: string | undefined | null;
  context: unknown;
  inputs?: unknown;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

/** 执行 code 节点脚本（受限执行）。所有失败都返回结构化错误，不抛异常。 */
export async function executeCode(params: ExecuteCodeParams): Promise<CodeExecResult> {
  const limits = getCodeExecLimits();
  const caps = await getSandboxCapabilities();
  const langRaw = String(params.language ?? 'javascript');
  const started = Date.now();
  const emptyResult = {
    stdout: '',
    stderr: '',
    durationMs: 0,
    capabilities: caps,
  };

  if (langRaw !== 'python' && langRaw !== 'javascript') {
    return {
      ok: false,
      code: 'CODE_UNSUPPORTED_LANGUAGE',
      message: `不支持的语言：${langRaw}（仅支持 python / javascript）`,
      ...emptyResult,
    };
  }
  const language = langRaw as CodeLanguage;
  const code = String(params.code ?? '');

  if (!code.trim()) {
    return { ok: false, code: 'CODE_EMPTY', message: '代码内容为空', ...emptyResult };
  }
  if (Buffer.byteLength(code, 'utf8') > limits.maxCodeBytes) {
    return {
      ok: false,
      code: 'CODE_TOO_LARGE',
      message: `代码超过大小上限 ${limits.maxCodeBytes} 字节`,
      ...emptyResult,
    };
  }

  const exe = language === 'python' ? pythonExecPath() : jsExecPath();
  if (!interpreterAvailable(exe)) {
    const code0: CodeExecErrorCode = language === 'python' ? 'PYTHON_UNAVAILABLE' : 'JS_UNAVAILABLE';
    return {
      ok: false,
      code: code0,
      message:
        language === 'python'
          ? `Python 解释器不可用（PYTHON_EXEC_PATH=${exe}），无法执行；请安装 Python 或配置解释器路径`
          : `JavaScript 解释器不可用（CODE_JS_EXEC_PATH=${exe}），无法执行`,
      ...emptyResult,
    };
  }

  const analysis = await analyzeCode(language, code);
  if (analysis.syntaxError) {
    return {
      ok: false,
      code: 'CODE_SYNTAX_ERROR',
      message: `脚本语法错误：${analysis.syntaxError}`,
      ...emptyResult,
    };
  }
  if (analysis.violations.length > 0) {
    const hit = analysis.violations
      .slice(0, 5)
      .map((v) => `${v.rule}（第 ${v.line} 行）`)
      .join('；');
    return {
      ok: false,
      code: 'CODE_REJECTED',
      message: `命中静态检查规则：${hit}`,
      rule: analysis.violations[0].rule,
      ...emptyResult,
    };
  }

  const timeoutMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(100, Number(params.timeoutMs) > 0 ? Number(params.timeoutMs) : limits.timeoutMs),
  );
  const maxOutputBytes = Math.min(
    16 * 1024 * 1024,
    Math.max(1024, Number(params.maxOutputBytes) > 0 ? Number(params.maxOutputBytes) : limits.maxOutputBytes),
  );
  const runLimits = { ...limits, timeoutMs, maxOutputBytes };
  const payload = serializeForChild({ context: params.context ?? {}, inputs: params.inputs ?? {} });
  const workDir = await mkdtemp(path.join(tmpdir(), 'code-exec-'));
  const scriptPath = path.join(workDir, language === 'python' ? 'main.py' : 'main.mjs');

  let cgroupDir = '';
  let effectiveCaps = caps;
  try {
    await writeFile(scriptPath, code, 'utf8');
    const execPath = language === 'python' ? pythonExecPath() : jsExecPath();
    const planFor = (c: SandboxCapabilities, memoryByCgroup: boolean): SandboxCommandPlan =>
      buildSandboxCommand({
        execPath,
        scriptPath,
        workDir,
        caps: c,
        limits: runLimits,
        memoryByCgroup,
      });

    let attachPromise: Promise<CgroupAttachResult> | null = null;
    let attachResult: CgroupAttachResult | null = null;
    const runPlan = (plan: SandboxCommandPlan) =>
      runChild(plan.cmd, plan.args, workDir, payload, runLimits, (child) => {
        if (child.pid && caps.cgroupUsable && process.platform !== 'win32') {
          attachPromise = attachCgroup(child.pid, runLimits);
        }
      });

    const plan = planFor(caps, caps.cgroupUsable);
    let outcome = await runPlan(plan);

    if (attachPromise) {
      const cg = await attachPromise as CgroupAttachResult;
      attachResult = cg;
      if (cg.ok) cgroupDir = cg.dir;
      else {
        effectiveCaps = degradeSandbox(caps, [cg.detail], {
          level: caps.bwrapAvailable
            ? 'L3_bubblewrap'
            : caps.networkIsolation
              ? 'L2_namespace'
              : 'L1_process',
          networkIsolation: caps.networkIsolation,
          memoryLimit: false,
          cpuLimit: false,
          pidsLimit: caps.ulimitAvailable,
          readOnlyRoot: caps.bwrapAvailable,
        });
      }
    }

    // bubblewrap 在目标机缺失/无权限时，运行期降级到 L2/L1 并如实标注
    const toolingCodes = ['ENOENT', 'EACCES', 'EPERM'];
    if (outcome.spawnError && plan.usesBubblewrap && toolingCodes.includes((outcome.spawnError as NodeJS.ErrnoException).code ?? '')) {
      const fallbackLevel: SandboxIsolationLevel = caps.networkIsolation ? 'L2_namespace' : 'L1_process';
      const fallbackCaps = degradeSandbox(
        caps,
        [
          `bubblewrap 启动失败（${(outcome.spawnError as NodeJS.ErrnoException).code}）：已降级到 ${fallbackLevel}`,
        ],
        {
          level: fallbackLevel,
          networkIsolation: caps.networkIsolation,
          memoryLimit: caps.ulimitAvailable,
          cpuLimit: false,
          pidsLimit: caps.ulimitAvailable,
          readOnlyRoot: false,
        },
      );
      const fallbackPlan = planFor(fallbackCaps, attachResult?.ok === true);
      outcome = await runPlan(fallbackPlan);
      effectiveCaps = fallbackCaps;
    }

    const base = {
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      durationMs: outcome.durationMs,
      capabilities: effectiveCaps,
    };

    if (outcome.spawnError) {
      const missing = (outcome.spawnError as NodeJS.ErrnoException).code === 'ENOENT';
      return {
        ok: false,
        code: missing ? (language === 'python' ? 'PYTHON_UNAVAILABLE' : 'JS_UNAVAILABLE') : 'CODE_EXEC_FAILED',
        message: missing
          ? `执行入口不可用：${plan.cmd}`
          : `子进程启动失败：${outcome.spawnError.message}`,
        ...base,
      };
    }
    if (outcome.timedOut) {
      return {
        ok: false,
        code: 'CODE_TIMEOUT',
        message: `代码执行超时（>${timeoutMs}ms），已强制终止子进程${stderrSnippet(outcome.stderr)}`,
        ...base,
      };
    }
    if (outcome.outputExceeded) {
      return {
        ok: false,
        code: 'CODE_OUTPUT_TOO_LARGE',
        message: `stdout 超过输出上限 ${runLimits.maxOutputBytes} 字节，已强制终止子进程`,
        ...base,
      };
    }
    if (outcome.exitCode !== 0) {
      return {
        ok: false,
        code: 'CODE_EXEC_FAILED',
        message: `脚本执行失败（退出码 ${outcome.exitCode ?? 'null'}${outcome.signal ? `，信号 ${outcome.signal}` : ''}）${stderrSnippet(outcome.stderr)}`,
        ...base,
      };
    }

    const raw = outcome.stdout.trim();
    if (!raw) {
      return {
        ok: false,
        code: 'CODE_INVALID_OUTPUT',
        message: '脚本 stdout 为空；必须输出单个 JSON 对象',
        ...base,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      return {
        ok: false,
        code: 'CODE_INVALID_OUTPUT',
        message: `脚本 stdout 不是合法 JSON（${detail}）：${raw.slice(0, 200)}`,
        ...base,
      };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        code: 'CODE_INVALID_OUTPUT',
        message: `脚本 stdout 必须是单个 JSON 对象（收到 ${Array.isArray(parsed) ? 'array' : parsed === null ? 'null' : typeof parsed}）`,
        ...base,
      };
    }

    return {
      ok: true,
      output: parsed as Record<string, unknown>,
      ...base,
      durationMs: Date.now() - started,
    };
  } finally {
    await cleanupCgroup(cgroupDir);
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** 运行记录里要留存的执行元信息（stdout/stderr/耗时/沙箱能力） */
export function codeExecMeta(result: CodeExecResult): Record<string, unknown> {
  if (result.ok) {
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      duration_ms: result.durationMs,
      capabilities: result.capabilities,
    };
  }
  return {
    code: result.code,
    rule: result.rule ?? null,
    stdout: result.stdout,
    stderr: result.stderr,
    duration_ms: result.durationMs,
    capabilities: result.capabilities,
  };
}
