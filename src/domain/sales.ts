/**
 * Vendas e resultado gerencial.
 *
 * Uma venda gera, na mesma transação:
 *   - conta(s) a receber (liquidada se à vista);
 *   - encargos do canal: se retidos pelo canal (marketplace/gateway), o valor a
 *     receber já vem líquido.
 * Taxas e frete pago pela empresa não geram conta a pagar (v1.32): estão contidos no
 * pagamento do cliente e apenas reduzem o resultado da venda.
 * O custo de fabricação da venda é um snapshot: realizado (OP concluída) ou
 * estimado (orçamento), sempre identificado.
 */
import type { DB, FinTitle, ID, ISODate, PaymentTerms, ProductionOrder, Sale } from './types';
import { D, Decimal, Dn, ZERO, cents, sum } from './money';
import { BusinessError, assert, audit, byId, isISODate, newId, nextCode, nowISO, requireText } from './core';
import { categoryByName, cancelTitle, createTitlesFromTerms, settleTitle, titleOpen, titlePaid } from './finance';
import { SYS_FIN } from './schema';
import { channelRates } from './pricing';
import { compareOrder, finishedGoodBalance, markOrderDelivered } from './production';
import { quoteItem, refreshQuoteStatus } from './quotes';
import { addMovement } from './inventory';
import { consumeKit } from './deliveryKits';
import { orderReceivable, provisionOrderReceivable, restoreOrderAdvance, syncQuoteApprovalReceivables, takeAllocationAdvance, takeApprovalAdvance, takeOrderAdvance } from './orderReceivables';

export interface SaleInput {
  date: ISODate;
  customerId?: ID;
  projectId?: ID;
  quoteId?: ID;
  quoteItemId?: ID;
  orderId?: ID;
  finishedGoodId?: ID;
  description: string;
  qty: number;
  unitPrice: string;
  discount: string;
  freightCharged: string;
  freightCost: string;
  channelId?: ID;
  feesWithheld: boolean;
  manualUnitCost?: string | null;
  /** Kit de entrega enviado: itens saem do estoque e o custo real entra no resultado. */
  deliveryKit?: { kitId: ID; qty: number } | null;
  payment: PaymentTerms;
  notes?: string;
}

/** Determina o custo unitário da venda e sua natureza. */
export function resolveSaleCost(db: DB, input: Pick<SaleInput, 'orderId' | 'quoteId' | 'quoteItemId' | 'manualUnitCost' | 'finishedGoodId' | 'deliveryKit'>): { unitCost: Decimal | null; status: Sale['costStatus'] } {
  if (input.finishedGoodId) {
    const fg = byId(db.finishedGoods, input.finishedGoodId, 'Peça pronta');
    if (fg.unitCost !== null) return { unitCost: D(fg.unitCost), status: fg.costStatus };
  }
  if (input.orderId) {
    const o = byId(db.orders, input.orderId, 'Ordem de produção');
    const cmp = compareOrder(db, o);
    if (cmp.real?.unit) return { unitCost: cmp.real.unit, status: cmp.real.laborEstimated ? 'estimado' : 'realizado' };
    if (cmp.estimated.unit) return { unitCost: cmp.estimated.unit, status: 'estimado' };
  }
  if (input.quoteId) {
    const q = byId(db.quotes, input.quoteId, 'Orçamento');
    const it = quoteItem(q, input.quoteItemId);
    const u = it.summary.unitCost;
    // O custo do orçamento já inclui a parte do kit; se o kit é baixado na venda (custo real), não conta duas vezes.
    const kitPerUnit = input.deliveryKit && it.input.deliveryKitShare ? D(it.input.deliveryKitShare).div(it.input.quantity) : ZERO;
    if (u) return { unitCost: Decimal.max(ZERO, D(u).minus(kitPerUnit)), status: 'estimado' };
  }
  const manual = Dn(input.manualUnitCost);
  if (manual) return { unitCost: manual, status: 'estimado' };
  return { unitCost: null, status: 'pendente' };
}

export function saleGross(s: Pick<Sale, 'qty' | 'unitPrice' | 'discount'>): Decimal {
  return cents(D(s.unitPrice).times(s.qty).minus(D(s.discount)));
}

export function registerSale(db: DB, input: SaleInput): Sale {
  return applySale(db, input);
}

function saleTitles(db: DB, s: Sale) {
  return db.titles.filter((t) => t.origin.kind === 'venda' && t.origin.id === s.id && t.status !== 'cancelado');
}
/** Recebimento à vista criado pela própria venda (não é um recebimento posterior do usuário). */
function isAutoSettlement(s: Sale, t: FinTitle) {
  return t.settlements.length === 1 && !t.settlements[0].reversed && s.payment.mode === 'avista' && t.direction === 'in'
    && t.settlements[0].date === t.competenceDate && D(t.settlements[0].amount).eq(D(t.amount));
}

/** Motivo pelo qual a venda não pode ser editada (null = pode). */
export function saleEditBlock(db: DB, s: Sale): string | null {
  if (s.status !== 'ativa') return 'Venda cancelada não pode ser editada.';
  if (saleTitles(db, s).some((t) => t.advance)) return 'O cliente pagou parte desta venda antes da entrega (no pedido). Para corrigir, cancele a venda (o recebimento volta para o pedido) e registre de novo.';
  if (saleTitles(db, s).some((t) => titlePaid(t).gt(0) && !isAutoSettlement(s, t))) {
    return 'Já há recebimento/pagamento registrado nesta venda (além do à vista). Estorne em Financeiro → Títulos para editar.';
  }
  return null;
}

/**
 * Corrige uma venda (erros de digitação): preço, quantidade, desconto, frete, canal,
 * cliente, data, condição de recebimento. Títulos e encargos são refeitos; o kit de
 * entrega e os vínculos (orçamento, pedido, peça pronta) são mantidos.
 */
export function updateSale(db: DB, saleId: ID, input: Omit<SaleInput, 'quoteId' | 'quoteItemId' | 'orderId' | 'finishedGoodId' | 'deliveryKit'>): Sale {
  const s = byId(db.sales, saleId, 'Venda');
  const block = saleEditBlock(db, s);
  if (block) throw new BusinessError(block);
  const full: SaleInput = { ...input, quoteId: s.quoteId, quoteItemId: s.quoteItemId, orderId: s.orderId, finishedGoodId: s.finishedGoodId };
  const before = saleGross(s);
  for (const t of saleTitles(db, s)) db.titles = db.titles.filter((x) => x.id !== t.id);
  const out = applySale(db, full, s);
  audit(db, 'Venda editada', `${s.number}: R$ ${before.toFixed(2)} → R$ ${saleGross(out).toFixed(2)}`);
  return out;
}

function applySale(db: DB, inputIn: SaleInput, existing?: Sale): Sale {
  let input = inputIn;
  // Venda de um pedido cujas peças foram para o estoque: baixa as peças prontas desse pedido.
  if (!existing && input.orderId && !input.finishedGoodId) {
    const o = db.orders.find((x) => x.id === input.orderId);
    if (o?.finishedGoodId) input = { ...input, finishedGoodId: o.finishedGoodId };
  }
  assert(isISODate(input.date), 'Informe a data da venda.');
  const description = requireText(input.description, 'a descrição do produto vendido');
  assert(Number.isInteger(input.qty) && input.qty > 0, 'Quantidade deve ser um inteiro maior que zero.');
  // Até 6 casas: o preço de 1 peça pode trazer o arredondamento do valor final rateado (R$ 124,90 ÷ 20 = R$ 6,245).
  const unitPrice = D(input.unitPrice).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
  assert(unitPrice.gt(0), 'Preço unitário deve ser maior que zero.');
  const discount = cents(D(input.discount || '0'));
  const freightCharged = cents(D(input.freightCharged || '0'));
  const freightCost = cents(D(input.freightCost || '0'));
  assert(!discount.isNegative() && !freightCharged.isNegative() && !freightCost.isNegative(), 'Valores não podem ser negativos.');
  const gross = cents(unitPrice.times(input.qty).minus(discount));
  assert(gross.gt(0), 'O desconto não pode ser maior ou igual ao valor da venda.');
  const channel = input.channelId ? byId(db.channels, input.channelId, 'Canal de venda') : undefined;
  const ch = channelRates(channel ?? null);
  const fees = ch ? cents(gross.times(ch.rates).plus(ch.fixedFee)) : ZERO;
  if (input.customerId) byId(db.parties, input.customerId, 'Cliente');
  // Venda de peça separada para um pedido aprovado (orçamento do estoque): consome a separação.
  const fgItem = input.finishedGoodId ? db.finishedGoods.find((g) => g.id === input.finishedGoodId) : undefined;
  const alloc = existing ? undefined : fgItem?.allocations?.find((a) => a.quoteId === input.quoteId && (!input.quoteItemId || a.itemId === input.quoteItemId));
  if (input.finishedGoodId) {
    const bal = finishedGoodBalance(db, input.finishedGoodId);
    // Na edição, as peças desta própria venda voltam a contar como disponíveis.
    const available = bal.available + (alloc?.qty ?? 0) + (existing?.finishedGoodId === input.finishedGoodId ? existing.qty : 0);
    assert(input.qty <= available, `Só há ${available} peça(s) pronta(s) deste item em estoque.`);
  }
  const cost = resolveSaleCost(db, { ...input, deliveryKit: existing ? (existing.deliveryKit ? { kitId: existing.deliveryKit.kitId, qty: existing.deliveryKit.qty } : null) : input.deliveryKit });
  if (fgItem && alloc) fgItem.allocations = fgItem.allocations!.filter((a) => a.id !== alloc.id);

  const sale: Sale = {
    id: existing?.id ?? newId(), number: existing?.number ?? nextCode(db, 'sale', 'VND'), date: input.date, customerId: input.customerId, projectId: input.projectId,
    quoteId: input.quoteId, quoteItemId: input.quoteItemId ?? alloc?.itemId, orderId: input.orderId, finishedGoodId: input.finishedGoodId, description, qty: input.qty, unitPrice: unitPrice.toString(),
    discount: discount.toString(), freightCharged: freightCharged.toString(), freightCost: freightCost.toString(), channelId: input.channelId,
    fees: { ratesPct: ch ? ch.rates.times(100).toString() : '0', fixed: ch ? ch.fixedFee.toString() : '0', total: fees.toString() },
    feesWithheld: input.feesWithheld, unitCost: cost.unitCost ? cost.unitCost.toString() : null, costStatus: cost.status,
    payment: input.payment, status: 'ativa', notes: input.notes, createdAt: existing?.createdAt ?? nowISO(),
  };
  if (existing) {
    sale.quoteItemId = existing.quoteItemId;
    sale.deliveryKit = existing.deliveryKit;
  } else if (input.deliveryKit?.kitId) {
    const kit = byId(db.deliveryKits, input.deliveryKit.kitId, 'Kit de entrega');
    const kitCost = consumeKit(db, kit.id, input.deliveryKit.qty, { kind: 'venda', id: sale.id }, input.date);
    sale.deliveryKit = { kitId: kit.id, name: kit.name, qty: input.deliveryKit.qty, cost: kitCost.toString() };
  }

  const customer = db.parties.find((p) => p.id === input.customerId);
  const receivable = gross.plus(freightCharged).minus(input.feesWithheld ? fees : ZERO);
  assert(receivable.gt(0), 'O valor líquido a receber deve ser maior que zero.');
  // O que o cliente já pagou no pedido (antes da entrega) entra como parte recebida desta venda.
  // Peça do estoque separada para o pedido (v1.30): o que o cliente pagou na separação também entra como recebido.
  const advance = existing ? ZERO : takeOrderAdvance(db, input.orderId ?? fgItem?.orderId, sale, receivable)
    .plus(!existing && alloc && fgItem ? takeAllocationAdvance(db, alloc, fgItem.id, sale, receivable) : ZERO)
    // v1.31: peça aprovada vendida direto (sem pedido de produção nem estoque): aproveita a conta da aprovação.
    .plus(!existing && !input.orderId && !fgItem ? takeApprovalAdvance(db, input.quoteId, input.quoteItemId, sale, receivable) : ZERO);
  if (receivable.gt(advance)) {
    createTitlesFromTerms(db, {
      direction: 'in', description: `Venda ${sale.number} — ${description}${customer ? ' — ' + customer.name : ''}${advance.gt(0) ? ' (restante)' : ''}`,
      categoryId: categoryByName(db, SYS_FIN.vendaProdutos).id, amount: receivable.minus(advance), competenceDate: input.date,
      partyId: input.customerId, projectId: input.projectId, origin: { kind: 'venda', id: sale.id }, terms: input.payment,
    });
  }
  // v1.32: taxas do canal e frete pago NÃO geram conta a pagar — saem do que o cliente paga e só
  // reduzem o resultado (saleEconomics: receita − encargos ± frete − custo).
  if (existing) {
    Object.assign(existing, sale, { editedAt: nowISO() });
    return existing;
  }
  db.sales.push(sale);
  // Peça entregue: sai da coluna "Produzidas" do Kanban.
  for (const oid of new Set([input.orderId, fgItem?.orderId].filter(Boolean) as ID[])) markOrderDelivered(db, oid);
  refreshSaleQuotes(db, sale);
  audit(db, 'Venda registrada', `${sale.number}: R$ ${gross.toFixed(2)}`);
  return sale;
}

/** v1.32: a situação do orçamento acompanha a entrega (todas as peças entregues = Concluído). */
function refreshSaleQuotes(db: DB, s: Sale) {
  const ids = new Set<ID>();
  if (s.quoteId) ids.add(s.quoteId);
  const o = s.orderId ? db.orders.find((x) => x.id === s.orderId) : undefined;
  if (o?.quoteId) ids.add(o.quoteId);
  const fgOrder = s.finishedGoodId ? db.orders.find((x) => x.finishedGoodId === s.finishedGoodId) : undefined;
  if (fgOrder?.quoteId) ids.add(fgOrder.quoteId);
  for (const id of ids) { const q = db.quotes.find((x) => x.id === id); if (q && q.versions.length) refreshQuoteStatus(db, q); }
}

export function cancelSale(db: DB, saleId: ID, reason: string) {
  const s = byId(db.sales, saleId, 'Venda');
  assert(s.status === 'ativa', 'Venda já cancelada.');
  const why = requireText(reason, 'o motivo do cancelamento');
  const titles = db.titles.filter((t) => t.origin.kind === 'venda' && t.origin.id === s.id && t.status !== 'cancelado' && !t.advance);
  assert(!titles.some((t) => titlePaid(t).gt(0)), 'Há recebimentos/pagamentos registrados para esta venda. Estorne-os antes de cancelar.');
  titles.forEach((t) => cancelTitle(db, t.id, `Venda cancelada: ${why}`));
  // Pago antes da entrega: volta para a conta a receber do pedido.
  restoreOrderAdvance(db, s);
  // Kit de entrega: devolve ao estoque o que foi baixado nesta venda.
  for (const m of db.movements.filter((x) => x.ref.kind === 'venda' && x.ref.id === s.id && x.type === 'consumo')) {
    addMovement(db, { lotId: m.lotId, type: 'ajuste_pos', qty: m.qty, ref: { kind: 'venda', id: s.id }, key: `venda:${s.id}:kit-estorno:${m.lotId}`, reason: `Venda ${s.number} cancelada: kit devolvido ao estoque` });
  }
  s.status = 'cancelada';
  s.cancelReason = why;
  // A peça volta para a coluna "Produzidas" (se não houver outra venda dela).
  const fgOrder = s.finishedGoodId ? db.finishedGoods.find((g) => g.id === s.finishedGoodId)?.orderId : undefined;
  for (const oid of new Set([s.orderId, fgOrder].filter(Boolean) as ID[])) {
    const o = db.orders.find((x) => x.id === oid);
    if (o?.destination === 'entregue' && !db.sales.some((x) => x.status === 'ativa' && x.orderId === o.id)) { delete o.destination; delete o.destinationAt; }
    if (o) provisionOrderReceivable(db, o);
  }
  // v1.31: venda direta de peça aprovada cancelada: a peça volta a ter a conta da aprovação.
  if (s.quoteId && !s.orderId && !s.finishedGoodId) {
    const q = db.quotes.find((x) => x.id === s.quoteId);
    if (q) syncQuoteApprovalReceivables(db, q);
  }
  refreshSaleQuotes(db, s);
  audit(db, 'Venda cancelada', `${s.number} — ${why}`);
}

/* ------------------------------------------------------------------ */
/* Resultado                                                           */
/* ------------------------------------------------------------------ */
export interface SaleEconomics {
  revenue: Decimal;      // receita de produtos (após desconto)
  fees: Decimal;
  freightNet: Decimal;   // frete cobrado − frete pago (negativo = subsídio)
  cogs: Decimal | null;  // custo dos produtos vendidos (inclui o kit de entrega baixado na venda)
  contribution: Decimal | null;
}

/**
 * Situação do recebimento da venda: "pago" quando o cliente já pagou tudo; "a_pagar" quando falta
 * receber (com vencimento e atraso). Usa as contas a receber geradas pela venda.
 */
export function saleStatus(db: DB, s: Sale, today: ISODate): { status: 'pago' | 'a_pagar' | 'cancelada'; total: Decimal; received: Decimal; open: Decimal; nextDue: ISODate | null; overdue: boolean; titleIds: ID[] } {
  const titles = db.titles.filter((t) => t.origin.kind === 'venda' && t.origin.id === s.id && t.direction === 'in' && t.status !== 'cancelado');
  const total = sum(titles.map((t) => D(t.amount)));
  const received = sum(titles.map((t) => titlePaid(t)));
  const open = total.minus(received);
  const pending = titles.filter((t) => t.status === 'aberto').sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const nextDue = pending[0]?.dueDate ?? null;
  return {
    status: s.status === 'cancelada' ? 'cancelada' : open.gt(0) ? 'a_pagar' : 'pago',
    total, received, open, nextDue, overdue: !!nextDue && nextDue < today && open.gt(0), titleIds: pending.map((t) => t.id),
  };
}

/**
 * Quanto do total da venda já foi recebido, em % e por peça. Como o valor da venda é qty × preço da peça,
 * receber X% da venda é receber X% de cada peça; fica a receber o restante de cada uma.
 */
export function salePaymentSplit(db: DB, s: Sale) {
  const st = saleStatus(db, s, '9999-12-31');
  const pct = st.total.isZero() ? ZERO : st.received.div(st.total).times(100);
  return {
    total: st.total, received: st.received, open: st.open, receivedPct: pct, openPct: Decimal.max(ZERO, D(100).minus(pct)),
    perPiece: { total: st.total.div(s.qty), received: st.received.div(s.qty), open: st.open.div(s.qty) },
  };
}

/** Valor do sinal: X% do total da venda (em centavos). */
export function downPaymentAmount(db: DB, s: Sale, pct: string): Decimal {
  return cents(saleStatus(db, s, '9999-12-31').total.times(D(pct || '0')).div(100));
}

/**
 * Sinal (recebimento de um % da venda), v1.27. Recebe X% do total da venda na data informada: vira
 * recebimento nas contas a receber da venda (vencimento mais próximo primeiro) e entra no extrato da conta.
 * Rateio por peça: X% de cada peça fica recebido; o restante de cada peça continua a receber.
 */
export function receiveSaleDownPayment(db: DB, input: { saleId: ID; pct: string; date: ISODate; accountId: ID; method?: string }) {
  const s = byId(db.sales, input.saleId, 'Venda');
  assert(s.status === 'ativa', 'Venda cancelada não recebe sinal.');
  const titles = db.titles.filter((t) => t.origin.kind === 'venda' && t.origin.id === s.id && t.direction === 'in' && t.status !== 'cancelado');
  const amount = settleDownPayment(db, titles, input, 'venda');
  audit(db, 'Sinal da venda', `${s.number}: ${D(input.pct).toString()}% = R$ ${amount.toFixed(2)} (R$ ${amount.div(s.qty).toFixed(3)} por peça, ${s.qty} peça(s))`);
  return { amount, perPiece: amount.div(s.qty) };
}

/** Peças do pedido (as aprovadas, se já produzido; senão as planejadas). */
const orderQty = (o: ProductionOrder) => Math.max(1, o.actual?.qtyApproved || o.qtyPlanned);

/** Pedido enviado para produção (venda a entregar): quanto já foi recebido, em % e por peça (v1.28). */
export function orderPaymentSplit(db: DB, o: ProductionOrder) {
  const t = orderReceivable(db, o.id);
  if (!t) return null;
  const total = D(t.amount), received = titlePaid(t), open = titleOpen(t);
  const pct = total.isZero() ? ZERO : received.div(total).times(100);
  const qty = orderQty(o);
  return { title: t, qty, total, received, open, receivedPct: pct, openPct: Decimal.max(ZERO, D(100).minus(pct)),
    perPiece: { total: total.div(qty), received: received.div(qty), open: open.div(qty) } };
}

/**
 * Sinal no pedido (antes da entrega), v1.28: recebe X% do valor do pedido. Fica como recebido na conta a receber
 * do pedido; na entrega, a venda aproveita o que já foi pago e só o restante fica a receber.
 */
export function receiveOrderDownPayment(db: DB, input: { orderId: ID; pct: string; date: ISODate; accountId: ID; method?: string }) {
  const o = byId(db.orders, input.orderId, 'Pedido');
  const t = orderReceivable(db, o.id);
  if (!t) throw new BusinessError(`O pedido ${o.number} não tem conta a receber (produção para estoque ou sem valor no orçamento).`);
  const amount = settleDownPayment(db, [t], input, 'pedido');
  const qty = orderQty(o);
  audit(db, 'Sinal do pedido', `${o.number}: ${D(input.pct).toString()}% = R$ ${amount.toFixed(2)} (R$ ${amount.div(qty).toFixed(3)} por peça, ${qty} peça(s))`);
  return { amount, perPiece: amount.div(qty) };
}

/**
 * Recebe X% do total dos títulos (contas a receber de uma venda ou de um pedido) na data e conta informadas,
 * baixando primeiro o que vence antes. Retorna o valor recebido. Usado pela venda e pelo pedido (v1.27/v1.28).
 */
export function settleDownPayment(db: DB, titles: FinTitle[], input: { pct: string; date: ISODate; accountId: ID; method?: string }, what: 'venda' | 'pedido'): Decimal {
  assert(isISODate(input.date), 'Informe a data em que o sinal foi recebido.');
  assert(input.accountId, 'Selecione a conta em que o dinheiro entrou.');
  byId(db.accounts, input.accountId, 'Conta financeira');
  const pct = D(input.pct || '0');
  assert(pct.gt(0) && pct.lte(100), 'O percentual do sinal deve ser maior que 0% e até 100%.');
  const total = sum(titles.map((t) => D(t.amount)));
  const open = sum(titles.map((t) => titleOpen(t)));
  const amount = cents(total.times(pct).div(100));
  assert(open.gt(0), `Est${what === 'venda' ? 'a venda' : 'e pedido'} já está totalmente recebid${what === 'venda' ? 'a' : 'o'}.`);
  assert(amount.gt(0), 'O sinal ficou em R$ 0,00. Aumente o percentual.');
  if (amount.gt(open)) {
    const openPct = total.isZero() ? ZERO : open.div(total).times(100);
    throw new BusinessError(`${pct.toFixed(2).replace('.', ',')}% d${what === 'venda' ? 'a venda' : 'o pedido'} (R$ ${amount.toFixed(2)}) é mais do que falta receber: ${openPct.toFixed(2).replace('.', ',')}% (R$ ${open.toFixed(2)}).`);
  }
  let left = amount;
  for (const t of titles.filter((x) => x.status === 'aberto').sort((a, b) => a.dueDate.localeCompare(b.dueDate))) {
    if (left.isZero()) break;
    const part = Decimal.min(left, titleOpen(t));
    if (part.lte(0)) continue;
    settleTitle(db, { titleId: t.id, date: input.date, amount: part.toString(), accountId: input.accountId, method: input.method?.trim() ? `Sinal · ${input.method.trim()}` : 'Sinal' });
    left = left.minus(part);
  }
  return amount;
}

export function saleEconomics(s: Sale): SaleEconomics {
  const revenue = saleGross(s);
  const fees = D(s.fees.total);
  const freightNet = D(s.freightCharged).minus(D(s.freightCost));
  const kit = D(s.deliveryKit?.cost ?? 0);
  const cogs = s.unitCost !== null ? cents(D(s.unitCost).times(s.qty)).plus(kit) : null;
  return { revenue, fees, freightNet, cogs, contribution: cogs === null ? null : revenue.minus(fees).plus(freightNet).minus(cogs) };
}

/**
 * Resultado gerencial do período (competência):
 *   receita − encargos ± frete − CPV = margem de contribuição
 *   − despesas fixas = resultado operacional
 * Compras de estoque e investimentos NÃO entram como despesa.
 */
export function managementResult(db: DB, from: ISODate, to: ISODate) {
  const sales = db.sales.filter((s) => s.status === 'ativa' && s.date >= from && s.date <= to);
  const eco = sales.map(saleEconomics);
  const revenue = sum(eco.map((e) => e.revenue));
  const fees = sum(eco.map((e) => e.fees));
  const freightNet = sum(eco.map((e) => e.freightNet));
  const cogs = sum(eco.map((e) => e.cogs));
  const pendingCost = sales.filter((s) => s.costStatus === 'pendente').length;
  const estimatedCost = sales.filter((s) => s.costStatus === 'estimado').length;
  const contribution = revenue.minus(fees).plus(freightNet).minus(cogs);
  let fixed = ZERO, otherIn = ZERO, otherOut = ZERO;
  for (const t of db.titles) {
    if (t.status === 'cancelado' || t.competenceDate < from || t.competenceDate > to || t.origin.kind === 'venda') continue;
    const c = db.finCategories.find((x) => x.id === t.categoryId);
    if (c?.nature === 'despesa_fixa') fixed = fixed.plus(D(t.amount));
    if (c?.nature === 'receita_outra') otherIn = otherIn.plus(D(t.amount));
    if (c?.nature === 'outros' && t.direction === 'out') otherOut = otherOut.plus(D(t.amount));
  }
  const operating = contribution.minus(fixed).plus(otherIn).minus(otherOut);
  return {
    salesCount: sales.length, revenue, fees, freightNet, cogs, contribution,
    contributionPct: revenue.isZero() ? null : contribution.div(revenue),
    fixed, otherIn, otherOut, operating,
    status: pendingCost ? 'parcial' as const : estimatedCost ? 'estimado' as const : 'realizado' as const,
    pendingCost, estimatedCost,
  };
}

/** Resultado por produto/projeto. */
export function resultByProject(db: DB) {
  const rows = new Map<string, { key: string; name: string; qty: number; revenue: Decimal; fees: Decimal; cogs: Decimal; contribution: Decimal; statuses: Set<string> }>();
  for (const s of db.sales) {
    if (s.status !== 'ativa') continue;
    const proj = db.projects.find((p) => p.id === s.projectId);
    const key = proj?.id ?? `desc:${s.description.toLowerCase()}`;
    const row = rows.get(key) ?? { key, name: proj ? `${proj.code} · ${proj.name}` : s.description, qty: 0, revenue: ZERO, fees: ZERO, cogs: ZERO, contribution: ZERO, statuses: new Set<string>() };
    const e = saleEconomics(s);
    row.qty += s.qty;
    row.revenue = row.revenue.plus(e.revenue);
    row.fees = row.fees.plus(e.fees);
    row.cogs = row.cogs.plus(e.cogs ?? ZERO);
    row.contribution = row.contribution.plus(e.revenue.minus(e.fees).plus(e.freightNet).minus(e.cogs ?? ZERO));
    row.statuses.add(s.costStatus);
    rows.set(key, row);
  }
  return [...rows.values()].map((r) => ({
    ...r,
    contributionPct: r.revenue.isZero() ? null : r.contribution.div(r.revenue),
    unitContribution: r.qty ? r.contribution.div(r.qty) : null,
    status: r.statuses.has('pendente') ? 'parcial' : r.statuses.has('estimado') ? 'estimado' : 'realizado',
  })).sort((a, b) => b.contribution.cmp(a.contribution));
}

/** Ponto de equilíbrio: receita necessária para cobrir despesas fixas mensais com a margem de contribuição média. */
export function breakEven(fixedMonthly: Decimal, contributionPct: Decimal | null): Decimal | null {
  if (!contributionPct || contributionPct.lte(0)) return null;
  return cents(fixedMonthly.div(contributionPct));
}
