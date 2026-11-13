/**
 * 场景包清单：由 `scripts/gen-scenarios.mjs` 扫描 `scenarios/<key>/` 目录生成，
 * 不再手写数组（新增场景 = 新建目录 + 重新生成）。
 *
 * bootstrap 从这里取候选包，再按「已批准版本」决定是否真正加载。
 */
export { SCENARIO_PACKS, SCENARIO_BUILTIN_MANIFESTS, SCENARIO_VERSION_MANIFESTS } from './generated';
