/**
 * Projeção financeira (v1.35): planilha de receitas e despesas previstas, mês a mês, comparada com o
 * resultado da empresa calculado pelo sistema. É só planejamento: não lança nada no financeiro.
 */
import { useEffect, useState } from 'react';
import { useStore } from '../store';
import type { ProjectionEntry } from '../../domain/types';
import { addMonthsYM, deleteProjection, monthLabel, monthlyDates, projectionGrid, projectionStart, saveProjection } from '../../domain/projection';
import { fmtDate, todayISO } from '../../domain/core';
import { D, type Decimal, fmtBRL, toInputBR } from '../../domain/money';
import { Alert, DateField, Field, Kpi, Modal, NumField, TextArea, TextField, dec, num, useConfirm } from '../components/ui';

const KEY = 'ic:projecao:periodo';
const money = (v: Decimal | null | undefined) => (v === null || v === undefined ? '—' : v.isZero() ? '' : fmtBRL(v));
const tone = (v: Decimal | null) => (v === null || v.isZero() ? undefined : v.isNegative() ? 'var(--danger, #c0392b)' : 'var(--ok, #1e8449)');

function datesText(e: ProjectionEntry) {
  if (e.dates.length === 1) return fmtDate(e.dates[0]);
  return `${e.dates.length}× · ${fmtDate(e.dates[0])} a ${fmtDate(e.dates[e.dates.length - 1])}`;
}

export function Projecao() {
  const { db } = useStore();
  // O primeiro mês segue os lançamentos (o mais antigo, ou o mês atual); a quantidade de meses fica guardada.
  const [period, setPeriod] = useState<{ start: string; months: string }>(() => {
    let months = '10';
    try { months = String(JSON.parse(localStorage.getItem(KEY) ?? 'null')?.months ?? '10'); } catch { /* padrão */ }
    return { start: projectionStart(db), months };
  });
  useEffect(() => { try { localStorage.setItem(KEY, JSON.stringify({ months: period.months })); } catch { /* sem armazenamento */ } }, [period.months]);
  const months = Math.min(36, Math.max(1, Math.round(num(period.months) ?? 10)));
  const g = projectionGrid(db, period.start, months);
  const [editing, setEditing] = useState<{ kind: 'receita' | 'despesa'; entry?: ProjectionEntry } | null>(null);

  const Row = ({ r }: { r: (typeof g.receitas)[number] }) => (
    <tr style={{ cursor: 'pointer' }} onClick={() => setEditing({ kind: r.e.kind, entry: r.e })} title="Clique para editar">
      <td className="nowrap small">{datesText(r.e)}</td>
      <td><b>{r.e.description}</b>{r.outside > 0 && <div className="muted small">{r.outside} parcela(s) fora do período</div>}</td>
      <td className="num">{fmtBRL(r.e.total)}</td>
      <td className="num">{fmtBRL(r.e.installment)}</td>
      {r.values.map((v, i) => <td key={g.cols[i]} className="num">{money(v)}</td>)}
      <td className="num"><b>{money(r.inPeriod)}</b></td>
    </tr>
  );
  const Sum = ({ label, values, total, strong, colored }: { label: string; values: (Decimal | null)[]; total: Decimal; strong?: boolean; colored?: boolean }) => (
    <tr className={strong ? 'tot' : ''} style={strong ? { fontWeight: 700 } : undefined}>
      <td colSpan={4}>{label}</td>
      {values.map((v, i) => <td key={g.cols[i]} className="num" style={colored ? { color: tone(v) } : undefined}>{v === null ? <span className="muted">—</span> : fmtBRL(v)}</td>)}
      <td className="num" style={colored ? { color: tone(total) } : undefined}>{fmtBRL(total)}</td>
    </tr>
  );
  const head = (title: string, kind: 'receita' | 'despesa') => (
    <tr className="group-row"><td colSpan={5 + g.cols.length}>
      <div className="row" style={{ justifyContent: 'space-between' }}><b>{title}</b>
        <button className="btn secondary sm" onClick={() => setEditing({ kind })}>+ {kind === 'receita' ? 'Receita' : 'Despesa'}</button></div>
    </td></tr>
  );

  return (
    <div className="stack">
      <div className="row" style={{ alignItems: 'end', gap: 12, flexWrap: 'wrap' }}>
        <Field label="Primeiro mês"><input type="month" value={period.start} onChange={(e) => e.target.value && setPeriod((p) => ({ ...p, start: e.target.value }))} aria-label="Primeiro mês da projeção" /></Field>
        <div style={{ width: 130 }}><NumField label="Meses" value={period.months} onChange={(v) => setPeriod((p) => ({ ...p, months: v }))} /></div>
        <button className="btn ghost sm" onClick={() => setPeriod((p) => ({ ...p, start: addMonthsYM(p.start, -1) }))}>◀ Mês anterior</button>
        <button className="btn ghost sm" onClick={() => setPeriod((p) => ({ ...p, start: addMonthsYM(p.start, 1) }))}>Próximo mês ▶</button>
        <span className="grow" />
        <button className="btn secondary" onClick={() => setEditing({ kind: 'receita' })}>+ Receita</button>
        <button className="btn primary" onClick={() => setEditing({ kind: 'despesa' })}>+ Despesa</button>
      </div>
      <div className="kpis">
        <Kpi label="Receitas previstas" value={fmtBRL(g.totals.in)} hint={`${monthLabel(g.cols[0])} a ${monthLabel(g.cols[g.cols.length - 1])}`} />
        <Kpi label="Despesas previstas" value={fmtBRL(g.totals.out)} />
        <Kpi label="Saldo projetado" value={fmtBRL(g.totals.balance)} accent />
        <Kpi label="Resultado da empresa (sistema)" value={fmtBRL(g.totals.system)} hint="Meses já iniciados" />
      </div>
      <div className="card tbl-scroll">
        <table className="tbl projection">
          <thead><tr>
            <th>Data</th><th>Descrição</th><th className="num">Valor total</th><th className="num">Valor da parcela</th>
            {g.cols.map((m) => <th key={m} className="num">{monthLabel(m)}</th>)}
            <th className="num">Total no período</th>
          </tr></thead>
          <tbody>
            {head('Receitas', 'receita')}
            {g.receitas.length === 0 && <tr><td colSpan={5 + g.cols.length} className="muted small">Nenhuma receita lançada.</td></tr>}
            {g.receitas.map((r) => <Row key={r.e.id} r={r} />)}
            <Sum label="Total de receitas" values={g.totalIn} total={g.totals.in} strong />
            {head('Despesas', 'despesa')}
            {g.despesas.length === 0 && <tr><td colSpan={5 + g.cols.length} className="muted small">Nenhuma despesa lançada.</td></tr>}
            {g.despesas.map((r) => <Row key={r.e.id} r={r} />)}
            <Sum label="Total de despesas" values={g.totalOut} total={g.totals.out} strong />
            <Sum label="Saldo projetado (receitas − despesas)" values={g.balance} total={g.totals.balance} strong colored />
            <Sum label="Saldo acumulado" values={g.accumulated} total={g.accumulated[g.accumulated.length - 1] ?? D(0)} colored />
            <tr className="group-row"><td colSpan={5 + g.cols.length}><b>Comparação com o sistema</b></td></tr>
            <Sum label="Resultado da empresa (sistema)" values={g.system} total={g.totals.system} colored />
            <Sum label="Diferença: projeção − resultado" values={g.diff} total={g.totals.diff} colored />
            <Sum label="Contas em aberto: a receber − a pagar (por vencimento)" values={g.open} total={g.totals.open} colored />
          </tbody>
        </table>
      </div>
      <Alert tone="info" title="Como ler">
        A projeção é só planejamento: não lança nada no financeiro. <b>Resultado da empresa</b> é o resultado gerencial do mês calculado pelo sistema
        (vendas − taxas − custo das peças − despesas fixas e outras), mostrado nos meses que já começaram. <b>Contas em aberto</b> mostra o que ainda vai
        entrar menos o que ainda vai sair, pelo vencimento, nos títulos de Contas a pagar e receber.
      </Alert>
      {editing && <EntryForm kind={editing.kind} entry={editing.entry} onClose={() => setEditing(null)} />}
    </div>
  );
}

function EntryForm({ kind: kind0, entry, onClose }: { kind: 'receita' | 'despesa'; entry?: ProjectionEntry; onClose: () => void }) {
  const { run } = useStore();
  const [confirm, confirmEl] = useConfirm();
  const [kind, setKind] = useState(entry?.kind ?? kind0);
  const [description, setDescription] = useState(entry?.description ?? '');
  const [dates, setDates] = useState<string[]>(entry?.dates ?? [todayISO()]);
  const [count, setCount] = useState(String(entry?.dates.length ?? 1));
  const [total, setTotal] = useState(entry ? toInputBR(entry.total) : '');
  const [installment, setInstallment] = useState(entry ? toInputBR(entry.installment) : '');
  const [note, setNote] = useState(entry?.note ?? '');
  // Mais de uma parcela: preenche todas as datas da projeção (mês a mês a partir da primeira); dá para ajustar cada uma.
  const regen = (first: string, n: string) => {
    const k = Math.round(num(n) ?? 1);
    if (!first || k < 1 || k > 120) return;
    try { setDates(monthlyDates(first, k)); } catch { /* data incompleta */ }
  };
  const n = dates.length;
  const tot = dec(total), inst = dec(installment);
  const hint = tot && !inst && n > 0 ? `Vazio = ${fmtBRL(D(tot).div(n))} por parcela` : !tot && inst ? `Vazio = ${fmtBRL(D(inst).times(n))}` : undefined;
  const submit = () => run((d) => saveProjection(d, { id: entry?.id, kind, description, dates, total: tot, installment: inst, note }),
    entry ? 'Lançamento atualizado.' : 'Lançamento incluído na projeção.').then((r) => r.ok && onClose());
  const remove = async () => {
    if (!entry) return;
    if (await confirm({ title: 'Excluir lançamento?', text: entry.description, danger: true, confirmLabel: 'Excluir' }) === null) return;
    run((d) => deleteProjection(d, entry.id), 'Lançamento excluído.').then((r) => r.ok && onClose());
  };
  return (
    <Modal title={entry ? 'Editar lançamento da projeção' : kind === 'receita' ? 'Nova receita prevista' : 'Nova despesa prevista'} onClose={onClose}
      footer={<>{entry && <button className="btn ghost danger-text" style={{ marginRight: 'auto' }} onClick={remove}>Excluir</button>}
        <button className="btn ghost" onClick={onClose}>Cancelar</button><button className="btn primary" onClick={submit}>Salvar</button></>}>
      <div className="stack">
        <div className="row" style={{ gap: 16 }} role="radiogroup" aria-label="Tipo">
          <label className="row" style={{ gap: 6 }}><input type="radio" name="proj-kind" checked={kind === 'receita'} onChange={() => setKind('receita')} /> <b>Receita</b></label>
          <label className="row" style={{ gap: 6 }}><input type="radio" name="proj-kind" checked={kind === 'despesa'} onChange={() => setKind('despesa')} /> <b>Despesa</b></label>
        </div>
        <TextField label="Descrição" required value={description} onChange={setDescription} placeholder={kind === 'receita' ? 'Ex.: Feira de Natal' : 'Ex.: Impressora nova (parcelado)'} autoFocus />
        <div className="grid g2">
          <DateField label={n > 1 ? 'Primeira data' : 'Data'} required value={dates[0] ?? ''} onChange={(v) => (Number(count) > 1 ? regen(v, count) : setDates([v]))} />
          <NumField label="Parcelas (datas)" value={count} onChange={(v) => { setCount(v); regen(dates[0] ?? '', v); }} hint="Mais de uma: preenche todas as datas, mês a mês" />
          <NumField label="Valor total" suffix="R$" value={total} onChange={setTotal} hint={!tot ? hint : undefined} />
          <NumField label="Valor da parcela" suffix="R$" value={installment} onChange={setInstallment} hint={!inst ? hint : undefined} />
        </div>
        {n > 1 && <div className="stack" style={{ gap: 6 }}>
          <p className="section-title" style={{ margin: 0 }}>Datas das parcelas</p>
          <div className="grid g4">
            {dates.map((d, i) => <DateField key={i} label={`${i + 1}ª`} value={d} onChange={(v) => setDates((s) => s.map((x, k) => (k === i ? v : x)))} />)}
          </div>
        </div>}
        <TextArea label="Observações" value={note} onChange={setNote} />
      </div>
      {confirmEl}
    </Modal>
  );
}
