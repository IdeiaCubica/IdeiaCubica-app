/**
 * Medição real da peça e resultado reajustado.
 *
 * Ao sair da impressão (Em produção → Acabamento/Inspeção), o usuário informa o peso real de
 * 1 peça e a purga (descarte) do lote. Com isso o sistema mostra, lado a lado:
 *   - Previsto: o orçamento como foi fechado;
 *   - Realizado: o consumo e o tempo reais registrados na conclusão;
 *   - Reajustado: o mesmo orçamento recalculado com o peso e a purga reais — o custo que a peça
 *     realmente tem — e o preço sugerido com ele, para acertar os próximos orçamentos.
 * Não é obrigatório: para não informar, o usuário marca "Não informar desta vez".
 */
import type { DB, ID, OrderPurge, ProductionOrder, QuoteInput } from './types';
import { dropOrderPurges, filamentColor, purgeKey, syncOrderPurges } from './purges';
import { D, Decimal, cents, sum } from './money';
import { BusinessError, assert, audit, byId, nowISO } from './core';
import { compareOrder, moveOrderStatus, orderBaseInput } from './production';
import { evaluateQuote, materialCostPolicy, resolveParams } from './quotes';
import { lotBalance } from './inventory';

const lotPhysical = (db: DB, lotId: ID) => lotBalance(db, lotId).physical.toNumber();
import { analyzeAtPrice } from './pricing';

export interface MeasureInput {
  pieceWeightG: number | null; purgeG: number | null; skip: boolean;
  /** Purga por cor (v1.29). Quando informada, `purgeG` é a soma. */
  purges?: OrderPurge[];
  /** Insumos acrescentados (fora do orçamento): quantidade do lote inteiro, sem a purga. A purga deles vai em `purges`. */
  extras?: { materialId: ID; qty: number }[];
}

/** Registra a medição e (se ainda estiver imprimindo) leva o pedido para acabamento/inspeção. */
export function recordMeasurement(db: DB, orderId: ID, m: MeasureInput, to: 'aguardando_acabamento' | 'em_inspecao' = 'aguardando_acabamento') {
  const o = byId(db.orders, orderId, 'Ordem');
  assert(['em_producao', 'aguardando_acabamento', 'em_inspecao'].includes(o.status), 'Só é possível medir peças que estão sendo produzidas.');
  if (m.skip) {
    o.measured = { pieceWeightG: null, purgeG: null, skipped: true, at: nowISO() };
    dropOrderPurges(db, o.id);
  } else {
    if (m.pieceWeightG === null || !(m.pieceWeightG > 0)) throw new BusinessError('Informe o peso real de 1 peça (em gramas) ou marque "Não informar desta vez".');
    const purges = (m.purges ?? []).map((p) => ({ ...p, color: p.color.trim(), g: Math.round((p.g || 0) * 100) / 100 })).filter((p) => p.g !== 0);
    if (purges.some((p) => p.g < 0) || (m.purgeG !== null && m.purgeG < 0)) throw new BusinessError('A purga não pode ser negativa.');
    if (purges.some((p) => !p.color)) throw new BusinessError('Informe a cor de cada purga.');
    // v1.36: insumos cadastrados acrescentados na medição (não estavam no orçamento).
    const extraMap = new Map<ID, number>();
    for (const e of m.extras ?? []) {
      if (!e.materialId) continue;
      const mat = db.materials.find((x) => x.id === e.materialId);
      if (!mat) throw new BusinessError('Insumo acrescentado não encontrado no cadastro.');
      const q = Math.round((e.qty || 0) * 10000) / 10000;
      if (q < 0) throw new BusinessError(`A quantidade de "${mat.name}" não pode ser negativa.`);
      extraMap.set(mat.id, (extraMap.get(mat.id) ?? 0) + q);
    }
    const extraPurgeIds = new Set((m.purges ?? []).filter((p) => p.materialId && extraMap.has(p.materialId) && p.g > 0).map((p) => p.materialId!));
    const extras = [...extraMap.entries()].filter(([id, q]) => q > 0 || extraPurgeIds.has(id)).map(([materialId, qty]) => ({ materialId, qty }));
    // v1.33: a purga é dos filamentos do pedido (os insumos do orçamento e, na v1.36, os acrescentados).
    const allowed = [...orderFilamentColors(db, o)];
    for (const e of extras) {
      const mat = db.materials.find((x) => x.id === e.materialId)!;
      if (mat.unit === 'g' && !allowed.some((a) => a.materialId === mat.id)) allowed.push({ materialId: mat.id, color: filamentColor(db, mat.id) ?? mat.name });
    }
    for (const p of purges) {
      const hit = (p.materialId ? allowed.find((a) => a.materialId === p.materialId) : undefined) ?? allowed.find((a) => purgeKey(a.color) === purgeKey(p.color));
      if (!hit) throw new BusinessError(`A purga "${p.color}" não é de um filamento deste pedido. Use os filamentos do orçamento: ${allowed.map((a) => a.color).join(', ') || 'nenhum filamento com cor'}.`);
      p.materialId = hit.materialId;
      p.color = hit.color;
    }
    // Uma linha por cor (somando se repetiu a cor).
    const byColor = new Map<string, OrderPurge>();
    for (const p of purges) { const k = purgeKey(p.color); const cur = byColor.get(k); byColor.set(k, cur ? { ...cur, g: cur.g + p.g } : p); }
    const list = [...byColor.values()];
    const purgeG = m.purges ? list.reduce((s, p) => s + p.g, 0) : m.purgeG ?? 0;
    o.measured = { pieceWeightG: m.pieceWeightG, purgeG, skipped: false, at: nowISO(), ...(m.purges ? { purges: list } : {}), ...(extras.length ? { extras } : {}) };
    syncOrderPurges(db, o.id, m.purges ? list : []);
  }
  if (o.status === 'em_producao') moveOrderStatus(db, o.id, to);
  audit(db, 'Medição da peça', m.skip ? `${o.number}: não informada` : `${o.number}: ${m.pieceWeightG} g por peça, purga ${o.measured.purgeG ?? 0} g${o.measured.purges?.length ? ` (${o.measured.purges.map((p) => `${p.color} ${p.g} g`).join(', ')})` : ''}${o.measured.extras?.length ? `; insumos acrescentados: ${o.measured.extras.map((e) => `${db.materials.find((x) => x.id === e.materialId)?.name ?? '?'} ${e.qty}`).join(', ')}` : ''}`);
}

/** Cores de filamento do pedido (para pedir a purga por cor). */
export function orderFilamentColors(db: DB, o: ProductionOrder): { materialId: ID; color: string }[] {
  const out = new Map<string, { materialId: ID; color: string }>();
  for (const pm of o.plannedMaterials) {
    const mid = pm.materialId ?? db.lots.find((l) => l.id === pm.lotId)?.materialId;
    const c = filamentColor(db, mid);
    if (mid && c && !out.has(purgeKey(c))) out.set(purgeKey(c), { materialId: mid, color: c });
  }
  return [...out.values()];
}

/**
 * Purga real do pedido, por cor e total: gramas e % sobre o filamento daquela cor (peças + purga).
 * Filamento da cor: o consumo real da conclusão; antes de concluir, o previsto do pedido + a purga.
 * Compara com o % previsto no orçamento (perda %, quando o consumo é só da peça).
 */
export function orderPurgeReport(db: DB, o: ProductionOrder) {
  const m = usable(o);
  if (!m || !m.purges?.length) return null;
  const used = new Map<string, number>();
  const add = (materialId: ID | undefined, g: number) => {
    const mat = materialId ? db.materials.find((x) => x.id === materialId) : undefined;
    if (!mat || mat.unit !== 'g' || !mat.filament) return;
    const k = purgeKey(mat.filament.color ?? '');
    used.set(k, (used.get(k) ?? 0) + g);
  };
  if (o.actual) {
    o.actual.materials.forEach((x) => add(db.lots.find((l) => l.id === x.lotId)?.materialId, x.qty));
  } else {
    o.plannedMaterials.forEach((x) => add(x.materialId ?? db.lots.find((l) => l.id === x.lotId)?.materialId, x.qty));
    for (const p of m.purges) used.set(purgeKey(p.color), (used.get(purgeKey(p.color)) ?? 0) + p.g);
  }
  const rows = m.purges.map((p) => {
    const base = used.get(purgeKey(p.color)) ?? 0;
    return { color: p.color, purgeG: p.g, filamentG: base, pct: base > 0 ? D(p.g).div(base).times(100) : null };
  });
  const purgeG = rows.reduce((s, r) => s + r.purgeG, 0);
  const filamentG = [...used.values()].reduce((s, g) => s + g, 0);
  let plannedPct: Decimal | null = null;
  try {
    const { input } = orderBaseInput(db, o);
    plannedPct = input.consumptionBasis === 'peca' && input.wastePct ? D(input.wastePct) : null;
  } catch { plannedPct = null; }
  return { rows, purgeG, filamentG, pct: filamentG > 0 ? D(purgeG).div(filamentG).times(100) : null, plannedPct, basis: o.actual ? 'realizado' as const : 'previsto' as const };
}

const usable = (o: ProductionOrder) => (o.measured && !o.measured.skipped && (o.measured.pieceWeightG ?? 0) > 0 ? o.measured : null);

/** Filamento previsto para 1 peça no orçamento (com a perda %, quando o consumo é só da peça). */
export function plannedFilamentPerUnit(input: QuoteInput): Decimal {
  const base = sum(input.materials.map((m) => D(m.qtyPerUnit)));
  return input.consumptionBasis === 'peca' && input.wastePct ? base.times(D(1).plus(D(input.wastePct).div(100))) : base;
}

/** Purga dos insumos acrescentados (fora do orçamento) — não entra no filamento das peças do orçamento. */
const extraIds = (o: ProductionOrder) => new Set((o.measured?.extras ?? []).map((e) => e.materialId));
function quotePurgeG(o: ProductionOrder): number {
  const m = o.measured!;
  if (!m.purges?.length) return m.purgeG ?? 0;
  const ex = extraIds(o);
  return m.purges.filter((p) => !(p.materialId && ex.has(p.materialId))).reduce((s, p) => s + p.g, 0);
}

/**
 * Insumos acrescentados na medição (v1.36): consumo de cada um (quantidade + purga) com o lote sugerido
 * (o mais novo com saldo; sem saldo, o mais novo). Entram na baixa de estoque da conclusão.
 */
export function measuredExtras(db: DB, o: ProductionOrder): { materialId: ID; lotId: ID; qty: number; purgeG: number }[] {
  const m = usable(o);
  if (!m?.extras?.length) return [];
  return m.extras.map((e) => {
    const purgeG = (m.purges ?? []).filter((p) => p.materialId === e.materialId).reduce((s, p) => s + p.g, 0);
    const lots = db.lots.filter((l) => l.materialId === e.materialId).sort((a, b) => b.date.localeCompare(a.date) || b.code.localeCompare(a.code));
    const lot = lots.find((l) => lotPhysical(db, l.id) > 0) ?? lots[0];
    return { materialId: e.materialId, lotId: lot?.id ?? '', qty: Math.round((e.qty + purgeG) * 10000) / 10000, purgeG };
  });
}

/** Filamento real de 1 peça medido: peso + parte da purga do lote (só dos filamentos do orçamento). */
export function measuredFilamentPerUnit(o: ProductionOrder): Decimal | null {
  const m = usable(o);
  if (!m) return null;
  return D(m.pieceWeightG!).plus(D(quotePurgeG(o)).div(Math.max(1, o.qtyPlanned)));
}

/** Total de filamento medido do pedido (peso × quantidade + purga): ponto de partida da conclusão. */
/**
 * Consumo real por lote a partir da medição (v1.33): o peso das peças é dividido entre os filamentos
 * pela proporção prevista e a purga de cada cor sai do filamento DAQUELA cor — antes a purga total era
 * espalhada por todos os filamentos e a baixa de estoque ficava errada.
 * `base` = lotes de partida (reservas ou previsto). Linhas que não são em gramas ficam como estão.
 */
export function measuredConsumption(db: DB, o: ProductionOrder, base: { lotId: ID; qty: number }[]): { lotId: ID; qty: number }[] | null {
  const m = usable(o);
  if (!m) return null;
  const matOf = (lotId: ID) => { const lot = db.lots.find((l) => l.id === lotId); return db.materials.find((x) => x.id === lot?.materialId); };
  const planned = new Map<ID, number>();
  for (const b of base) { const mat = matOf(b.lotId); if (mat?.unit === 'g') planned.set(mat.id, (planned.get(mat.id) ?? 0) + b.qty); }
  const total = [...planned.values()].reduce((a, v) => a + v, 0);
  if (total <= 0) return null;
  const pieces = (m.pieceWeightG ?? 0) * o.qtyPlanned;
  const target = new Map<ID, number>([...planned.entries()].map(([id, q]) => [id, pieces * (q / total)]));
  const ex = extraIds(o);
  const purges = (m.purges?.length ? m.purges : m.purgeG ? [{ color: '', g: m.purgeG }] : []) as OrderPurge[];
  for (const p of purges) {
    if (p.materialId && ex.has(p.materialId) && !planned.has(p.materialId)) continue; // purga de insumo acrescentado: vai na linha dele
    const mid = (p.materialId && planned.has(p.materialId) ? p.materialId : undefined)
      ?? [...planned.keys()].find((id) => purgeKey(filamentColor(db, id) ?? '') === purgeKey(p.color));
    if (mid) target.set(mid, (target.get(mid) ?? 0) + p.g);
    else for (const [id, q] of planned) target.set(id, (target.get(id) ?? 0) + p.g * (q / total));
  }
  return base.map((b) => {
    const mat = matOf(b.lotId);
    if (mat?.unit !== 'g' || !planned.get(mat.id)) return b;
    return { lotId: b.lotId, qty: Math.round((target.get(mat.id) ?? 0) * (b.qty / planned.get(mat.id)!) * 100) / 100 };
  });
}

export function measuredFilamentTotal(o: ProductionOrder): Decimal | null {
  const m = usable(o);
  return m ? D(m.pieceWeightG!).times(o.qtyPlanned).plus(quotePurgeG(o)) : null;
}

export interface ResultColumn {
  filamentPerUnitG: Decimal | null;
  unitCost: Decimal | null;
  totalCost: Decimal | null;
  /** Receita líquida do pedido (valor − taxas do canal). */
  netRevenue: Decimal | null;
  result: Decimal | null;
  marginPct: Decimal | null;
}

/** Previsto × Realizado × Reajustado de um pedido, e o preço sugerido com o peso real. */
export function orderResult(db: DB, o: ProductionOrder) {
  const { input, params } = orderBaseInput(db, o);
  const p = params ?? resolveParams(db, input);
  const qty = Math.max(1, input.quantity);
  let ev;
  try { ev = evaluateQuote(input, p); } catch { return null; }
  const a = ev.pricing.analysis;
  const priceUnit = ev.pricing.selectedUnit;
  const netRevenue = a ? a.revenue.minus(a.fees) : null;

  const planned: ResultColumn = {
    filamentPerUnitG: plannedFilamentPerUnit(input), unitCost: ev.costs.unitTotal, totalCost: ev.costs.total,
    netRevenue, result: a ? a.result : null, marginPct: a ? a.marginPct : null,
  };

  // Reajustado: o orçamento com o filamento real (peso + purga), ao MESMO preço vendido.
  let adjusted: ResultColumn | null = null;
  let suggestedUnit: Decimal | null = null;
  const realPerUnit = measuredFilamentPerUnit(o);
  if (realPerUnit && input.materials.length) {
    const total = sum(input.materials.map((m) => D(m.qtyPerUnit)));
    const adj: QuoteInput = structuredClone(input);
    adj.materials = input.materials.map((m) => ({ ...m, qtyPerUnit: realPerUnit.times(total.isZero() ? D(1).div(input.materials.length) : D(m.qtyPerUnit).div(total)).toDecimalPlaces(4).toNumber() }));
    adj.consumptionBasis = 'total'; // a purga já está no peso informado
    adj.wastePct = null;
    adj.manualPriceUnit = priceUnit ? priceUnit.toString() : null;
    // v1.36: insumos acrescentados na medição entram no custo (quantidade + purga, por peça).
    const pAdj = structuredClone(p);
    for (const e of measuredExtras(db, o)) {
      const mat = db.materials.find((x) => x.id === e.materialId);
      if (!mat || e.qty <= 0) continue;
      const pol = materialCostPolicy(db, mat.id);
      pAdj.materials = { ...pAdj.materials, [mat.id]: { label: `${mat.code} · ${mat.name}`, unitCost: pol.unitCost ? pol.unitCost.toString() : null, unit: mat.unit, source: pol.source } };
      adj.materials.push({ materialId: mat.id, qtyPerUnit: D(e.qty).div(qty).toDecimalPlaces(4).toNumber() });
    }
    try {
      const evA = evaluateQuote(adj, pAdj);
      // Mesmo preço vendido, inclusive o arredondamento do valor final quando o preço era o sugerido.
      const aa = priceUnit && evA.pricing.channel
        ? analyzeAtPrice(priceUnit, evA.costs, evA.pricing.channel, D(input.discountPct ?? '0'), ev.pricing.selectedSource === 'recomendado' ? input.rounding : 'nenhum')
        : evA.pricing.analysis;
      adjusted = { filamentPerUnitG: realPerUnit, unitCost: evA.costs.unitTotal, totalCost: evA.costs.total, netRevenue, result: aa ? aa.result : null, marginPct: aa ? aa.marginPct : null };
      const evS = evaluateQuote({ ...adj, manualPriceUnit: null }, pAdj);
      suggestedUnit = evS.pricing.recommendedRoundedUnit ?? evS.pricing.recommendedUnit;
    } catch { adjusted = null; }
  }

  // Realizado: consumo e tempo reais da conclusão (custo por peça aprovada).
  let realized: ResultColumn | null = null;
  if (o.actual) {
    const c = compareOrder(db, o);
    if (c.real) {
      const approved = o.actual.qtyApproved;
      const gramsLots = new Map<ID, number>();
      const add = (lotId: ID, q: number) => { const lot = db.lots.find((l) => l.id === lotId); const mat = lot && db.materials.find((x) => x.id === lot.materialId); if (mat?.unit === 'g') gramsLots.set(lotId, (gramsLots.get(lotId) ?? 0) + q); };
      o.actual.materials.forEach((m) => add(m.lotId, m.qty));
      o.actual.failures.forEach((f) => { if (f.lotId && f.qtyLost > 0) add(f.lotId, f.qtyLost); });
      const grams = [...gramsLots.values()].reduce((s, q) => s + q, 0);
      // Receita proporcional às peças aprovadas (as rejeitadas não são vendidas).
      const net = netRevenue ? netRevenue.div(qty).times(approved) : null;
      const result = net ? cents(net.minus(c.real.total)) : null;
      realized = {
        filamentPerUnitG: approved > 0 ? D(grams).div(approved) : null, unitCost: c.real.unit, totalCost: c.real.total,
        netRevenue: net, result, marginPct: result && a && !a.revenue.isZero() ? result.div(a.revenue.div(qty).times(approved)) : null,
      };
    }
  }
  return { qty, priceUnit, planned, realized, adjusted, suggestedUnit, measured: o.measured ?? null };
}
