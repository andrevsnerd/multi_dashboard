import "server-only";

import sql from "mssql";

import { withRequest } from "@/lib/db/connection";
import { listVariantMaps, type ShopifyVariantMapRow } from "@/lib/shopify/catalog-store";
import { shopifyGraphql } from "@/lib/shopify/client";
import type { ShopifyCompany } from "@/lib/shopify/config";

/**
 * CMV do e-commerce pelo SHOPIFY (pedido do dono, 01/12/2026): a venda vem do próprio
 * Shopify — inclui o que ainda não virou nota no Linx — e o custo vem do Linx pelo vínculo
 * variante Shopify → produto × cor do sistema (`shopify_variant_map`).
 *
 * - Venda/peças: ShopifyQL `FROM sales ... GROUP BY product_variant_id` (net_sales e
 *   net_items_sold, já líquidos de devolução). A soma das linhas fecha ao centavo com o
 *   total do relatório de vendas do Shopify.
 * - Custo unitário: custo ATUAL do Linx (PRODUTO_CORES.CUSTO_REPOSICAO1 da cor; sem ele,
 *   PRODUTOS.CUSTO_REPOSICAO1). Kit = soma do custo dos componentes.
 * - Sem vínculo confirmado: tenta o SKU (e depois o código de barras) exato em
 *   PRODUTOS_BARRA — é por ele que o Linx fatura o pedido. Sem nada disso, a linha fica
 *   sem custo e quem chama decide (o relatório estima pelo CMV % dos vinculados).
 * - O Shopify da Scarf Me NÃO tem custo cadastrado: custo só pelo Linx.
 */

export type ShopifyCmvSituacao =
  | "vinculado"
  | "kit"
  | "sku"
  | "nao_linx"
  | "sem_vinculo"
  | "sem_custo"
  | "ajuste";

export interface ShopifyCmvItem {
  variantId: string;
  titulo: string;
  variante: string;
  /** Códigos Linx (um, ou vários num kit). */
  produtos: string[];
  cores: string[];
  descLinx: string;
  qtd: number;
  venda: number;
  /** Custo unitário (kit = soma dos componentes). null = sem custo conhecido. */
  custoUnit: number | null;
  cmv: number | null;
  situacao: ShopifyCmvSituacao;
  /** Atributos do 1º produto Linx (para os filtros do relatório). */
  attrs: ShopifyCmvAttrs | null;
}

export interface ShopifyCmvAttrs {
  produto: string;
  descProduto: string;
  grupo: string;
  linha: string;
  subgrupo: string;
  grade: string;
  colecao: string;
  tipo: string;
  descCor: string;
}

export interface ShopifyCmvResult {
  itens: ShopifyCmvItem[];
  netSales: number;
  frete: number;
  totalSales: number;
}

type Linha = Record<string, string | number | null>;

async function shopifyQl(company: ShopifyCompany, q: string): Promise<Linha[]> {
  const data = await shopifyGraphql<{
    shopifyqlQuery: { tableData: { rows: Linha[] } | null; parseErrors: unknown };
  }>(company, `query($q: String!) { shopifyqlQuery(query: $q) { tableData { rows } parseErrors } }`, { q });
  const res = data.shopifyqlQuery;
  if (!res?.tableData) {
    const erros = res?.parseErrors;
    throw new Error(`ShopifyQL sem dados${erros ? `: ${JSON.stringify(erros).slice(0, 300)}` : ""}`);
  }
  return res.tableData.rows ?? [];
}

const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const soDigitos = (v: unknown) => String(v ?? "").replace(/\D/g, "");
const up = (s: unknown) => String(s ?? "").trim().toUpperCase();
const numKey = (s: string) => (/^\d+$/.test(s) ? String(Number(s)) : s);

/** SKU/código de barras das variantes que não têm vínculo (lotes de 100 ids). */
async function fetchSkus(company: ShopifyCompany, ids: string[]) {
  const out = new Map<string, { sku: string | null; barcode: string | null }>();
  for (let i = 0; i < ids.length; i += 100) {
    const lote = ids.slice(i, i + 100).map((id) => `gid://shopify/ProductVariant/${id}`);
    const data = await shopifyGraphql<{
      nodes: Array<{ id: string; sku: string | null; barcode: string | null } | null>;
    }>(company, `query($ids:[ID!]!){nodes(ids:$ids){... on ProductVariant{id sku barcode}}}`, { ids: lote });
    for (const n of data.nodes ?? []) {
      if (n?.id) out.set(n.id.split("/").pop() ?? "", { sku: n.sku, barcode: n.barcode });
    }
  }
  return out;
}

interface LinxProd {
  produto: string;
  descProduto: string;
  grupo: string;
  linha: string;
  subgrupo: string;
  grade: string;
  colecao: string;
  tipo: string;
  custo: number;
}

async function fetchLinxProdutos(produtos: string[]) {
  const prods = new Map<string, LinxProd>();
  const cores = new Map<string, { descCor: string; custo: number }>();
  const lista = Array.from(new Set(produtos.map(up).filter(Boolean)));
  for (let i = 0; i < lista.length; i += 500) {
    const lote = lista.slice(i, i + 500);
    await withRequest(async (request) => {
      lote.forEach((p, k) => request.input(`p${k}`, sql.VarChar, p));
      const ph = lote.map((_, k) => `@p${k}`).join(", ");
      const rp = await request.query<Record<string, unknown>>(`
        SELECT UPPER(LTRIM(RTRIM(PRODUTO))) AS PRODUTO,
               LTRIM(RTRIM(ISNULL(DESC_PRODUTO, ''))) AS DESC_PRODUTO,
               UPPER(LTRIM(RTRIM(ISNULL(GRUPO_PRODUTO, '')))) AS GRUPO,
               UPPER(LTRIM(RTRIM(ISNULL(LINHA, '')))) AS LINHA,
               UPPER(LTRIM(RTRIM(ISNULL(SUBGRUPO_PRODUTO, '')))) AS SUBGRUPO,
               UPPER(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, GRADE), '')))) AS GRADE,
               UPPER(LTRIM(RTRIM(ISNULL(COLECAO, '')))) AS COLECAO,
               UPPER(LTRIM(RTRIM(ISNULL(TIPO_PRODUTO, '')))) AS TIPO,
               ISNULL(CUSTO_REPOSICAO1, 0) AS CUSTO
          FROM PRODUTOS WITH (NOLOCK)
         WHERE UPPER(LTRIM(RTRIM(PRODUTO))) IN (${ph})`);
      for (const r of rp.recordset) {
        prods.set(String(r.PRODUTO), {
          produto: String(r.PRODUTO),
          descProduto: String(r.DESC_PRODUTO ?? ""),
          grupo: String(r.GRUPO ?? ""),
          linha: String(r.LINHA ?? ""),
          subgrupo: String(r.SUBGRUPO ?? ""),
          grade: String(r.GRADE ?? ""),
          colecao: String(r.COLECAO ?? ""),
          tipo: String(r.TIPO ?? ""),
          custo: num(r.CUSTO),
        });
      }
      const rc = await request.query<Record<string, unknown>>(`
        SELECT UPPER(LTRIM(RTRIM(PRODUTO))) AS PRODUTO, LTRIM(RTRIM(COR_PRODUTO)) AS COR,
               LTRIM(RTRIM(ISNULL(DESC_COR_PRODUTO, ''))) AS DESC_COR, ISNULL(CUSTO_REPOSICAO1, 0) AS CUSTO
          FROM PRODUTO_CORES WITH (NOLOCK)
         WHERE UPPER(LTRIM(RTRIM(PRODUTO))) IN (${ph})`);
      for (const r of rc.recordset) {
        cores.set(`${r.PRODUTO}|${numKey(up(r.COR))}`, { descCor: String(r.DESC_COR ?? ""), custo: num(r.CUSTO) });
      }
    });
  }
  return { prods, cores };
}

async function fetchBarras(codigos: string[]) {
  const out = new Map<string, { produto: string; cor: string }>();
  const lista = Array.from(new Set(codigos.map((c) => c.trim()).filter(Boolean)));
  for (let i = 0; i < lista.length; i += 500) {
    const lote = lista.slice(i, i + 500);
    await withRequest(async (request) => {
      lote.forEach((c, k) => request.input(`c${k}`, sql.VarChar, c));
      const ph = lote.map((_, k) => `@c${k}`).join(", ");
      const r = await request.query<Record<string, unknown>>(`
        SELECT LTRIM(RTRIM(CODIGO_BARRA)) AS CB, UPPER(LTRIM(RTRIM(PRODUTO))) AS PRODUTO, LTRIM(RTRIM(COR_PRODUTO)) AS COR
          FROM PRODUTOS_BARRA WITH (NOLOCK)
         WHERE LTRIM(RTRIM(CODIGO_BARRA)) IN (${ph})`);
      for (const row of r.recordset) out.set(String(row.CB), { produto: String(row.PRODUTO), cor: String(row.COR ?? "") });
    });
  }
  return out;
}

/**
 * Venda + CMV do Shopify no período (datas yyyy-mm-dd, fim INCLUSIVO, fuso da loja).
 */
export async function fetchShopifyCmv(
  company: ShopifyCompany,
  inicio: string,
  fimInclusivo: string
): Promise<ShopifyCmvResult> {
  const periodo = `SINCE ${inicio} UNTIL ${fimInclusivo}`;
  const [linhas, totais] = await Promise.all([
    shopifyQl(
      company,
      `FROM sales SHOW net_sales, net_items_sold GROUP BY product_variant_id, product_title, product_variant_title ${periodo} LIMIT 100000`
    ),
    shopifyQl(company, `FROM sales SHOW net_sales, shipping_charges, total_sales ${periodo}`),
  ]);
  const t = totais[0] ?? {};

  const mapa = await listVariantMaps(company);
  const mapaPorId = new Map<string, ShopifyVariantMapRow>();
  for (const [id, m] of mapa) mapaPorId.set(soDigitos(id), m);

  // 1) Resolve cada variante: vínculo confirmado → componentes/produto; senão, SKU.
  type Alvo = { produto: string; cor: string };
  const resolvidos = new Map<string, { alvos: Alvo[]; situacao: ShopifyCmvSituacao }>();
  const semVinculo: string[] = [];
  for (const l of linhas) {
    const id = soDigitos(l.product_variant_id);
    if (!id || resolvidos.has(id)) continue;
    const m = mapaPorId.get(id);
    if (m?.status === "vinculado") {
      if (m.componentes && m.componentes.length > 0) {
        resolvidos.set(id, {
          alvos: m.componentes.map((c) => ({ produto: up(c.produto), cor: String(c.cor ?? "") })),
          situacao: "kit",
        });
        continue;
      }
      if (m.produto) {
        resolvidos.set(id, { alvos: [{ produto: up(m.produto), cor: String(m.cor_produto ?? "") }], situacao: "vinculado" });
        continue;
      }
    }
    if (m?.status === "nao_linx") {
      resolvidos.set(id, { alvos: [], situacao: "nao_linx" });
      continue;
    }
    semVinculo.push(id);
  }

  if (semVinculo.length > 0) {
    const skus = await fetchSkus(company, semVinculo);
    const codigosDe = (id: string) => {
      const v = skus.get(id);
      const sku = String(v?.sku ?? "").trim();
      const bar = String(v?.barcode ?? "").trim();
      return { sku: sku.split("/").map((s) => s.trim()).filter(Boolean), bar: bar.split("/").map((s) => s.trim()).filter(Boolean) };
    };
    const todos = semVinculo.flatMap((id) => {
      const c = codigosDe(id);
      return [...c.sku, ...c.bar];
    });
    const barras = await fetchBarras(todos);
    for (const id of semVinculo) {
      const c = codigosDe(id);
      // SKU primeiro (é por ele que o Linx fatura); todos os códigos do kit precisam existir.
      for (const lista of [c.sku, c.bar]) {
        if (lista.length === 0) continue;
        const alvos = lista.map((cod) => barras.get(cod)).filter((x): x is Alvo => !!x);
        if (alvos.length === lista.length) {
          resolvidos.set(id, { alvos, situacao: "sku" });
          break;
        }
      }
      if (!resolvidos.has(id)) resolvidos.set(id, { alvos: [], situacao: "sem_vinculo" });
    }
  }

  // 2) Custo e atributos no Linx.
  const produtos = Array.from(resolvidos.values()).flatMap((r) => r.alvos.map((a) => a.produto));
  const { prods, cores } = await fetchLinxProdutos(produtos);
  const custoDe = (a: Alvo): number | null => {
    const p = prods.get(a.produto);
    if (!p) return null;
    const c = cores.get(`${a.produto}|${numKey(up(a.cor))}`);
    const v = c && c.custo > 0 ? c.custo : p.custo;
    return v > 0 ? v : null;
  };

  const itens: ShopifyCmvItem[] = linhas.map((l) => {
    const id = soDigitos(l.product_variant_id);
    const qtd = num(l.net_items_sold);
    const venda = num(l.net_sales);
    const base = {
      variantId: id,
      titulo: String(l.product_title ?? ""),
      variante: String(l.product_variant_title ?? ""),
      qtd,
      venda,
    };
    if (!id) {
      // Linha sem produto: estorno/edição que o Shopify lança sem item.
      return { ...base, produtos: [], cores: [], descLinx: "", custoUnit: null, cmv: null, situacao: "ajuste" as const, attrs: null };
    }
    const r = resolvidos.get(id) ?? { alvos: [], situacao: "sem_vinculo" as ShopifyCmvSituacao };
    if (r.alvos.length === 0) {
      return { ...base, produtos: [], cores: [], descLinx: "", custoUnit: null, cmv: null, situacao: r.situacao, attrs: null };
    }
    const custos = r.alvos.map(custoDe);
    const custoUnit = custos.every((c) => c != null) ? custos.reduce<number>((s, c) => s + (c ?? 0), 0) : null;
    const p0 = prods.get(r.alvos[0]!.produto);
    const c0 = cores.get(`${r.alvos[0]!.produto}|${numKey(up(r.alvos[0]!.cor))}`);
    const descLinx = r.alvos
      .map((a) => {
        const p = prods.get(a.produto);
        const c = cores.get(`${a.produto}|${numKey(up(a.cor))}`);
        return [p?.descProduto, c?.descCor].filter(Boolean).join(" / ");
      })
      .join(" + ");
    return {
      ...base,
      produtos: r.alvos.map((a) => a.produto),
      cores: r.alvos.map((a) => a.cor),
      descLinx,
      custoUnit,
      cmv: custoUnit != null ? custoUnit * qtd : null,
      situacao: custoUnit != null ? r.situacao : "sem_custo",
      attrs: p0
        ? {
            produto: p0.produto,
            descProduto: p0.descProduto,
            grupo: p0.grupo,
            linha: p0.linha,
            subgrupo: p0.subgrupo,
            grade: p0.grade,
            colecao: p0.colecao,
            tipo: p0.tipo,
            descCor: c0?.descCor ?? "",
          }
        : null,
    };
  });

  return {
    itens,
    netSales: num(t.net_sales),
    frete: num(t.shipping_charges),
    totalSales: num(t.total_sales),
  };
}
