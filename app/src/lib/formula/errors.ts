/** 公式引擎错误类型（供 API 层转换为可读的校验问题） */
export type FormulaErrorCode =
  | 'SYNTAX'
  | 'UNKNOWN_VARIABLE'
  | 'UNKNOWN_FUNCTION'
  | 'ARITY'
  | 'DIV_ZERO'
  | 'NUMERIC'
  | 'UNIT_MISMATCH'
  | 'TOO_LONG';

export class FormulaError extends Error {
  code: FormulaErrorCode;
  position?: number;

  constructor(code: FormulaErrorCode, message: string, position?: number) {
    super(message);
    this.name = 'FormulaError';
    this.code = code;
    this.position = position;
  }
}
