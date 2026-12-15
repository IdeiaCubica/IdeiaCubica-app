/**
 * Estado inicial e migração de versões do banco local.
 *
 * O estado inicial contém apenas ESTRUTURA (categorias configuráveis), nunca
 * dados operacionais fictícios: parâmetros de custo começam como "não
 * informado" (null) e o sistema avisa o impacto de cada ausência.
 */
import type { Category, DB, FinCategory } from './types';
import { BusinessError, newId } from './core';
import { ensureCategorySiglas } from './catalog';
import { compactQuoteImages, migrateQuoteItems, refreshDeliveredQuotes } from './quotes';

const cat = (name: string, isFilament = false): Category => ({ id: newId(), name, isFilament, active: true });
const fin = (name: string, direction: 'in' | 'out', nature: FinCategory['nature'], system = false): FinCategory =>
  ({ id: newId(), name, direction, nature, system });

/** Nomes das categorias financeiras usadas pelas integrações automáticas. */
export const SYS_FIN = {
  compraInsumos: 'Compra de insumos',
  vendaProdutos: 'Venda de produtos',
  taxasVenda: 'Taxas e comissões de venda',
  freteVenda: 'Frete de vendas',
  equipamentos: 'Impressoras e equipamentos',
  extrasProducao: 'Gastos extras de produção',
} as const;

export function createEmptyDB(): DB {
  const db: DB = {
    schemaVersion: 1,
    counters: {},
    settings: {
      companyName: 'Ideia Cúbica',
      energyTariff: null,
      laborHourCost: null,
      productiveHoursPerMonth: null,
      defaultMarkupPct: null,
      defaultRounding: 'nenhum',
    },
    brands: [],
    manufacturers: [],
    // Fontes de captação citadas pela empresa; a lista é editável em Parâmetros de Custos.
    leadSources: ['Instagram', 'Venda direta', 'Mercado Livre', 'Shopee'].map((name) => ({ id: newId(), name, active: true })),
    categories: [
      cat('Filamentos', true), cat('Sacos plásticos'), cat('Caixas e embalagens'), cat('Etiquetas'),
      cat('Fitas adesivas'), cat('Cola e adesivos'), cat('Pincéis'), cat('Lixas'),
      cat('Ferramentas e acessórios'), cat('Peças de reposição'), cat('Outros consumíveis'),
    ],
    parties: [],
    materials: [],
    lots: [],
    purchases: [],
    movements: [],
    printers: [],
    channels: [],
    overheads: [],
    projects: [],
    quotes: [],
    orders: [],
    finishedGoods: [],
    deliveryKits: [],
    monthClosings: [],
    accounts: [],
    finCategories: [
      fin(SYS_FIN.vendaProdutos, 'in', 'receita_venda', true),
      fin('Outras receitas', 'in', 'receita_outra'),
      fin('Aporte de capital', 'in', 'aporte'),
      fin(SYS_FIN.compraInsumos, 'out', 'estoque', true),
      fin(SYS_FIN.taxasVenda, 'out', 'custo_variavel', true),
      fin(SYS_FIN.freteVenda, 'out', 'custo_variavel', true),
      fin('Internet', 'out', 'despesa_fixa'),
      fin('Software e assinaturas', 'out', 'despesa_fixa'),
      fin('Aluguel / espaço', 'out', 'despesa_fixa'),
      fin('Contabilidade', 'out', 'despesa_fixa'),
      fin('Energia elétrica', 'out', 'despesa_fixa'),
      fin('Manutenção de equipamentos', 'out', 'despesa_fixa'),
      fin(SYS_FIN.equipamentos, 'out', 'investimento', true),
      fin(SYS_FIN.extrasProducao, 'out', 'estoque', true),
      fin('Retirada dos sócios', 'out', 'retirada'),
      fin('Outras despesas', 'out', 'outros'),
    ],
    titles: [],
    sales: [],
    purgeStocks: [],
    purgeMoves: [],
    projections: [],
    audit: [],
  };
  ensureCategorySiglas(db);
  // Banco novo já nasce com a numeração definida pela empresa.
  db.counters.quote = 202;
  db.settings.codeDigits = { quote: 8 };
  db.settings.appliedMigrations = ['numeracao-orc-203'];
  return db;
}

/** Valida e migra um objeto lido do armazenamento ou de um backup. */
export function migrate(raw: unknown): DB {
  if (!raw || typeof raw !== 'object') throw new BusinessError('Arquivo de dados inválido.');
  const obj = raw as Partial<DB>;
  if (obj.schemaVersion !== 1) throw new BusinessError(`Versão de dados não suportada: ${String(obj.schemaVersion)}.`);
  const base = createEmptyDB();
  // Garante que coleções adicionadas em versões futuras existam.
  const db = { ...base, ...obj, settings: { ...base.settings, ...obj.settings } } as DB;
  for (const key of Object.keys(base) as (keyof DB)[]) {
    if (Array.isArray(base[key]) && !Array.isArray(db[key])) throw new BusinessError(`Coleção "${key}" corrompida no arquivo de dados.`);
  }
  migrateBrandTexts(db);
  // v1.1.0 tinha o módulo de tendências (removido na v1.1.1).
  delete (db as { trends?: unknown }).trends;
  ensureCategorySiglas(db);
  migrateQuoteItems(db);
  // v1.29: categoria dos gastos extras de produção (custo da peça, não despesa do mês).
  if (!db.finCategories.some((c) => c.name === SYS_FIN.extrasProducao)) db.finCategories.push(fin(SYS_FIN.extrasProducao, 'out', 'estoque', true));
  once(db, 'numeracao-orc-203', () => {
    // Pedido da empresa: novos orçamentos a partir de ORC-00000203.
    db.counters.quote = Math.max(db.counters.quote ?? 0, 202);
    db.settings.codeDigits = { ...db.settings.codeDigits, quote: 8 };
  });
  once(db, 'v1.32-venda-sem-conta-a-pagar', () => {
    // Taxas e frete de vendas deixam de ser contas a pagar: cancela as que ainda estão em aberto sem pagamento.
    for (const t of db.titles) {
      if (t.origin.kind !== 'venda' || t.direction !== 'out' || t.status !== 'aberto') continue;
      if (t.settlements.some((x) => !x.reversed)) continue;
      t.status = 'cancelado';
      t.cancelReason = 'v1.32: taxas e frete da venda não geram conta a pagar (já reduzem o resultado da venda).';
    }
  });
  // v1.32: orçamentos com todas as peças entregues saem de "Em produção" e ficam "Concluído".
  refreshDeliveredQuotes(db);
  // Idempotente e barato: roda sempre, para que dados antigos e importações fiquem compactos.
  compactAllQuoteImages(db);
  return db;
}

/** Executa uma migração de dados uma única vez por banco. */
/** Fotos repetidas nas versões antigas dos orçamentos (ver compactQuoteImages). */
function compactAllQuoteImages(db: DB) {
  for (const q of db.quotes) compactQuoteImages(q);
}

function once(db: DB, key: string, fn: () => void) {
  const done = db.settings.appliedMigrations ?? [];
  if (done.includes(key)) return;
  fn();
  db.settings.appliedMigrations = [...done, key];
}

/** v0.1 guardava marca/fabricante como texto livre no filamento: vira item das listas de Cadastros. */
function migrateBrandTexts(db: DB) {
  const ensure = (list: DB['brands'], name?: string) => {
    const n = (name ?? '').trim();
    if (!n) return undefined;
    const found = list.find((x) => x.name.toLowerCase() === n.toLowerCase());
    if (found) return found.id;
    const item = { id: newId(), name: n, active: true };
    list.push(item);
    return item.id;
  };
  for (const m of db.materials) {
    if (!m.brandId && m.filament?.brand) m.brandId = ensure(db.brands, m.filament.brand);
    if (!m.manufacturerId && m.filament?.manufacturer) m.manufacturerId = ensure(db.manufacturers, m.filament.manufacturer);
  }
}
