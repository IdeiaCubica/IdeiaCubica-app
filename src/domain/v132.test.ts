/** v1.32: concluir orçamento, peça para estoque, produção sem trava de estoque, saldo do insumo, impressora. */
import { beforeEach, describe, expect, it } from 'vitest';
import { createEmptyDB, migrate } from './schema';
import { renamePrinter, saveAccount, saveChannel, saveMaterial, saveParty, savePrinter, printerName } from './catalog';
import { registerPurchase } from './purchases';
import { settleTitle } from './finance';
import { emptyQuoteInput, itemState, latestVersion, saveQuote, setItemStatus } from './quotes';
import { createOrdersFromQuote, startOrder } from './production';
import { adjustMaterialStock, materialBalance, reorderAnalysis } from './inventory';
import { closeQuote, quoteClosingPreview } from './quoteClosing';
import { approvalReceivable, orderReceivable } from './orderReceivables';
import { managementResult } from './sales';
import type { DB } from './types';

let db: DB;
let acc: string;
let fil: string;
let ch: string;
const cash = (date: string) => ({ mode: 'avista' as const, accountId: acc, installments: 1, firstDue: date, intervalDays: 30 });

function quote(name = 'Vaso', qty = 2, grams = 50) {
  const cli = saveParty(db, { kind: 'cliente', name: 'Ana' });
  const q = saveQuote(db, { name, customerId: cli.id }, [{ name, input: { ...emptyQuoteInput(db.settings), quantity: qty, channelId: ch, markupPct: '50', failureRatePct: '0', printHoursPerUnit: 1, materials: [{ materialId: fil, qtyPerUnit: grams }] } }]);
  return { q, it: latestVersion(q).items[0] };
}

beforeEach(() => {
  db = createEmptyDB();
  saveAccount(db, { name: 'Caixa', kind: 'caixa', openingBalance: '0', openingDate: '2026-01-01', active: true });
  acc = db.accounts[0].id;
  fil = saveMaterial(db, { name: 'PLA', categoryId: db.categories.find((c) => c.isFilament)!.id, unit: 'g', active: true, filament: { materialType: 'PLA', color: 'Azul' } }).id;
  registerPurchase(db, { date: '2026-11-01', items: [{ materialId: fil, qty: 1000, price: '90' }], freight: '0', otherCosts: '0', payment: cash('2026-11-01') });
  ch = saveChannel(db, { name: 'Direto', taxPct: '0', commissionPct: '0', paymentFeePct: '0', otherPct: '0', fixedFeePerOrder: '0', active: true }).id;
});

describe('Concluir orçamento (entregue e pago)', () => {
  it('peça só aprovada: vira venda à vista, aproveita o sinal e o orçamento fica Concluído', () => {
    const { q, it } = quote();
    setItemStatus(db, q.id, it.itemId, 'aprovado');
    const t = approvalReceivable(db, it.itemId)!;
    settleTitle(db, { titleId: t.id, date: '2026-11-05', amount: '5', accountId: acc });
    expect(quoteClosingPreview(db, q.id).value.toString()).toBe(it.summary.orderPrice);
    closeQuote(db, q.id, { date: '2026-12-01', accountId: acc });
    expect(q.status).toBe('concluido');
    expect(itemState(db, q, it.itemId)).toBe('entregue');
    const sale = db.sales.find((s) => s.quoteId === q.id)!;
    const open = db.titles.filter((x) => x.direction === 'in' && x.status === 'aberto');
    expect(open).toHaveLength(0);
    expect(managementResult(db, '2026-01-01', '2026-12-31').revenue.toString()).toBe(it.summary.orderPrice);
    expect(sale.payment.mode).toBe('avista');
  });

  it('pedido ainda na esteira é concluído com o material previsto e sai do quadro como entregue', () => {
    const { q, it } = quote();
    setItemStatus(db, q.id, it.itemId, 'aprovado');
    const o = createOrdersFromQuote(db, q.id, [it.itemId], { dueDate: '2026-11-30' })[0];
    expect(orderReceivable(db, o.id)).toBeTruthy();
    closeQuote(db, q.id, { date: '2026-12-01', accountId: acc });
    expect(o.status).toBe('concluida');
    expect(o.destination).toBe('entregue');
    expect(materialBalance(db, fil).physical.toString()).toBe('900');
    expect(db.titles.filter((x) => x.direction === 'in' && x.status === 'aberto')).toHaveLength(0);
  });
});

describe('Peça para estoque (não é venda)', () => {
  it('tira a conta a receber da peça aprovada; com pagamento, pede estorno', () => {
    const { q, it } = quote();
    setItemStatus(db, q.id, it.itemId, 'aprovado');
    expect(approvalReceivable(db, it.itemId)).toBeTruthy();
    setItemStatus(db, q.id, it.itemId, 'estoque');
    expect(approvalReceivable(db, it.itemId)).toBeUndefined();
    expect(itemState(db, q, it.itemId)).toBe('estoque');
    expect(q.status).toBe('concluido');
    setItemStatus(db, q.id, it.itemId, 'aprovado');
    settleTitle(db, { titleId: approvalReceivable(db, it.itemId)!.id, date: '2026-11-05', amount: '1', accountId: acc });
    expect(() => setItemStatus(db, q.id, it.itemId, 'estoque')).toThrow(/estorne/);
  });
});

describe('Produção sem trava de estoque', () => {
  it('inicia com falta de material, sinaliza a falta e ela aparece em Reposição', () => {
    const { q, it } = quote('Grande', 1, 1500);
    setItemStatus(db, q.id, it.itemId, 'aprovado');
    const o = createOrdersFromQuote(db, q.id, [it.itemId], { dueDate: '2026-11-30' })[0];
    const r = startOrder(db, o.id);
    expect(o.status).toBe('em_producao');
    expect(r.shortages.map((x) => x.shortage.toString())).toEqual(['500']);
    expect(o.materialShortage).toEqual([{ materialId: fil, qty: 500 }]);
    expect(reorderAnalysis(db, db.materials.find((m) => m.id === fil)!).status).toBe('falta');
  });
});

describe('Saldo do insumo', () => {
  it('ajusta para o valor informado, zera lotes negativos e cria lote quando não há', () => {
    adjustMaterialStock(db, { materialId: fil, countedQty: 400 });
    expect(materialBalance(db, fil).physical.toString()).toBe('400');
    adjustMaterialStock(db, { materialId: fil, countedQty: 1200 });
    expect(materialBalance(db, fil).physical.toString()).toBe('1200');
    const other = saveMaterial(db, { name: 'Ímã', categoryId: db.categories.find((c) => !c.isFilament)!.id, unit: 'un', active: true, referenceCost: '0.5' }).id;
    adjustMaterialStock(db, { materialId: other, countedQty: 30 });
    expect(materialBalance(db, other).physical.toString()).toBe('30');
    expect(db.lots.find((l) => l.materialId === other)!.unitCost).toBe('0.5');
    expect(() => adjustMaterialStock(db, { materialId: fil, countedQty: -1 })).toThrow(/negativa/);
  });
});

describe('Impressoras e vendas', () => {
  it('renomeia a impressora e o nome atual aparece no lugar do gravado', () => {
    const p = savePrinter(db, { name: 'A1', manufacturer: 'Bambu', model: 'A1', acquisitionValue: null, residualValue: null, usefulLifeHours: null, initialHours: 0, energyMode: 'medido', kwhPerHour: null, maintenancePerHour: null, availableHoursPerMonth: null, active: true });
    savePrinter(db, { name: 'A1 #2', manufacturer: 'Bambu', model: 'A1', acquisitionValue: null, residualValue: null, usefulLifeHours: null, initialHours: 0, energyMode: 'medido', kwhPerHour: null, maintenancePerHour: null, availableHoursPerMonth: null, active: true });
    renamePrinter(db, p.id, 'Bambu Azul');
    expect(printerName(db, p.id, 'A1')).toBe('Bambu Azul');
    expect(() => renamePrinter(db, p.id, 'a1 #2')).toThrow(/Já existe/);
  });

  it('migração cancela contas a pagar de taxa/frete de vendas ainda não pagas', () => {
    db.titles.push({ id: 'x', direction: 'out', description: 'Frete da venda VND-0001', categoryId: db.finCategories[0].id, amount: '20', competenceDate: '2026-11-01', dueDate: '2026-11-01',
      origin: { kind: 'venda', id: 's1' }, status: 'aberto', settlements: [], createdAt: '2026-11-01T00:00:00Z' });
    const out = migrate(JSON.parse(JSON.stringify(db)));
    const t = out.titles.find((x) => x.id === 'x')!;
    expect(t.status).toBe('cancelado');
  });
});

describe('v1.33', () => {
  it('peça em produção pode ser editada: o pedido segue a nova versão e a conta acompanha', async () => {
    const { saveQuoteAndSync } = await import('./production');
    const { q, it } = quote();
    setItemStatus(db, q.id, it.itemId, 'aprovado');
    const o = createOrdersFromQuote(db, q.id, [it.itemId], { dueDate: '2026-11-30' })[0];
    saveQuoteAndSync(db, { quoteId: q.id }, [{ itemId: it.itemId, name: 'Vaso grande', input: { ...it.input, quantity: 3 } }]);
    const nv = latestVersion(q).items[0];
    expect(o.quoteVersion).toBe(2);
    expect([o.qtyPlanned, o.description, o.plannedMaterials[0].qty]).toEqual([3, 'Vaso grande', 150]);
    expect(orderReceivable(db, o.id)!.amount).toBe(nv.summary.orderPrice);
  });

  it('purga sai do filamento da cor dela na conclusão; cor fora do pedido é recusada', async () => {
    const { recordMeasurement, measuredConsumption } = await import('./medicao');
    const red = saveMaterial(db, { name: 'PLA', categoryId: db.categories.find((c) => c.isFilament)!.id, unit: 'g', active: true, filament: { materialType: 'PLA', color: 'Vermelho' } }).id;
    registerPurchase(db, { date: '2026-11-01', items: [{ materialId: red, qty: 1000, price: '90' }], freight: '0', otherCosts: '0', payment: cash('2026-11-01') });
    const cli = saveParty(db, { kind: 'cliente', name: 'Bia' });
    const q = saveQuote(db, { name: 'Bicolor', customerId: cli.id }, [{ name: 'Bicolor', input: { ...emptyQuoteInput(db.settings), quantity: 1, channelId: ch, markupPct: '50', failureRatePct: '0', printHoursPerUnit: 1,
      materials: [{ materialId: fil, qtyPerUnit: 50 }, { materialId: red, qtyPerUnit: 50 }] } }]);
    const it = latestVersion(q).items[0];
    setItemStatus(db, q.id, it.itemId, 'aprovado');
    const o = createOrdersFromQuote(db, q.id, [it.itemId], { dueDate: '2026-11-30' })[0];
    startOrder(db, o.id);
    expect(() => recordMeasurement(db, o.id, { pieceWeightG: 100, purgeG: 30, skip: false, purges: [{ color: 'Verde', g: 30 }] })).toThrow(/não é de um filamento/);
    recordMeasurement(db, o.id, { pieceWeightG: 100, purgeG: 30, skip: false, purges: [{ color: 'Vermelho', g: 30 }] });
    const lotA = db.lots.find((l) => l.materialId === fil)!.id, lotR = db.lots.find((l) => l.materialId === red)!.id;
    const out = measuredConsumption(db, o, [{ lotId: lotA, qty: 50 }, { lotId: lotR, qty: 50 }])!;
    expect(out).toEqual([{ lotId: lotA, qty: 50 }, { lotId: lotR, qty: 80 }]);
  });

  it('peça de uso próprio: sem conta a receber; produção interna só consome e sai como entregue', async () => {
    const { completeOrder, orderReservations } = await import('./production');
    const q = saveQuote(db, { name: 'Suporte da A1', internal: true }, [{ name: 'Suporte da A1', input: { ...emptyQuoteInput(db.settings), quantity: 1, channelId: ch, markupPct: '0', failureRatePct: '0', printHoursPerUnit: 1, materials: [{ materialId: fil, qtyPerUnit: 40 }] } }]);
    const it = latestVersion(q).items[0];
    setItemStatus(db, q.id, it.itemId, 'aprovado');
    expect(approvalReceivable(db, it.itemId)).toBeUndefined();
    const o = createOrdersFromQuote(db, q.id, [it.itemId], { dueDate: '2026-11-30', purpose: 'pedido' })[0];
    expect([o.purpose, o.number.startsWith('INT')]).toEqual(['interno', true]);
    expect(orderReceivable(db, o.id)).toBeUndefined();
    startOrder(db, o.id);
    completeOrder(db, o.id, { materials: orderReservations(db, o.id).map((r) => ({ lotId: r.lotId, qty: r.qty.toNumber() })), hours: 1, qtyApproved: 1, qtyRejected: 0, laborMinutes: 0, failures: [] });
    expect(o.destination).toBe('entregue');
    expect(materialBalance(db, fil).physical.toString()).toBe('960');
    expect(q.status).toBe('concluido');
    expect(db.titles.filter((t) => t.direction === 'in')).toHaveLength(0);
  });
});

describe('v1.34', () => {
  it('Pix copia e cola: BR Code com CRC válido e chave normalizada', async () => {
    const { pixPayload, crc16 } = await import('./pix');
    const p = pixPayload({ key: '12.345.678/0001-95', name: 'Ideia Cúbica', city: 'São Paulo', txid: 'ORC-00000015' });
    expect(p.startsWith('000201')).toBe(true);
    expect(p).toContain('0014br.gov.bcb.pix011412345678000195');
    expect(p).toContain('5912IDEIA CUBICA6009SAO PAULO');
    expect(p).toContain('0511ORC00000015');
    expect(p.slice(-4)).toBe(crc16(p.slice(0, -4)));
    expect(crc16('123456789')).toBe('29B1'); // CRC-16/CCITT-FALSE de referência
  });

  it('frete rateado nas peças: some a linha do frete e o total não muda', async () => {
    const { buildClientQuote } = await import('./clientQuote');
    const cli = saveParty(db, { kind: 'cliente', name: 'Ana Lima' });
    const base = { ...emptyQuoteInput(db.settings), channelId: ch, markupPct: '50', failureRatePct: '0', printHoursPerUnit: 1 };
    const q = saveQuote(db, { name: 'Duas', customerId: cli.id }, [
      { name: 'A', input: { ...base, quantity: 2, materials: [{ materialId: fil, qtyPerUnit: 50 }] } },
      { name: 'B', input: { ...base, quantity: 1, materials: [{ materialId: fil, qtyPerUnit: 100 }] } }]);
    latestVersion(q).shipping = { originCep: null, destCep: null, lengthCm: 10, widthCm: 10, heightCm: 10, packagingWeightG: 0, clientFreight: { service: 'PAC', price: '20', deliveryMin: 3, deliveryMax: 5 } } as never;
    const shown = buildClientQuote(db, q, { pixKey: 'pix@ideiacubica.com' });
    const spread = buildClientQuote(db, q, { showFreight: false });
    expect(shown.freight?.price?.toString()).toBe('20');
    expect(shown.pix?.key).toBe('pix@ideiacubica.com');
    expect(spread.freight).toBeNull();
    expect(spread.freightIncluded?.delivery).toBe('3 a 5 dias úteis');
    expect(spread.total.toString()).toBe(shown.total.toString());
    expect(spread.items.reduce((s, i) => s.plus(i.total), spread.items[0].total.minus(spread.items[0].total)).toString()).toBe(spread.total.toString());
    expect(spread.subtotal.toString()).toBe(shown.subtotal.plus(20).toString());
    expect(spread.pix).toBeNull();
  });

  it('carrinho do catálogo: exige nome, sobrenome e CEP; prévia no layout do orçamento com a cor por item', async () => {
    const { cartCustomerProblems, cartMessage, cartQuoteDoc } = await import('./catalogo');
    expect(cartCustomerProblems({ firstName: 'Ana', lastName: '', cep: '0131' })).toEqual(['sobrenome', 'CEP (8 números)']);
    const who = { firstName: 'Ana', lastName: 'Lima', cep: '01310100' };
    expect(cartCustomerProblems(who)).toEqual([]);
    const lines = [{ id: 'a', name: 'Chaveiro', type: 'produto' as const, qty: 3, unitPrice: '10' }, { id: 'b', name: 'Busto', type: 'produto' as const, qty: 1, unitPrice: null }];
    const cart = { enabled: true, discountAbove: null, discountPct: null } as never;
    const doc = cartQuoteDoc({ catalogName: 'Natal', lines, cart, customer: who, colors: { a: 'Azul', b: 'Preto' }, contact: { whatsapp: '', phone: '', instagram: '', email: '', site: '' }, today: '2026-12-14' })!;
    expect(doc.kicker).toBe('Orçamento preliminar');
    expect(doc.customer).toEqual({ name: 'Ana Lima', address: 'CEP 01310-100' });
    expect(doc.items.map((i) => [i.description, i.materials, i.total.toString()])).toEqual([['Chaveiro', ['Cor: Azul'], '30']]);
    expect(doc.notes).toContain('1x Busto (cor: Preto)');
    const msg = cartMessage('Natal', lines, cart, '', who, { a: 'Azul' });
    expect(msg).toContain('Nome: Ana Lima');
    expect(msg).toContain('CEP: 01310-100');
    expect(msg).toContain('3x Chaveiro — cor: Azul');
  });
});

describe('v1.35', () => {
  it('projeção: parcelas preenchem todas as datas, grade mês a mês e comparação com o sistema', async () => {
    const { monthlyDates, saveProjection, projectionGrid, monthLabel } = await import('./projection');
    expect(monthlyDates('2027-01-31', 3)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
    saveProjection(db, { kind: 'despesa', description: 'Impressora', dates: monthlyDates('2026-11-10', 10), total: '5000' });
    saveProjection(db, { kind: 'receita', description: 'Feira', dates: ['2026-12-20'], installment: '1200' });
    expect(() => saveProjection(db, { kind: 'receita', description: 'Sem valor', dates: ['2026-12-01'] })).toThrow(/valor/);
    const g = projectionGrid(db, '2026-11', 10, '2026-12-14');
    expect(g.cols.map(monthLabel)).toEqual(['nov/26', 'dez/26', 'jan/27', 'fev/27', 'mar/27', 'abr/27', 'mai/27', 'jun/27', 'jul/27', 'ago/27']);
    expect(g.despesas[0].e.installment).toBe('500');
    expect(g.totalOut.map((v) => v.toString())).toEqual(Array(10).fill('500'));
    expect(g.balance[1].toString()).toBe('700');
    expect(g.accumulated[1].toString()).toBe('200');
    expect(g.totals.balance.toString()).toBe('-3800');
    expect(g.system[0]).not.toBeNull();
    expect(g.system[2]).toBeNull(); // mês futuro: sem resultado do sistema
  });

  it('peça para catálogo: sem cliente, sem produção e sem conta a receber; serve de base', async () => {
    const { copyQuoteItem } = await import('./quotes');
    const cli = saveParty(db, { kind: 'cliente', name: 'Rui' });
    const q = saveQuote(db, { name: 'Chaveiro base', customerId: cli.id, catalogPiece: true }, [{ name: 'Chaveiro', input: { ...emptyQuoteInput(db.settings), quantity: 10, channelId: ch, markupPct: '80', failureRatePct: '0', printHoursPerUnit: 0.2, materials: [{ materialId: fil, qtyPerUnit: 8 }] } }]);
    expect([q.catalogPiece, q.customerId]).toEqual([true, undefined]);
    const it = latestVersion(q).items[0];
    setItemStatus(db, q.id, it.itemId, 'aprovado');
    expect(approvalReceivable(db, it.itemId)).toBeUndefined();
    expect(() => createOrdersFromQuote(db, q.id, [it.itemId], { dueDate: '2026-12-30' })).toThrow(/catálogo/);
    const copy = copyQuoteItem(q, it.itemId, { qty: 30 });
    const client = saveQuote(db, { name: 'Chaveiros do Rui', customerId: cli.id }, [copy]);
    expect([client.catalogPiece, client.customerId, latestVersion(client).items[0].input.quantity]).toEqual([undefined, cli.id, 30]);
  });
});

describe('v1.36', () => {
  it('medição com insumo acrescentado: purga no estoque, consumo na conclusão e custo no reajustado', async () => {
    const { recordMeasurement, measuredConsumption, measuredExtras, orderResult } = await import('./medicao');
    const { orderReservations } = await import('./production');
    const red = saveMaterial(db, { name: 'PLA', categoryId: db.categories.find((c) => c.isFilament)!.id, unit: 'g', active: true, filament: { materialType: 'PLA', color: 'Vermelho' } }).id;
    registerPurchase(db, { date: '2026-11-01', items: [{ materialId: red, qty: 1000, price: '120' }], freight: '0', otherCosts: '0', payment: cash('2026-11-01') });
    const ima = saveMaterial(db, { name: 'Ímã 10 mm', categoryId: db.categories.find((c) => !c.isFilament)!.id, unit: 'un', active: true }).id;
    registerPurchase(db, { date: '2026-11-01', items: [{ materialId: ima, qty: 100, price: '50' }], freight: '0', otherCosts: '0', payment: cash('2026-11-01') });
    const { q, it } = quote('Vaso', 2, 50);
    setItemStatus(db, q.id, it.itemId, 'aprovado');
    const o = createOrdersFromQuote(db, q.id, [it.itemId], { dueDate: '2026-12-30' })[0];
    startOrder(db, o.id);
    const before = orderResult(db, o);
    recordMeasurement(db, o.id, { pieceWeightG: 50, purgeG: null, skip: false,
      purges: [{ color: 'Azul', g: 10 }, { color: 'Vermelho', materialId: red, g: 4 }],
      extras: [{ materialId: red, qty: 20 }, { materialId: ima, qty: 2 }] });
    expect(o.measured!.extras).toEqual([{ materialId: red, qty: 20 }, { materialId: ima, qty: 2 }]);
    expect(db.purgeStocks.map((p) => p.color).sort()).toEqual(['Azul', 'Vermelho']);
    // Consumo: azul = 2×50 + 10 de purga; vermelho = 20 + 4 de purga; ímã = 2 un.
    const base = orderReservations(db, o.id).map((r) => ({ lotId: r.lotId, qty: r.qty.toNumber() }));
    expect(measuredConsumption(db, o, base)!.map((x) => x.qty)).toEqual([110]);
    expect(measuredExtras(db, o).map((e) => [e.materialId, e.qty])).toEqual([[red, 24], [ima, 2]]);
    const after = orderResult(db, o)!;
    expect(after.adjusted!.filamentPerUnitG!.toString()).toBe('55'); // só os filamentos do orçamento
    // custo extra: 24 g × R$ 0,12 + 2 × R$ 0,50 = R$ 3,88 a mais que o orçamento com 55 g/peça
    expect(after.adjusted!.totalCost!.minus(before!.planned.totalCost!).gt(3.8)).toBe(true);
  });
});
