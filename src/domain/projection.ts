/**
 * Projeção financeira manual (v1.35) — a planilha de receitas e despesas previstas, mês a mês.
 *
 * Cada lançamento tem descrição, valor total, valor da parcela e as datas: com mais de uma data (parcelas),
 * a parcela entra em cada mês das datas. A grade soma receitas e despesas por mês, mostra o saldo e o
 * acumulado e compara com o que o sistema já sabe:
 *   - Resultado da empresa (sistema): o resultado gerencial do mês (vendas − taxas − custo − despesas fixas…),
 *     só para meses que já começaram;
 *   - Contas em aberto (sistema): a receber − a pagar em aberto, pelo vencimento.
 * A projeção é só planejamento: não lança nada no financeiro.
 */
import type { DB, ID, ISODate, ProjectionEntry } from './types';
import { D, Decimal, ZERO, cents } from './money';
import { BusinessError, assert, audit, byId, isISODate, newId, nowISO, requireText, todayISO } from './core';
import { titleOpen } from './finance';
import { managementResult } from './sales';

export type YearMonth = string; // 'AAAA-MM'

const ym = (d: ISODate): YearMonth => d.slice(0, 7);
export function addMonthsYM(m: YearMonth, n: number): YearMonth {
  const [y, mo] = m.split('-').map(Number);
  const t = y * 12 + (mo - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
}
const lastDay = (m: YearMonth) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo, 0)).getUTCDate(); };

/** Mesmas datas mês a mês: 31/01 → 28/02 → 31/03 (o dia volta quando o mês permite). */
export function monthlyDates(first: ISODate, count: number): ISODate[] {
  assert(isISODate(first), 'Informe a primeira data.');
  assert(Number.isInteger(count) && count >= 1 && count <= 120, 'Número de parcelas entre 1 e 120.');
  const day = Number(first.slice(8, 10));
  return Array.from({ length: count }, (_, i) => {
    const m = addMonthsYM(ym(first), i);
    return `${m}-${String(Math.min(day, lastDay(m))).padStart(2, '0')}`;
  });
}

/** Mês por extenso curto, como na planilha: "nov/26". */
export function monthLabel(m: YearMonth): string {
  const names = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
  return `${names[Number(m.slice(5, 7)) - 1]}/${m.slice(2, 4)}`;
}

export interface ProjectionInput {
  id?: ID; kind: 'receita' | 'despesa'; description: string; dates: ISODate[];
  /** Pelo menos um dos dois. Sem parcela: total ÷ nº de datas. Sem total: parcela × nº de datas. */
  total?: string | null; installment?: string | null; note?: string;
}

export function saveProjection(db: DB, input: ProjectionInput): ProjectionEntry {
  const description = requireText(input.description, 'a descrição');
  assert(input.kind === 'receita' || input.kind === 'despesa', 'Escolha receita ou despesa.');
  const dates = [...new Set(input.dates.filter(Boolean))].sort();
  assert(dates.length > 0, 'Informe a data (ou as datas das parcelas).');
  for (const d of dates) if (!isISODate(d)) throw new BusinessError(`Data inválida: ${d}.`);
  const total = input.total && input.total !== '' ? D(input.total) : null;
  const inst = input.installment && input.installment !== '' ? D(input.installment) : null;
  if (!total && !inst) throw new BusinessError('Informe o valor total ou o valor da parcela.');
  if ((total && total.lte(0)) || (inst && inst.lte(0))) throw new BusinessError('Os valores devem ser maiores que zero.');
  const installment = inst ?? cents(total!.div(dates.length));
  const totalOut = total ?? cents(installment.times(dates.length));
  const prev = input.id ? byId(db.projections, input.id, 'Lançamento da projeção') : null;
  const e: ProjectionEntry = {
    id: prev?.id ?? newId(), kind: input.kind, description, total: totalOut.toString(), installment: installment.toString(),
    dates, note: input.note?.trim() || undefined, createdAt: prev?.createdAt ?? nowISO(),
  };
  if (prev) Object.assign(prev, e); else db.projections.push(e);
  audit(db, prev ? 'Projeção alterada' : 'Projeção lançada', `${input.kind === 'receita' ? 'Receita' : 'Despesa'}: ${description} · ${dates.length}× ${installment.toFixed(2)}`);
  return prev ?? e;
}

export function deleteProjection(db: DB, id: ID) {
  const e = byId(db.projections, id, 'Lançamento da projeção');
  db.projections = db.projections.filter((x) => x.id !== id);
  audit(db, 'Projeção excluída', e.description);
}

/** Primeiro mês sugerido: o mais antigo dos lançamentos ou o mês atual (o que vier antes). */
export function projectionStart(db: DB, today = todayISO()): YearMonth {
  const first = db.projections.flatMap((e) => e.dates).sort()[0];
  return first && ym(first) < ym(today) ? ym(first) : ym(today);
}

export function projectionGrid(db: DB, start: YearMonth, months: number, today = todayISO()) {
  const cols = Array.from({ length: months }, (_, i) => addMonthsYM(start, i));
  const zeros = () => cols.map(() => ZERO);
  const rowOf = (e: ProjectionEntry) => {
    const values = zeros();
    for (const d of e.dates) { const i = cols.indexOf(ym(d)); if (i >= 0) values[i] = values[i].plus(D(e.installment)); }
    const outside = e.dates.filter((d) => !cols.includes(ym(d))).length;
    return { e, values, inPeriod: values.reduce((s, v) => s.plus(v), ZERO), outside };
  };
  const byDate = (a: ProjectionEntry, b: ProjectionEntry) => (a.dates[0] ?? '').localeCompare(b.dates[0] ?? '') || a.description.localeCompare(b.description);
  const receitas = db.projections.filter((e) => e.kind === 'receita').sort(byDate).map(rowOf);
  const despesas = db.projections.filter((e) => e.kind === 'despesa').sort(byDate).map(rowOf);
  const colSum = (rows: { values: Decimal[] }[]) => cols.map((_, i) => rows.reduce((s, r) => s.plus(r.values[i]), ZERO));
  const totalIn = colSum(receitas), totalOut = colSum(despesas);
  const balance = cols.map((_, i) => totalIn[i].minus(totalOut[i]));
  let acc = ZERO;
  const accumulated = balance.map((b) => (acc = acc.plus(b)));
  // Sistema: resultado gerencial (meses já iniciados) e contas em aberto pelo vencimento.
  const nowM = ym(today);
  const system = cols.map((m) => (m <= nowM ? managementResult(db, `${m}-01`, `${m}-${String(lastDay(m)).padStart(2, '0')}`).operating : null));
  const open = cols.map((m) => db.titles.filter((t) => t.status !== 'cancelado' && ym(t.dueDate) === m)
    .reduce((s, t) => (t.direction === 'in' ? s.plus(titleOpen(t)) : s.minus(titleOpen(t))), ZERO));
  const diff = cols.map((_, i) => (system[i] === null ? null : balance[i].minus(system[i]!)));
  const sumCols = (xs: (Decimal | null)[]) => xs.reduce<Decimal>((s, v) => (v ? s.plus(v) : s), ZERO);
  return {
    cols, receitas, despesas, totalIn, totalOut, balance, accumulated, system, open, diff,
    totals: { in: sumCols(totalIn), out: sumCols(totalOut), balance: sumCols(balance), system: sumCols(system), open: sumCols(open), diff: sumCols(diff) },
  };
}
