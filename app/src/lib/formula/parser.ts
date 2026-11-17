/**
 * 公式 DSL 词法/语法解析（无 eval / new Function）。
 * 语法：数字、变量名、+ - * / % ^、括号、白名单函数调用。
 * 不支持字符串、数组、属性访问、赋值、语句分隔符等。
 */
import { FormulaError } from './errors';

export type AstNode =
  | { type: 'num'; value: number }
  | { type: 'var'; name: string }
  | { type: 'unary'; op: '+' | '-'; operand: AstNode }
  | { type: 'binary'; op: '+' | '-' | '*' | '/' | '%' | '^'; left: AstNode; right: AstNode }
  | { type: 'call'; name: string; args: AstNode[] };

type TokenType = 'num' | 'ident' | 'op' | 'lparen' | 'rparen' | 'comma' | 'eof';

interface Token {
  type: TokenType;
  value: string;
  pos: number;
}

const MAX_EXPRESSION_LENGTH = 2000;

export function tokenize(input: string): Token[] {
  if (typeof input !== 'string') throw new FormulaError('SYNTAX', '公式必须是字符串');
  if (input.length > MAX_EXPRESSION_LENGTH) {
    throw new FormulaError('TOO_LONG', `公式长度超过上限（${MAX_EXPRESSION_LENGTH} 字符）`);
  }
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(input[i + 1] ?? ''))) {
      const start = i;
      const m = /^(\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(input.slice(i));
      if (!m) throw new FormulaError('SYNTAX', `无法解析数字（位置 ${i}）`, i);
      tokens.push({ type: 'num', value: m[0], pos: start });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(i));
      if (!m) throw new FormulaError('SYNTAX', `无法解析变量名（位置 ${i}）`, i);
      tokens.push({ type: 'ident', value: m[0], pos: start });
      i += m[0].length;
      continue;
    }
    if ('+-*/%^'.includes(ch)) {
      tokens.push({ type: 'op', value: ch, pos: i });
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen', value: ch, pos: i });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen', value: ch, pos: i });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma', value: ch, pos: i });
      i++;
      continue;
    }
    throw new FormulaError('SYNTAX', `公式含有不允许的字符「${ch}」（位置 ${i}）`, i);
  }
  tokens.push({ type: 'eof', value: '', pos: input.length });
  return tokens;
}

export function parseExpression(input: string): AstNode {
  const tokens = tokenize(input);
  let pos = 0;

  const peek = (): Token => tokens[pos];
  const next = (): Token => tokens[pos++];

  function expect(type: TokenType, message: string): Token {
    const t = tokens[pos];
    if (t.type !== type) throw new FormulaError('SYNTAX', `${message}（位置 ${t.pos}）`, t.pos);
    pos++;
    return t;
  }

  function parseAdd(): AstNode {
    let left = parseMul();
    while (peek().type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = next().value as '+' | '-';
      const right = parseMul();
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  function parseMul(): AstNode {
    let left = parseUnary();
    while (peek().type === 'op' && (peek().value === '*' || peek().value === '/' || peek().value === '%')) {
      const op = next().value as '*' | '/' | '%';
      const right = parseUnary();
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  function parseUnary(): AstNode {
    if (peek().type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = next().value as '+' | '-';
      return { type: 'unary', op, operand: parseUnary() };
    }
    return parsePower();
  }

  function parsePower(): AstNode {
    const base = parsePrimary();
    if (peek().type === 'op' && peek().value === '^') {
      next();
      // 右结合；指数按一元表达式解析，允许 -2
      const exponent = parseUnary();
      return { type: 'binary', op: '^', left: base, right: exponent };
    }
    return base;
  }

  function parsePrimary(): AstNode {
    const t = peek();
    if (t.type === 'num') {
      next();
      const value = Number(t.value);
      if (!Number.isFinite(value)) throw new FormulaError('SYNTAX', `数字非法：${t.value}`, t.pos);
      return { type: 'num', value };
    }
    if (t.type === 'ident') {
      next();
      const name = t.value;
      if (peek().type === 'lparen') {
        next();
        const args: AstNode[] = [];
        if (peek().type !== 'rparen') {
          args.push(parseAdd());
          while (peek().type === 'comma') {
            next();
            args.push(parseAdd());
          }
        }
        expect('rparen', `函数 ${name} 缺少右括号`);
        return { type: 'call', name, args };
      }
      return { type: 'var', name };
    }
    if (t.type === 'lparen') {
      next();
      const inner = parseAdd();
      expect('rparen', '缺少右括号');
      return inner;
    }
    throw new FormulaError('SYNTAX', `公式语法错误（位置 ${t.pos}）`, t.pos);
  }

  const ast = parseAdd();
  if (peek().type !== 'eof') {
    throw new FormulaError('SYNTAX', `公式存在多余内容（位置 ${peek().pos}）`, peek().pos);
  }
  return ast;
}

/** 收集公式中引用到的变量名 */
export function collectVariables(ast: AstNode): string[] {
  const set = new Set<string>();
  const walk = (node: AstNode): void => {
    switch (node.type) {
      case 'var':
        set.add(node.name);
        break;
      case 'unary':
        walk(node.operand);
        break;
      case 'binary':
        walk(node.left);
        walk(node.right);
        break;
      case 'call':
        node.args.forEach(walk);
        break;
      default:
        break;
    }
  };
  walk(ast);
  return Array.from(set);
}
