/**
 * Concluir orçamento (v1.32): o usuário declara que as peças já foram entregues e pagas.
 *
 * Para cada peça ainda não entregue (e não recusada / não produzida para estoque):
 *   - pedido ainda na esteira: é concluído com o material previsto (falta de estoque não trava);
 *   - registra a venda À VISTA na data e conta escolhidas (o que o cliente já pagou no pedido/aprovação
 *     é aproveitado; o restante entra como recebido nessa data);
 * Vendas já registradas com saldo em aberto também são baixadas como recebidas.
 * O orçamento fica "Concluído".
 */
import type { DB, ID, ISODate, ProductionOrder } from './types';
import { D, Decimal, ZERO, cents } from './money';
import { BusinessError, assert, audit, byId, isISODate, nowISO } from './core';
import { settleTitle, titleOpen } from './finance';
import { completeOrder, orderReservations, startOrder } from './production';
import { releaseAll } from './inventory';
import { refreshQuoteStatus, itemOrder, itemState, isInactiveState, quoteItems } from './quotes';
import { registerSale } from './sales';
import { saleFreightDefault } from './orderReceivables';

/** Peças que a conclusão vai baixar (valor que vira venda recebida). */
export function quoteClosingPreview(db: DB, quoteId: ID) {
  const q = byId(db.quotes, quoteId, 'Orçamento');
  const pending = quoteItems(q).filter((it) => { const s = itemState(db, q, it.itemId); return !isInactiveState(s) && s !== 'entregue'; });
  const openSales = db.titles.filter((t) => t.direction === 'in' && t.status === 'aberto' && t.origin.kind === 'venda'
    && db.sales.some((s) => s.id === t.origin.id && s.status === 'ativa' && s.quoteId === q.id));
  const value = pending.reduce((acc, it) => acc.plus(it.summary.orderPrice ?? 0), ZERO)
    .plus(openSales.reduce((acc, t) => acc.plus(titleOpen(t)), ZERO));
  return { quote: q, pending, openSales, value };
}

/** Conclui o pedido que ficou na esteira, baixando o material previsto (pode deixar o estoque negativo). */
function forceCompleteOrder(db: DB, o: ProductionOrder) {
  if (o.status === 'concluida') return;
  if (['planejada', 'aguardando_material', 'pronta'].includes(o.status)) startOrder(db, o.id);
  const used = new Map(orderReservations(db, o.id).map((x) => [x.lotId, x.qty]));
  for (const s of o.materialShortage ?? []) {
    const lots = db.lots.filter((l) => l.materialId === s.materialId).sort((a, b) => a.date.localeCompare(b.date) || a.code.localeCompare(b.code));
    const last = lots[lots.length - 1];
    if (last) used.set(last.id, (used.get(last.id) ?? ZERO).plus(s.qty));
  }
  const materials = [...used.entries()].filter(([, q]) => q.gt(0)).map(([lotId, qty]) => ({ lotId, qty: qty.toNumber() }));
  if (!materials.length) {
    // Sem material para baixar (ex.: previsto sem lote): encerra sem consumo.
    releaseAll(db, o.id, 'op', 'liberacao_conclusao');
    o.actual = { materials: [], hours: o.plannedHours ?? 0, qtyApproved: o.qtyPlanned, qtyRejected: 0, laborMinutes: null, failures: [], notes: 'Concluído pelo orçamento (entregue e pago).' };
    o.status = 'concluida';
    o.finishedAt = nowISO();
    return;
  }
  completeOrder(db, o.id, { materials, hours: o.plannedHours ?? 0, qtyApproved: o.qtyPlanned, qtyRejected: 0, laborMinutes: null, failures: [],
    notes: 'Concluído pelo orçamento (entregue e pago): consumo previsto.' });
}

export function closeQuote(db: DB, quoteId: ID, input: { date: ISODate; accountId: ID; method?: string; note?: string }) {
  assert(isISODate(input.date), 'Informe a data do recebimento.');
  byId(db.accounts, input.accountId, 'Conta');
  const { quote: q, pending } = quoteClosingPreview(db, quoteId);
  assert(!q.closed, 'Este orçamento já foi concluído.');
  const payment = { mode: 'avista' as const, accountId: input.accountId, method: input.method, installments: 1, firstDue: input.date, intervalDays: 30 };
  let sold = 0;
  for (const it of pending) {
    if (!it.summary.orderPrice || !D(it.summary.orderPrice).gt(0)) throw new BusinessError(`A peça "${it.name}" está sem valor no orçamento. Complete o valor (ou recuse a peça) antes de concluir.`);
    const o = itemOrder(db, q, it.itemId);
    if (o) forceCompleteOrder(db, o);
    const qty = it.input.quantity;
    const unitPrice = D(it.summary.orderPrice).div(qty).toDecimalPlaces(6, Decimal.ROUND_UP);
    const discount = Decimal.max(ZERO, cents(unitPrice.times(qty)).minus(D(it.summary.orderPrice)));
    registerSale(db, {
      date: input.date, customerId: q.customerId, projectId: q.projectId, quoteId: q.id, quoteItemId: it.itemId, orderId: o?.id,
      finishedGoodId: !o && it.finishedGoodId ? it.finishedGoodId : undefined, description: it.name, qty, unitPrice: unitPrice.toString(),
      discount: discount.toString(),
      freightCharged: saleFreightDefault(db, { quoteId: q.id, orderId: o?.id }).toString(), freightCost: '0',
      channelId: it.input.channelId, feesWithheld: false, payment, notes: 'Orçamento concluído (entregue e pago).',
    });
    sold++;
  }
  // Vendas deste orçamento com saldo em aberto: baixadas como recebidas.
  let settled: Decimal = ZERO;
  for (const t of db.titles.filter((x) => x.direction === 'in' && x.status === 'aberto' && x.origin.kind === 'venda'
    && db.sales.some((s) => s.id === x.origin.id && s.status === 'ativa' && s.quoteId === q.id))) {
    const open = titleOpen(t);
    if (open.lte(0)) continue;
    settleTitle(db, { titleId: t.id, date: input.date, amount: open.toString(), accountId: input.accountId, method: input.method || 'Orçamento concluído' });
    settled = settled.plus(open);
  }
  q.closed = { at: nowISO(), date: input.date, accountId: input.accountId, note: input.note?.trim() || undefined };
  refreshQuoteStatus(db, q);
  audit(db, 'Orçamento concluído', `${q.number}: ${sold} peça(s) vendida(s) à vista; R$ ${settled.toFixed(2)} baixados como recebidos.`);
  return { sold, settled };
}

/** Desfaz a marca de concluído (as vendas registradas ficam; cancele-as em Vendas se precisar). */
export function reopenQuote(db: DB, quoteId: ID) {
  const q = byId(db.quotes, quoteId, 'Orçamento');
  assert(!!q.closed, 'Este orçamento não foi concluído manualmente.');
  delete q.closed;
  refreshQuoteStatus(db, q);
  audit(db, 'Conclusão do orçamento desfeita', q.number);
}
