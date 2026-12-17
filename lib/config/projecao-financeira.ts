/**
 * Projeção Financeira — premissas de fábrica (o que a tela usa quando ninguém editou nada).
 *
 * Fonte do orçamento: planilha do financeiro "RSST_Grupo CONSOLIDADO _ Budget 2027 _ V3.0",
 * aba "SMe 2027 _ Budget" (quadro "SCarfMe_Planejamento de Receita 2027", linhas 30–32, e a
 * linha 50 "(-) CMV (varejo+web+corp)", que é o CMV na VISÃO CAIXA — o dinheiro que o
 * financeiro reservou para pagar compra em cada mês). A aba "BP 5 ANOS" resume o ano:
 *
 *   VAREJO (lojas)  2026 14.459.353 → 2027 13.820.000  (−4,4%)
 *   WEB             2026  6.137.697 → 2027  6.750.000  (+10,0%)
 *   CORPORATIVO     2026  7.476.112 → 2027  7.160.000  (−4,2%)
 *   CMV caixa       2026 −7.732.694 → 2027 −6.770.000  (−12,4%)
 *
 * O crescimento da projeção de UNIDADES por canal parte desses percentuais (lojas e web).
 * Corporativo não entra na projeção por linha (é pedido B2B, não giro de loja) — o dinheiro
 * dele aparece no fluxo como linha manual.
 *
 * Tudo aqui é editável na tela; o que for editado fica no banco (projecao-financeira store)
 * por cima destes valores, então a planilha continua sendo a base.
 *
 * Arquivo PURO (sem I/O): é importado pela tela e pelo servidor.
 */

import type { CompraGastoFornecedor } from "@/lib/types/compra-gasto";

export type CanalProjecao = "lojas" | "web";
export type AbaProjecao = "outros" | "seda";

export interface OrcamentoAnoFinanceiro {
  /** 12 valores, jan..dez, em reais (positivos). */
  receita: { lojas: number[]; web: number[]; corporativo: number[] };
  /** CMV visão caixa do budget = verba para pagar compras no mês (positivo). */
  compras: number[];
  /** Crescimento de unidades por canal vs. o mesmo mês do ano anterior (0.1 = +10%). */
  crescimento: Record<CanalProjecao, number>;
  fonte: string;
}

const LOJAS_2027 = [
  745000, 765000, 850000, 850000, 1300000, 1450000, 1125000, 1250000, 1250000, 1040000,
  1400000, 1795000,
];
const WEB_2027 = [
  400000, 300000, 450000, 450000, 550000, 750000, 700000, 650000, 600000, 600000, 850000,
  450000,
];
const CORPORATIVO_2027 = [
  400000, 700000, 900000, 600000, 700000, 400000, 500000, 1000000, 400000, 600000, 600000,
  360000,
];
/** Linha 50 do budget ("(-) CMV (varejo+web+corp)"), sinal invertido. Soma 6.770.000. */
const COMPRAS_2027 = [
  404000, 468000, 596000, 570000, 632000, 516000, 652000, 824000, 566000, 602000, 574000,
  366000,
];

export const ORCAMENTO_FINANCEIRO: Partial<Record<string, Record<number, OrcamentoAnoFinanceiro>>> = {
  scarfme: {
    2027: {
      receita: { lojas: LOJAS_2027, web: WEB_2027, corporativo: CORPORATIVO_2027 },
      compras: COMPRAS_2027,
      // BP 5 ANOS: Varejo 13.820.000 / 14.459.353 − 1 e Web 6.750.000 / 6.137.697 − 1.
      crescimento: { lojas: -0.044, web: 0.1 },
      fonte: "Budget 2027 V3.0 (financeiro) — aba SMe 2027 _ Budget / BP 5 ANOS",
    },
  },
};

export function getOrcamentoFinanceiro(company: string, ano: number): OrcamentoAnoFinanceiro | null {
  return ORCAMENTO_FINANCEIRO[company]?.[ano] ?? null;
}

export function anosProjecaoFinanceira(company: string): number[] {
  return Object.keys(ORCAMENTO_FINANCEIRO[company] ?? {})
    .map(Number)
    .sort((a, b) => a - b);
}

// ───────────────────────── linhas de produto ─────────────────────────

/**
 * Linhas (LINHA do Linx) em que o produto é TECIDO × TAMANHO: ali a "linha de compra" é
 * SUBGRUPO + GRADE (CETIM DE POLIESTER 50X50), juntando LENÇOS, APROVEITAMENTO e
 * DESCONTINUADO — é o mesmo tecido no mesmo tamanho, comprado junto. Fora daqui
 * (acessórios, perfumaria…) a linha de compra é a própria LINHA.
 */
export const LINHAS_TECIDO = new Set([
  "LENÇOS",
  "LENCOS",
  "APROVEITAMENTO LENÇO",
  "APROVEITAMENTO LENCO",
  "PASHMINA",
  "INDIA",
  "FASHION",
  "DESCONTINUADO",
]);

/** Linha do Linx cujo item NÃO é mais comprado: a linha de compra nasce desligada. */
export const LINHAS_SEM_COMPRA = new Set(["DESCONTINUADO", "PROMOCIONAIS", "PARCERIAS"]);

/**
 * Aba da linha: SEDA é lenço de seda importado (LENÇOS + subgrupo com SEDA), como na aba
 * "SEDA" da planilha de compras. Seda dentro de INDIA (cashmere/seda), FASHION (crepe) e
 * APROVEITAMENTO fica em Outros — é outro fornecedor e outra compra.
 */
export function abaPadrao(linha: string, subgrupo: string): AbaProjecao {
  const l = linha.toUpperCase();
  const s = subgrupo.toUpperCase();
  if (s.includes("SEDA") && (l === "LENÇOS" || l === "LENCOS")) return "seda";
  return "outros";
}

/**
 * Fornecedor (= calendário de pagamento de Gastos de Compra) mais provável da linha. É só o
 * ponto de partida: a tela deixa trocar por linha.
 *   - Seda importada → China (Nick): 30% no pedido, 50% no despacho, 20% 60 dias depois.
 *   - INDIA (cashmere) → Índia (Kunal): entrada + 12x.
 *   - PASHMINA → Roseli: 90/120/150.
 *   - FASHION → Fátima: 30/60.
 *   - resto (lenço nacional, aproveitamento, acessórios) → Salete: 90/120.
 */
export function fornecedorPadrao(linha: string, subgrupo: string): CompraGastoFornecedor {
  const l = linha.toUpperCase();
  if (abaPadrao(linha, subgrupo) === "seda") return "china";
  if (l === "INDIA") return "india_kunal";
  if (l === "PASHMINA") return "roseli";
  if (l === "FASHION") return "fatima";
  return "salete";
}

/** "70 X 200" e "70X200" convivem no cadastro — para a linha de compra são o mesmo tamanho. */
export function normalizarGrade(grade: string): string {
  return grade.toUpperCase().replace(/\s*X\s*/g, "X").replace(/\s+/g, " ").trim();
}

export function normalizarTexto(v: string | null | undefined): string {
  return String(v ?? "").replace(/\s+/g, " ").trim().toUpperCase();
}

/** Chave e rótulo da linha de compra de um produto. */
export function linhaDeCompra(
  linha: string,
  subgrupo: string,
  grade: string
): { key: string; nome: string } {
  const l = normalizarTexto(linha);
  const s = normalizarTexto(subgrupo);
  const g = normalizarGrade(normalizarTexto(grade));
  if (LINHAS_TECIDO.has(l) && g && g !== "UNICO" && s) {
    return { key: `T|${s}|${g}`, nome: `${s} ${g}` };
  }
  return { key: `L|${l || "SEM LINHA"}`, nome: l || "SEM LINHA" };
}
