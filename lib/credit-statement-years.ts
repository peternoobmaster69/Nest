export function parseCreditStatementYears(value: string | null) {
  if (!value) return null;
  const parts = value.split(",");
  if (parts.length > 81 || parts.some((part) => !/^\d{4}$/.test(part))) return null;
  const years = parts.map(Number);
  if (years.some((year) => year < 2020 || year > 2100)) return null;
  return [...new Set(years)].sort((a, b) => b - a);
}

export function getCreditStatementYearFilter(years: number[]) {
  return years.length === 1 ? years[0] : { in: years };
}

export function getCreditTransactionYearFilter(year: string | null, years: number[] | null) {
  if (year) return Number(year);
  if (years) return getCreditStatementYearFilter(years);
  return undefined;
}

export function getCreditStatementYearScope(years: number[], periodYear: number, month: number) {
  if (month >= 0) return periodYear;
  return years.length === 1 ? years[0] : years;
}

export function getCreditYearUrlFilters(years: number[], periodYear: number, month: number) {
  return {
    year: month >= 0 || years.length === 1 ? periodYear : null,
    years: years.length > 1 ? years.join(",") : null,
  };
}

export function getAvailableCreditYears(selected: number[], available: number[]) {
  const matching = selected.filter((year) => available.includes(year));
  if (matching.length > 0) return matching;
  return available.length > 0 ? [available[0]] : selected;
}

export function toggleCreditStatementYear(selected: number[], year: number) {
  if (!selected.includes(year)) return [...selected, year].sort((a, b) => b - a);
  return selected.length > 1 ? selected.filter((value) => value !== year) : selected;
}

export function getCreditYearLabel(years: number[]) {
  return years.length === 1 ? String(years[0]) : `${years.length} years`;
}

export function matchesCreditStatementPeriod(
  transaction: { statementYear: number; statementMonth: number }, year: number | number[], month: number,
) {
  const years = Array.isArray(year) ? year : [year];
  return years.includes(transaction.statementYear) && (month < 0 || transaction.statementMonth === month + 1);
}
