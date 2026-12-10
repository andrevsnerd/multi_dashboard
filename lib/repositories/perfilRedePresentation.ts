import sql from "mssql";

import { resolveCompanyDynamic } from "@/lib/config/company-server";
import { withRequest } from "@/lib/db/connection";
import { mapWithConcurrency } from "@/lib/blackfriday/datas";
import { getColecaoDescMap } from "@/lib/repositories/colecao";
import { fetchFilialProdutoSales } from "@/lib/repositories/performance";
import { normalizeRangeForQuery } from "@/lib/utils/date";
import { carregarGrades } from "@/lib/server/grade-produto";
import { EXPORT_MENSAL_COLECOES } from "@/lib/presentations/export-mensal-colecoes";
import { filterStockCarryingFilials } from "@/lib/config/company";

/**
 * Payload do deck "Perfil da Rede e das Lojas" do Gerador de Apresentações.
 *
 * Conta a história da rede e de cada loja ATIVA (lojas fechadas ficam de fora pelo
 * próprio registry de filiais: `filialFilters.sales` só tem as ativas): visão geral
 * primeiro, depois uma seção por loja (e-commerce entra como um canal/loja).
 *
 * VENDAS: só a função canônica `fetchFilialProdutoSales` (base LOJA_VENDA_PRODUTO com
 * FATOR_DESCONTO_VENDA e dedução de trocas + e-commerce por FATURAMENTO 100.02/100.022).
 * Nenhuma SQL de venda nova: o relatório chama a função mês a mês, quebrada por
 * filial × produto × cor, e só re-agrega em memória. Somar os meses = o período inteiro
 * (a regra é aditiva por data).
 *
 * DIMENSÕES (todas do cadastro PRODUTOS, já devolvidas pela função canônica):
 *   · tamanho  = GRADE (90X90, 8X130…)
 *   · tecido   = fibra-base derivada do SUBGRUPO (CETIM DE SEDA → Seda…)
 *   · estampa  = TIPO_PRODUTO (FLORAL, GEOMÉTRICO…) — só peças de tecido
 *   · subgrupo = SUBGRUPO_PRODUTO — só peças de tecido
 *   · paleta   = família da cor (descrição da cor → Azuis, Verdes…)
 *   · tipo     = GRUPO_PRODUTO (Lenço, Echarpe, Alças…) — todas as peças
 *
 * COMPARAÇÃO (crescimento e mudança de tendência): sempre ano contra ano, para não
 * confundir tendência com estação. "Recente" = últimos min(N,12) meses do período;
 * "base" = os mesmos meses um ano antes. No relatório de 2 anos a base é o 1º ano;
 * no de 1 ano a base é o ano anterior (buscado só para comparar).
 */

// ─── tipos públicos ──────────────────────────────────────────────────────────

export type PerfilDimKey = "tecido" | "tamanho" | "estampa" | "subgrupo" | "paleta" | "tipo";

export interface PerfilParams {
  company?: string;
  range?: { start?: string; end?: string };
}

export interface PerfilMixItem {
  key: string;
  label: string;
  faturamento: number;
  qtde: number;
  /** % do faturamento da dimensão no escopo (loja ou rede). */
  share: number;
  /** % na rede (para comparar a loja com a média). */
  redeShare: number;
  /** share / redeShare (1 = igual à rede). */
  index: number;
  /** % na janela base e na recente (null quando não há base suficiente). */
  shareBase: number | null;
  shareRecente: number | null;
  /** Diferença em pontos percentuais recente − base. */
  deltaPp: number | null;
  /** Quando a alta/queda começou (null sem comparação). */
  inicio: PerfilInicioTendencia | null;
  /** Cor de amostra (só na paleta de cores). */
  swatch?: string;
}

export interface PerfilDimMix {
  key: PerfilDimKey;
  label: string;
  /** Explica o universo da dimensão (ex.: "só peças de tecido"). */
  universo: string;
  /** % do faturamento do escopo coberto por essa dimensão. */
  cobertura: number;
  items: PerfilMixItem[];
}

export interface PerfilMonthPoint {
  /** "2026-03" */
  month: string;
  /** "mar/26" */
  label: string;
  faturamento: number;
  qtde: number;
  /** Mesmo mês do ano anterior (null quando não foi buscado). */
  anoAnterior: number | null;
}

export interface PerfilProdutoTop {
  rank: number;
  produto: string;
  descricao: string;
  grade: string;
  subgrupo: string;
  tipo: string;
  estampa: string;
  colecaoDesc: string;
  colecaoCode: string;
  cores: number;
  corTop: string;
  faturamento: number;
  qtde: number;
  precoMedio: number;
  /** Líder do ranking = 100%. */
  barPct: number;
  /** % do faturamento do escopo. */
  perc: number;
}

export interface PerfilColecaoRow {
  code: string;
  desc: string;
  faturamento: number;
  qtde: number;
  /** % do faturamento do escopo. */
  share: number;
  /** Produtos (códigos) da coleção com venda no período, no escopo. */
  produtos: number;
  /** Meses considerados na média: do lançamento (ou início do período) até o fim. */
  mesesAtivos: number;
  mediaMensal: number;
  /** "fev/25" — 1º produto cadastrado na coleção (MIN(DATA_CADASTRAMENTO)). */
  lancamento: string;
  /** Meses do período (dentro de mesesAtivos) em que a coleção vendeu na rede. */
  mesesComVenda: number;
  /** Recente vs base (null sem base — coleção nova). */
  crescimento: number | null;
  /** Loja onde a coleção pesa mais no mix (índice vs rede). */
  lojaDestaque: { label: string; index: number; share: number } | null;
  /** Índice desta coleção no escopo vs rede (só nas seções de loja). */
  index: number | null;
}

export interface PerfilHeatCell {
  store: string;
  share: number;
  index: number;
  /** Só no heatmap de tamanho. */
  detalhe?: PerfilHeatDetalhe;
}

/**
 * Só no heatmap de Tamanho (grade): dentro do peso da grade na loja, o subgrupo que mais
 * faturou e — se a grade é P/M/G (fashion) — o tamanho que mais vendeu em peças.
 */
export interface PerfilHeatDetalhe {
  subgrupo: string;
  /** % do faturamento da grade (na loja) que veio desse subgrupo. */
  subgrupoShare: number;
  /** Rótulo do tamanho (P, M, G…) — só em grade P/M/G. */
  tamanho: string | null;
  /** % das peças da grade (na loja) nesse tamanho. */
  tamanhoShare: number | null;
}

export interface PerfilHeatRow {
  key: string;
  label: string;
  redeShare: number;
  swatch?: string;
  /** Detalhe da rede (coluna "Rede") — só no heatmap de tamanho. */
  detalhe?: PerfilHeatDetalhe;
  cells: PerfilHeatCell[];
}

export type PerfilDecisao = "REFORCAR" | "MANTER" | "TIRAR";

/** Subgrupo × loja: performance (% do faturamento) e decisão de sortimento (venda × estoque). */
export interface PerfilSubgrupoCelula {
  store: string;
  /** % do faturamento da loja no período. */
  share: number;
  /** share da loja ÷ share da rede. */
  index: number;
  /** Peças vendidas por mês no ritmo recente (últimos ~90 dias do período). */
  vendaMes: number;
  /** Estoque atual (peças, só saldos positivos, só a perna ativa). */
  estoque: number;
  /** Meses de estoque no ritmo recente; null sem venda recente. */
  cobertura: number | null;
  decisao: PerfilDecisao | null;
}

export interface PerfilSubgrupoLinha {
  key: string;
  label: string;
  redeShare: number;
  redeFat: number;
  redeVendaMes: number;
  redeEstoque: number;
  redeCobertura: number | null;
  cells: PerfilSubgrupoCelula[];
}

export interface PerfilSubgrupoMatriz {
  stores: string[];
  /** Performance: todo subgrupo com venda no período. */
  rows: PerfilSubgrupoLinha[];
  /** Manter/tirar: subgrupos com peso ≥ decisaoMinShare% na rede ou estoque ≥ decisaoMinEstoque peças. */
  rowsDecisao: PerfilSubgrupoLinha[];
  /** Linhas por página (o deck pagina igual). */
  porPagina: number;
  decisaoMinShare: number;
  decisaoMinEstoque: number;
  /** "01/01/26–06/12/26": janela do ritmo de venda usado na cobertura. */
  ritmoLabel: string;
  regra: {
    reforcarIndex: number;
    reforcarCoberturaMax: number;
    tirarIndex: number;
    tirarCoberturaMin: number;
    tirarEstoqueMin: number;
    excessoCoberturaMin: number;
    excessoVsRede: number;
  };
}

export interface PerfilDestaque {
  dim: PerfilDimKey;
  item: string;
  store: string;
  index: number;
  share: number;
  redeShare: number;
}

export interface PerfilHeatmap {
  dim: PerfilDimKey;
  label: string;
  universo: string;
  rows: PerfilHeatRow[];
  destaques: PerfilDestaque[];
}

export interface PerfilTendencia {
  dim: PerfilDimKey;
  dimLabel: string;
  item: string;
  shareBase: number;
  shareRecente: number;
  deltaPp: number;
  inicio: PerfilInicioTendencia | null;
}

/**
 * Quando a alta/queda começou, sem cair na sazonalidade: cada mês comparado com o MESMO
 * mês do ano anterior (peso em média móvel de 3 meses). A tendência começa no 1º mês da
 * sequência ininterrupta acima (alta) ou abaixo (queda) do ano anterior.
 */
export interface PerfilInicioTendencia {
  /** "mai/26" — 1º mês da sequência. */
  desde: string;
  /** "out/26" se a sequência parou antes do último mês (virou de novo); senão null. */
  ate: string | null;
  /** A sequência começa no 1º mês que tem ano anterior para comparar (pode ser mais antiga). */
  desdeInicio: boolean;
}

export interface PerfilTecidoSlice {
  key: string;
  label: string;
  share: number;
}

export interface PerfilTecidoSemestre {
  /** "dez/24–mai/25" */
  label: string;
  /** Semestre fora do período do relatório (buscado só como base de comparação). */
  foraDoPeriodo: boolean;
  /** Faturamento das peças de tecido no semestre. */
  faturamento: number;
  /** Volume suficiente para ler o mix (senão a barra sai vazia com "—"). */
  comparavel: boolean;
  slices: PerfilTecidoSlice[];
}

export interface PerfilTecidoShift {
  /** Mix de tecido por semestre, do mais antigo ao mais recente (até 4). */
  semestres: PerfilTecidoSemestre[];
  /** Leitura em uma frase da virada (ou null quando nada mudou de forma relevante). */
  leitura: string | null;
}

export interface PerfilStoreSummary {
  key: string;
  label: string;
  ecommerce: boolean;
  rank: number;
  faturamento: number;
  qtde: number;
  precoMedio: number;
  shareRede: number;
  crescimento: number | null;
  /** "mar/25" quando a loja começou a vender depois do início dos dados. */
  abertura: string | null;
  barPct: number;
}

export interface PerfilScopeSection {
  key: string;
  label: string;
  ecommerce: boolean;
  faturamento: number;
  qtde: number;
  precoMedio: number;
  crescimento: number | null;
  months: PerfilMonthPoint[];
  topProdutos: PerfilProdutoTop[];
  dims: PerfilDimMix[];
  tecido: PerfilTecidoShift;
  tendencias: PerfilTendencia[];
  colecoes: PerfilColecaoRow[];
  insights: string[];
}

export interface PerfilStoreSection extends PerfilScopeSection {
  rank: number;
  shareRede: number;
  abertura: string | null;
}

export interface PerfilRedePayload {
  period: {
    start: string;
    end: string;
    /** "DEZ/2024 – NOV/2026" */
    label: string;
    /** "01/12/2024 a 30/11/2026" */
    range: string;
    meses: number;
    /** "últimos 2 anos" · "último ano" · "12 meses"… */
    duracao: string;
  };
  comparacao: {
    /** "dez/25–nov/26" */
    recenteLabel: string;
    /** "dez/24–nov/25" */
    baseLabel: string;
    /** "dez/25–nov/26 vs dez/24–nov/25" */
    label: string;
    /** Base dentro do período (2 anos) ou buscada antes dele (1 ano). */
    baseDentroDoPeriodo: boolean;
  };
  /** Ordem/cor fixa dos tecidos (cor segue o tecido em todas as páginas). */
  tecidoOrdem: Array<{ key: string; label: string; color: string }>;
  rede: PerfilScopeSection & {
    lojas: PerfilStoreSummary[];
    heatmaps: PerfilHeatmap[];
    tendenciasPorLoja: Array<{ store: string; tecido: PerfilTecidoShift }>;
    colecoesTop: PerfilColecaoRow[];
    colecoesBottom: PerfilColecaoRow[];
    colecoesTotal: number;
    /** Coleções de royalties analisadas (as do pacote mensal) com venda no período. */
    colecoesRoyalties: number;
    colecaoHeatmap: { rows: PerfilHeatRow[]; stores: string[] };
    subgrupos: PerfilSubgrupoMatriz;
  };
  stores: PerfilStoreSection[];
  totalPages: number;
}

// ─── classificações (cadastro → dimensão) ─────────────────────────────────────

const ECOMMERCE_LABEL = "E-COMMERCE";
const MATRIZ_FILIAIS = new Set(["SCARF ME - MATRIZ"]);

/** Fibra-base a partir do SUBGRUPO. Ordem importa: blends caem na 1ª fibra listada. */
const TECIDO_RULES: Array<[RegExp, string]> = [
  [/CASHMERE/, "Cashmere"],
  [/SEDA/, "Seda"],
  [/POLI[EÉ]STER|POLYESTER/, "Poliéster"],
  [/VISCOSE/, "Viscose"],
  [/MODAL/, "Modal"],
  [/LINHO/, "Linho"],
  [/ALGOD/, "Algodão"],
  [/(^|[^A-Z])L[ÃA]($|[^A-Z])/, "Lã"],
  [/ACR[IÍ]LICO/, "Acrílico"],
  [/POLIAMIDA/, "Poliamida"],
  [/LIOCEL/, "Liocel"],
];

function tecidoDoSubgrupo(subgrupo: string): string | null {
  const s = subgrupo.toUpperCase();
  for (const [re, label] of TECIDO_RULES) if (re.test(s)) return label;
  return null;
}

/** Família de cor (paleta) — pela 1ª cor da descrição ("AZUL/AMARELO" → Azuis). */
const PALETA_FAMILIAS: Array<{ label: string; swatch: string; words: string[] }> = [
  { label: "Multicolor", swatch: "conic", words: ["MULTICOLOR", "MULTI", "COLORIDO", "ESTAMPADO", "FUTURE DUSK"] },
  { label: "Metalizados", swatch: "#c9a85c", words: ["DOURADO", "PRATA", "OURO", "NIQUEL", "BRONZE", "COBRE"] },
  {
    label: "Pretos e cinzas",
    swatch: "#3a3a3a",
    words: ["PRETO", "PTO", "CINZA", "CHUMBO", "GRAFITE", "ONIX", "CONCRETO", "MESCLA", "TITÂNIO PRETO"],
  },
  {
    label: "Neutros claros",
    swatch: "#e9dfcf",
    words: ["BRANCO", "BCO", "OFF", "CREME", "BEGE", "NUDE", "AREIA", "PALHA", "NATURAL", "FENDI", "FENDHI", "TAUPE", "CRU", "MARFIM", "GELO"],
  },
  {
    label: "Terrosos e marrons",
    swatch: "#8a5a3b",
    words: [
      "MARROM", "MOCHA", "TERRA", "TERRACOTA", "CARAMEL", "CHOCOLATE", "CAFE", "CAFÉ", "CAPUCCINO",
      "TERROSO", "FERRUGEM", "OCRE", "CAQUI", "CAMELO", "CANELA", "CASTANHO", "MADEIRA", "MEL", "AMBAR", "COURO",
    ],
  },
  {
    label: "Azuis",
    swatch: "#2f5fa8",
    words: ["AZUL", "MARINHO", "JEANS", "TURQUESA", "PETROLEO", "PETRÓLEO", "ROYAL", "PISCINA", "COBALTO", "ULTRAMARINO", "INDIGO"],
  },
  {
    label: "Verdes",
    swatch: "#3f8a4f",
    words: ["VERDE", "MENTA", "ESMERALDA", "OLIVA", "CHÁ VERDE", "JADE", "MILITAR", "MUSGO", "PISTACHE"],
  },
  {
    label: "Vermelhos e vinhos",
    swatch: "#a3222d",
    words: ["VERMELHO", "BORDEAUX", "VINHO", "MARSALA", "BORDO", "BURGUNDY", "CARMIM", "CEREJA"],
  },
  {
    label: "Rosas",
    swatch: "#e889a6",
    words: ["ROSA", "PINK", "MAGENTA", "FUCSIA", "ROSE", "CORAL", "SALMON", "SALMÃO", "GOIABA", "PÊSSEGO", "PESSEGO", "MELANCIA"],
  },
  {
    label: "Roxos e lilases",
    swatch: "#7a4fa3",
    words: ["ROXO", "LILÁS", "LILAS", "LAVANDA", "UVA", "AÇAI", "ACAI", "VIOLETA", "AMEIXA"],
  },
  {
    label: "Amarelos e laranjas",
    swatch: "#f0a42b",
    words: ["AMARELO", "LARANJA", "MOSTARDA", "TANGERINA", "ORANGE", "DAMASCO", "LIMA"],
  },
];

function paletaDaCor(desc: string): { label: string; swatch: string } {
  const first = desc
    .toUpperCase()
    .replace(/['"]/g, "")
    .split("/")[0]!
    .trim();
  if (!first) return { label: "Outras cores", swatch: "#bdb3b1" };
  // Frase inteira primeiro (CHÁ VERDE), depois por palavra.
  for (const f of PALETA_FAMILIAS) {
    if (f.words.some((w) => first === w || first.startsWith(`${w} `))) return f;
  }
  for (const f of PALETA_FAMILIAS) {
    if (f.words.some((w) => first.split(/\s+/).includes(w))) return f;
  }
  return { label: "Outras cores", swatch: "#bdb3b1" };
}

const ESTAMPA_ALIAS: Record<string, string> = {
  LISOS: "LISO",
  LISTRAS: "LISTRA",
  FLORA: "FLORAL",
  "FOHAGEM TROPICAL": "FOLHAGEM TROPICAL",
  FOLHAS: "FOLHAGEM",
};

function titleCase(s: string): string {
  const small = new Set(["de", "da", "do", "e", "com", "p/", "a"]);
  return s
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((w, i) => (i > 0 && small.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

function tamanhoLabel(grade: string): string {
  const g = grade.replace(/\s+/g, "").toUpperCase();
  if (!g) return "Sem grade";
  if (g === "UNICO" || g === "ÚNICO") return "Único";
  return g.replace(/X/g, "×");
}

/** Categórica fixa (dataviz reference, ordem validada p/ daltonismo em barras empilhadas). */
const CATEGORICAL = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const OUTROS_COLOR = "#cfc6c4";

// ─── período ─────────────────────────────────────────────────────────────────

const MESES = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];

interface MonthSeg {
  key: string; // YYYY-MM
  start: string; // YYYY-MM-DD
  end: string; // YYYY-MM-DD (inclusivo)
}

function iso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function parseIso(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!));
}

function shiftYear(s: string, years: number): string {
  const [y, m, d] = s.split("-").map(Number);
  const last = new Date(Date.UTC(y! + years, m!, 0)).getUTCDate();
  return iso(new Date(Date.UTC(y! + years, m! - 1, Math.min(d!, last))));
}

function monthSegments(start: string, end: string): MonthSeg[] {
  const out: MonthSeg[] = [];
  let cur = parseIso(start);
  const last = parseIso(end);
  while (cur <= last) {
    const y = cur.getUTCFullYear();
    const m = cur.getUTCMonth();
    const monthEnd = new Date(Date.UTC(y, m + 1, 0));
    const segEnd = monthEnd < last ? monthEnd : last;
    out.push({ key: `${y}-${String(m + 1).padStart(2, "0")}`, start: iso(cur), end: iso(segEnd) });
    cur = new Date(Date.UTC(y, m + 1, 1));
  }
  return out;
}

/** Subgrupo × loja: linhas por página e régua do manter/tirar. */
const SUB_POR_PAGINA = 34;
/** Matriz manter/tirar: só subgrupo que pesa (≥ 0,1% da rede) ou tem estoque relevante. */
const SUB_DECISAO_MIN_SHARE = 0.1;
const SUB_DECISAO_MIN_ESTOQUE = 30;
/** Fora da matriz manter/tirar (pedido do dono, 10/12/2026). Continuam na de performance. */
const SUB_DECISAO_FORA = new Set(["SEM MAGSAFE", "SACOLA"]);
const SUB_REGRA = {
  /** Reforçar: vende ≥ 1,2× o peso da rede ali… */
  reforcarIndex: 1.2,
  /** …e o estoque cobre no máximo 2 meses do ritmo recente. */
  reforcarCoberturaMax: 2,
  /** Tirar: vende ≤ 0,6× o peso da rede ali… */
  tirarIndex: 0.6,
  /** …e tem estoque para 6+ meses (ou não vendeu nada no ritmo)… */
  tirarCoberturaMin: 6,
  /** …com pelo menos 10 peças paradas (menos que isso não vale a transferência). */
  tirarEstoqueMin: 10,
  /** Excesso relativo: estoque para 12+ meses E o dobro da cobertura da rede no subgrupo. */
  excessoCoberturaMin: 12,
  excessoVsRede: 2,
};

/**
 * Estoque atual por subgrupo × loja: ESTOQUE_PRODUTOS.ESTOQUE (o número do Linx, só
 * leitura), somando só saldos positivos, nas filiais que carregam estoque (perna ativa).
 */
async function fetchEstoqueSubgrupoLoja(
  filiais: string[],
  storeOf: (raw: string) => string,
  lojas: Set<string>
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (filiais.length === 0) return out;
  const rows = await withRequest(async (request) => {
    filiais.forEach((f, i) => request.input(`ef${i}`, sql.VarChar, f));
    const r = await request.query<{ FILIAL: string; SUBGRUPO: string; ESTOQUE: number }>(`
      SELECT e.FILIAL,
        UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, '')))) AS SUBGRUPO,
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) AS ESTOQUE
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = e.PRODUTO
      WHERE e.FILIAL IN (${filiais.map((_, i) => `@ef${i}`).join(", ")})
        AND e.ESTOQUE > 0
      GROUP BY e.FILIAL, UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, ''))))
    `);
    return r.recordset;
  });
  for (const r of rows) {
    const store = storeOf(String(r.FILIAL ?? ""));
    if (!lojas.has(store)) continue;
    const k = `${titleCase(String(r.SUBGRUPO ?? "").trim() || "Sem subgrupo")}|${store}`;
    out.set(k, (out.get(k) ?? 0) + Number(r.ESTOQUE ?? 0));
  }
  return out;
}

/** Coleções de royalties: as do pacote mensal de coleções (fonte única: a config do export). */
const ROYALTY_CODES = new Set(EXPORT_MENSAL_COLECOES.map((c) => c.code.trim().toUpperCase()));

function lastDay(isoDate: string): number {
  const [y, m] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y!, m!, 0)).getUTCDate();
}

function monthLabel(key: string): string {
  const [y, m] = key.split("-").map(Number);
  return `${MESES[m! - 1]}/${String(y).slice(2)}`;
}

function monthKeyShift(key: string, months: number): string {
  const [y, m] = key.split("-").map(Number);
  const t = y! * 12 + (m! - 1) + months;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}

function fmtBr(isoDate: string): string {
  const [y, m, d] = isoDate.split("-");
  return `${d}/${m}/${y}`;
}

// ─── fatos ───────────────────────────────────────────────────────────────────

interface Fact {
  month: string;
  store: string;
  produto: string;
  cor: string;
  vendas: number;
  qtde: number;
}

interface ProdInfo {
  descricao: string;
  grade: string;
  subgrupo: string;
  grupo: string;
  tipoProduto: string;
  colecao: string;
  tecido: string | null;
}

/** Agregador genérico chave → {fat, qtde}. */
class Acc {
  m = new Map<string, { fat: number; qtde: number }>();
  add(k: string, fat: number, qtde: number) {
    const e = this.m.get(k);
    if (e) {
      e.fat += fat;
      e.qtde += qtde;
    } else this.m.set(k, { fat, qtde });
  }
  get(k: string) {
    return this.m.get(k) ?? { fat: 0, qtde: 0 };
  }
  total() {
    let fat = 0;
    let qtde = 0;
    for (const v of this.m.values()) {
      fat += v.fat;
      qtde += v.qtde;
    }
    return { fat, qtde };
  }
  sorted() {
    return [...this.m.entries()].sort((a, b) => b[1].fat - a[1].fat);
  }
}

const DIM_META: Record<PerfilDimKey, { label: string; universo: string; topN: number }> = {
  tecido: { label: "Tecido", universo: "peças de tecido · fibra-base do subgrupo", topN: 7 },
  tamanho: { label: "Tamanho (grade)", universo: "todas as peças · grade do cadastro", topN: 8 },
  estampa: { label: "Estampa", universo: "peças de tecido · tipo de estampa", topN: 8 },
  subgrupo: { label: "Subgrupo", universo: "peças de tecido · subgrupo do cadastro", topN: 8 },
  paleta: { label: "Paleta de cores", universo: "todas as peças · família da cor", topN: 8 },
  tipo: { label: "Tipo de produto", universo: "todas as peças · grupo do cadastro", topN: 8 },
};
const DIM_ORDER: PerfilDimKey[] = ["tecido", "tamanho", "estampa", "subgrupo", "paleta", "tipo"];

/** Mínimo para uma loja ter "base" comparável na tendência (fração do recente). */
const BASE_MIN_FRACAO = 0.25;
/** Destaque de afinidade: índice mínimo e peso mínimo no mix da loja. */
const DESTAQUE_INDEX = 1.35;
const DESTAQUE_SHARE = 4;

// ─── principal ───────────────────────────────────────────────────────────────

export async function fetchPerfilRedePresentation(params: PerfilParams): Promise<PerfilRedePayload> {
  const companyKey = (params.company ?? "scarfme").trim().toLowerCase();
  if (companyKey !== "scarfme") throw new Error("Perfil da Rede disponível só para a Scarf Me por enquanto.");
  const company = await resolveCompanyDynamic("scarfme");
  if (!company) throw new Error("Empresa não encontrada");

  const start = params.range?.start ?? "";
  const end = params.range?.end ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) {
    throw new Error("Período inválido.");
  }

  // ── janelas ──
  const periodMonths = monthSegments(start, end);
  const recenteMonths = periodMonths.slice(-Math.min(periodMonths.length, 12));
  const periodKeys = new Set(periodMonths.map((m) => m.key));
  const periodSegByKey = new Map(periodMonths.map((m) => [m.key, m]));
  // Base = as MESMAS datas um ano antes. Se o mês da base também está no período mas com
  // datas diferentes (ex.: período até 06/12/2026 → base dez/25 vai só até 06/12/2025, mas
  // o período tem dez/25 inteiro), a base vira um fato à parte com chave "B|AAAA-MM".
  const baseSegs: MonthSeg[] = recenteMonths.map((s) => {
    const key = monthKeyShift(s.key, -12);
    const seg = { key, start: shiftYear(s.start, -1), end: shiftYear(s.end, -1) };
    const noPeriodo = periodSegByKey.get(key);
    if (noPeriodo && (noPeriodo.start !== seg.start || noPeriodo.end !== seg.end)) {
      return { ...seg, key: `B|${key}` };
    }
    return seg;
  });
  const recenteKeys = new Set(recenteMonths.map((m) => m.key));
  const baseKeys = new Set(baseSegs.map((m) => m.key));
  /** Mês recente → chave do mesmo trecho um ano antes (para o gráfico ano × ano). */
  const baseKeyOfRecente = new Map(recenteMonths.map((m, i) => [m.key, baseSegs[i]!.key]));
  const fetchSegs = [...periodMonths, ...baseSegs.filter((s) => !periodKeys.has(s.key))].sort((a, b) =>
    a.key.localeCompare(b.key)
  );
  /** Linha do tempo real (sem os trechos "B|" de base parcial). */
  const timelineSegs = fetchSegs.filter((s) => !s.key.startsWith("B|"));

  // ── escopo de filiais (só ativas, sem matriz) ──
  const ecomSet = new Set(company.ecommerceFilials ?? []);
  const ecomHist = new Set((company.ecommerceHistory ?? []).map((h) => h.filial));
  const displayNames = company.filialDisplayNames ?? {};
  const salesFiliais = (company.filialFilters.sales ?? []).filter((f) => !MATRIZ_FILIAIS.has(f));
  const posMembers = salesFiliais.filter((f) => !ecomSet.has(f));
  const ecomMembers = salesFiliais.filter((f) => ecomSet.has(f));
  const storeOf = (raw: string): string => {
    const f = (raw ?? "").trim();
    if (ecomSet.has(f) || ecomHist.has(f)) return ECOMMERCE_LABEL;
    return (displayNames[f] ?? f).trim() || f;
  };

  // ── fatos mês a mês pela função canônica ──
  const prodInfo = new Map<string, ProdInfo>();
  const corDesc = new Map<string, string>();
  const monthly = await mapWithConcurrency(fetchSegs, 3, async (seg) => {
    const rows = await fetchFilialProdutoSales(
      "scarfme",
      posMembers,
      ecomMembers,
      normalizeRangeForQuery({ start: seg.start, end: seg.end }),
      "month",
      { groupByCor: true, groupByFilial: true, includePrevious: false, limit: 0 }
    );
    return { seg, rows };
  });

  const facts: Fact[] = [];
  for (const { seg, rows } of monthly) {
    for (const r of rows) {
      const produto = (r.produto ?? "").trim();
      if (!produto) continue;
      const vendas = Number(r.vendas ?? 0);
      const qtde = Number(r.qtde ?? 0);
      if (vendas === 0 && qtde === 0) continue;
      if (!prodInfo.has(produto)) {
        const subgrupo = (r.subgrupo ?? "").trim();
        prodInfo.set(produto, {
          descricao: (r.descricao ?? "").trim(),
          grade: (r.grade ?? "").trim(),
          subgrupo,
          grupo: (r.grupo ?? "").trim(),
          tipoProduto: (r.tipoProduto ?? "").trim(),
          colecao: (r.colecao ?? "").trim().toUpperCase(),
          tecido: tecidoDoSubgrupo(subgrupo),
        });
      }
      const cor = (r.cor ?? "").trim();
      const ck = `${produto}|${cor}`;
      if (!corDesc.has(ck)) corDesc.set(ck, (r.corDescricao ?? "").trim());
      facts.push({ month: seg.key, store: storeOf(r.filial ?? ""), produto, cor, vendas, qtde });
    }
  }

  // ── lojas ativas: vendem no fim do período (proteção extra contra loja fechada) ──
  const lastTwo = new Set(periodMonths.slice(-2).map((m) => m.key));
  const storeFat = new Acc();
  const storeRecent = new Set<string>();
  for (const f of facts) {
    if (periodKeys.has(f.month)) storeFat.add(f.store, f.vendas, f.qtde);
    if (lastTwo.has(f.month) && f.vendas > 0) storeRecent.add(f.store);
  }
  const activeStores = new Set([...storeFat.m.keys()].filter((s) => storeRecent.has(s)));
  const allFacts = facts.filter((f) => activeStores.has(f.store));
  const periodFacts = allFacts.filter((f) => periodKeys.has(f.month));

  // ── chaves por dimensão ──
  const colecaoDesc = await getColecaoDescMap().catch(() => new Map<string, string>());
  const dimKey = (dim: PerfilDimKey, f: Fact): string | null => {
    const p = prodInfo.get(f.produto)!;
    switch (dim) {
      case "tecido":
        return p.tecido;
      case "tamanho":
        return tamanhoLabel(p.grade);
      case "estampa": {
        if (!p.tecido) return null;
        const t = p.tipoProduto.toUpperCase();
        if (!t) return "Sem estampa cadastrada";
        return titleCase(ESTAMPA_ALIAS[t] ?? t);
      }
      case "subgrupo":
        return p.tecido ? titleCase(p.subgrupo || "Sem subgrupo") : null;
      case "paleta":
        return paletaDaCor(corDesc.get(`${f.produto}|${f.cor}`) ?? "").label;
      case "tipo":
        return titleCase(p.grupo || "Sem grupo");
    }
  };
  const swatchOf = new Map<string, string>(PALETA_FAMILIAS.map((f) => [f.label, f.swatch]));
  swatchOf.set("Outras cores", "#bdb3b1");

  // ── agregados de rede (para índice) ──
  const redeDim = new Map<PerfilDimKey, Acc>();
  for (const d of DIM_ORDER) redeDim.set(d, new Acc());
  for (const f of periodFacts) {
    for (const d of DIM_ORDER) {
      const k = dimKey(d, f);
      if (k) redeDim.get(d)!.add(k, f.vendas, f.qtde);
    }
  }
  const redeShareOf = (d: PerfilDimKey, k: string) => {
    const acc = redeDim.get(d)!;
    const tot = acc.total().fat;
    return tot > 0 ? (acc.get(k).fat / tot) * 100 : 0;
  };

  // Ordem/cor fixa dos tecidos: top 6 da rede + Outros.
  const tecidoTop = redeDim
    .get("tecido")!
    .sorted()
    .slice(0, 6)
    .map(([k]) => k);
  const tecidoOrdem = [
    ...tecidoTop.map((k, i) => ({ key: k, label: k, color: CATEGORICAL[i]! })),
    { key: "__outros__", label: "Outros tecidos", color: OUTROS_COLOR },
  ];

  // ── coleções (rede) ──
  const colecaoStoreAcc = new Acc(); // code|store
  const colecaoAcc = new Acc();
  /** Coleção → meses do período com venda na rede (presença real no período). */
  const colecaoMesesVenda = new Map<string, Set<string>>();
  for (const f of periodFacts) {
    const code = prodInfo.get(f.produto)!.colecao;
    if (!code) continue;
    colecaoAcc.add(code, f.vendas, f.qtde);
    if (f.vendas > 0) {
      if (!colecaoMesesVenda.has(code)) colecaoMesesVenda.set(code, new Set());
      colecaoMesesVenda.get(code)!.add(f.month);
    }
    colecaoStoreAcc.add(`${code}|${f.store}`, f.vendas, f.qtde);
  }
  // Lançamento = 1º produto cadastrado na coleção (cadastro, não venda).
  const lancamentoColecao = await fetchLancamentoColecoes([...colecaoAcc.m.keys()]);
  const firstPeriodMonth = periodMonths[0]!.key;
  /** Meses do período desde o lançamento (régua da média mensal). */
  const mesesDesdeLancamento = (code: string): number => {
    const lanc = lancamentoColecao.get(code);
    if (!lanc || lanc <= firstPeriodMonth) return periodMonths.length;
    return Math.max(1, periodMonths.filter((m) => m.key >= lanc).length);
  };

  // ── seção por escopo ──
  const storeTotals = new Map<string, { fat: number; qtde: number }>();
  for (const f of periodFacts) {
    const e = storeTotals.get(f.store) ?? { fat: 0, qtde: 0 };
    e.fat += f.vendas;
    e.qtde += f.qtde;
    storeTotals.set(f.store, e);
  }
  const redeFat = [...storeTotals.values()].reduce((s, v) => s + v.fat, 0);

  const firstFetched = timelineSegs[0]!.key;
  const firstSaleMonth = new Map<string, string>();
  for (const f of allFacts) {
    if (f.vendas <= 0 || f.month.startsWith("B|")) continue;
    const cur = firstSaleMonth.get(f.store);
    if (!cur || f.month < cur) firstSaleMonth.set(f.store, f.month);
  }
  const aberturaOf = (store: string): string | null => {
    const m = firstSaleMonth.get(store);
    return m && m > firstFetched ? m : null;
  };

  // Semestres para o mix de tecido: blocos de 6 meses contados do fim, sobre TODOS os
  // meses buscados (no relatório de 1 ano os 2 primeiros caem no ano anterior). Até 4.
  const semestreBlocks: string[][] = [];
  {
    const keys = timelineSegs.map((s) => s.key);
    for (let endIdx = keys.length; endIdx > 0 && semestreBlocks.length < 4; endIdx -= 6) {
      const blk = keys.slice(Math.max(0, endIdx - 6), endIdx);
      if (blk.length >= 3) semestreBlocks.unshift(blk);
    }
  }

  /**
   * Quando começou a alta/queda de um item (ver PerfilInicioTendencia): peso mês a mês em
   * média móvel centrada de 3 meses, comparado com o mesmo mês do ano anterior. Mês a mês
   * puro confundiria estação com tendência (pashmina sempre "cai" em agosto).
   */
  const inicioTendencia = (accMes: Map<string, Acc>, keys: string[], subindo: boolean): PerfilInicioTendencia | null => {
    const meses = timelineSegs.map((t) => t.key);
    const valor = meses.map((mk) => {
      const a = accMes.get(mk);
      return a ? { item: keys.reduce((s2, k) => s2 + a.get(k).fat, 0), tot: a.total().fat } : { item: 0, tot: 0 };
    });
    const serie = new Map<string, number>();
    meses.forEach((mk, i) => {
      let it = 0;
      let tt = 0;
      for (let j = Math.max(0, i - 1); j <= Math.min(meses.length - 1, i + 1); j++) {
        it += valor[j]!.item;
        tt += valor[j]!.tot;
      }
      if (tt > 0) serie.set(mk, (it / tt) * 100);
    });
    // meses com ano anterior: sinal da diferença de peso contra o mesmo mês −12
    const comp: Array<{ key: string; sinal: boolean }> = [];
    for (const mk of meses) {
      const cur = serie.get(mk);
      const prev = serie.get(monthKeyShift(mk, -12));
      if (cur === undefined || prev === undefined || cur === prev) continue;
      comp.push({ key: mk, sinal: cur > prev });
    }
    let fim = comp.length - 1;
    while (fim >= 0 && comp[fim]!.sinal !== subindo) fim--;
    if (fim < 0) return null;
    let ini = fim;
    while (ini > 0 && comp[ini - 1]!.sinal === subindo) ini--;
    return {
      desde: monthLabel(comp[ini]!.key),
      ate: fim < comp.length - 1 ? monthLabel(comp[fim]!.key) : null,
      desdeInicio: ini === 0,
    };
  };

  const buildScope = (scopeStore: string | null, label: string): PerfilScopeSection => {
    const inScope = (f: Fact) => scopeStore === null || f.store === scopeStore;
    const pf = periodFacts.filter(inScope);
    const af = allFacts.filter(inScope);

    let fat = 0;
    let qtde = 0;
    for (const f of pf) {
      fat += f.vendas;
      qtde += f.qtde;
    }

    // meses
    const byMonth = new Acc();
    for (const f of af) byMonth.add(f.month, f.vendas, f.qtde);
    const fetchedKeys = new Set(timelineSegs.map((s) => s.key));
    const months: PerfilMonthPoint[] = periodMonths.map((m) => {
      // Mês recente compara com o MESMO trecho de datas um ano antes (base); os demais,
      // com o mês cheio do ano anterior quando ele foi buscado.
      const baseKey = baseKeyOfRecente.get(m.key);
      const prevKey = baseKey ?? monthKeyShift(m.key, -12);
      const cur = byMonth.get(m.key);
      return {
        month: m.key,
        label: monthLabel(m.key),
        faturamento: cur.fat,
        qtde: cur.qtde,
        anoAnterior: baseKey || fetchedKeys.has(prevKey) ? byMonth.get(prevKey).fat : null,
      };
    });

    // crescimento recente vs base
    let rec = 0;
    let base = 0;
    for (const f of af) {
      if (recenteKeys.has(f.month)) rec += f.vendas;
      if (baseKeys.has(f.month)) base += f.vendas;
    }
    const abertura = scopeStore ? aberturaOf(scopeStore) : null;
    const abriuNaBase = abertura !== null && abertura > baseSegs[0]!.key.replace("B|", "");
    const crescimento = base > 0 && !abriuNaBase ? ((rec - base) / base) * 100 : null;

    // top produtos (todas as cores somadas)
    const prodAcc = new Acc();
    const corAcc = new Acc(); // produto|cor
    for (const f of pf) {
      prodAcc.add(f.produto, f.vendas, f.qtde);
      corAcc.add(`${f.produto}|${f.cor}`, f.vendas, f.qtde);
    }
    const coresPorProduto = new Map<string, Array<[string, number]>>();
    for (const [k, v] of corAcc.m) {
      const [p, c] = k.split("|");
      if (!coresPorProduto.has(p!)) coresPorProduto.set(p!, []);
      if (v.fat > 0) coresPorProduto.get(p!)!.push([c!, v.fat]);
    }
    const topRaw = prodAcc.sorted().filter(([, v]) => v.fat > 0).slice(0, 10);
    const lider = topRaw[0]?.[1].fat ?? 1;
    const topProdutos: PerfilProdutoTop[] = topRaw.map(([produto, v], i) => {
      const p = prodInfo.get(produto)!;
      const cores = (coresPorProduto.get(produto) ?? []).sort((a, b) => b[1] - a[1]);
      const corTopCode = cores[0]?.[0] ?? "";
      return {
        rank: i + 1,
        produto,
        descricao: p.descricao,
        grade: tamanhoLabel(p.grade),
        subgrupo: titleCase(p.subgrupo),
        tipo: titleCase(p.grupo),
        estampa: p.tecido && p.tipoProduto ? titleCase(ESTAMPA_ALIAS[p.tipoProduto] ?? p.tipoProduto) : "",
        colecaoDesc: colecaoDesc.get(p.colecao) ?? "",
        colecaoCode: p.colecao,
        cores: cores.length,
        corTop: corDesc.get(`${produto}|${corTopCode}`) ?? "",
        faturamento: v.fat,
        qtde: v.qtde,
        precoMedio: v.qtde > 0 ? v.fat / v.qtde : 0,
        barPct: lider > 0 ? (v.fat / lider) * 100 : 0,
        perc: fat > 0 ? (v.fat / fat) * 100 : 0,
      };
    });

    // dimensões
    const dims: PerfilDimMix[] = DIM_ORDER.map((d) => {
      const acc = new Acc();
      const accBase = new Acc();
      const accRec = new Acc();
      /** mês → peso por item (linha do tempo, para achar quando a tendência começou). */
      const accMes = new Map<string, Acc>();
      for (const f of af) {
        const k = dimKey(d, f);
        if (!k) continue;
        if (!f.month.startsWith("B|")) {
          if (!accMes.has(f.month)) accMes.set(f.month, new Acc());
          accMes.get(f.month)!.add(k, f.vendas, f.qtde);
        }
        if (periodKeys.has(f.month)) acc.add(k, f.vendas, f.qtde);
        if (baseKeys.has(f.month)) accBase.add(k, f.vendas, f.qtde);
        if (recenteKeys.has(f.month)) accRec.add(k, f.vendas, f.qtde);
      }
      const tot = acc.total().fat;
      const totBase = accBase.total().fat;
      const totRec = accRec.total().fat;
      const comparavel = totBase > 0 && totBase >= totRec * BASE_MIN_FRACAO;
      const sorted = acc.sorted().filter(([, v]) => v.fat > 0);
      const topN = DIM_META[d].topN;
      const top = sorted.slice(0, topN);
      const rest = sorted.slice(topN);
      const mk = (key: string, label: string, v: { fat: number; qtde: number }, keys: string[]): PerfilMixItem => {
        const sumIn = (a: Acc) => keys.reduce((s, k) => s + a.get(k).fat, 0);
        const share = tot > 0 ? (v.fat / tot) * 100 : 0;
        const redeTot = redeDim.get(d)!.total().fat;
        const redeShare =
          redeTot > 0 ? (keys.reduce((s, k) => s + redeDim.get(d)!.get(k).fat, 0) / redeTot) * 100 : 0;
        const shareBase = comparavel ? (sumIn(accBase) / totBase) * 100 : null;
        const shareRecente = comparavel && totRec > 0 ? (sumIn(accRec) / totRec) * 100 : null;
        return {
          key,
          label,
          faturamento: v.fat,
          qtde: v.qtde,
          share,
          redeShare,
          index: redeShare > 0 ? share / redeShare : 0,
          shareBase,
          shareRecente,
          deltaPp: shareBase !== null && shareRecente !== null ? shareRecente - shareBase : null,
          inicio:
            shareBase !== null && shareRecente !== null && shareRecente !== shareBase
              ? inicioTendencia(accMes, keys, shareRecente > shareBase)
              : null,
          swatch: d === "paleta" ? swatchOf.get(key) : undefined,
        };
      };
      const items = top.map(([k, v]) => mk(k, k, v, [k]));
      if (rest.length > 0) {
        const v = rest.reduce((s, [, x]) => ({ fat: s.fat + x.fat, qtde: s.qtde + x.qtde }), { fat: 0, qtde: 0 });
        if (v.fat > 0) items.push(mk("__outros__", `Outros (${rest.length})`, v, rest.map(([k]) => k)));
      }
      return {
        key: d,
        label: DIM_META[d].label,
        universo: DIM_META[d].universo,
        cobertura: fat > 0 ? (tot / fat) * 100 : 0,
        items,
      };
    });

    // tecido por semestre (fatias na ordem fixa) — mostra a virada que o ano cheio esconde
    const semestres: PerfilTecidoSemestre[] = semestreBlocks.map((blk) => {
      const keys = new Set(blk);
      const acc = new Acc();
      for (const f of af) {
        if (!keys.has(f.month)) continue;
        const t = prodInfo.get(f.produto)!.tecido;
        if (!t) continue;
        acc.add(tecidoTop.includes(t) ? t : "__outros__", f.vendas, f.qtde);
      }
      const tot = acc.total().fat;
      return {
        label: `${monthLabel(blk[0]!)}–${monthLabel(blk[blk.length - 1]!)}`,
        foraDoPeriodo: blk.every((k) => !periodKeys.has(k)),
        faturamento: tot,
        comparavel: false,
        slices: tecidoOrdem.map((o) => ({
          key: o.key,
          label: o.label,
          share: tot > 0 ? (Math.max(0, acc.get(o.key).fat) / tot) * 100 : 0,
        })),
      };
    });
    const maxSem = Math.max(0, ...semestres.map((x) => x.faturamento));
    for (const x of semestres) x.comparavel = x.faturamento > 0 && x.faturamento >= maxSem * BASE_MIN_FRACAO;
    const tecido: PerfilTecidoShift = { semestres, leitura: leituraTecido(semestres) };

    // tendências: maiores mudanças de peso (pp) em todas as dimensões
    const tendencias: PerfilTendencia[] = [];
    for (const dm of dims) {
      for (const it of dm.items) {
        if (it.key === "__outros__" || it.deltaPp === null) continue;
        tendencias.push({
          dim: dm.key,
          dimLabel: dm.label,
          item: it.label,
          shareBase: it.shareBase!,
          shareRecente: it.shareRecente!,
          inicio: it.inicio,
          deltaPp: it.deltaPp,
        });
      }
    }
    tendencias.sort((a, b) => Math.abs(b.deltaPp) - Math.abs(a.deltaPp));

    // coleções do escopo
    const colAcc = new Acc();
    const colRec = new Acc();
    const colBase = new Acc();
    const colProds = new Map<string, Set<string>>();
    for (const f of af) {
      const code = prodInfo.get(f.produto)!.colecao;
      if (!code) continue;
      if (recenteKeys.has(f.month)) colRec.add(code, f.vendas, f.qtde);
      if (baseKeys.has(f.month)) colBase.add(code, f.vendas, f.qtde);
      if (periodKeys.has(f.month)) {
        colAcc.add(code, f.vendas, f.qtde);
        if (f.vendas > 0) {
          if (!colProds.has(code)) colProds.set(code, new Set());
          colProds.get(code)!.add(f.produto);
        }
      }
    }
    // Só as coleções de royalties do pacote mensal (EXPORT_MENSAL_COLECOES) — decisão do dono.
    const colecoes = colAcc
      .sorted()
      .filter(([code, v]) => v.fat > 0 && ROYALTY_CODES.has(code))
      .map(([code, v]) =>
        buildColecaoRow(code, v, colProds.get(code)?.size ?? 0, colRec, colBase, fat, scopeStore)
      );

    return {
      key: scopeStore ?? "__rede__",
      label,
      ecommerce: scopeStore === ECOMMERCE_LABEL,
      faturamento: fat,
      qtde,
      precoMedio: qtde > 0 ? fat / qtde : 0,
      crescimento,
      months,
      topProdutos,
      dims,
      tecido,
      tendencias: tendencias.filter((t) => Math.abs(t.deltaPp) >= 1).slice(0, 8),
      colecoes,
      insights: [],
    };
  };

  const buildColecaoRow = (
    code: string,
    v: { fat: number; qtde: number },
    produtos: number,
    rec: Acc,
    base: Acc,
    scopeFat: number,
    scopeStore: string | null
  ): PerfilColecaoRow => {
    const mesesAtivos = mesesDesdeLancamento(code);
    const mediaMensal = v.fat / mesesAtivos;
    const lanc = lancamentoColecao.get(code) ?? "";
    const b = base.get(code).fat;
    const r = rec.get(code).fat;
    // Coleção que nem existia na base não tem crescimento (é lançamento).
    const crescimento = b > 0 && b >= r * 0.1 ? ((r - b) / b) * 100 : null;
    // Loja onde a coleção pesa mais (índice do peso no mix da loja vs rede).
    const redeShare = redeFat > 0 ? (colecaoAcc.get(code).fat / redeFat) * 100 : 0;
    let lojaDestaque: PerfilColecaoRow["lojaDestaque"] = null;
    for (const [store, t] of storeTotals) {
      if (t.fat <= 0 || redeShare <= 0) continue;
      const share = (colecaoStoreAcc.get(`${code}|${store}`).fat / t.fat) * 100;
      // Peso irrisório na loja não é "destaque", por maior que seja o índice.
      if (share < 0.5) continue;
      const index = share / redeShare;
      if (!lojaDestaque || index > lojaDestaque.index) lojaDestaque = { label: store, index, share };
    }
    const scopeShare = scopeFat > 0 ? (v.fat / scopeFat) * 100 : 0;
    return {
      code,
      desc: colecaoDesc.get(code) || code,
      faturamento: v.fat,
      qtde: v.qtde,
      share: scopeShare,
      produtos,
      mesesAtivos,
      mediaMensal,
      lancamento: lanc ? monthLabel(lanc) : "",
      mesesComVenda: colecaoMesesVenda.get(code)?.size ?? 0,
      crescimento,
      lojaDestaque,
      index: scopeStore && redeShare > 0 ? scopeShare / redeShare : null,
    };
  };

  // ── rede ──
  const rede = buildScope(null, "Rede");
  const storeKeys = [...storeTotals.entries()].sort((a, b) => b[1].fat - a[1].fat).map(([k]) => k);
  const stores: PerfilStoreSection[] = storeKeys.map((s, i) => ({
    ...buildScope(s, s),
    rank: i + 1,
    shareRede: redeFat > 0 ? (storeTotals.get(s)!.fat / redeFat) * 100 : 0,
    abertura: aberturaOf(s) ? monthLabel(aberturaOf(s)!) : null,
  }));
  const liderLoja = stores[0]?.faturamento ?? 1;
  const lojas: PerfilStoreSummary[] = stores.map((s) => ({
    key: s.key,
    label: s.label,
    ecommerce: s.ecommerce,
    rank: s.rank,
    faturamento: s.faturamento,
    qtde: s.qtde,
    precoMedio: s.precoMedio,
    shareRede: s.shareRede,
    crescimento: s.crescimento,
    abertura: s.abertura,
    barPct: liderLoja > 0 ? (s.faturamento / liderLoja) * 100 : 0,
  }));

  // ── detalhe do heatmap de tamanho: subgrupo campeão e (P/M/G) tamanho campeão ──
  const REDE_KEY = "__rede__";
  const gradeSub = new Map<string, Acc>(); // "grade|loja" → subgrupo
  for (const f of periodFacts) {
    const p = prodInfo.get(f.produto)!;
    const g = tamanhoLabel(p.grade);
    const sub = titleCase(p.subgrupo || "Sem subgrupo");
    for (const st of [f.store, REDE_KEY]) {
      const k = `${g}|${st}`;
      if (!gradeSub.has(k)) gradeSub.set(k, new Acc());
      gradeSub.get(k)!.add(sub, f.vendas, f.qtde);
    }
  }
  const gradeTam = await fetchTamanhoPorGrade();
  const detalheDe = (g: string, st: string): PerfilHeatDetalhe | undefined => {
    const sub = gradeSub.get(`${g}|${st}`);
    if (!sub) return undefined;
    // Só valores positivos no total: subgrupo com saldo negativo (troca maior que venda) não
    // pode empurrar o % do campeão acima de 100.
    const tot = [...sub.m.values()].reduce((a, v) => a + Math.max(0, v.fat), 0);
    const top = sub.sorted()[0];
    if (!top || tot <= 0) return undefined;
    const tam = gradeTam.get(`${g}|${st}`);
    const tamTot = tam ? [...tam.m.values()].reduce((a, v) => a + Math.max(0, v.qtde), 0) : 0;
    const tamTop = tam && tamTot > 0 ? [...tam.m.entries()].sort((a, b) => b[1].qtde - a[1].qtde)[0] : undefined;
    return {
      subgrupo: top[0],
      subgrupoShare: (top[1].fat / tot) * 100,
      tamanho: tamTop ? tamTop[0] : null,
      tamanhoShare: tamTop ? (tamTop[1].qtde / tamTot) * 100 : null,
    };
  };

  /**
   * Peças por tamanho das grades P/M/G (fashion), por loja e na rede: a função canônica com
   * `groupByTamanho`, recortada às grades fashion e no período inteiro (uma chamada).
   */
  async function fetchTamanhoPorGrade(): Promise<Map<string, Acc>> {
    const out = new Map<string, Acc>();
    const candidatos = [...prodInfo.entries()]
      .filter(([, p]) => {
        const g = tamanhoLabel(p.grade);
        return g !== "Único" && g !== "Sem grade" && !g.includes("×");
      })
      .map(([prod]) => prod);
    if (candidatos.length === 0) return out;
    const grades = await carregarGrades(candidatos);
    const fashion = new Map<string, Map<number, string>>(); // produto → ordinal → rótulo
    const gradesFashion = new Set<string>();
    for (const [prod, g] of grades) {
      if (!g.exigeTamanho) continue;
      fashion.set(prod, new Map(g.tamanhos.map((t) => [t.ordinal, t.label.toUpperCase()])));
      gradesFashion.add(prodInfo.get(prod)!.grade.toUpperCase());
    }
    if (gradesFashion.size === 0) return out;
    const rows = await fetchFilialProdutoSales(
      "scarfme",
      posMembers,
      ecomMembers,
      normalizeRangeForQuery({ start, end }),
      "month",
      {
        groupByFilial: true,
        groupByTamanho: true,
        includePrevious: false,
        limit: 0,
        dimensoes: { grades: [...gradesFashion] },
      }
    );
    for (const r of rows) {
      const prod = (r.produto ?? "").trim();
      const labels = fashion.get(prod);
      const store = storeOf(r.filial ?? "");
      if (!labels || !activeStores.has(store)) continue;
      const tam = labels.get(Number(r.tamanho ?? 0));
      if (!tam) continue;
      const g = tamanhoLabel(prodInfo.get(prod)!.grade);
      for (const st of [store, REDE_KEY]) {
        const k = `${g}|${st}`;
        if (!out.has(k)) out.set(k, new Acc());
        out.get(k)!.add(tam, Number(r.vendas ?? 0), Number(r.qtde ?? 0));
      }
    }
    return out;
  }

  // ── heatmaps loja × item (afinidade) ──
  const heatmaps: PerfilHeatmap[] = DIM_ORDER.map((d) => {
    const rows: PerfilHeatRow[] = redeDim
      .get(d)!
      .sorted()
      // Item com menos de 1% da rede vira ruído no heatmap (índices extremos sobre quase nada).
      .filter(([k, v]) => v.fat > 0 && redeShareOf(d, k) >= 1)
      .slice(0, d === "subgrupo" || d === "estampa" ? 10 : 8)
      .map(([k]) => {
        const redeShare = redeShareOf(d, k);
        return {
          key: k,
          label: k,
          redeShare,
          swatch: d === "paleta" ? swatchOf.get(k) : undefined,
          detalhe: d === "tamanho" ? detalheDe(k, REDE_KEY) : undefined,
          cells: stores.map((s) => {
            const it = s.dims.find((x) => x.key === d)!.items.find((x) => x.key === k);
            // Item fora do top da loja: recalcula direto (o top corta em N).
            const share = it ? it.share : storeDimShare(s.key, d, k);
            return {
              store: s.label,
              share,
              index: redeShare > 0 ? share / redeShare : 0,
              detalhe: d === "tamanho" ? detalheDe(k, s.key) : undefined,
            };
          }),
        };
      });
    const destaques: PerfilDestaque[] = [];
    for (const r of rows) {
      for (const c of r.cells) {
        if (c.index >= DESTAQUE_INDEX && c.share >= DESTAQUE_SHARE) {
          destaques.push({ dim: d, item: r.label, store: c.store, index: c.index, share: c.share, redeShare: r.redeShare });
        }
      }
    }
    destaques.sort((a, b) => b.index * Math.sqrt(b.share) - a.index * Math.sqrt(a.share));
    return { dim: d, label: DIM_META[d].label, universo: DIM_META[d].universo, rows, destaques: destaques.slice(0, 5) };
  });

  function storeDimShare(store: string, d: PerfilDimKey, k: string): number {
    let tot = 0;
    let val = 0;
    for (const f of periodFacts) {
      if (f.store !== store) continue;
      const key = dimKey(d, f);
      if (!key) continue;
      tot += f.vendas;
      if (key === k) val += f.vendas;
    }
    return tot > 0 ? (val / tot) * 100 : 0;
  }

  // ── coleções da rede (só royalties): top / bottom / heatmap ──
  // Ranking pela média mensal (desde o lançamento ou início do período) — mesma régua do
  // sinal. Metade de cima = "mais performaram"; metade de baixo, da pior para cima.
  const colecoesAll = rede.colecoes;
  const porMedia = [...colecoesAll].sort((a, b) => b.mediaMensal - a.mediaMensal);
  const metade = Math.ceil(porMedia.length / 2);
  const colecoesTop = porMedia.slice(0, metade);
  const colecoesBottom = porMedia.slice(metade).reverse();
  const colecaoHeatmap = {
    stores: stores.map((s) => s.label),
    rows: porMedia.map((c) => {
      const redeShare = c.share;
      return {
        key: c.code,
        label: c.desc,
        redeShare,
        cells: stores.map((s) => {
          const share = s.faturamento > 0 ? (colecaoStoreAcc.get(`${c.code}|${s.key}`).fat / s.faturamento) * 100 : 0;
          return { store: s.label, share, index: redeShare > 0 ? share / redeShare : 0 };
        }),
      };
    }),
  };

  // ── subgrupos: performance (% do faturamento) e manter/tirar (venda × estoque) ──
  // Ritmo = média mensal dos últimos ≤12 meses do período: com 3 meses, item de inverno
  // aparecia com estoque "para 28 meses" no verão e virava "tirar" só pela estação.
  const ritmoSegs = recenteMonths;
  const ritmoKeys = new Set(ritmoSegs.map((m) => m.key));
  const diasDe = (segs: MonthSeg[]) =>
    segs.reduce((a, m) => a + Math.round((parseIso(m.end).getTime() - parseIso(m.start).getTime()) / 86_400_000) + 1, 0);
  const ritmoDias = diasDe(ritmoSegs);
  /** Loja aberta no meio da janela: o ritmo conta só desde a abertura (Galeão, mai/26). */
  const ritmoDiasLoja = (store: string) => {
    const ab = aberturaOf(store);
    return ab ? diasDe(ritmoSegs.filter((m) => m.key >= ab)) : ritmoDias;
  };
  const subFat = new Acc(); // "sub|loja" (faturamento do período)
  const subRitmo = new Acc(); // "sub|loja" (peças no ritmo recente)
  const subRede = new Acc(); // sub
  const subRedeRitmo = new Acc();
  for (const f of periodFacts) {
    const sub = titleCase(prodInfo.get(f.produto)!.subgrupo) || "Sem subgrupo";
    subFat.add(`${sub}|${f.store}`, f.vendas, f.qtde);
    subRede.add(sub, f.vendas, f.qtde);
    if (ritmoKeys.has(f.month)) {
      subRitmo.add(`${sub}|${f.store}`, f.vendas, f.qtde);
      subRedeRitmo.add(sub, f.vendas, f.qtde);
    }
  }
  // Estoque usa o papel ATUAL da filial (a MSC já foi e-commerce, hoje é Higienópolis);
  // o storeOf da venda manda o histórico dela para o e-commerce, o que aqui seria errado.
  const lojaDoEstoque = (raw: string): string => {
    const f = (raw ?? "").trim();
    if (ecomSet.has(f)) return ECOMMERCE_LABEL;
    return (displayNames[f] ?? f).trim() || f;
  };
  const estoqueSub = await fetchEstoqueSubgrupoLoja(
    filterStockCarryingFilials(company, salesFiliais),
    lojaDoEstoque,
    new Set(stores.map((s) => s.key))
  );
  const porMesRitmo = (q: number, dias = ritmoDias) => (dias > 0 ? (Math.max(0, q) / dias) * 30 : 0);
  const coberturaDe = (estoque: number, vendaMes: number) => (vendaMes > 0 ? estoque / vendaMes : null);
  const decidir = (
    share: number,
    index: number,
    vendaMes: number,
    estoque: number,
    coberturaRede: number | null
  ): PerfilDecisao | null => {
    const cob = coberturaDe(estoque, vendaMes);
    if (share <= 0 && estoque <= 0) return null;
    // Sem venda no ritmo e com pouco estoque: não há o que decidir.
    if (vendaMes <= 0 && estoque < SUB_REGRA.tirarEstoqueMin) return null;
    // Parado: sem venda recente com estoque relevante, ou vende pouco ali e tem estoque para muitos meses.
    if ((vendaMes <= 0 && estoque >= SUB_REGRA.tirarEstoqueMin) ||
        (index > 0 && index <= SUB_REGRA.tirarIndex && cob !== null && cob >= SUB_REGRA.tirarCoberturaMin && estoque >= SUB_REGRA.tirarEstoqueMin)) {
      return "TIRAR";
    }
    // Excesso relativo: estoque para mais de um ano e o dobro do que a rede carrega no subgrupo.
    if (cob !== null && cob >= SUB_REGRA.excessoCoberturaMin && estoque >= SUB_REGRA.tirarEstoqueMin &&
        coberturaRede !== null && cob >= coberturaRede * SUB_REGRA.excessoVsRede) {
      return "TIRAR";
    }
    // Vende mais que a rede ali e o estoque não segura: reforçar.
    if (index >= SUB_REGRA.reforcarIndex && vendaMes > 0 && (cob ?? 0) <= SUB_REGRA.reforcarCoberturaMax) {
      return "REFORCAR";
    }
    return "MANTER";
  };
  const subKeys = new Set<string>([...subRede.m.keys()].filter((k) => subRede.get(k).fat > 0));
  for (const k of estoqueSub.keys()) {
    const sub = k.split("|")[0]!;
    if ((estoqueSub.get(k) ?? 0) > 0) subKeys.add(sub);
  }
  const subRows: PerfilSubgrupoLinha[] = [...subKeys]
    .map((sub) => {
      const redeFatSub = Math.max(0, subRede.get(sub).fat);
      const redeShare = redeFat > 0 ? (redeFatSub / redeFat) * 100 : 0;
      const redeVendaMes = porMesRitmo(subRedeRitmo.get(sub).qtde);
      const redeEstoque = stores.reduce((a, st) => a + (estoqueSub.get(`${sub}|${st.key}`) ?? 0), 0);
      const redeCobertura = coberturaDe(redeEstoque, redeVendaMes);
      const cells = stores.map((st) => {
        const fat = Math.max(0, subFat.get(`${sub}|${st.key}`).fat);
        const share = st.faturamento > 0 ? (fat / st.faturamento) * 100 : 0;
        const index = redeShare > 0 ? share / redeShare : 0;
        const vendaMes = porMesRitmo(subRitmo.get(`${sub}|${st.key}`).qtde, ritmoDiasLoja(st.key));
        const estoque = estoqueSub.get(`${sub}|${st.key}`) ?? 0;
        return {
          store: st.label,
          share,
          index,
          vendaMes,
          estoque,
          cobertura: coberturaDe(estoque, vendaMes),
          decisao: decidir(share, index, vendaMes, estoque, redeCobertura),
        };
      });
      return {
        key: sub,
        label: sub,
        redeShare,
        redeFat: redeFatSub,
        redeVendaMes,
        redeEstoque,
        redeCobertura,
        cells,
      };
    })
    .sort((a, b) => b.redeFat - a.redeFat || b.redeEstoque - a.redeEstoque);
  const curtoData = (isoD: string) => `${isoD.slice(8)}/${isoD.slice(5, 7)}/${isoD.slice(2, 4)}`;
  const subgrupos: PerfilSubgrupoMatriz = {
    stores: stores.map((s) => s.label),
    rows: subRows.filter((r) => r.redeFat > 0),
    rowsDecisao: subRows.filter(
      (r) =>
        !SUB_DECISAO_FORA.has(r.key.toUpperCase()) &&
        (r.redeShare >= SUB_DECISAO_MIN_SHARE || r.redeEstoque >= SUB_DECISAO_MIN_ESTOQUE)
    ),
    porPagina: SUB_POR_PAGINA,
    decisaoMinShare: SUB_DECISAO_MIN_SHARE,
    decisaoMinEstoque: SUB_DECISAO_MIN_ESTOQUE,
    ritmoLabel: `${curtoData(ritmoSegs[0]!.start)}–${curtoData(ritmoSegs[ritmoSegs.length - 1]!.end)}`,
    regra: SUB_REGRA,
  };
  const subPaginas =
    Math.max(1, Math.ceil(subgrupos.rows.length / SUB_POR_PAGINA)) +
    Math.max(1, Math.ceil(subgrupos.rowsDecisao.length / SUB_POR_PAGINA));

  // ── narrativa ──
  // Período em meses fechados → "DEZ/2024 – NOV/2026"; senão a data exata do fim
  // ("JAN/2025 – 06 DEZ/2026"), para ninguém ler um dezembro parcial como mês cheio.
  const fechaMes = (iso: string) => shiftYear(iso, 0) === iso && parseIso(iso).getUTCDate() === lastDay(iso);
  const abreMes = (iso: string) => iso.endsWith("-01");
  const mesAno = (key: string) => monthLabel(key).toUpperCase().replace("/", "/20");
  const periodoFechado = abreMes(start) && fechaMes(end);
  const periodo = {
    start,
    end,
    label: `${abreMes(start) ? mesAno(periodMonths[0]!.key) : `${start.slice(8)} ${mesAno(periodMonths[0]!.key)}`} – ${
      fechaMes(end)
        ? mesAno(periodMonths[periodMonths.length - 1]!.key)
        : `${end.slice(8)} ${mesAno(periodMonths[periodMonths.length - 1]!.key)}`
    }`,
    range: `${fmtBr(start)} a ${fmtBr(end)}`,
    meses: periodMonths.length,
    duracao: !periodoFechado
      ? `${fmtBr(start)} a ${fmtBr(end)}`
      : periodMonths.length === 24
        ? "últimos 2 anos"
        : periodMonths.length === 12
          ? "último ano"
          : `${periodMonths.length} meses`,
  };
  /** "dez/25–nov/26" em meses fechados; "01/01/26–06/12/26" quando a janela corta um mês. */
  const janelaLabel = (segs: MonthSeg[]) => {
    const a = segs[0]!;
    const b = segs[segs.length - 1]!;
    if (abreMes(a.start) && fechaMes(b.end)) {
      return `${monthLabel(a.key.replace("B|", ""))}–${monthLabel(b.key.replace("B|", ""))}`;
    }
    const curto = (iso: string) => `${iso.slice(8)}/${iso.slice(5, 7)}/${iso.slice(2, 4)}`;
    return `${curto(a.start)}–${curto(b.end)}`;
  };
  const recenteLabel = janelaLabel(recenteMonths);
  const baseLabel = janelaLabel(baseSegs);

  rede.insights = redeInsights(rede, stores, heatmaps, recenteLabel, baseLabel);
  for (const s of stores) s.insights = storeInsights(s, stores.length, recenteLabel, baseLabel);

  const tendenciasPorLoja = stores.map((s) => ({ store: s.label, tecido: s.tecido }));

  // Páginas (tem que bater com PerfilRedeDeck): rede = capa, lojas, crescimento, top 10,
  // perfil, 4 de afinidade (tecido+tipo, estampa+paleta, tamanho, subgrupo), tecido por
  // semestre, sobe/cai, coleções top, coleções bottom, coleção × loja (14) + subgrupos
  // (performance e manter/tirar, N páginas cada) · por loja 4.
  const totalPages = 14 + subPaginas + stores.length * 4;

  return {
    period: periodo,
    comparacao: {
      recenteLabel,
      baseLabel,
      label: `${recenteLabel} vs ${baseLabel}`,
      baseDentroDoPeriodo: baseSegs.every((s) => periodKeys.has(s.key.replace("B|", ""))),
    },
    tecidoOrdem,
    rede: {
      ...rede,
      lojas,
      heatmaps,
      tendenciasPorLoja,
      colecoesTop,
      colecoesBottom,
      colecoesTotal: colecoesAll.length,
      colecoesRoyalties: ROYALTY_CODES.size,
      colecaoHeatmap,
      subgrupos,
    },
    stores,
    totalPages,
  };
}

// ─── cadastro: lançamento das coleções ───────────────────────────────────────

/** Coleção → "YYYY-MM" do 1º produto cadastrado nela (MIN(PRODUTOS.DATA_CADASTRAMENTO)). */
async function fetchLancamentoColecoes(codes: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const uniq = [...new Set(codes.map((c) => c.trim().toUpperCase()).filter(Boolean))];
  for (let i = 0; i < uniq.length; i += 500) {
    const batch = uniq.slice(i, i + 500);
    const rows = await withRequest(async (req) => {
      batch.forEach((c, idx) => req.input(`lancCol${idx}`, sql.VarChar, c));
      const ph = batch.map((_, idx) => `@lancCol${idx}`).join(", ");
      const r = await req.query<{ cod: string; prim: Date | null }>(
        `SELECT UPPER(LTRIM(RTRIM(COLECAO))) AS cod, MIN(DATA_CADASTRAMENTO) AS prim
           FROM PRODUTOS WITH (NOLOCK)
          WHERE UPPER(LTRIM(RTRIM(COLECAO))) IN (${ph})
          GROUP BY UPPER(LTRIM(RTRIM(COLECAO)))`
      );
      return r.recordset;
    });
    for (const r of rows) {
      if (!r.prim) continue;
      const d = new Date(r.prim);
      out.set(r.cod, `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
    }
  }
  return out;
}

// ─── narrativa automática ────────────────────────────────────────────────────

function pct(v: number, digits = 1): string {
  return `${v.toLocaleString("pt-BR", { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`;
}
function idx(v: number): string {
  return `${v.toLocaleString("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}×`;
}
function brl(v: number): string {
  return v.toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });
}

/**
 * Leitura do mix de tecido: compara o último semestre com o MESMO semestre um ano antes
 * (estação contra estação). Prioriza virada de liderança ("Poliéster liderava, a Seda
 * passou à frente"); senão, a maior subida/queda (≥ 4 pp).
 */
function leituraTecido(semestres: PerfilTecidoSemestre[]): string | null {
  const last = semestres[semestres.length - 1];
  const prev = semestres.length >= 3 ? semestres[semestres.length - 3] : semestres[0];
  if (!last || !prev || last === prev || !last.comparavel || !prev.comparavel) return null;
  const real = (s: PerfilTecidoSemestre) => s.slices.filter((x) => x.key !== "__outros__");
  const leader = (s: PerfilTecidoSemestre) => [...real(s)].sort((a, b) => b.share - a.share);
  const pa = leader(prev)[0];
  const la = leader(last)[0];
  if (pa && la && pa.key !== la.key) {
    const laAntes = prev.slices.find((x) => x.key === la.key)!.share;
    const paAgora = last.slices.find((x) => x.key === pa.key)!.share;
    if (la.share - paAgora < 1.5) {
      return (
        `${pa.label} liderava em ${prev.label} (${pct(pa.share, 0)} × ${pct(laAntes, 0)} de ${la.label}); ` +
        `em ${last.label} ${la.label} alcançou ${pa.label} (${pct(la.share, 0)} × ${pct(paAgora, 0)}).`
      );
    }
    return (
      `${pa.label} liderava em ${prev.label} (${pct(pa.share, 0)} × ${pct(laAntes, 0)} de ${la.label}); ` +
      `em ${last.label} ${la.label} passou à frente (${pct(la.share, 0)} × ${pct(paAgora, 0)}).`
    );
  }
  const moves = real(last).map((x) => {
    const b = prev.slices.find((y) => y.key === x.key)!.share;
    return { label: x.label, b, r: x.share, d: x.share - b };
  });
  const up = [...moves].sort((a, b) => b.d - a.d)[0]!;
  const down = [...moves].sort((a, b) => a.d - b.d)[0]!;
  const parts: string[] = [];
  if (up.d >= 4) parts.push(`${up.label} subiu de ${pct(up.b, 0)} para ${pct(up.r, 0)}`);
  if (down.d <= -4) parts.push(`${down.label} caiu de ${pct(down.b, 0)} para ${pct(down.r, 0)}`);
  if (parts.length === 0) return null;
  return `De ${prev.label} para ${last.label}, ${parts.join(" e ")} do mix de tecidos.`;
}

function redeInsights(
  rede: PerfilScopeSection,
  stores: PerfilStoreSection[],
  heatmaps: PerfilHeatmap[],
  recenteLabel: string,
  baseLabel: string
): string[] {
  const out: string[] = [];
  if (rede.crescimento !== null) {
    out.push(
      `A rede ${rede.crescimento >= 0 ? "cresceu" : "caiu"} ${pct(Math.abs(rede.crescimento))} em ${recenteLabel} contra ${baseLabel}.`
    );
  }
  const comBase = stores.filter((s) => s.crescimento !== null);
  if (comBase.length > 1) {
    const best = [...comBase].sort((a, b) => b.crescimento! - a.crescimento!)[0]!;
    const worst = [...comBase].sort((a, b) => a.crescimento! - b.crescimento!)[0]!;
    out.push(
      `Quem mais cresceu: ${best.label} (${best.crescimento! >= 0 ? "+" : ""}${pct(best.crescimento!)}). ` +
        `Quem mais perdeu ritmo: ${worst.label} (${worst.crescimento! >= 0 ? "+" : ""}${pct(worst.crescimento!)}).`
    );
  }
  const tec = rede.dims.find((d) => d.key === "tecido")!.items[0];
  if (tec) out.push(`${tec.label} é o tecido que mais fatura: ${pct(tec.share)} das peças de tecido.`);
  if (rede.tecido.leitura) out.push(rede.tecido.leitura);
  const all = heatmaps.flatMap((h) => h.destaques.map((d) => ({ ...d, dimLabel: h.label })));
  all.sort((a, b) => b.index * Math.sqrt(b.share) - a.index * Math.sqrt(a.share));
  for (const d of all.slice(0, 2)) {
    out.push(
      `${d.item} pesa ${idx(d.index)} mais em ${d.store} do que na rede (${pct(d.share)} do mix vs ${pct(d.redeShare)}).`
    );
  }
  return out;
}

function storeInsights(
  s: PerfilStoreSection,
  nStores: number,
  recenteLabel: string,
  baseLabel: string
): string[] {
  const out: string[] = [];
  out.push(`${s.rank}º lugar em faturamento entre ${nStores} lojas e canais — ${pct(s.shareRede)} da rede.`);
  if (s.crescimento !== null) {
    out.push(
      `${s.crescimento >= 0 ? "Cresceu" : "Caiu"} ${pct(Math.abs(s.crescimento))} em ${recenteLabel} contra ${baseLabel}.`
    );
  } else if (s.abertura) {
    out.push(`Começou a vender em ${s.abertura} — sem ano anterior completo para comparar crescimento.`);
  }
  // Assinatura: item com maior afinidade e peso relevante.
  const sig = s.dims
    .filter((d) => d.key !== "subgrupo")
    .flatMap((d) => d.items.filter((i) => i.key !== "__outros__").map((i) => ({ ...i, dimLabel: d.label })))
    .filter((i) => i.share >= 5 && i.index >= 1.2)
    .sort((a, b) => b.index * Math.sqrt(b.share) - a.index * Math.sqrt(a.share))
    .slice(0, 2);
  for (const i of sig) {
    out.push(`Vende ${idx(i.index)} mais ${i.label} que a média da rede (${pct(i.share)} do mix vs ${pct(i.redeShare)}).`);
  }
  if (s.tecido.leitura) out.push(s.tecido.leitura);
  const top = s.topProdutos[0];
  if (top) out.push(`Campeão do período: ${titleCase(top.descricao)} — ${brl(top.faturamento)} em ${Math.round(top.qtde)} peças.`);
  return out.slice(0, 6);
}
