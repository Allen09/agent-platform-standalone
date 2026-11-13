import { queryDb } from '@/lib/db';
import type { AdmissionResult, ScenarioManifest } from '../contracts';
import { buildDeclarativePack } from '../adapters/declarative';
import { KernelError } from '../errors';
import { admitScenario } from './admission';
import { assertSafeDdl, buildScenarioFromTemplate } from './templates';
import { ensureScenarioVersion, listVersions, manifestChecksum } from './versions';

/**
 * 声明式草稿的生成与登记。
 *
 * 发布路径完全复用既有版本治理：
 *   模板生成 manifest → 建本场景表 → 现有准入校验 → 写入 pending 版本 →
 *   现有审批接口批准 → reload → 灰度 / 回滚。
 * 这里不新增任何发布状态机，也不提供「跳过准入直接上线」的参数。
 */

export interface ScenarioDraftInput {
  template: string;
  params: Record<string, unknown>;
}

export interface PreparedDraft {
  manifest: ScenarioManifest;
  tablesDdl: string[];
  admission: AdmissionResult;
}

async function prepareDraft(input: ScenarioDraftInput): Promise<PreparedDraft> {
  if (!input || typeof input.template !== 'string') {
    throw new KernelError('TEMPLATE_PARAM_INVALID', 'template 必填');
  }
  const generated = buildScenarioFromTemplate(input.template, input.params ?? {});
  assertSafeDdl(generated.tablesDdl);
  for (const statement of generated.tablesDdl) {
    await queryDb(statement);
  }
  const pack = buildDeclarativePack(generated.manifest);
  const admission = await admitScenario(pack, { dryRun: true, enforcePolicy: true });
  return { manifest: generated.manifest, tablesDdl: generated.tablesDdl, admission };
}

/** 预检：生成 + 建表 + 完整准入校验；不写版本，不改变发布状态。 */
export async function previewScenarioDraft(
  input: ScenarioDraftInput,
): Promise<PreparedDraft & { checksum: string }> {
  const prepared = await prepareDraft(input);
  return { ...prepared, checksum: manifestChecksum(prepared.manifest) };
}

export interface CreatedDraft {
  scenarioKey: string;
  version: string;
  checksum: string;
  status: 'pending';
  tables: string[];
  manifest: ScenarioManifest;
  admission: AdmissionResult;
}

/**
 * 创建草稿：同 key@version 已存在 → 可读拒绝；
 * 首次创建也强制 pending，必须走现有审批接口才能被加载。
 */
export async function createScenarioDraft(
  input: ScenarioDraftInput,
  actorId: string | null,
): Promise<CreatedDraft> {
  const prepared = await prepareDraft(input);
  const { manifest } = prepared;
  const versions = await listVersions(manifest.key);
  if (versions.some((row) => row.version === manifest.version)) {
    throw new KernelError(
      'VERSION_ALREADY_EXISTS',
      `场景版本已存在：${manifest.key}@${manifest.version}，请提升版本号后再创建草稿`,
      { details: { scenarioKey: manifest.key, version: manifest.version } },
    );
  }
  const checksum = manifestChecksum(manifest);
  const { row } = await ensureScenarioVersion({
    scenarioKey: manifest.key,
    version: manifest.version,
    checksum,
    manifest,
    approvedBy: actorId ?? undefined,
    forcePending: true,
  });
  return {
    scenarioKey: row.scenario_key,
    version: row.version,
    checksum: row.checksum,
    status: 'pending',
    tables: manifest.tables,
    manifest,
    admission: prepared.admission,
  };
}
