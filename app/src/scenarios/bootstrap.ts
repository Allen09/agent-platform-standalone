import {
  admitScenario,
  assertSecretProviderReady,
  ensureScenarioVersion,
  getCurrentVersion,
  listVersions,
  manifestChecksum,
  recordScenarioAdmissionError,
  registerAdmittedPack,
  resetAdmittedPacksForTest,
  type ScenarioPack,
} from '@/kernel';
// eslint-disable-next-line no-restricted-imports -- 场景启动器是组合根而非场景包：启动时必须装配声明式场景适配器
import { buildDeclarativePack } from '@/kernel/adapters/declarative';
import { queryDb } from '@/lib/db';
import { SCENARIO_PACKS, SCENARIO_VERSION_MANIFESTS } from './registry';
// eslint-disable-next-line no-restricted-imports -- 场景启动器是组合根而非场景包：启动时需执行内联策略迁移
import { importInlinePolicies } from '@/kernel/policy/registry';

let booted = false;
let booting: Promise<void> | null = null;

interface PreparedPack {
  pack: ScenarioPack;
  /** 该版本是否是当前稳定指针 */
  primary: boolean;
  skipped?: string;
}

/**
 * 把「目录扫描到的包」与「已批准版本」对齐：
 *   - 内置 manifest 版本首次出现时自动批准（零配置启动），之后必须显式批准；
 *   - 历史版本 manifest 在构建期随目录一起打包，可被回滚指针与灰度选中；
 *   - 所有 approved + enabled 的版本都加载（灰度需要两个版本同时在线），
 *     当前指针标记为 primary；
 *   - 同版本校验和不一致 → 已批准版本直接拒绝（不能悄悄上线）。
 */
async function preparePacks(pack: ScenarioPack): Promise<PreparedPack[]> {
  const builtin = pack.manifest;
  const builtinChecksum = manifestChecksum(builtin);

  const { row: builtinRow } = await ensureScenarioVersion({
    scenarioKey: builtin.key,
    version: builtin.version,
    checksum: builtinChecksum,
    manifest: builtin,
  });

  // 历史版本也登记（默认 pending），供显式批准/回滚选择
  const versionManifests = SCENARIO_VERSION_MANIFESTS[builtin.key] ?? {};
  for (const [version, manifest] of Object.entries(versionManifests)) {
    if (version === builtin.version) continue;
    await ensureScenarioVersion({
      scenarioKey: builtin.key,
      version,
      checksum: manifestChecksum(manifest),
      manifest,
    });
  }

  if (!builtinRow.enabled) return [{ pack, primary: false, skipped: 'builtin_version_disabled' }];

  const current = await getCurrentVersion(builtin.key);
  if (!current) return [{ pack, primary: false, skipped: 'no_current_version' }];
  if (current.status !== 'approved' || !current.enabled) {
    return [{ pack, primary: false, skipped: `current_version_${current.status}` }];
  }

  const versions = await listVersions(builtin.key);
  const loadable = versions.filter((row) => row.status === 'approved' && row.enabled);
  const prepared: PreparedPack[] = [];

  for (const row of loadable) {
    const manifest =
      row.version === builtin.version ? builtin : versionManifests[row.version];
    if (!manifest) {
      if (row.version === current.version) {
        throw new Error(
          `版本 ${row.version} 的 manifest 未随包发布（SCENARIO_VERSION_NOT_LOADED），无法按当前指针加载`,
        );
      }
      console.warn(`[kernel/bootstrap] 跳过 ${builtin.key}@${row.version}：manifest 未随包发布`);
      continue;
    }
    if (manifestChecksum(manifest) !== row.checksum) {
      if (row.version === current.version) {
        throw new Error(`历史版本校验和不一致：${builtin.key}@${row.version}`);
      }
      console.warn(`[kernel/bootstrap] 跳过 ${builtin.key}@${row.version}：校验和不一致`);
      continue;
    }
    prepared.push({
      pack: row.version === builtin.version ? pack : { ...pack, manifest },
      primary: row.version === current.version,
    });
  }

  return prepared;
}

/**
 * 加载声明式场景版本（模板生成、无代码包）。
 *
 * 与代码包共用同一套版本事实与准入：
 *   - 只加载 approved + enabled 的版本（灰度需要新旧两个版本同时在线）；
 *   - 校验和与库里记录不一致 → 拒绝加载；
 *   - 走同一个 admitScenario，失败原因写 kernel_scenario_registry；
 *   - 有同名代码包时跳过，避免两种载体同时声明同一场景。
 */
async function loadDeclarativePacks(): Promise<{
  loaded: number;
  errors: Array<{ key: string; error: Error }>;
}> {
  const result: { loaded: number; errors: Array<{ key: string; error: Error }> } = {
    loaded: 0,
    errors: [],
  };
  const { rows } = await queryDb<{
    scenario_key: string;
    version: string;
    checksum: string;
    manifest: ScenarioPack['manifest'];
    is_current: boolean;
  }>(
    `SELECT scenario_key, version, checksum, manifest, is_current
       FROM kernel_scenario_versions
      WHERE status = 'approved' AND enabled = TRUE
        AND manifest->>'declarative' = 'true'
      ORDER BY scenario_key ASC, created_at ASC`,
  );
  for (const row of rows) {
    if (SCENARIO_PACKS.some((pack) => pack.manifest.key === row.scenario_key)) {
      continue;
    }
    if (manifestChecksum(row.manifest) !== row.checksum) {
      console.warn(
        `[kernel/bootstrap] 跳过声明式场景 ${row.scenario_key}@${row.version}：校验和不一致`,
      );
      continue;
    }
    try {
      const pack = buildDeclarativePack(row.manifest);
      const admission = await admitScenario(pack, { enforcePolicy: true });
      try {
        const migrated = await importInlinePolicies(row.manifest);
        if (migrated.imported > 0) {
          console.log(
            `[kernel/bootstrap] 迁移声明式策略 ${row.scenario_key}@${row.version}: ${migrated.imported} 条`,
          );
        }
      } catch (err) {
        console.warn(
          '[kernel/bootstrap] 声明式内联策略迁移失败:',
          err instanceof Error ? err.message : String(err),
        );
      }
      registerAdmittedPack(pack, admission, { primary: row.is_current });
      result.loaded += 1;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      result.errors.push({ key: row.scenario_key, error });
      await recordScenarioAdmissionError({
        scenarioKey: row.scenario_key,
        version: row.version,
        manifest: row.manifest,
        error: `${error.name}: ${error.message}`,
      });
    }
  }
  return result;
}

/**
 * 进程级场景准入（幂等）。
 *
 * 每次冷启动都重新走一遍：版本校验 → 租户开关不参与准入（准入是平台级）→
 * manifest 校验 → 表/指标/动作冲突检查。准入失败写 kernel_scenario_registry.last_error。
 */
export async function ensureKernelBooted(): Promise<void> {
  if (booted) return;
  if (booting) return booting;

  booting = (async () => {
    // 安全自检：已存在加密凭据但主密钥缺失时拒绝启动（fail-closed）
    await assertSecretProviderReady();
    let loaded = 0;
    const errors: Array<{ key: string; error: Error }> = [];

    for (const pack of SCENARIO_PACKS) {
      try {
        const prepared = await preparePacks(pack);
        let admittedAny = false;
        for (const item of prepared) {
          if (item.skipped) {
            console.warn(`[kernel/bootstrap] 跳过场景 ${pack.manifest.key}: ${item.skipped}`);
            continue;
          }
          const admission = await admitScenario(item.pack, {
            // 历史已批准版本是不可改写的快照（校验和锁定），只对新版本强制策略闸门绑定；
            // 回滚到历史版本时会在控制台提示补声明。
            enforcePolicy: item.pack.manifest.version === pack.manifest.version,
          });
          // 策略库迁移：内联策略只在库里缺失时补写，不覆盖运维在库里改过的阈值。
          try {
            const migrated = await importInlinePolicies(item.pack.manifest);
            if (migrated.imported > 0) {
              console.log(
                `[kernel/bootstrap] 迁移内联策略 ${item.pack.manifest.key}@${item.pack.manifest.version}: ${migrated.imported} 条`,
              );
            }
          } catch (err) {
            console.warn(
              '[kernel/bootstrap] 内联策略迁移失败（运行期仍回退 manifest 内联声明）:',
              err instanceof Error ? err.message : String(err),
            );
          }
          registerAdmittedPack(item.pack, admission, { primary: item.primary });
          admittedAny = true;
          loaded += 1;
        }
        if (!admittedAny) continue;
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        errors.push({ key: pack.manifest.key, error });
        await recordScenarioAdmissionError({
          scenarioKey: pack.manifest.key,
          version: pack.manifest.version,
          manifest: pack.manifest,
          error: `${error.name}: ${error.message}`,
        });
      }
    }

    // 声明式场景（模板生成、无代码包）与代码包共用版本事实与准入。
    // 迁移尚未应用时表不存在，按「本轮没有声明式版本」处理，不影响代码包启动。
    try {
      const declarative = await loadDeclarativePacks();
      loaded += declarative.loaded;
      errors.push(...declarative.errors);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/relation .* does not exist|不存在/.test(message)) {
        console.warn('[kernel/bootstrap] 声明式场景加载失败:', message);
      }
    }

    if (loaded === 0 && errors.length > 0) {
      throw errors[0].error;
    }
    booted = true;
  })().finally(() => {
    booting = null;
  });

  return booting;
}

/**
 * 版本指针变化后重新加载（回滚 / 批准新版本 / 灰度切换）。
 * 准入本身幂等，重新准入不会重复建表或重复写策略。
 */
export async function reloadKernelBootstrap(): Promise<void> {
  resetAdmittedPacksForTest();
  booted = false;
  booting = null;
  await ensureKernelBooted();
}

/** 测试专用：允许在进程内重新准入 */
export function resetKernelBootstrapForTest(): void {
  booted = false;
  booting = null;
}
