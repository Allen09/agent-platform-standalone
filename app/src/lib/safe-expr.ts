/**
 * 安全的表达式求值器
 * - 支持: > >= < <= == != && || ! () 字符串/数字/布尔字面量 变量引用
 * - 不使用 eval / new Function，纯递归下降解析
 * - 变量从 context 对象中读取（支持点路径 a.b.c）
 */

type Token =
  | { type: 'num'; value: number }
  | { type: 'str'; value: string }
  | { type: 'bool'; value: boolean }
  | { type: 'ident'; value: string }
  | { type: 'op'; value: string }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'eof' };

class Tokenizer {
  private pos = 0;
  private expr: string;

  constructor(expr: string) {
    this.expr = expr;
  }

  nextToken(): Token {
    while (this.pos < this.expr.length && /\s/.test(this.expr[this.pos]!)) {
      this.pos++;
    }
    if (this.pos >= this.expr.length) return { type: 'eof' };

    const ch = this.expr[this.pos]!;

    // 字符串字面量
    if (ch === "'" || ch === '"') {
      const quote = ch;
      this.pos++;
      let val = '';
      while (this.pos < this.expr.length && this.expr[this.pos] !== quote) {
        if (this.expr[this.pos] === '\\' && this.pos + 1 < this.expr.length) {
          const next = this.expr[this.pos + 1];
          if (next === 'n') val += '\n';
          else if (next === 't') val += '\t';
          else val += next;
          this.pos += 2;
        } else {
          val += this.expr[this.pos];
          this.pos++;
        }
      }
      this.pos++; // skip closing quote
      return { type: 'str', value: val };
    }

    // 数字字面量
    if (/[0-9]/.test(ch) || (ch === '-' && this.pos + 1 < this.expr.length && /[0-9.]/.test(this.expr[this.pos + 1]!))) {
      let val = ch;
      this.pos++;
      while (this.pos < this.expr.length && /[0-9.]/.test(this.expr[this.pos]!)) {
        val += this.expr[this.pos];
        this.pos++;
      }
      return { type: 'num', value: Number(val) };
    }

    // 标识符 / 布尔字面量
    if (/[a-zA-Z_$]/.test(ch)) {
      let val = '';
      while (this.pos < this.expr.length && /[a-zA-Z0-9_$.]/.test(this.expr[this.pos]!)) {
        val += this.expr[this.pos];
        this.pos++;
      }
      if (val === 'true') return { type: 'bool', value: true };
      if (val === 'false') return { type: 'bool', value: false };
      if (val === 'null') return { type: 'str', value: '' } as Token; // treat null as empty for comparison
      return { type: 'ident', value: val };
    }

    // 操作符
    const twoChar = this.expr.slice(this.pos, this.pos + 2);
    const twoCharOps = ['==', '!=', '>=', '<=', '&&', '||'];
    if (twoCharOps.includes(twoChar)) {
      this.pos += 2;
      return { type: 'op', value: twoChar };
    }

    const oneCharOps = ['>', '<', '!', '(', ')'];
    if (oneCharOps.includes(ch)) {
      this.pos++;
      if (ch === '(') return { type: 'lparen' };
      if (ch === ')') return { type: 'rparen' };
      return { type: 'op', value: ch };
    }

    throw new Error(`无法识别的字符: ${ch}（位置 ${this.pos}）`);
  }
}

class Parser {
  private tokenizer: Tokenizer;
  private current: Token;
  private context: Record<string, unknown>;

  constructor(expr: string, context: Record<string, unknown>) {
    this.tokenizer = new Tokenizer(expr);
    this.context = context;
    this.current = this.tokenizer.nextToken();
  }

  private eat(type: string, value?: string): Token {
    if (this.current.type !== type || (value !== undefined && (this.current as { value?: string }).value !== value)) {
      throw new Error(`期望 ${type}${value ? ' ' + value : ''}，实际 ${this.current.type}${'value' in this.current ? ' ' + String(this.current.value) : ''}`);
    }
    const tok = this.current;
    this.current = this.tokenizer.nextToken();
    return tok;
  }

  private peek(): Token {
    return this.current;
  }

  // 顶层：||
  parseOr(): unknown {
    let left = this.parseAnd();
    while (this.peek().type === 'op' && (this.peek() as { value: string }).value === '||') {
      this.eat('op', '||');
      const right = this.parseAnd();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  }

  // &&
  parseAnd(): unknown {
    let left = this.parseNot();
    while (this.peek().type === 'op' && (this.peek() as { value: string }).value === '&&') {
      this.eat('op', '&&');
      const right = this.parseNot();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  }

  // !
  parseNot(): unknown {
    if (this.peek().type === 'op' && (this.peek() as { value: string }).value === '!') {
      this.eat('op', '!');
      const val = this.parseNot();
      return !Boolean(val);
    }
    return this.parseCompare();
  }

  // 比较：> >= < <= == !=
  parseCompare(): unknown {
    const left = this.parsePrimary();
    const tok = this.peek();
    if (tok.type !== 'op') return left;
    const op = (tok as { value: string }).value;
    if (!['>', '>=', '<', '<=', '==', '!='].includes(op)) return left;

    this.eat('op');
    const right = this.parsePrimary();
    return compareValues(left, right, op);
  }

  // 基本值
  parsePrimary(): unknown {
    const tok = this.peek();

    if (tok.type === 'lparen') {
      this.eat('lparen');
      const val = this.parseOr();
      this.eat('rparen');
      return val;
    }

    if (tok.type === 'num') {
      this.eat('num');
      return tok.value;
    }
    if (tok.type === 'str') {
      this.eat('str');
      return tok.value;
    }
    if (tok.type === 'bool') {
      this.eat('bool');
      return tok.value;
    }

    if (tok.type === 'ident') {
      this.eat('ident');
      return resolvePath(this.context, tok.value);
    }

    if (tok.type === 'eof') {
      throw new Error('表达式意外结束');
    }

    throw new Error(`意外的 token: ${tok.type}`);
  }

  evaluate(): unknown {
    const result = this.parseOr();
    if (this.peek().type !== 'eof') {
      throw new Error(`表达式尾部有多余内容: ${this.peek().type}`);
    }
    return result;
  }
}

function compareValues(left: unknown, right: unknown, op: string): boolean {
  // 数字比较
  const lNum = Number(left);
  const rNum = Number(right);
  const bothNum = !isNaN(lNum) && !isNaN(rNum) && left !== '' && right !== '';

  switch (op) {
    case '==':
      if (bothNum) return lNum === rNum;
      return String(left) === String(right);
    case '!=':
      if (bothNum) return lNum !== rNum;
      return String(left) !== String(right);
    case '>':
      if (bothNum) return lNum > rNum;
      return String(left) > String(right);
    case '>=':
      if (bothNum) return lNum >= rNum;
      return String(left) >= String(right);
    case '<':
      if (bothNum) return lNum < rNum;
      return String(left) < String(right);
    case '<=':
      if (bothNum) return lNum <= rNum;
      return String(left) <= String(right);
    default:
      throw new Error(`不支持的操作符: ${op}`);
  }
}

function resolvePath(context: Record<string, unknown>, path: string): unknown {
  // 点号路径，如 start_1.query 或 query
  const parts = path.split('.');
  let current: unknown = context;
  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    if (typeof current === 'object' && part in (current as Record<string, unknown>)) {
      current = (current as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return current;
}

/**
 * 在给定上下文中安全求值表达式，返回布尔值
 * - 表达式为 null/空字符串/undefined 时返回 false
 * - 求值出错时抛出带描述的异常
 */
export function safeEvalBoolean(expression: string, context: Record<string, unknown>): boolean {
  const expr = (expression ?? '').trim();
  if (!expr) return false;

  const parser = new Parser(expr, context);
  const result = parser.evaluate();
  return Boolean(result);
}

/**
 * 安全求值表达式，返回原始值（可能是 string / number / boolean）
 */
export function safeEvalValue(expression: string, context: Record<string, unknown>): unknown {
  const expr = (expression ?? '').trim();
  if (!expr) return undefined;

  const parser = new Parser(expr, context);
  return parser.evaluate();
}

/**
 * 简单的 {{var}} / {{var.path}} 模板变量替换
 * 只替换合法的标识符路径，替换为字符串形式
 */
export function renderTemplate(template: string, context: Record<string, unknown>): string {
  if (!template) return '';
  return template.replace(/\{\{\s*([a-zA-Z_$][a-zA-Z0-9_$.]*)\s*\}\}/g, (_, path) => {
    const val = resolvePath(context, path);
    if (val === undefined || val === null) return '';
    if (typeof val === 'object') {
      try {
        return JSON.stringify(val);
      } catch {
        return String(val);
      }
    }
    return String(val);
  });
}
