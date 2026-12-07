import { NextRequest, NextResponse } from "next/server";
import { findUserByUsername } from "@/lib/auth/users-store";
import { userHasPagePermission } from "@/lib/auth/permissions";
import type { UserSession } from "@/types/auth";
import { query } from "@/lib/db/connection";
import { FILIAIS } from "@/lib/config/filial-registry";
import { corSemColisaoSql } from '@/lib/server/cor-colisoes';

/** Acesso ao Extrato de Produto: admin sempre; logistica se a pagina for liberada. */
async function canAccessExtrato(username: string): Promise<boolean> {
  const user = await findUserByUsername(username);
  if (!user) return false;
  return userHasPagePermission(user as unknown as UserSession, "extrato-produto");
}

/** Um tamanho da grade do produto: posição 1-based + rótulo cadastrado (P, M, G, 38...). */
export interface TamanhoGrade {
  ordinal: number;
  label: string;
}

export interface ExtratoLinha {
  emissao: string;
  /**
   * Hora real do movimento (no mesmo dia de `emissao`), ou null quando a fonte só
   * guarda a data. É o que ordena o dia: EMISSAO/DATA_VENDA vêm à meia-noite, e sem
   * isso um inventário das 15h aparecia DEPOIS de uma venda das 17h — parecendo que
   * o ajuste é que tinha negativado o item.
   */
  momento: string | null;
  tipo: string;
  tipoRomaneio: string | null;
  doc: string;
  filialOrigem: string | null;
  filialDestino: string | null;
  romaneio: string | null; // romaneio pedido/saída origem
  qtde: number;           // campo QTDE (total declarado)
  qtdeGrade: number;      // campo EN_1 ou SA_1 (1ª posição da grade)
  /**
   * Quantidade por posição da grade, alinhada a `ExtratoResponse.tamanhos`. Só é
   * preenchida em produto de grade múltipla (P/M/G etc.); `null` quando a fonte não
   * guarda detalhe por tamanho (ajuste manual do dashboard).
   */
  qtdePorTamanho: number[] | null;
  valor: number;
  preco: number;
  obs: string | null;
  atualizouEstoque: boolean | null;
  statusTransito: number | null;
  /**
   * Linha de venda cancelada no Linx (`QTDE_CANCELADA > 0`). Aparece na lista para
   * auditoria, mas com movimento 0: a venda não aconteceu, o estoque nunca desceu.
   */
  cancelada?: boolean;
  /**
   * Quem fez o movimento. Romaneios e contagem trazem o RESPONSAVEL do Linx (login,
   * ex.: "ALECIO"); venda traz o apelido do vendedor (LOJA_VENDEDORES, mesmo join do
   * relatório de vendedores); ajuste manual traz o usuário do dashboard.
   */
  responsavel: string | null;
}

export interface ProdutoCorOption {
  cor: string;
  descCor: string | null;
  codigoBarra: string | null;
  estoqueAtual: number;
}

export interface ProdutoFilialOption {
  filial: string;
  estoqueAtual: number;
}

export interface ExtratoResponse {
  produto: string;
  descProduto: string | null;
  cor: string;
  descCor: string | null;
  codigoBarra: string | null;
  grade: string | null;
  filial: string;
  estoqueAtual: number;
  linha: string | null;
  subgrupo: string | null;
  grupo: string | null;
  tipoProduto: string | null;
  colecao: string | null;
  descColecao: string | null;
  /**
   * Tamanhos da grade (P, M, G...). Vazio em produto de tamanho único — que é o caso
   * da NERD inteira e da maior parte da ScarfMe (lenço é tamanho único).
   */
  tamanhos: TamanhoGrade[];
  /** Estoque atual por tamanho, alinhado a `tamanhos` e no mesmo escopo de filial. */
  estoquePorTamanho: number[];
  coresDisponiveis: ProdutoCorOption[];
  filiaisDisponiveis: ProdutoFilialOption[];
  linhas: ExtratoLinha[];
  erros: string[];
}

export interface ProdutoLookupResponse {
  produto: string;
  descProduto: string | null;
  cor: string | null;
  descCor: string | null;
  codigoBarra: string | null;
  barcodeMatched: boolean;
  coresDisponiveis: ProdutoCorOption[];
  filiaisDisponiveis: ProdutoFilialOption[];
}

interface ProdutoResolvido {
  produto: string;
  descProduto: string | null;
  cor: string | null;
  descCor: string | null;
  codigoBarra: string | null;
  barcodeMatched: boolean;
}

function sqlText(value: string) {
  return value.replace(/'/g, "''");
}

function trimValue(value: unknown) {
  return value == null ? "" : String(value).trim();
}

/**
 * Primeiro carimbo de hora (na ordem dada) que caia no mesmo dia da emissão e tenha
 * hora de verdade. Carimbo de outro dia é descartado: DATA_PARA_TRANSFERENCIA muda
 * quando o registro é editado depois, e aí não diz quando o movimento aconteceu.
 */
function momentoNoDia(
  emissao: Date | null | undefined,
  ...candidatos: Array<Date | null | undefined>
): string | null {
  if (!emissao) return null;
  const dia = new Date(emissao).toISOString().slice(0, 10);
  for (const c of candidatos) {
    if (!c) continue;
    const iso = new Date(c).toISOString();
    if (iso.slice(0, 10) === dia && iso.slice(11, 19) !== "00:00:00") return iso;
  }
  return null;
}

function buildOpPedOs(...fields: Array<string | null | undefined>): string | null {
  const labels = ["OP", "PED", "OS"];
  const parts = fields
    .slice(0, 3)
    .map((v, i) => (v?.trim() ? `${labels[i]}:${v.trim()}` : null))
    .filter(Boolean) as string[];
  return parts.length > 0 ? parts.join("/") : null;
}

function resolveLinxTipoMovimento(
  direction: "E" | "S",
  ...candidates: Array<string | number | null | undefined>
) {
  const lista = candidates
    .filter((v) => v != null && String(v).trim() !== "")
    .map((v) => String(v).trim().toUpperCase());
  const t = lista.join(" | ");

  // VM (peça em exposição): o tipo cadastrado no Linx é só 'VM' e é isso que aparece —
  // sem isto cairia no genérico "SAÍDA NORMAL" e o VM ficaria indistinguível. Entrada e
  // saída se diferenciam pelo sinal da QTDE, como nas outras linhas. Compara o candidato
  // inteiro (não substring) para não pegar tipo que só contenha essas letras.
  if (lista.includes("VM")) {
    return "VM";
  }

  const isAjuste =
    /AJUST/.test(t) ||
    /INVENT/.test(t) ||
    /ACERT/.test(t) ||
    /BALAN/.test(t) ||
    /CONTAG/.test(t) ||
    /AVULS/.test(t) ||
    /DEFEIT/.test(t) ||
    /MOV\.?\s*INTERNA/.test(t) ||
    /MOVIMENTA(C|Ç)(A|Ã)O\s+INTERNA/.test(t);

  if (isAjuste) return "AJUSTE";

  const isTransferencia = /TRANSFER/.test(t);
  if (isTransferencia) {
    return direction === "E"
      ? "ENTRADA POR TRANSFERENCIA"
      : "SAÍDA POR TRANSFERÊNCIA";
  }

  return direction === "E" ? "ENTRADA NORMAL" : "SAÍDA NORMAL";
}

function produtoEqualsSql(column: string, produto: string) {
  return `RTRIM(LTRIM(CAST(${column} AS VARCHAR(50)))) = '${sqlText(produto)}'`;
}

function corEqualsSql(column: string, cor: string) {
  return `RTRIM(LTRIM(ISNULL(CAST(${column} AS VARCHAR(20)), ''))) = '${sqlText(cor)}'`;
}

/** Filtro de filial por NOME exato (nunca LIKE — ver resolveFilialExata). */
function filialEqualsSql(column: string, valor: string) {
  return `RTRIM(LTRIM(CAST(${column} AS VARCHAR(120)))) = '${sqlText(valor)}'`;
}

/** Normaliza nome de filial p/ casamento tolerante (espaços, hífen unicode, acento). */
function normFilialKey(value: string) {
  return value
    .replace(/[‐-―−]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

interface FilialResolvida {
  nome: string;
  codFilial: string | null;
}

/** Compara ignorando espaços e pontuação: "SCARF ME MATRIZ" = "SCARFME MATRIZ". */
function squeezeFilialKey(value: string) {
  return normFilialKey(value).replace(/[^A-Z0-9]/g, "");
}

/**
 * Traduz o apelido "EMPRESA DISPLAY" do registry (ex.: "NERD MATRIZ") nos COD_FILIAL
 * correspondentes. A matriz da NERD se chama só 'NERD' no banco, então quem digitava
 * "NERD MATRIZ" — o nome que todo mundo usa — não casava com nada e o extrato voltava
 * vazio sem dizer por quê. Devolve mais de um código quando o display é compartilhado
 * (E-COMMERCE, PAULISTA), para o chamador pedir a escolha em vez de adivinhar.
 */
function codFiliaisPorApelidoRegistry(termo: string): string[] {
  const chave = squeezeFilialKey(termo);
  if (!chave) return [];
  return FILIAIS.filter((f) => squeezeFilialKey(`${f.company} ${f.display}`) === chave).map((f) => f.id);
}

/**
 * Traduz o texto de filial (nome, nome parcial ou COD_FILIAL) para a UMA filial que
 * ele designa. O filtro do extrato é de IGUALDADE, não LIKE: a matriz da NERD se
 * chama só 'NERD' no banco, então `FILIAL LIKE '%NERD%'` casava também com NERD
 * LEBLON, NERD ELDORADO e todas as outras — o extrato da matriz vinha somado com a
 * rede inteira. Filial vazia = TODAS (sem filtro), e isso é explícito na tela.
 *
 * Texto parcial que casa com mais de uma filial devolve as candidatas para o chamador
 * pedir a escolha: somar filiais em silêncio é justamente o bug que isto corrige.
 */
async function resolveFilialExata(
  input: string
): Promise<{ filial: FilialResolvida | null; ambiguas: string[] }> {
  const termo = input.trim();
  if (!termo) return { filial: null, ambiguas: [] };

  let cadastradas: FilialResolvida[];
  try {
    const rows = await query<{ FILIAL: string | null; COD_FILIAL: string | null }>(`
      SELECT DISTINCT
        RTRIM(LTRIM(CAST(f.FILIAL AS VARCHAR(120)))) AS FILIAL,
        RTRIM(LTRIM(CAST(f.COD_FILIAL AS VARCHAR(50)))) AS COD_FILIAL
      FROM FILIAIS f WITH (NOLOCK)
      WHERE f.FILIAL IS NOT NULL
        AND RTRIM(LTRIM(CAST(f.FILIAL AS VARCHAR(120)))) <> ''
    `);
    cadastradas = rows
      .map((r) => ({
        nome: trimValue(r.FILIAL),
        codFilial: trimValue(r.COD_FILIAL) || null,
      }))
      .filter((r) => r.nome);
  } catch {
    // Sem a lista de filiais: trata o texto como nome exato, nunca como LIKE.
    return { filial: { nome: termo, codFilial: null }, ambiguas: [] };
  }

  const chave = normFilialKey(termo);

  const porNome = cadastradas.find((f) => normFilialKey(f.nome) === chave);
  if (porNome) return { filial: porNome, ambiguas: [] };

  const porCodigo = cadastradas.find((f) => f.codFilial === termo);
  if (porCodigo) return { filial: porCodigo, ambiguas: [] };

  // Apelido do registry ("NERD MATRIZ" → COD 000069, cujo nome no banco é só 'NERD').
  const codsApelido = codFiliaisPorApelidoRegistry(termo);
  if (codsApelido.length > 0) {
    const porApelido = cadastradas.filter((f) => f.codFilial && codsApelido.includes(f.codFilial));
    if (porApelido.length === 1) return { filial: porApelido[0], ambiguas: [] };
    if (porApelido.length > 1) {
      return { filial: null, ambiguas: porApelido.map((f) => f.nome).sort() };
    }
  }

  const parciais = cadastradas.filter((f) => normFilialKey(f.nome).includes(chave));
  if (parciais.length === 1) return { filial: parciais[0], ambiguas: [] };
  if (parciais.length > 1) {
    return { filial: null, ambiguas: parciais.map((f) => f.nome).sort() };
  }

  // Nome que não está (mais) em FILIAIS, mas pode existir em movimento histórico.
  return { filial: { nome: termo, codFilial: null }, ambiguas: [] };
}

async function resolveProdutoInput(input: string): Promise<ProdutoResolvido | null> {
  const term = input.trim();
  if (!term) return null;
  const termSql = sqlText(term);

  const barcodeRows = await query<{
    PRODUTO: string;
    DESC_PRODUTO: string | null;
    COR_PRODUTO: string | null;
    DESC_COR: string | null;
    CODIGO_BARRA: string | null;
  }>(`
    SELECT TOP 1
      pb.PRODUTO,
      p.DESC_PRODUTO,
      pb.COR_PRODUTO,
      c.DESC_COR,
      pb.CODIGO_BARRA
    FROM PRODUTOS_BARRA pb WITH (NOLOCK)
    LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = pb.PRODUTO
    LEFT JOIN (
      SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
      FROM PRODUTO_CORES WITH (NOLOCK)
      GROUP BY PRODUTO, COR_PRODUTO
    ) c ON RTRIM(LTRIM(c.PRODUTO)) = RTRIM(LTRIM(pb.PRODUTO))
       AND (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(pb.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, pb.COR_PRODUTO) AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `pb.COR_PRODUTO`)}))
    WHERE LTRIM(RTRIM(CAST(pb.CODIGO_BARRA AS VARCHAR(100)))) = '${termSql}'
    ORDER BY pb.PRODUTO, pb.COR_PRODUTO
  `);

  if (barcodeRows.length > 0) {
    const row = barcodeRows[0];
    return {
      produto: trimValue(row.PRODUTO),
      descProduto: trimValue(row.DESC_PRODUTO) || null,
      cor: trimValue(row.COR_PRODUTO) || null,
      descCor: trimValue(row.DESC_COR) || null,
      codigoBarra: trimValue(row.CODIGO_BARRA) || null,
      barcodeMatched: true,
    };
  }

  const productRows = await query<{
    PRODUTO: string;
    DESC_PRODUTO: string | null;
  }>(`
    SELECT TOP 1 p.PRODUTO, p.DESC_PRODUTO
    FROM PRODUTOS p WITH (NOLOCK)
    WHERE ${produtoEqualsSql("p.PRODUTO", term)}
    ORDER BY p.PRODUTO
  `);

  if (productRows.length > 0) {
    const row = productRows[0];
    return {
      produto: trimValue(row.PRODUTO),
      descProduto: trimValue(row.DESC_PRODUTO) || null,
      cor: null,
      descCor: null,
      codigoBarra: null,
      barcodeMatched: false,
    };
  }

  return null;
}

/** Nº máximo de posições de grade no Linx (EN_1..EN_48, SA_1..SA_48, ES1..ES48). */
const MAX_TAMANHOS = 48;

/**
 * Tamanhos cadastrados da grade do produto (PRODUTOS.GRADE → PRODUTOS_TAMANHOS).
 *
 * A grade é a MESMA ordem usada por todas as colunas posicionais do Linx: ES1..ES48 no
 * estoque, EN_1/SA_1.. nos romaneios, A1.. na contagem e LOJA_VENDA_PRODUTO.TAMANHO na
 * venda. Em "P/M/G", posição 1 = P, 2 = M, 3 = G.
 *
 * Devolve vazio para grade de tamanho único (a esmagadora maioria: lenço, eletrônico),
 * para o extrato seguir exatamente como era nesses produtos.
 *
 * NUMERO_TAMANHOS é lixo no cadastro (vem 16 em toda grade), então o que vale é quais
 * TAMANHO_n estão preenchidos — TAMANHOS_DIGITADOS também diverge em algumas grades.
 */
async function fetchTamanhosDaGrade(grade: string | null): Promise<TamanhoGrade[]> {
  const g = grade?.trim();
  if (!g) return [];

  const cols = Array.from(
    { length: MAX_TAMANHOS },
    (_, i) => `LTRIM(RTRIM(ISNULL(CAST(pt.TAMANHO_${i + 1} AS VARCHAR(20)), ''))) AS T${i + 1}`
  ).join(",\n      ");

  const rows = await query<Record<string, string | null>>(`
    SELECT TOP 1
      ${cols}
    FROM PRODUTOS_TAMANHOS pt WITH (NOLOCK)
    WHERE RTRIM(LTRIM(CAST(pt.GRADE AS VARCHAR(60)))) = '${sqlText(g)}'
  `);
  if (rows.length === 0) return [];

  const row = rows[0];
  const tamanhos: TamanhoGrade[] = [];
  for (let i = 1; i <= MAX_TAMANHOS; i += 1) {
    const label = trimValue(row[`T${i}`]);
    if (label) tamanhos.push({ ordinal: i, label });
  }
  return tamanhos.length > 1 ? tamanhos : [];
}

/** Lista de colunas posicionais da grade (EN_1, SA_3, ES2, A1...) apelidadas T{ordinal}. */
function gradeColsSql(alias: string, prefixo: string, tamanhos: TamanhoGrade[]) {
  if (tamanhos.length === 0) return "";
  return `,\n        ${tamanhos
    .map((t) => `ISNULL(${alias}.${prefixo}${t.ordinal}, 0) AS T${t.ordinal}`)
    .join(",\n        ")}`;
}

/** Lê as colunas T{ordinal} de uma linha, aplicando o sinal do movimento. */
function readGradeCols(
  row: Record<string, unknown>,
  tamanhos: TamanhoGrade[],
  sinal: 1 | -1
): number[] | null {
  if (tamanhos.length === 0) return null;
  return tamanhos.map((t) => sinal * Number(row[`T${t.ordinal}`] ?? 0));
}

/** Estoque atual por posição da grade (ESTOQUE_PRODUTOS.ES1..ES48), no escopo de filial. */
async function fetchEstoquePorTamanho(
  produto: string,
  cor: string,
  filialNome: string,
  tamanhos: TamanhoGrade[]
): Promise<number[]> {
  if (tamanhos.length === 0) return [];
  const cols = tamanhos
    .map((t) => `ISNULL(SUM(ISNULL(ep.ES${t.ordinal}, 0)), 0) AS T${t.ordinal}`)
    .join(",\n      ");

  const rows = await query<Record<string, number | null>>(`
    SELECT
      ${cols}
    FROM ESTOQUE_PRODUTOS ep WITH (NOLOCK)
    WHERE ${produtoEqualsSql("ep.PRODUTO", produto)}
      AND ${corEqualsSql("ep.COR_PRODUTO", cor)}
      ${filialNome ? `AND ${filialEqualsSql("ep.FILIAL", filialNome)}` : ""}
  `);
  const row = rows[0] ?? {};
  return tamanhos.map((t) => Number(row[`T${t.ordinal}`] ?? 0));
}

async function fetchCoresDisponiveis(produto: string, filial?: string | null): Promise<ProdutoCorOption[]> {
  const filialFilter = filial?.trim() ? `AND ${filialEqualsSql("ep.FILIAL", filial.trim())}` : "";

  const rows = await query<{
    COR_PRODUTO: string | null;
    DESC_COR: string | null;
    CODIGO_BARRA: string | null;
    ESTOQUE: number | null;
  }>(`
    ;WITH cores AS (
      SELECT DISTINCT
        RTRIM(LTRIM(CAST(pb.PRODUTO AS VARCHAR(50)))) AS PRODUTO,
        RTRIM(LTRIM(CAST(pb.COR_PRODUTO AS VARCHAR(20)))) AS COR_PRODUTO
      FROM PRODUTOS_BARRA pb WITH (NOLOCK)
      WHERE ${produtoEqualsSql("pb.PRODUTO", produto)}
        AND pb.COR_PRODUTO IS NOT NULL
        AND RTRIM(LTRIM(CAST(pb.COR_PRODUTO AS VARCHAR(20)))) <> ''

      UNION

      SELECT DISTINCT
        RTRIM(LTRIM(CAST(ep.PRODUTO AS VARCHAR(50)))) AS PRODUTO,
        RTRIM(LTRIM(CAST(ep.COR_PRODUTO AS VARCHAR(20)))) AS COR_PRODUTO
      FROM ESTOQUE_PRODUTOS ep WITH (NOLOCK)
      WHERE ${produtoEqualsSql("ep.PRODUTO", produto)}
        AND ep.COR_PRODUTO IS NOT NULL
        AND RTRIM(LTRIM(CAST(ep.COR_PRODUTO AS VARCHAR(20)))) <> ''
    ),
    barras AS (
      SELECT
        RTRIM(LTRIM(CAST(pb.COR_PRODUTO AS VARCHAR(20)))) AS COR_PRODUTO,
        MIN(NULLIF(RTRIM(LTRIM(CAST(pb.CODIGO_BARRA AS VARCHAR(100)))), '')) AS CODIGO_BARRA
      FROM PRODUTOS_BARRA pb WITH (NOLOCK)
      WHERE ${produtoEqualsSql("pb.PRODUTO", produto)}
      GROUP BY RTRIM(LTRIM(CAST(pb.COR_PRODUTO AS VARCHAR(20))))
    ),
    estoque AS (
      SELECT
        RTRIM(LTRIM(CAST(ep.COR_PRODUTO AS VARCHAR(20)))) AS COR_PRODUTO,
        SUM(ISNULL(ep.ESTOQUE, 0)) AS ESTOQUE
      FROM ESTOQUE_PRODUTOS ep WITH (NOLOCK)
      WHERE ${produtoEqualsSql("ep.PRODUTO", produto)}
        ${filialFilter}
      GROUP BY RTRIM(LTRIM(CAST(ep.COR_PRODUTO AS VARCHAR(20))))
    )
    SELECT
      cores.COR_PRODUTO,
      cb.DESC_COR,
      barras.CODIGO_BARRA,
      ISNULL(estoque.ESTOQUE, 0) AS ESTOQUE
    FROM cores
    LEFT JOIN (
      SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
      FROM PRODUTO_CORES WITH (NOLOCK)
      GROUP BY PRODUTO, COR_PRODUTO
    ) cb ON RTRIM(LTRIM(cb.PRODUTO)) = RTRIM(LTRIM(cores.PRODUTO))
       AND (RTRIM(LTRIM(CAST(cb.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(cores.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, cb.COR_PRODUTO) = TRY_CONVERT(INT, cores.COR_PRODUTO) AND ${corSemColisaoSql(`cb.PRODUTO`, `cb.COR_PRODUTO`, `cores.COR_PRODUTO`)}))
    LEFT JOIN barras ON barras.COR_PRODUTO = cores.COR_PRODUTO
    LEFT JOIN estoque ON estoque.COR_PRODUTO = cores.COR_PRODUTO
    ORDER BY cores.COR_PRODUTO
  `);

  return rows
    .map((row) => ({
      cor: trimValue(row.COR_PRODUTO),
      descCor: trimValue(row.DESC_COR) || null,
      codigoBarra: trimValue(row.CODIGO_BARRA) || null,
      estoqueAtual: Number(row.ESTOQUE ?? 0),
    }))
    .filter((row) => row.cor);
}

/**
 * Filiais onde o produto tem cadastro de estoque — INCLUINDO as de saldo zero.
 *
 * Filial com estoque 0 é exatamente o caso em que se precisa do extrato ("pra onde
 * foi tudo?"), então esconder era o pior default possível: a matriz da NERD (nome
 * 'NERD' no banco) sumia do seletor sempre que o item zerava. Quem tem saldo vem
 * primeiro na ordenação, porque o dropdown mostra só os primeiros da lista.
 */
async function fetchFiliaisDisponiveis(produto: string, cor?: string | null): Promise<ProdutoFilialOption[]> {
  const corFilter = cor ? `AND ${corEqualsSql("ep.COR_PRODUTO", cor)}` : "";

  const rows = await query<{
    FILIAL: string | null;
    ESTOQUE: number | null;
  }>(`
    SELECT
      RTRIM(LTRIM(CAST(ep.FILIAL AS VARCHAR(100)))) AS FILIAL,
      SUM(ISNULL(ep.ESTOQUE, 0)) AS ESTOQUE
    FROM ESTOQUE_PRODUTOS ep WITH (NOLOCK)
    WHERE ${produtoEqualsSql("ep.PRODUTO", produto)}
      ${corFilter}
      AND ep.FILIAL IS NOT NULL
      AND RTRIM(LTRIM(CAST(ep.FILIAL AS VARCHAR(100)))) <> ''
    GROUP BY RTRIM(LTRIM(CAST(ep.FILIAL AS VARCHAR(100))))
    ORDER BY
      CASE WHEN SUM(ISNULL(ep.ESTOQUE, 0)) <> 0 THEN 0 ELSE 1 END,
      FILIAL
  `);

  return rows
    .map((row) => ({
      filial: trimValue(row.FILIAL),
      estoqueAtual: Number(row.ESTOQUE ?? 0),
    }))
    .filter((row) => row.filial);
}

export async function GET(request: NextRequest) {
  const username = request.headers.get("x-auth-username");
  if (!username || !(await canAccessExtrato(username))) {
    return NextResponse.json({ error: "Não autorizado" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const produtoInput = searchParams.get("produto")?.trim();
  const corInput = searchParams.get("cor")?.trim();
  const filial = searchParams.get("filial")?.trim(); // pode ser parte do nome
  const lookupOnly = searchParams.get("lookup") === "1";

  if (!produtoInput) {
    return NextResponse.json(
      { error: "Parâmetro 'produto' é obrigatório" },
      { status: 400 }
    );
  }

  let resolved: ProdutoResolvido | null = null;
  try {
    resolved = await resolveProdutoInput(produtoInput);
  } catch (e) {
    if (lookupOnly) {
      return NextResponse.json({ error: `Produto/código de barras: ${(e as Error).message}` }, { status: 500 });
    }
  }

  const produto = resolved?.produto || produtoInput;
  let coresDisponiveis: ProdutoCorOption[] = [];
  try {
    coresDisponiveis = await fetchCoresDisponiveis(produto);
  } catch (e) {
    if (lookupOnly) {
      return NextResponse.json({ error: `Cores disponíveis: ${(e as Error).message}` }, { status: 500 });
    }
  }

  const corResolvida =
    corInput ||
    resolved?.cor ||
    (coresDisponiveis.length === 1 ? coresDisponiveis[0].cor : undefined);
  const corOption = corResolvida
    ? coresDisponiveis.find((item) => item.cor === corResolvida) ?? null
    : null;
  let filiaisDisponiveis: ProdutoFilialOption[] = [];
  try {
    filiaisDisponiveis = await fetchFiliaisDisponiveis(produto, corResolvida);
  } catch (e) {
    if (lookupOnly) {
      return NextResponse.json({ error: `Filiais disponíveis: ${(e as Error).message}` }, { status: 500 });
    }
  }

  if (lookupOnly) {
    const response: ProdutoLookupResponse = {
      produto,
      descProduto: resolved?.descProduto ?? null,
      cor: corResolvida ?? null,
      descCor: resolved?.descCor ?? corOption?.descCor ?? null,
      codigoBarra: resolved?.codigoBarra ?? corOption?.codigoBarra ?? null,
      barcodeMatched: resolved?.barcodeMatched ?? false,
      coresDisponiveis,
      filiaisDisponiveis,
    };
    return NextResponse.json(response);
  }

  if (!corResolvida) {
    return NextResponse.json(
      {
        error:
          coresDisponiveis.length > 1
            ? "Selecione uma cor para este produto."
            : "Parâmetro 'cor' é obrigatório para este produto.",
        coresDisponiveis,
        filiaisDisponiveis,
      },
      { status: 400 }
    );
  }

  const cor = corResolvida;
  const produtoSql = sqlText(produto);
  const corSql = sqlText(cor);

  const { filial: filialResolvida, ambiguas } = await resolveFilialExata(filial ?? "");
  if (ambiguas.length > 0) {
    return NextResponse.json(
      {
        error:
          `"${filial}" casa com ${ambiguas.length} filiais (${ambiguas.join(", ")}). ` +
          `Escolha uma na lista ou deixe TODAS para ver a rede inteira.`,
        coresDisponiveis,
        filiaisDisponiveis,
      },
      { status: 400 }
    );
  }
  const filialNome = filialResolvida?.nome ?? "";

  const erros: string[] = [];
  const linhas: ExtratoLinha[] = [];

  // Filtro de filial para queries — igualdade exata; vazio = TODAS as filiais.
  const filialFilter = filialNome ? `AND ${filialEqualsSql("le.FILIAL", filialNome)}` : "";
  const filialFilterEnt = filialNome ? `AND ${filialEqualsSql("e.FILIAL", filialNome)}` : "";
  const filialFilterSai = filialNome ? `AND ${filialEqualsSql("s.FILIAL", filialNome)}` : "";
  const filialFilterLs = filialNome ? `AND ${filialEqualsSql("ls.FILIAL", filialNome)}` : "";
  // LOJA_VENDA guarda só CODIGO_FILIAL; o nome vem do join com FILIAIS. Quando a
  // filial tem código, casa pelos dois para não perder venda de nome divergente.
  const filialFilterV = filialNome
    ? `AND (${filialEqualsSql("f.FILIAL", filialNome)}${
        filialResolvida?.codFilial
          ? ` OR ${filialEqualsSql("vp.CODIGO_FILIAL", filialResolvida.codFilial)}`
          : ""
      })`
    : "";
  // LOJA_VENDA_TROCA segue a mesma régua da venda: só tem CODIGO_FILIAL.
  const filialFilterT = filialNome
    ? `AND (${filialEqualsSql("f.FILIAL", filialNome)}${
        filialResolvida?.codFilial
          ? ` OR ${filialEqualsSql("t.CODIGO_FILIAL", filialResolvida.codFilial)}`
          : ""
      })`
    : "";
  // FATURAMENTO guarda o NOME da filial (mesma coluna de ESTOQUE_PRODUTOS).
  const filialFilterNf = filialNome ? `AND ${filialEqualsSql("f.FILIAL", filialNome)}` : "";

  // ── Info do produto ──
  let descProduto: string | null = null;
  let descCor: string | null = null;
  let grade: string | null = null;
  let estoqueAtual = 0;
  let linhaClassif: string | null = null;
  let subgrupo: string | null = null;
  let grupo: string | null = null;
  let tipoProduto: string | null = null;
  let colecao: string | null = null;
  let descColecao: string | null = null;

  try {
    const prodInfo = await query<{
      DESC_PRODUTO: string;
      GRADE: string;
      DESC_COR: string;
      LINHA: string | null;
      SUBGRUPO: string | null;
      GRUPO: string | null;
      TIPO: string | null;
      COLECAO: string | null;
      DESC_COLECAO: string | null;
    }>(`
      SELECT TOP 1
        p.DESC_PRODUTO,
        p.GRADE,
        c.DESC_COR,
        LTRIM(RTRIM(ISNULL(p.LINHA, ''))) AS LINHA,
        LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, ''))) AS SUBGRUPO,
        LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, ''))) AS GRUPO,
        LTRIM(RTRIM(ISNULL(p.TIPO_PRODUTO, ''))) AS TIPO,
        LTRIM(RTRIM(ISNULL(p.COLECAO, ''))) AS COLECAO,
        LTRIM(RTRIM(ISNULL(col.DESC_COLECAO, ''))) AS DESC_COLECAO
      FROM PRODUTOS p WITH (NOLOCK)
      LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) c ON (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM('${corSql}')) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, '${corSql}') AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `'${corSql}'`)}))
         AND RTRIM(LTRIM(CAST(c.PRODUTO AS VARCHAR(50)))) = RTRIM(LTRIM(CAST(p.PRODUTO AS VARCHAR(50))))
      LEFT JOIN COLECOES col WITH (NOLOCK) ON col.COLECAO = p.COLECAO
      WHERE ${produtoEqualsSql("p.PRODUTO", produto)}
    `);
    const estoqueRows = await query<{ ESTOQUE: number }>(`
      SELECT ISNULL(SUM(ISNULL(ep.ESTOQUE, 0)), 0) AS ESTOQUE
      FROM ESTOQUE_PRODUTOS ep WITH (NOLOCK)
      WHERE ${produtoEqualsSql("ep.PRODUTO", produto)}
        AND ${corEqualsSql("ep.COR_PRODUTO", cor)}
        ${filialNome ? `AND ${filialEqualsSql("ep.FILIAL", filialNome)}` : ""}
    `);
    if (prodInfo.length > 0) {
      const r = prodInfo[0];
      descProduto = r.DESC_PRODUTO?.trim() ?? null;
      grade = r.GRADE?.trim() ?? null;
      descCor = r.DESC_COR?.trim() ?? null;
      linhaClassif = r.LINHA || null;
      subgrupo = r.SUBGRUPO || null;
      grupo = r.GRUPO || null;
      tipoProduto = r.TIPO || null;
      colecao = r.COLECAO || null;
      descColecao = r.DESC_COLECAO || null;
    }
    estoqueAtual = Number(estoqueRows[0]?.ESTOQUE ?? 0);
  } catch (e) {
    erros.push(`Info produto: ${(e as Error).message}`);
  }
  descProduto = descProduto ?? resolved?.descProduto ?? null;
  descCor = descCor ?? resolved?.descCor ?? corOption?.descCor ?? null;

  // ── Grade de tamanhos (P/M/G etc.) ──
  // Precisa vir antes das queries de movimento: é ela que define quais colunas
  // posicionais (EN_1..EN_n / SA_1..SA_n / EN1..ENn / A1..An) cada fonte devolve.
  let tamanhos: TamanhoGrade[] = [];
  let estoquePorTamanho: number[] = [];
  try {
    tamanhos = await fetchTamanhosDaGrade(grade);
    estoquePorTamanho = await fetchEstoquePorTamanho(produto, cor, filialNome, tamanhos);
  } catch (e) {
    tamanhos = [];
    estoquePorTamanho = [];
    erros.push(`Grade de tamanhos: ${(e as Error).message}`);
  }

  // ── 1. LOJA ENTRADAS (romaneios de chegada de fornecedor/transferência confirmada) ──
  try {
    const rows = await query<{
      EMISSAO: Date;
      FILIAL: string;
      FILIAL_ORIGEM: string | null;
      ROMANEIO_PRODUTO: string;
      QTDE_ENTRADA: number;
      EN1: number;
      VALOR: number;
      PRECO1: number;
      STATUS_TRANSITO: number | null;
      ATUALIZOU_ESTOQUE: boolean | null;
      OBS: string | null;
      TIPO_ENTRADA_SAIDA: string | null;
      DESC_TIPO: string | null;
      RESPONSAVEL: string | null;
      MOMENTO: Date | null;
    }>(`
      SELECT
        le.EMISSAO,
        le.DATA_PARA_TRANSFERENCIA AS MOMENTO,
        le.FILIAL,
        le.FILIAL_ORIGEM,
        NULLIF(LTRIM(RTRIM(CAST(le.RESPONSAVEL AS VARCHAR(50)))), '') AS RESPONSAVEL,
        lep.ROMANEIO_PRODUTO,
        lep.QTDE_ENTRADA,
        lep.EN1,
        lep.VALOR,
        lep.PRECO1,
        le.STATUS_TRANSITO,
        lep.ATUALIZOU_ESTOQUE${gradeColsSql("lep", "EN", tamanhos)},
        CAST(le.OBS AS varchar(500)) AS OBS,
        le.TIPO_ENTRADA_SAIDA,
        t.DESC_TIPO_ENTRADA_SAIDA AS DESC_TIPO
      FROM LOJA_ENTRADAS le WITH (NOLOCK)
      JOIN LOJA_ENTRADAS_PRODUTO lep WITH (NOLOCK)
        ON le.FILIAL = lep.FILIAL AND le.ROMANEIO_PRODUTO = lep.ROMANEIO_PRODUTO
      LEFT JOIN LOJA_TIPOS_ENTRADA_SAIDA t WITH (NOLOCK)
        ON t.TIPO_ENTRADA_SAIDA = le.TIPO_ENTRADA_SAIDA
      WHERE lep.PRODUTO = '${produtoSql}'
        AND lep.COR_PRODUTO = '${corSql}'
        ${filialFilter}
      ORDER BY le.EMISSAO
    `);
    for (const r of rows) {
      linhas.push({
        emissao: r.EMISSAO ? new Date(r.EMISSAO).toISOString() : "",
        momento: momentoNoDia(r.EMISSAO, r.MOMENTO),
        tipo: resolveLinxTipoMovimento("E", r.DESC_TIPO, r.TIPO_ENTRADA_SAIDA, r.ROMANEIO_PRODUTO),
        tipoRomaneio: r.DESC_TIPO ?? r.TIPO_ENTRADA_SAIDA ?? null,
        doc: r.ROMANEIO_PRODUTO?.trim() ?? "",
        filialOrigem: r.FILIAL_ORIGEM?.trim() ?? null,
        filialDestino: r.FILIAL?.trim() ?? null,
        romaneio: null,
        qtde: r.QTDE_ENTRADA ?? 0,
        qtdeGrade: r.EN1 ?? 0,
        qtdePorTamanho: readGradeCols(r as unknown as Record<string, unknown>, tamanhos, 1),
        valor: r.VALOR ?? 0,
        preco: r.PRECO1 ?? 0,
        obs: r.OBS?.trim() ?? null,
        atualizouEstoque: r.ATUALIZOU_ESTOQUE ?? null,
        statusTransito: r.STATUS_TRANSITO ?? null,
        responsavel: r.RESPONSAVEL?.trim() ?? null,
      });
    }
  } catch (e) {
    erros.push(`LOJA ENTRADAS: ${(e as Error).message}`);
  }

  // ── 2. ENTRADA NORMAL (ESTOQUE_PROD_ENT) - ajustes, transferências, produção etc ──
  try {
    const rows = await query<{
      EMISSAO: Date;
      FILIAL: string;
      FILIAL_DESTINO: string | null;
      ROMANEIO_PRODUTO: string;
      TIPO_ROMANEIO: string | null;
      TIPO_ENTRADA: number | null;
      QTDE: number;
      EN_1: number;
      CUSTO1: number;
      ROMANEIO_ORIGEM: string | null;
      OP: string | null;
      PEDIDO: string | null;
      OS: string | null;
      COMENTARIO: string | null;
      OBS: string | null;
      RESPONSAVEL: string | null;
      DATA_DIGITACAO: Date | null;
      DATA_PARA_TRANSFERENCIA: Date | null;
    }>(`
      SELECT
        e.EMISSAO,
        e.DATA_DIGITACAO,
        e.DATA_PARA_TRANSFERENCIA,
        e.FILIAL,
        e.FILIAL_DESTINO,
        NULLIF(LTRIM(RTRIM(CAST(e.RESPONSAVEL AS VARCHAR(50)))), '') AS RESPONSAVEL,
        e.ROMANEIO_PRODUTO,
        e.TIPO_ROMANEIO,
        e.TIPO_ENTRADA,
        p.QTDE,
        p.EN_1,
        p.CUSTO1${gradeColsSql("p", "EN_", tamanhos)},
        e.ROMANEIO_ORIGEM,
        NULLIF(RTRIM(LTRIM(CAST(e.ORDEM_PRODUCAO AS VARCHAR(50)))), '') AS OP,
        NULLIF(RTRIM(LTRIM(CAST(e.PEDIDO         AS VARCHAR(50)))), '') AS PEDIDO,
        NULLIF(RTRIM(LTRIM(CAST(e.ORDEM_SERVICO  AS VARCHAR(50)))), '') AS OS,
        NULLIF(RTRIM(LTRIM(CAST(e.COMENTARIO     AS VARCHAR(40)))), '') AS COMENTARIO,
        CAST(e.OBS AS varchar(500)) AS OBS
      FROM ESTOQUE_PROD_ENT e WITH (NOLOCK)
      JOIN ESTOQUE_PROD1_ENT p WITH (NOLOCK)
        ON e.ROMANEIO_PRODUTO = p.ROMANEIO_PRODUTO
        -- O romaneio quase sempre é único, mas há casos (831397, 831448, 831449) em
        -- que o mesmo número existe em 2 filiais e o join solto duplicava a linha.
        -- Casar a filial só quando o item a tem: quando é nula, o cabeçalho manda.
        AND (p.FILIAL IS NULL OR LTRIM(RTRIM(p.FILIAL)) = '' OR p.FILIAL = e.FILIAL)
      WHERE p.PRODUTO = '${produtoSql}'
        AND p.COR_PRODUTO = '${corSql}'
        ${filialFilterEnt}
      ORDER BY e.EMISSAO
    `);
    for (const r of rows) {
      const opPedOs = `OP:${r.OP?.trim() ?? ""}/PED:${r.PEDIDO?.trim() ?? ""}/OS:${r.OS?.trim() ?? ""}`;
      const romEnt = r.ROMANEIO_ORIGEM?.trim() || r.COMENTARIO?.trim() || opPedOs;
      linhas.push({
        emissao: r.EMISSAO ? new Date(r.EMISSAO).toISOString() : "",
        momento: momentoNoDia(r.EMISSAO, r.DATA_DIGITACAO, r.DATA_PARA_TRANSFERENCIA),
        tipo: resolveLinxTipoMovimento("E", r.TIPO_ROMANEIO, r.TIPO_ENTRADA, r.ROMANEIO_PRODUTO),
        tipoRomaneio: r.TIPO_ROMANEIO?.trim() ?? null,
        doc: r.ROMANEIO_PRODUTO?.trim() ?? "",
        filialOrigem: null,
        filialDestino: r.FILIAL_DESTINO?.trim() ?? r.FILIAL?.trim() ?? null,
        romaneio: romEnt || null,
        qtde: r.QTDE ?? 0,
        qtdeGrade: r.EN_1 ?? 0,
        qtdePorTamanho: readGradeCols(r as unknown as Record<string, unknown>, tamanhos, 1),
        valor: 0,
        preco: r.CUSTO1 ?? 0,
        obs: r.OBS?.trim() ?? null,
        atualizouEstoque: true,
        statusTransito: null,
        responsavel: r.RESPONSAVEL?.trim() ?? null,
      });
    }
  } catch (e) {
    erros.push(`ENTRADA NORMAL: ${(e as Error).message}`);
  }

  // ── 3. SAIDA NORMAL (ESTOQUE_PROD_SAI) - transferências, ajustes etc ──
  try {
    const rows = await query<{
      EMISSAO: Date;
      FILIAL: string;
      FILIAL_DESTINO: string | null;
      ROMANEIO_PRODUTO: string;
      TIPO_ROMANEIO: string | null;
      ROMANEIO_DESTINO: string | null;
      QTDE: number;
      SA_1: number;
      CUSTO1: number;
      OP: string | null;
      COMENTARIO: string | null;
      OBS: string | null;
      RESPONSAVEL: string | null;
      DATA_DIGITACAO: Date | null;
      DATA_PARA_TRANSFERENCIA: Date | null;
    }>(`
      SELECT
        s.EMISSAO,
        s.DATA_DIGITACAO,
        s.DATA_PARA_TRANSFERENCIA,
        s.FILIAL,
        s.FILIAL_DESTINO,
        NULLIF(LTRIM(RTRIM(CAST(s.RESPONSAVEL AS VARCHAR(50)))), '') AS RESPONSAVEL,
        s.ROMANEIO_PRODUTO,
        s.TIPO_ROMANEIO,
        s.ROMANEIO_DESTINO,
        p.QTDE,
        p.SA_1,
        p.CUSTO1${gradeColsSql("p", "SA_", tamanhos)},
        NULLIF(RTRIM(LTRIM(CAST(s.ORDEM_PRODUCAO AS VARCHAR(50)))), '') AS OP,
        NULLIF(RTRIM(LTRIM(CAST(s.COMENTARIO     AS VARCHAR(40)))), '') AS COMENTARIO,
        CAST(s.OBS AS varchar(500)) AS OBS
      FROM ESTOQUE_PROD_SAI s WITH (NOLOCK)
      JOIN ESTOQUE_PROD1_SAI p WITH (NOLOCK)
        ON s.ROMANEIO_PRODUTO = p.ROMANEIO_PRODUTO
        -- Mesma proteção de fan-out da entrada (romaneio repetido em 2 filiais).
        AND (p.FILIAL IS NULL OR LTRIM(RTRIM(p.FILIAL)) = '' OR p.FILIAL = s.FILIAL)
      WHERE p.PRODUTO = '${produtoSql}'
        AND p.COR_PRODUTO = '${corSql}'
        ${filialFilterSai}
      ORDER BY s.EMISSAO
    `);
    for (const r of rows) {
      const romSai = r.ROMANEIO_DESTINO?.trim() || (r.OP?.trim() ? `OP:${r.OP.trim()}` : null) || r.COMENTARIO?.trim();
      linhas.push({
        emissao: r.EMISSAO ? new Date(r.EMISSAO).toISOString() : "",
        momento: momentoNoDia(r.EMISSAO, r.DATA_DIGITACAO, r.DATA_PARA_TRANSFERENCIA),
        tipo: resolveLinxTipoMovimento("S", r.TIPO_ROMANEIO, r.ROMANEIO_PRODUTO),
        tipoRomaneio: r.TIPO_ROMANEIO?.trim() ?? null,
        doc: r.ROMANEIO_PRODUTO?.trim() ?? "",
        filialOrigem: r.FILIAL?.trim() ?? null,
        filialDestino: r.FILIAL_DESTINO?.trim() ?? null,
        romaneio: romSai || null,
        qtde: -(r.QTDE ?? 0),
        qtdeGrade: -(r.SA_1 ?? 0),
        qtdePorTamanho: readGradeCols(r as unknown as Record<string, unknown>, tamanhos, -1),
        valor: 0,
        preco: r.CUSTO1 ?? 0,
        obs: r.OBS?.trim() ?? null,
        atualizouEstoque: true,
        statusTransito: null,
        responsavel: r.RESPONSAVEL?.trim() ?? null,
      });
    }
  } catch (e) {
    erros.push(`SAIDA NORMAL: ${(e as Error).message}`);
  }

  // ── 4. LOJA VENDAS ──
  try {
    // LOJA_VENDA usa CODIGO_FILIAL (código numérico, sem nome); o nome sai do join
    // com FILIAIS e é por ele que o filtro de filial casa (ver filialFilterV).
    const rows = await query<{
      DATA_VENDA: Date;
      CODIGO_FILIAL: string;
      FILIAL_VENDA: string | null;
      TICKET: string;
      QTDE: number;
      PRECO_LIQUIDO: number;
      QTDE_CANCELADA: number;
      TAMANHO: number | null;
      VENDEDOR_NOME: string | null;
      DATA_DIGITACAO: Date | null;
    }>(`
      SELECT
        v.DATA_VENDA,
        v.DATA_DIGITACAO,
        v.CODIGO_FILIAL,
        f.FILIAL AS FILIAL_VENDA,
        v.TICKET,
        vp.QTDE,
        vp.PRECO_LIQUIDO,
        vp.QTDE_CANCELADA,
        vp.TAMANHO,
        NULLIF(ISNULL(
          LTRIM(RTRIM(CAST(lv.VENDEDOR_APELIDO AS VARCHAR(60)))),
          LTRIM(RTRIM(CAST(v.VENDEDOR AS VARCHAR(20))))
        ), '') AS VENDEDOR_NOME
      FROM LOJA_VENDA v WITH (NOLOCK)
      JOIN LOJA_VENDA_PRODUTO vp WITH (NOLOCK)
        ON v.CODIGO_FILIAL = vp.CODIGO_FILIAL AND v.TICKET = vp.TICKET
      LEFT JOIN FILIAIS f WITH (NOLOCK) ON f.COD_FILIAL = vp.CODIGO_FILIAL
      LEFT JOIN LOJA_VENDEDORES lv WITH (NOLOCK)
        ON LTRIM(RTRIM(CAST(v.VENDEDOR AS VARCHAR))) = LTRIM(RTRIM(CAST(lv.VENDEDOR AS VARCHAR)))
      WHERE vp.PRODUTO = '${produtoSql}'
        AND vp.COR_PRODUTO = '${corSql}'
        AND ISNULL(vp.NAO_MOVIMENTA_ESTOQUE, 0) = 0
        ${filialFilterV}
      ORDER BY v.DATA_VENDA
    `);
    for (const r of rows) {
      // O movimento de estoque da venda é QTDE, e só. NUNCA subtraia QTDE_CANCELADA:
      // linha cancelada no Linx grava QTDE=0 e QTDE_CANCELADA>0 — a venda não
      // aconteceu, o estoque nunca desceu, então subtrair inventaria uma devolução
      // (era o que criava a divergência de estoque × saldo). Além disso o campo tem
      // lixo no banco (há linha com QTDE_CANCELADA = 319.135.272), o que estouraria o
      // extrato inteiro. Mesma regra das funções canônicas de venda do projeto, que
      // filtram a linha cancelada em vez de compensá-la.
      const qtdeVenda = Math.max(0, r.QTDE ?? 0);
      const cancelada = (r.QTDE_CANCELADA ?? 0) > 0;
      if (qtdeVenda === 0 && !cancelada) continue; // sem movimento e sem nada a auditar
      // A venda não tem colunas posicionais: guarda o tamanho como ordinal da grade
      // (LOJA_VENDA_PRODUTO.TAMANHO, o mesmo índice de PRODUTOS_BARRA).
      const qtdePorTamanhoVenda =
        tamanhos.length > 0
          ? tamanhos.map((tam) => (tam.ordinal === Number(r.TAMANHO ?? 0) ? -qtdeVenda : 0))
          : null;
      linhas.push({
        emissao: r.DATA_VENDA ? new Date(r.DATA_VENDA).toISOString() : "",
        // Hora em que o cupom foi digitado no caixa — não a de chegada no banco central.
        momento: momentoNoDia(r.DATA_VENDA, r.DATA_DIGITACAO),
        tipo: "LOJA VENDAS",
        tipoRomaneio: null,
        doc: r.TICKET?.trim() ?? "",
        filialOrigem: r.FILIAL_VENDA?.trim() || r.CODIGO_FILIAL?.trim() || null,
        filialDestino: null,
        romaneio: null,
        qtde: -qtdeVenda,
        qtdeGrade: -qtdeVenda, // vendas não têm campo de grade separado
        qtdePorTamanho: qtdePorTamanhoVenda,
        valor: -(r.PRECO_LIQUIDO ?? 0) * qtdeVenda,
        preco: r.PRECO_LIQUIDO ?? 0,
        obs: null,
        atualizouEstoque: true,
        statusTransito: null,
        responsavel: r.VENDEDOR_NOME?.trim() ?? null,
        cancelada,
      });
    }
  } catch (e) {
    erros.push(`LOJA VENDAS: ${(e as Error).message}`);
  }

  // ── 4b. TROCA / DEVOLUÇÃO (LOJA_VENDA_TROCA) ──
  // A peça devolvida pelo cliente VOLTA ao estoque: LOJA_VENDA_TROCA tem 3 triggers
  // que escrevem em ESTOQUE_PRODUTOS. Sem esta fonte o extrato ficava com estoque
  // maior que o saldo em toda loja que aceita devolução (442 un na rede NERD em 2026).
  try {
    const rows = await query<{
      DATA_VENDA: Date;
      CODIGO_FILIAL: string;
      FILIAL_TROCA: string | null;
      TICKET: string;
      ITEM: string | null;
      QTDE: number;
      PRECO_LIQUIDO: number;
      TAMANHO: number | null;
      VENDEDOR_NOME: string | null;
      DATA_DIGITACAO: Date | null;
    }>(`
      SELECT
        t.DATA_VENDA,
        v.DATA_DIGITACAO,
        t.CODIGO_FILIAL,
        f.FILIAL AS FILIAL_TROCA,
        t.TICKET,
        t.ITEM,
        t.QTDE,
        t.PRECO_LIQUIDO,
        t.TAMANHO,
        NULLIF(ISNULL(
          LTRIM(RTRIM(CAST(lv.VENDEDOR_APELIDO AS VARCHAR(60)))),
          LTRIM(RTRIM(CAST(v.VENDEDOR AS VARCHAR(20))))
        ), '') AS VENDEDOR_NOME
      FROM LOJA_VENDA_TROCA t WITH (NOLOCK)
      LEFT JOIN FILIAIS f WITH (NOLOCK) ON f.COD_FILIAL = t.CODIGO_FILIAL
      LEFT JOIN LOJA_VENDA v WITH (NOLOCK)
        ON v.CODIGO_FILIAL = t.CODIGO_FILIAL AND v.TICKET = t.TICKET
      LEFT JOIN LOJA_VENDEDORES lv WITH (NOLOCK)
        ON LTRIM(RTRIM(CAST(v.VENDEDOR AS VARCHAR))) = LTRIM(RTRIM(CAST(lv.VENDEDOR AS VARCHAR)))
      WHERE t.PRODUTO = '${produtoSql}'
        AND t.COR_PRODUTO = '${corSql}'
        AND t.QTDE > 0
        AND ISNULL(t.NAO_MOVIMENTA_ESTOQUE, 0) = 0
        ${filialFilterT}
      ORDER BY t.DATA_VENDA
    `);
    for (const r of rows) {
      const qtdeTroca = Math.max(0, r.QTDE ?? 0);
      if (qtdeTroca === 0) continue;
      const qtdePorTamanhoTroca =
        tamanhos.length > 0
          ? tamanhos.map((tam) => (tam.ordinal === Number(r.TAMANHO ?? 0) ? qtdeTroca : 0))
          : null;
      linhas.push({
        emissao: r.DATA_VENDA ? new Date(r.DATA_VENDA).toISOString() : "",
        momento: momentoNoDia(r.DATA_VENDA, r.DATA_DIGITACAO),
        tipo: "TROCA/DEVOLUÇÃO",
        tipoRomaneio: null,
        doc: r.TICKET?.trim() ?? "",
        filialOrigem: null,
        filialDestino: r.FILIAL_TROCA?.trim() || r.CODIGO_FILIAL?.trim() || null,
        romaneio: r.ITEM?.trim() ? `ITEM ${r.ITEM.trim()}` : null,
        qtde: qtdeTroca,
        qtdeGrade: qtdeTroca, // troca não tem campo de grade separado
        qtdePorTamanho: qtdePorTamanhoTroca,
        valor: (r.PRECO_LIQUIDO ?? 0) * qtdeTroca,
        preco: r.PRECO_LIQUIDO ?? 0,
        obs: null,
        atualizouEstoque: true,
        statusTransito: null,
        responsavel: r.VENDEDOR_NOME?.trim() ?? null,
      });
    }
  } catch (e) {
    erros.push(`TROCA/DEVOLUÇÃO: ${(e as Error).message}`);
  }

  // ── 4c. NF DE SAÍDA (FATURAMENTO + FATURAMENTO_PROD) ──
  // Nota fiscal de saída baixa estoque (FATURAMENTO/FATURAMENTO_PROD têm triggers em
  // ESTOQUE_PRODUTOS). É a fonte que faltava na matriz: sozinha, ela explicava 1.230
  // SKUs que não fechavam em NERD. Sem filtro de NATUREZA_SAIDA de propósito —
  // qualquer NF de saída mexe no estoque, ao contrário da regra de FATURAMENTO
  // LÍQUIDO (essa sim restringe natureza, mas é conta de dinheiro, não de estoque).
  //
  // A NF de ENTRADA (ENTRADAS/ENTRADAS_PRODUTO) NÃO entra aqui: ela já vem refletida
  // no romaneio de entrada. Somá-la faz o extrato contar a mesma peça duas vezes
  // (testado: derruba o fechamento da matriz de 11.374 para 11.009 SKUs).
  try {
    const rows = await query<{
      EMISSAO: Date;
      FILIAL: string;
      NF_SAIDA: string;
      SERIE_NF: string | null;
      NOME_CLIFOR: string | null;
      NATUREZA_SAIDA: string | null;
      QTDE: number;
      PRECO: number;
      DATA_HORA_EMISSAO: Date | null;
      DATA_PARA_TRANSFERENCIA: Date | null;
    }>(`
      SELECT
        f.EMISSAO,
        f.DATA_HORA_EMISSAO,
        f.DATA_PARA_TRANSFERENCIA,
        f.FILIAL,
        f.NF_SAIDA,
        NULLIF(LTRIM(RTRIM(CAST(f.SERIE_NF AS VARCHAR(10)))), '') AS SERIE_NF,
        NULLIF(LTRIM(RTRIM(CAST(f.NOME_CLIFOR AS VARCHAR(60)))), '') AS NOME_CLIFOR,
        NULLIF(LTRIM(RTRIM(CAST(f.NATUREZA_SAIDA AS VARCHAR(20)))), '') AS NATUREZA_SAIDA,
        fp.QTDE,
        fp.PRECO
      FROM FATURAMENTO f WITH (NOLOCK)
      JOIN FATURAMENTO_PROD fp WITH (NOLOCK)
        ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
      WHERE fp.PRODUTO = '${produtoSql}'
        AND fp.COR_PRODUTO = '${corSql}'
        AND ISNULL(f.NOTA_CANCELADA, 0) = 0
        AND fp.QTDE > 0
        ${filialFilterNf}
      ORDER BY f.EMISSAO
    `);
    for (const r of rows) {
      const qtdeNf = Math.max(0, r.QTDE ?? 0);
      if (qtdeNf === 0) continue;
      linhas.push({
        emissao: r.EMISSAO ? new Date(r.EMISSAO).toISOString() : "",
        momento: momentoNoDia(r.EMISSAO, r.DATA_HORA_EMISSAO, r.DATA_PARA_TRANSFERENCIA),
        tipo: "NF DE SAÍDA",
        tipoRomaneio: r.NATUREZA_SAIDA ?? null,
        doc: [r.NF_SAIDA?.trim(), r.SERIE_NF?.trim()].filter(Boolean).join("/"),
        filialOrigem: r.FILIAL?.trim() ?? null,
        filialDestino: null,
        romaneio: r.NOME_CLIFOR?.trim() ?? null,
        qtde: -qtdeNf,
        // FATURAMENTO_PROD só tem F1..F9, que não cobrem a grade inteira do Linx
        // (até 48 posições) — então o detalhe por tamanho fica "—" em vez de fingir
        // que caiu tudo no primeiro, mesma decisão do ajuste manual.
        qtdeGrade: -qtdeNf,
        qtdePorTamanho: null,
        valor: -(r.PRECO ?? 0) * qtdeNf,
        preco: r.PRECO ?? 0,
        obs: null,
        atualizouEstoque: true,
        statusTransito: null,
        responsavel: null,
      });
    }
  } catch (e) {
    erros.push(`NF DE SAÍDA: ${(e as Error).message}`);
  }

  // ── 5. LOJA SAIDAS (romaneios de saída via loja) ──
  try {
    const rows = await query<{
      EMISSAO: Date;
      FILIAL: string;
      FILIAL_DESTINO: string | null;
      ROMANEIO_PRODUTO: string;
      TIPO_ENTRADA_SAIDA: string | null;
      DESC_TIPO: string | null;
      QTDE_SAIDA: number;
      EN1: number;
      OBS: string | null;
      RESPONSAVEL: string | null;
      MOMENTO: Date | null;
    }>(`
      SELECT
        ls.EMISSAO,
        ls.DATA_PARA_TRANSFERENCIA AS MOMENTO,
        ls.FILIAL,
        ls.FILIAL_DESTINO,
        NULLIF(LTRIM(RTRIM(CAST(ls.RESPONSAVEL AS VARCHAR(50)))), '') AS RESPONSAVEL,
        ls.ROMANEIO_PRODUTO,
        ls.TIPO_ENTRADA_SAIDA,
        t.DESC_TIPO_ENTRADA_SAIDA AS DESC_TIPO,
        lsp.QTDE_SAIDA,
        lsp.EN1${gradeColsSql("lsp", "EN", tamanhos)},
        CAST(ls.OBS AS varchar(500)) AS OBS
      FROM LOJA_SAIDAS ls WITH (NOLOCK)
      JOIN LOJA_SAIDAS_PRODUTO lsp WITH (NOLOCK)
        ON ls.FILIAL = lsp.FILIAL AND ls.ROMANEIO_PRODUTO = lsp.ROMANEIO_PRODUTO
      LEFT JOIN LOJA_TIPOS_ENTRADA_SAIDA t WITH (NOLOCK)
        ON t.TIPO_ENTRADA_SAIDA = ls.TIPO_ENTRADA_SAIDA
      WHERE lsp.PRODUTO = '${produtoSql}'
        AND lsp.COR_PRODUTO = '${corSql}'
        ${filialFilterLs}
      ORDER BY ls.EMISSAO
    `);
    for (const r of rows) {
      linhas.push({
        emissao: r.EMISSAO ? new Date(r.EMISSAO).toISOString() : "",
        momento: momentoNoDia(r.EMISSAO, r.MOMENTO),
        tipo: resolveLinxTipoMovimento("S", r.DESC_TIPO, r.TIPO_ENTRADA_SAIDA, r.ROMANEIO_PRODUTO),
        tipoRomaneio: r.DESC_TIPO ?? r.TIPO_ENTRADA_SAIDA ?? null,
        doc: r.ROMANEIO_PRODUTO?.trim() ?? "",
        filialOrigem: r.FILIAL?.trim() ?? null,
        filialDestino: r.FILIAL_DESTINO?.trim() ?? null,
        romaneio: null,
        qtde: -(r.QTDE_SAIDA ?? 0),
        qtdeGrade: -(r.EN1 ?? 0),
        qtdePorTamanho: readGradeCols(r as unknown as Record<string, unknown>, tamanhos, -1),
        valor: 0,
        preco: 0,
        obs: r.OBS?.trim() ?? null,
        atualizouEstoque: true,
        statusTransito: null,
        responsavel: r.RESPONSAVEL?.trim() ?? null,
      });
    }
  } catch (e) {
    erros.push(`LOJA SAIDAS: ${(e as Error).message}`);
  }

  // ── 6. CONTAGEM / AJUSTE (ESTOQUE_PROD_CONTAGEM + ESTOQUE_PROD_CTG_AJUSTE) ──
  // Esses registros são ajustes gerados pelo módulo de contagem de estoque do Linx.
  // O "Documento" é NOME_CONTAGEM e o "Romaneio/Pedido" é RESPONSAVEL.
  try {
    const filialFilterCtg = filialNome ? `AND ${filialEqualsSql("c.FILIAL", filialNome)}` : "";
    const rows = await query<{
      EMISSAO: Date;
      FILIAL: string;
      NOME_CONTAGEM: string;
      RESPONSAVEL: string | null;
      TIPO: string | null;
      QTDE_AJUSTE: number;
      A1: number;
      MOMENTO_ITEM: Date | null;
      MOMENTO_CONTAGEM: Date | null;
    }>(`
      SELECT
        c.EMISSAO,
        a.DATA_PARA_TRANSFERENCIA AS MOMENTO_ITEM,
        c.DATA_PARA_TRANSFERENCIA AS MOMENTO_CONTAGEM,
        c.FILIAL,
        c.NOME_CONTAGEM,
        c.RESPONSAVEL,
        c.TIPO,
        a.QTDE_AJUSTE,
        a.A1${gradeColsSql("a", "A", tamanhos)}
      FROM ESTOQUE_PROD_CONTAGEM c WITH (NOLOCK)
      JOIN ESTOQUE_PROD_CTG_AJUSTE a WITH (NOLOCK)
        ON c.NOME_CONTAGEM = a.NOME_CONTAGEM
      WHERE RTRIM(LTRIM(CAST(a.PRODUTO AS VARCHAR(50)))) = '${produtoSql}'
        AND RTRIM(LTRIM(ISNULL(CAST(a.COR_PRODUTO AS VARCHAR(20)), ''))) = '${corSql}'
        AND c.ESTOQUE_AJUSTADO = 1
        ${filialFilterCtg}
      ORDER BY c.EMISSAO
    `);
    for (const r of rows) {
      linhas.push({
        emissao: r.EMISSAO ? new Date(r.EMISSAO).toISOString() : "",
        // Hora em que o ajuste foi gravado (o trigger move o estoque nesse instante).
        momento: momentoNoDia(r.EMISSAO, r.MOMENTO_ITEM, r.MOMENTO_CONTAGEM),
        tipo: "AJUSTE",
        tipoRomaneio: r.TIPO?.trim() ?? null,
        doc: r.NOME_CONTAGEM?.trim() ?? "",
        filialOrigem: r.FILIAL?.trim() ?? null,
        filialDestino: null,
        romaneio: r.RESPONSAVEL?.trim() ?? null,
        qtde: r.QTDE_AJUSTE ?? 0,
        qtdeGrade: r.A1 ?? 0,
        qtdePorTamanho: readGradeCols(r as unknown as Record<string, unknown>, tamanhos, 1),
        valor: 0,
        preco: 0,
        obs: null,
        atualizouEstoque: true,
        statusTransito: null,
        responsavel: r.RESPONSAVEL?.trim() ?? null,
      });
    }
  } catch (e) {
    erros.push(`CONTAGEM/AJUSTE: ${(e as Error).message}`);
  }

  // ── 7. AJUSTES MANUAIS (NERD_AJUSTE_HISTORICO) ──
  try {
    const filialFilterNerd = filialNome ? `AND ${filialEqualsSql("FILIAL", filialNome)}` : "";
    const ajustesNerd = await query<{
      ID: number;
      DATA_AJUSTE: Date;
      FILIAL: string;
      PRODUTO: string;
      COR_PRODUTO: string;
      QTDE_AJUSTE: number;
      ROMANEIO_REF: string | null;
      TIPO_AJUSTE: string | null;
      RESPONSAVEL: string | null;
      OBS: string | null;
    }>(`
      SELECT * FROM NERD_AJUSTE_HISTORICO WITH (NOLOCK)
      WHERE PRODUTO = '${produtoSql}'
        AND COR_PRODUTO = '${corSql}'
        ${filialFilterNerd}
      ORDER BY DATA_AJUSTE
    `);
    for (const r of ajustesNerd) {
      linhas.push({
        emissao: r.DATA_AJUSTE ? new Date(r.DATA_AJUSTE).toISOString() : "",
        momento: momentoNoDia(r.DATA_AJUSTE, r.DATA_AJUSTE),
        tipo: "AJUSTE",
        tipoRomaneio: r.TIPO_AJUSTE ?? null,
        doc: r.ROMANEIO_REF ?? "AJUSTE",
        filialOrigem: r.QTDE_AJUSTE < 0 ? r.FILIAL?.trim() ?? null : null,
        filialDestino: r.QTDE_AJUSTE >= 0 ? r.FILIAL?.trim() ?? null : null,
        romaneio: r.OBS?.trim() ?? r.RESPONSAVEL?.trim() ?? null,
        qtde: r.QTDE_AJUSTE,
        qtdeGrade: r.QTDE_AJUSTE,
        // Ajuste manual do dashboard não guarda posição de grade — fica "—" por tamanho
        // em vez de fingir que caiu tudo no 1º, que é o que criava grade zerada falsa.
        qtdePorTamanho: null,
        valor: 0,
        preco: 0,
        obs: r.OBS?.trim() ?? null,
        atualizouEstoque: true,
        statusTransito: null,
        responsavel: r.RESPONSAVEL?.trim() ?? null,
      });
    }
  } catch (e) {
    erros.push(`AJUSTE MANUAL: ${(e as Error).message}`);
  }

  // Ordenar por data e, dentro do dia, pela hora real. Movimento sem hora fica no
  // começo do dia (meia-noite da emissão); empate mantém a ordem das fontes.
  linhas.sort((a, b) => (a.momento ?? a.emissao).localeCompare(b.momento ?? b.emissao));

  const response: ExtratoResponse = {
    produto,
    descProduto,
    cor,
    descCor,
    codigoBarra: resolved?.codigoBarra ?? corOption?.codigoBarra ?? null,
    grade,
    filial: filialNome || "TODAS",
    estoqueAtual,
    linha: linhaClassif,
    subgrupo,
    grupo,
    tipoProduto,
    colecao,
    descColecao,
    tamanhos,
    estoquePorTamanho,
    coresDisponiveis,
    filiaisDisponiveis,
    linhas,
    erros,
  };

  return NextResponse.json(response);
}
