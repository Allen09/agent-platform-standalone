/**
 * 结构化版本差异（纯函数，便于单测）。
 * 覆盖：变量增删改（类型/量纲/默认值/上下限等）、公式增删改、参数变更、执行方式变更。
 */

export interface DiffVariable {
  direction: string;
  code: string;
  name?: string;
  unit?: string | null;
  dimension?: string | null;
  data_type?: string;
  required?: boolean;
  default_value?: unknown;
  min_value?: number | null;
  max_value?: number | null;
  enum_values?: unknown[];
  source_type?: string | null;
  source_tag?: string | null;
  tunable?: boolean;
  description?: string | null;
}

export interface DiffFormula {
  output_code: string;
  expression: string;
  expression_lang?: string;
  unit?: string | null;
  depends_on?: string[];
  description?: string | null;
}

export interface DiffVersionLike {
  id: string;
  version: number;
  execution_mode?: string;
  runtime_id?: string | null;
  runtime_config?: Record<string, unknown>;
  change_summary?: string | null;
}

export interface FieldChange {
  field: string;
  from: unknown;
  to: unknown;
}

export interface VariableChange {
  key: string;
  direction: string;
  code: string;
  changes: FieldChange[];
  current?: DiffVariable;
  previous?: DiffVariable;
}

export interface FormulaChange {
  output_code: string;
  changes: FieldChange[];
  current?: DiffFormula;
  previous?: DiffFormula;
}

export interface VariableGroup {
  added: DiffVariable[];
  removed: DiffVariable[];
  modified: VariableChange[];
}

export interface FormulaGroup {
  added: DiffFormula[];
  removed: DiffFormula[];
  modified: FormulaChange[];
}

const VARIABLE_FIELDS: Array<keyof DiffVariable> = [
  'name',
  'unit',
  'dimension',
  'data_type',
  'required',
  'default_value',
  'min_value',
  'max_value',
  'enum_values',
  'source_type',
  'source_tag',
  'tunable',
  'description',
];

const FORMULA_FIELDS: Array<keyof DiffFormula> = [
  'expression',
  'expression_lang',
  'unit',
  'depends_on',
  'description',
];

function normalize(value: unknown): unknown {
  if (value === undefined) return null;
  return value;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function diffFields<T extends Record<string, unknown>>(
  current: T,
  previous: T,
  fields: Array<keyof T>,
): FieldChange[] {
  const changes: FieldChange[] = [];
  for (const field of fields) {
    if (!sameValue(current[field], previous[field])) {
      changes.push({ field: String(field), from: normalize(previous[field]), to: normalize(current[field]) });
    }
  }
  return changes;
}

function variableKey(v: DiffVariable): string {
  return `${v.direction}:${v.code}`;
}

function compareVariables(left: DiffVariable[], right: DiffVariable[]): VariableGroup {
  const leftMap = new Map(left.map((v) => [variableKey(v), v]));
  const rightMap = new Map(right.map((v) => [variableKey(v), v]));
  const added: DiffVariable[] = [];
  const removed: DiffVariable[] = [];
  const modified: VariableChange[] = [];

  for (const [key, current] of leftMap) {
    const previous = rightMap.get(key);
    if (!previous) {
      added.push(current);
      continue;
    }
    const changes = diffFields(
      current as unknown as Record<string, unknown>,
      previous as unknown as Record<string, unknown>,
      VARIABLE_FIELDS,
    );
    if (changes.length > 0) {
      modified.push({
        key,
        direction: current.direction,
        code: current.code,
        changes,
        current,
        previous,
      });
    }
  }
  for (const [key, previous] of rightMap) {
    if (!leftMap.has(key)) removed.push(previous);
  }
  return { added, removed, modified };
}

function compareFormulas(left: DiffFormula[], right: DiffFormula[]): FormulaGroup {
  const leftMap = new Map(left.map((f) => [f.output_code, f]));
  const rightMap = new Map(right.map((f) => [f.output_code, f]));
  const added: DiffFormula[] = [];
  const removed: DiffFormula[] = [];
  const modified: FormulaChange[] = [];

  for (const [code, current] of leftMap) {
    const previous = rightMap.get(code);
    if (!previous) {
      added.push(current);
      continue;
    }
    const changes = diffFields(
      current as unknown as Record<string, unknown>,
      previous as unknown as Record<string, unknown>,
      FORMULA_FIELDS,
    );
    if (changes.length > 0) {
      modified.push({ output_code: code, changes, current, previous });
    }
  }
  for (const [code, previous] of rightMap) {
    if (!leftMap.has(code)) removed.push(previous);
  }
  return { added, removed, modified };
}

export function computeVersionDiff(
  left: { version: DiffVersionLike; variables: DiffVariable[]; formulas: DiffFormula[] },
  right: { version: DiffVersionLike; variables: DiffVariable[]; formulas: DiffFormula[] },
): Record<string, unknown> {
  const allVariables = compareVariables(left.variables, right.variables);
  const parametersLeft = left.variables.filter((v) => v.direction === 'parameter' || v.direction === 'constant');
  const parametersRight = right.variables.filter((v) => v.direction === 'parameter' || v.direction === 'constant');
  const parameters = compareVariables(parametersLeft, parametersRight);
  const formulas = compareFormulas(left.formulas, right.formulas);

  const executionChanges: FieldChange[] = [];
  const executionFields: Array<keyof DiffVersionLike> = [
    'execution_mode',
    'runtime_id',
    'runtime_config',
    'change_summary',
  ];
  for (const field of executionFields) {
    if (!sameValue(left.version[field], right.version[field])) {
      executionChanges.push({
        field: String(field),
        from: normalize(right.version[field]),
        to: normalize(left.version[field]),
      });
    }
  }

  const summary = {
    variables_added: allVariables.added.length,
    variables_removed: allVariables.removed.length,
    variables_modified: allVariables.modified.length,
    parameters_added: parameters.added.length,
    parameters_removed: parameters.removed.length,
    parameters_modified: parameters.modified.length,
    formulas_added: formulas.added.length,
    formulas_removed: formulas.removed.length,
    formulas_modified: formulas.modified.length,
    execution_changed: executionChanges.length,
    total_changes:
      allVariables.added.length +
      allVariables.removed.length +
      allVariables.modified.length +
      formulas.added.length +
      formulas.removed.length +
      formulas.modified.length +
      executionChanges.length,
  };

  return {
    left: { id: left.version.id, version: left.version.version },
    right: { id: right.version.id, version: right.version.version },
    variables: allVariables,
    parameters,
    formulas,
    execution: { changes: executionChanges },
    summary,
  };
}
