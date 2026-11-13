import type { AdmissionResult, CapabilityName, ScenarioPack, ShapeType } from '../contracts';
import { KernelError } from '../errors';

interface RegisteredPack {
  pack: ScenarioPack;
  admission: AdmissionResult;
}

/**
 * 已准入场景包（进程内索引）。
 *
 * 灰度要求同一个场景的「稳定版本」与「灰度版本」同时在进程内可用，
 * 因此索引键是 `scenarioKey@version`，另有一个 `key → 当前主版本` 的指针。
 *
 * 持久化事实在 kernel_scenario_registry / kernel_scenario_versions；
 * 这里只是「本进程已通过准入」的快速索引，进程重启后由 bootstrap 重新准入（幂等）。
 */
const registered = new Map<string, RegisteredPack>();
const primaryVersion = new Map<string, string>();

function entryId(key: string, version: string): string {
  return `${key}@${version}`;
}

export function registerAdmittedPack(
  pack: ScenarioPack,
  admission: AdmissionResult,
  opts?: { primary?: boolean },
): void {
  const key = pack.manifest.key;
  const version = pack.manifest.version;
  registered.set(entryId(key, version), { pack, admission });
  // 只有 bootstrap 明确标记的当前稳定版本才成为主版本；
  // 未标记的版本（灰度版本 / 历史版本）不能抢占 primary，否则目录会指错版本。
  if (opts?.primary) {
    primaryVersion.set(key, version);
  }
}

/**
 * 找不到指定版本时返回 null（由调用方决定是 404 还是 409），
 * 不在这里抛错，避免把「灰度版本尚未加载」变成 500。
 */
export function findAdmittedPack(key: string, version?: string | null): ScenarioPack | null {
  if (version) {
    return registered.get(entryId(key, version))?.pack ?? null;
  }
  const primary = primaryVersion.get(key);
  return primary ? registered.get(entryId(key, primary))?.pack ?? null : null;
}

export function getAdmittedPack(key: string, version?: string | null): ScenarioPack {
  const found = findAdmittedPack(key, version);
  if (!found) {
    throw new KernelError(
      'SCENARIO_NOT_ADMITTED',
      version ? `场景版本未准入：${key}@${version}` : `场景未准入：${key}`,
    );
  }
  return found;
}

/** 该场景在进程内已准入的全部版本（供灰度解析后兜底校验） */
export function listAdmittedVersions(key: string): string[] {
  const prefix = `${key}@`;
  return Array.from(registered.keys())
    .filter((id) => id.startsWith(prefix))
    .map((id) => id.slice(prefix.length))
    .sort();
}

/** 目录视图：每个场景只列主版本，灰度版本通过 versions 接口单独查 */
export function listAdmittedPacks(): Array<{
  key: string;
  version: string;
  primaryShape: ShapeType;
  shapes: ShapeType[];
  capabilities: CapabilityName[];
  admittedAt: string;
}> {
  return Array.from(primaryVersion.entries()).map(([key, version]) => {
    const found = registered.get(entryId(key, version)) as RegisteredPack;
    return {
      key,
      version,
      primaryShape: found.pack.manifest.primary_shape,
      shapes: found.admission.shapes,
      capabilities: found.admission.capabilities,
      admittedAt: found.admission.checkedAt,
    };
  });
}

/** 测试专用：清空进程内索引 */
export function resetAdmittedPacksForTest(): void {
  registered.clear();
  primaryVersion.clear();
}
