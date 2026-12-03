import type { ScenarioManifest, ScenarioPack } from '@/kernel/contracts';
import manifestJson from './manifest.json';
import { onBatchCleanup, onEventReactor } from './handlers';

export const deviceManifest = manifestJson as unknown as ScenarioManifest;

/**
 * 设备运维场景包：D 形态事件反应 + F 形态批量清扫。
 * 事件源是平台内模拟信号表，不接真实 MES。
 */
export const devicePack: ScenarioPack = {
  manifest: deviceManifest,
  handlers: {
    on_event_reactor: onEventReactor,
    on_batch_cleanup: onBatchCleanup,
  },
  subscriptions: ['device.signal.received'],
};
