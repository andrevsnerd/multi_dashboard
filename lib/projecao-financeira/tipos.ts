/**
 * Tipos compartilhados da Projeção Financeira (tela ↔ API ↔ motor). Sem I/O.
 */

import type { AbaProjecao, CanalProjecao } from "@/lib/config/projecao-financeira";
import type { CompraGastoFornecedor } from "@/lib/types/compra-gasto";

export type { AbaProjecao, CanalProjecao };

/** Venda líquida (unidades) de uma linha num mês, por canal. */
export interface VendaMesCanal {
  lojas: number;
  web: number;
}

export interface TransitoLinha {
  /** YYYY-MM-DD da previsão de chegada (já trazida para hoje se ficou no passado). */
  data: string;
  qtd: number;
  titulo: string;
}

/** Item em trânsito com o produto (e o SKU, quando a compra diz a cor) — é o que a conta por SKU usa. */
export interface TransitoItem {
  data: string;
  qtd: number;
  produto: string;
  /** Chave produto||cor do SKU ativo que recebe a peça; null = só o produto (ou produto novo). */
  sku: string | null;
}

/**
 * Um produto × cor ATIVO da linha (vendeu na janela do mix). É a unidade da conta por SKU:
 * estoque de um SKU não segura a venda de outro.
 */
export interface SkuDados {
  /** produto||cor (cor sem zero à esquerda). */
  key: string;
  produto: string;
  cor: string;
  descricao: string;
  corDescricao: string;
  /** Estoque positivo da rede inteira. */
  estoque: number;
  /** Fatia do SKU na venda recente da linha, por canal (somam 1 na linha). */
  mixLojas: number;
  mixWeb: number;
  /** Venda média mensal recente (peças, ponderada como o mix). */
  vendaMes: number;
  /** Custo de reposição do SKU (0 = usa o da linha). */
  custo: number;
}

/** Uma linha de compra (SUBGRUPO + GRADE, ou a LINHA para acessórios) como o servidor mede. */
export interface LinhaProjecaoDados {
  key: string;
  nome: string;
  subgrupo: string;
  grade: string;
  /** LINHAs do Linx que caem nesta linha de compra, da que mais vende para a que menos. */
  linhas: string[];
  abaPadrao: AbaProjecao;
  fornecedorPadrao: CompraGastoFornecedor;
  ativaPadrao: boolean;
  /** Ciclo de Compra (tela compra-ciclo) da linha. */
  coberturaDias: number;
  producaoDias: number;
  grupoCiclo: string;
  /** Custo unitário de reposição médio (CUSTO_REPOSICAO1 ponderado pela venda dos últimos 6 meses). */
  custoUnit: number;
  estoque: {
    /** Só das cores (produto × cor) que venderam nos últimos 6 meses — é o que a projeção consome. */
    considerado: number;
    total: number;
    skusAtivos: number;
    skusComEstoque: number;
  };
  transito: TransitoLinha[];
  transitoItens: TransitoItem[];
  /** SKUs ativos da linha, do que mais vende para o que menos. */
  skus: SkuDados[];
  /** 'YYYY-MM' → venda do mês. Meses sem venda podem faltar (= 0). */
  vendas: Record<string, VendaMesCanal>;
}

export interface ProjecaoFinanceiraDados {
  company: string;
  ano: number;
  /** YYYY-MM-DD (Brasília). A simulação parte daqui. */
  hoje: string;
  /** Mês em curso ('YYYY-MM'): a venda dele vai só até ontem. */
  mesParcial: string;
  /** Dias do mês em curso já fechados na venda (até ontem). */
  diasFechadosMesParcial: number;
  /** Janela das cores ativas (meses). */
  mesesCoresAtivas: number;
  linhas: LinhaProjecaoDados[];
  consultadoEm: string;
}

// ───────────────────────── premissas editáveis ─────────────────────────

export interface AjusteLinha {
  custoUnit?: number | null;
  fornecedor?: CompraGastoFornecedor | null;
  aba?: AbaProjecao | null;
  ativa?: boolean | null;
  coberturaDias?: number | null;
  producaoDias?: number | null;
}

export interface LinhaManualFluxo {
  id: string;
  rotulo: string;
  /** 12 valores (jan..dez), positivos = saída de caixa. */
  valores: number[];
  observacao?: string | null;
}

/**
 * Nível da conta de estoque × compra:
 *  - "sku": cada produto × cor com o próprio estoque e a própria fatia da venda — sobra de um
 *    não abate a compra de outro (NERD: capa de um modelo não substitui a de outro);
 *  - "linha": estoque somado na linha de compra — o que sobra numa cor cobre a venda de outra.
 *    Fica como comparação; as duas empresas usam "sku" por padrão.
 */
export type NivelConta = "sku" | "linha";

/** O que a tela grava (por empresa × ano). Ausente = premissa de fábrica. */
export interface PremissasProjecao {
  /** Ausente = o padrão da empresa (perfil). */
  nivel?: NivelConta | null;
  /** Crescimento por canal × mês (12), 0.1 = +10%. */
  crescimento?: Partial<Record<CanalProjecao, (number | null)[]>> | null;
  /** Verba de compras por mês (substitui o CMV caixa do budget mês a mês). */
  orcadoCompras?: (number | null)[] | null;
  linhas?: Record<string, AjusteLinha>;
  manuais?: LinhaManualFluxo[];
}

export interface PremissasResposta {
  premissas: PremissasProjecao;
  podeEditar: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
}

// ───────────────────────── planilha fornecedor-geral ─────────────────────────

export type StatusPagamento = "PAGO" | "PENDENTE";

/** Marcação manual do lançamento na tela (a planilha não diz de qual canal é a compra). */
export type CanalLancamento = "corporativo" | "varejo";

/** Uma linha da planilha "fornecedor-geral" (Salete + Outros Fornecedores). */
export interface LancamentoFornecedor {
  dataCaixa: string; // YYYY-MM-DD
  dataCompetencia: string | null;
  /** Positivo = saída (a planilha grava negativo). */
  valor: number;
  status: StatusPagamento;
  classificacao: string;
  colecao: string;
  descricao: string;
  matriz: string;
  loja: string;
  formaPgto: string;
  /** Identidade estável do lançamento entre envios da planilha (só no detalhe do mês). */
  chave?: string;
  /** Marcação manual corporativo/varejo (só no detalhe do mês). */
  canal?: CanalLancamento | null;
}

export interface ImportacaoFornecedor {
  dataReferencia: string | null;
  arquivo: string;
  linhas: number;
  linhasIgnoradas: number;
  enviadoPor: string | null;
  enviadoEm: string;
}

/** Agregado por mês de caixa — o que o fluxo consome. */
export interface FornecedorMes {
  ym: string;
  pago: number;
  pendente: number;
  /** Acordo/dívida (coleção DIVIDA): fica fora da conta de compras, em linha própria. */
  divida: number;
  /** classificação → { pago, pendente } */
  porClassificacao: Record<string, { pago: number; pendente: number }>;
  /** Pela marcação manual feita no detalhe do mês. */
  porCanal: Record<CanalLancamento | "semMarcacao", { pago: number; pendente: number }>;
}

export interface FornecedorResposta {
  importacao: ImportacaoFornecedor | null;
  meses: FornecedorMes[];
  podeEnviar: boolean;
}
