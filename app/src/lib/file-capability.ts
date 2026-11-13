/**
 * 文件能力注册表（纯逻辑，不依赖文件系统）。
 *
 * 引擎会随 instrumentation / edge 编译链一起被打包，不能静态引用 node:fs、
 * pdf 解析库等模块；因此引擎只从这里取「文件读取 / 文本解析」能力，
 * 由 node 运行时（工作流路由、定时触发路由、文件接口）在进程内注册。
 */
import type { FileByteLoader, FileParser } from './file-refs';

export interface FileCapabilities {
  loadFileBytes?: FileByteLoader;
  parseFile?: FileParser;
}

const HOLDER_KEY = '__agentPlatformFileCapabilities';

type CapabilityHolder = { [HOLDER_KEY]?: FileCapabilities };

function holder(): CapabilityHolder {
  return globalThis as unknown as CapabilityHolder;
}

/** 注册（进程内共享；多次注册以最后一次为准） */
export function setFileCapabilities(capabilities: FileCapabilities): void {
  holder()[HOLDER_KEY] = capabilities;
}

/** 读取当前已注册的能力；未注册时返回空对象，由引擎给出中文提示 */
export function getFileCapabilities(): FileCapabilities {
  return holder()[HOLDER_KEY] ?? {};
}

/** 清除注册（仅测试使用） */
export function clearFileCapabilities(): void {
  delete holder()[HOLDER_KEY];
}
