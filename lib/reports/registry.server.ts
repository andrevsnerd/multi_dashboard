import "server-only";

import { fetchVendasFaturamento } from "@/lib/repositories/reportVendas";
import { fetchEstoqueRede } from "@/lib/repositories/reportEstoque";
import { fetchProdutosParados } from "@/lib/repositories/reportProdutosParados";
import { fetchProdutosCadastro } from "@/lib/repositories/reportProdutosCadastro";
import { fetchVendasHistorico } from "@/lib/repositories/reportVendasHistorico";
import { fetchCompraSugeridaAbc } from "@/lib/repositories/reportCompraSugeridaAbc";
import { fetchClientesFilial } from "@/lib/repositories/reportClientesFilial";
import { fetchProjecaoVendas } from "@/lib/repositories/reportProjecaoVendas";
import { fetchTickets } from "@/lib/repositories/reportTickets";
import { fetchVendasPorPreco } from "@/lib/repositories/reportVendasPorPreco";
import { fetchRankingVendedores } from "@/lib/repositories/reportRankingVendedores";
import { fetchCmv } from "@/lib/repositories/reportCmv";
import { fetchContasReceber } from "@/lib/repositories/reportContasReceber";
import { fetchMenorCodigoBarra } from "@/lib/repositories/products";
import { listFornecedoresByCompany } from "@/lib/utils/fornecedores-store";
import { productMatchesFornecedor } from "@/lib/utils/fornecedor-matcher";
import { runEnricher } from "./enrich.server";
import { canonicalKey, decodeRowMembros, ROW_COR_FIELD, ROW_MEMBROS_FIELD } from "./keys";
import { NATIVE_SOURCE, type SourceId } from "./column-sources";
import type { ReportColumnDef, ReportFilters, ReportResult } from "./types";
import { VENDAS_FATURAMENTO_ID } from "./vendas-faturamento";
import { ESTOQUE_REDE_ID } from "./estoque-rede";
import { PRODUTOS_PARADOS_ID } from "./produtos-parados";
import { PRODUTOS_CADASTRO_ID } from "./produtos-cadastro";
import { VENDAS_HISTORICO_ID } from "./vendas-historico";
import { COMPRA_SUGERIDA_ABC_ID } from "./compra-sugerida-abc";
import { CLIENTES_FILIAL_ID } from "./clientes-filial";
import { PROJECAO_VENDAS_ID } from "./projecao-vendas";
import { TICKETS_ID } from "./tickets";
import { VENDAS_POR_PRECO_ID } from "./vendas-por-preco";
import { RANKING_VENDEDORES_ID } from "./ranking-vendedores";
import { CMV_ID } from "./cmv";
import { CONTAS_RECEBER_ID } from "./contas-receber";
import { getReportMeta } from "./registry";

/** Progresso opcional de uma análise demorada (ex.: cálculo por loja). */
export interface ReportRunContext {
  /** Reporta avanço: itens feitos / total e uma fase opcional (ex.: "lojas"). */
  onProgress?: (done: number, total: number, phase?: string) => void;
}

export type ReportFetcher = (
  filters: ReportFilters,
  ctx?: ReportRunContext
) => Promise<ReportResult>;

/**
 * Mapa de fetchers por tipo de análise. SÓ no servidor (importa repositórios
 * que tocam o banco). Ao adicionar uma análise nova, registre o fetcher aqui.
 */
const FETCHERS: Record<string, ReportFetcher> = {
  [VENDAS_FATURAMENTO_ID]: fetchVendasFaturamento,
  [ESTOQUE_REDE_ID]: fetchEstoqueRede,
  [PRODUTOS_PARADOS_ID]: fetchProdutosParados,
  [PRODUTOS_CADASTRO_ID]: fetchProdutosCadastro,
  [VENDAS_HISTORICO_ID]: fetchVendasHistorico,
  [COMPRA_SUGERIDA_ABC_ID]: fetchCompraSugeridaAbc,
  [CLIENTES_FILIAL_ID]: fetchClientesFilial,
  [PROJECAO_VENDAS_ID]: fetchProjecaoVendas,
  [TICKETS_ID]: fetchTickets,
  [VENDAS_POR_PRECO_ID]: fetchVendasPorPreco,
  [RANKING_VENDEDORES_ID]: fetchRankingVendedores,
  [CMV_ID]: fetchCmv,
  [CONTAS_RECEBER_ID]: fetchContasReceber,
};

export function getReportFetcher(id: string): ReportFetcher | undefined {
  return FETCHERS[id];
}

/**
 * Roda a análise base e, se houver fontes extras (colunas de outras análises no preset),
 * enriquece as linhas por produto × cor. As fontes extras só preenchem suas colunas
 * específicas; o universo de linhas continua sendo o da base.
 */
export async function runReport(
  reportType: string,
  filters: ReportFilters,
  extraSources: SourceId[],
  ctx?: ReportRunContext
): Promise<ReportResult | null> {
  const base = getReportFetcher(reportType);
  if (!base) return null;

  const result = await base(filters, ctx);

  // Análises que NÃO são por produto × cor (ex.: Clientes por Filial) pulam TODO o
  // pós-processamento de produto abaixo: filtro por fornecedor, enriquecimento por
  // produto×cor e a coluna dinâmica "Código de barra" (nenhum se aplica a linhas de
  // cliente). O tipo declara isso via `productBased: false` no seu ReportTypeMeta.
  if (getReportMeta(reportType)?.productBased === false) {
    return result;
  }

  // Filtro por grupo de fornecedor (NERD): mantém só as linhas cujo produto×cor
  // pertence ao fornecedor escolhido. Aplicado antes do enriquecimento para que
  // só as linhas filtradas sejam enriquecidas. Ver lib/utils/fornecedor-matcher.ts.
  if (filters.fornecedor && filters.company) {
    const fornecedores = await listFornecedoresByCompany(filters.company);
    result.rows = result.rows.filter((row) => {
      // Linha de PRODUTO AGRUPADO: o `PRODUTO` é o rótulo do grupo e não casa com nada.
      // Vale o grupo inteiro quando QUALQUER membro real pertence ao fornecedor.
      const membros = decodeRowMembros(row[ROW_MEMBROS_FIELD]);
      if (membros.length > 0) {
        return membros.some((membro) =>
          productMatchesFornecedor(fornecedores, filters.fornecedor as string, {
            produto: membro.produto,
            cor: membro.cor ?? "",
            descricao: String(row.DESCRICAO ?? ""),
          })
        );
      }
      return productMatchesFornecedor(fornecedores, filters.fornecedor as string, {
        produto: String(row.PRODUTO ?? ""),
        cor: String(row[ROW_COR_FIELD] ?? row.COR ?? ""),
        descricao: String(row.DESCRICAO ?? ""),
      });
    });
    result.total = result.rows.length;
  }

  // Filtro de dias parado: quando ativo numa análise cuja base NÃO é parados (ex.: estoque
  // por filial), força a fonte "parados" a rodar para popular DIAS_PARADO, mesmo que a
  // coluna não esteja habilitada — o filtro abaixo precisa do valor.
  const diasCorte =
    filters.diasParadoValor != null && Number.isFinite(filters.diasParadoValor)
      ? filters.diasParadoValor
      : null;
  const sources = new Set<SourceId>(extraSources ?? []);
  if (diasCorte != null && NATIVE_SOURCE[reportType] !== "parados") {
    sources.add("parados");
  }

  for (const source of sources) {
    const enr = await runEnricher(source, filters, result.rows);
    for (const row of result.rows) {
      if (enr.defaults) Object.assign(row, enr.defaults);
      const partial = enr.byKey.get(canonicalKey(row.PRODUTO, row[ROW_COR_FIELD]));
      if (partial) Object.assign(row, partial);
    }
  }

  // Aplica o filtro de dias parado depois do enriquecimento (a base parados já filtra no
  // próprio fetcher; aqui cobre as demais análises). "lte" = até X dias; "gte" = X ou mais.
  if (diasCorte != null) {
    const modo = filters.diasParadoModo === "lte" ? "lte" : "gte";
    result.rows = result.rows.filter((row) => {
      const dv = row.DIAS_PARADO;
      if (dv == null || dv === "") return false;
      const n = Number(dv);
      if (!Number.isFinite(n)) return false;
      return modo === "lte" ? n <= diasCorte : n >= diasCorte;
    });
    result.total = result.rows.length;
  }

  // Coluna "Código de barra" no FIM de toda análise: o menor código (interno, não o EAN
  // grande), por produto×cor. Anexada como coluna dinâmica (após as colunas de filial),
  // então aparece na tabela e no export de qualquer preset.
  await appendCodigoBarra(result);

  return result;
}

const CODIGO_BARRA_COL: ReportColumnDef = {
  key: "CODIGO_BARRA",
  defaultLabel: "Código de barra",
  type: "text",
};

/** Preenche row.CODIGO_BARRA (menor código por produto×cor) e registra a coluna dinâmica. */
async function appendCodigoBarra(result: ReportResult): Promise<void> {
  if (result.rows.length === 0) return;

  // Linha de PRODUTO AGRUPADO consulta os códigos dos MEMBROS (o rótulo do grupo não existe
  // no cadastro); as demais, o próprio PRODUTO.
  const produtos = result.rows.flatMap((r) => {
    const membros = decodeRowMembros(r[ROW_MEMBROS_FIELD]);
    if (membros.length > 0) return membros.map((m) => m.produto);
    const produto = String(r.PRODUTO ?? "").trim();
    return produto ? [produto] : [];
  });
  const codigos = await fetchMenorCodigoBarra(produtos).catch(() => []);

  // Mapa por chave canônica (produto×cor) — tolerante a zero à esquerda na cor, igual aos
  // enrichers. Fallback por produto cobre linhas cuja cor não casa (ex.: cor vazia).
  const byKey = new Map<string, string>();
  const byProduto = new Map<string, string>();
  for (const c of codigos) {
    if (!c.codigoBarra) continue;
    const k = canonicalKey(c.produto, c.cor);
    if (!byKey.has(k)) byKey.set(k, c.codigoBarra);
    if (!byProduto.has(c.produto)) byProduto.set(c.produto, c.codigoBarra);
  }

  for (const row of result.rows) {
    // Grupo: o código do primeiro membro que tiver um (a cor do grupo é uma chave
    // canônica de descrição, então o match útil aqui é o do membro).
    const membros = decodeRowMembros(row[ROW_MEMBROS_FIELD]);
    if (membros.length > 0) {
      let codigo = "";
      for (const membro of membros) {
        codigo =
          byKey.get(canonicalKey(membro.produto, membro.cor)) ?? byProduto.get(membro.produto) ?? "";
        if (codigo) break;
      }
      row.CODIGO_BARRA = codigo;
      continue;
    }
    const produto = String(row.PRODUTO ?? "").trim();
    const k = canonicalKey(row.PRODUTO, row[ROW_COR_FIELD]);
    row.CODIGO_BARRA = byKey.get(k) ?? byProduto.get(produto) ?? "";
  }

  // Coluna dinâmica por ÚLTIMO (depois das colunas de filial, se houver).
  result.dynamicColumns = [...(result.dynamicColumns ?? []), CODIGO_BARRA_COL];
}
