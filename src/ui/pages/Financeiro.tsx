import { useMemo, useState } from 'react';
import { useStore } from '../store';
import { navigate } from '../App';
import type { FinTitle, PaymentTerms, ProductionOrder, Quote, Sale } from '../../domain/types';
import { accountBalance, cancelTitle, cashBalance, cashFlowByMonth, cashNeed, createManualTitle, expensesByCategory, investedCapital, openTotals, reverseSettlement, settleTitle, titleOpen, titlePaid, updateTitle } from '../../domain/finance';
import { finishedGoodBalance } from '../../domain/production';
import { breakEven, cancelSale, managementResult, orderPaymentSplit, receiveOrderDownPayment, receiveSaleDownPayment, registerSale, resolveSaleCost, resultByProject, saleEconomics, saleEditBlock, salePaymentSplit, saleStatus, updateSale } from '../../domain/sales';
import { channelRates } from '../../domain/pricing';
import { itemState, latestVersion, quoteItem, quoteItemAt, quoteItems, setItemStatus } from '../../domain/quotes';
import { kitUnitCost } from '../../domain/deliveryKits';
import { addDays, fmtDate, todayISO } from '../../domain/core';
import { D, Decimal, ZERO, cents, fmtBRL, fmtPct, parseBR, sum } from '../../domain/money';
import { orderReceivable, pendingAllocationReceivables, pendingApprovalReceivables, pendingOrderReceivables, provisionOrderReceivables, saleFreightDefault } from '../../domain/orderReceivables';
/** Frete para o campo do formulário (vazio = sem frete). */
const brFreight = (d: Decimal) => (d.isZero() ? '' : d.toFixed(2).replace('.', ','));
import { Projecao } from './Projecao';
import { Alert, Badge, Check, Combobox, DataTable, DateField, Empty, Field, Kpi, Modal, NumField, PageHead, SelectField, Tabs, TextArea, TextField, dec, num, useConfirm, useForm, type Tone } from '../components/ui';
import { NATURE_LABEL } from './Configuracoes';
import { Extrato, ExtratoTotal, Fechamento } from './RelatoriosFinanceiros';
import { purgeResult } from '../../domain/purges';

type Tab = 'painel' | 'extrato' | 'total' | 'fechamento' | 'projecao' | 'titulos' | 'vendas' | 'resultado';

const monthRange = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${ym}-01`, to: `${ym}-${String(last).padStart(2, '0')}` };
};
const monthLabel = (ym: string) => { const [y, m] = ym.split('-'); return `${m}/${y}`; };

export function Financeiro({ param }: { param?: string }) {
  const { db } = useStore();
  const tab = (param as Tab) || 'painel';
  const [manual, setManual] = useState(false);
  const [selling, setSelling] = useState(false);
  const today = todayISO();
  const overdue = db.titles.filter((t) => t.status === 'aberto' && t.dueDate < today).length;
  return (
    <>
      <PageHead eyebrow="Módulo 3" title="Financeiro" text="Fluxo de caixa, resultado gerencial e investimentos — visões separadas, sem tratar todo recebimento como lucro."
        actions={<><button className="btn secondary" onClick={() => setManual(true)}>Novo lançamento</button><button className="btn primary" onClick={() => setSelling(true)}>Registrar venda</button></>} />
      {db.accounts.length === 0 && <div style={{ marginBottom: 16 }}><Alert tone="warning" title="Nenhuma conta financeira">Cadastre ao menos uma conta em <a href="#/config/contas">Configurações → Contas financeiras</a> para registrar pagamentos e recebimentos.</Alert></div>}
      <Tabs<Tab> value={tab} onChange={(t) => navigate(`financeiro/${t}`)} tabs={[
        { id: 'painel', label: 'Painel' }, { id: 'extrato', label: 'Extrato' }, { id: 'total', label: 'Extrato total' }, { id: 'fechamento', label: 'Fechamento mensal' }, { id: 'projecao', label: 'Projeção' },
        { id: 'titulos', label: 'Contas a pagar e receber', count: overdue || undefined },
        { id: 'vendas', label: 'Vendas', count: db.sales.length }, { id: 'resultado', label: 'Resultado por produto' },
      ]} />
      {tab === 'painel' && <Painel />}
      {tab === 'extrato' && <Extrato />}
      {tab === 'total' && <ExtratoTotal />}
      {tab === 'fechamento' && <Fechamento />}
      {tab === 'projecao' && <Projecao />}
      {tab === 'titulos' && <Titulos />}
      {tab === 'vendas' && <SalesList onNew={() => setSelling(true)} />}
      {tab === 'resultado' && <Resultado />}
      {manual && <ManualForm onClose={() => setManual(false)} />}
      {selling && <SaleForm onClose={() => setSelling(false)} />}
    </>
  );
}

/* ---------------- Painel ---------------- */
function Painel() {
  const { db } = useStore();
  const today = todayISO();
  const [ym, setYm] = useState(today.slice(0, 7));
  const { from, to } = monthRange(ym);
  const res = managementResult(db, from, to);
  const purge = purgeResult(db, from, to);
  // Purga gerada no período (desperdício já incluído no custo das peças dos pedidos).
  const purgeWaste = cents(sum(db.purgeMoves.filter((m) => m.kind === 'producao' && m.date >= from && m.date <= to).map((m) => D(m.costPerG).times(m.g))));
  const open = openTotals(db, today);
  const need = cashNeed(db, today, 30);
  const inv = investedCapital(db);
  const fixedMonthly = db.overheads.reduce((a, o) => a.plus(D(o.monthlyAmount)), ZERO);
  const be = fixedMonthly.gt(0) ? breakEven(fixedMonthly, res.contributionPct) : null;
  const flowFrom = monthRange(addDays(`${ym}-01`, -150).slice(0, 7)).from;
  const flow = cashFlowByMonth(db, flowFrom, to);
  const expenses = expensesByCategory(db, from, to);
  const resTone: Tone = res.status === 'realizado' ? 'success' : res.status === 'estimado' ? 'warning' : 'error';
  return (
    <div className="stack">
      <div className="row"><label className="muted">Período de competência:</label><input type="month" value={ym} onChange={(e) => e.target.value && setYm(e.target.value)} style={{ height: 'var(--control-h)', border: '1px solid var(--n-300)', borderRadius: 'var(--r-control)', padding: '0 14px', font: 'inherit', background: '#fff' }} /></div>
      <div className="kpis">
        <Kpi accent label="Saldo de caixa (hoje)" value={fmtBRL(cashBalance(db))} hint={`${db.accounts.length} conta(s)`} />
        <Kpi label="A receber" value={fmtBRL(open.receivable)} hint={open.overdueIn.gt(0) ? <span style={{ color: 'var(--error)' }}>{fmtBRL(open.overdueIn)} vencido</span> : 'nada vencido'} />
        <Kpi label="A pagar" value={fmtBRL(open.payable)} hint={open.overdueOut.gt(0) ? <span style={{ color: 'var(--error)' }}>{fmtBRL(open.overdueOut)} vencido</span> : 'nada vencido'} />
        <Kpi label="Caixa projetado em 30 dias" value={<span style={{ color: need.projected.isNegative() ? 'var(--error)' : undefined }}>{fmtBRL(need.projected)}</span>} hint={`+${fmtBRL(need.inflow)} / −${fmtBRL(need.outflow)}`} />
      </div>
      <div className="grid g2">
        <div className="card">
          <div className="card-head"><h2>Resultado gerencial · {monthLabel(ym)}</h2><Badge tone={resTone}>{res.status === 'parcial' ? 'parcialmente apurado' : res.status}</Badge></div>
          <div className="card-body">
            {res.salesCount === 0 && res.fixed.isZero() ? <p className="muted">Sem vendas ou despesas fixas lançadas neste período.</p> : (
              <dl className="dl">
                <dt>Receita de vendas ({res.salesCount})</dt><dd className="right">{fmtBRL(res.revenue)}</dd>
                <dt>Tributos e taxas de venda</dt><dd className="right">− {fmtBRL(res.fees)}</dd>
                <dt>Frete (cobrado − pago)</dt><dd className="right">{fmtBRL(res.freightNet)}</dd>
                <dt>Custo dos produtos vendidos</dt><dd className="right">− {fmtBRL(res.cogs)}</dd>
                <dt><b>Margem de contribuição</b></dt><dd className="right"><b>{fmtBRL(res.contribution)}</b> ({fmtPct(res.contributionPct)})</dd>
                <dt>Despesas fixas (competência)</dt><dd className="right">− {fmtBRL(res.fixed)}</dd>
                {(res.otherIn.gt(0) || res.otherOut.gt(0)) && <><dt>Outras receitas/despesas</dt><dd className="right">{fmtBRL(res.otherIn.minus(res.otherOut))}</dd></>}
                <dt><b>Resultado operacional</b></dt><dd className="right" style={{ color: res.operating.isNegative() ? 'var(--error)' : undefined }}><b>{fmtBRL(res.operating)}</b></dd>
              </dl>
            )}
            {(purge.sales.length > 0 || purgeWaste.gt(0)) && <dl className="dl" style={{ marginTop: 10 }}>
              {purgeWaste.gt(0) && <><dt className="small">Purga gerada na produção (desperdício, já no custo dos produtos)</dt><dd className="right small">{fmtBRL(purgeWaste)}</dd></>}
              {purge.sales.length > 0 && <><dt className="small">Das vendas: peças de purga ({purge.soldQty}) · resultado</dt><dd className="right small">{fmtBRL(purge.revenue)} · <b>{fmtBRL(purge.result)}</b></dd></>}
            </dl>}
            {res.pendingCost > 0 && <p className="small" style={{ color: 'var(--error)', marginTop: 8 }}>{res.pendingCost} venda(s) sem custo de fabricação: resultado superestimado.</p>}
            {res.estimatedCost > 0 && <p className="small muted" style={{ marginTop: 4 }}>{res.estimatedCost} venda(s) com custo estimado (orçamento, ou OP sem mão de obra real apurada).</p>}
            <p className="small muted" style={{ marginTop: 8 }}>Compras de insumos (estoque) e de equipamentos (investimento) não são despesas do período: o material vira custo quando vendido; a impressora, via depreciação no custo das peças.</p>
          </div>
        </div>
        <div className="card">
          <div className="card-head"><h2>Sustentação da estrutura</h2></div>
          <div className="card-body stack">
            <dl className="dl">
              <dt>Despesas indiretas mensais previstas</dt><dd className="right">{fmtBRL(fixedMonthly)}</dd>
              <dt>Margem de contribuição média ({monthLabel(ym)})</dt><dd className="right">{fmtPct(res.contributionPct)}</dd>
              <dt><b>Receita mensal necessária (ponto de equilíbrio)</b></dt><dd className="right"><b>{be ? fmtBRL(be) : '—'}</b></dd>
              <dt>Investido em equipamentos/ativos</dt><dd className="right">{fmtBRL(inv.assets)}</dd>
              <dt>Aportes de capital</dt><dd className="right">{fmtBRL(inv.contributions)}</dd>
            </dl>
            {!be && <p className="small muted">O ponto de equilíbrio exige vendas no período (para a margem média) e despesas indiretas cadastradas.</p>}
          </div>
        </div>
      </div>
      <div className="grid g2">
        <div className="card">
          <div className="card-head"><h2>Fluxo de caixa realizado</h2><span className="muted small">últimos meses</span></div>
          {flow.length === 0 ? <div className="card-body muted">Nenhum pagamento ou recebimento registrado.</div> : (
            <table className="tbl"><thead><tr><th>Mês</th><th className="num">Entradas</th><th className="num">Saídas</th><th className="num">Saldo do mês</th></tr></thead><tbody>
              {flow.map((r) => <tr key={r.month}><td>{monthLabel(r.month)}</td><td className="num">{fmtBRL(r.in)}</td><td className="num">{fmtBRL(r.out)}</td><td className="num" style={{ color: r.net.isNegative() ? 'var(--error)' : undefined }}>{fmtBRL(r.net)}</td></tr>)}
            </tbody></table>)}
        </div>
        <div className="card">
          <div className="card-head"><h2>Despesas por categoria · {monthLabel(ym)}</h2></div>
          {expenses.length === 0 ? <div className="card-body muted">Nenhuma despesa no período.</div> : (
            <div className="card-body stack" style={{ gap: 10 }}>
              {expenses.map((e) => { const max = expenses[0].amount; return (
                <div key={e.category.id}><div className="row" style={{ justifyContent: 'space-between' }}><span>{e.category.name}</span><b className="num">{fmtBRL(e.amount)}</b></div>
                  <div className="bar"><i style={{ width: `${max.isZero() ? 0 : e.amount.div(max).times(100).toNumber()}%` }} /></div></div>); })}
            </div>)}
        </div>
      </div>
      <div className="card">
        <div className="card-head"><h2>Contas</h2></div>
        <table className="tbl"><tbody>{db.accounts.map((a) => <tr key={a.id}><td>{a.name}</td><td className="num"><b>{fmtBRL(accountBalance(db, a.id))}</b></td></tr>)}</tbody></table>
      </div>
    </div>
  );
}

/* ---------------- Títulos ---------------- */
function Titulos() {
  const { db, run } = useStore();
  const pendingOrders = pendingOrderReceivables(db);
  const pendingCount = pendingOrders.length + pendingAllocationReceivables(db) + pendingApprovalReceivables(db);
  const today = todayISO();
  const [dir, setDir] = useState<'' | 'in' | 'out'>('');
  const [status, setStatus] = useState('aberto');
  const [sel, setSel] = useState<FinTitle | null>(null);
  const rows = db.titles.filter((t) => (!dir || t.direction === dir) && (!status || t.status === status));
  const total = rows.reduce((a, t) => a.plus(titleOpen(t).times(t.direction === 'in' ? 1 : -1)), ZERO);
  return (
    <div className="stack">
    {pendingCount > 0 && <Alert tone="info" title={`${pendingCount} pedido(s) ainda fora de Contas a receber`}>
      {pendingOrders.map((o) => o.number).join(', ')}.{' '}
      <button type="button" className="link-btn" onClick={() => run((d) => provisionOrderReceivables(d), 'Pedidos levados para Contas a receber.')}>Levar para Contas a receber</button>
    </Alert>}
    <div className="card">
      <DataTable rows={rows} rowKey={(t) => t.id} onRowClick={setSel} initialSort={{ key: 'v', dir: 1 }}
        search={(t) => `${t.description} ${db.parties.find((p) => p.id === t.partyId)?.name ?? ''}`}
        toolbar={<>
          <Combobox compact ariaLabel="Tipo de título" value={dir} onChange={(v) => setDir(v as typeof dir)} placeholder="Pagar e receber" options={[{ value: 'out', label: 'A pagar' }, { value: 'in', label: 'A receber' }]} />
          <Combobox compact ariaLabel="Situação do título" value={status} onChange={setStatus} placeholder="Todas as situações" options={[{ value: 'aberto', label: 'Em aberto' }, { value: 'liquidado', label: 'Liquidados' }, { value: 'cancelado', label: 'Cancelados' }]} />
        </>}
        empty={<Empty title="Nenhum título neste filtro" text="Compras a prazo, vendas e lançamentos manuais geram títulos automaticamente." />}
        columns={[
          { key: 'v', header: 'Vencimento', render: (t) => <span className="nowrap">{fmtDate(t.dueDate)} {t.status === 'aberto' && t.dueDate < today && <Badge tone="error">vencido</Badge>}</span>, sort: (t) => t.dueDate },
          { key: 'k', header: 'Tipo', render: (t) => t.direction === 'in' ? <><Badge tone="success">receber</Badge>{t.origin.kind === 'pedido' && <div className="muted small">pedido em produção</div>}</> : <Badge tone="warning">pagar</Badge> },
          { key: 'd', header: 'Descrição', render: (t) => <><b>{t.description}</b><div className="muted small">{db.finCategories.find((c) => c.id === t.categoryId)?.name}</div></>, sort: (t) => t.description },
          { key: 'a', header: 'Valor', num: true, render: (t) => fmtBRL(t.amount), sort: (t) => D(t.amount).toNumber() },
          { key: 'o', header: 'Em aberto', num: true, render: (t) => fmtBRL(titleOpen(t)) },
          { key: 's', header: 'Situação', render: (t) => <Badge tone={t.status === 'liquidado' ? 'success' : t.status === 'cancelado' ? 'neutral' : 'info'}>{t.status}</Badge> },
        ]}
        footer={rows.length ? <tr><td colSpan={4}>Saldo em aberto do filtro (receber − pagar)</td><td className="num">{fmtBRL(total)}</td><td /></tr> : undefined} />
      {sel && <TitleModal title={sel} onClose={() => setSel(null)} />}
    </div>
    </div>
  );
}

export function TitleModal({ title, onClose }: { title: FinTitle; onClose: () => void }) {
  const { db, run } = useStore();
  const [confirm, confirmEl] = useConfirm();
  const t = db.titles.find((x) => x.id === title.id)!;
  const open = titleOpen(t);
  const [f, set] = useForm({ date: todayISO(), amount: open.toFixed(2).replace('.', ','), accountId: db.accounts.find((a) => a.active)?.id ?? '', method: t.method ?? '' });
  const verb = t.direction === 'in' ? 'recebimento' : 'pagamento';
  const settle = () => run((d) => settleTitle(d, { titleId: t.id, date: f.date, amount: dec(f.amount) ?? '0', accountId: f.accountId, method: f.method }), `${verb[0].toUpperCase() + verb.slice(1)} registrado.`);
  const reverse = async (sid: string) => {
    const reason = await confirm({ title: `Estornar ${verb}?`, danger: true, confirmLabel: 'Estornar', reasonLabel: 'Motivo do estorno', text: 'O valor volta a ficar em aberto. O registro original é mantido no histórico.' });
    if (reason) run((d) => reverseSettlement(d, t.id, sid, reason), 'Estorno registrado.');
  };
  const cancel = async () => {
    const reason = await confirm({ title: 'Cancelar título?', danger: true, confirmLabel: 'Cancelar título', reasonLabel: 'Motivo', text: t.origin.kind !== 'manual' ? `Este título foi gerado por uma ${t.origin.kind}. Prefira cancelar a ${t.origin.kind} de origem para manter estoque e financeiro consistentes.` : 'O título deixará de compor saldos e resultados.' });
    if (reason) run((d) => cancelTitle(d, t.id, reason), 'Título cancelado.');
  };
  // v1.32: conta de peça aprovada que na verdade foi produzida para o estoque (não é venda).
  const approvalQuote = t.origin.kind === 'aprovacao' && t.status !== 'cancelado' ? db.quotes.find((q) => quoteItems(q).some((it) => it.itemId === t.origin.id)) : undefined;
  const toStock = async () => {
    if (!approvalQuote) return;
    const ok = await confirm({ title: 'É peça produzida para estoque?', confirmLabel: 'Sim, é para estoque',
      text: `A peça de ${approvalQuote.number} deixa de ser venda: a conta a receber sai e a peça fica como “Produzida para estoque (sem venda)” no orçamento. Se o cliente já pagou algo, estorne antes.` });
    if (ok === null) return;
    const r = await run((d) => setItemStatus(d, approvalQuote.id, t.origin.id!, 'estoque'), 'Peça marcada como estoque: a conta a receber saiu.');
    if (r.ok) onClose();
  };
  const cat = db.finCategories.find((c) => c.id === t.categoryId);
  const [editing, setEditing] = useState(false);
  const coreEditable = t.origin.kind === 'manual' && titlePaid(t).isZero();
  const [e, setE] = useForm(() => ({ description: t.description, dueDate: t.dueDate, partyId: t.partyId ?? '', notes: t.notes ?? '', amount: t.amount.replace('.', ','), competenceDate: t.competenceDate, categoryId: t.categoryId }));
  const saveEdit = () => run((d) => updateTitle(d, t.id, { description: e.description, dueDate: e.dueDate, partyId: e.partyId || undefined, notes: e.notes || undefined,
    ...(coreEditable ? { amount: dec(e.amount) ?? '0', competenceDate: e.competenceDate, categoryId: e.categoryId } : {}) }), 'Título corrigido.').then((r) => r.ok && setEditing(false));
  return (
    <Modal wide title={t.description} subtitle={`${t.direction === 'in' ? 'Conta a receber' : 'Conta a pagar'} · ${cat?.name} (${cat ? NATURE_LABEL[cat.nature] : ''})`} onClose={onClose}
      footer={<><button className="btn ghost" onClick={onClose}>Fechar</button>{t.status !== 'cancelado' && titlePaid(t).isZero() && t.origin.kind !== 'pedido' && t.origin.kind !== 'separacao' && t.origin.kind !== 'aprovacao' && <button className="btn danger" onClick={cancel}>Cancelar título</button>}
        {approvalQuote && <button className="btn secondary" onClick={toStock}>É peça para estoque</button>}
        {t.status !== 'cancelado' && !editing && <button className="btn secondary" onClick={() => setEditing(true)}>Editar</button>}</>}>
      <div className="stack">
        {t.status === 'cancelado' && <Alert tone="error" title="Cancelado">{t.cancelReason}</Alert>}
        {t.origin.kind === 'pedido' && t.status !== 'cancelado' && <Alert tone="info" title="Pedido em produção">Conta prevista para a data de entrega. O cliente pode pagar antes, tudo ou parte (sinal). Na entrega, ao registrar a venda, o que já foi pago entra como recebido e só o restante fica a receber.</Alert>}
        {editing && <div className="card"><div className="card-body stack">
          <h3 style={{ margin: 0 }}>Corrigir título</h3>
          <div className="grid g3">
            <TextField label="Descrição" required value={e.description} onChange={setE('description')} />
            <DateField label="Vencimento" value={e.dueDate} onChange={setE('dueDate')} />
            <SelectField label={t.direction === 'in' ? 'Cliente' : 'Fornecedor'} value={e.partyId} onChange={setE('partyId')} placeholder="—" options={db.parties.map((p) => ({ value: p.id, label: p.name }))} />
            {coreEditable && <>
              <NumField label="Valor" suffix="R$" value={e.amount} onChange={setE('amount')} />
              <DateField label="Competência" value={e.competenceDate} onChange={setE('competenceDate')} />
              <SelectField label="Categoria" value={e.categoryId} onChange={setE('categoryId')} options={db.finCategories.filter((c) => c.direction === t.direction && (!c.system || c.id === t.categoryId)).map((c) => ({ value: c.id, label: c.name }))} />
            </>}
          </div>
          <TextArea label="Observações" value={e.notes} onChange={setE('notes')} />
          {!coreEditable && <p className="small muted" style={{ margin: 0 }}>{t.origin.kind === 'manual' ? 'Valor, competência e categoria: estorne o pagamento antes de alterar.' : `Valor e datas vêm da ${t.origin.kind}: edite a ${t.origin.kind} de origem para mudar.`}</p>}
          <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn ghost" onClick={() => setEditing(false)}>Descartar</button><button className="btn primary" onClick={saveEdit}>Salvar correção</button></div>
        </div></div>}
        <dl className="dl">
          <dt>Valor</dt><dd>{fmtBRL(t.amount)}</dd><dt>Competência</dt><dd>{fmtDate(t.competenceDate)}</dd><dt>Vencimento</dt><dd>{fmtDate(t.dueDate)}</dd>
          <dt>Pago/recebido</dt><dd>{fmtBRL(titlePaid(t))}</dd><dt>Em aberto</dt><dd><b>{fmtBRL(open)}</b></dd>
          {t.partyId && <><dt>{t.direction === 'in' ? 'Cliente' : 'Fornecedor'}</dt><dd>{db.parties.find((p) => p.id === t.partyId)?.name}</dd></>}
          <dt>Origem</dt><dd>{t.origin.kind === 'compra' ? `Compra ${db.purchases.find((p) => p.id === t.origin.id)?.number}` : t.origin.kind === 'venda' ? `Venda ${db.sales.find((s) => s.id === t.origin.id)?.number}${t.advance ? ' (pago antes da entrega)' : ''}` : t.origin.kind === 'pedido' ? `Pedido ${db.orders.find((o) => o.id === t.origin.id)?.number ?? ''} (em produção; vira venda na entrega)` : t.origin.kind === 'separacao' ? 'Peças do estoque separadas para o pedido (vira venda na entrega)' : t.origin.kind === 'aprovacao' ? 'Peça aprovada pelo cliente (ao enviar para produção, passa para o pedido)' : 'Lançamento manual'}</dd>
        </dl>
        {t.settlements.length > 0 && <div className="card"><table className="tbl"><thead><tr><th>Data</th><th>Conta</th><th className="num">Valor</th><th /></tr></thead><tbody>
          {t.settlements.map((s) => <tr key={s.id} className={s.reversed ? 'muted' : ''}><td>{fmtDate(s.date)}</td><td>{db.accounts.find((a) => a.id === s.accountId)?.name} {s.method && <span className="muted small">· {s.method}</span>}</td>
            <td className="num">{s.reversed ? <s>{fmtBRL(s.amount)}</s> : fmtBRL(s.amount)}</td>
            <td className="right">{s.reversed ? <span className="small">estornado: {s.reversed.reason}</span> : <button className="btn ghost sm" onClick={() => reverse(s.id)}>Estornar</button>}</td></tr>)}
        </tbody></table></div>}
        {t.status === 'aberto' && (
          <div className="card"><div className="card-body">
            <h3 style={{ marginBottom: 10 }}>Registrar {verb}</h3>
            <div className="grid g4" style={{ alignItems: 'end' }}>
              <DateField label="Data" value={f.date} onChange={set('date')} />
              <NumField label="Valor" suffix="R$" value={f.amount} onChange={set('amount')} hint="Pode ser parcial" />
              <SelectField label="Conta" value={f.accountId} onChange={set('accountId')} placeholder="— selecione —" options={db.accounts.filter((a) => a.active).map((a) => ({ value: a.id, label: a.name }))} />
              <button className="btn primary" onClick={settle}>Confirmar {verb}</button>
            </div>
            <p className="small muted" style={{ marginTop: 8 }}>A liquidação baixa o saldo deste título; não cria nova despesa ou receita.</p>
          </div></div>
        )}
      </div>
      {confirmEl}
    </Modal>
  );
}

/* ---------------- Condições de pagamento (compartilhado) ---------------- */
/**
 * Condição de pagamento/recebimento. v1.30: na VENDA o padrão é "a receber" (vencimento na data da venda):
 * "à vista" lança o dinheiro como recebido no extrato e só acontece se o usuário escolher — com aviso do valor.
 */
function useTerms(defaultDate: string, initial?: PaymentTerms, opts: { defaultMode?: PaymentTerms['mode']; dueSameDay?: boolean } = {}) {
  const { db } = useStore();
  const [p, set] = useForm(() => ({ mode: (initial?.mode ?? opts.defaultMode ?? 'avista') as PaymentTerms['mode'], accountId: initial?.accountId ?? db.accounts.find((a) => a.active)?.id ?? '', method: initial?.method ?? 'PIX',
    installments: String(initial?.installments ?? 1), firstDue: initial?.mode === 'aprazo' ? initial.firstDue : opts.dueSameDay ? defaultDate : addDays(defaultDate, 30), intervalDays: String(initial?.intervalDays ?? 30) }));
  const toTerms = (date: string): PaymentTerms => p.mode === 'avista'
    ? { mode: 'avista', accountId: p.accountId || undefined, method: p.method, installments: 1, firstDue: date, intervalDays: 30 }
    : { mode: 'aprazo', method: p.method, installments: num(p.installments) ?? 0, firstDue: p.firstDue < date ? date : p.firstDue, intervalDays: num(p.intervalDays) ?? 0 };
  const accountName = db.accounts.find((a) => a.id === p.accountId)?.name ?? 'a conta escolhida';
  const fields = (labelIn: boolean, amount?: Decimal | null) => (
    <div className="stack">
      <div className="grid g4">
        <SelectField label="Condição" value={p.mode} onChange={(v) => set('mode')(v as PaymentTerms['mode'])} options={labelIn
          ? [{ value: 'aprazo', label: 'A receber (o cliente ainda vai pagar)' }, { value: 'avista', label: 'À vista — o cliente JÁ PAGOU agora' }]
          : [{ value: 'avista', label: 'À vista (pago agora)' }, { value: 'aprazo', label: 'A prazo (conta a pagar)' }]} />
        <TextField label="Forma" value={p.method} onChange={set('method')} placeholder="PIX, cartão, boleto…" />
        {p.mode === 'avista' ? <SelectField label="Conta" value={p.accountId} onChange={set('accountId')} placeholder="— selecione —" options={db.accounts.filter((a) => a.active).map((a) => ({ value: a.id, label: a.name }))} />
          : <><NumField label="Parcelas" value={p.installments} onChange={set('installments')} /><DateField label={labelIn ? 'Vencimento (1ª parcela)' : '1º vencimento'} value={p.firstDue} onChange={set('firstDue')} /><NumField label="Intervalo" suffix="dias" value={p.intervalDays} onChange={set('intervalDays')} /></>}
      </div>
      {p.mode === 'avista' && <Alert tone="warning" title={labelIn ? 'Isto lança o dinheiro como RECEBIDO no extrato' : 'Isto lança a saída de dinheiro no extrato'}>
        {amount ? <b>{fmtBRL(amount)}</b> : 'O valor'} {labelIn ? 'entra' : 'sai'} hoje em <b>{accountName}</b>. Use só se o dinheiro {labelIn ? 'já entrou de fato' : 'já saiu de fato'}; senão, escolha {labelIn ? '“A receber”' : '“A prazo”'}.
      </Alert>}
    </div>
  );
  return { toTerms, fields, mode: p.mode };
}

function ManualForm({ onClose }: { onClose: () => void }) {
  const { db, run } = useStore();
  const [f, set] = useForm({ categoryId: db.finCategories.find((c) => c.nature === 'despesa_fixa')?.id ?? '', description: '', amount: '', date: todayISO(), partyId: '', notes: '' });
  const terms = useTerms(f.date);
  const cat = db.finCategories.find((c) => c.id === f.categoryId);
  const submit = () => run((d) => createManualTitle(d, { categoryId: f.categoryId, description: f.description, amount: dec(f.amount) ?? '0', competenceDate: f.date, partyId: f.partyId || undefined, terms: terms.toTerms(f.date), notes: f.notes }),
    'Lançamento registrado.').then((r) => r.ok && onClose());
  return (
    <Modal wide title="Novo lançamento financeiro" subtitle="Despesas, receitas avulsas, investimentos e aportes. Compras de insumos e vendas têm telas próprias integradas." onClose={onClose}
      footer={<><button className="btn ghost" onClick={onClose}>Cancelar</button><button className="btn primary" onClick={submit}>Lançar</button></>}>
      <div className="stack">
        <div className="grid g3">
          <SelectField label="Categoria" required value={f.categoryId} onChange={set('categoryId')} options={db.finCategories.filter((c) => !c.system).map((c) => ({ value: c.id, label: `${c.direction === 'in' ? '↓' : '↑'} ${c.name}` }))} hint={cat ? NATURE_LABEL[cat.nature] : undefined} />
          <TextField label="Descrição" required value={f.description} onChange={set('description')} />
          <NumField label="Valor total" suffix="R$" required value={f.amount} onChange={set('amount')} />
          <DateField label="Data de competência" value={f.date} onChange={set('date')} hint="Quando a despesa/receita ocorreu" />
          <SelectField label="Fornecedor / cliente" value={f.partyId} onChange={set('partyId')} placeholder="—" options={db.parties.map((p) => ({ value: p.id, label: p.name }))} />
        </div>
        {cat?.nature === 'investimento' && <Alert tone="info">Investimento em ativo: não entra no resultado do período nem no custo de uma peça. Ele é recuperado pela depreciação por hora cadastrada na impressora.</Alert>}
        {terms.fields(cat?.direction === 'in')}
        <TextArea label="Observações" value={f.notes} onChange={set('notes')} />
      </div>
    </Modal>
  );
}

/* ---------------- Vendas ---------------- */
const SALE_STATUS: Record<'pago' | 'a_pagar' | 'cancelada', { label: string; tone: Tone }> = {
  pago: { label: 'Pago', tone: 'success' }, a_pagar: { label: 'A pagar', tone: 'warning' }, cancelada: { label: 'Cancelada', tone: 'neutral' },
};

/** Lista de vendas com situação do pagamento (usada no módulo Vendas e no Financeiro). */
export function SalesList({ onNew }: { onNew: () => void }) {
  const { db, run } = useStore();
  const [confirm, confirmEl] = useConfirm();
  const [editing, setEditing] = useState<Sale | null>(null);
  const [receiving, setReceiving] = useState<FinTitle | null>(null);
  const [downPayment, setDownPayment] = useState<Sale | null>(null);
  const [status, setStatus] = useState('');
  const [ym, setYm] = useState('');
  const today = todayISO();
  const customer = (id?: string) => db.parties.find((p) => p.id === id)?.name ?? '';
  const rows = [...db.sales].reverse().map((s) => ({ s, st: saleStatus(db, s, today) }))
    .filter((r) => (!status || r.st.status === status) && (!ym || r.s.date.startsWith(ym)));
  const active = rows.filter((r) => r.st.status !== 'cancelada');
  const cancel = async (s: Sale) => {
    const reason = await confirm({ title: `Cancelar venda ${s.number}?`, danger: true, confirmLabel: 'Cancelar venda', reasonLabel: 'Motivo', text: 'Os títulos gerados serão cancelados. Recebimentos devem ser estornados antes. A peça volta para “Produzidas” no quadro de produção.' });
    if (reason) run((d) => cancelSale(d, s.id, reason), 'Venda cancelada.');
  };
  const receive = (titleIds: string[]) => { const t = db.titles.find((x) => x.id === titleIds[0]); if (t) setReceiving(t); };
  return (
    <div className="stack">
      <div className="kpis">
        <Kpi label="Vendido" value={fmtBRL(sum(active.map((r) => r.st.total)))} hint={`${active.length} venda(s)${ym ? ` em ${monthLabel(ym)}` : ''}`} accent />
        <Kpi label="Recebido (pago)" value={fmtBRL(sum(active.map((r) => r.st.received)))} />
        <Kpi label="A receber (a pagar pelo cliente)" value={fmtBRL(sum(active.map((r) => r.st.open)))}
          hint={active.some((r) => r.st.overdue) ? <span style={{ color: 'var(--error)' }}>{active.filter((r) => r.st.overdue).length} em atraso</span> : 'nada em atraso'} />
      </div>
      <div className="card">
        <DataTable rows={rows} rowKey={(r) => r.s.id} onRowClick={(r) => { if (r.s.status === 'ativa') setEditing(r.s); }}
          search={(r) => `${r.s.number} ${r.s.description} ${customer(r.s.customerId)}`}
          toolbar={<>
            <Combobox compact ariaLabel="Situação do pagamento" value={status} onChange={setStatus} placeholder="Todas as situações" options={[{ value: 'pago', label: 'Pago' }, { value: 'a_pagar', label: 'A pagar' }, { value: 'cancelada', label: 'Canceladas' }]} />
            <input type="month" aria-label="Mês da venda" value={ym} onChange={(e) => setYm(e.target.value)} className="month-input" />
          </>}
          empty={<Empty title="Nenhuma venda neste filtro" text="As vendas entram aqui quando a peça é entregue (quadro de produção → Produzidas → Peça entregue) ou pelo botão Registrar venda." action={<button className="btn primary" onClick={onNew}>Registrar venda</button>} />}
          columns={[
            { key: 'n', header: 'Venda', render: (r) => <span className="mono">{r.s.number}</span>, sort: (r) => r.s.number },
            { key: 'd', header: 'Data', render: (r) => fmtDate(r.s.date), sort: (r) => r.s.date },
            { key: 'p', header: 'Peça / cliente', render: (r) => <><b>{r.s.description}</b><div className="muted small">{r.s.qty} un · {customer(r.s.customerId) || 'sem cliente'} · {db.channels.find((c) => c.id === r.s.channelId)?.name ?? 'sem canal'}</div></> },
            { key: 't', header: 'Valor', num: true, render: (r) => fmtBRL(r.st.total), sort: (r) => r.st.total.toNumber() },
            { key: 'st', header: 'Pagamento', render: (r) => <><Badge tone={r.st.overdue ? 'error' : SALE_STATUS[r.st.status].tone}>{r.st.overdue ? 'A pagar · atrasado' : SALE_STATUS[r.st.status].label}</Badge>
              {r.st.status === 'a_pagar' && <div className="muted small">{fmtBRL(r.st.open)}{r.st.nextDue ? ` · vence ${fmtDate(r.st.nextDue)}` : ''}</div>}
              {r.st.status === 'a_pagar' && r.st.received.gt(0) && <div className="muted small">recebido {fmtPctNum(salePaymentSplit(db, r.s).receivedPct)}</div>}</>, sort: (r) => r.st.status },
            { key: 'm', header: 'Lucro', num: true, render: (r) => { const e = saleEconomics(r.s); return e.contribution ? <span style={{ color: e.contribution.isNegative() ? 'var(--error)' : undefined }}>{fmtBRL(e.contribution)} <span className="muted small">({fmtPct(e.revenue.isZero() ? null : e.contribution.div(e.revenue))})</span></span> : <Badge tone="error">custo pendente</Badge>; } },
            { key: 'a', header: '', render: (r) => r.s.status === 'cancelada' ? null : <span className="row" style={{ gap: 4, flexWrap: 'nowrap', justifyContent: 'flex-end' }}>
              {r.st.status === 'a_pagar' && <button className="btn secondary sm" title="Registrar o recebimento de um % da venda (rateado por peça)" onClick={(e) => { e.stopPropagation(); setDownPayment(r.s); }}>Sinal</button>}
              {r.st.status === 'a_pagar' && <button className="btn secondary sm" onClick={(e) => { e.stopPropagation(); receive(r.st.titleIds); }}>Receber</button>}
              <button className="btn ghost sm" onClick={(e) => { e.stopPropagation(); setEditing(r.s); }}>Editar</button>
              <button className="btn ghost sm" onClick={(e) => { e.stopPropagation(); cancel(r.s); }}>Cancelar</button></span> },
          ]} />
      </div>
      {editing && <SaleForm sale={editing} onClose={() => setEditing(null)} />}
      {receiving && <TitleModal title={receiving} onClose={() => setReceiving(null)} />}
      {downPayment && <DownPaymentModal sale={downPayment} onClose={() => setDownPayment(null)} />}
      {confirmEl}
    </div>
  );
}

const fmtPctNum = (d: Decimal) => `${d.toDecimalPlaces(2).toString().replace('.', ',')}%`;
const fmtPiece = (d: Decimal) => (d.toDecimalPlaces(2).eq(d) ? fmtBRL(d) : `R$ ${d.toDecimalPlaces(3).toFixed(3).replace('.', ',')}`);

/** Sinal: o cliente pagou um % da venda (ou do pedido em produção). Rateado por peça; vira recebimento no financeiro e no extrato (v1.27/v1.28). */
function DownPaymentModal({ sale, order, onClose }: { sale?: Sale; order?: ProductionOrder; onClose: () => void }) {
  const { db, run } = useStore();
  const s = sale ? db.sales.find((x) => x.id === sale.id) ?? sale : undefined;
  const o = order ? db.orders.find((x) => x.id === order.id) ?? order : undefined;
  const os = o ? orderPaymentSplit(db, o) : null;
  const split = s ? { ...salePaymentSplit(db, s), qty: s.qty } : os ?? { qty: 1, total: ZERO, received: ZERO, open: ZERO, receivedPct: ZERO, openPct: ZERO, perPiece: { total: ZERO, received: ZERO, open: ZERO } };
  const qty = split.qty;
  const what = s ? 'venda' : 'pedido';
  const [f, set] = useForm({ pct: '50', date: todayISO(), accountId: db.accounts.find((a) => a.active)?.id ?? '', method: s?.payment.method ?? 'PIX' });
  const pct = num(f.pct) ?? 0;
  const amount = pct > 0 ? cents(split.total.times(pct).div(100)) : ZERO;
  const piece = amount.div(qty);
  const after = split.open.minus(amount);
  const tooMuch = amount.gt(split.open);
  const submit = () => run((d) => s
    ? receiveSaleDownPayment(d, { saleId: s.id, pct: String(pct), date: f.date, accountId: f.accountId, method: f.method })
    : receiveOrderDownPayment(d, { orderId: o!.id, pct: String(pct), date: f.date, accountId: f.accountId, method: f.method }),
    `Sinal de ${fmtBRL(amount)} recebido.`).then((r) => r.ok && onClose());
  return (
    <Modal title={s ? `Sinal da venda ${s.number}` : `Sinal do pedido ${o?.number ?? ''}`} subtitle={`${s?.description ?? o?.description ?? ''} · ${qty} peça(s) · ${fmtBRL(split.total)}`} onClose={onClose}
      footer={<><button className="btn ghost" onClick={onClose}>Cancelar</button><button className="btn primary" onClick={submit} disabled={!(amount.gt(0)) || tooMuch || !f.accountId}>Registrar sinal</button></>}>
      <div className="stack">
        {split.received.gt(0) && <Alert tone="info">Já recebido: {fmtBRL(split.received)} ({fmtPctNum(split.receivedPct)}). Falta receber {fmtBRL(split.open)} ({fmtPctNum(split.openPct)}).</Alert>}
        <div className="grid g2">
          <NumField label="Percentual recebido" suffix="%" required value={f.pct} onChange={set('pct')} hint={`do total d${what === 'venda' ? 'a venda' : 'o pedido'} (${fmtBRL(split.total)})`} />
          <DateField label="Data do recebimento" value={f.date} onChange={set('date')} />
          <SelectField label="Conta" required value={f.accountId} onChange={set('accountId')} placeholder="— selecione —" options={db.accounts.filter((a) => a.active).map((a) => ({ value: a.id, label: a.name }))} hint="Onde o dinheiro entrou (aparece no extrato)" />
          <TextField label="Forma" value={f.method} onChange={set('method')} placeholder="PIX, cartão, dinheiro…" />
        </div>
        <div className="card"><table className="tbl"><thead><tr><th></th><th className="num">Por peça</th><th className="num">{qty} peça(s)</th></tr></thead><tbody>
          <tr><td>Valor d{what === 'venda' ? 'a venda' : 'o pedido'}</td><td className="num">{fmtPiece(split.perPiece.total)}</td><td className="num">{fmtBRL(split.total)}</td></tr>
          {split.received.gt(0) && <tr><td>Já recebido</td><td className="num">{fmtPiece(split.perPiece.received)}</td><td className="num">{fmtBRL(split.received)}</td></tr>}
          <tr><td><b>Sinal agora ({fmtPctNum(D(pct))})</b></td><td className="num"><b>{fmtPiece(piece)}</b></td><td className="num"><b>{fmtBRL(amount)}</b></td></tr>
          <tr><td>Fica a receber</td><td className="num">{fmtPiece(Decimal.max(ZERO, after).div(qty))}</td><td className="num">{fmtBRL(Decimal.max(ZERO, after))}</td></tr>
        </tbody></table></div>
        {tooMuch && <Alert tone="error">O sinal é maior do que falta receber ({fmtPctNum(split.openPct)}).</Alert>}
        <p className="small muted" style={{ margin: 0 }}>O sinal é rateado entre as peças: {fmtPctNum(D(pct))} de cada peça fica recebido e o restante de cada uma continua a receber. Entra no financeiro como recebimento (no extrato da conta, na data informada).{o ? ' Na entrega, a venda aproveita o que já foi recebido e só o restante fica a receber.' : ''}</p>
      </div>
    </Modal>
  );
}

export function SaleForm({ onClose, preset, sale }: { onClose: () => void; preset?: { finishedGoodId?: string; orderId?: string; quoteId?: string; itemId?: string }; sale?: Sale }) {
  const { db, run } = useStore();
  // Kit de entrega do orçamento: sugerido na primeira venda do pedido (o kit vai uma vez por entrega).
  const kitDefault = (q: Quote) => {
    const k = latestVersion(q).deliveryKit;
    const already = db.sales.some((s) => s.status === 'ativa' && s.quoteId === q.id && s.deliveryKit);
    return k && !already && db.deliveryKits.some((x) => x.id === k.kitId) ? { kitId: k.kitId, kitQty: String(k.qty) } : { kitId: '', kitQty: '1' };
  };
  const [f, set, setF] = useForm(() => {
    const base = { date: todayISO(), description: '', projectId: '', customerId: '', quoteId: '', quoteItemId: '', orderId: '', finishedGoodId: '', qty: '1', unitPrice: '', discount: '', freightCharged: '', freightCost: '',
      channelId: db.channels.find((c) => c.active)?.id ?? '', feesWithheld: true, manualUnitCost: '', notes: '', kitId: '', kitQty: '1' };
    if (sale) {
      const br = (v: string) => (D(v).isZero() ? '' : v.replace('.', ','));
      return { ...base, date: sale.date, description: sale.description, projectId: sale.projectId ?? '', customerId: sale.customerId ?? '', quoteId: sale.quoteId ?? '', quoteItemId: sale.quoteItemId ?? '',
        orderId: sale.orderId ?? '', finishedGoodId: sale.finishedGoodId ?? '', qty: String(sale.qty), unitPrice: sale.unitPrice.replace('.', ','), discount: br(sale.discount),
        freightCharged: br(sale.freightCharged), freightCost: br(sale.freightCost), channelId: sale.channelId ?? '', feesWithheld: sale.feesWithheld, notes: sale.notes ?? '',
        manualUnitCost: !sale.quoteId && !sale.orderId && !sale.finishedGoodId && sale.unitCost ? sale.unitCost.replace('.', ',') : '' };
    }
    // Peça do estoque separada para um pedido aprovado
    const pq = db.quotes.find((x) => x.id === preset?.quoteId);
    if (pq) {
      const it = quoteItem(pq, preset?.itemId);
      return { ...base, quoteId: pq.id, quoteItemId: it.itemId, finishedGoodId: it.finishedGoodId ?? '', description: it.name, projectId: pq.projectId ?? '', customerId: pq.customerId ?? '',
        qty: String(it.input.quantity), unitPrice: it.summary.unitPrice ? it.summary.unitPrice.replace('.', ',') : '', channelId: it.input.channelId ?? base.channelId, ...kitDefault(pq), freightCharged: brFreight(saleFreightDefault(db, { quoteId: pq.id })) };
    }
    const fg = db.finishedGoods.find((x) => x.id === preset?.finishedGoodId);
    if (fg) return { ...base, finishedGoodId: fg.id, description: fg.description, projectId: fg.projectId ?? '', unitPrice: fg.suggestedPrice ? fg.suggestedPrice.replace('.', ',') : '' };
    const o = db.orders.find((x) => x.id === preset?.orderId);
    if (o) {
      const q = db.quotes.find((x) => x.id === o.quoteId);
      const it = q ? quoteItemAt(q, o.quoteVersion, o.quoteItemId) : undefined;
      const fg = o.finishedGoodId ? db.finishedGoods.find((g) => g.id === o.finishedGoodId) : undefined;
      // Preço: o do orçamento; produção para estoque: o sugerido da peça (ou da estimativa).
      const price = it?.summary.unitPrice ?? fg?.suggestedPrice ?? o.estimate?.summary.unitPrice ?? null;
      return { ...base, orderId: o.id, quoteId: q?.id ?? '', quoteItemId: it?.itemId ?? '', finishedGoodId: o.finishedGoodId ?? '', description: o.description, projectId: o.projectId ?? '', customerId: o.customerId ?? q?.customerId ?? '',
        qty: String(o.actual?.qtyApproved ?? o.qtyPlanned), unitPrice: price ? price.replace('.', ',') : '', channelId: it?.input.channelId ?? base.channelId, ...(q ? kitDefault(q) : {}), freightCharged: brFreight(saleFreightDefault(db, { quoteId: q?.id, orderId: o.id })) };
    }
    return base;
  });
  // v1.30: venda nova nasce "a receber" (vencimento na data da venda). "À vista" só se o usuário escolher.
  const terms = useTerms(f.date, sale?.payment, { defaultMode: 'aprazo', dueSameDay: true });
  const editBlock = sale ? saleEditBlock(db, sale) : null;
  const kitInput = f.kitId ? { kitId: f.kitId, qty: Math.max(1, Math.round(num(f.kitQty) ?? 1)) } : null;
  const kitModel = db.deliveryKits.find((k) => k.id === f.kitId);
  const kitEst = kitModel && kitInput ? kitUnitCost(db, kitModel).total.times(kitInput.qty) : null;
  const fgOptions = db.finishedGoods.map((g) => ({ g, available: finishedGoodBalance(db, g.id).available }))
    .filter((x) => x.available > 0 || x.g.id === f.finishedGoodId)
    .map(({ g, available }) => ({ value: g.id, label: `${g.code} · ${g.description} · ${available} disponível(is)` }));
  const pickFinished = (id: string) => {
    const g = db.finishedGoods.find((x) => x.id === id);
    setF((s) => g ? { ...s, finishedGoodId: id, orderId: '', quoteId: '', description: g.description, projectId: g.projectId ?? s.projectId,
      unitPrice: g.suggestedPrice ? g.suggestedPrice.replace('.', ',') : s.unitPrice } : { ...s, finishedGoodId: '' });
  };
  const pickQuote = (key: string) => {
    const [qid, iid] = key.split('|');
    const q = db.quotes.find((x) => x.id === qid);
    if (!q) { setF((s) => ({ ...s, quoteId: '', quoteItemId: '' })); return; }
    const it = quoteItem(q, iid);
    const order = db.orders.find((o) => o.quoteId === q.id && o.quoteItemId === it.itemId && o.status === 'concluida');
    setF((s) => ({ ...s, quoteId: q.id, quoteItemId: it.itemId, description: it.name, projectId: q.projectId ?? s.projectId, customerId: q.customerId ?? s.customerId,
      qty: String(order?.actual?.qtyApproved ?? it.input.quantity), unitPrice: it.summary.unitPrice ? it.summary.unitPrice.replace('.', ',') : s.unitPrice,
      channelId: it.input.channelId ?? s.channelId, orderId: order?.id ?? '', finishedGoodId: it.finishedGoodId ?? (order ? '' : s.finishedGoodId), ...kitDefault(q) }));
  };
  const quoteOptions = db.quotes.filter((q) => q.status !== 'recusado').flatMap((q) => quoteItems(q).filter((it) => itemState(db, q, it.itemId) !== 'recusado')
    .map((it) => ({ value: `${q.id}|${it.itemId}`, label: `${q.number} · ${it.name}` })));
  const preview = useMemo(() => {
    const qty = num(f.qty) ?? 0;
    const price = parseBR(f.unitPrice);
    if (!price || qty <= 0) return null;
    const gross = cents(price.times(qty).minus(parseBR(f.discount) ?? 0));
    const ch = channelRates(db.channels.find((c) => c.id === f.channelId) ?? null);
    const fees = ch ? cents(gross.times(ch.rates).plus(ch.fixedFee)) : ZERO;
    let cost: ReturnType<typeof resolveSaleCost> = { unitCost: null, status: 'pendente' };
    try { cost = resolveSaleCost(db, { finishedGoodId: f.finishedGoodId || undefined, orderId: f.orderId || undefined, quoteId: f.quoteId || undefined, quoteItemId: f.quoteItemId || undefined, manualUnitCost: dec(f.manualUnitCost), deliveryKit: kitInput }); } catch { /* ignora na prévia */ }
    const freightNet = (parseBR(f.freightCharged) ?? ZERO).minus(parseBR(f.freightCost) ?? ZERO);
    const receivable = gross.plus(parseBR(f.freightCharged) ?? 0).minus(f.feesWithheld ? fees : 0);
    const cogs = cost.unitCost ? cents(cost.unitCost.times(qty)).plus(kitEst ?? 0) : null;
    return { gross, fees, receivable, cost, contribution: cogs ? gross.minus(fees).plus(freightNet).minus(cogs) : null, cogs };
  }, [f, db]);
  const submit = () => run((d) => (sale ? updateSale(d, sale.id, {
    date: f.date, description: f.description, projectId: f.projectId || undefined, customerId: f.customerId || undefined, qty: num(f.qty) ?? 0, unitPrice: dec(f.unitPrice) ?? '0',
    discount: dec(f.discount) ?? '0', freightCharged: dec(f.freightCharged) ?? '0', freightCost: dec(f.freightCost) ?? '0', channelId: f.channelId || undefined, feesWithheld: f.feesWithheld,
    manualUnitCost: dec(f.manualUnitCost), payment: terms.toTerms(f.date), notes: f.notes,
  }) : registerSale(d, {
    date: f.date, description: f.description, projectId: f.projectId || undefined, customerId: f.customerId || undefined, quoteId: f.quoteId || undefined, quoteItemId: f.quoteItemId || undefined, orderId: f.orderId || undefined,
    finishedGoodId: f.finishedGoodId || undefined, qty: num(f.qty) ?? 0, unitPrice: dec(f.unitPrice) ?? '0', discount: dec(f.discount) ?? '0', freightCharged: dec(f.freightCharged) ?? '0', freightCost: dec(f.freightCost) ?? '0',
    channelId: f.channelId || undefined, feesWithheld: f.feesWithheld, manualUnitCost: dec(f.manualUnitCost), deliveryKit: kitInput, payment: terms.toTerms(f.date), notes: f.notes,
  })), sale ? 'Venda corrigida: encargos e financeiro refeitos.' : 'Venda registrada e financeiro atualizado.').then((r) => r.ok && onClose());
  const done = db.orders.filter((o) => o.status === 'concluida');
  // Pago antes da entrega (conta do pedido): entra como recebido; a venda só cobra o restante.
  const advanceOrderId = f.orderId || db.finishedGoods.find((g) => g.id === f.finishedGoodId)?.orderId;
  const advanceTitle = !sale && advanceOrderId ? orderReceivable(db, advanceOrderId) : undefined;
  const advance = advanceTitle ? titlePaid(advanceTitle) : ZERO;
  const remaining = preview ? Decimal.max(ZERO, preview.receivable.minus(advance)) : null;
  return (
    <Modal wide title={sale ? `Editar venda ${sale.number}` : 'Registrar venda'} subtitle={sale ? 'Corrija o que foi digitado errado. Contas a receber, encargos e frete são refeitos.' : 'Gera conta a receber (ou recebimento à vista), encargos do canal e o snapshot do custo para a margem.'} onClose={onClose}
      footer={<><button className="btn ghost" onClick={onClose}>Cancelar</button><button className="btn primary" onClick={submit} disabled={!!editBlock}>{sale ? 'Salvar correção' : 'Registrar venda'}</button></>}>
      <div className="stack">
        {editBlock && <Alert tone="warning" title="Edição bloqueada">{editBlock}</Alert>}
        {sale && <p className="small muted" style={{ margin: 0 }}>Vínculos mantidos: {[sale.quoteId && `orçamento ${db.quotes.find((q) => q.id === sale.quoteId)?.number ?? ''}`, sale.orderId && `pedido ${db.orders.find((o) => o.id === sale.orderId)?.number ?? ''}`,
          sale.finishedGoodId && `peça pronta ${db.finishedGoods.find((g) => g.id === sale.finishedGoodId)?.code ?? ''}`, sale.deliveryKit && `kit ${sale.deliveryKit.name}`].filter(Boolean).join(' · ') || 'nenhum'}. Para trocar vínculos ou kit, cancele e registre de novo.</p>}
        <div className="grid g3">
          {!sale && <>
          <SelectField label="A partir do orçamento (peça)" value={f.quoteId ? `${f.quoteId}|${f.quoteItemId}` : ''} onChange={pickQuote} placeholder="— nenhum —" options={quoteOptions} hint="Preenche produto, quantidade, preço e canal" />
          <SelectField label="Ordem de produção (custo realizado)" value={f.orderId} onChange={(v) => setF((s) => ({ ...s, orderId: v, finishedGoodId: v ? '' : s.finishedGoodId }))} placeholder="— nenhuma —" options={done.map((o) => ({ value: o.id, label: `${o.number} · ${o.description}` }))} />
          <SelectField label="Peça pronta do estoque" value={f.finishedGoodId} onChange={pickFinished} placeholder="— nenhuma —" options={fgOptions} hint="Baixa o saldo de pronta-entrega" />
          </>}
          <DateField label="Data da venda" required value={f.date} onChange={set('date')} />
          <TextField label="Produto / descrição" required value={f.description} onChange={set('description')} />
          <SelectField label="Projeto" value={f.projectId} onChange={set('projectId')} placeholder="—" options={db.projects.map((p) => ({ value: p.id, label: p.name }))} hint="Agrupa o resultado por produto" />
          <SelectField label="Cliente" value={f.customerId} onChange={set('customerId')} placeholder="—" options={db.parties.filter((p) => p.kind === 'cliente').map((p) => ({ value: p.id, label: p.name }))} />
          <NumField label="Quantidade" required value={f.qty} onChange={set('qty')} />
          <NumField label="Preço unitário" suffix="R$" required value={f.unitPrice} onChange={set('unitPrice')} />
          <NumField label="Desconto total" suffix="R$" value={f.discount} onChange={set('discount')} />
          <SelectField label="Canal de venda" value={f.channelId} onChange={set('channelId')} placeholder="— sem encargos —" options={db.channels.map((c) => ({ value: c.id, label: c.name }))} />
          <NumField label="Frete cobrado do cliente" suffix="R$" value={f.freightCharged} onChange={set('freightCharged')} />
          <NumField label="Frete pago pela empresa" suffix="R$" value={f.freightCost} onChange={set('freightCost')} hint="Não gera conta a pagar: só reduz o resultado da venda" />
        </div>
        <Check label="Encargos retidos pelo canal (marketplace/gateway repassa o valor líquido)" checked={f.feesWithheld} onChange={set('feesWithheld')} />
        {!sale && db.deliveryKits.length > 0 && <div className="grid g3">
          <SelectField label="Kit de entrega enviado" value={f.kitId} onChange={set('kitId')} placeholder="— sem kit —" options={db.deliveryKits.filter((k) => k.active || k.id === f.kitId).map((k) => ({ value: k.id, label: k.name }))}
            hint="Os itens do kit saem do estoque nesta venda" />
          {f.kitId && <NumField label="Quantidade de kits" value={f.kitQty} onChange={set('kitQty')} />}
          {kitEst && <Field label="Custo do kit"><div className="readonly-value">{fmtBRL(kitEst)} (custo real dos lotes na baixa)</div></Field>}
        </div>}
        {!f.quoteId && !f.orderId && !f.finishedGoodId && <NumField label="Custo unitário de fabricação (estimado)" suffix="R$" value={f.manualUnitCost} onChange={set('manualUnitCost')} hint="Sem orçamento/OP vinculados, informe o custo para calcular a margem. Vazio = margem pendente." />}
        {preview && (
          <div className="card"><div className="card-body">
            <dl className="dl">
              <dt>Receita de produtos</dt><dd className="right">{fmtBRL(preview.gross)}</dd>
              <dt>Encargos do canal</dt><dd className="right">− {fmtBRL(preview.fees)}</dd>
              <dt>Custo de fabricação</dt><dd className="right">{preview.cogs ? <>− {fmtBRL(preview.cogs)} <Badge tone={preview.cost.status === 'realizado' ? 'success' : 'warning'}>{preview.cost.status}</Badge></> : <Badge tone="error">pendente</Badge>}</dd>
              <dt><b>Margem de contribuição</b></dt><dd className="right"><b>{preview.contribution ? fmtBRL(preview.contribution) : '—'}</b></dd>
              <dt>Valor a receber</dt><dd className="right">{fmtBRL(preview.receivable)}</dd>
              {advance.gt(0) && <><dt>Já pago antes da entrega</dt><dd className="right stmt-in">− {fmtBRL(advance)}</dd>
                <dt><b>Restante a receber</b></dt><dd className="right"><b>{fmtBRL(remaining)}</b></dd></>}
            </dl>
          </div></div>
        )}
        <p className="section-title">Recebimento{advance.gt(0) ? ' do restante' : ''}</p>
        {advance.gt(0) && <Alert tone="success" title={`O cliente já pagou ${fmtBRL(advance)} neste pedido`}>Esse valor entra como recebido nesta venda (não gera nova conta).{remaining?.isZero() ? ' Não há restante a receber.' : ' Informe abaixo como será recebido o restante.'}</Alert>}
        {!(advance.gt(0) && remaining?.isZero()) && terms.fields(true, remaining)}
        <TextArea label="Observações" value={f.notes} onChange={set('notes')} />
        <p className="small muted">Ao escolher uma peça pronta do estoque, a venda baixa o saldo de pronta-entrega (cancelar a venda devolve as peças ao saldo).</p>
      </div>
    </Modal>
  );
}

/* ---------------- Resultado por produto ---------------- */
function Resultado() {
  const { db } = useStore();
  const rows = resultByProject(db);
  const salesCount = db.sales.filter((s) => s.status === 'ativa').length;
  return (
    <div className="stack">
      {salesCount > 0 && salesCount < 5 && <Alert tone="info">Apenas {salesCount} venda(s) registrada(s): use os números como acompanhamento, não como ranking conclusivo.</Alert>}
      <div className="card">
        <DataTable rows={rows} rowKey={(r) => r.key} initialSort={{ key: 'mc', dir: -1 }}
          empty={<Empty title="Sem vendas para analisar" text="O resultado por produto aparece conforme as vendas são registradas (vincule-as a um projeto para agrupar corretamente)." />}
          columns={[
            { key: 'n', header: 'Produto / projeto', render: (r) => <b>{r.name}</b>, sort: (r) => r.name },
            { key: 'q', header: 'Qtd. vendida', num: true, render: (r) => r.qty, sort: (r) => r.qty },
            { key: 'r', header: 'Receita', num: true, render: (r) => fmtBRL(r.revenue), sort: (r) => r.revenue.toNumber() },
            { key: 'f', header: 'Encargos', num: true, render: (r) => fmtBRL(r.fees) },
            { key: 'c', header: 'Custos variáveis', num: true, render: (r) => fmtBRL(r.cogs) },
            { key: 'mc', header: 'Margem de contribuição', num: true, render: (r) => <span style={{ color: r.contribution.isNegative() ? 'var(--error)' : undefined }}>{fmtBRL(r.contribution)}</span>, sort: (r) => r.contribution.toNumber() },
            { key: 'p', header: 'MC %', num: true, render: (r) => fmtPct(r.contributionPct), sort: (r) => r.contributionPct?.toNumber() ?? -999 },
            { key: 'u', header: 'Por unidade', num: true, render: (r) => fmtBRL(r.unitContribution) },
            { key: 's', header: 'Apuração', render: (r) => <Badge tone={r.status === 'realizado' ? 'success' : r.status === 'estimado' ? 'warning' : 'error'}>{r.status === 'parcial' ? 'parcial' : r.status}</Badge> },
          ]} />
      </div>
      <p className="small muted">Custos fixos não são distribuídos por produto aqui: a margem de contribuição mostra quanto cada produto ajuda a pagar a estrutura. Produtos com MC baixa ou negativa precisam de revisão de preço ou processo.</p>
    </div>
  );
}

