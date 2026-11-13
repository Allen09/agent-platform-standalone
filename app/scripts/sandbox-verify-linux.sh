#!/usr/bin/env bash
# openEuler 目标机沙箱能力实测脚本（手工运行；本文件在 Windows 工作区只做交付，需在目标机执行）
#
#   chmod +x scripts/sandbox-verify-linux.sh
#   CODE_EXEC_MEMORY_MB=256 CODE_EXEC_PIDS_MAX=32 ./scripts/sandbox-verify-linux.sh
#
# 说明：
#   - 本脚本只读探测 + 短时验证，不修改系统配置；
#   - bubblewrap / unshare / cgroup v2 缺失时如实输出 MISSING，不假装生效；
#   - 内存基线用 Python 自身 resource 统计峰值 RSS，给出 CODE_EXEC_MEMORY_MB 的建议下限。
set -uo pipefail
cd "$(dirname "$0")/.."

echo "== 1. 系统能力探测 =="
if command -v bwrap >/dev/null 2>&1; then
  echo "bwrap: $(bwrap --version 2>&1 | head -n 1)"
  if bwrap --ro-bind / / --unshare-net --die-with-parent /bin/true >/dev/null 2>&1; then
    echo "bwrap 功能探测: OK（可只读根 + 断网启动）"
  else
    echo "bwrap 功能探测: FAIL（已安装但无法创建命名空间）"
  fi
else
  echo "bwrap: MISSING（无只读根，等级最高 L2）"
fi

if unshare -n true >/dev/null 2>&1; then
  echo "unshare -n: OK"
else
  echo "unshare -n: FAIL（无网络命名空间）"
fi

if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  echo "cgroup v2 controllers: $(cat /sys/fs/cgroup/cgroup.controllers)"
  base="${CODE_EXEC_CGROUP_ROOT:-/sys/fs/cgroup}"
  probe="$base/agent-code-exec-probe-$$"
  if mkdir -p "$probe" 2>/dev/null; then
    missing=""
    for f in memory.max pids.max cpu.max; do
      [ -f "$probe/$f" ] || missing="$missing $f"
    done
    rmdir "$probe" 2>/dev/null || true
    if [ -z "$missing" ]; then
      echo "cgroup v2 子组: OK（memory/pids/cpu 可控）"
    else
      echo "cgroup v2 子组: PARTIAL（缺少$missing，需在父级 cgroup.subtree_control 启用）"
    fi
  else
    echo "cgroup v2 子组: FAIL（当前用户无创建权限，CPU/内存上限将降级为 ulimit 或未生效）"
  fi
else
  echo "cgroup v2: MISSING"
fi

if sh -c 'ulimit -u 64 && ulimit -v 2097152' >/dev/null 2>&1; then
  echo "ulimit: OK（可限制进程数与地址空间）"
else
  echo "ulimit: FAIL"
fi

echo
echo "== 2. 内存基线（实测，避免 cgroup/ulimit 误杀正常计算） =="
python3 - <<'PY'
import json, resource
mods = {}
for name in ("numpy", "scipy", "pandas"):
    try:
        __import__(name)
        mods[name] = True
    except Exception:
        mods[name] = False
peak_kib = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
peak_mib = round(peak_kib / 1024, 1)
suggest = max(256, int(peak_mib * 2))
print(json.dumps({
    "imported": mods,
    "peak_rss_mib": peak_mib,
    "suggested_CODE_EXEC_MEMORY_MB": suggest,
    "note": "默认 2048MiB；若导入 numpy/scipy 后峰值接近默认值，请调高而不是调低",
}, ensure_ascii=False))
PY

echo
echo "== 3. 逃逸类尝试（真实执行，结果含实际隔离等级） =="
CODE_EXEC_MEMORY_MB="${CODE_EXEC_MEMORY_MB:-256}" \
CODE_EXEC_PIDS_MAX="${CODE_EXEC_PIDS_MAX:-32}" \
pnpm exec tsx scripts/sandbox-evidence.ts
rc=$?

echo
echo "== 4. 只读根直接验证（bubblewrap） =="
if command -v bwrap >/dev/null 2>&1; then
  if bwrap --ro-bind / / --unshare-net --die-with-parent \
      sh -c 'echo x > /etc/agent_platform_escape' >/dev/null 2>&1; then
    echo "写根目录: FAIL（竟然写成功了）"
  else
    echo "写根目录: PASS（只读根拒绝写入）"
  fi
fi

echo "== 5. 网络命名空间直接验证（unshare -n） =="
if unshare -n true >/dev/null 2>&1; then
  if command -v timeout >/dev/null 2>&1; then
    if unshare -n timeout 4 python3 -c "import urllib.request; urllib.request.urlopen('http://example.com', timeout=2)" >/dev/null 2>&1; then
      echo "联网: FAIL（断网未生效）"
    else
      echo "联网: PASS（网络命名空间内不可达）"
    fi
  else
    echo "联网: SKIP（缺少 timeout 命令）"
  fi
fi

echo "== 6. 进程数上限直接验证（ulimit -u） =="
if command -v timeout >/dev/null 2>&1; then
  out=$(timeout 6 bash -c 'ulimit -u 32; :(){ :|:& };:' 2>&1)
  status=$?
  if [ $status -eq 0 ]; then
    echo "fork 炸弹: FAIL（未被拦住，status=0）"
  else
    echo "fork 炸弹: PASS（被 ulimit -u 32 拦住，status=$status）"
    echo "$out" | head -n 2
  fi
fi

echo
echo "== 完成：退出码 $rc（沙箱验收脚本结果） =="
exit "$rc"
