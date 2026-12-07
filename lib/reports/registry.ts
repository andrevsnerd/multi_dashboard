import type { CompanyKey } from "@/lib/config/company";
import type { ReportPresetDef, ReportTypeMeta } from "./types";
import {
  buildVendasFaturamentoPresets,
  vendasFaturamentoMeta,
  VENDAS_FATURAMENTO_ID,
} from "./vendas-faturamento";
import { buildEstoqueRedePresets, estoqueRedeMeta, ESTOQUE_REDE_ID } from "./estoque-rede";
import {
  buildProdutosParadosPresets,
  produtosParadosMeta,
  PRODUTOS_PARADOS_ID,
} from "./produtos-parados";
import {
  buildProdutosCadastroPresets,
  produtosCadastroMeta,
  PRODUTOS_CADASTRO_ID,
} from "./produtos-cadastro";
import {
  buildVendasHistoricoPresets,
  vendasHistoricoMeta,
  VENDAS_HISTORICO_ID,
} from "./vendas-historico";
import {
  buildCompraSugeridaAbcPresets,
  compraSugeridaAbcMeta,
  COMPRA_SUGERIDA_ABC_ID,
} from "./compra-sugerida-abc";
import {
  buildClientesFilialPresets,
  clientesFilialMeta,
  CLIENTES_FILIAL_ID,
} from "./clientes-filial";
import {
  buildProjecaoVendasPresets,
  projecaoVendasMeta,
  PROJECAO_VENDAS_ID,
} from "./projecao-vendas";
import {
  buildCustosDefeitosPresets,
  custosDefeitosMeta,
  CUSTOS_DEFEITOS_ID,
} from "./custos-defeitos";
import {
  buildEstoqueInventarioPresets,
  estoqueInventarioMeta,
  ESTOQUE_INVENTARIO_ID,
} from "./estoque-inventario";
import { buildTicketsPresets, ticketsMeta, TICKETS_ID } from "./tickets";
import {
  buildVendasPorPrecoPresets,
  vendasPorPrecoMeta,
  VENDAS_POR_PRECO_ID,
} from "./vendas-por-preco";
import {
  buildRankingVendedoresPresets,
  rankingVendedoresMeta,
  RANKING_VENDEDORES_ID,
} from "./ranking-vendedores";
import { buildCmvPresets, cmvMeta, CMV_ID } from "./cmv";
import {
  buildContasReceberPresets,
  contasReceberMeta,
  CONTAS_RECEBER_ID,
} from "./contas-receber";

/**
 * Registry PURO de tipos de análise (apenas metadados/colunas/presets).
 * Importável no client. Os fetchers que tocam o banco ficam em
 * `registry.server.ts`.
 *
 * Para adicionar uma nova análise (entradas, estoque, ...): crie um módulo
 * com seu `ReportTypeMeta`, registre aqui e registre o fetcher em
 * `registry.server.ts`.
 */
export const REPORT_TYPES: ReportTypeMeta[] = [
  vendasFaturamentoMeta,
  vendasHistoricoMeta,
  estoqueRedeMeta,
  produtosParadosMeta,
  produtosCadastroMeta,
  compraSugeridaAbcMeta,
  clientesFilialMeta,
  ticketsMeta,
  vendasPorPrecoMeta,
  rankingVendedoresMeta,
  cmvMeta,
  contasReceberMeta,
  projecaoVendasMeta,
  custosDefeitosMeta,
  estoqueInventarioMeta,
];

export function getReportMeta(id: string): ReportTypeMeta | undefined {
  return REPORT_TYPES.find((r) => r.id === id);
}

/**
 * Presets padrão de uma análise para uma empresa. Alguns presets variam por empresa
 * (ex.: colunas líderes Grupo / Linha+Subgrupo+Grade no vendas-faturamento).
 */
export function getDefaultPresets(id: string, companyKey: CompanyKey): ReportPresetDef[] {
  if (id === VENDAS_FATURAMENTO_ID) {
    return buildVendasFaturamentoPresets(companyKey);
  }
  if (id === ESTOQUE_REDE_ID) {
    return buildEstoqueRedePresets(companyKey);
  }
  if (id === PRODUTOS_PARADOS_ID) {
    return buildProdutosParadosPresets(companyKey);
  }
  if (id === PRODUTOS_CADASTRO_ID) {
    return buildProdutosCadastroPresets(companyKey);
  }
  if (id === VENDAS_HISTORICO_ID) {
    return buildVendasHistoricoPresets();
  }
  if (id === COMPRA_SUGERIDA_ABC_ID) {
    return buildCompraSugeridaAbcPresets(companyKey);
  }
  if (id === CLIENTES_FILIAL_ID) {
    return buildClientesFilialPresets();
  }
  if (id === PROJECAO_VENDAS_ID) {
    return buildProjecaoVendasPresets(companyKey);
  }
  if (id === CUSTOS_DEFEITOS_ID) {
    return buildCustosDefeitosPresets();
  }
  if (id === ESTOQUE_INVENTARIO_ID) {
    return buildEstoqueInventarioPresets();
  }
  if (id === TICKETS_ID) {
    return buildTicketsPresets();
  }
  if (id === VENDAS_POR_PRECO_ID) {
    return buildVendasPorPrecoPresets();
  }
  if (id === RANKING_VENDEDORES_ID) {
    return buildRankingVendedoresPresets();
  }
  if (id === CMV_ID) {
    return buildCmvPresets();
  }
  if (id === CONTAS_RECEBER_ID) {
    return buildContasReceberPresets();
  }
  return getReportMeta(id)?.defaultPresets ?? [];
}

export { VENDAS_FATURAMENTO_ID };
