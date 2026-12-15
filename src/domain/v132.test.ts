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
