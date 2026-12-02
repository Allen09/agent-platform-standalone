export {
  ExternalAdapterError,
  EXTERNAL_ERROR_CODE,
  isExternalAdapterError,
  assertNoPlaintextSecrets,
  resolveCredentialRef,
  isExternalProtocol,
} from './contract';
export type {
  ExternalAdapter,
  ExternalCallOptions,
  ExternalCallResult,
  ExternalConnectionRecord,
  ExternalExpectation,
  ExternalFailureKind,
  ExternalFieldType,
  ExternalHealthResult,
  ExternalOperation,
  ExternalProtocol,
  ExternalRequestPayload,
} from './contract';
export { HttpExternalAdapter } from './http';
export { ModbusTcpAdapter } from './modbus';
export { PostgresExternalAdapter } from './postgres';
export {
  loadExternalConnection,
  createExternalAdapter,
  executeExternalOperation,
  checkExternalConnection,
} from './registry';
