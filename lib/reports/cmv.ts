import type { ReportColumnDef, ReportPresetDef, ReportTypeMeta } from "./types";

export const CMV_ID = "cmv";

/** Campo oculto de cada linha: o papel dela no relatório (o export monta as seções por ele). */
export const CMV_TIPO_FIELD = "__cmvTipo";
export type CmvLinhaTipo =
  | "loja"
  | "ecom_vinculado"
  | "ecom_estimado"
  | "ecom_ajuste"
  | "ecom_frete"
  | "ecom_nf"
  /** Filial e-commerce do Linx (já faturado) ao lado do Shopify — referência, fora do total. */
  | "ecom_linx_ref";

/** sideTables: venda do Shopify item a item (2ª aba do XLSX). */
export const CMV_SIDE_ITENS = "cmvShopifyItens";
/** sideTables: 1 linha com a fonte do e-commerce, totais do Shopify e avisos. */
export const CMV_SIDE_INFO = "cmvInfo";

/**
 * Catálogo da análise "CMV". Grão = FILIAL (lojas) + as linhas do e-commerce. As chaves
 * batem com `fetchCmv` ([lib/repositories/reportCmv.ts](../repositories/reportCmv.ts)).
 * Percentuais em pontos (17,4 = 17,4%).
 */
export const CMV_COLUMNS: ReportColumnDef[] = [
  { key: "CANAL", defaultLabel: "Canal", type: "text" },
  { key: "FILIAL", defaultLabel: "Filial", type: "text" },
  { key: "RECEITA", defaultLabel: "Receita líquida", type: "currency" },
  { key: "PECAS", defaultLabel: "Peças", type: "int" },
  { key: "CMV", defaultLabel: "CMV", type: "currency" },
  { key: "CMV_PCT", defaultLabel: "CMV %", type: "percent" },
  { key: "MARGEM", defaultLabel: "Margem bruta", type: "currency" },
  { key: "MARGEM_PCT", defaultLabel: "Margem %", type: "percent" },
  { key: "MARKUP", defaultLabel: "Markup", type: "number" },
];

const col = (key: string) => ({
  key,
  label: CMV_COLUMNS.find((c) => c.key === key)?.defaultLabel ?? key,
});

const CMV_PRESETS: ReportPresetDef[] = [
  {
    id: "builtin-cmv",
    name: "CMV por filial",
    builtin: true,
    columns: CMV_COLUMNS.map((c) => col(c.key)),
  },
];

export function buildCmvPresets(): ReportPresetDef[] {
  return CMV_PRESETS;
}

export const cmvMeta: ReportTypeMeta = {
  id: CMV_ID,
  label: "CMV (custo da mercadoria vendida)",
  fileSlug: "cmv",
  description:
    "Receita, CMV, margem e markup por loja e do e-commerce. Lojas: venda pela regra oficial (com trocas) e CMV pelo custo gravado em cada venda, com as trocas abatendo. E-commerce da Scarf Me: venda do Shopify (inclui o que ainda não foi faturado; receita = Vendas totais, com o frete com custo zero) e custo do Linx pelo vínculo Shopify → Linx; variante sem vínculo entra com CMV estimado. Na Scarf Me aparece também a filial E-COMMERCE do Linx (o que já foi faturado, com o custo exato da NF), como referência fora do total. NERD: notas de e-commerce emitidas pela Matriz. Com filtro de produto, frete e itens sem vínculo ficam de fora. O XLSX sai no formato do relatório de CMV, com a aba do Shopify item a item.",
  supportedFilters: [
    "periodo",
    "filial",
    "grupo",
    "linha",
    "subgrupo",
    "grade",
    "colecao",
    "cor",
    "tipo",
    "nome",
    "produtos",
  ],
  columns: CMV_COLUMNS,
  defaultPresets: CMV_PRESETS,
  // Grão de filial, não produto × cor: sem fornecedor, enrichers nem coluna "Código de barra".
  productBased: false,
};
