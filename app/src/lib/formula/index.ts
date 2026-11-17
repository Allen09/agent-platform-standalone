/**
 * 公式 DSL 统一出口。
 * 安全边界：仅支持算术 + 白名单函数；禁止 eval / new Function / 动态 import。
 */
export { FormulaError } from './errors';
export type { FormulaErrorCode } from './errors';
export { tokenize, parseExpression, collectVariables } from './parser';
export type { AstNode } from './parser';
export { evaluateAst, FUNCTIONS, CONSTANTS, inferDimension } from './evaluator';
export type { EvalValues } from './evaluator';
export {
  parseUnitExpr,
  dimensionOf,
  dimensionFromName,
  unitsCompatible,
  convertValue,
  dimToMap,
  mapToDim,
  mulDim,
  divDim,
  powDim,
} from './units';
export type { UnitInfo } from './units';

import { parseExpression } from './parser';
import { evaluateAst, type EvalValues } from './evaluator';

/** 便捷求值：解析 + 求值（异常统一抛 FormulaError） */
export function evaluateFormula(expression: string, values: EvalValues): number {
  return evaluateAst(parseExpression(expression), values);
}
