import type { ScenarioManifest, ScenarioPack } from '@/kernel/contracts';
import manifestJson from './manifest.json';
import { onSimSweep } from './handlers';

export const batchSimManifest = manifestJson as unknown as ScenarioManifest;

/** 批量仿真场景包：F 形态，500 条部分成功 + 失败条目人工待办。 */
export const batchSimPack: ScenarioPack = {
  manifest: batchSimManifest,
  handlers: {
    on_sim_sweep: onSimSweep,
  },
};
