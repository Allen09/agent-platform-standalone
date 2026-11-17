/**
 * 公式 DSL 求值与量纲推导（纯函数，无 IO、无 eval）。
 */
import { FormulaError } from './errors';
import type { AstNode } from './parser';
import { dimToMap, mapToDim, mulDim, divDim, powDim } from './units';

export interface EvalValues {
  [name: string]: number;
}

export interface FunctionSpec {
  minArgs: number;
  maxArgs: number;
}

/** 白名单函数及参数个数；未列出的一律拒绝 */
export const FUNCTIONS: Record<string, FunctionSpec> = {
  abs: { minArgs: 1, maxArgs: 1 },
  min: { minArgs: 2, maxArgs: 32 },
  max: { minArgs: 2, maxArgs: 32 },
  mean: { minArgs: 1, maxArgs: 32 },
  sum: { minArgs: 1, maxArgs: 32 },
  sqrt: { minArgs: 1, maxArgs: 1 },
  pow: { minArgs: 2, maxArgs: 2 },
  exp: { minArgs: 1, maxArgs: 1 },
  ln: { minArgs: 1, maxArgs: 1 },
  log10: { minArgs: 1, maxArgs: 1 },
  sin: { minArgs: 1, maxArgs: 1 },
  cos: { minArgs: 1, maxArgs: 1 },
  tan: { minArgs: 1, maxArgs: 1 },
  round: { minArgs: 1, maxArgs: 2 },
  ceil: { minArgs: 1, maxArgs: 1 },
  floor: { minArgs: 1, maxArgs: 1 },
  clamp: { minArgs: 3, maxArgs: 3 },
  sign: { minArgs: 1, maxArgs: 1 },
};

export const CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E,
};

function requireNumber(value: number, name: string): number {
  if (!Number.isFinite(value)) {
    throw new FormulaError('NUMERIC', `计算 ${name} 得到非法数值（NaN/Infinity）`);
  }
  return value;
}

export function evaluateAst(ast: AstNode, values: EvalValues): number {
  switch (ast.type) {
    case 'num':
      return ast.value;
    case 'var': {
      if (Object.prototype.hasOwnProperty.call(CONSTANTS, ast.name)) return CONSTANTS[ast.name];
      if (!Object.prototype.hasOwnProperty.call(values, ast.name)) {
        throw new FormulaError('UNKNOWN_VARIABLE', `公式引用了未知变量：${ast.name}`);
      }
      const v = values[ast.name];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new FormulaError('NUMERIC', `变量 ${ast.name} 的值不是有效数字`);
      }
      return v;
    }
    case 'unary': {
      const v = evaluateAst(ast.operand, values);
      return ast.op === '-' ? -v : v;
    }
    case 'binary': {
      const left = evaluateAst(ast.left, values);
      const right = evaluateAst(ast.right, values);
      let result: number;
      switch (ast.op) {
        case '+':
          result = left + right;
          break;
        case '-':
          result = left - right;
          break;
        case '*':
          result = left * right;
          break;
        case '/':
          if (right === 0) throw new FormulaError('DIV_ZERO', '除数不能为 0');
          result = left / right;
          break;
        case '%':
          if (right === 0) throw new FormulaError('DIV_ZERO', '取模除数不能为 0');
          result = left % right;
          break;
        case '^':
          result = Math.pow(left, right);
          break;
        default:
          throw new FormulaError('SYNTAX', '未知运算符');
      }
      return requireNumber(result, `${ast.op} 运算`);
    }
    case 'call':
      return evaluateFunction(ast.name, ast.args, values);
    default:
      throw new FormulaError('SYNTAX', '公式节点类型非法');
  }
}

function evaluateFunction(name: string, args: AstNode[], values: EvalValues): number {
  const spec = FUNCTIONS[name];
  if (!spec) throw new FormulaError('UNKNOWN_FUNCTION', `不允许的函数：${name}（仅支持白名单函数）`);
  if (args.length < spec.minArgs || args.length > spec.maxArgs) {
    throw new FormulaError('ARITY', `函数 ${name} 参数个数应为 ${spec.minArgs}~${spec.maxArgs}，实际 ${args.length}`);
  }
  const nums = args.map((a) => evaluateAst(a, values));

  switch (name) {
    case 'abs':
      return requireNumber(Math.abs(nums[0]), name);
    case 'min':
      return requireNumber(Math.min(...nums), name);
    case 'max':
      return requireNumber(Math.max(...nums), name);
    case 'mean':
      return requireNumber(nums.reduce((a, b) => a + b, 0) / nums.length, name);
    case 'sum':
      return requireNumber(nums.reduce((a, b) => a + b, 0), name);
    case 'sqrt':
      if (nums[0] < 0) throw new FormulaError('NUMERIC', 'sqrt 的参数不能为负数');
      return requireNumber(Math.sqrt(nums[0]), name);
    case 'pow':
      return requireNumber(Math.pow(nums[0], nums[1]), name);
    case 'exp':
      return requireNumber(Math.exp(nums[0]), name);
    case 'ln':
      if (nums[0] <= 0) throw new FormulaError('NUMERIC', 'ln 的参数必须大于 0');
      return requireNumber(Math.log(nums[0]), name);
    case 'log10':
      if (nums[0] <= 0) throw new FormulaError('NUMERIC', 'log10 的参数必须大于 0');
      return requireNumber(Math.log10(nums[0]), name);
    case 'sin':
      return requireNumber(Math.sin(nums[0]), name);
    case 'cos':
      return requireNumber(Math.cos(nums[0]), name);
    case 'tan':
      return requireNumber(Math.tan(nums[0]), name);
    case 'round': {
      const digits = nums.length > 1 ? Math.trunc(nums[1]) : 0;
      const factor = Math.pow(10, digits);
      return requireNumber(Math.round(nums[0] * factor) / factor, name);
    }
    case 'ceil':
      return requireNumber(Math.ceil(nums[0]), name);
    case 'floor':
      return requireNumber(Math.floor(nums[0]), name);
    case 'clamp':
      if (nums[1] > nums[2]) throw new FormulaError('NUMERIC', 'clamp 的最小值不能大于最大值');
      return requireNumber(Math.min(Math.max(nums[0], nums[1]), nums[2]), name);
    case 'sign':
      return Math.sign(nums[0]);
    default:
      throw new FormulaError('UNKNOWN_FUNCTION', `不允许的函数：${name}`);
  }
}

/**
 * 推导表达式的量纲签名。
 * 返回 null 表示“无法确定”（变量未声明量纲），上层按警告处理。
 */
export function inferDimension(ast: AstNode, lookup: (name: string) => string | null): string | null {
  switch (ast.type) {
    case 'num':
      return '1';
    case 'var':
      if (Object.prototype.hasOwnProperty.call(CONSTANTS, ast.name)) return '1';
      return lookup(ast.name);
    case 'unary':
      return inferDimension(ast.operand, lookup);
    case 'binary': {
      const op = ast.op;
      const left = inferDimension(ast.left, lookup);
      const right = inferDimension(ast.right, lookup);
      if (op === '+' || op === '-' || op === '%') {
        if (!left && !right) return null;
        if (!left) return right;
        if (!right) return left;
        if (left !== right) {
          throw new FormulaError('UNIT_MISMATCH', `加减运算两侧量纲不一致：${left} 与 ${right}`);
        }
        return left;
      }
      if (op === '*' || op === '/') {
        if (!left && !right) return null;
        const l = left ?? '1';
        const r = right ?? '1';
        return op === '*' ? mulDim(l, r) : divDim(l, r);
      }
      if (op === '^') {
        const exponent = ast.right;
        if (exponent.type !== 'num') {
          throw new FormulaError('UNIT_MISMATCH', '幂运算的指数必须是数字常量');
        }
        if (!left) return null;
        if (!Number.isInteger(exponent.value)) {
          if (left === '1') return '1';
          throw new FormulaError('UNIT_MISMATCH', '带量纲的幂运算仅支持整数指数');
        }
        return powDim(left, exponent.value);
      }
      return null;
    }
    case 'call':
      return inferFunctionDimension(ast.name, ast.args, lookup);
    default:
      return null;
  }
}

function inferFunctionDimension(name: string, args: AstNode[], lookup: (n: string) => string | null): string | null {
  const spec = FUNCTIONS[name];
  if (!spec) throw new FormulaError('UNKNOWN_FUNCTION', `不允许的函数：${name}（仅支持白名单函数）`);
  if (args.length < spec.minArgs || args.length > spec.maxArgs) {
    throw new FormulaError('ARITY', `函数 ${name} 参数个数应为 ${spec.minArgs}~${spec.maxArgs}，实际 ${args.length}`);
  }
  const dims = args.map((a) => inferDimension(a, lookup));

  switch (name) {
    case 'abs':
    case 'round':
    case 'ceil':
    case 'floor':
    case 'sign':
      return dims[0];
    case 'sqrt': {
      const d = dims[0];
      if (!d) return null;
      const map = dimToMap(d);
      for (const [k, v] of Object.entries(map)) {
        if (!Number.isInteger(v / 2)) {
          throw new FormulaError('UNIT_MISMATCH', `sqrt 要求量纲指数为偶数：${d}`);
        }
        map[k] = v / 2;
      }
      return mapToDim(map);
    }
    case 'pow': {
      const exponent = args[1];
      const base = dims[0];
      if (exponent.type !== 'num') throw new FormulaError('UNIT_MISMATCH', 'pow 的指数必须是数字常量');
      if (!base) return null;
      if (!Number.isInteger(exponent.value)) {
        if (base === '1') return '1';
        throw new FormulaError('UNIT_MISMATCH', '带量纲的 pow 仅支持整数指数');
      }
      return powDim(base, exponent.value);
    }
    case 'exp':
    case 'ln':
    case 'log10':
    case 'sin':
    case 'cos':
    case 'tan':
      if (dims[0] && dims[0] !== '1') {
        throw new FormulaError('UNIT_MISMATCH', `${name} 的参数必须无量纲`);
      }
      return '1';
    case 'min':
    case 'max':
    case 'mean':
    case 'sum':
    case 'clamp': {
      const known = dims.filter((d): d is string => !!d);
      if (known.length === 0) return null;
      const first = known[0];
      if (known.some((d) => d !== first)) {
        throw new FormulaError('UNIT_MISMATCH', `${name} 的参数量纲不一致`);
      }
      return first;
    }
    default:
      return null;
  }
}
