import type { ReportColumnDef, ReportPresetDef, ReportTypeMeta } from "./types";

export const CONTAS_RECEBER_ID = "contas-receber";

/** Campo oculto de cada linha: o mês de RECEBIMENTO em "yyyy-mm" (o export ordena por ele). */
export const CR_MES_FIELD = "__mes";

/** sideTables: venda por forma de pagamento, uma linha por mês da VENDA (abas de venda do XLSX). */
export const CR_SIDE_VENDAS = "crVendaForma";
/** sideTables: 1 linha com taxas, data de corte, valores fora do período e avisos. */
export const CR_SIDE_INFO = "crInfo";
/** sideTables: conferência com a venda oficial (fetchSalesTotals), uma linha por ano. */
export const CR_SIDE_CONFERENCIA = "crConferencia";
/** sideTables: detalhe de "Outros" (boleto, duplicata, vale funcionário…) no período. */
export const CR_SIDE_OUTROS = "crOutros";

/**
 * Linhas da abertura (uma por prazo de recebimento). A chave é a coluna da linha do
 * relatório; `rotulo` é o texto da planilha (igual ao Contas_a_Receber_Lojas_2025_2026.xlsx).
 */
export const CR_CATEGORIAS = [
  { key: "DINHEIRO", rotulo: "Dinheiro  ·  no dia" },
  { key: "PIX", rotulo: "PIX  ·  no dia" },
  { key: "DEBITO", rotulo: "Cartão de débito  ·  D+1 útil" },
  { key: "CRED_VISTA", rotulo: "Crédito à vista (1x)  ·  30 dias" },
  { key: "P30", rotulo: "Crédito parcelado  ·  30 dias (1ª parcela)" },
  { key: "P60", rotulo: "Crédito parcelado  ·  60 dias" },
  { key: "P90", rotulo: "Crédito parcelado  ·  90 dias" },
  { key: "P120", rotulo: "Crédito parcelado  ·  120 dias" },
  { key: "P150", rotulo: "Crédito parcelado  ·  150 dias" },
  { key: "P180", rotulo: "Crédito parcelado  ·  180 dias" },
  { key: "OUTROS", rotulo: "Outros (boleto, duplicata, vale func.)" },
] as const;
export type CrCategoriaKey = (typeof CR_CATEGORIAS)[number]["key"];

/** Colunas da venda por forma de pagamento (sideTable CR_SIDE_VENDAS). */
export const CR_FORMAS_VENDA = [
  "DINHEIRO",
  "PIX",
  "DEBITO",
  "CRED_1X",
  "CRED_2X",
  "CRED_3X",
  "CRED_4X",
  "CRED_5X",
  "CRED_6X",
  "OUTROS",
] as const;

/**
 * Catálogo da análise. Grão = MÊS DE RECEBIMENTO (quando o dinheiro cai), não mês da venda.
 * Valores brutos por prazo, taxas da operadora (negativas) e líquido. Percentual em pontos.
 */
export const CONTAS_RECEBER_COLUMNS: ReportColumnDef[] = [
  { key: "MES", defaultLabel: "Mês do recebimento", type: "text" },
  { key: "SITUACAO", defaultLabel: "Situação", type: "text" },
  { key: "DINHEIRO", defaultLabel: "Dinheiro", type: "currency" },
  { key: "PIX", defaultLabel: "PIX", type: "currency" },
  { key: "DEBITO", defaultLabel: "Débito (D+1)", type: "currency" },
  { key: "CRED_VISTA", defaultLabel: "Crédito à vista (30d)", type: "currency" },
  { key: "P30", defaultLabel: "Parcelado 30d", type: "currency" },
  { key: "P60", defaultLabel: "Parcelado 60d", type: "currency" },
  { key: "P90", defaultLabel: "Parcelado 90d", type: "currency" },
  { key: "P120", defaultLabel: "Parcelado 120d", type: "currency" },
  { key: "P150", defaultLabel: "Parcelado 150d", type: "currency" },
  { key: "P180", defaultLabel: "Parcelado 180d", type: "currency" },
  { key: "OUTROS", defaultLabel: "Outros", type: "currency" },
  { key: "BRUTO", defaultLabel: "Total bruto", type: "currency" },
  { key: "TAXAS", defaultLabel: "Taxas do cartão", type: "currency" },
  { key: "LIQUIDO", defaultLabel: "Líquido que entra", type: "currency" },
  { key: "PCT_CREDITO", defaultLabel: "% vindo do crédito", type: "percent" },
];

const col = (key: string) => ({
  key,
  label: CONTAS_RECEBER_COLUMNS.find((c) => c.key === key)?.defaultLabel ?? key,
});

const PRESETS: ReportPresetDef[] = [
  {
    id: "builtin-contas-receber",
    name: "Contas a receber por mês (aberto por prazo)",
    builtin: true,
    columns: CONTAS_RECEBER_COLUMNS.map((c) => col(c.key)),
  },
  {
    id: "builtin-contas-receber-resumo",
    name: "Resumo (bruto, taxas, líquido)",
    builtin: true,
    columns: ["MES", "SITUACAO", "BRUTO", "TAXAS", "LIQUIDO", "PCT_CREDITO"].map(col),
  },
];

export function buildContasReceberPresets(): ReportPresetDef[] {
  return PRESETS;
}

export const contasReceberMeta: ReportTypeMeta = {
  id: CONTAS_RECEBER_ID,
  label: "Contas a receber (lojas físicas)",
  fileSlug: "contas-receber",
  description:
    "Quanto dinheiro das vendas das lojas físicas entra no caixa em cada mês do período — pelo mês em que o dinheiro cai, não pelo mês da venda: dinheiro e PIX no dia, débito no dia útil seguinte, crédito à vista em 30 dias e cada parcela do crédito parcelado a cada 30 dias (30, 60 … 180), sem fins de semana e feriados. Bruto, taxas da operadora (as cadastradas no Linx) e líquido. A forma de pagamento e as parcelas vêm do caixa do Linx; a data de recebimento e a taxa são estimadas (o Linx guarda só a venda inteira, não a baixa de cada parcela). Inclui lojas já fechadas cujas parcelas caem no período. E-commerce fica de fora (pago no site, fora do caixa). O XLSX sai no formato da planilha de contas a receber: explicação, visão geral, uma aba por ano, venda e % por forma de pagamento e premissas com as taxas editáveis.",
  supportedFilters: ["periodo", "filial"],
  columns: CONTAS_RECEBER_COLUMNS,
  defaultPresets: PRESETS,
  // Grão de mês, não produto × cor: sem fornecedor, enrichers nem coluna "Código de barra".
  productBased: false,
};
