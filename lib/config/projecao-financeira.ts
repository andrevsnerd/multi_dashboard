/**
 * Projeção Financeira — premissas de fábrica (o que a tela usa quando ninguém editou nada).
 *
 * Fonte do orçamento: planilha do financeiro "RSST_Grupo CONSOLIDADO _ Budget 2027 _ V3.0".
 * Cada empresa tem a sua aba, com TRÊS cenários empilhados (base, otimista, pessimista). O
 * "CONSOLIDADO 2027 _ Budget" soma só o cenário BASE de cada aba — é ele que vale aqui.
 *
 * SCARF ME — aba "SMe 2027 _ Budget" (quadro "SCarfMe_Planejamento de Receita 2027", linhas
 * 30–32, e a linha 50 "(-) CMV (varejo+web+corp)", que é o CMV na VISÃO CAIXA — o dinheiro
 * que o financeiro reservou para pagar compra em cada mês). A aba "BP 5 ANOS" resume o ano:
 *
 *   VAREJO (lojas)  2026 14.459.353 → 2027 13.820.000  (−4,4%)
 *   WEB             2026  6.137.697 → 2027  6.750.000  (+10,0%)
 *   CORPORATIVO     2026  7.476.112 → 2027  7.160.000  (−4,2%)
 *   CMV caixa       2026 −7.732.694 → 2027 −6.770.000  (−12,4%)
 *
 * NERD — aba "NERD 2027 _ Budget", cenário base (linhas 3–16; o consolidado lê I10 e I16).
 * Os cenários de baixo (+10% na linha 43 e −5% na linha 78) são sensibilidade, não o orçado.
 *
 *   VAREJO (linha 4)  9.956.209   valores mês a mês digitados pelo financeiro
 *   WEB    (linha 5)    335.068   canal novo: 10 mil em jan, rampa até ~40 mil em dez
 *   CMV    (linha 16) 1.295.967   receita ÷ 8 (célula Y10 "MUP" = −8); jan/fev = média disso
 *                                 com o CMV caixa real de 2026 corrigido (X16 × X15)
 *   sem corporativo.
 *
 * O crescimento da NERD é MÊS A MÊS: o patamar de venda subiu ~20% ao longo de 2026 (célula
 * X2 = média jul–set ÷ média jan–mar = 1,20), então jan–mar de 2027 cresce ~26% e o resto do
 * ano fica perto de zero. A planilha mostra o % contra
 * uma ESTIMATIVA de out–dez/2026 (AG4:AI4, feita antes de out/nov fecharem) e dá +10,2% no
 * ano; aqui o % é contra o 2026 que a própria aba registra como realizado (X4:AF4 para
 * jan–set, D10:F10 para out–dez), que é o que faz a projeção bater a receita orçada: +3,9%.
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
  /**
   * Crescimento de unidades por canal vs. o mesmo mês do ano anterior (0.1 = +10%). Um número
   * vale para os 12 meses; uma lista dá o % de cada mês.
   */
  crescimento: Record<CanalProjecao, number | number[]>;
  /** De onde saiu o crescimento (texto curto para a tela de premissas). */
  crescimentoNota: string;
  /** Qual linha do budget é a verba de compras (texto curto para a tela). */
  verbaNota: string;
  fonte: string;
}

/** Crescimento orçado do mês (0..11) no canal. */
export function crescimentoOrcadoMes(orc: OrcamentoAnoFinanceiro, canal: CanalProjecao, mes: number): number {
  const g = orc.crescimento[canal];
  return Array.isArray(g) ? (g[mes] ?? 0) : g;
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

// ── NERD 2027 (aba "NERD 2027 _ Budget", cenário base) ──
/** Linha 4 (VAREJO). Centavos como na planilha (fev–dez = total digitado − web). */
const NERD_LOJAS_2027 = [
  883617, 815385, 835562, 759257, 745479, 632491, 776304, 776251.75, 752983.54, 843797.46, 925012.44,
  1210069.16,
];
/** Linha 5 (WEB): 10 mil em jan e rampa (×1,5 ×1,25 ×1,2 ×1,2 ×1,1 e depois ×1,05 ao mês). */
const NERD_WEB_2027 = [
  10000, 15000, 18750, 22500, 27000, 29700, 31185, 32744.25, 34381.46, 36100.54, 37905.56, 39800.84,
];
/** Linha 16 ("(-) CMV (varejo+web)"), sinal invertido. Soma 1.295.967. */
const NERD_COMPRAS_2027 = [
  122640.4, 102417.34, 106789, 97719.63, 96559.88, 82773.88, 100936.13, 101124.5, 98420.63, 109987.25,
  120364.75, 156233.75,
];
/**
 * Varejo 2026 realizado como a própria aba registra: X4:AF4 (jan–set) e D10:F10 (out e nov
 * fechados, dez previsto). Soma 9.581.868.
 */
const NERD_LOJAS_2026 = [
  697569.5, 648499.26, 666860.69, 696975.85, 757864.46, 651184, 793429, 831642, 797111, 884250, 956482.14,
  1200000,
];

export const ORCAMENTO_FINANCEIRO: Partial<Record<string, Record<number, OrcamentoAnoFinanceiro>>> = {
  scarfme: {
    2027: {
      receita: { lojas: LOJAS_2027, web: WEB_2027, corporativo: CORPORATIVO_2027 },
      compras: COMPRAS_2027,
      // BP 5 ANOS: Varejo 13.820.000 / 14.459.353 − 1 e Web 6.750.000 / 6.137.697 − 1.
      crescimento: { lojas: -0.044, web: 0.1 },
      crescimentoNota: "BP 5 Anos do financeiro: lojas −4,4% e web +10,0% no ano",
      verbaNota: "Linha “(-) CMV (varejo+web+corp)” do budget, na visão caixa",
      fonte: "Budget 2027 V3.0 (financeiro) — aba SMe 2027 _ Budget / BP 5 ANOS",
    },
  },
  nerd: {
    2027: {
      receita: { lojas: NERD_LOJAS_2027, web: NERD_WEB_2027, corporativo: Array(12).fill(0) },
      compras: NERD_COMPRAS_2027,
      crescimento: {
        // Mês a mês: varejo orçado 2027 ÷ varejo realizado 2026 − 1 (+3,9% no ano).
        lojas: NERD_LOJAS_2027.map((v, i) => Math.round((v / NERD_LOJAS_2026[i] - 1) * 1000) / 1000),
        // Web da NERD é canal novo no budget (rampa a partir de R$ 10 mil): sem base de 2026
        // que sustente um %, fica em zero — edite na tela se a venda web do Linx já existir.
        web: 0,
      },
      crescimentoNota:
        "aba NERD 2027 _ Budget, cenário base: varejo orçado de cada mês ÷ varejo realizado no mesmo mês de 2026 (+3,9% no ano; jan–mar ~+26% porque o patamar de venda subiu ~20% ao longo de 2026)",
      verbaNota: "Linha “(-) CMV (varejo+web)” do budget (receita ÷ 8)",
      fonte: "Budget 2027 V3.0 (financeiro) — aba NERD 2027 _ Budget (cenário base)",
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

// ───────────────────────── perfil da empresa ─────────────────────────

/**
 * O que muda de uma empresa para outra na tela. A conta (motor) é a mesma; muda de onde sai
 * a linha de compra, se existe a aba Seda e o corporativo, e o prazo de pagamento padrão.
 */
export interface PerfilProjecao {
  nome: string;
  /**
   * Campo do cadastro que vira a linha de compra (fora dos tecidos da Scarf Me):
   *  - "linha": LINHA do Linx (Scarf Me — acessórios, perfumaria…);
   *  - "grupo": GRUPO_PRODUTO (NERD — quase tudo é LINHA "ELETRONICOS", e o que separa a
   *    compra é o grupo: capas, películas, carregamento, áudio…).
   */
  dimensaoLinha: "linha" | "grupo";
  /**
   * Nível padrão da conta de estoque × compra (editável em Premissas):
   *  - "sku": produto × cor com estoque próprio — capa de um modelo não segura a venda de
   *    outro, estampa/cor encalhada não segura a venda da que acabou;
   *  - "linha": estoque somado na linha (o que sobra numa cor cobre a venda de outra).
   * As duas empresas usam "sku" (dono, 18/12/2026). Na Scarf Me o SKU é a estampa × cor: quando
   * ele acaba, a compra é a reposição dele (ou a estampa nova que entra no lugar, no mesmo
   * tecido e custo) — é a mesma conta de dinheiro.
   */
  nivelPadrao: "sku" | "linha";
  /** Como a tela chama a linha de compra ("linha" na Scarf Me, "grupo" na NERD). */
  rotuloLinha: string;
  temSeda: boolean;
  temCorporativo: boolean;
  /** Linhas de compra que nascem desligadas (não se compra). */
  linhasSemCompra: Set<string>;
  /** Fornecedor padrão de TODA linha (ignora a regra por linha da Scarf Me). */
  fornecedorFixo?: CompraGastoFornecedor;
  /** Frase da tela "Como a conta é feita" sobre a linha de compra. */
  explicaLinha: string;
  /** A planilha fornecedor-geral do financeiro é desta empresa? */
  usaPlanilhaFornecedor: boolean;
}

const PERFIS: Record<string, PerfilProjecao> = {
  scarfme: {
    nome: "Scarf Me",
    dimensaoLinha: "linha",
    nivelPadrao: "sku",
    rotuloLinha: "linha",
    temSeda: true,
    temCorporativo: true,
    linhasSemCompra: new Set(["DESCONTINUADO", "PROMOCIONAIS", "PARCERIAS"]),
    explicaLinha:
      "tecido (subgrupo) + tamanho (grade), juntando Lenços, Aproveitamento e Descontinuado. Fora dos tecidos (acessórios, perfumaria…) a linha é a própria LINHA do Linx.",
    usaPlanilhaFornecedor: true,
  },
  nerd: {
    nome: "NERD",
    dimensaoLinha: "grupo",
    nivelPadrao: "sku",
    rotuloLinha: "grupo",
    temSeda: false,
    temCorporativo: false,
    // ASSISTENCIA é serviço (conserto), não mercadoria comprada.
    linhasSemCompra: new Set(["ASSISTENCIA", "PARCERIAS", "PROMOCIONAIS"]),
    // Sem calendário próprio de fornecedor da NERD ainda: 30/60/90 (o mesmo da Premier) é o
    // ponto de partida; troque por linha na tela.
    fornecedorFixo: "premier",
    explicaLinha:
      "o GRUPO do produto no Linx (capas, películas, carregamento, áudio…) — na NERD quase tudo é LINHA ELETRONICOS, então é o grupo que separa uma compra da outra.",
    usaPlanilhaFornecedor: false,
  },
};

export function perfilProjecao(company: string): PerfilProjecao {
  return PERFIS[company] ?? PERFIS.scarfme;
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


/**
 * Aba da linha: SEDA é lenço de seda importado (LENÇOS + subgrupo com SEDA), como na aba
 * "SEDA" da planilha de compras. Seda dentro de INDIA (cashmere/seda), FASHION (crepe) e
 * APROVEITAMENTO fica em Outros — é outro fornecedor e outra compra.
 */
export function abaPadrao(linha: string, subgrupo: string, company = "scarfme"): AbaProjecao {
  if (!perfilProjecao(company).temSeda) return "outros";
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
export function fornecedorPadrao(linha: string, subgrupo: string, company = "scarfme"): CompraGastoFornecedor {
  const fixo = perfilProjecao(company).fornecedorFixo;
  if (fixo) return fixo;
  const l = linha.toUpperCase();
  if (abaPadrao(linha, subgrupo, company) === "seda") return "china";
  if (l === "INDIA") return "india_kunal";
  if (l === "PASHMINA") return "roseli";
  if (l === "FASHION") return "fatima";
  return "salete";
}

/**
 * Onde a novas compras de uma linha (da aba Outros) aparece no Fluxo de caixa:
 *   - Índia: linhas pagas no calendário da Índia (Kunal) — o padrão da LINHA INDIA.
 *   - lã: lenço de lã (SUBGRUPO "LÃ"). Dentro dela, só os SKUs com o "C" na descrição são
 *     "China lã" (ver `skuChinaLa`); o resto da linha fica em Outros produtos.
 *   - resto: Outros produtos.
 * Seda é a aba Seda e não passa por aqui.
 */
export type GrupoNovasCompras = "outros" | "india" | "la";

export function grupoNovasCompras(linha: { fornecedor: CompraGastoFornecedor; subgrupo: string }): GrupoNovasCompras {
  if (linha.fornecedor === "india_kunal") return "india";
  const s = normalizarTexto(linha.subgrupo);
  if (s === "LÃ" || s === "LA") return "la";
  return "outros";
}

/** Lã China = item com o "C" como palavra solta na descrição (LENÇO LÃ C …). */
export function skuChinaLa(sku: { descricao: string }): boolean {
  return normalizarTexto(sku.descricao).split(/[^A-Z0-9]+/).includes("C");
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
