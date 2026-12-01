import sql from "mssql";

import { withRequest } from "@/lib/db/connection";
import { fetchProductsWithDetails, type ProductDetail } from "@/lib/repositories/products";
import { shopifyGraphql } from "@/lib/shopify/client";

/**
 * Deck "Black Friday · Top com desconto" do Gerador de Apresentações (ScarfMe).
 *
 * Mesmo molde visual do "Top Produtos" (slides 1280×905 = A4 paisagem), outra pergunta:
 * quais produtos que estavam COM DESCONTO mais venderam no período, o que tinham de
 * estoque antes e quanto ficou depois, quantos produtos PARADOS acordaram e o que os
 * KITS montados pelos clientes no Shopify renderam.
 *
 * ── Quem estava com desconto ─────────────────────────────────────────────────────────
 * Fonte = histórico de preço do próprio dashboard (NERD_PRECO_HISTORICO, tabela 01,
 * PRECO1, mais o líquido por cor de NERD_PRECO_COR_HISTORICO). Para cada produto (e
 * para cada cor que teve preço próprio) o caminho do preço é refeito em ordem —
 * lotes, estornos (REVERTE_LOTE) e ajustes manuais — e o dia conta como "com desconto"
 * quando, no fim do dia, o preço vigente está abaixo do preço cheio (VALOR_ANTERIOR da
 * 1ª rebaixa). Por isso entram a Black e qualquer outra rebaixa do período (ex.: o
 * "Desconto 5%" dos kaftans), e saem: brinde a R$ 0,01, cor que voltou ao preço cheio
 * ("cores fora da planilha") e produto que voltou ao cheio no meio do mês.
 *
 * ── Venda ────────────────────────────────────────────────────────────────────────────
 * SEMPRE pela função canônica `fetchProductsWithDetails` (regra única de venda com
 * trocas, CLAUDE.md) — nenhuma SQL de venda aqui. Ela é chamada uma vez por JANELA de
 * desconto distinta (com `produtoIds`), então só entra a venda feita enquanto o
 * produto estava com desconto. O total do mês (denominador dos %) é a mesma função,
 * sem recorte.
 *
 * ── Estoque antes × depois ───────────────────────────────────────────────────────────
 * Não existe foto histórica de estoque no Linx. "Depois" e "antes" são remontados a
 * partir da foto de hoje (ESTOQUE_PRODUTOS) rebobinando as 8 fontes canônicas de
 * movimento (CLAUDE.md, "RECONSTRUIR ESTOQUE POR MOVIMENTO" — SQL copiada de
 * scripts/conferir-movimento-estoque.mjs / app/api/extrato-produto). Só auditoria:
 * nada aqui substitui o estoque do Linx. Negativos nunca contam (clamp por filial).
 *
 * ── Parados ──────────────────────────────────────────────────────────────────────────
 * Produto com mais de `PARADO_CADASTRO_MESES` de cadastro, com estoque no início do
 * período e cobertura ≥ `PARADO_COBERTURA_MESES` (estoque ÷ venda média mensal dos
 * `PARADO_JANELA_DIAS` anteriores; sem venda = cobertura infinita), que vendeu no
 * período. Vale para qualquer produto, com ou sem desconto.
 *
 * ── Kits do Shopify ──────────────────────────────────────────────────────────────────
 * Os kits ("3 LENÇOS POR R$ 298,00", "8 LENÇOS POR R$ 648,00"…) são descontos
 * AUTOMÁTICOS do Shopify que o cliente monta no carrinho — o Linx não sabe deles.
 * Lidos pedido a pedido na API do Shopify (alocação de desconto por linha). Visão
 * operacional do site: nunca somar com o faturamento do Linx.
 */

/** Quantos dias antes do período o histórico de preço é lido (desconto que já vinha). */
const LOOKBACK_DIAS = 60;
/** Preço vigente ≤ isto não é desconto, é brinde (ex.: SACOLA a R$ 0,01). */
const PRECO_BRINDE_MAX = 1;
/** Itens no top geral. */
const TOP_GERAL = 15;
/** Itens por página de categoria. */
const TOP_CATEGORIA = 10;
/**
 * Subgrupo ganha página com pelo menos isto de produtos com venda… (mesma regra do
 * Top Produtos: itens >= 4 OU participação >= 0,5%)
 */
const MIN_PRODUTOS_PAGINA = 4;
/** …ou, com menos produtos, esta participação (%) na venda com desconto. */
const MIN_PERC_PAGINA = 0.5;
/** Parado: cadastro mais antigo que isto (meses antes do início do período). */
const PARADO_CADASTRO_MESES = 6;
/** Parado: estoque no início cobria pelo menos isto de meses no ritmo anterior. */
const PARADO_COBERTURA_MESES = 24;
/** Parado: estoque mínimo no início (abaixo disso a venda veio de reposição, não do parado). */
const PARADO_ESTOQUE_MIN = 5;
/** Parado: janela de ritmo antes do período. */
const PARADO_JANELA_DIAS = 90;
/** Linhas da tabela de parados. */
const PARADOS_TABELA = 12;
/** Linhas da lista "maiores escoamentos". */
const ESCOAMENTO_TABELA = 10;
/** Estoque mínimo no início para entrar no ranking de escoamento. */
const ESCOAMENTO_MIN_ANTES = 10;

/**
 * Produtos que a diretoria aponta como parados mesmo sem passar no critério de dados
 * (ex.: código novo feito de material antigo). Entram destacados, com o motivo.
 */
const PARADOS_INDICADOS: Record<string, Array<{ produto: string; motivo: string }>> = {
  scarfme: [
    {
      produto: "14.15.0085",
      motivo: "indicado pela diretoria — código novo (cadastro 26/10/2026), produzido em novembro",
    },
  ],
};

export interface BlackDescontoParams {
  company?: string;
  range?: { start?: string; end?: string };
}

export interface BlackDescontoItem {
  rank: number;
  produto: string;
  descricao: string;
  grupo: string;
  subgrupo: string;
  grade: string;
  /** Cores que venderam com desconto (descrição) — o deck mostra "N cores". */
  cores: string[];
  precoCheio: number | null;
  precoDesconto: number | null;
  /** 0–100. */
  descontoPct: number | null;
  /** yyyy-MM-dd do 1º dia com desconto no período. */
  desde: string;
  faturamento: number;
  qtde: number;
  precoMedio: number;
  estoqueAntes: number;
  estoqueDepois: number;
  barPct: number;
}

export interface BlackDescontoCategoria {
  categoria: string;
  rank: number;
  faturamento: number;
  qtde: number;
  produtos: number;
  percDesconto: number;
  estoqueAntes: number;
  estoqueDepois: number;
  /** % do estoque inicial que saiu (vendido ÷ antes), 0–100. */
  escoamentoPct: number;
  barPct: number;
  items: BlackDescontoItem[];
  temPagina: boolean;
}

export interface BlackParadoItem {
  produto: string;
  descricao: string;
  grupo: string;
  subgrupo: string;
  grade: string;
  cadastro: string;
  venda90: number;
  estoqueAntes: number;
  qtde: number;
  faturamento: number;
  estoqueDepois: number;
  /** Meses de cobertura no início (null = sem venda antes, cobertura infinita). */
  coberturaMeses: number | null;
  emDesconto: boolean;
  indicado: string | null;
}

export interface BlackKit {
  titulo: string;
  /** Peças que formam o kit (o número do título: 3, 8…). */
  tamanhoKit: number | null;
  pedidos: number;
  pecas: number;
  /** Kits completos montados (Σ por pedido de ⌊peças ÷ tamanho⌋). */
  kits: number;
  bruto: number;
  desconto: number;
  liquido: number;
  ticketMedio: number;
  /** Peças por medida (50x50, 8x130…). */
  porMedida: Array<{ medida: string; pecas: number; liquido: number }>;
  topEstampas: Array<{ nome: string; medida: string; pecas: number }>;
  primeiroDia: string;
  ultimoDia: string;
}

export interface BlackKitsResumo {
  disponivel: boolean;
  erro: string | null;
  /** Kits de lenços (o destaque da página). */
  lencos: BlackKit[];
  /** Demais promoções automáticas do site no período (combos de pashmina, alças…). */
  outros: BlackKit[];
  pedidosAnalisados: number;
}

export interface BlackDescontoPayload {
  period: {
    start: string;
    end: string;
    label: string;
    range: string;
    longLabel: string;
  };
  totals: {
    faturamentoPeriodo: number;
    pecasPeriodo: number;
    faturamento: number;
    pecas: number;
    percPeriodo: number;
    produtosComVenda: number;
    produtosEmDesconto: number;
    /** Desconto médio ponderado pelas peças (0–100), sobre o preço cheio. */
    descontoMedioPct: number | null;
    estoqueAntes: number;
    estoqueDepois: number;
    escoamentoPct: number;
    categorias: number;
  };
  top: BlackDescontoItem[];
  categorias: BlackDescontoCategoria[];
  escoamento: BlackDescontoItem[];
  parados: {
    criterio: string;
    total: number;
    pecas: number;
    faturamento: number;
    estoqueAntes: number;
    estoqueDepois: number;
    emDesconto: number;
    /** Parados sem NENHUMA venda na janela anterior (parado total). */
    semVendaAntes: number;
    items: BlackParadoItem[];
    indicados: BlackParadoItem[];
  };
  kits: BlackKitsResumo;
  totalPages: number;
}

// ───────────────────────────── utilidades ─────────────────────────────

const MESES = [
  "JANEIRO", "FEVEREIRO", "MARÇO", "ABRIL", "MAIO", "JUNHO",
  "JULHO", "AGOSTO", "SETEMBRO", "OUTUBRO", "NOVEMBRO", "DEZEMBRO",
];

function clean(value: unknown): string {
  const t = String(value ?? "").trim().replace(/\s+/g, " ");
  return t === "-" ? "" : t;
}

/** Cor: '06' e '6' são a mesma (varejo manda com zero, e-commerce sem). */
function corKey(value: unknown): string {
  const t = String(value ?? "").trim();
  return /^\d+$/.test(t) ? String(Number(t)) : t.toUpperCase();
}

function pct(part: number, total: number): number {
  return total > 0 ? (part / total) * 100 : 0;
}

function barPctOf(value: number, leader: number): number {
  return leader > 0 ? Math.round((value / leader) * 1000) / 10 : 0;
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function addMonths(iso: string, months: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

function daysBetween(startIso: string, endIso: string): string[] {
  const out: string[] = [];
  for (let d = startIso; d <= endIso; d = addDays(d, 1)) out.push(d);
  return out;
}

function fmtDateBr(iso: string): string {
  const [y, m, d] = iso.split("-");
  return y && m && d ? `${d}/${m}/${y}` : iso;
}

/**
 * DATA_ALTERACAO é hora de Brasília gravada como se fosse UTC (GETDATE() no servidor):
 * o ISO "cru" já é o relógio de Brasília.
 */
function isoBrasilia(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 19);
  return String(value ?? "").replace(" ", "T").slice(0, 19);
}

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function buildPeriod(startIso: string, endIso: string) {
  const s = new Date(`${startIso}T12:00:00Z`);
  const e = new Date(`${endIso}T12:00:00Z`);
  const mesS = MESES[s.getUTCMonth()];
  const mesE = MESES[e.getUTCMonth()];
  const mesmoMes = s.getUTCMonth() === e.getUTCMonth() && s.getUTCFullYear() === e.getUTCFullYear();
  return {
    start: startIso,
    end: endIso,
    label: mesmoMes ? `${mesS} ${s.getUTCFullYear()}` : `${mesS.slice(0, 3)}–${mesE.slice(0, 3)} ${e.getUTCFullYear()}`,
    range: `${fmtDateBr(startIso)} a ${fmtDateBr(endIso)}`,
    longLabel: mesmoMes
      ? `${mesS.toLowerCase()} de ${s.getUTCFullYear()}`
      : `${fmtDateBr(startIso)} a ${fmtDateBr(endIso)}`,
  };
}

/** Lista de códigos de produto como literais SQL (código do Linx: letras, dígitos, ponto). */
function sqlLista(produtos: string[]): string {
  return produtos
    .map((p) => p.trim())
    .filter((p) => /^[\w.\- ]+$/.test(p))
    .map((p) => `'${p}'`)
    .join(",");
}

// ───────────────────────── desconto: caminho do preço ─────────────────────────

interface PrecoEvento {
  /** yyyy-MM-ddTHH:mm:ss (Brasília). */
  quando: string;
  de: number | null;
  para: number | null;
}

interface CaminhoPreco {
  eventos: PrecoEvento[];
  /** Preço cheio = VALOR_ANTERIOR da 1ª rebaixa. */
  cheio: number | null;
}

interface JanelaDesconto {
  start: string;
  end: string;
}

interface ChaveDesconto {
  /** Dias (yyyy-MM-dd) com desconto vigente no fim do dia. */
  dias: Set<string>;
  janelas: JanelaDesconto[];
  cheio: number | null;
  /** Preço vigente no último dia com desconto. */
  precoDesconto: number | null;
}

async function fetchCaminhosPreco(company: string, desde: string, ateExclusivo: string) {
  const [prodRows, corRows] = await withRequest(async (request) => {
    request.input("bdEmpresa", sql.VarChar, company);
    request.input("bdDesde", sql.VarChar, desde);
    request.input("bdAte", sql.VarChar, ateExclusivo);
    const prod = await request.query<Record<string, unknown>>(`
      SELECT h.ID, h.DATA_ALTERACAO, RTRIM(h.PRODUTO) AS PRODUTO, h.VALOR_ANTERIOR, h.VALOR_NOVO
      FROM NERD_PRECO_HISTORICO h WITH (NOLOCK)
      WHERE h.EMPRESA = @bdEmpresa AND h.ORIGEM = 'PRODUTOS_PRECOS' AND h.CAMPO = 'PRECO1'
        AND h.COD_TABELA = '01'
        AND h.DATA_ALTERACAO >= @bdDesde AND h.DATA_ALTERACAO < @bdAte
      ORDER BY h.ID
    `);
    const cor = await request.query<Record<string, unknown>>(`
      SELECT h.ID, h.DATA_ALTERACAO, RTRIM(h.PRODUTO) AS PRODUTO, RTRIM(h.COR_PRODUTO) AS COR,
             h.VALOR_ANTERIOR, h.VALOR_NOVO
      FROM NERD_PRECO_COR_HISTORICO h WITH (NOLOCK)
      WHERE h.EMPRESA = @bdEmpresa AND h.CAMPO = 'PRECO_LIQUIDO1' AND h.COD_TABELA = '01'
        AND h.DATA_ALTERACAO >= @bdDesde AND h.DATA_ALTERACAO < @bdAte
      ORDER BY h.ID
    `);
    return [prod.recordset, cor.recordset] as const;
  });

  const porProduto = new Map<string, CaminhoPreco>();
  for (const r of prodRows) {
    const produto = clean(r.PRODUTO);
    if (!produto) continue;
    const ev = { quando: isoBrasilia(r.DATA_ALTERACAO), de: num(r.VALOR_ANTERIOR), para: num(r.VALOR_NOVO) };
    const c = porProduto.get(produto) ?? { eventos: [], cheio: null };
    c.eventos.push(ev);
    if (c.cheio === null && ev.de !== null && ev.para !== null && ev.para < ev.de && ev.para > PRECO_BRINDE_MAX) {
      c.cheio = ev.de;
    }
    porProduto.set(produto, c);
  }

  const porCor = new Map<string, Map<string, CaminhoPreco>>();
  for (const r of corRows) {
    const produto = clean(r.PRODUTO);
    if (!produto) continue;
    const ck = corKey(r.COR);
    const ev = { quando: isoBrasilia(r.DATA_ALTERACAO), de: num(r.VALOR_ANTERIOR), para: num(r.VALOR_NOVO) };
    const m = porCor.get(produto) ?? new Map<string, CaminhoPreco>();
    const c = m.get(ck) ?? { eventos: [], cheio: null };
    c.eventos.push(ev);
    if (c.cheio === null && ev.de !== null && ev.para !== null && ev.para < ev.de && ev.para > PRECO_BRINDE_MAX) {
      c.cheio = ev.de;
    }
    m.set(ck, c);
    porCor.set(produto, m);
  }
  return { porProduto, porCor };
}

/** Preço vigente no fim de `dia` segundo uma lista de eventos ordenada (null = sem evento até lá). */
function precoNoFimDoDia(eventos: PrecoEvento[], dia: string): number | null {
  let preco: number | null = null;
  const limite = `${dia}T23:59:59`;
  for (const ev of eventos) {
    if (ev.quando > limite) break;
    preco = ev.para;
  }
  return preco;
}

function janelasDeDias(dias: string[]): JanelaDesconto[] {
  const out: JanelaDesconto[] = [];
  for (const d of dias) {
    const last = out[out.length - 1];
    if (last && addDays(last.end, 1) === d) last.end = d;
    else out.push({ start: d, end: d });
  }
  return out;
}

/**
 * Para cada produto (chave `produto|*`) e cada cor com preço próprio (`produto|cor`),
 * os dias do período em que o preço vigente estava abaixo do cheio.
 * Cor com evento próprio passa a seguir o preço da cor a partir desse evento.
 */
function calcularDescontos(
  porProduto: Map<string, CaminhoPreco>,
  porCor: Map<string, Map<string, CaminhoPreco>>,
  diasPeriodo: string[]
): Map<string, ChaveDesconto> {
  const out = new Map<string, ChaveDesconto>();
  const produtos = new Set([...porProduto.keys(), ...porCor.keys()]);

  const avalia = (
    chave: string,
    precoDoDia: (dia: string) => number | null,
    cheio: number | null
  ) => {
    if (cheio === null) return;
    const dias: string[] = [];
    let precoDesconto: number | null = null;
    for (const dia of diasPeriodo) {
      const preco = precoDoDia(dia);
      if (preco !== null && preco < cheio - 0.005 && preco > PRECO_BRINDE_MAX) {
        dias.push(dia);
        precoDesconto = preco;
      }
    }
    if (dias.length === 0) return;
    out.set(chave, { dias: new Set(dias), janelas: janelasDeDias(dias), cheio, precoDesconto });
  };

  for (const produto of produtos) {
    const cp = porProduto.get(produto);
    if (cp) avalia(`${produto}|*`, (dia) => precoNoFimDoDia(cp.eventos, dia), cp.cheio);

    const cores = porCor.get(produto);
    if (!cores) continue;
    for (const [ck, cc] of cores) {
      const primeiroEventoCor = cc.eventos[0]?.quando ?? "9999";
      // Até o 1º evento da cor ela segue o produto; depois, o preço da própria cor.
      const precoDoDia = (dia: string) =>
        `${dia}T23:59:59` < primeiroEventoCor
          ? cp
            ? precoNoFimDoDia(cp.eventos, dia)
            : null
          : precoNoFimDoDia(cc.eventos, dia);
      const cheio = cp?.cheio ?? cc.cheio;
      avalia(`${produto}|${ck}`, precoDoDia, cheio);
      // Cor com caminho próprio sem nenhum dia de desconto: marca vazia, para não
      // herdar o desconto do produto (ex.: "cores fora da planilha").
      if (!out.has(`${produto}|${ck}`) && cheio !== null) {
        out.set(`${produto}|${ck}`, { dias: new Set(), janelas: [], cheio, precoDesconto: null });
      }
    }
  }
  return out;
}

// ───────────────────────── estoque antes × depois ─────────────────────────

interface EstoqueSku {
  antes: number;
  depois: number;
}

/**
 * Estoque no início de `d1` (antes) e no fim da véspera de `d2` (depois), por produto ×
 * cor, somando por filial só o que é positivo. Rebobina a foto de hoje pelas 8 fontes
 * canônicas de movimento — SQL copiada de scripts/conferir-movimento-estoque.mjs (a
 * referência do extrato-produto), só com o recorte de data acrescentado. Venda é QTDE
 * (nunca QTDE_CANCELADA); sem ENTRADAS (NF de compra); NF de saída sem filtro de natureza.
 */
async function fetchEstoqueAntesDepois(
  produtos: string[],
  d1: string,
  d2: string
): Promise<Map<string, EstoqueSku>> {
  const out = new Map<string, EstoqueSku>();
  const lista = sqlLista(Array.from(new Set(produtos)));
  if (!lista) return out;

  const mov = (sinal: "" | "-", from: string, extra: string, data: string, filial: string, qtde: string) => `
    SELECT ${filial} AS FILIAL, RTRIM(p.PRODUTO) AS PRODUTO, RTRIM(ISNULL(p.COR_PRODUTO, '')) AS COR,
      SUM(CASE WHEN ${data} >= '${d1}' THEN ${sinal}${qtde} ELSE 0 END) AS M1,
      SUM(CASE WHEN ${data} >= '${d2}' THEN ${sinal}${qtde} ELSE 0 END) AS M2
    ${from}
    WHERE p.PRODUTO IN (${lista}) AND ${data} >= '${d1}' ${extra}
    GROUP BY ${filial}, RTRIM(p.PRODUTO), RTRIM(ISNULL(p.COR_PRODUTO, ''))`;

  const query = `
    WITH m AS (
      ${mov("", `FROM ESTOQUE_PROD_ENT e WITH (NOLOCK) JOIN ESTOQUE_PROD1_ENT p WITH (NOLOCK) ON e.ROMANEIO_PRODUTO = p.ROMANEIO_PRODUTO AND (p.FILIAL IS NULL OR LTRIM(RTRIM(p.FILIAL)) = '' OR p.FILIAL = e.FILIAL)`, "", "e.EMISSAO", "e.FILIAL", "p.QTDE")}
      UNION ALL
      ${mov("-", `FROM ESTOQUE_PROD_SAI s WITH (NOLOCK) JOIN ESTOQUE_PROD1_SAI p WITH (NOLOCK) ON s.ROMANEIO_PRODUTO = p.ROMANEIO_PRODUTO AND (p.FILIAL IS NULL OR LTRIM(RTRIM(p.FILIAL)) = '' OR p.FILIAL = s.FILIAL)`, "", "s.EMISSAO", "s.FILIAL", "p.QTDE")}
      UNION ALL
      ${mov("", `FROM ESTOQUE_PROD_CONTAGEM c WITH (NOLOCK) JOIN ESTOQUE_PROD_CTG_AJUSTE p WITH (NOLOCK) ON c.NOME_CONTAGEM = p.NOME_CONTAGEM`, "AND c.ESTOQUE_AJUSTADO = 1", "c.EMISSAO", "c.FILIAL", "p.QTDE_AJUSTE")}
      UNION ALL
      ${mov("", `FROM LOJA_ENTRADAS l WITH (NOLOCK) JOIN LOJA_ENTRADAS_PRODUTO p WITH (NOLOCK) ON l.FILIAL = p.FILIAL AND l.ROMANEIO_PRODUTO = p.ROMANEIO_PRODUTO`, "", "l.EMISSAO", "l.FILIAL", "p.QTDE_ENTRADA")}
      UNION ALL
      ${mov("-", `FROM LOJA_SAIDAS l WITH (NOLOCK) JOIN LOJA_SAIDAS_PRODUTO p WITH (NOLOCK) ON l.FILIAL = p.FILIAL AND l.ROMANEIO_PRODUTO = p.ROMANEIO_PRODUTO`, "", "l.EMISSAO", "l.FILIAL", "p.QTDE_SAIDA")}
      UNION ALL
      ${mov("-", `FROM LOJA_VENDA v WITH (NOLOCK) JOIN LOJA_VENDA_PRODUTO p WITH (NOLOCK) ON v.CODIGO_FILIAL = p.CODIGO_FILIAL AND v.TICKET = p.TICKET JOIN FILIAIS f WITH (NOLOCK) ON f.COD_FILIAL = p.CODIGO_FILIAL`, "AND ISNULL(p.NAO_MOVIMENTA_ESTOQUE, 0) = 0", "v.DATA_VENDA", "f.FILIAL", "p.QTDE")}
      UNION ALL
      ${mov("", `FROM LOJA_VENDA_TROCA p WITH (NOLOCK) JOIN FILIAIS f WITH (NOLOCK) ON f.COD_FILIAL = p.CODIGO_FILIAL`, "AND ISNULL(p.NAO_MOVIMENTA_ESTOQUE, 0) = 0", "p.DATA_VENDA", "f.FILIAL", "p.QTDE")}
      UNION ALL
      ${mov("-", `FROM FATURAMENTO fa WITH (NOLOCK) JOIN FATURAMENTO_PROD p WITH (NOLOCK) ON fa.FILIAL = p.FILIAL AND fa.NF_SAIDA = p.NF_SAIDA AND fa.SERIE_NF = p.SERIE_NF`, "AND ISNULL(fa.NOTA_CANCELADA, 0) = 0", "fa.EMISSAO", "fa.FILIAL", "p.QTDE")}
    ),
    mm AS (SELECT FILIAL, PRODUTO, COR, SUM(M1) AS M1, SUM(M2) AS M2 FROM m GROUP BY FILIAL, PRODUTO, COR),
    b AS (
      SELECT FILIAL, RTRIM(PRODUTO) AS PRODUTO, RTRIM(ISNULL(COR_PRODUTO, '')) AS COR, SUM(ESTOQUE) AS ESTOQUE
      FROM ESTOQUE_PRODUTOS WITH (NOLOCK)
      WHERE PRODUTO IN (${lista})
      GROUP BY FILIAL, RTRIM(PRODUTO), RTRIM(ISNULL(COR_PRODUTO, ''))
    )
    SELECT COALESCE(b.PRODUTO, mm.PRODUTO) AS PRODUTO, COALESCE(b.COR, mm.COR) AS COR,
      ISNULL(b.ESTOQUE, 0) - ISNULL(mm.M1, 0) AS ANTES,
      ISNULL(b.ESTOQUE, 0) - ISNULL(mm.M2, 0) AS DEPOIS
    FROM b FULL JOIN mm ON mm.FILIAL = b.FILIAL AND mm.PRODUTO = b.PRODUTO AND mm.COR = b.COR`;

  const rows = await withRequest(async (request) => (await request.query<Record<string, unknown>>(query)).recordset);
  for (const r of rows) {
    const key = `${clean(r.PRODUTO)}|${corKey(r.COR)}`;
    const e = out.get(key) ?? { antes: 0, depois: 0 };
    // Negativos nunca contam: clamp por filial × SKU antes de somar a rede.
    e.antes += Math.max(0, Number(r.ANTES ?? 0));
    e.depois += Math.max(0, Number(r.DEPOIS ?? 0));
    out.set(key, e);
  }
  return out;
}

// ───────────────────────────── kits do Shopify ─────────────────────────────

interface ShopifyOrdersPage {
  orders: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: Array<{
      name: string;
      createdAt: string;
      cancelledAt: string | null;
      test: boolean;
      displayFinancialStatus: string | null;
      lineItems: {
        nodes: Array<{
          name: string;
          quantity: number;
          originalUnitPriceSet: { shopMoney: { amount: string } };
          discountAllocations: Array<{
            allocatedAmountSet: { shopMoney: { amount: string } };
            discountApplication: { __typename: string; title?: string | null };
          }>;
        }>;
      };
    }>;
  };
}

const ORDERS_QUERY = `
  query BlackKits($after: String, $q: String!) {
    orders(first: 50, after: $after, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes {
        name createdAt cancelledAt test displayFinancialStatus
        lineItems(first: 50) {
          nodes {
            name quantity
            originalUnitPriceSet { shopMoney { amount } }
            discountAllocations {
              allocatedAmountSet { shopMoney { amount } }
              discountApplication { __typename ... on AutomaticDiscountApplication { title } }
            }
          }
        }
      }
    }
  }`;

/** Pedido que conta como venda: pago (inclusive com devolução parcial). */
const STATUS_PAGOS = new Set(["PAID", "PARTIALLY_PAID", "PARTIALLY_REFUNDED"]);

/** "Lenço Julie em cetim de poliéster | 50x50cm" → { nome: "Lenço Julie", medida: "50x50" }. */
function estampaDaLinha(name: string): { nome: string; medida: string } {
  const medida = name.match(/(\d+)\s*x\s*(\d+)/i);
  const nome = name
    .replace(/\s*\|.*$/, "")
    .replace(/\s+em\s+(cetim|mousseline|viscose|seda|algod).*$/i, "")
    .replace(/\s+de\s+cetim.*$/i, "")
    .replace(/\s*\d+\s*x\s*\d+\s*cm?/i, "")
    .trim();
  return { nome: nome || name, medida: medida ? `${medida[1]}x${medida[2]}` : "outros" };
}

async function fetchKitsShopify(company: string, startIso: string, endIso: string): Promise<BlackKitsResumo> {
  const vazio: BlackKitsResumo = { disponivel: false, erro: null, lencos: [], outros: [], pedidosAnalisados: 0 };
  if (company !== "scarfme" && company !== "nerd") return vazio;

  const q = `created_at:>='${startIso}T00:00:00-03:00' created_at:<'${addDays(endIso, 1)}T00:00:00-03:00'`;
  const pedidos: ShopifyOrdersPage["orders"]["nodes"] = [];
  try {
    let after: string | null = null;
    for (let guard = 0; guard < 400; guard += 1) {
      const data: ShopifyOrdersPage = await shopifyGraphql<ShopifyOrdersPage>(company, ORDERS_QUERY, { after, q });
      pedidos.push(...data.orders.nodes);
      if (!data.orders.pageInfo.hasNextPage) break;
      after = data.orders.pageInfo.endCursor;
    }
  } catch (error) {
    return { ...vazio, erro: error instanceof Error ? error.message : "Falha ao ler o Shopify." };
  }

  interface Acc {
    titulo: string;
    pedidos: Set<string>;
    pecasPorPedido: Map<string, number>;
    pecas: number;
    bruto: number;
    desconto: number;
    liquido: number;
    medida: Map<string, { pecas: number; liquido: number }>;
    estampas: Map<string, { nome: string; medida: string; pecas: number }>;
    dias: string[];
  }
  const acc = new Map<string, Acc>();
  let analisados = 0;

  for (const o of pedidos) {
    if (o.test || o.cancelledAt || !STATUS_PAGOS.has(String(o.displayFinancialStatus ?? ""))) continue;
    // createdAt vem em UTC; o dia do pedido é o de Brasília.
    const dia = new Date(new Date(o.createdAt).getTime() - 3 * 3600 * 1000).toISOString().slice(0, 10);
    if (dia < startIso || dia > endIso) continue;
    analisados += 1;
    for (const li of o.lineItems.nodes) {
      const auto = li.discountAllocations.find(
        (a) => a.discountApplication.__typename === "AutomaticDiscountApplication" && a.discountApplication.title
      );
      if (!auto) continue;
      const titulo = clean(auto.discountApplication.title);
      // Só promoção de "N itens por R$ X" (kit/combo); o "5% no Pix" é desconto de pagamento.
      if (!/\d+.*\bPOR\b/i.test(titulo)) continue;
      const a =
        acc.get(titulo) ??
        ({
          titulo,
          pedidos: new Set(),
          pecasPorPedido: new Map(),
          pecas: 0,
          bruto: 0,
          desconto: 0,
          liquido: 0,
          medida: new Map(),
          estampas: new Map(),
          dias: [],
        } as Acc);
      const qtd = Number(li.quantity) || 0;
      const bruto = qtd * Number(li.originalUnitPriceSet.shopMoney.amount || 0);
      const descKit = Number(auto.allocatedAmountSet.shopMoney.amount || 0);
      const descTotal = li.discountAllocations.reduce(
        (s, x) => s + Number(x.allocatedAmountSet.shopMoney.amount || 0),
        0
      );
      const liquido = bruto - descTotal;
      a.pedidos.add(o.name);
      a.pecasPorPedido.set(o.name, (a.pecasPorPedido.get(o.name) ?? 0) + qtd);
      a.pecas += qtd;
      a.bruto += bruto;
      a.desconto += descKit;
      a.liquido += liquido;
      a.dias.push(dia);
      const { nome, medida } = estampaDaLinha(li.name);
      const m = a.medida.get(medida) ?? { pecas: 0, liquido: 0 };
      m.pecas += qtd;
      m.liquido += liquido;
      a.medida.set(medida, m);
      const ek = `${nome}|${medida}`;
      const e = a.estampas.get(ek) ?? { nome, medida, pecas: 0 };
      e.pecas += qtd;
      a.estampas.set(ek, e);
      acc.set(titulo, a);
    }
  }

  const kits: BlackKit[] = Array.from(acc.values()).map((a) => {
    const n = Number(a.titulo.match(/(\d+)/)?.[1] ?? "");
    const tamanhoKit = Number.isFinite(n) && n > 0 ? n : null;
    const kitsMontados = tamanhoKit
      ? Array.from(a.pecasPorPedido.values()).reduce((s, q) => s + Math.floor(q / tamanhoKit), 0)
      : a.pedidos.size;
    const dias = [...a.dias].sort();
    return {
      titulo: a.titulo,
      tamanhoKit,
      pedidos: a.pedidos.size,
      pecas: a.pecas,
      kits: kitsMontados,
      bruto: a.bruto,
      desconto: a.desconto,
      liquido: a.liquido,
      ticketMedio: a.pedidos.size > 0 ? a.liquido / a.pedidos.size : 0,
      porMedida: Array.from(a.medida.entries())
        .map(([medida, v]) => ({ medida, ...v }))
        .sort((x, y) => y.pecas - x.pecas),
      topEstampas: Array.from(a.estampas.values()).sort((x, y) => y.pecas - x.pecas).slice(0, 8),
      primeiroDia: dias[0] ?? "",
      ultimoDia: dias[dias.length - 1] ?? "",
    };
  });

  const ehLenco = (k: BlackKit) => /LEN[ÇC]O/i.test(k.titulo);
  return {
    disponivel: true,
    erro: null,
    lencos: kits.filter(ehLenco).sort((a, b) => b.liquido - a.liquido),
    outros: kits.filter((k) => !ehLenco(k)).sort((a, b) => b.liquido - a.liquido),
    pedidosAnalisados: analisados,
  };
}

// ───────────────────────────── orquestração ─────────────────────────────

/** Executa `tasks` com no máximo `limit` em paralelo (o pool do banco é pequeno). */
async function runLimited<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

interface ProdutoAcc {
  produto: string;
  descricao: string;
  grupo: string;
  subgrupo: string;
  grade: string;
  cores: Map<string, string>;
  faturamento: number;
  qtde: number;
  /** Σ preço cheio × peças e Σ preço com desconto × peças (desconto médio ponderado). */
  cheioXQtde: number;
  descXQtde: number;
  precoCheio: number | null;
  precoDesconto: number | null;
  desde: string;
  estoqueAntes: number;
  estoqueDepois: number;
}

export async function fetchBlackDescontoPresentation({
  company = "scarfme",
  range,
}: BlackDescontoParams): Promise<BlackDescontoPayload> {
  const startIso = range?.start ?? "";
  const endIso = range?.end ?? "";
  const diasPeriodo = daysBetween(startIso, endIso);
  const fimExclusivo = addDays(endIso, 1);

  // ---- 1. quem estava com desconto (caminho do preço) ----
  const { porProduto, porCor } = await fetchCaminhosPreco(
    company,
    addDays(startIso, -LOOKBACK_DIAS),
    fimExclusivo
  );
  const descontos = calcularDescontos(porProduto, porCor, diasPeriodo);
  const produtosEmDesconto = new Set(
    Array.from(descontos.entries())
      .filter(([, d]) => d.dias.size > 0)
      .map(([k]) => k.split("|")[0])
  );
  const coresComCaminho = new Map<string, Set<string>>();
  for (const k of descontos.keys()) {
    const [p, c] = k.split("|");
    if (c === "*") continue;
    const s = coresComCaminho.get(p) ?? new Set<string>();
    s.add(c);
    coresComCaminho.set(p, s);
  }
  /** Chave de desconto que vale para o produto × cor da linha de venda/estoque. */
  const chaveDe = (produto: string, ck: string) =>
    coresComCaminho.get(produto)?.has(ck) ? `${produto}|${ck}` : `${produto}|*`;

  // Janelas distintas → uma chamada canônica por janela, com os produtos dela.
  const produtosPorJanela = new Map<string, Set<string>>();
  for (const [k, d] of descontos) {
    const produto = k.split("|")[0];
    for (const j of d.janelas) {
      const jk = `${j.start}|${j.end}`;
      const s = produtosPorJanela.get(jk) ?? new Set<string>();
      s.add(produto);
      produtosPorJanela.set(jk, s);
    }
  }

  const janelaTasks = Array.from(produtosPorJanela.entries()).map(([jk, produtos]) => async () => {
    const [start, end] = jk.split("|");
    const rows = await fetchProductsWithDetails({
      company,
      filial: null,
      range: { start, end },
      groupByColor: true,
      produtoIds: Array.from(produtos),
    });
    return { start, end, rows };
  });

  // ---- 2. venda do período inteiro, ritmo anterior (parados) e kits — em paralelo ----
  const inicioRitmo = addDays(startIso, -PARADO_JANELA_DIAS);
  const [vendasPeriodo, vendasRitmo, janelas, kits] = await Promise.all([
    fetchProductsWithDetails({ company, filial: null, range: { start: startIso, end: endIso }, groupByColor: true }),
    fetchProductsWithDetails({
      company,
      filial: null,
      range: { start: inicioRitmo, end: addDays(startIso, -1) },
      groupByColor: false,
    }),
    runLimited(janelaTasks, 3),
    fetchKitsShopify(company, startIso, endIso),
  ]);

  // ---- 3. estoque antes × depois de tudo que interessa ----
  const produtosEstoque = new Set<string>([
    ...produtosEmDesconto,
    ...vendasPeriodo.map((r) => clean(r.productId)).filter(Boolean),
  ]);
  const estoque = await fetchEstoqueAntesDepois(Array.from(produtosEstoque), startIso, fimExclusivo);

  // ---- 4. venda com desconto, agregada por produto ----
  const porProdutoAcc = new Map<string, ProdutoAcc>();
  const novoAcc = (r: ProductDetail, produto: string): ProdutoAcc => ({
    produto,
    descricao: clean(r.productName) || produto,
    grupo: clean(r.grupo) || "SEM GRUPO",
    subgrupo: clean(r.subgrupo) || "SEM SUBGRUPO",
    grade: clean(r.grade),
    cores: new Map(),
    faturamento: 0,
    qtde: 0,
    cheioXQtde: 0,
    descXQtde: 0,
    precoCheio: null,
    precoDesconto: null,
    desde: "",
    estoqueAntes: 0,
    estoqueDepois: 0,
  });

  for (const { start, end, rows } of janelas) {
    for (const r of rows) {
      const produto = clean(r.productId);
      if (!produto) continue;
      const ck = corKey(r.corProduto);
      const d = descontos.get(chaveDe(produto, ck));
      // A linha só conta se ESTA janela é uma janela de desconto da cor/produto.
      if (!d || !d.janelas.some((j) => j.start === start && j.end === end)) continue;
      const a = porProdutoAcc.get(produto) ?? novoAcc(r, produto);
      a.faturamento += r.totalRevenue ?? 0;
      a.qtde += r.totalQuantity ?? 0;
      if ((r.totalQuantity ?? 0) !== 0) a.cores.set(ck, clean(r.descCorProduto) || ck);
      if (d.cheio !== null && d.precoDesconto !== null) {
        a.cheioXQtde += d.cheio * (r.totalQuantity ?? 0);
        a.descXQtde += d.precoDesconto * (r.totalQuantity ?? 0);
      }
      porProdutoAcc.set(produto, a);
    }
  }

  // Preço cheio/desconto e "desde" do produto: a chave do produto, ou a 1ª cor com desconto.
  for (const a of porProdutoAcc.values()) {
    const chaves = [`${a.produto}|*`, ...Array.from(coresComCaminho.get(a.produto) ?? []).map((c) => `${a.produto}|${c}`)];
    for (const k of chaves) {
      const d = descontos.get(k);
      if (!d || d.dias.size === 0) continue;
      if (a.precoCheio === null) {
        a.precoCheio = d.cheio;
        a.precoDesconto = d.precoDesconto;
      }
      const primeiro = d.janelas[0]?.start ?? "";
      if (primeiro && (!a.desde || primeiro < a.desde)) a.desde = primeiro;
    }
  }

  // Estoque só das cores que estiveram com desconto.
  for (const [key, e] of estoque) {
    const [produto, ck] = key.split("|");
    const a = porProdutoAcc.get(produto);
    if (!a) continue;
    const d = descontos.get(chaveDe(produto, ck));
    if (!d || d.dias.size === 0) continue;
    a.estoqueAntes += e.antes;
    a.estoqueDepois += e.depois;
  }

  // Ranking: líquido positivo (os negativos seguem nos totais, como no Top Produtos).
  const todos = Array.from(porProdutoAcc.values()).sort((x, y) => y.faturamento - x.faturamento);
  const toItem = (a: ProdutoAcc, rank: number, leader: number): BlackDescontoItem => ({
    rank,
    produto: a.produto,
    descricao: a.descricao,
    grupo: a.grupo,
    subgrupo: a.subgrupo,
    grade: a.grade,
    cores: Array.from(a.cores.values()),
    precoCheio: a.precoCheio,
    precoDesconto: a.precoDesconto,
    descontoPct:
      a.precoCheio && a.precoDesconto !== null ? (1 - a.precoDesconto / a.precoCheio) * 100 : null,
    desde: a.desde,
    faturamento: a.faturamento,
    qtde: a.qtde,
    precoMedio: a.qtde > 0 ? a.faturamento / a.qtde : 0,
    estoqueAntes: Math.round(a.estoqueAntes),
    estoqueDepois: Math.round(a.estoqueDepois),
    barPct: barPctOf(a.faturamento, leader),
  });

  const positivos = todos.filter((a) => a.faturamento > 0);
  const topLeader = positivos[0]?.faturamento ?? 0;
  const top = positivos.slice(0, TOP_GERAL).map((a, i) => toItem(a, i + 1, topLeader));

  const faturamentoPeriodo = vendasPeriodo.reduce((s, r) => s + (r.totalRevenue ?? 0), 0);
  const pecasPeriodo = vendasPeriodo.reduce((s, r) => s + (r.totalQuantity ?? 0), 0);
  const faturamento = todos.reduce((s, a) => s + a.faturamento, 0);
  const pecas = todos.reduce((s, a) => s + a.qtde, 0);
  const cheioXQtde = todos.reduce((s, a) => s + a.cheioXQtde, 0);
  const descXQtde = todos.reduce((s, a) => s + a.descXQtde, 0);
  const estoqueAntes = todos.reduce((s, a) => s + a.estoqueAntes, 0);
  const estoqueDepois = todos.reduce((s, a) => s + a.estoqueDepois, 0);

  // ---- 5. subgrupos (ScarfMe quebra SEMPRE por subgrupo, como o Top Produtos) ----
  const porGrupo = new Map<string, ProdutoAcc[]>();
  for (const a of todos) {
    const l = porGrupo.get(a.subgrupo) ?? [];
    l.push(a);
    porGrupo.set(a.subgrupo, l);
  }
  const gruposOrdenados = Array.from(porGrupo.entries())
    .map(([categoria, lista]) => ({
      categoria,
      lista,
      faturamento: lista.reduce((s, a) => s + a.faturamento, 0),
      qtde: lista.reduce((s, a) => s + a.qtde, 0),
      antes: lista.reduce((s, a) => s + a.estoqueAntes, 0),
      depois: lista.reduce((s, a) => s + a.estoqueDepois, 0),
    }))
    .sort((x, y) => y.faturamento - x.faturamento);
  const grupoLeader = gruposOrdenados[0]?.faturamento ?? 0;
  let paginas = 0;
  const categorias: BlackDescontoCategoria[] = gruposOrdenados.map((g, i) => {
    const pos = g.lista.filter((a) => a.faturamento > 0);
    const temPagina =
      pos.length > 0 && (pos.length >= MIN_PRODUTOS_PAGINA || pct(g.faturamento, faturamento) >= MIN_PERC_PAGINA);
    if (temPagina) paginas += 1;
    const leader = pos[0]?.faturamento ?? 0;
    return {
      categoria: g.categoria,
      rank: i + 1,
      faturamento: g.faturamento,
      qtde: g.qtde,
      produtos: pos.length,
      percDesconto: pct(g.faturamento, faturamento),
      estoqueAntes: Math.round(g.antes),
      estoqueDepois: Math.round(g.depois),
      escoamentoPct: Math.min(100, pct(Math.max(0, g.qtde), g.antes)),
      barPct: barPctOf(g.faturamento, grupoLeader),
      items: temPagina ? pos.slice(0, TOP_CATEGORIA).map((a, j) => toItem(a, j + 1, leader)) : [],
      temPagina,
    };
  });

  // ---- 6. maiores escoamentos (vendido ÷ estoque inicial) ----
  const escoamento = positivos
    .filter((a) => a.estoqueAntes >= ESCOAMENTO_MIN_ANTES)
    .map((a) => ({ a, ratio: a.qtde / a.estoqueAntes }))
    .sort((x, y) => y.ratio - x.ratio || y.a.qtde - x.a.qtde)
    .slice(0, ESCOAMENTO_TABELA)
    .map(({ a }, i) => toItem(a, i + 1, 0));

  // ---- 7. parados que venderam ----
  const ritmoPorProduto = new Map<string, number>();
  for (const r of vendasRitmo) {
    const p = clean(r.productId);
    if (p) ritmoPorProduto.set(p, (ritmoPorProduto.get(p) ?? 0) + (r.totalQuantity ?? 0));
  }
  const estoquePorProduto = new Map<string, EstoqueSku>();
  for (const [key, e] of estoque) {
    const p = key.split("|")[0];
    const t = estoquePorProduto.get(p) ?? { antes: 0, depois: 0 };
    t.antes += e.antes;
    t.depois += e.depois;
    estoquePorProduto.set(p, t);
  }
  const vendaPeriodoPorProduto = new Map<string, { r: ProductDetail; qtde: number; faturamento: number }>();
  for (const r of vendasPeriodo) {
    const p = clean(r.productId);
    if (!p) continue;
    const v = vendaPeriodoPorProduto.get(p) ?? { r, qtde: 0, faturamento: 0 };
    v.qtde += r.totalQuantity ?? 0;
    v.faturamento += r.totalRevenue ?? 0;
    vendaPeriodoPorProduto.set(p, v);
  }
  const corteCadastro = addMonths(startIso, -PARADO_CADASTRO_MESES);
  const indicados = new Map((PARADOS_INDICADOS[company] ?? []).map((x) => [x.produto, x.motivo]));
  const paradoDe = (p: string, v: { r: ProductDetail; qtde: number; faturamento: number }): BlackParadoItem => {
    const e = estoquePorProduto.get(p) ?? { antes: 0, depois: 0 };
    const v90 = ritmoPorProduto.get(p) ?? 0;
    const mensal = v90 / (PARADO_JANELA_DIAS / 30);
    return {
      produto: p,
      descricao: clean(v.r.productName) || p,
      grupo: clean(v.r.grupo),
      subgrupo: clean(v.r.subgrupo),
      grade: clean(v.r.grade),
      cadastro: String(v.r.registrationDate ?? "").slice(0, 10),
      venda90: v90,
      estoqueAntes: Math.round(e.antes),
      qtde: v.qtde,
      faturamento: v.faturamento,
      estoqueDepois: Math.round(e.depois),
      coberturaMeses: mensal > 0 ? e.antes / mensal : null,
      emDesconto: produtosEmDesconto.has(p),
      indicado: indicados.get(p) ?? null,
    };
  };
  const paradosTodos: BlackParadoItem[] = [];
  const paradosIndicados: BlackParadoItem[] = [];
  for (const [p, v] of vendaPeriodoPorProduto) {
    if (v.qtde <= 0) continue;
    const item = paradoDe(p, v);
    if (item.indicado) {
      paradosIndicados.push(item);
      continue;
    }
    const cadastroAntigo = item.cadastro !== "" && item.cadastro < corteCadastro;
    const cobertura = item.coberturaMeses === null ? Infinity : item.coberturaMeses;
    if (cadastroAntigo && item.estoqueAntes >= PARADO_ESTOQUE_MIN && cobertura >= PARADO_COBERTURA_MESES) paradosTodos.push(item);
  }
  paradosTodos.sort((a, b) => b.qtde - a.qtde || b.faturamento - a.faturamento);

  // ---- paginação: capa · resumo · top · sumário · categorias · estoque · parados · kits ----
  const totalPages = 4 + paginas + 1 + 1 + 1;

  return {
    period: buildPeriod(startIso, endIso),
    totals: {
      faturamentoPeriodo,
      pecasPeriodo,
      faturamento,
      pecas,
      percPeriodo: pct(faturamento, faturamentoPeriodo),
      produtosComVenda: positivos.length,
      produtosEmDesconto: produtosEmDesconto.size,
      descontoMedioPct: cheioXQtde > 0 ? (1 - descXQtde / cheioXQtde) * 100 : null,
      estoqueAntes: Math.round(estoqueAntes),
      estoqueDepois: Math.round(estoqueDepois),
      escoamentoPct: Math.min(100, pct(Math.max(0, pecas), estoqueAntes)),
      categorias: categorias.length,
    },
    top,
    categorias,
    escoamento,
    parados: {
      criterio:
        `Cadastro há mais de ${PARADO_CADASTRO_MESES} meses, ${PARADO_ESTOQUE_MIN}+ peças no início do período e cobertura de ` +
        `${PARADO_COBERTURA_MESES}+ meses no ritmo dos ${PARADO_JANELA_DIAS} dias anteriores (sem venda = parado total).`,
      total: paradosTodos.length,
      pecas: paradosTodos.reduce((s, p) => s + p.qtde, 0),
      faturamento: paradosTodos.reduce((s, p) => s + p.faturamento, 0),
      estoqueAntes: paradosTodos.reduce((s, p) => s + p.estoqueAntes, 0),
      estoqueDepois: paradosTodos.reduce((s, p) => s + p.estoqueDepois, 0),
      emDesconto: paradosTodos.filter((p) => p.emDesconto).length,
      semVendaAntes: paradosTodos.filter((p) => p.venda90 <= 0).length,
      items: paradosTodos.slice(0, PARADOS_TABELA),
      indicados: paradosIndicados,
    },
    kits,
    totalPages,
  };
}
