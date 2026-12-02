/**
 * P1.2 安全与隔离：公开入口。
 */
export {
  SecretRefError,
  isSecretRefError,
  worstSeverity,
  type ParsedSecretRef,
  type SecretRefKind,
  type SecurityFinding,
  type SecuritySeverity,
} from './types';
export {
  decryptSecret,
  encryptSecret,
  loadMasterKeys,
  masterKeyForVersion,
  type EncryptedSecret,
  type MasterKey,
  type MasterKeySet,
} from './crypto';
export { assertSecretRef, isSecretRef, parseSecretRef } from './refs';
export {
  REMOTE_SECRET_PROVIDERS,
  type SecretProvider,
  type SecretProviderContext,
} from './providers';
export {
  assertSecretProviderReady,
  createSecret,
  getSecretMeta,
  listSecrets,
  readSecretValue,
  resolveSecretRef,
  retireSecretVersion,
  rotateSecret,
  type ResolveSecretOptions,
  type SecretActor,
  type SecretMeta,
} from './secret-broker';
export {
  UNTRUSTED_MAX_CHARS,
  UNTRUSTED_SYSTEM_NOTICE,
  sanitizeUntrustedText,
  wrapToolOutput,
  wrapUntrusted,
  type UntrustedInput,
  type UntrustedSource,
} from './untrusted';
export { detectInjection, listInjectionRules, type InjectionDetection } from './prompt-guard';
export {
  SERVER_OWNED_FIELDS,
  toolContractFromOpenAiTool,
  validateToolCall,
  type ToolArgumentContract,
  type ToolSideEffect,
  type ToolValidationCode,
  type ToolValidationOptions,
  type ToolValidationResult,
} from './tool-validation';
export {
  CITATION_PATTERN,
  extractCitations,
  formatCitation,
  validateCitations,
  type CitationSource,
  type CitationValidationResult,
} from './citations';
export {
  StreamingOutputFilter,
  createStreamingOutputFilter,
  filterOutput,
  type OutputFilterOptions,
  type OutputFilterResult,
  type StreamingFilterOptions,
} from './output-filter';
