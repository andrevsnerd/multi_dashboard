import "server-only";

import { getNeonSql } from "@/lib/db/neon";
import { shopifyGraphql } from "@/lib/shopify/client";
import { getShopifyCredentials, type ShopifyCompany } from "@/lib/shopify/config";
import { todayBrt } from "@/lib/shopify/dashboard";
import { ensureShopifyTables } from "@/lib/shopify/orders-store";

/**
 * Conferência "dashboard × site do Shopify" (pedido do dono, 30/11/2026).
 *
 * O dashboard lê o espelho do Neon com a regra de venda de lib/shopify/dashboard.ts
 * (pedido PAGO no dia do pedido − estornos no dia do estorno). O site do Shopify usa o
 * relatório de vendas (ShopifyQL `FROM sales`). Os dois batem ao centavo, menos em casos
 * conhecidos — esta conferência acha cada pedido que diverge e diz o motivo:
 *
 *   - pedido antigo alterado: item acrescentado/removido por edição. O Shopify lança no dia
 *     da EDIÇÃO; o espelho deixa na data do pedido (ex.: #60454 de junho editado em 19/11);
 *   - pedido alterado depois: o outro lado do caso acima, no dia em que o pedido foi feito;
 *   - pagamento não aprovado: Pix/boleto expirado. O Shopify conta na criação e só estorna
 *     no cancelamento; o dashboard nunca conta pedido não pago (de propósito);
 *   - não sincronizado / aguardando: o pedido ainda não chegou no espelho;
 *   - devolução diferente / outro: estorno ou valor lançado diferente.
 *
 * Só lê: não muda nenhuma regra do dashboard.
 */

const PAGO = ["PAID", "PARTIALLY_PAID", "PARTIALLY_REFUNDED", "REFUNDED"];
const PAGO_SQL = `(${PAGO.map((s) => `'${s}'`).join(",")})`;
const SALE = `o.company = $1 AND NOT o.is_test AND o.financial_status IN ${PAGO_SQL}`;
const TZ = "America/Sao_Paulo";
/** Abaixo disso é arredondamento. */
const TOLERANCIA = 0.01;
/** Diferença que deixa o botão vermelho. */
const LIMITE_ALERTA = 1;
/** Pedido de hoje criado há menos disso e ainda fora de um dos lados = sincronizando. */
const JANELA_RECENTE_MS = 30 * 60_000;
/** Teto de dias abertos pedido a pedido (período longo com muita diferença). */
const MAX_DIAS_DETALHADOS = 45;
const CACHE_MS = 60_000;

export type CategoriaDivergencia =
  | "pedido_antigo_alterado"
  | "pedido_alterado_depois"
  | "pagamento_nao_aprovado"
  | "nao_sincronizado"
  | "aguardando"
  | "devolucao"
  | "outro";

export interface ItemDivergencia {
  categoria: CategoriaDivergencia;
  /** Dia (São Paulo) em que a diferença aparece. */
  dia: string;
  pedido: string;
  orderId: string | null;
  adminUrl: string | null;
  /** Quando o pedido foi feito (ISO), se está no espelho. */
  criadoEm: string | null;
  status: string | null;
  cancelado: boolean;
  /** Venda sem frete. */
  vendaShopify: number;
  vendaDashboard: number;
  freteShopify: number;
  freteDashboard: number;
  /** (venda + frete) Shopify − dashboard. */
  diferenca: number;
}

export interface ResumoCategoria {
  categoria: CategoriaDivergencia;
  pedidos: number;
  diferenca: number;
}

export interface ConciliacaoShopify {
  company: ShopifyCompany;
  periodo: { inicio: string; fim: string };
  geradoEm: string;
  shopify: { venda: number; frete: number; pedidos: number };
  dashboard: { venda: number; frete: number; pedidos: number };
  diferenca: { venda: number; frete: number; total: number };
  /** Parte da diferença que é só sincronização em andamento (não acende o alerta). */
  diferencaAguardando: number;
  situacao: "ok" | "aguardando" | "divergente";
  categorias: ResumoCategoria[];
  itens: ItemDivergencia[];
  /** Diferença dos dias abertos que nenhum pedido explicou. */
  naoExplicado: number;
  /** Dias com diferença que não foram abertos pedido a pedido (teto). */
  diasNaoDetalhados: string[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

function brtMeiaNoite(ymd: string): Date {
  return new Date(`${ymd}T00:00:00-03:00`);
}

function somaDias(ymd: string, dias: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

function ymdBrt(d: Date): string {
  return new Date(d.getTime() - 3 * 3600_000).toISOString().slice(0, 10);
}

// ── Shopify (relatório de vendas) ──

type LinhaShopifyQl = Record<string, string | number | null>;

async function shopifyQl(company: ShopifyCompany, q: string): Promise<LinhaShopifyQl[]> {
  const data = await shopifyGraphql<{
    shopifyqlQuery: { tableData: { rows: LinhaShopifyQl[] } | null; parseErrors: unknown };
  }>(company, `query($q: String!) { shopifyqlQuery(query: $q) { tableData { rows } parseErrors } }`, { q });
  const res = data.shopifyqlQuery;
  const erros = res?.parseErrors;
  if (!res?.tableData) {
    throw new Error(`ShopifyQL sem dados${erros ? `: ${JSON.stringify(erros).slice(0, 300)}` : ""}`);
  }
  return res.tableData.rows ?? [];
}

interface DiaValores {
  venda: number;
  frete: number;
  pedidos: number;
}

async function shopifyPorDia(company: ShopifyCompany, inicio: string, fimInclusivo: string) {
  const rows = await shopifyQl(
    company,
    `FROM sales SHOW orders, net_sales, shipping_charges GROUP BY day SINCE ${inicio} UNTIL ${fimInclusivo} ORDER BY day`,
  );
  const out = new Map<string, DiaValores>();
  for (const r of rows) {
    const dia = String(r.day ?? "").slice(0, 10);
    if (!dia) continue;
    out.set(dia, { venda: num(r.net_sales), frete: num(r.shipping_charges), pedidos: num(r.orders) });
  }
  return out;
}

async function shopifyPorPedido(company: ShopifyCompany, dia: string) {
  const rows = await shopifyQl(
    company,
    `FROM sales SHOW net_sales, shipping_charges, returns GROUP BY order_name SINCE ${dia} UNTIL ${dia} LIMIT 5000`,
  );
  const out = new Map<string, { venda: number; frete: number; devolucao: number }>();
  for (const r of rows) {
    const nome = String(r.order_name ?? "").trim();
    if (!nome) continue;
    const ex = out.get(nome) ?? { venda: 0, frete: 0, devolucao: 0 };
    ex.venda += num(r.net_sales);
    ex.frete += num(r.shipping_charges);
    ex.devolucao += num(r.returns);
    out.set(nome, ex);
  }
  return out;
}

// ── Dashboard (espelho no Neon, mesma regra de fetchShopifyKpis) ──

async function dashboardPorDia(company: ShopifyCompany, de: Date, ate: Date) {
  const rows = (await getNeonSql().query(
    `WITH p AS (
       SELECT to_char(o.created_at AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS d,
              SUM(o.subtotal) AS v, SUM(o.total_shipping) AS f, COUNT(*) AS n
         FROM shopify_orders o
        WHERE ${SALE} AND o.created_at >= $2 AND o.created_at < $3
        GROUP BY 1
     ), r AS (
       SELECT to_char(r.created_at AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS d,
              SUM(r.amount) AS v, SUM(r.shipping) AS f
         FROM shopify_refunds r
         JOIN shopify_orders o ON o.company = r.company AND o.order_id = r.order_id
        WHERE ${SALE} AND r.company = $1 AND r.created_at >= $2 AND r.created_at < $3
        GROUP BY 1
     )
     SELECT COALESCE(p.d, r.d) AS d,
            (COALESCE(p.v, 0) - COALESCE(r.v, 0))::float AS venda,
            (COALESCE(p.f, 0) - COALESCE(r.f, 0))::float AS frete,
            COALESCE(p.n, 0)::int AS pedidos
       FROM p FULL JOIN r ON r.d = p.d`,
    [company, de.toISOString(), ate.toISOString()],
  )) as Array<{ d: string; venda: number; frete: number; pedidos: number }>;
  const out = new Map<string, DiaValores>();
  for (const r of rows) out.set(r.d, { venda: num(r.venda), frete: num(r.frete), pedidos: num(r.pedidos) });
  return out;
}

/** Quanto cada pedido soma no dashboard naquele dia (venda do dia − estornos do dia). */
async function dashboardPorPedido(company: ShopifyCompany, dia: string) {
  const de = brtMeiaNoite(dia);
  const ate = brtMeiaNoite(somaDias(dia, 1));
  const rows = (await getNeonSql().query(
    `SELECT name, SUM(v)::float AS v, SUM(f)::float AS f FROM (
       SELECT o.name, o.subtotal AS v, o.total_shipping AS f
         FROM shopify_orders o
        WHERE ${SALE} AND o.created_at >= $2 AND o.created_at < $3
       UNION ALL
       SELECT o.name, -r.amount, -r.shipping
         FROM shopify_refunds r
         JOIN shopify_orders o ON o.company = r.company AND o.order_id = r.order_id
        WHERE ${SALE} AND r.company = $1 AND r.created_at >= $2 AND r.created_at < $3
     ) x GROUP BY name`,
    [company, de.toISOString(), ate.toISOString()],
  )) as Array<{ name: string; v: number; f: number }>;
  return new Map(rows.map((r) => [String(r.name).trim(), { venda: num(r.v), frete: num(r.f) }]));
}

interface InfoPedido {
  orderId: string;
  criadoEm: Date;
  status: string | null;
  cancelado: boolean;
}

async function infoPedidos(company: ShopifyCompany, nomes: string[]) {
  const out = new Map<string, InfoPedido>();
  if (nomes.length === 0) return out;
  const rows = (await getNeonSql().query(
    `SELECT name, order_id, created_at, financial_status, cancelled_at
       FROM shopify_orders WHERE company = $1 AND name = ANY($2::text[])`,
    [company, nomes],
  )) as Array<{ name: string; order_id: string; created_at: string | Date; financial_status: string | null; cancelled_at: unknown }>;
  for (const r of rows) {
    out.set(String(r.name).trim(), {
      orderId: String(r.order_id),
      criadoEm: new Date(r.created_at),
      status: r.financial_status,
      cancelado: r.cancelled_at != null,
    });
  }
  return out;
}

function classificar(
  dia: string,
  hoje: string,
  info: InfoPedido | undefined,
  shop: { venda: number; frete: number; devolucao: number } | undefined,
  agora: number,
): CategoriaDivergencia {
  // Ainda não chegou no espelho do dashboard.
  if (!info) return dia === hoje ? "aguardando" : "nao_sincronizado";
  // Recém-feito que o relatório do Shopify ainda não processou.
  if (!shop && dia === hoje && agora - info.criadoEm.getTime() < JANELA_RECENTE_MS) return "aguardando";
  if (!PAGO.includes(String(info.status ?? "").toUpperCase())) return "pagamento_nao_aprovado";
  if (shop && Math.abs(shop.devolucao) > TOLERANCIA) return "devolucao";
  if (ymdBrt(info.criadoEm) < dia) return "pedido_antigo_alterado";
  // Feito neste dia e alterado depois: o dashboard já conta a alteração aqui; o Shopify,
  // no dia da edição (é o outro lado de "pedido antigo alterado").
  if (ymdBrt(info.criadoEm) === dia) return "pedido_alterado_depois";
  return "outro";
}

const cache = new Map<string, { em: number; valor: ConciliacaoShopify }>();

/**
 * @param inicio primeiro dia (YYYY-MM-DD, São Paulo)
 * @param fimExclusivo dia seguinte ao último (YYYY-MM-DD)
 */
export async function conciliarShopify(
  company: ShopifyCompany,
  inicio: string,
  fimExclusivo: string,
): Promise<ConciliacaoShopify> {
  const chave = `${company}|${inicio}|${fimExclusivo}`;
  const emCache = cache.get(chave);
  if (emCache && Date.now() - emCache.em < CACHE_MS) return emCache.valor;

  await ensureShopifyTables();
  const hoje = todayBrt();
  // Não pergunta ao Shopify sobre dias que ainda não existem.
  const fimInclusivo = [somaDias(fimExclusivo, -1), hoje].sort()[0];
  const shop = getShopifyCredentials(company)?.shop ?? null;
  const agora = Date.now();

  const [porDiaShopify, porDiaDash] = await Promise.all([
    fimInclusivo >= inicio ? shopifyPorDia(company, inicio, fimInclusivo) : Promise.resolve(new Map<string, DiaValores>()),
    dashboardPorDia(company, brtMeiaNoite(inicio), brtMeiaNoite(fimExclusivo)),
  ]);

  const zero: DiaValores = { venda: 0, frete: 0, pedidos: 0 };
  const dias = [...new Set([...porDiaShopify.keys(), ...porDiaDash.keys()])].sort();
  const tot = { s: { ...zero }, d: { ...zero } };
  const divergentes: Array<{ dia: string; diff: number }> = [];
  for (const dia of dias) {
    const s = porDiaShopify.get(dia) ?? zero;
    const d = porDiaDash.get(dia) ?? zero;
    tot.s.venda += s.venda;
    tot.s.frete += s.frete;
    tot.s.pedidos += s.pedidos;
    tot.d.venda += d.venda;
    tot.d.frete += d.frete;
    tot.d.pedidos += d.pedidos;
    const diff = s.venda + s.frete - (d.venda + d.frete);
    if (Math.abs(s.venda - d.venda) > TOLERANCIA || Math.abs(s.frete - d.frete) > TOLERANCIA) {
      divergentes.push({ dia, diff });
    }
  }

  // Abre pedido a pedido os dias com diferença (os maiores primeiro, até o teto).
  const ordenados = [...divergentes].sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
  const abrir = ordenados.slice(0, MAX_DIAS_DETALHADOS).map((d) => d.dia).sort();
  const diasNaoDetalhados = ordenados.slice(MAX_DIAS_DETALHADOS).map((d) => d.dia).sort();

  const itens: ItemDivergencia[] = [];
  let naoExplicado = 0;
  for (const dia of abrir) {
    const [s, d] = await Promise.all([shopifyPorPedido(company, dia), dashboardPorPedido(company, dia)]);
    const nomes = [...new Set([...s.keys(), ...d.keys()])];
    const difs = nomes
      .map((nome) => {
        const sv = s.get(nome);
        const dv = d.get(nome);
        return {
          nome,
          sv,
          vendaShopify: sv?.venda ?? 0,
          freteShopify: sv?.frete ?? 0,
          vendaDashboard: dv?.venda ?? 0,
          freteDashboard: dv?.frete ?? 0,
        };
      })
      .filter(
        (x) =>
          Math.abs(x.vendaShopify - x.vendaDashboard) > TOLERANCIA || Math.abs(x.freteShopify - x.freteDashboard) > TOLERANCIA,
      );
    const info = await infoPedidos(company, difs.map((x) => x.nome));
    let explicado = 0;
    for (const x of difs) {
      const i = info.get(x.nome);
      const diferenca = r2(x.vendaShopify + x.freteShopify - (x.vendaDashboard + x.freteDashboard));
      explicado += diferenca;
      itens.push({
        categoria: classificar(dia, hoje, i, x.sv, agora),
        dia,
        pedido: x.nome,
        orderId: i?.orderId ?? null,
        adminUrl: i && shop ? `https://${shop}/admin/orders/${i.orderId}` : null,
        criadoEm: i ? i.criadoEm.toISOString() : null,
        status: i?.status ?? null,
        cancelado: i?.cancelado ?? false,
        vendaShopify: r2(x.vendaShopify),
        vendaDashboard: r2(x.vendaDashboard),
        freteShopify: r2(x.freteShopify),
        freteDashboard: r2(x.freteDashboard),
        diferenca,
      });
    }
    const dDia = divergentes.find((v) => v.dia === dia)?.diff ?? 0;
    naoExplicado += dDia - explicado;
  }

  const porCat = new Map<CategoriaDivergencia, ResumoCategoria>();
  for (const it of itens) {
    const c = porCat.get(it.categoria) ?? { categoria: it.categoria, pedidos: 0, diferenca: 0 };
    c.pedidos += 1;
    c.diferenca = r2(c.diferenca + it.diferenca);
    porCat.set(it.categoria, c);
  }
  const categorias = [...porCat.values()].sort((a, b) => Math.abs(b.diferenca) - Math.abs(a.diferenca));
  const ordemCat = new Map(categorias.map((c, i) => [c.categoria, i]));
  itens.sort((a, b) => (ordemCat.get(a.categoria) ?? 0) - (ordemCat.get(b.categoria) ?? 0) || a.dia.localeCompare(b.dia));

  const difVenda = r2(tot.s.venda - tot.d.venda);
  const difFrete = r2(tot.s.frete - tot.d.frete);
  const total = r2(difVenda + difFrete);
  const aguardando = r2(itens.filter((i) => i.categoria === "aguardando").reduce((a, i) => a + i.diferenca, 0));
  // Alerta pela diferença do PERÍODO: um Pix não pago criado e cancelado dentro do período
  // aparece nos dois dias mas se anula — os totais batem, então não acende.
  const relevante = Math.abs(total - aguardando) >= LIMITE_ALERTA;
  const situacao: ConciliacaoShopify["situacao"] = relevante
    ? "divergente"
    : Math.abs(total) >= LIMITE_ALERTA || aguardando !== 0
      ? "aguardando"
      : "ok";

  const valor: ConciliacaoShopify = {
    company,
    periodo: { inicio, fim: somaDias(fimExclusivo, -1) },
    geradoEm: new Date().toISOString(),
    shopify: { venda: r2(tot.s.venda), frete: r2(tot.s.frete), pedidos: tot.s.pedidos },
    dashboard: { venda: r2(tot.d.venda), frete: r2(tot.d.frete), pedidos: tot.d.pedidos },
    diferenca: { venda: difVenda, frete: difFrete, total },
    diferencaAguardando: aguardando,
    situacao,
    categorias,
    itens,
    naoExplicado: r2(naoExplicado),
    diasNaoDetalhados,
  };
  cache.set(chave, { em: Date.now(), valor });
  if (cache.size > 50) cache.delete(cache.keys().next().value as string);
  return valor;
}
