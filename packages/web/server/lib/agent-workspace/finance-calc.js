// Deterministic finance calculations for the built-in Finance pack.
//
// The pack's agents interpret, explain and author a model; this module is the
// only place that turns source lines, assumptions and formulas into numbers.
// It is deliberately plain data-in/data-out: no artifact store, no filesystem,
// no network, no session and no spreadsheet dependency. `finance-gate.js`
// reads the task-16 artifact store and calls this module to verify a run.
//
// Formula support is a documented subset, never `eval`: numeric literals,
// line/formula/assumption references, `+ - * / ^`, parentheses, and the
// functions SUM, AVG, MIN, MAX, ABS and ROUND. A bare reference is the value
// for the current period; SUM/AVG/MIN/MAX read a reference across all periods.
// Anything else is rejected with a formula id so the reviewer can point at the
// exact cell the model got wrong.
//
// A declared output is not evidence. `calculateFinanceModel` recomputes every
// formula from the source lines and fails when a declared value, a label or a
// reconciliation check disagrees with the computation. That is what stops
// LLM-only arithmetic from passing the finance gate.
import { createHash } from 'node:crypto';

export const FINANCE_ENGINE_VERSION = 'finance-calc/1';
const FINANCE_SOURCE_VERSION = 'finance-source/1';
const FINANCE_ASSUMPTIONS_VERSION = 'finance-assumptions/1';
export const FINANCE_MODEL_VERSION = 'finance-model/1';
export const FINANCE_BASES = Object.freeze(['actual', 'estimate', 'forecast']);
const FINANCE_DEFAULT_TOLERANCE = 0.01;

export const FINANCE_FORMULA_SUBSET = Object.freeze({
  operators: Object.freeze(['+', '-', '*', '/', '^', '(', ')', ',']),
  references: 'a line, formula or assumption id; a bare id is the value for the current period',
  functions: Object.freeze(['SUM', 'AVG', 'MIN', 'MAX', 'ABS', 'ROUND']),
  aggregates: 'SUM/AVG/MIN/MAX take one or more references and read them across every period',
  notes: Object.freeze([
    'numeric literals use a dot decimal separator and no thousands separators',
    'a formula result is computed once per declared period',
    'unsupported syntax, unknown references, unknown functions and division by zero fail the model',
  ]),
});

const TOKEN_NUMBER = /^[0-9]+(?:\.[0-9]+)?$/;
const IDENTIFIER_START = /[A-Za-z_]/;
const IDENTIFIER_PART = /[A-Za-z0-9_]/;
const AGGREGATE_FUNCTIONS = new Set(['SUM', 'AVG', 'MIN', 'MAX']);
const VALUE_TAG_OBJECT = '[object Object]';
const VALUE_TAG_STRING = '[object String]';

const valueTag = (value) => Object.prototype.toString.call(value);

export class FinanceCalculationError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'FinanceCalculationError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

const fail = (code, message, details) => {
  throw new FinanceCalculationError(message, code, details);
};

const isRecord = (value) => value !== null && valueTag(value) === VALUE_TAG_OBJECT;
const isString = (value) => valueTag(value) === VALUE_TAG_STRING;
const isFiniteNumber = (value) => Object.prototype.toString.call(value) === '[object Number]' && Number.isFinite(value);

function requireFiniteNumber(value, label) {
  if (!isFiniteNumber(value)) {
    fail('finance_number_invalid', `${label} must be a finite number`);
  }
  return value;
}

function requirePeriods(value) {
  if (!Array.isArray(value) || value.length === 0) {
    fail('finance_periods_missing', 'the finance model needs at least one period');
  }
  const periods = [];
  const seen = new Set();
  for (const entry of value) {
    if (!isString(entry) || entry.trim() === '') {
      fail('finance_periods_missing', 'each finance period must be a non-empty string');
    }
    const period = entry.trim();
    if (seen.has(period)) {
      fail('finance_periods_duplicate', `duplicate finance period: ${period}`, { period });
    }
    seen.add(period);
    periods.push(period);
  }
  return periods;
}

function requireBasis(value, label) {
  if (value === undefined) return undefined;
  if (!isString(value) || !FINANCE_BASES.includes(value)) {
    fail('finance_basis_invalid', `${label} basis must be one of ${FINANCE_BASES.join(', ')}`, { basis: value });
  }
  return value;
}

function assertNoDuplicateId(seen, id, kind) {
  if (seen.has(id)) {
    fail(`finance_${kind}_duplicate`, `duplicate ${kind} id: ${id}`, { id });
  }
  seen.add(id);
}

function numberList(values, label, periods) {
  if (!Array.isArray(values)) {
    fail('finance_line_invalid', `${label} values must be an array`, { id: label });
  }
  if (values.length !== periods.length) {
    fail(
      'finance_line_inconsistent',
      `${label} has ${values.length} values for ${periods.length} periods`,
      { id: label, valueCount: values.length, periodCount: periods.length },
    );
  }
  return values.map((value, index) => {
    if (!isFiniteNumber(value)) {
      fail('finance_line_invalid', `${label} has a non-numeric value at ${periods[index]}`, { id: label, period: periods[index] });
    }
    return value;
  });
}

function sourceList(sources) {
  if (!Array.isArray(sources) || sources.length === 0) {
    fail('finance_sources_missing', 'source data must name at least one source');
  }
  const seen = new Set();
  return sources.map((source) => {
    if (!isRecord(source) || !isString(source.id) || source.id.trim() === '') {
      fail('finance_source_invalid', 'each source needs a non-empty id');
    }
    const id = source.id.trim();
    assertNoDuplicateId(seen, id, 'source');
    const reference = isString(source.reference) && source.reference.trim() !== ''
      ? source.reference.trim()
      : id;
    return Object.freeze({
      id,
      kind: isString(source.kind) && source.kind.trim() !== '' ? source.kind.trim() : 'reference',
      reference,
    });
  });
}

function normalizeLines(lines, periods, sources) {
  if (!Array.isArray(lines) || lines.length === 0) {
    fail('finance_lines_missing', 'source data must contain at least one line');
  }
  const sourceIds = new Set(sources.map((source) => source.id));
  const seen = new Set();
  return lines.map((line) => {
    if (!isRecord(line) || !isString(line.id) || line.id.trim() === '') {
      fail('finance_line_invalid', 'each source line needs a non-empty id');
    }
    const id = line.id.trim();
    assertNoDuplicateId(seen, id, 'line');
    const values = numberList(line.values, id, periods);
    const basis = requireBasis(line.basis, `line ${id}`) ?? 'actual';
    const lineSources = line.sourceIds === undefined ? [] : line.sourceIds;
    if (!Array.isArray(lineSources)) {
      fail('finance_line_invalid', `line ${id} sourceIds must be an array`, { id });
    }
    for (const sourceId of lineSources) {
      if (!isString(sourceId) || !sourceIds.has(sourceId)) {
        fail(
          'finance_source_unknown',
          `line ${id} references unknown source ${String(sourceId)}`,
          { id, sourceId },
        );
      }
    }
    return Object.freeze({
      id,
      label: isString(line.label) && line.label.trim() !== '' ? line.label.trim() : id,
      basis,
      values: Object.freeze([...values]),
      sourceIds: Object.freeze([...lineSources]),
    });
  });
}

function normalizeAssumptions(assumptions, reservedIds) {
  if (assumptions === undefined) return [];
  if (!Array.isArray(assumptions)) {
    fail('finance_assumption_invalid', 'assumptions must be an array');
  }
  const seen = new Set(reservedIds);
  return assumptions.map((assumption) => {
    if (!isRecord(assumption) || !isString(assumption.id) || assumption.id.trim() === '') {
      fail('finance_assumption_invalid', 'each assumption needs a non-empty id');
    }
    const id = assumption.id.trim();
    assertNoDuplicateId(seen, id, 'assumption');
    const value = requireFiniteNumber(assumption.value, `assumption ${id}`);
    const basis = requireBasis(assumption.basis, `assumption ${id}`) ?? 'estimate';
    return Object.freeze({
      id,
      label: isString(assumption.label) && assumption.label.trim() !== '' ? assumption.label.trim() : id,
      value,
      basis,
      sourceRef: isString(assumption.sourceRef) && assumption.sourceRef.trim() !== ''
        ? assumption.sourceRef.trim()
        : '',
    });
  });
}

// ============== formula parser ==============

function isSpace(character) {
  return character === ' ' || character === '\t' || character === '\n' || character === '\r';
}

function tokenizeFormula(formula) {
  if (!isString(formula) || formula.trim() === '') {
    fail('finance_formula_invalid', 'a formula must be a non-empty string');
  }
  const tokens = [];
  let index = 0;
  while (index < formula.length) {
    const character = formula[index];
    if (isSpace(character)) {
      index += 1;
      continue;
    }
    if ((character >= '0' && character <= '9') || (character === '.' && formula[index + 1] >= '0' && formula[index + 1] <= '9')) {
      let end = index;
      while (end < formula.length && formula[end] >= '0' && formula[end] <= '9') end += 1;
      if (formula[end] === '.') {
        end += 1;
        while (end < formula.length && formula[end] >= '0' && formula[end] <= '9') end += 1;
      }
      const text = formula.slice(index, end);
      if (!TOKEN_NUMBER.test(text)) {
        fail('finance_formula_invalid', `invalid number literal '${text}' in formula '${formula}'`, { formula });
      }
      tokens.push({ kind: 'number', value: Number(text) });
      index = end;
      continue;
    }
    if (IDENTIFIER_START.test(character)) {
      let end = index;
      while (end < formula.length && IDENTIFIER_PART.test(formula[end])) end += 1;
      tokens.push({ kind: 'identifier', value: formula.slice(index, end) });
      index = end;
      continue;
    }
    if ('+-*/^(),'.includes(character)) {
      tokens.push({ kind: 'symbol', value: character });
      index += 1;
      continue;
    }
    fail(
      'finance_formula_invalid',
      `unsupported character '${character}' in formula '${formula}'`,
      { formula },
    );
  }
  return tokens;
}

function parseFormula(formula) {
  const tokens = tokenizeFormula(formula);
  let position = 0;
  const peek = () => tokens[position];
  const next = () => {
    const token = tokens[position];
    position += 1;
    return token;
  };
  const expectSymbol = (symbol) => {
    const token = next();
    if (token === undefined || token.kind !== 'symbol' || token.value !== symbol) {
      fail('finance_formula_invalid', `expected '${symbol}' in formula '${formula}'`, { formula });
    }
  };

  function parseExpression() {
    let node = parseTerm();
    while (peek() !== undefined && peek().kind === 'symbol' && (peek().value === '+' || peek().value === '-')) {
      const operator = next().value;
      node = { type: 'binary', operator, left: node, right: parseTerm() };
    }
    return node;
  }

  function parseTerm() {
    let node = parseUnary();
    while (peek() !== undefined && peek().kind === 'symbol' && (peek().value === '*' || peek().value === '/')) {
      const operator = next().value;
      node = { type: 'binary', operator, left: node, right: parseUnary() };
    }
    return node;
  }

  function parseUnary() {
    if (peek() !== undefined && peek().kind === 'symbol' && (peek().value === '+' || peek().value === '-')) {
      const operator = next().value;
      return { type: 'unary', operator, operand: parseUnary() };
    }
    return parsePower();
  }

  function parsePower() {
    const base = parsePrimary();
    if (peek() !== undefined && peek().kind === 'symbol' && peek().value === '^') {
      next();
      return { type: 'binary', operator: '^', left: base, right: parseUnary() };
    }
    return base;
  }

  function parsePrimary() {
    const token = next();
    if (token === undefined) {
      fail('finance_formula_invalid', `formula '${formula}' ended unexpectedly`, { formula });
    }
    if (token.kind === 'number') return { type: 'number', value: token.value };
    if (token.kind === 'identifier') {
      if (peek() !== undefined && peek().kind === 'symbol' && peek().value === '(') {
        next();
        const args = [];
        if (!(peek() !== undefined && peek().kind === 'symbol' && peek().value === ')')) {
          args.push(parseExpression());
          while (peek() !== undefined && peek().kind === 'symbol' && peek().value === ',') {
            next();
            args.push(parseExpression());
          }
        }
        expectSymbol(')');
        return { type: 'call', name: token.value, args };
      }
      return { type: 'ref', name: token.value };
    }
    if (token.kind === 'symbol' && token.value === '(') {
      const node = parseExpression();
      expectSymbol(')');
      return node;
    }
    fail('finance_formula_invalid', `unexpected token '${token.value}' in formula '${formula}'`, { formula });
  }

  const ast = parseExpression();
  if (position !== tokens.length) {
    fail('finance_formula_invalid', `unexpected trailing token in formula '${formula}'`, { formula });
  }
  return ast;
}

function collectRefs(node, refs = new Set()) {
  if (node.type === 'ref') refs.add(node.name);
  if (node.type === 'unary') collectRefs(node.operand, refs);
  if (node.type === 'binary') {
    collectRefs(node.left, refs);
    collectRefs(node.right, refs);
  }
  if (node.type === 'call') {
    for (const argument of node.args) collectRefs(argument, refs);
  }
  return refs;
}

function evaluateNode(node, context) {
  if (node.type === 'number') return node.value;
  if (node.type === 'ref') return context.scalar(node.name);
  if (node.type === 'unary') {
    const value = evaluateNode(node.operand, context);
    return node.operator === '-' ? -value : value;
  }
  if (node.type === 'binary') {
    const left = evaluateNode(node.left, context);
    const right = evaluateNode(node.right, context);
    if (node.operator === '+') return left + right;
    if (node.operator === '-') return left - right;
    if (node.operator === '*') return left * right;
    if (node.operator === '/') {
      if (right === 0) {
        fail('finance_formula_invalid', `division by zero in formula for ${context.period}`, { period: context.period });
      }
      return left / right;
    }
    return left ** right;
  }
  if (node.type === 'call') return evaluateCall(node, context);
  fail('finance_formula_invalid', `unsupported formula node '${String(node.type)}'`);
}

function evaluateCall(node, context) {
  const name = node.name.toUpperCase();
  if (AGGREGATE_FUNCTIONS.has(name)) {
    if (node.args.length === 0) {
      fail('finance_formula_invalid', `${name} needs at least one argument`, { function: name });
    }
    const values = [];
    for (const argument of node.args) {
      if (argument.type === 'ref') {
        values.push(...context.series(argument.name));
      } else {
        values.push(evaluateNode(argument, context));
      }
    }
    if (values.length === 0) {
      fail('finance_formula_invalid', `${name} has no values`, { function: name });
    }
    if (name === 'SUM') return values.reduce((total, value) => total + value, 0);
    if (name === 'AVG') return values.reduce((total, value) => total + value, 0) / values.length;
    if (name === 'MIN') return Math.min(...values);
    return Math.max(...values);
  }
  if (name === 'ABS') {
    if (node.args.length !== 1) {
      fail('finance_formula_invalid', 'ABS takes exactly one argument', { function: name });
    }
    return Math.abs(evaluateNode(node.args[0], context));
  }
  if (name === 'ROUND') {
    if (node.args.length !== 2) {
      fail('finance_formula_invalid', 'ROUND takes a value and a digit count', { function: name });
    }
    const value = evaluateNode(node.args[0], context);
    const digits = evaluateNode(node.args[1], context);
    if (!Number.isInteger(digits) || digits < 0 || digits > 12) {
      fail('finance_formula_invalid', 'ROUND digits must be an integer from 0 to 12', { function: name });
    }
    const factor = 10 ** digits;
    return Math.round((value + Number.EPSILON) * factor) / factor;
  }
  fail('finance_formula_invalid', `unsupported function '${node.name}'`, { function: node.name });
}

// ============== model normalization and calculation ==============

function normalizeFormula(formula, seenIds) {
  if (!isRecord(formula) || !isString(formula.id) || formula.id.trim() === '') {
    fail('finance_formula_invalid', 'each formula needs a non-empty id');
  }
  const id = formula.id.trim();
  assertNoDuplicateId(seenIds, id, 'formula');
  const expression = isString(formula.formula) ? formula.formula : '';
  const ast = parseFormula(expression);
  return Object.freeze({
    id,
    label: isString(formula.label) && formula.label.trim() !== '' ? formula.label.trim() : id,
    expression,
    ast,
    basis: requireBasis(formula.basis, `formula ${id}`),
    refs: Object.freeze([...collectRefs(ast)]),
    sources: Array.isArray(formula.sourceIds) ? Object.freeze([...formula.sourceIds]) : Object.freeze([]),
  });
}

function normalizeDeclaredOutputs(declaredOutputs, formulaIds, periods) {
  if (declaredOutputs === undefined) return [];
  if (!Array.isArray(declaredOutputs)) {
    fail('finance_output_invalid', 'declared outputs must be an array');
  }
  const seen = new Set();
  return declaredOutputs.map((output) => {
    if (!isRecord(output) || !isString(output.id) || output.id.trim() === '') {
      fail('finance_output_invalid', 'each declared output needs a non-empty id');
    }
    const id = output.id.trim();
    assertNoDuplicateId(seen, id, 'output');
    if (!formulaIds.has(id)) {
      fail('finance_output_unknown', `declared output ${id} has no formula`, { id });
    }
    const values = numberList(output.values, `output ${id}`, periods);
    return Object.freeze({
      id,
      values: Object.freeze(values),
      basis: requireBasis(output.basis, `output ${id}`),
      tolerance: output.tolerance === undefined
        ? FINANCE_DEFAULT_TOLERANCE
        : Math.abs(requireFiniteNumber(output.tolerance, `output ${id} tolerance`)),
    });
  });
}

function normalizeChecks(checks) {
  if (checks === undefined) return [];
  if (!Array.isArray(checks)) {
    fail('finance_check_invalid', 'reconciliation checks must be an array');
  }
  const seen = new Set();
  return checks.map((check) => {
    if (!isRecord(check) || !isString(check.id) || check.id.trim() === '') {
      fail('finance_check_invalid', 'each reconciliation check needs a non-empty id');
    }
    const id = check.id.trim();
    assertNoDuplicateId(seen, id, 'check');
    if (!isString(check.left) || !isString(check.right)) {
      fail('finance_check_invalid', `check ${id} needs left and right expressions`, { id });
    }
    return Object.freeze({
      id,
      left: check.left,
      right: check.right,
      leftAst: parseFormula(check.left),
      rightAst: parseFormula(check.right),
      tolerance: check.tolerance === undefined
        ? FINANCE_DEFAULT_TOLERANCE
        : Math.abs(requireFiniteNumber(check.tolerance, `check ${id} tolerance`)),
    });
  });
}

function normalizeModel(input) {
  if (!isRecord(input)) {
    fail('finance_model_invalid', 'the finance model must be an object');
  }
  const periods = requirePeriods(input.periods);
  const sources = sourceList(input.sources);
  const lines = normalizeLines(input.lines, periods, sources);
  const lineIds = new Set(lines.map((line) => line.id));
  const assumptions = normalizeAssumptions(input.assumptions, lineIds);
  const assumptionIds = new Set(assumptions.map((assumption) => assumption.id));
  if (input.formulas === undefined || !Array.isArray(input.formulas) || input.formulas.length === 0) {
    fail('finance_formulas_missing', 'the finance model needs at least one formula');
  }
  const formulaIds = new Set();
  const formulas = input.formulas.map((formula) => normalizeFormula(formula, formulaIds));
  for (const id of formulaIds) {
    if (lineIds.has(id) || assumptionIds.has(id)) {
      fail('finance_formula_duplicate', `formula id collides with a source line or assumption: ${id}`, { id });
    }
  }
  const declaredOutputs = normalizeDeclaredOutputs(input.declaredOutputs, formulaIds, periods);
  const checks = normalizeChecks(input.checks);
  return {
    periods,
    sources,
    lines,
    assumptions,
    formulas,
    declaredOutputs,
    checks,
    currency: isString(input.currency) && input.currency.trim() !== '' ? input.currency.trim() : 'USD',
    version: isString(input.version) && input.version.trim() !== '' ? input.version.trim() : FINANCE_MODEL_VERSION,
    tolerance: input.tolerance === undefined
      ? FINANCE_DEFAULT_TOLERANCE
      : Math.abs(requireFiniteNumber(input.tolerance, 'model tolerance')),
  };
}

function buildContext(model, state, periodIndex) {
  const lineById = new Map(model.lines.map((line) => [line.id, line]));
  const assumptionById = new Map(model.assumptions.map((assumption) => [assumption.id, assumption]));
  const formulaById = new Map(model.formulas.map((formula) => [formula.id, formula]));

  const formulaSeries = (id) => {
    if (state.computed.has(id)) return state.computed.get(id);
    if (state.computing.has(id)) {
      fail('finance_formula_invalid', `formula cycle detected at ${id}`, { formulaId: id });
    }
    const formula = formulaById.get(id);
    state.computing.add(id);
    const values = [];
    for (let index = 0; index < model.periods.length; index += 1) {
      const periodContext = buildContext(model, state, index);
      try {
        const value = evaluateNode(formula.ast, periodContext);
        values.push(requireFiniteNumber(value, `formula ${id} at ${model.periods[index]}`));
      } catch (error) {
        if (error instanceof FinanceCalculationError) {
          const details = { formulaId: id, period: model.periods[index], ...(error.details ?? {}) };
          throw new FinanceCalculationError(
            `${error.message} (formula ${id}, period ${model.periods[index]})`,
            error.code,
            details,
          );
        }
        throw error;
      }
    }
    state.computing.delete(id);
    state.computed.set(id, Object.freeze(values));
    return state.computed.get(id);
  };

  return {
    period: model.periods[periodIndex],
    scalar(name) {
      const assumption = assumptionById.get(name);
      if (assumption !== undefined) return assumption.value;
      const line = lineById.get(name);
      if (line !== undefined) return line.values[periodIndex];
      if (formulaById.has(name)) return formulaSeries(name)[periodIndex];
      fail('finance_formula_invalid', `formula references unknown id '${name}'`, { reference: name });
    },
    series(name) {
      const line = lineById.get(name);
      if (line !== undefined) return line.values;
      if (formulaById.has(name)) return formulaSeries(name);
      if (assumptionById.has(name)) {
        fail(
          'finance_formula_invalid',
          `assumption '${name}' cannot be used as a period series`,
          { reference: name },
        );
      }
      fail('finance_formula_invalid', `formula references unknown series '${name}'`, { reference: name });
    },
  };
}

function deriveBasis(formula, byId) {
  if (formula.basis !== undefined) return formula.basis;
  let basis = 'actual';
  for (const ref of formula.refs) {
    const line = byId.lines.get(ref);
    const assumption = byId.assumptions.get(ref);
    const nested = byId.formulas.get(ref);
    let candidate = 'actual';
    if (line !== undefined) candidate = line.basis;
    else if (assumption !== undefined) candidate = assumption.basis;
    else if (nested !== undefined) candidate = deriveBasis(nested, byId);
    if (candidate === 'forecast') return 'forecast';
    if (candidate === 'estimate') basis = 'estimate';
  }
  return basis;
}

function overallBasis(outputs) {
  if (outputs.some((output) => output.basis === 'forecast')) return 'forecast';
  if (outputs.some((output) => output.basis === 'estimate')) return 'estimate';
  return 'actual';
}

function compareDeclared(outputs, declaredOutputs, tolerance) {
  const issues = [];
  const declaredById = new Map(declaredOutputs.map((output) => [output.id, output]));
  for (const output of outputs) {
    const declared = declaredById.get(output.id);
    if (declared === undefined) {
      issues.push({ code: 'finance_output_missing', message: `output ${output.id} has no declared value`, id: output.id });
      continue;
    }
    if (declared.basis !== undefined && declared.basis !== output.basis) {
      issues.push({
        code: 'finance_basis_mismatch',
        message: `output ${output.id} is declared ${declared.basis} but computed as ${output.basis}`,
        id: output.id,
        declaredBasis: declared.basis,
        computedBasis: output.basis,
      });
    }
    for (let index = 0; index < output.values.length; index += 1) {
      const limit = Math.max(tolerance, declared.tolerance);
      const difference = Math.abs(declared.values[index] - output.values[index]);
      if (difference > limit) {
        issues.push({
          code: 'finance_output_mismatch',
          message: `output ${output.id} at ${output.periods[index]} declares ${declared.values[index]} but computes ${output.values[index]}`,
          id: output.id,
          period: output.periods[index],
          declared: declared.values[index],
          computed: output.values[index],
          tolerance: limit,
        });
      }
    }
  }
  return issues;
}

function evaluateChecks(model, createContext) {
  const results = [];
  const issues = [];
  for (const check of model.checks) {
    const rows = [];
    for (let index = 0; index < model.periods.length; index += 1) {
      const context = createContext(index);
      const left = requireFiniteNumber(evaluateNode(check.leftAst, context), `check ${check.id} left`);
      const right = requireFiniteNumber(evaluateNode(check.rightAst, context), `check ${check.id} right`);
      const difference = left - right;
      rows.push(Object.freeze({
        period: model.periods[index],
        left,
        right,
        difference,
        passed: Math.abs(difference) <= check.tolerance,
      }));
      if (Math.abs(difference) > check.tolerance) {
        issues.push({
          code: 'finance_reconciliation_failed',
          message: `reconciliation ${check.id} fails at ${model.periods[index]}: ${left} vs ${right}`,
          checkId: check.id,
          period: model.periods[index],
          difference,
          tolerance: check.tolerance,
        });
      }
    }
    results.push(Object.freeze({ id: check.id, left: check.left, right: check.right, tolerance: check.tolerance, periods: Object.freeze(rows) }));
  }
  return { results, issues };
}

function canonicalJson(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function financeInputsHash(input) {
  return createHash('sha256').update(canonicalJson(input)).digest('hex');
}

/**
 * Recompute a finance model and fail when it is structurally invalid, refers
 * to missing input, mismatches a declared output or breaks a reconciliation.
 *
 * @param {object} input source lines, assumptions, formulas and declared outputs.
 */
export function calculateFinanceModel(input) {
  const model = normalizeModel(input);
  const state = { computed: new Map(), computing: new Set() };
  const createContext = (periodIndex) => buildContext(model, state, periodIndex);
  const byId = {
    lines: new Map(model.lines.map((line) => [line.id, line])),
    assumptions: new Map(model.assumptions.map((assumption) => [assumption.id, assumption])),
    formulas: new Map(model.formulas.map((formula) => [formula.id, formula])),
  };

  const outputs = model.formulas.map((formula) => {
    const values = [];
    for (let index = 0; index < model.periods.length; index += 1) {
      const context = createContext(index);
      try {
        values.push(requireFiniteNumber(evaluateNode(formula.ast, context), `formula ${formula.id}`));
      } catch (error) {
        if (error instanceof FinanceCalculationError) {
          throw new FinanceCalculationError(
            `${error.message} (formula ${formula.id}, period ${model.periods[index]})`,
            error.code,
            { formulaId: formula.id, period: model.periods[index], ...(error.details ?? {}) },
          );
        }
        throw error;
      }
    }
    const total = values.reduce((sum, value) => sum + value, 0);
    return Object.freeze({
      id: formula.id,
      label: formula.label,
      formula: formula.expression,
      basis: deriveBasis(formula, byId),
      periods: Object.freeze([...model.periods]),
      values: Object.freeze(values),
      total,
    });
  });

  const checks = evaluateChecks(model, createContext);
  const declaredIssues = model.declaredOutputs.length === 0
    ? []
    : compareDeclared(outputs, model.declaredOutputs, model.tolerance);
  const issues = [...checks.issues, ...declaredIssues];
  if (issues.length > 0) {
    fail(
      'finance_validation_failed',
      `finance model failed ${issues.length} validation check(s)`,
      { issues },
    );
  }

  return Object.freeze({
    engine: FINANCE_ENGINE_VERSION,
    version: model.version,
    currency: model.currency,
    periods: Object.freeze([...model.periods]),
    sources: Object.freeze([...model.sources]),
    lines: Object.freeze([...model.lines]),
    assumptions: Object.freeze([...model.assumptions]),
    outputs: Object.freeze(outputs),
    checks: Object.freeze([...checks.results]),
    label: overallBasis(outputs),
    inputsHash: financeInputsHash(input),
    validation: Object.freeze({ ok: true, issues: Object.freeze([]) }),
  });
}

export function applyAssumptionOverrides(input, overrides) {
  if (!isRecord(overrides)) {
    fail('finance_assumption_unknown', 'assumption overrides must be an object');
  }
  const known = new Set((input.assumptions ?? []).map((assumption) => assumption.id));
  for (const id of Object.keys(overrides)) {
    if (!known.has(id)) {
      fail('finance_assumption_unknown', `assumption override names unknown id '${id}'`, { id });
    }
    requireFiniteNumber(overrides[id], `assumption override ${id}`);
  }
  return {
    ...input,
    // Declared outputs belong to the pre-override model. Keeping them would
    // compare stale agent arithmetic with the recomputed scenario.
    declaredOutputs: [],
    assumptions: (input.assumptions ?? []).map((assumption) => (
      Object.prototype.hasOwnProperty.call(overrides, assumption.id)
        ? { ...assumption, value: overrides[assumption.id] }
        : assumption
    )),
  };
}

function outputMap(outputs) {
  return new Map(outputs.map((output) => [output.id, output]));
}

export function compareScenarios(input, scenarios) {
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    fail('finance_scenario_invalid', 'scenario comparison needs at least one scenario');
  }
  const results = scenarios.map((scenario) => {
    if (!isRecord(scenario) || !isString(scenario.name) || scenario.name.trim() === '') {
      fail('finance_scenario_invalid', 'each scenario needs a non-empty name');
    }
    const calculated = calculateFinanceModel(
      scenario.overrides === undefined ? input : applyAssumptionOverrides(input, scenario.overrides),
    );
    return Object.freeze({
      name: scenario.name.trim(),
      label: calculated.label,
      outputs: calculated.outputs,
    });
  });
  const base = results[0];
  const baseOutputs = outputMap(base.outputs);
  const compared = results.map((result) => Object.freeze({
    name: result.name,
    label: result.label,
    outputs: result.outputs,
    deltas: Object.freeze(result.outputs.map((output) => {
      const baseOutput = baseOutputs.get(output.id);
      return Object.freeze({
        id: output.id,
        values: Object.freeze(output.values.map((value, index) => value - baseOutput.values[index])),
        total: output.total - baseOutput.total,
      });
    })),
  }));
  return Object.freeze({ base: base.name, scenarios: Object.freeze(compared) });
}

export function sensitivityAnalysis(input, options) {
  if (!isRecord(options)) {
    fail('finance_sensitivity_invalid', 'sensitivity analysis needs an assumption, an output and deltas');
  }
  const { assumptionId, outputId, deltas } = options;
  const assumption = (input.assumptions ?? []).find((entry) => entry.id === assumptionId);
  if (assumption === undefined) {
    fail('finance_assumption_unknown', `sensitivity names unknown assumption '${String(assumptionId)}'`, { id: assumptionId });
  }
  if (!Array.isArray(deltas) || deltas.length === 0) {
    fail('finance_sensitivity_invalid', 'sensitivity analysis needs at least one delta');
  }
  const points = deltas.map((delta) => {
    const change = requireFiniteNumber(delta, 'sensitivity delta');
    const calculated = calculateFinanceModel(
      applyAssumptionOverrides(input, { [assumptionId]: assumption.value + change }),
    );
    const output = calculated.outputs.find((entry) => entry.id === outputId);
    if (output === undefined) {
      fail('finance_output_unknown', `sensitivity names unknown output '${String(outputId)}'`, { id: outputId });
    }
    return Object.freeze({
      delta: change,
      assumptionValue: assumption.value + change,
      values: output.values,
      total: output.total,
    });
  });
  return Object.freeze({ assumptionId, outputId, baseValue: assumption.value, points: Object.freeze(points) });
}

export function forecastCashflow(input) {
  if (!isRecord(input)) {
    fail('finance_forecast_invalid', 'a cashflow forecast needs opening balance, periods, receipts and payments');
  }
  const openingBalance = requireFiniteNumber(input.openingBalance, 'opening balance');
  const periods = requirePeriods(input.periods);
  if (!Array.isArray(input.receipts) || !Array.isArray(input.payments)) {
    fail('finance_forecast_invalid', 'receipts and payments must be arrays');
  }
  if (
    input.receipts.length === 0
    || input.payments.length === 0
    || input.receipts.length > periods.length
    || input.payments.length > periods.length
  ) {
    fail(
      'finance_forecast_inconsistent',
      'receipts and payments must provide one to the period count of base values',
      { periodCount: periods.length, receiptCount: input.receipts.length, paymentCount: input.payments.length },
    );
  }
  const receiptGrowth = input.receiptGrowth === undefined ? 0 : requireFiniteNumber(input.receiptGrowth, 'receipt growth');
  const paymentGrowth = input.paymentGrowth === undefined ? 0 : requireFiniteNumber(input.paymentGrowth, 'payment growth');
  if (receiptGrowth < -1 || paymentGrowth < -1) {
    fail('finance_forecast_invalid', 'growth rates cannot be below -1');
  }

  const rows = [];
  let balance = openingBalance;
  let minimumBalance = openingBalance;
  for (let index = 0; index < periods.length; index += 1) {
    const baseReceipts = index < input.receipts.length
      ? requireFiniteNumber(input.receipts[index], `receipts at ${periods[index]}`)
      : rows[index - 1].receipts * (1 + receiptGrowth);
    const basePayments = index < input.payments.length
      ? requireFiniteNumber(input.payments[index], `payments at ${periods[index]}`)
      : rows[index - 1].payments * (1 + paymentGrowth);
    const receipts = baseReceipts;
    const payments = basePayments;
    const net = receipts - payments;
    const closing = balance + net;
    rows.push(Object.freeze({
      period: periods[index],
      opening: balance,
      receipts,
      payments,
      net,
      closing,
    }));
    balance = closing;
    minimumBalance = Math.min(minimumBalance, closing);
  }

  return Object.freeze({
    basis: 'forecast',
    openingBalance,
    periods: Object.freeze(rows),
    endingBalance: balance,
    minimumBalance,
    fundingGap: minimumBalance < 0 ? -minimumBalance : 0,
  });
}

export function computeVariance(input) {
  if (!isRecord(input)) {
    fail('finance_variance_invalid', 'variance needs actual and comparison arrays');
  }
  const periods = requirePeriods(input.periods);
  const actual = numberList(input.actual, 'actual', periods);
  const comparison = numberList(input.comparison, 'comparison', periods);
  const favorableWhen = input.favorable === undefined ? 'higher' : input.favorable;
  if (favorableWhen !== 'higher' && favorableWhen !== 'lower') {
    fail('finance_variance_invalid', "favorable must be 'higher' or 'lower'");
  }
  const tolerance = input.tolerance === undefined
    ? FINANCE_DEFAULT_TOLERANCE
    : Math.abs(requireFiniteNumber(input.tolerance, 'variance tolerance'));

  const rows = periods.map((period, index) => {
    const absolute = actual[index] - comparison[index];
    const percent = comparison[index] === 0 ? null : absolute / Math.abs(comparison[index]);
    const favorable = favorableWhen === 'higher' ? absolute >= -tolerance : absolute <= tolerance;
    return Object.freeze({ period, actual: actual[index], comparison: comparison[index], absolute, percent, favorable });
  });
  const actualTotal = actual.reduce((sum, value) => sum + value, 0);
  const comparisonTotal = comparison.reduce((sum, value) => sum + value, 0);
  const absoluteTotal = actualTotal - comparisonTotal;

  return Object.freeze({
    favorableWhen,
    periods: Object.freeze(rows),
    totals: Object.freeze({
      actual: actualTotal,
      comparison: comparisonTotal,
      absolute: absoluteTotal,
      percent: comparisonTotal === 0 ? null : absoluteTotal / Math.abs(comparisonTotal),
    }),
  });
}

export function budgetVariance(input) {
  return computeVariance({ ...input, comparison: input.budget });
}

export function reconcileValues(input) {
  if (!isRecord(input)) {
    fail('finance_reconciliation_invalid', 'reconciliation needs left and right values');
  }
  const left = requireFiniteNumber(input.left, 'left value');
  const right = requireFiniteNumber(input.right, 'right value');
  const tolerance = input.tolerance === undefined
    ? FINANCE_DEFAULT_TOLERANCE
    : Math.abs(requireFiniteNumber(input.tolerance, 'reconciliation tolerance'));
  const difference = left - right;
  return Object.freeze({ left, right, difference, tolerance, balanced: Math.abs(difference) <= tolerance });
}

// ============== CSV / JSON source data ==============

function splitCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 2;
        continue;
      }
      if (character === '"') {
        quoted = false;
        index += 1;
        continue;
      }
      field += character;
      index += 1;
      continue;
    }
    if (character === '"') {
      quoted = true;
      index += 1;
      continue;
    }
    if (character === ',') {
      row.push(field);
      field = '';
      index += 1;
      continue;
    }
    if (character === '\n' || character === '\r') {
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      field = '';
      index += character === '\r' && text[index + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += character;
    index += 1;
  }
  if (quoted) {
    fail('finance_source_invalid', 'CSV source has an unterminated quoted field');
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  return rows;
}

export function parseFinanceCsv(text) {
  if (!isString(text) || text.trim() === '') {
    fail('finance_source_invalid', 'a CSV source must be a non-empty string');
  }
  const rows = splitCsvRows(text);
  if (rows.length < 2) {
    fail('finance_source_invalid', 'a CSV source needs a header and at least one data row');
  }
  const columns = rows[0].map((cell) => cell.trim());
  const seen = new Set();
  for (const column of columns) {
    if (column === '' || seen.has(column)) {
      fail('finance_source_invalid', `CSV header is empty or duplicated: '${column}'`);
    }
    seen.add(column);
  }
  const records = rows.slice(1).map((cells, rowIndex) => {
    if (cells.length !== columns.length) {
      fail(
        'finance_source_invalid',
        `CSV row ${rowIndex + 2} has ${cells.length} cells for ${columns.length} columns`,
        { row: rowIndex + 2 },
      );
    }
    const record = {};
    columns.forEach((column, columnIndex) => {
      record[column] = cells[columnIndex];
    });
    return record;
  });
  return Object.freeze({ columns: Object.freeze(columns), rows: Object.freeze(records) });
}

export function sourceFromCsv(text) {
  const dataset = parseFinanceCsv(text);
  for (const column of ['line', 'period', 'value']) {
    if (!dataset.columns.includes(column)) {
      fail('finance_source_invalid', `CSV source is missing the '${column}' column`, { column });
    }
  }
  const periods = [];
  const records = [];
  const sourcesById = new Map();
  for (const [rowIndex, row] of dataset.rows.entries()) {
    const lineId = row.line.trim();
    const period = row.period.trim();
    if (lineId === '' || period === '') {
      fail('finance_source_invalid', `CSV row ${rowIndex + 2} has an empty line or period`, { row: rowIndex + 2 });
    }
    const value = Number(row.value);
    if (row.value.trim() === '' || !Number.isFinite(value)) {
      fail('finance_source_invalid', `CSV row ${rowIndex + 2} has a non-numeric value`, { row: rowIndex + 2 });
    }
    if (!periods.includes(period)) periods.push(period);
    const basis = row.basis === undefined || row.basis.trim() === '' ? 'actual' : row.basis.trim();
    if (!FINANCE_BASES.includes(basis)) {
      fail('finance_basis_invalid', `CSV row ${rowIndex + 2} has an invalid basis '${basis}'`, { row: rowIndex + 2, basis });
    }
    const reference = row.source === undefined || row.source.trim() === '' ? '' : row.source.trim();
    if (reference !== '') {
      const sourceId = `source-${createHash('sha256').update(reference).digest('hex').slice(0, 12)}`;
      if (!sourcesById.has(sourceId)) {
        sourcesById.set(sourceId, Object.freeze({ id: sourceId, kind: 'reference', reference }));
      }
    }
    records.push({
      lineId,
      period,
      value,
      label: row.label === undefined || row.label.trim() === '' ? lineId : row.label.trim(),
      basis,
      sourceId: reference === '' ? '' : `source-${createHash('sha256').update(reference).digest('hex').slice(0, 12)}`,
    });
  }
  if (sourcesById.size === 0) {
    fail('finance_sources_missing', 'CSV source data needs at least one non-empty source reference');
  }

  const linesById = new Map();
  for (const record of records) {
    let line = linesById.get(record.lineId);
    if (line === undefined) {
      line = {
        id: record.lineId,
        label: record.label,
        basis: record.basis,
        values: periods.map(() => null),
        sourceIds: new Set(),
      };
      linesById.set(record.lineId, line);
    }
    const periodIndex = periods.indexOf(record.period);
    if (line.values[periodIndex] !== null) {
      fail(
        'finance_source_inconsistent',
        `CSV source repeats ${record.lineId} for ${record.period}`,
        { id: record.lineId, period: record.period },
      );
    }
    line.values[periodIndex] = record.value;
    if (record.sourceId !== '') line.sourceIds.add(record.sourceId);
  }
  const lines = [...linesById.values()].map((line) => {
    if (line.values.some((value) => value === null)) {
      fail(
        'finance_source_inconsistent',
        `CSV source is missing a value for ${line.id}`,
        { id: line.id },
      );
    }
    return Object.freeze({
      id: line.id,
      label: line.label,
      basis: line.basis,
      values: Object.freeze([...line.values]),
      sourceIds: Object.freeze([...line.sourceIds]),
    });
  });

  return Object.freeze({
    version: FINANCE_SOURCE_VERSION,
    currency: 'USD',
    periods: Object.freeze([...periods]),
    sources: Object.freeze([...sourcesById.values()]),
    lines: Object.freeze(lines),
  });
}

export function parseFinanceSource(source) {
  if (isRecord(source)) return source;
  if (!isString(source) || source.trim() === '') {
    fail('finance_source_invalid', 'source data must be an object, a JSON string or CSV text');
  }
  const text = source.trim();
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (!isRecord(parsed)) {
        fail('finance_source_invalid', 'JSON source data must be an object');
      }
      return parsed;
    } catch (error) {
      if (error instanceof FinanceCalculationError) throw error;
      fail('finance_source_invalid', `source data is not valid JSON: ${error.message}`);
    }
  }
  return sourceFromCsv(text);
}

// ============== report rendering ==============

function formatNumber(value) {
  if (value === null || value === undefined) return 'n/a';
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(6)));
}

function formatValues(output) {
  return output.values.map(formatNumber).join(', ');
}

export function renderFinanceReport(result, provenance = {}) {
  if (!isRecord(result) || !Array.isArray(result.outputs)) {
    fail('finance_report_invalid', 'a finance report needs a calculated model');
  }
  const lines = [
    '# Finance validation report',
    '',
    `Model version: ${result.version}`,
    `Engine: ${result.engine}`,
    `Currency: ${result.currency}`,
    `Periods: ${result.periods.join(', ')}`,
    `Basis: ${result.label}`,
    `Inputs SHA-256: ${result.inputsHash}`,
    '',
    '## Source data',
    '',
    '| Source | Kind | Reference |',
    '| --- | --- | --- |',
    ...result.sources.map((source) => `| ${source.id} | ${source.kind} | ${source.reference} |`),
    '',
    '| Line | Basis | Values | Source ids |',
    '| --- | --- | --- | --- |',
    ...(result.lines ?? []).map((line) => (
      `| ${line.label} | ${line.basis} | ${line.values.map(formatNumber).join(', ')} | ${line.sourceIds.join(', ') || 'none'} |`
    )),
    '',
    '## Formulas',
    '',
    '| Formula | Expression | Basis |',
    '| --- | --- | --- |',
    ...result.outputs.map((output) => `| ${output.id} | ${output.formula} | ${output.basis} |`),
    '',
    '## Assumptions',
    '',
    '| Assumption | Value | Basis | Source |',
    '| --- | --- | --- | --- |',
    ...result.assumptions.map((assumption) => (
      `| ${assumption.label} | ${formatNumber(assumption.value)} | ${assumption.basis} | ${assumption.sourceRef || 'none'} |`
    )),
    '',
    '## Outputs',
    '',
    '| Output | Period values | Total | Basis |',
    '| --- | --- | --- | --- |',
    ...result.outputs.map((output) => (
      `| ${output.label} | ${formatValues(output)} | ${formatNumber(output.total)} | ${output.basis} |`
    )),
    '',
    '## Validation',
    '',
  ];
  if (result.checks.length === 0) {
    lines.push('- PASS: every declared output matches the deterministic recomputation.');
  } else {
    for (const check of result.checks) {
      lines.push(
        `- PASS: reconciliation ${check.id} (${check.left} vs ${check.right}) within ${formatNumber(check.tolerance)}.`,
      );
    }
    lines.push('- PASS: every declared output matches the deterministic recomputation.');
  }
  lines.push('', '## Actual vs estimate/forecast', '');
  for (const basis of FINANCE_BASES) {
    const matching = result.outputs.filter((output) => output.basis === basis);
    lines.push(`- ${basis}: ${matching.length === 0 ? 'none' : matching.map((output) => output.id).join(', ')}`);
  }
  if (result.label !== 'actual') {
    lines.push(`- Labels are mandatory: this artifact is a ${result.label}, not an actual result.`);
  }
  lines.push('', '## Version and provenance', '');
  lines.push(`- Model version: ${result.version}`);
  lines.push(`- Engine: ${result.engine}`);
  lines.push(`- Inputs SHA-256: ${result.inputsHash}`);
  if (provenance.generatedAt !== undefined) lines.push(`- Generated at: ${provenance.generatedAt}`);
  const sourceRefs = Array.isArray(provenance.sourceRefs) ? provenance.sourceRefs : [];
  if (sourceRefs.length > 0) {
    lines.push(`- Source artifacts: ${sourceRefs.join(', ')}`);
  }
  lines.push('- Deterministic engine output; agent arithmetic is not accepted as evidence.', '');
  return lines.join('\n');
}
