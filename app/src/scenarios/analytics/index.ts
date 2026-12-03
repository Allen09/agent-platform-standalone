import type { ScenarioManifest, ScenarioPack } from '@/kernel/contracts';
import manifestJson from './manifest.json';
import { onQuestion } from './handlers';
import { analyticsTools, ensureAnalyticsDefinitions } from './tools';

export const analyticsManifest = manifestJson as unknown as ScenarioManifest;

/**
 * 经营分析场景包：B 形态有界循环 + 数据集治理查数。
 * 不改内核 / 形态代码，所有业务语义都在本目录。
 */
export const analyticsPack: ScenarioPack = {
  manifest: analyticsManifest,
  handlers: {
    on_question: onQuestion,
  },
  tools: analyticsTools,
  ensureDefinitions: ensureAnalyticsDefinitions,
};
