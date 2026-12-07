import { fetchFilialProdutoSales, type FilialProdutoSalesRow } from "@/lib/repositories/performance";
import { getFilialGroupMembers, getFilialLabelForDisplay, VAREJO_VALUE } from "@/lib/config/company";
import { liveNameForIncoming, resolveCompanyLive } from "@/lib/server/company-live";
import { fetchShopifyCmv, type ShopifyCmvItem, type ShopifyCmvResult } from "@/lib/shopify/cmv";
import { isShopifyCompany } from "@/lib/shopify/config";
import { normalizeRangeForQuery } from "@/lib/utils/date";
import {
  CMV_SIDE_INFO,
  CMV_SIDE_ITENS,
  CMV_TIPO_FIELD,
  type CmvLinhaTipo,
} from "@/lib/reports/cmv";
import type { ReportFilters, ReportResult, ReportRow, ReportSummaryMetric } from "@/lib/reports/types";

/**
 * Análise "CMV" (custo da mercadoria vendida) — o mesmo relatório montado à mão para o dono
 * em 01/12/2026, agora no Gerador.
 *
 * LOJAS: `fetchFilialProdutoSales` (função canônica de venda por filial, regra "com trocas"),
 * que devolve também o `cmv` = Σ QTDE × custo GRAVADO na venda, com as trocas abatendo pelo
 * custo gravado na troca. Bate com o relatório de vendas do Linx (SalesProductsBalance).
 *
 * E-COMMERCE:
 * - Scarf Me: UMA fonte, escolhida na tela (`cmvEcomFonte`, nunca as duas juntas — pedido
 *   do dono, 07/12/2026):
 *   · "linx" (PADRÃO): notas já faturadas da filial E-COMMERCE (regra canônica do
 *     e-commerce), CMV exato pelo custo da NF (CUSTO_NA_DATA).
 *   · "shopify": venda por variante × custo do Linx pelo vínculo do sistema
 *     (`fetchShopifyCmv`) — inclui o que ainda não foi faturado, mas o CMV é aproximado.
 *     Receita = "Vendas totais" do Shopify: produtos + frete (frete com CMV zero). Variante
 *     sem vínculo nem SKU conhecido entra com CMV estimado pelo CMV % dos vinculados.
 *     Se o Shopify falhar, cai para as notas do Linx e avisa.
 * - NERD: não tem e-commerce no cadastro de filiais; as notas de venda de e-commerce
 *   (100.02/100.022) saem da MATRIZ, e entram como "E-COMMERCE (NFs Matriz)".
 *
 * Filtros de produto (grupo, linha, subgrupo, grade, coleção, cor, tipo, nome, produtos)
 * valem nas lojas (na própria consulta canônica) e no Shopify (pelo produto Linx vinculado).
 * Com filtro de produto, o frete, os ajustes sem produto e as variantes sem vínculo ficam
 * de fora — não dá para dizer a que produto pertencem.
 */

const round2 = (n: number) => Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;

const SITUACAO_LABEL: Record<ShopifyCmvItem["situacao"], string> = {
  vinculado: "Vinculada",
  kit: "Vinculada (kit)",
  sku: "Pelo SKU (variante sem vínculo no mapa)",
  nao_linx: "Não é produto Linx",
  sem_vinculo: "Sem vínculo — CMV estimado",
  sem_custo: "Vinculada, sem custo no Linx — CMV estimado",
  ajuste: "Ajuste sem produto (estorno/edição)",
};

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function norm(s: unknown): string {
  return String(s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toUpperCase();
}

function linha(
  tipo: CmvLinhaTipo,
  canal: string,
  filial: string,
  receita: number,
  pecas: number | null,
  cmv: number
): ReportRow {
  const margem = receita - cmv;
  return {
    [CMV_TIPO_FIELD]: tipo,
    CANAL: canal,
    FILIAL: filial,
    RECEITA: round2(receita),
    PECAS: pecas == null ? null : Math.round(pecas),
    CMV: round2(cmv),
    CMV_PCT: receita !== 0 ? round2((cmv / receita) * 100) : 0,
    MARGEM: round2(margem),
    MARGEM_PCT: receita !== 0 ? round2((margem / receita) * 100) : 0,
    MARKUP: cmv !== 0 ? round2(receita / cmv) : 0,
  };
}

export async function fetchCmv(filters: ReportFilters): Promise<ReportResult> {
  const company = await resolveCompanyLive(filters.company);
  if (!company) return { rows: [], total: 0, truncated: false };

  const range = normalizeRangeForQuery({ start: filters.start, end: filters.end });
  // Fim INCLUSIVO em yyyy-mm-dd (o range normalizado tem fim exclusivo à meia-noite UTC).
  const inicioYmd = ymd(range.start);
  const fimYmd = ymd(new Date(range.end.getTime() - 24 * 3600 * 1000));

  const sales = company.filialFilters.sales ?? [];
  const ecomSet = new Set(company.ecommerceFilials ?? []);
  let posMembers = sales.filter((f) => !ecomSet.has(f));
  // NERD: as NFs de e-commerce saem da matriz (filial só de estoque, fora de `sales`).
  const nerdEcomNames =
    company.key === "nerd"
      ? (company.filialFilters.inventory ?? []).filter((f) => !sales.includes(f))
      : [];
  let incluiEcommerce = true;

  // Filial escolhida: loja (grupo inteiro), e-commerce, ou "Varejo" (todas as lojas).
  if (filters.filial) {
    if (filters.filial === VAREJO_VALUE) {
      incluiEcommerce = false;
    } else {
      const live = (await liveNameForIncoming(filters.filial)) ?? filters.filial;
      const membros = getFilialGroupMembers(company, live);
      if (membros.some((m) => ecomSet.has(m))) {
        posMembers = [];
      } else {
        posMembers = membros;
        incluiEcommerce = false;
      }
    }
  }

  const dimensoes = {
    grupos: filters.grupos,
    linhas: filters.linhas,
    subgrupos: filters.subgrupos,
    grades: filters.grades,
    colecoes: filters.colecoes,
    cores: filters.cores,
    tipos: filters.tipos,
  };
  const produtoIds = filters.produtoIds ?? (filters.produtoId ? [filters.produtoId] : null);
  const termo = (filters.produtoSearchTerm ?? "").trim();
  const filtroProduto =
    [filters.grupos, filters.linhas, filters.subgrupos, filters.grades, filters.colecoes, filters.cores, filters.tipos]
      .some((v) => (v ?? []).length > 0) ||
    (produtoIds ?? []).length > 0 ||
    termo.length >= 2;

  const temEcomLinx = incluiEcommerce && (company.ecommerceFilials ?? []).length > 0;
  const usaShopify =
    temEcomLinx && filters.cmvEcomFonte === "shopify" && company.key === "scarfme" && isShopifyCompany(company.key);
  const nerdEcom = incluiEcommerce && nerdEcomNames.length > 0 ? nerdEcomNames : [];

  const opcoes = {
    groupByFilial: true,
    groupByCor: (filters.cores ?? []).length > 0,
    includePrevious: false,
    limit: 0,
    produtoIds,
    produtoSearchTerm: termo || null,
    dimensoes,
  };

  let shopify: ShopifyCmvResult | null = null;
  let shopifyErro: string | null = null;
  const buscaEcomLinx = () =>
    fetchFilialProdutoSales(company.key, [], company.ecommerceFilials ?? [], range, "month", opcoes);
  const [linxRows, shopifyRes, ecomLinxPadrao] = await Promise.all([
    fetchFilialProdutoSales(company.key, posMembers, nerdEcom, range, "month", opcoes),
    usaShopify
      ? fetchShopifyCmv("scarfme", inicioYmd, fimYmd).catch((e: unknown) => {
          shopifyErro = e instanceof Error ? e.message : String(e);
          return null;
        })
      : Promise.resolve(null),
    temEcomLinx && !usaShopify ? buscaEcomLinx() : Promise.resolve(null),
  ]);
  shopify = shopifyRes;

  // E-commerce pelo LINX: escolha padrão, ou plano B quando o Shopify não respondeu.
  const ecomPeloLinx = temEcomLinx && !shopify;
  const linxEcomRows: FilialProdutoSalesRow[] = ecomPeloLinx
    ? (ecomLinxPadrao ?? (await buscaEcomLinx()))
    : [];
  const linxEcomTot = linxEcomRows.reduce(
    (s, r) => ({ receita: s.receita + r.vendas, pecas: s.pecas + r.qtde, cmv: s.cmv + (r.cmv ?? 0) }),
    { receita: 0, pecas: 0, cmv: 0 }
  );

  // ── Lojas: agrega produto × filial em filial de exibição (grupos viram uma loja só) ──
  const nerdEcomSet = new Set(nerdEcom.map((f) => f.trim()));
  const lojas = new Map<string, { receita: number; pecas: number; cmv: number }>();
  const nerdEcomTot = { receita: 0, pecas: 0, cmv: 0 };
  for (const r of linxRows) {
    const raw = (r.filial ?? "").trim();
    if (nerdEcomSet.has(raw)) {
      nerdEcomTot.receita += r.vendas;
      nerdEcomTot.pecas += r.qtde;
      nerdEcomTot.cmv += r.cmv ?? 0;
      continue;
    }
    const label = getFilialLabelForDisplay(company, raw) || raw;
    const acc = lojas.get(label) ?? { receita: 0, pecas: 0, cmv: 0 };
    acc.receita += r.vendas;
    acc.pecas += r.qtde;
    acc.cmv += r.cmv ?? 0;
    lojas.set(label, acc);
  }

  const rows: ReportRow[] = [];
  for (const [label, v] of Array.from(lojas.entries()).sort((a, b) => b[1].receita - a[1].receita)) {
    if (v.receita === 0 && v.pecas === 0 && v.cmv === 0) continue;
    rows.push(linha("loja", "Lojas", label, v.receita, v.pecas, v.cmv));
  }

  // ── E-commerce ──
  const itensRows: ReportRow[] = [];
  let fonteEcom: "shopify" | "linx" | "linx-fallback" | "nerd-matriz" | "nenhum" = "nenhum";
  if (shopify) {
    fonteEcom = "shopify";
    const passa = (it: ShopifyCmvItem): boolean => {
      if (!filtroProduto) return true;
      const a = it.attrs;
      if (!a) return false;
      const em = (lista: string[] | null | undefined, valor: string) =>
        (lista ?? []).length === 0 || (lista ?? []).some((x) => norm(x) === norm(valor));
      if (!em(filters.grupos, a.grupo)) return false;
      if (!em(filters.linhas, a.linha)) return false;
      if (!em(filters.subgrupos, a.subgrupo)) return false;
      if (!em(filters.grades, a.grade)) return false;
      if (!em(filters.colecoes, a.colecao)) return false;
      if (!em(filters.tipos, a.tipo)) return false;
      if (!em(filters.cores, a.descCor)) return false;
      if ((produtoIds ?? []).length > 0 && !(produtoIds ?? []).some((p) => norm(p) === norm(a.produto))) return false;
      if (termo.length >= 2 && !norm(a.descProduto).includes(norm(termo))) return false;
      return true;
    };
    const itens = shopify.itens.filter(passa);
    const comCusto = itens.filter((i) => i.cmv != null);
    const semProduto = itens.filter((i) => i.situacao === "ajuste" || i.situacao === "nao_linx");
    const estimar = itens.filter((i) => i.cmv == null && i.situacao !== "ajuste" && i.situacao !== "nao_linx");
    const soma = (lista: ShopifyCmvItem[], f: (i: ShopifyCmvItem) => number) => lista.reduce((s, i) => s + f(i), 0);
    const vendaMap = soma(comCusto, (i) => i.venda);
    const cmvMap = soma(comCusto, (i) => i.cmv ?? 0);
    const pctMap = vendaMap !== 0 ? cmvMap / vendaMap : 0;

    rows.push(linha("ecom_vinculado", "E-commerce", "Shopify — itens vinculados ao Linx", vendaMap, soma(comCusto, (i) => i.qtd), cmvMap));
    if (estimar.length > 0) {
      const v = soma(estimar, (i) => i.venda);
      rows.push(linha("ecom_estimado", "E-commerce", "Shopify — itens sem vínculo (CMV estimado)", v, soma(estimar, (i) => i.qtd), v * pctMap));
    }
    if (semProduto.length > 0) {
      const v = soma(semProduto, (i) => i.venda);
      if (Math.abs(v) >= 0.005) {
        rows.push(linha("ecom_ajuste", "E-commerce", "Shopify — ajustes sem produto (estorno/edição)", v, soma(semProduto, (i) => i.qtd), 0));
      }
    }
    if (!filtroProduto && shopify.frete !== 0) {
      rows.push(linha("ecom_frete", "E-commerce", "Shopify — frete cobrado (sem custo de mercadoria)", shopify.frete, null, 0));
    }

    for (const i of itens.slice().sort((a, b) => b.venda - a.venda)) {
      const estimado = i.cmv == null && i.situacao !== "ajuste" && i.situacao !== "nao_linx";
      itensRows.push({
        PRODUTO_SHOPIFY: i.titulo,
        VARIANTE: i.variante,
        CODIGO_LINX: i.produtos.join(" + "),
        COR_LINX: i.cores.join(" + "),
        DESC_LINX: i.descLinx,
        PECAS: i.qtd,
        VENDA: round2(i.venda),
        CUSTO_UNIT: i.custoUnit == null ? null : round2(i.custoUnit),
        CMV: i.cmv != null ? round2(i.cmv) : estimado ? round2(i.venda * pctMap) : 0,
        SITUACAO: SITUACAO_LABEL[i.situacao],
        ESTIMADO: estimado ? 1 : 0,
      });
    }
  } else if (ecomPeloLinx) {
    fonteEcom = usaShopify ? "linx-fallback" : "linx";
    if (linxEcomTot.receita !== 0 || linxEcomTot.cmv !== 0 || linxEcomTot.pecas !== 0) {
      rows.push(
        linha(
          "ecom_nf",
          "E-commerce",
          usaShopify ? "E-COMMERCE (notas faturadas no Linx — Shopify indisponível)" : "E-COMMERCE (notas faturadas no Linx)",
          linxEcomTot.receita,
          linxEcomTot.pecas,
          linxEcomTot.cmv
        )
      );
    }
  } else if (nerdEcom.length > 0 && (nerdEcomTot.receita !== 0 || nerdEcomTot.cmv !== 0)) {
    fonteEcom = "nerd-matriz";
    rows.push(linha("ecom_nf", "E-commerce", "E-COMMERCE (NFs Matriz)", nerdEcomTot.receita, nerdEcomTot.pecas, nerdEcomTot.cmv));
  }

  // ── KPIs (somam TODAS as linhas, inclusive as negativas — regra de venda) ──
  const receita = rows.reduce((s, r) => s + Number(r.RECEITA ?? 0), 0);
  const cmv = rows.reduce((s, r) => s + Number(r.CMV ?? 0), 0);
  const pecas = rows.reduce((s, r) => s + Number(r.PECAS ?? 0), 0);
  const summary: ReportSummaryMetric[] = [
    { label: "Receita", value: round2(receita), format: "currency" },
    { label: "CMV", value: round2(cmv), format: "currency" },
    { label: "CMV %", value: receita !== 0 ? round2((cmv / receita) * 100) : 0, format: "number" },
    { label: "Margem bruta", value: round2(receita - cmv), format: "currency" },
    { label: "Markup", value: cmv !== 0 ? round2(receita / cmv) : 0, format: "number" },
    { label: "Peças", value: Math.round(pecas), format: "int" },
  ];

  const info: ReportRow = {
    fonteEcom,
    filtroProduto: filtroProduto ? 1 : 0,
    shopifyErro,
    netSales: shopify ? round2(shopify.netSales) : null,
    frete: shopify ? round2(shopify.frete) : null,
    totalSales: shopify ? round2(shopify.totalSales) : null,
    semCustoLojas: null,
  };

  return {
    rows,
    total: rows.length,
    truncated: false,
    summary,
    sideTables: { [CMV_SIDE_ITENS]: itensRows, [CMV_SIDE_INFO]: [info] },
  };
}
