/**
 * 文件能力的 node 运行时注册入口（node-only）。
 *
 * 任何在 node 运行时执行、且可能触发工作流的路由，在进入处理逻辑前调用
 * registerFileCapabilities()，即可让引擎（含定时调度器触发的后台运行）
 * 通过 file-capability 注册表拿到文件读取 / 解析实现。
 */
import { loadFilePayload } from './files';
import { parseFileText } from './file-parse';
import { setFileCapabilities } from './file-capability';

let registered = false;

/** 注册文件能力（幂等；重复调用无副作用） */
export function registerFileCapabilities(): void {
  if (registered) return;
  registered = true;
  setFileCapabilities({
    loadFileBytes: loadFilePayload,
    parseFile: parseFileText,
  });
}
