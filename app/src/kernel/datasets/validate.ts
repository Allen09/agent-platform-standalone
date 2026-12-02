import { KernelError, type KernelErrorCode } from '../errors';
import type { Role } from '../contracts';
import type {
  DatasetColumnDefinition,
  DatasetDefinition,
  DatasetScopeContext,
  ProjectionColumn,
  ValidatedQuery,
} from './types';
import { deparseSql, parseSql } from './parser';

type Obj = Record<string, unknown>;

const MAX_SQL_LENGTH = 32 * 1024;
const MAX_NODES = 2000;
const MAX_SELECT_ITEMS = 128;
const MAX_JOINS = 4;
const MAX_SELECTS = 20;
const MAX_CTES = 8;
const MAX_UNION_BRANCHES = 8;
const MAX_OFFSET = 10_000;

const FORBIDDEN_STMT_KEYS = [
  'InsertStmt',
  'UpdateStmt',
  'DeleteStmt',
  'MergeStmt',
  'CreateStmt',
  'AlterTableStmt',
  'DropStmt',
  'TruncateStmt',
  'GrantStmt',
  'RevokeStmt',
  'CopyStmt',
  'VacuumStmt',
  'ExplainStmt',
  'VariableSetStmt',
  'VariableShowStmt',
  'PrepareStmt',
  'ExecuteStmt',
  'DeallocateStmt',
  'DeclareCursorStmt',
  'FetchStmt',
  'ClosePortalStmt',
  'ListenStmt',
  'NotifyStmt',
  'LockStmt',
  'CallStmt',
  'DoStmt',
  'RefreshMatViewStmt',
  'CommentStmt',
  'CreateFunctionStmt',
  'CreateRoleStmt',
  'CreateSchemaStmt',
  'CreateExtensionStmt',
  'TransactionStmt',
  'DiscardStmt',
  'CheckPointStmt',
  'ReindexStmt',
  'ClusterStmt',
  'AlterDatabaseStmt',
  'CreateDatabaseStmt',
  'DropDatabaseStmt',
];

const FORBIDDEN_NODE_KEYS = [
  'IntoClause',
  'RangeFunction',
  'RangeTableSample',
  'LockingClause',
  // P1.1 不做派生列血缘推断：子查询/CTE 可能把脱敏列改名后绕过列策略。
  'RangeSubselect',
  'CommonTableExpr',
  'SubLink',
];

const ALLOWED_FUNCTIONS = new Set([
  'count',
  'sum',
  'avg',
  'min',
  'max',
  'coalesce',
  'nullif',
  'greatest',
  'least',
  'abs',
  'round',
  'ceil',
  'ceiling',
  'floor',
  'power',
  'sqrt',
  'mod',
  'length',
  'char_length',
  'lower',
  'upper',
  'trim',
  'btrim',
  'ltrim',
  'rtrim',
  'substring',
  'substr',
  'replace',
  'concat',
  'concat_ws',
  'to_char',
  'to_date',
  'to_timestamp',
  'date_trunc',
  'extract',
  'date_part',
  'now',
  'current_date',
  'current_timestamp',
  'bool_and',
  'bool_or',
  'string_agg',
  'array_agg',
  'jsonb_agg',
  'json_agg',
  'row_number',
  'rank',
  'dense_rank',
  'lag',
  'lead',
]);

const ALLOWED_OPERATORS = new Set([
  '=',
  '<>',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  '+',
  '-',
  '*',
  '/',
  '%',
  '||',
  '~~',
  '!~~',
  '~~*',
  '!~~*',
]);

const ALLOWED_CASTS = new Set([
  'int2',
  'int4',
  'int8',
  'smallint',
  'integer',
  'bigint',
  'float4',
  'float8',
  'real',
  'double precision',
  'numeric',
  'decimal',
  'text',
  'varchar',
  'character varying',
  'char',
  'character',
  'bpchar',
  'date',
  'timestamp',
  'timestamptz',
  'timestamp with time zone',
  'time',
  'timetz',
  'time with time zone',
  'boolean',
  'bool',
  'uuid',
  'json',
  'jsonb',
]);

const ALLOWED_OPERATOR_KINDS = new Set([
  'AEXPR_OP',
  'AEXPR_OP_ANY',
  'AEXPR_OP_ALL',
  'AEXPR_DISTINCT',
  'AEXPR_NOT_DISTINCT',
  'AEXPR_NULLIF',
  'AEXPR_IN',
  'AEXPR_LIKE',
  'AEXPR_ILIKE',
  'AEXPR_BETWEEN',
  'AEXPR_NOT_BETWEEN',
  'AEXPR_BETWEEN_SYM',
  'AEXPR_NOT_BETWEEN_SYM',
]);

function fail(code: KernelErrorCode, message: string): never {
  throw new KernelError(code, message);
}

function asObj(value: unknown): Obj | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Obj)
    : null;
}

function asArr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringNode(value: unknown): string | null {
  const obj = asObj(value);
  const str = asObj(obj?.String);
  return typeof str?.sval === 'string' ? str.sval : null;
}

function nodeName(value: unknown): string | null {
  const obj = asObj(value);
  if (!obj) return null;
  const keys = Object.keys(obj);
  return keys.length === 1 ? keys[0] : null;
}

function walk(value: unknown, visit: (node: Obj) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit);
    return;
  }
  const obj = asObj(value);
  if (!obj) return;
  visit(obj);
  for (const child of Object.values(obj)) walk(child, visit);
}

function columnRefParts(ref: unknown): {
  ok: boolean;
  star: boolean;
  qualifier: string | null;
  name: string | null;
} {
  const fields = asArr(asObj(ref)?.fields);
  let star = false;
  const names: string[] = [];
  for (const field of fields) {
    if (asObj(field)?.A_Star) {
      star = true;
      continue;
    }
    const name = stringNode(field);
    if (name === null) return { ok: false, star: false, qualifier: null, name: null };
    names.push(name);
  }
  if (star) {
    return {
      ok: names.length === 0 || names.length === 1,
      star: true,
      qualifier: names[0] ?? null,
      name: null,
    };
  }
  if (names.length === 0 || names.length > 2) {
    return { ok: false, star: false, qualifier: null, name: null };
  }
  return {
    ok: true,
    star: false,
    qualifier: names.length === 2 ? names[0] : null,
    name: names[names.length - 1] ?? null,
  };
}

function postgresRelation(rv: Obj): { schema: string; name: string; alias: string } | null {
  const name = typeof rv.relname === 'string' ? rv.relname : null;
  if (!name) return null;
  const schema = typeof rv.schemaname === 'string' ? rv.schemaname : 'public';
  const aliasObj = asObj(rv.alias);
  const alias = typeof aliasObj?.aliasname === 'string' ? aliasObj.aliasname : name;
  return { schema, name, alias };
}

function roleAllowed(column: DatasetColumnDefinition, role: Role): boolean {
  if (column.deniedRoles.includes(role)) return false;
  return column.allowedRoles.length === 0 || column.allowedRoles.includes(role);
}

function isMasked(column: DatasetColumnDefinition): boolean {
  return column.maskType !== null;
}

function intConst(value: unknown): number | null {
  const obj = asObj(value);
  if (!obj) return null;
  const aConst = asObj(obj.A_Const);
  if (!aConst) return null;
  const ival = asObj(aConst.ival);
  const raw = ival?.ival;
  if (typeof raw === 'number' && Number.isInteger(raw)) return raw;
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) return Number(raw);
  return null;
}

function makeIntConst(value: number): Obj {
  return { A_Const: { ival: { ival: value } } };
}

function makeString(value: string): Obj {
  return { String: { sval: value } };
}

function makeColumnRef(column: string, qualifier?: string | null): Obj {
  return {
    ColumnRef: {
      fields:
        qualifier && qualifier.length > 0
          ? [makeString(qualifier), makeString(column)]
          : [makeString(column)],
    },
  };
}

function makeParam(number: number): Obj {
  return { ParamRef: { number } };
}

function makeComparison(
  column: string,
  qualifier: string | null,
  operator: string,
  paramNumber: number,
  any: boolean,
): Obj {
  return {
    A_Expr: {
      kind: any ? 'AEXPR_OP_ANY' : 'AEXPR_OP',
      name: [makeString(operator)],
      lexpr: makeColumnRef(column, qualifier),
      rexpr: makeParam(paramNumber),
    },
  };
}

function andAll(items: Obj[]): Obj {
  if (items.length === 1) return items[0];
  return { BoolExpr: { boolop: 'AND_EXPR', args: items } };
}

function directFromAliases(select: Obj, definition: DatasetDefinition): string[] {
  const aliases: string[] = [];
  const visitFrom = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visitFrom(item);
      return;
    }
    const obj = asObj(value);
    if (!obj) return;
    const rv = asObj(obj.RangeVar);
    if (rv) {
      const rel = postgresRelation(rv);
      if (
        rel &&
        rel.schema === definition.schemaName &&
        rel.name === definition.relationName
      ) {
        aliases.push(rel.alias);
      }
      return;
    }
    const join = asObj(obj.JoinExpr);
    if (join) {
      visitFrom(join.larg);
      visitFrom(join.rarg);
    }
  };
  visitFrom(select.fromClause);
  return aliases;
}

function expandStars(
  selects: Obj[],
  definition: DatasetDefinition,
  role: Role,
): { omitted: string[] } {
  const omitted = new Set<string>();
  for (const select of selects) {
    const targetList = asArr(select.targetList);
    const next: unknown[] = [];
    for (const item of targetList) {
      const resTarget = asObj(asObj(item)?.ResTarget);
      const columnRef = asObj(resTarget?.val)?.ColumnRef;
      const parts = columnRef ? columnRefParts(columnRef) : null;
      if (!resTarget || !parts?.star) {
        next.push(item);
        continue;
      }
      const directAliases = directFromAliases(select, definition);
      if (directAliases.length === 0) {
        fail('DATASET_SQL_FORBIDDEN', '不支持对子查询/CTE 使用 *，请显式列出列');
      }
      if (parts.qualifier && !directAliases.includes(parts.qualifier)) {
        fail('DATASET_COLUMN_UNKNOWN', '未知的表别名');
      }
      if (!parts.qualifier && directAliases.length !== 1) {
        fail('DATASET_SQL_FORBIDDEN', '多表查询必须显式列出列');
      }
      const visible = definition.columns.filter(
        (column) => !column.hidden && roleAllowed(column, role),
      );
      if (visible.length === 0) {
        fail('DATASET_COLUMN_DENIED', '该数据集没有当前角色可见的列');
      }
      for (const column of definition.columns) {
        if (!visible.includes(column)) omitted.add(column.name);
      }
      for (const column of visible) {
        next.push({
          ResTarget: {
            name: column.name,
            val: makeColumnRef(column.name, parts.qualifier),
          },
        });
      }
    }
    if (targetList.length > 0) select.targetList = next;
  }
  return { omitted: Array.from(omitted) };
}

export async function validateAndRewrite(input: {
  sql: string;
  definition: DatasetDefinition;
  scope: DatasetScopeContext;
}): Promise<ValidatedQuery> {
  const { sql, definition, scope } = input;
  if (sql.length > MAX_SQL_LENGTH) {
    fail('DATASET_SQL_TOO_COMPLEX', 'SQL 过长');
  }

  let ast: Awaited<ReturnType<typeof parseSql>>;
  try {
    ast = await parseSql(sql);
  } catch {
    fail('DATASET_SQL_PARSE_FAILED', 'SQL 解析失败');
  }

  const stmts = asArr((ast as Obj).stmts);
  if (stmts.length !== 1) {
    fail('DATASET_SQL_FORBIDDEN', '只允许单条 SELECT');
  }
  const statement = asObj(asObj(stmts[0])?.stmt);
  const rootSelect = asObj(statement?.SelectStmt);
  if (!rootSelect) fail('DATASET_SQL_FORBIDDEN', '只允许 SELECT');

  let nodeCount = 0;
  walk(statement, (node) => {
    nodeCount += 1;
    for (const key of Object.keys(node)) {
      if (FORBIDDEN_STMT_KEYS.includes(key)) {
        fail('DATASET_SQL_FORBIDDEN', `禁止的语句类型：${key}`);
      }
      if (FORBIDDEN_NODE_KEYS.includes(key)) {
        fail('DATASET_SQL_FORBIDDEN', `禁止的语法：${key}`);
      }
      if (node.ParamRef) fail('DATASET_SQL_FORBIDDEN', '不接受调用方参数');
    }
  });
  if (nodeCount > MAX_NODES) fail('DATASET_SQL_TOO_COMPLEX', 'AST 节点过多');

  const selects: Obj[] = [];
  walk(statement, (node) => {
    const select = asObj(node.SelectStmt);
    if (select) selects.push(select);
  });
  if (selects.length > MAX_SELECTS) fail('DATASET_SQL_TOO_COMPLEX', '子查询过多');

  const withClause = asObj(rootSelect.withClause);
  if (withClause?.recursive === true) {
    fail('DATASET_SQL_FORBIDDEN', '不允许递归 CTE');
  }
  if (asArr(withClause?.ctes).length > MAX_CTES) {
    fail('DATASET_SQL_TOO_COMPLEX', 'CTE 过多');
  }
  if (asArr(rootSelect.lockingClause).length > 0) {
    fail('DATASET_SQL_FORBIDDEN', '不允许加锁查询');
  }

  const expanded = expandStars(selects, definition, scope.actorRole);
  const columnMap = new Map(
    definition.columns.map((column) => [column.name.toLowerCase(), column]),
  );
  const scopeColumns = new Set(
    [definition.tenantColumn, definition.orgColumn, definition.ownerColumn]
      .filter((value): value is string => Boolean(value))
      .map((value) => value.toLowerCase()),
  );

  const ranges: Obj[] = [];
  const columnRefs: Array<{ node: Obj; ref: Obj }> = [];
  const directRefs = new Set<Obj>();
  let joinCount = 0;
  let unionCount = 0;
  const aliases = new Set<string>();

  walk(statement, (node) => {
    const rv = asObj(node.RangeVar);
    if (rv) {
      ranges.push(rv);
      const rel = postgresRelation(rv);
      if (!rel) fail('DATASET_RELATION_DENIED', '无法识别的关系');
      if (rel.schema !== definition.schemaName || rel.name !== definition.relationName) {
        fail('DATASET_RELATION_DENIED', '只允许查询绑定的数据集关系');
      }
      aliases.add(rel.alias);
      aliases.add(rel.name);
    }
    if (node.JoinExpr) joinCount += 1;
    const select = asObj(node.SelectStmt);
    if (select && typeof select.op === 'string' && select.op !== 'SETOP_NONE') {
      unionCount += 1;
      fail('DATASET_SQL_FORBIDDEN', 'P1.1 不支持 UNION/集合运算');
    }
    const ref = asObj(node.ColumnRef);
    if (ref) columnRefs.push({ node, ref });
  });

  if (ranges.length === 0) fail('DATASET_SQL_FORBIDDEN', '查询未引用数据集关系');
  if (joinCount > MAX_JOINS) fail('DATASET_SQL_TOO_COMPLEX', 'JOIN 过多');
  if (unionCount > MAX_UNION_BRANCHES) fail('DATASET_SQL_TOO_COMPLEX', 'UNION 分支过多');

  for (const select of selects) {
    const targetList = asArr(select.targetList);
    if (targetList.length > MAX_SELECT_ITEMS) {
      fail('DATASET_SQL_TOO_COMPLEX', 'SELECT 项过多');
    }
    for (const item of targetList) {
      const resTarget = asObj(asObj(item)?.ResTarget);
      const ref = asObj(asObj(resTarget?.val)?.ColumnRef);
      if (ref) directRefs.add(ref);
    }
  }

  for (const { ref } of columnRefs) {
    const parts = columnRefParts(ref);
    if (!parts.ok || !parts.name) {
      fail('DATASET_COLUMN_UNKNOWN', '无法识别的列引用');
    }
    if (parts.qualifier && !aliases.has(parts.qualifier)) {
      fail('DATASET_COLUMN_UNKNOWN', '未知的表别名');
    }
    const name = parts.name;
    const key = name.toLowerCase();
    if (['ctid', 'xmin', 'xmax', 'cmin', 'cmax', 'tableoid'].includes(key)) {
      fail('DATASET_COLUMN_DENIED', '禁止系统列');
    }
    if (scopeColumns.has(key)) {
      fail('DATASET_ROW_SCOPE_OVERRIDE', '不允许在 SQL 中指定行范围列');
    }
    const column = columnMap.get(key);
    if (!column) fail('DATASET_COLUMN_UNKNOWN', `未知列：${name}`);
    if (!roleAllowed(column, scope.actorRole)) {
      fail('DATASET_COLUMN_DENIED', `列不可见：${name}`);
    }
    if (column.hidden) fail('DATASET_COLUMN_DENIED', `列不可见：${name}`);
    const direct = directRefs.has(ref);
    if (!direct) {
      if (column.usage === 'select' || column.usage === 'select_filter') {
        fail('DATASET_COLUMN_USAGE_DENIED', `列只能直接投影：${name}`);
      }
      if (isMasked(column)) {
        fail('DATASET_COLUMN_USAGE_DENIED', `脱敏列不能用于过滤/排序/聚合：${name}`);
      }
    }
  }

  walk(statement, (node) => {
    const func = asObj(node.FuncCall);
    if (func) {
      const names = asArr(func.funcname).map(stringNode).filter((v): v is string => Boolean(v));
      const name = names[names.length - 1]?.toLowerCase();
      if (!name || !ALLOWED_FUNCTIONS.has(name)) {
        fail('DATASET_FUNCTION_DENIED', `函数不允许：${name ?? 'unknown'}`);
      }
    }
    const expr = asObj(node.A_Expr);
    if (expr) {
      const kind = typeof expr.kind === 'string' ? expr.kind : '';
      if (!ALLOWED_OPERATOR_KINDS.has(kind)) {
        fail('DATASET_FUNCTION_DENIED', `运算符类型不允许：${kind}`);
      }
      const op = asArr(expr.name).map(stringNode).find((v): v is string => Boolean(v));
      if (op && !ALLOWED_OPERATORS.has(op)) {
        fail('DATASET_FUNCTION_DENIED', `运算符不允许：${op}`);
      }
    }
    const cast = asObj(node.TypeCast);
    if (cast) {
      const typeName = asObj(cast.typeName);
      const names = asArr(typeName?.names)
        .map(stringNode)
        .filter((v): v is string => Boolean(v));
      const name = names[names.length - 1]?.toLowerCase() ?? '';
      if (!ALLOWED_CASTS.has(name)) {
        fail('DATASET_FUNCTION_DENIED', `类型转换不允许：${name}`);
      }
    }
  });

  for (const select of selects) {
    const limit = intConst(select.limitCount);
    if (select.limitCount && limit === null) {
      fail('DATASET_SQL_FORBIDDEN', 'LIMIT 必须是整数常量');
    }
    const offset = intConst(select.limitOffset);
    if (select.limitOffset && offset === null) {
      fail('DATASET_SQL_FORBIDDEN', 'OFFSET 必须是整数常量');
    }
    if (offset !== null && (offset < 0 || offset > MAX_OFFSET)) {
      fail('DATASET_SQL_TOO_COMPLEX', 'OFFSET 超限');
    }
    if (limit !== null && limit < 0) {
      fail('DATASET_SQL_FORBIDDEN', 'LIMIT 不能为负');
    }
    if (select.limitCount || select.limitOffset) {
      // 只在顶层收紧 LIMIT；子查询的 LIMIT 保持不动。
      if (select === rootSelect && (limit === null || limit > definition.maxRows)) {
        select.limitCount = makeIntConst(definition.maxRows + 1);
      }
    } else if (select === rootSelect) {
      select.limitCount = makeIntConst(definition.maxRows + 1);
    }
  }

  // GROUP BY / ORDER BY 的位置序号会绕过列用途检查，P1.1 直接拒绝。
  for (const select of selects) {
    for (const item of asArr(select.groupClause)) {
      if (asObj(asObj(item)?.A_Const)) {
        fail('DATASET_COLUMN_USAGE_DENIED', 'GROUP BY 不支持位置序号');
      }
    }
    for (const sort of asArr(select.sortClause)) {
      const sortBy = asObj(asObj(sort)?.SortBy);
      const sortNode = asObj(sortBy?.node);
      if (sortNode?.A_Const) {
        fail('DATASET_COLUMN_USAGE_DENIED', 'ORDER BY 不支持位置序号');
      }
    }
  }

  const projection = buildProjection(rootSelect, definition, scope.actorRole);
  if (
    asArr(rootSelect.distinctClause).length > 0 &&
    projection.some((column) => column.masked)
  ) {
    fail('DATASET_COLUMN_USAGE_DENIED', '脱敏列不能参与 DISTINCT');
  }

  const params: unknown[] = [];
  let paramNumber = 0;
  const addParam = (value: unknown): number => {
    params.push(value);
    paramNumber += 1;
    return paramNumber;
  };

  const policies =
    definition.rowPolicies.length > 0
      ? definition.rowPolicies
      : deriveRowPolicies(definition);
  if (definition.rowScope !== 'global' && !policies.some((policy) => policy.required)) {
    fail('DATASET_SCOPE_DENIED', '数据集缺少强制行策略');
  }
  const scopePredicates = (qualifier: string): Obj[] => {
    const predicates: Obj[] = [];
    for (const policy of policies) {
      if (!policy.required) continue;
      const column = policy.columnName;
      if (!column) fail('DATASET_SCOPE_DENIED', '行策略缺少列');
      if (policy.source === 'tenant') {
        if (typeof scope.tenantId !== 'string' || !scope.tenantId) {
          fail('DATASET_SCOPE_DENIED', '缺少租户上下文');
        }
        const n = addParam(scope.tenantId);
        predicates.push(makeComparison(column, qualifier, '=', n, false));
      } else if (policy.source === 'actor') {
        if (!scope.actorId) fail('DATASET_SCOPE_DENIED', '缺少调用者上下文');
        const n = addParam(scope.actorId);
        predicates.push(makeComparison(column, qualifier, '=', n, false));
      } else {
        if (scope.orgUnits.length === 0) {
          fail('DATASET_SCOPE_DENIED', '调用者没有可用的组织范围');
        }
        const n = addParam(scope.orgUnits);
        predicates.push(makeComparison(column, qualifier, '=', n, true));
      }
    }
    return predicates;
  };

  for (const select of selects) {
    const fromAliases = directFromAliases(select, definition);
    if (fromAliases.length === 0) continue;
    const predicates: Obj[] = [];
    for (const alias of fromAliases) {
      predicates.push(...scopePredicates(alias));
    }
    if (predicates.length === 0) {
      if (definition.rowScope === 'global' && scope.actorRole !== 'admin') {
        fail('DATASET_SCOPE_DENIED', '全局数据集只允许管理员查询');
      }
      continue;
    }
    const combined = andAll(predicates);
    const existing = asObj(select.whereClause);
    select.whereClause = existing
      ? { BoolExpr: { boolop: 'AND_EXPR', args: [existing, combined] } }
      : combined;
  }

  let rewritten: string;
  try {
    rewritten = await deparseSql(ast as never);
  } catch {
    fail('DATASET_SQL_PARSE_FAILED', 'SQL 重写失败');
  }

  return {
    sql: rewritten,
    params,
    projection,
    omittedColumns: expanded.omitted,
    referencedColumns: Array.from(
      new Set(
        columnRefs
          .map(({ ref }) => columnRefParts(ref).name)
          .filter((value): value is string => Boolean(value)),
      ),
    ),
  };
}

function deriveRowPolicies(definition: DatasetDefinition): DatasetDefinition['rowPolicies'] {
  if (definition.rowScope === 'tenant' && definition.tenantColumn) {
    return [
      { columnName: definition.tenantColumn, source: 'tenant', operator: '=', required: true },
    ];
  }
  if (definition.rowScope === 'org' && definition.orgColumn) {
    return [
      { columnName: definition.orgColumn, source: 'org_subtree', operator: 'IN', required: true },
    ];
  }
  if (definition.rowScope === 'user' && definition.ownerColumn) {
    return [
      { columnName: definition.ownerColumn, source: 'actor', operator: '=', required: true },
    ];
  }
  return [];
}

function buildProjection(
  rootSelect: Obj,
  definition: DatasetDefinition,
  role: Role,
): ProjectionColumn[] {
  const source =
    asArr(rootSelect.targetList).length > 0
      ? rootSelect
      : asObj(asObj(rootSelect.larg)?.SelectStmt) ?? rootSelect;
  const columnMap = new Map(
    definition.columns.map((column) => [column.name.toLowerCase(), column]),
  );
  const projection: ProjectionColumn[] = [];
  for (const item of asArr(source.targetList)) {
    const resTarget = asObj(asObj(item)?.ResTarget);
    if (!resTarget) continue;
    const ref = asObj(asObj(resTarget.val)?.ColumnRef);
    const parts = ref ? columnRefParts(ref) : null;
    if (parts?.name) {
      const column = columnMap.get(parts.name.toLowerCase()) ?? null;
      const visible = column ? !column.hidden && roleAllowed(column, role) : false;
      if (column && visible) {
        projection.push({
          outputName:
            typeof resTarget.name === 'string' && resTarget.name
              ? resTarget.name
              : column.name,
          sourceColumn: column,
          type: column.dataType,
          masked: isMasked(column),
        });
        continue;
      }
    }
    projection.push({
      outputName:
        typeof resTarget.name === 'string' && resTarget.name
          ? resTarget.name
          : '?column?',
      sourceColumn: null,
      type: 'unknown',
      masked: false,
    });
  }
  return projection;
}
