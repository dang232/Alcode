import { describe, expect, it } from 'vitest';

import {
  FINANCE_BASES,
  FINANCE_ENGINE_VERSION,
  FINANCE_FORMULA_SUBSET,
  FinanceCalculationError,
  applyAssumptionOverrides,
  budgetVariance,
  calculateFinanceModel,
  compareScenarios,
  computeVariance,
  forecastCashflow,
  financeInputsHash,
  parseFinanceCsv,
  parseFinanceSource,
  reconcileValues,
  renderFinanceReport,
  sensitivityAnalysis,
  sourceFromCsv,
} from './finance-calc.js';

const failure = (operation) => {
  try {
    operation();
    throw new Error('expected a finance calculation failure');
  } catch (error) {
    if (!(error instanceof FinanceCalculationError)) throw error;
    return error;
  }
};

const source = () => ({
  version: 'finance-source/1',
  currency: 'USD',
  periods: ['FY2025', 'FY2026'],
  sources: [{ id: 'erp', kind: 'json', reference: 'ledger:erp/FY2025-FY2026' }],
  lines: [
    { id: 'revenue', label: 'Revenue', basis: 'actual', values: [1000, 1200], sourceIds: ['erp'] },
    { id: 'cogs', label: 'Cost of goods sold', basis: 'actual', values: [600, 720], sourceIds: ['erp'] },
    { id: 'opex', label: 'Operating expenses', basis: 'actual', values: [250, 300], sourceIds: ['erp'] },
    { id: 'tax', label: 'Income tax', basis: 'actual', values: [45, 54], sourceIds: ['erp'] },
  ],
});

const incomeFormulas = () => [
  { id: 'gross_profit', label: 'Gross profit', formula: 'revenue - cogs', basis: 'actual' },
  { id: 'operating_income', label: 'Operating income', formula: 'gross_profit - opex', basis: 'actual' },
  { id: 'net_income', label: 'Net income', formula: 'operating_income - tax', basis: 'actual' },
  { id: 'gross_margin', label: 'Gross margin', formula: 'gross_profit / revenue', basis: 'actual' },
  { id: 'operating_margin', label: 'Operating margin', formula: 'operating_income / revenue', basis: 'actual' },
  { id: 'net_margin', label: 'Net margin', formula: 'net_income / revenue', basis: 'actual' },
];

const declaredIncomeOutputs = () => [
  { id: 'gross_profit', values: [400, 480] },
  { id: 'operating_income', values: [150, 180] },
  { id: 'net_income', values: [105, 126] },
  { id: 'gross_margin', values: [0.4, 0.4] },
  { id: 'operating_margin', values: [0.15, 0.15] },
  { id: 'net_margin', values: [0.105, 0.105] },
];

const incomeModel = (overrides = {}) => ({
  ...source(),
  formulas: incomeFormulas(),
  declaredOutputs: declaredIncomeOutputs(),
  ...overrides,
});

const outputById = (result, id) => result.outputs.find((output) => output.id === id);

describe('finance calculation engine', () => {
  it('recomputes a known income statement to independently verified totals and ratios', () => {
    const result = calculateFinanceModel(incomeModel());
    const outputs = new Map(result.outputs.map((output) => [output.id, output]));

    // Values below are the arithmetic expected from the sample, not copies of
    // the engine's output: 1000 - 600 = 400; 400 - 250 = 150; 150 - 45 = 105.
    expect(outputs.get('gross_profit').values).toEqual([400, 480]);
    expect(outputs.get('gross_profit').total).toBe(880);
    expect(outputs.get('operating_income').values).toEqual([150, 180]);
    expect(outputs.get('operating_income').total).toBe(330);
    expect(outputs.get('net_income').values).toEqual([105, 126]);
    expect(outputs.get('net_income').total).toBe(231);
    expect(outputs.get('gross_margin').values).toEqual([0.4, 0.4]);
    expect(outputs.get('operating_margin').values).toEqual([0.15, 0.15]);
    expect(outputs.get('net_margin').values).toEqual([0.105, 0.105]);

    expect(result.engine).toBe(FINANCE_ENGINE_VERSION);
    expect(result.label).toBe('actual');
    expect(result.validation).toEqual({ ok: true, issues: [] });
    expect(result.inputsHash).toMatch(/^[a-f0-9]{64}$/);
    expect(financeInputsHash(incomeModel())).toBe(result.inputsHash);
    expect(result.lines).toHaveLength(4);
    expect(result.sources.map((entry) => entry.reference)).toEqual(['ledger:erp/FY2025-FY2026']);
  });

  it('supports the documented formula subset', () => {
    expect(FINANCE_FORMULA_SUBSET.functions).toEqual(['SUM', 'AVG', 'MIN', 'MAX', 'ABS', 'ROUND']);
    expect(FINANCE_BASES).toEqual(['actual', 'estimate', 'forecast']);

    const result = calculateFinanceModel(incomeModel({
      formulas: [
        { id: 'revenue_total', label: 'Revenue total', formula: 'SUM(revenue)', basis: 'actual' },
        { id: 'average_revenue', label: 'Average revenue', formula: 'AVG(revenue)', basis: 'actual' },
        { id: 'min_cogs', label: 'Lowest COGS', formula: 'MIN(cogs)', basis: 'actual' },
        { id: 'max_cogs', label: 'Highest COGS', formula: 'MAX(cogs)', basis: 'actual' },
        { id: 'absolute_gap', label: 'Absolute gap', formula: 'ABS(1200 - 1000)', basis: 'actual' },
        { id: 'rounded_margin', label: 'Rounded margin', formula: 'ROUND((revenue - cogs) / revenue, 3)', basis: 'actual' },
      ],
      declaredOutputs: [
        { id: 'revenue_total', values: [2200, 2200] },
        { id: 'average_revenue', values: [1100, 1100] },
        { id: 'min_cogs', values: [600, 600] },
        { id: 'max_cogs', values: [720, 720] },
        { id: 'absolute_gap', values: [200, 200] },
        { id: 'rounded_margin', values: [0.4, 0.4] },
      ],
    }));

    expect(outputById(result, 'revenue_total').values).toEqual([2200, 2200]);
    expect(outputById(result, 'average_revenue').values).toEqual([1100, 1100]);
    expect(outputById(result, 'min_cogs').values).toEqual([600, 600]);
    expect(outputById(result, 'max_cogs').values).toEqual([720, 720]);
    expect(outputById(result, 'absolute_gap').values).toEqual([200, 200]);
    expect(outputById(result, 'rounded_margin').values).toEqual([0.4, 0.4]);
  });

  it('detects a deliberately incorrect formula against the declared output', () => {
    const model = incomeModel({
      formulas: incomeFormulas().map((formula) => (
        formula.id === 'gross_profit' ? { ...formula, formula: 'revenue + cogs' } : formula
      )),
    });
    const error = failure(() => calculateFinanceModel(model));

    expect(error.code).toBe('finance_validation_failed');
    expect(error.details.issues[0]).toMatchObject({
      code: 'finance_output_mismatch',
      id: 'gross_profit',
      period: 'FY2025',
      declared: 400,
      computed: 1600,
    });
  });

  it('names missing and inconsistent inputs', () => {
    const missingRef = failure(() => calculateFinanceModel(incomeModel({
      formulas: [...incomeFormulas(), { id: 'bad_ref', formula: 'revenue - missing_cogs' }],
      declaredOutputs: [...declaredIncomeOutputs(), { id: 'bad_ref', values: [1, 2] }],
    })));
    expect(missingRef.code).toBe('finance_formula_invalid');
    expect(missingRef.details).toMatchObject({ formulaId: 'bad_ref', reference: 'missing_cogs' });

    const mismatchedPeriods = failure(() => calculateFinanceModel(incomeModel({
      lines: source().lines.map((line) => (
        line.id === 'revenue' ? { ...line, values: [1000] } : line
      )),
    })));
    expect(mismatchedPeriods.code).toBe('finance_line_inconsistent');
    expect(mismatchedPeriods.details).toEqual({ id: 'revenue', valueCount: 1, periodCount: 2 });

    const duplicateLine = failure(() => calculateFinanceModel(incomeModel({
      lines: [...source().lines, source().lines[0]],
    })));
    expect(duplicateLine.code).toBe('finance_line_duplicate');
    expect(duplicateLine.details).toEqual({ id: 'revenue' });

    const unknownSource = failure(() => calculateFinanceModel(incomeModel({
      lines: source().lines.map((line) => (
        line.id === 'revenue' ? { ...line, sourceIds: ['absent'] } : line
      )),
    })));
    expect(unknownSource.code).toBe('finance_source_unknown');
    expect(unknownSource.details).toEqual({ id: 'revenue', sourceId: 'absent' });
  });

  it('rejects syntax outside the documented formula subset', () => {
    const evalAttempt = failure(() => calculateFinanceModel(incomeModel({
      formulas: [{ id: 'unsafe', formula: 'EVAL(revenue)', basis: 'actual' }],
      declaredOutputs: [],
    })));
    expect(evalAttempt.code).toBe('finance_formula_invalid');
    expect(evalAttempt.details).toMatchObject({ formulaId: 'unsafe', function: 'EVAL' });

    const ternary = failure(() => calculateFinanceModel(incomeModel({
      formulas: [{ id: 'ternary', formula: 'revenue ? 1 : 2', basis: 'actual' }],
      declaredOutputs: [],
    })));
    expect(ternary.code).toBe('finance_formula_invalid');

    const division = failure(() => calculateFinanceModel(incomeModel({
      formulas: [{ id: 'divide', formula: 'revenue / 0', basis: 'actual' }],
      declaredOutputs: [],
    })));
    expect(division.code).toBe('finance_formula_invalid');

    const rounding = failure(() => calculateFinanceModel(incomeModel({
      formulas: [{ id: 'bad_round', formula: 'ROUND(revenue, 1.5)', basis: 'actual' }],
      declaredOutputs: [],
    })));
    expect(rounding.code).toBe('finance_formula_invalid');
  });

  it('recalculates dependent outputs when an assumption changes', () => {
    const input = {
      version: 'finance-model/1',
      currency: 'USD',
      periods: ['FY2025'],
      sources: [{ id: 'budget', kind: 'json', reference: 'management-budget:FY2025' }],
      lines: [
        { id: 'revenue', label: 'Revenue', basis: 'actual', values: [1000], sourceIds: ['budget'] },
        { id: 'opex', label: 'Operating expenses', basis: 'actual', values: [250], sourceIds: ['budget'] },
      ],
      assumptions: [
        { id: 'tax_rate', label: 'Effective tax rate', value: 0.3, basis: 'estimate', sourceRef: 'management-budget:FY2025' },
      ],
      formulas: [
        { id: 'operating_income', label: 'Operating income', formula: 'revenue - opex', basis: 'actual' },
        { id: 'net_income', label: 'Net income', formula: 'operating_income * (1 - tax_rate)', basis: 'estimate' },
      ],
      declaredOutputs: [
        { id: 'operating_income', values: [750], basis: 'actual' },
        { id: 'net_income', values: [525], basis: 'estimate' },
      ],
    };

    const base = calculateFinanceModel(input);
    expect(outputById(base, 'net_income').values).toEqual([525]);

    const lowerTax = calculateFinanceModel(applyAssumptionOverrides(input, { tax_rate: 0.2 }));
    expect(outputById(lowerTax, 'net_income').values).toEqual([600]);
    expect(outputById(lowerTax, 'operating_income').values).toEqual([750]);

    const comparison = compareScenarios(input, [
      { name: 'base', overrides: {} },
      { name: 'lower-tax', overrides: { tax_rate: 0.2 } },
    ]);
    expect(comparison.base).toBe('base');
    expect(comparison.scenarios[1].name).toBe('lower-tax');
    expect(comparison.scenarios[1].deltas[1]).toMatchObject({ id: 'net_income', values: [75], total: 75 });

    const sensitivity = sensitivityAnalysis(input, {
      assumptionId: 'tax_rate',
      outputId: 'net_income',
      deltas: [0, 0.1],
    });
    expect(sensitivity.points.map((point) => point.total)).toEqual([525, 450]);
  });

  it('forecasts cashflow deterministically from base receipts and growth', () => {
    const forecast = forecastCashflow({
      openingBalance: 100,
      periods: ['M1', 'M2', 'M3'],
      receipts: [200],
      payments: [150],
      receiptGrowth: 0.1,
      paymentGrowth: 0.05,
    });

    // M1: 100 + 200 - 150 = 150. M2: 220 - 157.5 = 62.5 net -> 212.5.
    // M3: 242 - 165.375 = 76.625 net -> 289.125.
    expect(forecast.basis).toBe('forecast');
    expect(forecast.periods[0]).toMatchObject({ period: 'M1', opening: 100, receipts: 200, payments: 150, closing: 150 });
    expect(forecast.periods[1].receipts).toBeCloseTo(220, 10);
    expect(forecast.periods[1].payments).toBeCloseTo(157.5, 10);
    expect(forecast.periods[1].closing).toBeCloseTo(212.5, 10);
    expect(forecast.periods[2].closing).toBeCloseTo(289.125, 10);
    expect(forecast.endingBalance).toBeCloseTo(289.125, 10);
    expect(forecast.fundingGap).toBe(0);
  });

  it('computes budget variance with explicit favorable and total fields', () => {
    const variance = computeVariance({
      periods: ['Q1', 'Q2'],
      actual: [100, 120],
      comparison: [110, 110],
    });
    expect(variance.periods[0]).toMatchObject({ period: 'Q1', actual: 100, comparison: 110, absolute: -10, favorable: false });
    expect(variance.periods[1]).toMatchObject({ period: 'Q2', absolute: 10, favorable: true });
    expect(variance.periods[0].percent).toBeCloseTo(-0.090909, 5);
    expect(variance.totals).toMatchObject({ actual: 220, comparison: 220, absolute: 0 });

    const budget = budgetVariance({ periods: ['Q1'], actual: [95], budget: [100], favorable: 'lower' });
    expect(budget.periods[0].favorable).toBe(true);
    expect(reconcileValues({ left: 500, right: 500.005 }).balanced).toBe(true);
    expect(reconcileValues({ left: 500, right: 500.005 }).difference).toBeCloseTo(-0.005, 10);
  });

  it('fails reconciliation when an identity is broken', () => {
    const model = {
      version: 'finance-model/1',
      periods: ['FY2025'],
      sources: [{ id: 'gl', kind: 'json', reference: 'general-ledger:FY2025' }],
      lines: [
        { id: 'assets', label: 'Assets', basis: 'actual', values: [500], sourceIds: ['gl'] },
        { id: 'liabilities', label: 'Liabilities', basis: 'actual', values: [200], sourceIds: ['gl'] },
        { id: 'equity', label: 'Equity', basis: 'actual', values: [300], sourceIds: ['gl'] },
      ],
      formulas: [{ id: 'net_assets', label: 'Net assets', formula: 'assets - liabilities', basis: 'actual' }],
      declaredOutputs: [{ id: 'net_assets', values: [300] }],
      checks: [{ id: 'balance-sheet', left: 'assets', right: 'liabilities + equity', tolerance: 0.01 }],
    };
    expect(calculateFinanceModel(model).checks[0].periods[0].passed).toBe(true);

    const unbalanced = {
      ...model,
      lines: model.lines.map((line) => (line.id === 'equity' ? { ...line, values: [250] } : line)),
    };
    const error = failure(() => calculateFinanceModel(unbalanced));
    expect(error.code).toBe('finance_validation_failed');
    expect(error.details.issues[0]).toMatchObject({
      code: 'finance_reconciliation_failed',
      checkId: 'balance-sheet',
      difference: 50,
    });
  });

  it('parses CSV and JSON source data into the same source shape', () => {
    const csv = [
      'line,period,value,basis,label,source',
      'revenue,Q1,1000,actual,Revenue,"ledger, 2025.csv"',
      'cogs,Q1,600,actual,COGS,"ledger, 2025.csv"',
      'revenue,Q2,1200,actual,Revenue,"ledger, 2025.csv"',
      'cogs,Q2,720,actual,COGS,"ledger, 2025.csv"',
    ].join('\n');
    const dataset = parseFinanceCsv(csv);
    expect(dataset.columns).toEqual(['line', 'period', 'value', 'basis', 'label', 'source']);
    expect(dataset.rows[0]).toMatchObject({ line: 'revenue', value: '1000', source: 'ledger, 2025.csv' });

    const parsed = sourceFromCsv(csv);
    expect(parsed.periods).toEqual(['Q1', 'Q2']);
    expect(parsed.lines[0]).toMatchObject({ id: 'revenue', label: 'Revenue', basis: 'actual', values: [1000, 1200] });

    const result = calculateFinanceModel({
      ...parsed,
      formulas: [
        { id: 'gross_profit', label: 'Gross profit', formula: 'revenue - cogs', basis: 'actual' },
        { id: 'gross_margin', label: 'Gross margin', formula: 'gross_profit / revenue', basis: 'actual' },
      ],
      declaredOutputs: [
        { id: 'gross_profit', values: [400, 480] },
        { id: 'gross_margin', values: [0.4, 0.4] },
      ],
    });
    expect(outputById(result, 'gross_profit').values).toEqual([400, 480]);

    const jsonSource = parseFinanceSource(JSON.stringify(source()));
    expect(jsonSource).toEqual(source());
  });

  it('renders every required finance evidence section with basis labels', () => {
    const model = incomeModel({
      assumptions: [
        { id: 'growth_rate', label: 'Revenue growth', value: 0.1, basis: 'estimate', sourceRef: 'management-plan:FY2027' },
      ],
      formulas: [
        ...incomeFormulas(),
        { id: 'forecast_revenue', label: 'Forecast revenue', formula: 'revenue * (1 + growth_rate)', basis: 'forecast' },
      ],
      declaredOutputs: [...declaredIncomeOutputs(), { id: 'forecast_revenue', values: [1100, 1320] }],
    });
    const result = calculateFinanceModel(model);
    expect(result.label).toBe('forecast');

    const report = renderFinanceReport(result, {
      generatedAt: '2026-12-04T00:00:00.000Z',
      sourceRefs: ['artifact:source@hash'],
    });
    for (const heading of [
      '## Source data',
      '## Formulas',
      '## Assumptions',
      '## Outputs',
      '## Validation',
      '## Actual vs estimate/forecast',
      '## Version and provenance',
    ]) {
      expect(report).toContain(heading);
    }
    expect(report).toContain('Basis: forecast');
    expect(report).toContain('this artifact is a forecast, not an actual result');
    expect(report).toContain('revenue - cogs');
    expect(report).toContain('Revenue growth');
    expect(report).toContain('2026-12-04T00:00:00.000Z');
    expect(report).toContain('artifact:source@hash');
  });
});
