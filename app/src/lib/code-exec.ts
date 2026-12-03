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
import { existsSync, mkdirSync, readFileSync, rmdirSync } from 'fs';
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
  | 'CODE_RESOURCE_LIMIT_EXCEEDED'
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
  /** 实际生效的资源限制方式：cgroup（内核强制）或 logical（现有逻辑限制降级） */
  resourceLimitMode: 'cgroup' | 'logical';
  /** 执行是否已从主进程拆到独立 worker 进程 */
  workerIsolated: boolean;
  workerDetail: string;
  /** 未生效或运行期降级的原因；空数组表示声明能力全部生效 */
  degraded: string[];
}

/** 沙箱 worker 的运行元信息（随结果返回，不改变调用方入参契约） */
export interface SandboxWorkerInfo {
  /** worker 进程 pid；回退主进程执行时为 null */
  pid: number | null;
  /** 是否在独立 worker 进程中执行 */
  isolated: boolean;
  /** worker 是否异常退出（崩溃） */
  crashed?: boolean;
  /** worker 是否已被回收（没有残留进程） */
  reaped?: boolean;
  /** 回退主进程执行的原因 */
  fallbackReason?: string;
  /** 本次执行实际生效的资源限制方式 */
  resourceLimitMode?: 'cgroup' | 'logical';
}

/** 资源超限分类（内存 OOM / 进程数触顶 / CPU 配额耗尽） */
export interface SandboxResourceLimit {
  resource: 'memory' | 'pids' | 'cpu';
  detail: string;
}

/** 沙箱审计事件：由内核 sandbox 适配层写入审计账本 */
export type SandboxAuditAction =
  | 'sandbox.resource_limit_exceeded'
  | 'sandbox.worker_crashed'
  | 'sandbox.worker_timeout'
  | 'sandbox.worker_unavailable'
  | 'sandbox.cgroup_unavailable';

export interface SandboxAuditEvent {
  action: SandboxAuditAction;
  detail: Record<string, unknown>;
}

export type SandboxAuditHook = (event: SandboxAuditEvent) => void | Promise<void>;

export interface CodeExecSuccess {
  ok: true;
  output: Record<string, unknown>;
  stdout: string;
  stderr: string;
  durationMs: number;
  capabilities: SandboxCapabilities;
  worker?: SandboxWorkerInfo;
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
  /** 资源超限时给出分类（memory / pids / cpu） */
  resourceLimit?: SandboxResourceLimit;
  worker?: SandboxWorkerInfo;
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

  const resourceLimitMode: 'cgroup' | 'logical' = cgroup.usable ? 'cgroup' : 'logical';
  if (resourceLimitMode === 'logical') {
    const reason = cgroup.detail || (platform === 'win32' ? 'Windows：无 cgroup v2' : 'cgroup v2 不可用');
    // 明确告警：cgroup 不可用时 CPU / 内存 / 进程数不会被内核强制，只保留现有逻辑限制
    console.warn(
      `[sandbox] ${reason}；已降级为现有逻辑限制（超时杀进程 / 输出上限 / 静态检查 / ulimit best-effort）。` +
        'CPU、内存、进程数不会被内核强制。',
    );
    degraded.push('资源限制降级：cgroup v2 不可用，CPU/内存/进程数仅由现有逻辑限制兜底');
  }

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
    resourceLimitMode,
    workerIsolated: true,
    workerDetail: '沙箱执行在独立 worker 进程中完成；主进程只做校验、编排与看门狗回收',
    degraded,
  };
}

/** 测试用：清空能力探测缓存（修改环境后避免命中旧结果） */
export function resetSandboxCapabilitiesForTest(): void {
  capabilitiesPromise = null;
  cgroupUnavailableNotified = false;
}

/** 资源限制方式（纯函数，便于单测降级路径） */
export function resolveResourceLimitMode(input: { cgroupUsable: boolean }): 'cgroup' | 'logical' {
  return input.cgroupUsable ? 'cgroup' : 'logical';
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

/** 按 pid 杀掉整棵进程树（worker 与脚本子进程都可能自成进程组） */
function killPid(pid: number | null | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      // ignore
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
}

function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  killPid(pid);
  try {
    child.kill('SIGKILL');
  } catch {
    // ignore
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
  /** cgroup 计数（判定内存 OOM / 进程数触顶 / CPU 节流） */
  cgroup?: {
    attached: boolean;
    detail: string;
    oomKill: number;
    pidsMaxHit: number;
    cpuThrottled: number;
  };
  /** worker 运行元信息 */
  worker?: SandboxWorkerInfo;
  /** 主进程看门狗把 worker 整体杀掉（worker 自身卡死） */
  workerHardTimeout?: boolean;
  /** worker 进程根本没能启动（可安全回退主进程执行） */
  workerSpawnFailed?: boolean;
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
export async function attachCgroup(
  pid: number,
  limits: CodeExecLimits,
  dirOverride?: string,
): Promise<CgroupAttachResult> {
  if (process.platform === 'win32') return { ok: false, dir: '', detail: 'Windows：无 cgroup v2' };
  const dir =
    dirOverride || `${cgroupRoot()}/agent-code-exec/${process.pid}-${Date.now().toString(36)}`;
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

/** 读取 cgroup 计数器：用于判定是内存 OOM / 进程数触顶 / CPU 配额耗尽 */
export function readCgroupAccounting(dir: string): {
  oomKill: number;
  pidsMaxHit: number;
  cpuThrottled: number;
} {
  const readKv = (file: string): Record<string, number> => {
    const out: Record<string, number> = {};
    try {
      const text = readFileSync(file, 'utf8');
      for (const line of text.split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length === 2) out[parts[0]] = Number(parts[1]) || 0;
      }
    } catch {
      // 文件不存在或权限不足：按未触发处理
    }
    return out;
  };
  if (!dir) return { oomKill: 0, pidsMaxHit: 0, cpuThrottled: 0 };
  const memory = readKv(`${dir}/memory.events`);
  const pids = readKv(`${dir}/pids.events`);
  const cpu = readKv(`${dir}/cpu.stat`);
  return {
    oomKill: memory.oom_kill || 0,
    pidsMaxHit: pids.max || 0,
    cpuThrottled: cpu.nr_throttled || 0,
  };
}

/** 资源超限分类（纯函数，便于用注入的计数单测） */
export function classifyResourceLimit(input: {
  timedOut?: boolean;
  cgroup?: { attached?: boolean; oomKill?: number; pidsMaxHit?: number; cpuThrottled?: number };
}): { exceeded: boolean; resource?: 'memory' | 'pids' | 'cpu'; detail?: string } {
  const cg = input.cgroup;
  if (!cg || !cg.attached) return { exceeded: false };
  if ((cg.oomKill ?? 0) > 0) {
    return {
      exceeded: true,
      resource: 'memory',
      detail: `cgroup memory.max 触发 OOM，已杀掉进程（oom_kill=${cg.oomKill}）`,
    };
  }
  if ((cg.pidsMaxHit ?? 0) > 0) {
    return {
      exceeded: true,
      resource: 'pids',
      detail: `cgroup pids.max 触顶，已拒绝/杀掉进程（pids.events.max=${cg.pidsMaxHit}）`,
    };
  }
  if (input.timedOut && (cg.cpuThrottled ?? 0) > 0) {
    return {
      exceeded: true,
      resource: 'cpu',
      detail: `cgroup cpu.max 配额耗尽并被节流（nr_throttled=${cg.cpuThrottled}），超时后已杀进程`,
    };
  }
  return { exceeded: false };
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

// ========== 独立 worker：把实际执行从主进程拆出去 ==========

/**
 * worker 启动失败时的看门狗宽限（毫秒）。worker 自己会在 timeoutMs 到达时杀掉脚本子进程；
 * 这里只兜底 worker 自身卡死/崩溃，超时后主进程直接杀 worker 并回收，绝不让主进程跟着挂。
 */
const WORKER_GRACE_MS = Math.min(
  60_000,
  Math.max(1_000, Number(process.env.CODE_EXEC_WORKER_GRACE_MS) > 0 ? Number(process.env.CODE_EXEC_WORKER_GRACE_MS) : 5_000),
);

/**
 * worker 进程的引导脚本（纯 JS 字符串，避免额外构建产物/TS 装载器依赖）。
 *
 * 职责：
 * - 接收主进程通过 IPC 下发的执行计划（命令、参数、cwd、env、stdin、超时、输出上限、cgroup 参数）；
 * - 创建 cgroup 子组并写入 memory.max / cpu.max / pids.max，再把脚本子进程挂进去；
 * - 执行脚本、限制输出、超时杀进程树；
 * - 读取 cgroup memory.events / pids.events / cpu.stat，把 OOM / 进程数触顶 / CPU 节流原样回传；
 * - 通过 IPC 回传结构化结果；任何未捕获异常都回报错误并退出，主进程不会跟着崩。
 */
const WORKER_BOOTSTRAP = `
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const STDERR_STORE_BYTES = 64 * 1024;

function killTree(child) {
  const pid = child && child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch (e) {}
    try { child.kill('SIGKILL'); } catch (e) {}
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch (e) {
    try { child.kill('SIGKILL'); } catch (e2) {}
  }
}

function readKeyValues(file) {
  const out = {};
  try {
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split('\\n');
    for (let i = 0; i < lines.length; i++) {
      const parts = lines[i].trim().split(/\\s+/);
      if (parts.length === 2) out[parts[0]] = Number(parts[1]) || 0;
    }
  } catch (e) {}
  return out;
}

function attachCgroup(cg, pid) {
  if (!cg || !cg.enabled || !pid) return { attached: false, detail: 'cgroup 未启用' };
  if (process.platform === 'win32') return { attached: false, detail: 'Windows：无 cgroup v2' };
  try {
    fs.mkdirSync(cg.dir, { recursive: true });
    fs.writeFileSync(cg.dir + '/memory.max', String(cg.memoryMb * 1024 * 1024));
    fs.writeFileSync(cg.dir + '/pids.max', String(cg.pidsMax));
    fs.writeFileSync(cg.dir + '/cpu.max', String(cg.cpuPercent * 1000) + ' 100000');
    fs.writeFileSync(cg.dir + '/cgroup.procs', String(pid));
    return { attached: true, detail: 'cgroup v2 已挂载：' + cg.dir };
  } catch (e) {
    return { attached: false, detail: 'cgroup 挂载失败：' + (e && e.message ? e.message : String(e)) };
  }
}

function cleanupCgroup(cg) {
  if (!cg || !cg.enabled) return;
  try { fs.writeFileSync(cg.dir + '/cgroup.kill', '1'); } catch (e) {}
  try { fs.rmSync(cg.dir, { recursive: true, force: true }); } catch (e) {}
}

function send(msg, exitCode) {
  try {
    if (process.send) process.send(msg, function () { process.exit(exitCode); });
    else process.exit(exitCode);
  } catch (e) {
    process.exit(exitCode);
  }
}

process.on('uncaughtException', function (err) {
  send({ type: 'error', message: err && err.message ? err.message : String(err) }, 1);
});
process.on('unhandledRejection', function (err) {
  send({ type: 'error', message: err && err.message ? err.message : String(err) }, 1);
});

let started = false;
process.on('message', function (msg) {
  if (!msg || msg.type !== 'run' || !msg.job || started) return;
  started = true;
  run(msg.job);
});

function run(job) {
  const startedAt = Date.now();
  let child;
  try {
    child = spawn(job.cmd, job.args, {
      cwd: job.cwd,
      env: job.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
  } catch (e) {
    send({ type: 'result', outcome: {
      exitCode: null, signal: null, stdout: '', stderr: '',
      timedOut: false, outputExceeded: false,
      spawnError: { code: e && e.code ? e.code : null, message: e && e.message ? e.message : String(e) },
      durationMs: Date.now() - startedAt,
      cgroup: { attached: false, detail: '子进程启动异常', oomKill: 0, pidsMaxHit: 0, cpuThrottled: 0 },
    } }, 0);
    return;
  }

  const cgroup = attachCgroup(job.cgroup, child.pid);
  // 把脚本子进程 pid 回报主进程：worker 崩溃/被看门狗杀掉时，主进程据此回收整棵进程树
  try {
    if (process.send && child.pid) process.send({ type: 'spawn', pid: child.pid });
  } catch (e) {}
  const stdoutChunks = [];
  const stderrChunks = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let timedOut = false;
  let outputExceeded = false;
  let settled = false;

  const timer = setTimeout(function () {
    timedOut = true;
    killTree(child);
  }, job.timeoutMs);

  child.stdout.on('data', function (buf) {
    stdoutBytes += buf.length;
    if (stdoutBytes > job.maxOutputBytes) {
      if (!outputExceeded) { outputExceeded = true; killTree(child); }
      return;
    }
    stdoutChunks.push(buf);
  });
  child.stderr.on('data', function (buf) {
    if (stderrBytes >= STDERR_STORE_BYTES) return;
    stderrBytes += buf.length;
    stderrChunks.push(buf);
  });

  function finish(exitCode, signal, spawnError) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    const memory = cgroup.attached ? readKeyValues(job.cgroup.dir + '/memory.events') : {};
    const pids = cgroup.attached ? readKeyValues(job.cgroup.dir + '/pids.events') : {};
    const cpu = cgroup.attached ? readKeyValues(job.cgroup.dir + '/cpu.stat') : {};
    cleanupCgroup(job.cgroup);
    send({ type: 'result', outcome: {
      exitCode: exitCode,
      signal: signal,
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
      timedOut: timedOut,
      outputExceeded: outputExceeded,
      spawnError: spawnError || null,
      durationMs: Date.now() - startedAt,
      cgroup: {
        attached: !!cgroup.attached,
        detail: cgroup.detail,
        oomKill: memory.oom_kill || 0,
        pidsMaxHit: pids.max || 0,
        cpuThrottled: cpu.nr_throttled || 0,
      },
    } }, 0);
  }

  child.on('error', function (err) {
    finish(null, null, { code: err && err.code ? err.code : null, message: err && err.message ? err.message : String(err) });
  });
  child.on('close', function (code, signal) { finish(code, signal, null); });

  try { child.stdin.end(job.payload); } catch (e) {}
}
`;

/** 模拟 worker 崩溃（仅测试用）：启动后立即退出，主进程必须回收且不受影响 */
const WORKER_CRASH_BOOTSTRAP = "'use strict';\nprocess.exit(1);\n";

interface WorkerJobConfig {
  cmd: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  payload: string;
  timeoutMs: number;
  maxOutputBytes: number;
  cgroup: {
    enabled: boolean;
    dir: string;
    memoryMb: number;
    cpuPercent: number;
    pidsMax: number;
  };
}

interface WorkerOutcomeMessage {
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  outputExceeded?: boolean;
  spawnError?: { code?: string | null; message?: string } | null;
  durationMs?: number;
  cgroup?: {
    attached?: boolean;
    detail?: string;
    oomKill?: number;
    pidsMaxHit?: number;
    cpuThrottled?: number;
  };
}

function emptyOutcome(started: number): RunOutcome {
  return {
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    outputExceeded: false,
    durationMs: Date.now() - started,
    cgroup: { attached: false, detail: '', oomKill: 0, pidsMaxHit: 0, cpuThrottled: 0 },
  };
}

/**
 * 在独立 worker 进程中执行命令计划。
 *
 * 主进程只负责下发计划 + 看门狗：worker 卡死会被硬超时整体杀掉；
 * worker 崩溃只返回结构化失败，不会影响主进程。
 */
export function runChildInWorker(
  plan: { cmd: string; args: string[] },
  workDir: string,
  stdinPayload: string,
  limits: CodeExecLimits,
  cgroup: { enabled: boolean; dir: string },
  mode: 'auto' | 'crash' = 'auto',
): Promise<RunOutcome> {
  const started = Date.now();
  const job: WorkerJobConfig = {
    cmd: plan.cmd,
    args: plan.args,
    cwd: workDir,
    env: buildChildEnv(workDir),
    payload: stdinPayload,
    timeoutMs: limits.timeoutMs,
    maxOutputBytes: limits.maxOutputBytes,
    cgroup: {
      enabled: cgroup.enabled && process.platform !== 'win32',
      dir: cgroup.dir,
      memoryMb: limits.memoryLimitMb,
      cpuPercent: limits.cpuPercent,
      pidsMax: limits.pidsMax,
    },
  };
  const bootstrap = mode === 'crash' ? WORKER_CRASH_BOOTSTRAP : WORKER_BOOTSTRAP;

  return new Promise<RunOutcome>((resolve) => {
    let settled = false;
    let workerPid: number | null = null;
    let executionPid: number | null = null;
    let hardTimeout = false;
    let crashed = false;
    let workerStderr = '';
    let hardTimer: NodeJS.Timeout | null = null;
    let worker: ChildProcess | null = null;

    const finish = (outcome: RunOutcome, extra?: Partial<RunOutcome>) => {
      if (settled) return;
      settled = true;
      if (hardTimer) clearTimeout(hardTimer);
      // 回收脚本进程树与 worker（已经自行退出的进程 kill 是幂等的）
      killPid(executionPid);
      try {
        if (worker) killTree(worker);
        else killPid(workerPid);
      } catch {
        // ignore
      }
      void cleanupCgroup(cgroup.dir);
      resolve({
        ...outcome,
        ...extra,
        worker: {
          pid: workerPid,
          isolated: true,
          crashed: crashed || hardTimeout,
          reaped: true,
          resourceLimitMode: undefined,
        },
      });
    };

    try {
      worker = spawn(process.execPath, ['-e', bootstrap], {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
        env: buildChildEnv(tmpdir()),
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolve({
        ...emptyOutcome(started),
        spawnError: err instanceof Error ? err : new Error(String(err)),
        workerSpawnFailed: true,
        worker: { pid: null, isolated: false, reaped: true, fallbackReason: 'worker 进程创建失败' },
      });
      return;
    }
    if (!worker || !worker.pid) {
      if (worker) {
        try {
          worker.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      resolve({
        ...emptyOutcome(started),
        workerSpawnFailed: true,
        worker: { pid: null, isolated: false, reaped: true, fallbackReason: 'worker 进程未能启动' },
      });
      return;
    }
    const proc = worker;
    workerPid = proc.pid ?? null;

    hardTimer = setTimeout(() => {
      hardTimeout = true;
      killPid(executionPid);
      killTree(proc);
    }, limits.timeoutMs + WORKER_GRACE_MS);

    proc.stdout?.on('data', () => {
      // worker 自身不应输出业务数据；丢弃即可
    });
    proc.stderr?.on('data', (buf: Buffer) => {
      if (workerStderr.length >= STDERR_STORE_BYTES) return;
      workerStderr += buf.toString('utf8');
    });

    proc.on('message', (raw: unknown) => {
      const msg = raw as { type?: string; pid?: number; outcome?: WorkerOutcomeMessage; message?: string } | null;
      if (!msg) return;
      if (msg.type === 'spawn' && typeof msg.pid === 'number') {
        executionPid = msg.pid;
        return;
      }
      if (msg.type === 'result' && msg.outcome) {
        const o = msg.outcome;
        const spawnError = o.spawnError
          ? Object.assign(new Error(o.spawnError.message || '子进程启动失败'), {
              code: o.spawnError.code ?? undefined,
            })
          : undefined;
        finish(
          {
            exitCode: o.exitCode ?? null,
            signal: (o.signal ?? null) as NodeJS.Signals | null,
            stdout: o.stdout ?? '',
            stderr: o.stderr ?? '',
            timedOut: !!o.timedOut,
            outputExceeded: !!o.outputExceeded,
            spawnError,
            durationMs: o.durationMs ?? Date.now() - started,
            cgroup: {
              attached: !!o.cgroup?.attached,
              detail: o.cgroup?.detail ?? '',
              oomKill: o.cgroup?.oomKill ?? 0,
              pidsMaxHit: o.cgroup?.pidsMaxHit ?? 0,
              cpuThrottled: o.cgroup?.cpuThrottled ?? 0,
            },
          },
          { workerHardTimeout: hardTimeout },
        );
      } else if (msg.type === 'error') {
        crashed = true;
        workerStderr += `\n${msg.message ?? 'worker error'}`;
      }
    });

    proc.on('error', (err) => {
      crashed = true;
      finish(
        {
          ...emptyOutcome(started),
          stderr: workerStderr,
          spawnError: workerPid ? err : undefined,
        },
        { workerSpawnFailed: !workerPid },
      );
    });

    proc.on('exit', (code, signal) => {
      if (settled) return;
      crashed = true;
      finish({
        ...emptyOutcome(started),
        exitCode: code,
        signal,
        stderr: workerStderr,
        timedOut: hardTimeout,
      }, { workerHardTimeout: hardTimeout });
    });

    try {
      proc.send({ type: 'run', job });
    } catch (err) {
      finish(
        {
          ...emptyOutcome(started),
          spawnError: err instanceof Error ? err : new Error(String(err)),
        },
        { workerSpawnFailed: true },
      );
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

/** 执行选项：默认行为不变；worker 开关与审计钩子仅内部/测试使用 */
export interface ExecuteCodeOptions {
  /**
   * auto（默认）：在独立 worker 进程中执行；
   * off：强制回退主进程执行（用于对照/测试降级路径）；
   * crash：模拟 worker 崩溃（仅测试，验证主进程回收）。
   */
  worker?: 'auto' | 'off' | 'crash';
  /** 资源超限 / worker 崩溃 / 降级等事件的审计钩子（内核 sandbox 适配层注入） */
  onAudit?: SandboxAuditHook;
}

/** 本进程内 cgroup 不可用告警只记一次，避免每次执行刷屏/刷审计 */
let cgroupUnavailableNotified = false;

/** 执行 code 节点脚本（受限执行）。所有失败都返回结构化错误，不抛异常。 */
export async function executeCode(
  params: ExecuteCodeParams,
  options: ExecuteCodeOptions = {},
): Promise<CodeExecResult> {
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

  const emitAudit = async (event: SandboxAuditEvent): Promise<void> => {
    if (!options.onAudit) return;
    try {
      await options.onAudit(event);
    } catch {
      // 审计失败不阻断执行结论
    }
  };

  if (!caps.cgroupUsable && !cgroupUnavailableNotified) {
    cgroupUnavailableNotified = true;
    await emitAudit({
      action: 'sandbox.cgroup_unavailable',
      detail: {
        platform: caps.platform,
        resourceLimitMode: caps.resourceLimitMode,
        fallback: '现有逻辑限制（超时杀进程 / 输出上限 / 静态检查 / ulimit best-effort）',
        degraded: caps.degraded,
      },
    });
  }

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
  // cgroup 子组目录由主进程分配，worker 只负责写入；即使 worker 崩溃，主进程也能回收
  const cgroupEnabled = caps.cgroupUsable && process.platform !== 'win32';
  if (cgroupEnabled) {
    cgroupDir = `${cgroupRoot()}/agent-code-exec/${process.pid}-${Date.now().toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;
  }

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

    // 主进程回退执行（worker 不可用时）：cgroup 挂到脚本子进程
    const runInProcess = async (plan: SandboxCommandPlan): Promise<RunOutcome> => {
      let attachPromise: Promise<CgroupAttachResult> | null = null;
      const outcome = await runChild(plan.cmd, plan.args, workDir, payload, runLimits, (child) => {
        if (child.pid && cgroupEnabled) {
          attachPromise = attachCgroup(child.pid, runLimits, cgroupDir);
        }
      });
      const cg = attachPromise ? await (attachPromise as Promise<CgroupAttachResult>) : null;
      if (cg) {
        const accounting = cg.ok
          ? readCgroupAccounting(cg.dir)
          : { oomKill: 0, pidsMaxHit: 0, cpuThrottled: 0 };
        outcome.cgroup = { attached: cg.ok, detail: cg.detail, ...accounting };
      }
      return outcome;
    };

    const runPlan = async (
      plan: SandboxCommandPlan,
    ): Promise<{ outcome: RunOutcome; usedInProcess: boolean }> => {
      const mode = options.worker ?? 'auto';
      if (mode === 'off') {
        const outcome = await runInProcess(plan);
        outcome.worker = {
          pid: null,
          isolated: false,
          reaped: true,
          fallbackReason: 'worker 已关闭，回退主进程执行',
        };
        return { outcome, usedInProcess: true };
      }
      const first = await runChildInWorker(
        { cmd: plan.cmd, args: plan.args },
        workDir,
        payload,
        runLimits,
        { enabled: cgroupEnabled, dir: cgroupDir },
        mode === 'crash' ? 'crash' : 'auto',
      );
      if (first.workerSpawnFailed) {
        // worker 进程无法创建：回退主进程执行并明确标注，不影响业务
        const fallback = await runInProcess(plan);
        fallback.worker = {
          pid: null,
          isolated: false,
          reaped: true,
          fallbackReason: first.worker?.fallbackReason ?? 'worker 启动失败',
        };
        return { outcome: fallback, usedInProcess: true };
      }
      return { outcome: first, usedInProcess: false };
    };

    const plan = planFor(caps, cgroupEnabled);
    const first = await runPlan(plan);
    let outcome = first.outcome;
    let workerFallback = first.usedInProcess;

    // 运行期 cgroup 挂载失败：如实降级并标注（CPU/内存/进程数不再由内核强制）
    if (cgroupEnabled && outcome.cgroup && !outcome.cgroup.attached) {
      effectiveCaps = degradeSandbox(caps, [outcome.cgroup.detail || 'cgroup v2 运行期不可用'], {
        level: caps.bwrapAvailable
          ? 'L3_bubblewrap'
          : caps.networkIsolation
            ? 'L2_namespace'
            : 'L1_process',
        networkIsolation: caps.networkIsolation,
        memoryLimit: caps.ulimitAvailable,
        cpuLimit: false,
        pidsLimit: caps.ulimitAvailable,
        readOnlyRoot: caps.bwrapAvailable,
      });
    }

    // bubblewrap 在目标机缺失/无权限时，运行期降级到 L2/L1 并如实标注
    const toolingCodes = ['ENOENT', 'EACCES', 'EPERM'];
    if (
      outcome.spawnError &&
      plan.usesBubblewrap &&
      toolingCodes.includes((outcome.spawnError as NodeJS.ErrnoException).code ?? '')
    ) {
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
      const fallbackPlan = planFor(fallbackCaps, cgroupEnabled && outcome.cgroup?.attached === true);
      const rerun = await runPlan(fallbackPlan);
      outcome = rerun.outcome;
      workerFallback = workerFallback || rerun.usedInProcess;
      effectiveCaps = fallbackCaps;
    }

    const resourceLimit = classifyResourceLimit(outcome);
    const workerInfo: SandboxWorkerInfo = {
      ...(outcome.worker ?? { pid: null, isolated: false, reaped: true }),
      resourceLimitMode: effectiveCaps.resourceLimitMode,
    };
    const base = {
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      durationMs: outcome.durationMs,
      capabilities: effectiveCaps,
      worker: workerInfo,
    };

    if (workerFallback && !outcome.worker?.crashed) {
      await emitAudit({
        action: 'sandbox.worker_unavailable',
        detail: {
          fallbackReason: workerInfo.fallbackReason ?? 'worker 不可用',
          isolated: workerInfo.isolated,
          platform: effectiveCaps.platform,
        },
      });
    }
    if (outcome.workerHardTimeout) {
      await emitAudit({
        action: 'sandbox.worker_timeout',
        detail: {
          workerPid: workerInfo.pid,
          timeoutMs,
          graceMs: WORKER_GRACE_MS,
          platform: effectiveCaps.platform,
        },
      });
      return {
        ok: false,
        code: 'CODE_TIMEOUT',
        message: `沙箱 worker 超过硬超时（>${timeoutMs + WORKER_GRACE_MS}ms）无响应，已强制回收${stderrSnippet(outcome.stderr)}`,
        ...base,
      };
    }
    if (outcome.worker?.crashed) {
      await emitAudit({
        action: 'sandbox.worker_crashed',
        detail: {
          workerPid: workerInfo.pid,
          exitCode: outcome.exitCode,
          signal: outcome.signal,
          stderr: outcome.stderr.slice(0, 1000),
          platform: effectiveCaps.platform,
        },
      });
      return {
        ok: false,
        code: 'CODE_EXEC_FAILED',
        message: `沙箱 worker 异常退出，执行结果无法确认（已回收 worker，主进程不受影响）${stderrSnippet(outcome.stderr)}`,
        ...base,
      };
    }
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
    if (resourceLimit.exceeded && resourceLimit.resource) {
      const detail = resourceLimit.detail ?? '';
      await emitAudit({
        action: 'sandbox.resource_limit_exceeded',
        detail: {
          resource: resourceLimit.resource,
          detail,
          resourceLimitMode: effectiveCaps.resourceLimitMode,
          limits: {
            memoryMb: runLimits.memoryLimitMb,
            cpuPercent: runLimits.cpuPercent,
            pidsMax: runLimits.pidsMax,
            timeoutMs,
          },
          cgroup: outcome.cgroup,
          workerPid: workerInfo.pid,
          platform: effectiveCaps.platform,
        },
      });
      return {
        ok: false,
        code: 'CODE_RESOURCE_LIMIT_EXCEEDED',
        message: `资源超限（${resourceLimit.resource}），已杀掉执行进程：${detail}${stderrSnippet(outcome.stderr)}`,
        resourceLimit: { resource: resourceLimit.resource, detail },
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
      worker: result.worker ?? null,
    };
  }
  return {
    code: result.code,
    rule: result.rule ?? null,
    stdout: result.stdout,
    stderr: result.stderr,
    duration_ms: result.durationMs,
    capabilities: result.capabilities,
    worker: result.worker ?? null,
    resource_limit: result.resourceLimit ?? null,
  };
}
