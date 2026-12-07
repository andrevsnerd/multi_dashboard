import sql from 'mssql';
import { withRequest } from '@/lib/db/connection';
import { type CompanyKey, type CompanyConfig, buildEcommerceFaturamentoFilialSql } from '@/lib/config/company';
import { resolveCompanyLive } from '@/lib/server/company-live';
import { shiftRangeByMonths, type NormalizedRange } from '@/lib/utils/date';
import {
  buildProdutoAgrupadoCorLookupKey,
  type ProdutoAgrupadoCorLookup,
  type ProdutoAgrupadoMember,
} from '@/lib/utils/produtos-agrupados';
import { corSemColisaoSql } from '@/lib/server/cor-colisoes';

export interface PerformanceCategoryRow {
  filial: string;
  categoria: string;
  vendas: number;
  qtde: number;
}

export interface PerformanceDataResult {
  current: PerformanceCategoryRow[];
  previous: PerformanceCategoryRow[];
}

/** Filiais que não fazem venda ao público (depósito/matriz) por empresa */
const MATRIZ_FILIAIS: Record<string, string[]> = {
  scarfme: ['SCARF ME - MATRIZ'],
  nerd: ['NERD'],
};

function normalizeFilialFilterValue(value: string): string {
  return value
    .trim()
    .replace(/\u00A0/g, ' ')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .toUpperCase();
}

function buildNormalizedFilialSqlExpr(column: string): string {
  return `
    UPPER(
      REPLACE(
        REPLACE(
          REPLACE(
            REPLACE(
              REPLACE(
                REPLACE(LTRIM(RTRIM(ISNULL(${column}, ''))), NCHAR(0x00A0), ' '),
                CHAR(9), ' '
              ),
              NCHAR(0x2010), '-'
            ),
            NCHAR(0x2011), '-'
          ),
          NCHAR(0x2013), '-'
        ),
        '  ', ' '
      )
    )
  `;
}

type PerfDbRequest = Parameters<Parameters<typeof withRequest>[0]>[0];

/**
 * Escopo do FATURAMENTO de e-commerce com PAPEL POR PERÍODO (ex.: MSC foi e-commerce até
 * 19/11/2026 e hoje é Higienópolis). As funções daqui recebem do chamador a lista de pernas
 * de e-commerce do recorte (`ecommerceFilialNames`, papel ATUAL). Quando essa lista traz o
 * e-commerce (alguma perna atual ou histórica), as pernas históricas entram também, só com
 * `EMISSAO < corte`. Lista vazia = o chamador não quer e-commerce → nada muda.
 *
 * - `clause(request, prefix)`: filtro pronto (sem AND na frente) ou '' se não sobrar filial.
 * - `relabel(filial)`: linha de FATURAMENTO de perna histórica volta rotulada como a 1ª perna
 *   de e-commerce do recorte — assim quem agrupa por filial soma em E-COMMERCE, não na loja
 *   física que a filial virou (e não mistura com o LOJA_VENDA dela).
 */
function buildEcomFaturamentoScope(
  company: CompanyConfig | null,
  ecommerceFilialNames: string[]
): {
  clause: (request: PerfDbRequest, prefix: string) => string;
  relabel: (filial: string) => string;
} {
  const historySet = new Set((company?.ecommerceHistory ?? []).map((h) => h.filial.trim()));
  const currentSet = new Set((company?.ecommerceFilials ?? []).map((f) => f.trim()));
  const names = ecommerceFilialNames.map((f) => f.trim()).filter(Boolean);
  const current = names.filter((n) => !historySet.has(n));
  const includeHistory = names.some((n) => currentSet.has(n) || historySet.has(n));
  const label = current[0] ?? company?.ecommerceFilials?.[0] ?? null;

  return {
    clause: (request, prefix) => {
      if (names.length === 0) return '';
      return buildEcommerceFaturamentoFilialSql(company, {
        filialColumn: 'f.FILIAL',
        dateColumn: 'f.EMISSAO',
        current,
        includeHistory,
        bind: (value, index) => {
          request.input(`${prefix}${index}`, sql.VarChar, value);
          return `@${prefix}${index}`;
        },
      });
    },
    relabel: (filial) => {
      const name = filial.trim();
      return historySet.has(name) && label ? label : name;
    },
  };
}

export async function fetchPerformanceData(
  companyKey: CompanyKey,
  range: NormalizedRange,
  comparisonMode: 'month' | 'year' = 'month',
  options?: { linhas?: string[] | null }
): Promise<PerformanceDataResult> {
  const company = await resolveCompanyLive(companyKey);
  if (!company) return { current: [], previous: [] };

  // Filtro de linha (NERD: ex. ELETRONICOS) — mantém Curva ABC alinhada com Dashboard/Produtos por Venda.
  const linhaList = (companyKey === 'nerd' && options?.linhas)
    ? options.linhas.map(l => l.trim().toUpperCase()).filter(Boolean)
    : [];

  const matrizFiliais = new Set(MATRIZ_FILIAIS[companyKey] ?? []);
  const ecommerceFilials = company.ecommerceFilials ?? [];
  const ecommerceSet = new Set(ecommerceFilials);

  // Filiais POS: excluir matriz e ecommerce (ecommerce usa tabela diferente)
  const posFiliais = company.filialFilters.sales.filter(
    f => !matrizFiliais.has(f) && !ecommerceSet.has(f)
  );

  // Range deve vir normalizado para UTC: start no início do dia e end exclusivo (início do próximo dia)
  const startCurrent = range.start;
  const endCurrent = range.end;

  const previousRange = shiftRangeByMonths(range, comparisonMode === 'year' ? -12 : -1);
  const startPrevious = previousRange.start;
  const endPrevious = previousRange.end;

  // Categoria via tabela PRODUTOS (p) — LOJA_VENDA_PRODUTO não possui GRUPO_PRODUTO/LINHA
  const categoriaExpr = companyKey === 'nerd'
    ? `UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, ''))))`
    : `UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, ''))))`;

  // Sem filtro de exclusão de categoria: todas as linhas/grupos contribuem para o total real de vendas.
  // Produtos com categoria vazia são incluídos na soma mas não aparecem como coluna (filtrado na API).

  /**
   * Query POS com mesmo cálculo da dashboard:
   * - LOJA_VENDA_PRODUTO para vendas brutas
   * - LOJA_VENDA_TROCA para deduções de troca (mesmo ticket + produto)
   * - TrocasPuras para devoluções puras (ticket sem linha correspondente em LOJA_VENDA_PRODUTO)
   * VALOR_LIQUIDO_CALC = (PRECO_LIQUIDO × QTDE) − DESCONTO_VENDA − VALOR_TROCA
   */
  const runPosQuery = (start: Date, end: Date, prefix: string): Promise<PerformanceCategoryRow[]> => {
    if (posFiliais.length === 0) return Promise.resolve([]);
    return withRequest(async (request) => {
      request.input(`${prefix}start`, sql.DateTime, start);
      request.input(`${prefix}end`, sql.DateTime, end);

      posFiliais.forEach((filial, i) => {
        request.input(`${prefix}f${i}`, sql.VarChar, filial);
      });
      const filialPlaceholders = posFiliais.map((_, i) => `@${prefix}f${i}`).join(', ');

      let linhaClause = '';
      if (linhaList.length > 0) {
        if (linhaList.length === 1) {
          request.input(`${prefix}linha`, sql.VarChar, linhaList[0]);
          linhaClause = `AND UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, '')))) = @${prefix}linha`;
        } else {
          linhaList.forEach((l, i) => request.input(`${prefix}linha${i}`, sql.VarChar, l));
          const linhaPlaceholders = linhaList.map((_, i) => `@${prefix}linha${i}`).join(', ');
          linhaClause = `AND UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, '')))) IN (${linhaPlaceholders})`;
        }
      }

      const query = `
        WITH vendas_base AS (
          SELECT
            vp.TICKET,
            vp.CODIGO_FILIAL,
            vp.PRODUTO,
            vp.COR_PRODUTO,
            vp.TAMANHO,
            vp.QTDE,
            vp.PRECO_LIQUIDO,
            f.FILIAL,
            ${categoriaExpr} AS CATEGORIA,
            CAST((vp.QTDE * vp.PRECO_LIQUIDO * ISNULL(vp.FATOR_DESCONTO_VENDA, 0)) AS DECIMAL(38,6)) AS DESCONTO_VENDA
          FROM LOJA_VENDA_PRODUTO vp WITH (NOLOCK)
          INNER JOIN LOJA_VENDA v WITH (NOLOCK)
            ON v.CODIGO_FILIAL = vp.CODIGO_FILIAL AND v.TICKET = vp.TICKET
          LEFT JOIN FILIAIS f WITH (NOLOCK)
            ON f.COD_FILIAL = vp.CODIGO_FILIAL
          LEFT JOIN PRODUTOS p WITH (NOLOCK)
            ON p.PRODUTO = vp.PRODUTO
          WHERE vp.DATA_VENDA >= @${prefix}start
            AND vp.DATA_VENDA < @${prefix}end
            AND ISNULL(vp.QTDE_CANCELADA, 0) = 0
            AND f.FILIAL IN (${filialPlaceholders})
            ${linhaClause}
        ),
        trocas_item AS (
          SELECT
            vt.TICKET,
            vt.CODIGO_FILIAL,
            vt.PRODUTO,
            vt.COR_PRODUTO,
            vt.TAMANHO,
            SUM(vt.QTDE) AS QTDE_TROCA,
            CAST(SUM(vt.PRECO_LIQUIDO * vt.QTDE) AS DECIMAL(38,6)) AS VALOR_TROCA
          FROM LOJA_VENDA_TROCA vt WITH (NOLOCK)
          INNER JOIN LOJA_VENDA v WITH (NOLOCK)
            ON v.CODIGO_FILIAL = vt.CODIGO_FILIAL AND v.TICKET = vt.TICKET
          WHERE vt.QTDE_CANCELADA = 0
            AND v.DATA_VENDA >= @${prefix}start AND v.DATA_VENDA < @${prefix}end
          GROUP BY vt.TICKET, vt.CODIGO_FILIAL, vt.PRODUTO, vt.COR_PRODUTO, vt.TAMANHO
        ),
        TrocasPuras AS (
          SELECT
            f.FILIAL,
            ${categoriaExpr} AS CATEGORIA,
            CAST((0 - vt.PRECO_LIQUIDO * vt.QTDE) AS DECIMAL(38,6)) AS VALOR_LIQUIDO_CALC,
            (0 - vt.QTDE) AS QTDE_LIQUIDA_CALC
          FROM LOJA_VENDA_TROCA vt WITH (NOLOCK)
          INNER JOIN LOJA_VENDA v WITH (NOLOCK)
            ON v.CODIGO_FILIAL = vt.CODIGO_FILIAL AND v.TICKET = vt.TICKET
          LEFT JOIN FILIAIS f WITH (NOLOCK)
            ON f.COD_FILIAL = vt.CODIGO_FILIAL
          LEFT JOIN PRODUTOS p WITH (NOLOCK)
            ON p.PRODUTO = vt.PRODUTO
          WHERE vt.QTDE_CANCELADA = 0
            AND v.DATA_VENDA >= @${prefix}start
            AND v.DATA_VENDA < @${prefix}end
            AND NOT EXISTS (
              SELECT 1 FROM LOJA_VENDA_PRODUTO vp2 WITH (NOLOCK)
              WHERE vp2.TICKET = vt.TICKET
                AND vp2.CODIGO_FILIAL = vt.CODIGO_FILIAL
                AND vp2.PRODUTO = vt.PRODUTO
                AND ISNULL(vp2.COR_PRODUTO, '') = ISNULL(vt.COR_PRODUTO, '')
                AND ISNULL(vp2.TAMANHO, 0) = ISNULL(vt.TAMANHO, 0)
                AND ISNULL(vp2.QTDE_CANCELADA, 0) = 0
            )
            AND f.FILIAL IN (${filialPlaceholders})
            ${linhaClause}
        ),
        VendasComNumero AS (
          SELECT
            vb.FILIAL,
            vb.CATEGORIA,
            vb.TICKET,
            vb.CODIGO_FILIAL,
            vb.PRODUTO,
            vb.COR_PRODUTO,
            vb.TAMANHO,
            vb.QTDE,
            vb.PRECO_LIQUIDO,
            vb.DESCONTO_VENDA,
            ROW_NUMBER() OVER (
              PARTITION BY vb.TICKET, vb.CODIGO_FILIAL, vb.PRODUTO, vb.COR_PRODUTO, vb.TAMANHO
              ORDER BY vb.TICKET, vb.CODIGO_FILIAL, vb.PRODUTO, vb.COR_PRODUTO, vb.TAMANHO
            ) AS RN
          FROM vendas_base vb
        ),
        MovimentoUnificado AS (
          SELECT
            vcn.FILIAL,
            vcn.CATEGORIA,
            CAST(
              CAST(vcn.PRECO_LIQUIDO * vcn.QTDE AS DECIMAL(38,6))
              - CAST(vcn.DESCONTO_VENDA AS DECIMAL(38,6))
              - CAST(CASE WHEN vcn.RN = 1 THEN ISNULL(ti.VALOR_TROCA, 0) ELSE 0 END AS DECIMAL(38,6))
            AS DECIMAL(38,6)) AS VALOR_LIQUIDO_CALC,
            (vcn.QTDE - CASE WHEN vcn.RN = 1 THEN ISNULL(ti.QTDE_TROCA, 0) ELSE 0 END) AS QTDE_LIQUIDA_CALC
          FROM VendasComNumero vcn
          LEFT JOIN trocas_item ti
            ON ti.TICKET = vcn.TICKET
            AND ti.CODIGO_FILIAL = vcn.CODIGO_FILIAL
            AND ti.PRODUTO = vcn.PRODUTO
            AND ISNULL(ti.COR_PRODUTO, '') = ISNULL(vcn.COR_PRODUTO, '')
            AND ISNULL(ti.TAMANHO, 0) = ISNULL(vcn.TAMANHO, 0)
          UNION ALL
          SELECT
            tp.FILIAL,
            tp.CATEGORIA,
            tp.VALOR_LIQUIDO_CALC,
            tp.QTDE_LIQUIDA_CALC
          FROM TrocasPuras tp
        )
        SELECT
          FILIAL,
          CATEGORIA,
          SUM(VALOR_LIQUIDO_CALC) AS VENDAS,
          SUM(QTDE_LIQUIDA_CALC) AS QTDE
        FROM MovimentoUnificado
        WHERE FILIAL IS NOT NULL AND CATEGORIA IS NOT NULL
        GROUP BY FILIAL, CATEGORIA
        ORDER BY FILIAL, VENDAS DESC
      `;

      const result = await request.query(query);
      return (result.recordset as Record<string, unknown>[]).map(row => ({
        filial: String(row.FILIAL ?? '').trim(),
        categoria: String(row.CATEGORIA ?? '').trim(),
        vendas: Number(row.VENDAS ?? 0),
        qtde: Number(row.QTDE ?? 0),
      })).filter(row => row.filial);
    });
  };

  // Query Ecommerce (FATURAMENTO + W_FATURAMENTO_PROD_02)
  // Papel por período: pernas atuais + históricas (ex.: MSC até 19/11/2026) com corte de EMISSAO.
  const ecomScope = buildEcomFaturamentoScope(company, ecommerceFilials);
  const runEcommerceQuery = (start: Date, end: Date, prefix: string): Promise<PerformanceCategoryRow[]> => {
    if (ecommerceFilials.length === 0) return Promise.resolve([]);
    return withRequest(async (request) => {
      request.input(`${prefix}ecomStart`, sql.DateTime, start);
      request.input(`${prefix}ecomEnd`, sql.DateTime, end);

      const ecomFilialClause = ecomScope.clause(request, `${prefix}ecomF`);
      if (!ecomFilialClause) return [];

      const query = `
        SELECT
          f.FILIAL,
          ${categoriaExpr} AS CATEGORIA,
          SUM(ISNULL(fp.VALOR_LIQUIDO, 0)) AS VENDAS,
          SUM(CASE WHEN fp.QTDE > 0 THEN fp.QTDE ELSE 0 END) AS QTDE
        FROM FATURAMENTO f WITH (NOLOCK)
        JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
          ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
        LEFT JOIN PRODUTOS p WITH (NOLOCK)
          ON p.PRODUTO = fp.PRODUTO
        WHERE CAST(f.EMISSAO AS DATE) >= CAST(@${prefix}ecomStart AS DATE)
          AND CAST(f.EMISSAO AS DATE) < CAST(@${prefix}ecomEnd AS DATE)
          AND f.NOTA_CANCELADA = 0
          AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
          AND fp.QTDE > 0
          AND ${ecomFilialClause}
        GROUP BY f.FILIAL, ${categoriaExpr}
        ORDER BY f.FILIAL, VENDAS DESC
      `;

      const result = await request.query(query);
      // Perna histórica soma no E-COMMERCE (não na loja física que ela virou); como o
      // rótulo pode coincidir com o de outra perna, junta (filial, categoria) de novo.
      const merged = new Map<string, PerformanceCategoryRow>();
      for (const row of result.recordset as Record<string, unknown>[]) {
        const filial = ecomScope.relabel(String(row.FILIAL ?? ''));
        if (!filial) continue;
        const categoria = String(row.CATEGORIA ?? '').trim();
        const key = `${filial}||${categoria}`;
        const existing = merged.get(key);
        if (existing) {
          existing.vendas += Number(row.VENDAS ?? 0);
          existing.qtde += Number(row.QTDE ?? 0);
        } else {
          merged.set(key, { filial, categoria, vendas: Number(row.VENDAS ?? 0), qtde: Number(row.QTDE ?? 0) });
        }
      }
      return Array.from(merged.values());
    });
  };

  const [posCurrent, posPrevious, ecomCurrent, ecomPrevious] = await Promise.all([
    runPosQuery(startCurrent, endCurrent, 'cur'),
    runPosQuery(startPrevious, endPrevious, 'prev'),
    runEcommerceQuery(startCurrent, endCurrent, 'cur'),
    runEcommerceQuery(startPrevious, endPrevious, 'prev'),
  ]);

  return {
    current: [...posCurrent, ...ecomCurrent],
    previous: [...posPrevious, ...ecomPrevious],
  };
}

export interface FilialProdutoSalesRow {
  produto: string;
  descricao: string;
  /** GRUPO_PRODUTO na NERD, LINHA na Scarf Me (a "categoria" das telas). */
  categoria: string;
  /** GRUPO_PRODUTO cru — existe nas duas empresas, ao contrario de `categoria`. */
  grupo?: string;
  subgrupo?: string;
  linha?: string;
  tipoProduto?: string;
  colecao?: string;
  descColecao?: string;
  grade: string;
  /** Código de cor (COR_PRODUTO) quando agrupado por cor */
  cor?: string;
  corDescricao?: string;
  /** Nome CRU da filial no ERP — só vem com `groupByFilial`. */
  filial?: string;
  /** Posição 1-based do tamanho na grade (rótulo em PRODUTOS_TAMANHOS) — só com `groupByTamanho`. */
  tamanho?: number;
  codigoBarra?: string;
  vendas: number;
  qtde: number;
  custo: number;
  /**
   * CMV do período (custo da mercadoria vendida), ADITIVO: Σ QTDE × custo GRAVADO na venda
   * (LOJA_VENDA_PRODUTO.CUSTO), com as trocas abatendo pelo custo gravado na troca
   * (LOJA_VENDA_TROCA.CUSTO); no e-commerce, Σ QTDE × CUSTO_NA_DATA da NF. Não altera
   * vendas/qtde — é só mais uma soma sobre as mesmas linhas da regra validada.
   */
  cmv?: number;
  vendasPrevious: number;
  isGroupedProduct?: boolean;
  groupId?: string | null;
  groupedMembers?: ProdutoAgrupadoMember[];
}

export interface FilialProdutoVendedorSalesRow {
  vendedor: string;
  produto: string;
  descricao: string;
  categoria: string;
  grade: string;
  vendas: number;
  qtde: number;
  vendasPrevious: number;
}

function filialProdutoMergeKey(
  r: FilialProdutoSalesRow,
  groupByCor: boolean,
  groupByFilial = false,
  groupByTamanho = false
): string {
  const cor = groupByCor ? (r.cor ?? '').trim() : '';
  const filial = groupByFilial ? (r.filial ?? '').trim() : '';
  const tamanho = groupByTamanho ? `||${r.tamanho ?? 0}` : '';
  return `${r.produto}||${r.categoria}||${r.grade}||${cor}||${filial}${tamanho}`;
}

export async function fetchFilialProdutoSales(
  companyKey: CompanyKey,
  posFilialNames: string[],
  ecommerceFilialNames: string[],
  range: NormalizedRange,
  comparisonMode: 'month' | 'year' = 'month',
  options?: {
    groupByCor?: boolean;
    /**
     * Quebra o resultado também por FILIAL (nome cru do ERP), sem mudar nada da conta: a
     * mesma CTE validada, só com uma coluna a mais no GROUP BY. É o que dá o "onde vendeu"
     * do tooltip da Projeção Compra. Multiplica o número de linhas pelo número de lojas,
     * então só se liga quando o detalhe vai mesmo ser usado.
     */
    groupByFilial?: boolean;
    /**
     * Quebra também por TAMANHO (posição 1-based da grade), sem mudar a conta: na loja é a
     * coluna TAMANHO que a CTE validada já carrega (venda, troca de item e troca pura); no
     * e-commerce a NF guarda a quantidade por posição em F1..F48 (soma = QTDE, conferido) e o
     * VALOR_LIQUIDO da linha é repartido na proporção dessas quantidades.
     */
    groupByTamanho?: boolean;
    limit?: number;
    linhas?: string[] | null;
    /** Restringe a consulta a uma lista de produtos (scoping da mesma query validada, não nova lógica). */
    produtoIds?: string[] | null;
    /**
     * Busca livre por NOME do produto (`DESC_PRODUTO LIKE '%termo%'`, mínimo 2 caracteres) —
     * a mesma régua do Gerador de Relatórios, para quem digita "bandana" e quer todos os
     * itens com esse nome sem escolher um a um. ADITIVO a `produtoIds` e às dimensões.
     */
    produtoSearchTerm?: string | null;
    /** Quando false, não busca o período anterior (vendasPrevious = 0) — economiza metade das queries. */
    includePrevious?: boolean;
    /**
     * Recortes por dimensão do cadastro (aditivos, na MESMA query validada). Usados pela
     * Projeção Compra, que projeta o giro de um grupo/subgrupo/coleção/grade/cor inteiro sem
     * precisar enumerar milhares de códigos de produto num `WHERE PRODUTO IN (...)`.
     *
     * `dimensoes.linhas` é um filtro comum (vale para qualquer empresa) — não confundir com a
     * opção `linhas` de cima, que é o escopo de LINHA da NERD e só se aplica a ela.
     * `dimensoes.cores` casa pela DESCRIÇÃO da cor e só funciona com `groupByCor`.
     */
    dimensoes?: {
      grupos?: string[] | null;
      linhas?: string[] | null;
      subgrupos?: string[] | null;
      grades?: string[] | null;
      colecoes?: string[] | null;
      cores?: string[] | null;
      tipos?: string[] | null;
    } | null;
  },
): Promise<FilialProdutoSalesRow[]> {
  const groupByCor = options?.groupByCor === true;
  const groupByFilial = options?.groupByFilial === true;
  const groupByTamanho = options?.groupByTamanho === true;
  const includePrevious = options?.includePrevious !== false;
  const produtoIdList = (options?.produtoIds ?? [])
    .map((p) => (p ?? '').trim())
    .filter(Boolean);
  // Busca por nome: vira um IN sobre PRODUTOS em vez de enumerar códigos, então um termo
  // que casa milhares de itens não estoura o teto de parâmetros do SQL Server.
  const produtoSearchTerm = (options?.produtoSearchTerm ?? '').trim();
  const usaBuscaProduto = produtoSearchTerm.length >= 2;
  const linhaList = (companyKey === 'nerd' && options?.linhas)
    ? options.linhas.map(l => l.trim().toUpperCase()).filter(Boolean)
    : [];
  const start = range.start;
  const end = range.end;
  const prev = shiftRangeByMonths(range, comparisonMode === 'year' ? -12 : -1);
  const startPrev = prev.start;
  const endPrev = prev.end;

  // Papel por período: com e-commerce no recorte, as pernas históricas (ex.: MSC até
  // 19/11/2026) entram no FATURAMENTO com corte de EMISSAO.
  const ecomScope = buildEcomFaturamentoScope(
    ecommerceFilialNames.length > 0 ? await resolveCompanyLive(companyKey) : null,
    ecommerceFilialNames
  );

  const categoriaExpr = companyKey === 'nerd'
    ? `UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, ''))))`
    : `UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, ''))))`;
  const gradeExpr = companyKey === 'scarfme'
    ? `UPPER(LTRIM(RTRIM(ISNULL(p.GRADE, ''))))`
    : `''`;
  // SQL Server rejects GROUP BY on a literal constant — only include gradeExpr if it references a column
  const gradeGroupBy = gradeExpr === `''` ? '' : `, ${gradeExpr}`;

  // ── Recortes por dimensão do cadastro (categoria/subgrupo/coleção/grade) ──────────
  // Filtram na tabela PRODUTOS (p), que as duas queries (POS e e-commerce) já juntam
  // para trazer os metadados. Nada da lógica de venda muda: é só um AND a mais.
  type DbRequest = Parameters<Parameters<typeof withRequest>[0]>[0];
  const dimFilters = (() => {
    const dim = options?.dimensoes;
    const clean = (values?: string[] | null) =>
      Array.from(new Set((values ?? []).map((v) => (v ?? '').trim().toUpperCase()).filter(Boolean)));
    const entries = [
      { name: 'DimGrp', expr: `UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, ''))))`, values: clean(dim?.grupos) },
      { name: 'DimLin', expr: `UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, ''))))`, values: clean(dim?.linhas) },
      {
        name: 'DimSub',
        expr: `UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, ''))))`,
        values: clean(dim?.subgrupos),
      },
      {
        name: 'DimGra',
        expr: `UPPER(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, p.GRADE), ''))))`,
        values: clean(dim?.grades),
      },
      { name: 'DimCol', expr: `UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, ''))))`, values: clean(dim?.colecoes) },
      { name: 'DimTip', expr: `UPPER(LTRIM(RTRIM(ISNULL(p.TIPO_PRODUTO, ''))))`, values: clean(dim?.tipos) },
      // Cor entra pela descrição (é o que o usuário escolhe); o join cor_ref só existe por cor.
      {
        name: 'DimCor',
        expr: `UPPER(LTRIM(RTRIM(ISNULL(cor_ref.DESC_COR, ''))))`,
        values: groupByCor ? clean(dim?.cores) : [],
      },
    ];
    return entries.filter((entry) => entry.values.length > 0);
  })();
  const buildDimClauses = (request: DbRequest, prefix: string): string =>
    dimFilters
      .map(({ name, expr, values }) => {
        values.forEach((v, i) => request.input(`${prefix}${name}${i}`, sql.VarChar, v));
        const placeholders = values.map((_, i) => `@${prefix}${name}${i}`).join(', ');
        return `AND ${expr} IN (${placeholders})`;
      })
      .join('\n          ');

  const requestedLimitRaw = Number(options?.limit ?? NaN);
  const requestedLimit = Number.isFinite(requestedLimitRaw)
    ? Math.floor(requestedLimitRaw)
    : null;
  const topN = requestedLimit != null && requestedLimit > 0
    ? requestedLimit
    : groupByCor ? 2000 : 500;
  const topClause = requestedLimit === 0 ? '' : `TOP ${topN}`;

  type RawRow = {
    PRODUTO: string;
    DESCRICAO: string;
    CATEGORIA: string;
    GRUPO?: string;
    SUBGRUPO?: string;
    LINHA?: string;
    TIPO_PRODUTO?: string;
    COLECAO?: string;
    GRADE: string;
    CODIGO_BARRA?: string;
    COR_PRODUTO?: string;
    COR_DESCRICAO?: string;
    FILIAL?: string;
    TAMANHO?: number;
    CUSTO_UNIT: number;
    QTDE: number;
    VENDAS: number;
    CMV?: number;
  };

  const mapRow = (r: RawRow): FilialProdutoSalesRow => {
    const base: FilialProdutoSalesRow = {
      produto: r.PRODUTO?.trim() ?? '',
      descricao: r.DESCRICAO?.trim() ?? '',
      categoria: r.CATEGORIA?.trim() ?? '',
      grupo: r.GRUPO?.trim() ?? '',
      subgrupo: r.SUBGRUPO?.trim() ?? '',
      linha: r.LINHA?.trim() ?? '',
      tipoProduto: r.TIPO_PRODUTO?.trim() ?? '',
      colecao: r.COLECAO?.trim() ?? '',
      grade: r.GRADE?.trim() ?? '',
      codigoBarra: r.CODIGO_BARRA?.trim() ?? '',
      custo: Number(r.CUSTO_UNIT ?? 0),
      vendas: Number(r.VENDAS ?? 0),
      qtde: Number(r.QTDE ?? 0),
      cmv: Number(r.CMV ?? 0),
      vendasPrevious: 0,
    };
    if (groupByCor) {
      base.cor = r.COR_PRODUTO?.trim() ?? '';
      base.corDescricao = r.COR_DESCRICAO?.trim() ?? '';
    }
    if (groupByFilial) base.filial = r.FILIAL?.trim() ?? '';
    if (groupByTamanho) base.tamanho = Number(r.TAMANHO ?? 0);
    return base;
  };

  const runPos = (s: Date, e: Date, prefix: string): Promise<FilialProdutoSalesRow[]> => {
    if (posFilialNames.length === 0) return Promise.resolve([]);
    return withRequest(async (request) => {
      request.input(`${prefix}Start`, sql.DateTime, s);
      request.input(`${prefix}End`, sql.DateTime, e);
      posFilialNames.forEach((f, i) => request.input(`${prefix}F${i}`, sql.VarChar, f));
      const placeholders = posFilialNames.map((_, i) => `@${prefix}F${i}`).join(', ');
      const corSelect = groupByCor
        ? `ISNULL(m.COR_PRODUTO, '') AS COR_PRODUTO,
          MAX(ISNULL(cor_ref.DESC_COR, '')) AS COR_DESCRICAO,`
        : '';
      const corJoin = groupByCor
        ? `LEFT JOIN (
            SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
            FROM PRODUTO_CORES WITH (NOLOCK)
            GROUP BY PRODUTO, COR_PRODUTO
          ) cor_ref ON RTRIM(LTRIM(cor_ref.PRODUTO)) = RTRIM(LTRIM(m.PRODUTO))
             AND (RTRIM(LTRIM(CAST(cor_ref.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(m.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, cor_ref.COR_PRODUTO) = TRY_CONVERT(INT, m.COR_PRODUTO) AND ${corSemColisaoSql(`cor_ref.PRODUTO`, `cor_ref.COR_PRODUTO`, `m.COR_PRODUTO`)}))`
        : '';
      const corGroupBy = groupByCor ? ', ISNULL(m.COR_PRODUTO, \'\')' : '';
      // Mesma CTE validada; a filial só entra como mais uma coluna do GROUP BY.
      const filialSelect = groupByFilial ? 'm.FILIAL AS FILIAL,' : '';
      const filialGroupBy = groupByFilial ? ', m.FILIAL' : '';
      const tamanhoSelect = groupByTamanho ? 'ISNULL(m.TAMANHO, 0) AS TAMANHO,' : '';
      const tamanhoGroupBy = groupByTamanho ? ', ISNULL(m.TAMANHO, 0)' : '';

      let linhaFinalClause = '';
      if (linhaList.length > 0) {
        if (linhaList.length === 1) {
          request.input(`${prefix}Linha`, sql.VarChar, linhaList[0]);
          linhaFinalClause = `AND UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, '')))) = @${prefix}Linha`;
        } else {
          linhaList.forEach((l, i) => request.input(`${prefix}Linha${i}`, sql.VarChar, l));
          const linhaPlaceholders = linhaList.map((_, i) => `@${prefix}Linha${i}`).join(', ');
          linhaFinalClause = `AND UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, '')))) IN (${linhaPlaceholders})`;
        }
      }
      // Scoping opcional por produto — restringe a MESMA query validada a uma lista de itens.
      let produtoVpClause = '';
      let produtoVtClause = '';
      if (produtoIdList.length > 0) {
        produtoIdList.forEach((prod, i) => request.input(`${prefix}Prod${i}`, sql.VarChar, prod));
        const prodPlaceholders = produtoIdList.map((_, i) => `@${prefix}Prod${i}`).join(', ');
        produtoVpClause = `AND vp.PRODUTO IN (${prodPlaceholders})`;
        produtoVtClause = `AND vt.PRODUTO IN (${prodPlaceholders})`;
      }
      if (usaBuscaProduto) {
        request.input(`${prefix}Busca`, sql.VarChar, `%${produtoSearchTerm}%`);
        const emProdutos = `IN (SELECT ps.PRODUTO FROM PRODUTOS ps WITH (NOLOCK) WHERE ps.DESC_PRODUTO LIKE @${prefix}Busca)`;
        produtoVpClause += `\n            AND vp.PRODUTO ${emProdutos}`;
        produtoVtClause += `\n            AND vt.PRODUTO ${emProdutos}`;
      }
      const dimFinalClauses = buildDimClauses(request, prefix);
      const query = `
        WITH vendas_base AS (
          SELECT
            vp.TICKET,
            vp.CODIGO_FILIAL,
            vp.PRODUTO,
            ISNULL(vp.COR_PRODUTO, '') AS COR_PRODUTO,
            vp.TAMANHO,
            vp.QTDE,
            vp.PRECO_LIQUIDO,
            CAST((vp.QTDE * vp.PRECO_LIQUIDO * ISNULL(vp.FATOR_DESCONTO_VENDA, 0)) AS DECIMAL(38,6)) AS DESCONTO_VENDA,
            CAST(ISNULL(vp.CUSTO, 0) AS DECIMAL(38,6)) AS CUSTO,
            f.FILIAL
          FROM LOJA_VENDA_PRODUTO vp WITH (NOLOCK)
          INNER JOIN LOJA_VENDA v WITH (NOLOCK)
            ON v.CODIGO_FILIAL = vp.CODIGO_FILIAL AND v.TICKET = vp.TICKET
          LEFT JOIN FILIAIS f WITH (NOLOCK)
            ON f.COD_FILIAL = vp.CODIGO_FILIAL
          WHERE vp.DATA_VENDA >= @${prefix}Start
            AND vp.DATA_VENDA < @${prefix}End
            AND ISNULL(vp.QTDE_CANCELADA, 0) = 0
            AND f.FILIAL IN (${placeholders})
            ${produtoVpClause}
        ),
        trocas_item AS (
          SELECT
            vt.TICKET,
            vt.CODIGO_FILIAL,
            vt.PRODUTO,
            ISNULL(vt.COR_PRODUTO, '') AS COR_PRODUTO,
            vt.TAMANHO,
            SUM(vt.QTDE) AS QTDE_TROCA,
            CAST(SUM(vt.PRECO_LIQUIDO * vt.QTDE) AS DECIMAL(38,6)) AS VALOR_TROCA,
            CAST(SUM(ISNULL(vt.CUSTO, 0) * vt.QTDE) AS DECIMAL(38,6)) AS CUSTO_TROCA
          FROM LOJA_VENDA_TROCA vt WITH (NOLOCK)
          INNER JOIN LOJA_VENDA v WITH (NOLOCK)
            ON v.CODIGO_FILIAL = vt.CODIGO_FILIAL AND v.TICKET = vt.TICKET
          LEFT JOIN FILIAIS f WITH (NOLOCK)
            ON f.COD_FILIAL = vt.CODIGO_FILIAL
          WHERE vt.QTDE_CANCELADA = 0
            AND v.DATA_VENDA >= @${prefix}Start
            AND v.DATA_VENDA < @${prefix}End
            AND f.FILIAL IN (${placeholders})
            ${produtoVtClause}
          GROUP BY vt.TICKET, vt.CODIGO_FILIAL, vt.PRODUTO, ISNULL(vt.COR_PRODUTO, ''), vt.TAMANHO
        ),
        TrocasPuras AS (
          SELECT
            vt.PRODUTO,
            ISNULL(vt.COR_PRODUTO, '') AS COR_PRODUTO,
            f.FILIAL,
            vt.TAMANHO,
            CAST((0 - vt.PRECO_LIQUIDO * vt.QTDE) AS DECIMAL(38,6)) AS VALOR_LIQUIDO_CALC,
            (0 - vt.QTDE) AS QTDE_LIQUIDA_CALC,
            CAST((0 - ISNULL(vt.CUSTO, 0) * vt.QTDE) AS DECIMAL(38,6)) AS CMV_CALC
          FROM LOJA_VENDA_TROCA vt WITH (NOLOCK)
          INNER JOIN LOJA_VENDA v WITH (NOLOCK)
            ON v.CODIGO_FILIAL = vt.CODIGO_FILIAL AND v.TICKET = vt.TICKET
          LEFT JOIN FILIAIS f WITH (NOLOCK)
            ON f.COD_FILIAL = vt.CODIGO_FILIAL
          WHERE vt.QTDE_CANCELADA = 0
            AND v.DATA_VENDA >= @${prefix}Start
            AND v.DATA_VENDA < @${prefix}End
            AND f.FILIAL IN (${placeholders})
            ${produtoVtClause}
            AND NOT EXISTS (
              SELECT 1 FROM LOJA_VENDA_PRODUTO vp2 WITH (NOLOCK)
              WHERE vp2.TICKET = vt.TICKET
                AND vp2.CODIGO_FILIAL = vt.CODIGO_FILIAL
                AND vp2.PRODUTO = vt.PRODUTO
                AND ISNULL(vp2.COR_PRODUTO, '') = ISNULL(vt.COR_PRODUTO, '')
                AND ISNULL(vp2.TAMANHO, 0) = ISNULL(vt.TAMANHO, 0)
                AND ISNULL(vp2.QTDE_CANCELADA, 0) = 0
            )
        ),
        VendasComNumero AS (
          SELECT
            vb.FILIAL,
            vb.PRODUTO,
            vb.COR_PRODUTO,
            vb.TAMANHO,
            vb.QTDE,
            vb.PRECO_LIQUIDO,
            vb.DESCONTO_VENDA,
            vb.CUSTO,
            vb.TICKET,
            vb.CODIGO_FILIAL,
            ROW_NUMBER() OVER (
              PARTITION BY vb.TICKET, vb.CODIGO_FILIAL, vb.PRODUTO, vb.COR_PRODUTO, vb.TAMANHO
              ORDER BY vb.TICKET, vb.CODIGO_FILIAL, vb.PRODUTO, vb.COR_PRODUTO, vb.TAMANHO
            ) AS RN
          FROM vendas_base vb
        ),
        movimentos AS (
          SELECT
            vcn.FILIAL,
            vcn.PRODUTO,
            vcn.COR_PRODUTO,
            vcn.TAMANHO,
            CAST(
              CAST(vcn.PRECO_LIQUIDO * vcn.QTDE AS DECIMAL(38,6))
              - CAST(vcn.DESCONTO_VENDA AS DECIMAL(38,6))
              - CAST(CASE WHEN vcn.RN = 1 THEN ISNULL(ti.VALOR_TROCA, 0) ELSE 0 END AS DECIMAL(38,6))
            AS DECIMAL(38,6)) AS VALOR_LIQUIDO_CALC,
            (vcn.QTDE - CASE WHEN vcn.RN = 1 THEN ISNULL(ti.QTDE_TROCA, 0) ELSE 0 END) AS QTDE_LIQUIDA_CALC,
            CAST(
              CAST(vcn.CUSTO * vcn.QTDE AS DECIMAL(38,6))
              - CAST(CASE WHEN vcn.RN = 1 THEN ISNULL(ti.CUSTO_TROCA, 0) ELSE 0 END AS DECIMAL(38,6))
            AS DECIMAL(38,6)) AS CMV_CALC
          FROM VendasComNumero vcn
          LEFT JOIN trocas_item ti
            ON ti.TICKET = vcn.TICKET
            AND ti.CODIGO_FILIAL = vcn.CODIGO_FILIAL
            AND ti.PRODUTO = vcn.PRODUTO
            AND ti.COR_PRODUTO = vcn.COR_PRODUTO
            AND ISNULL(ti.TAMANHO, 0) = ISNULL(vcn.TAMANHO, 0)
          UNION ALL
          SELECT
            tp.FILIAL,
            tp.PRODUTO,
            tp.COR_PRODUTO,
            tp.TAMANHO,
            tp.VALOR_LIQUIDO_CALC,
            tp.QTDE_LIQUIDA_CALC,
            tp.CMV_CALC
          FROM TrocasPuras tp
        )
        SELECT ${topClause}
          ISNULL(m.PRODUTO, '') AS PRODUTO,
          UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, '')))) AS DESCRICAO,
          ${categoriaExpr} AS CATEGORIA,
          MAX(UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, ''))))) AS GRUPO,
          MAX(UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, ''))))) AS SUBGRUPO,
          MAX(UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, ''))))) AS LINHA,
          MAX(UPPER(LTRIM(RTRIM(ISNULL(p.TIPO_PRODUTO, ''))))) AS TIPO_PRODUTO,
          MAX(UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, ''))))) AS COLECAO,
          ${gradeExpr} AS GRADE,
          MAX(ISNULL(pbsel.CODIGO_BARRA, '')) AS CODIGO_BARRA,
          ${corSelect}
          ${filialSelect}
          ${tamanhoSelect}
          MAX(ISNULL(p.CUSTO_REPOSICAO1, 0)) AS CUSTO_UNIT,
          SUM(m.QTDE_LIQUIDA_CALC) AS QTDE,
          SUM(m.VALOR_LIQUIDO_CALC) AS VENDAS,
          SUM(m.CMV_CALC) AS CMV
        FROM movimentos m
        LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = m.PRODUTO
        OUTER APPLY (
          SELECT TOP 1 pb.CODIGO_BARRA
          FROM PRODUTOS_BARRA pb WITH (NOLOCK)
          WHERE pb.PRODUTO = m.PRODUTO
            AND pb.CODIGO_BARRA IS NOT NULL
            AND pb.CODIGO_BARRA <> ''
            ${groupByCor ? "AND ISNULL(pb.COR_PRODUTO, '') = ISNULL(m.COR_PRODUTO, '')" : ''}
          ORDER BY pb.CODIGO_BARRA
        ) pbsel
        ${corJoin}
        WHERE m.FILIAL IS NOT NULL
          ${linhaFinalClause}
          ${dimFinalClauses}
        GROUP BY ISNULL(m.PRODUTO, ''), UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, '')))), ${categoriaExpr}${gradeGroupBy}${corGroupBy}${filialGroupBy}${tamanhoGroupBy}
        ORDER BY VENDAS DESC
      `;
      const result = await request.query<RawRow>(query);
      return result.recordset.map(mapRow).filter(r => r.produto !== '');
    });
  };

  const runEcom = (s: Date, e: Date, prefix: string): Promise<FilialProdutoSalesRow[]> => {
    if (ecommerceFilialNames.length === 0) return Promise.resolve([]);
    return withRequest(async (request) => {
      request.input(`${prefix}EcomStart`, sql.DateTime, s);
      request.input(`${prefix}EcomEnd`, sql.DateTime, e);
      const ecomFilialClause = ecomScope.clause(request, `${prefix}EcomF`);
      if (!ecomFilialClause) return [];
      const corSelect = groupByCor
        ? `ISNULL(fp.COR_PRODUTO, '') AS COR_PRODUTO,
          MAX(ISNULL(cor_ref.DESC_COR, '')) AS COR_DESCRICAO,`
        : '';
      const corJoin = groupByCor
        ? `LEFT JOIN (
            SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
            FROM PRODUTO_CORES WITH (NOLOCK)
            GROUP BY PRODUTO, COR_PRODUTO
          ) cor_ref ON RTRIM(LTRIM(cor_ref.PRODUTO)) = RTRIM(LTRIM(fp.PRODUTO))
             AND (RTRIM(LTRIM(CAST(cor_ref.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(fp.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, cor_ref.COR_PRODUTO) = TRY_CONVERT(INT, fp.COR_PRODUTO) AND ${corSemColisaoSql(`cor_ref.PRODUTO`, `cor_ref.COR_PRODUTO`, `fp.COR_PRODUTO`)}))`
        : '';
      const corGroupBy = groupByCor ? ', ISNULL(fp.COR_PRODUTO, \'\')' : '';
      const filialSelect = groupByFilial ? 'f.FILIAL AS FILIAL,' : '';
      const filialGroupBy = groupByFilial ? ', f.FILIAL' : '';
      // Por tamanho: uma linha por posição F1..F48 com quantidade; valor/CMV na proporção.
      const tamanhoApply = groupByTamanho
        ? `CROSS APPLY (
            SELECT sz.TAMANHO, sz.Q,
              CASE WHEN ISNULL(fp.QTDE, 0) = 0 THEN 0 ELSE CAST(sz.Q AS DECIMAL(38,10)) / fp.QTDE END AS FR
            FROM (VALUES ${Array.from({ length: 48 }, (_, k) => `(${k + 1}, ISNULL(fp.F${k + 1}, 0))`).join(', ')},
              -- NF sem quantidade por posição: a linha inteira fica no tamanho 0 (total nunca some).
              (0, CASE WHEN ${Array.from({ length: 48 }, (_, k) => `ISNULL(fp.F${k + 1}, 0)`).join(' + ')} = 0 THEN ISNULL(fp.QTDE, 0) ELSE 0 END)
            ) sz(TAMANHO, Q)
            WHERE sz.Q <> 0
          ) tz`
        : '';
      const tamanhoSelect = groupByTamanho ? 'tz.TAMANHO AS TAMANHO,' : '';
      const tamanhoGroupBy = groupByTamanho ? ', tz.TAMANHO' : '';
      const qtdeExpr = groupByTamanho ? 'tz.Q' : 'fp.QTDE';
      const valorExpr = groupByTamanho ? 'ISNULL(fp.VALOR_LIQUIDO, 0) * tz.FR' : 'ISNULL(fp.VALOR_LIQUIDO, 0)';

      let linhaEcomClause = '';
      if (linhaList.length > 0) {
        if (linhaList.length === 1) {
          request.input(`${prefix}EcomLinha`, sql.VarChar, linhaList[0]);
          linhaEcomClause = `AND UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, '')))) = @${prefix}EcomLinha`;
        } else {
          linhaList.forEach((l, i) => request.input(`${prefix}EcomLinha${i}`, sql.VarChar, l));
          const linhaPlaceholders = linhaList.map((_, i) => `@${prefix}EcomLinha${i}`).join(', ');
          linhaEcomClause = `AND UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, '')))) IN (${linhaPlaceholders})`;
        }
      }

      let produtoFpClause = '';
      if (produtoIdList.length > 0) {
        produtoIdList.forEach((prod, i) => request.input(`${prefix}EcomProd${i}`, sql.VarChar, prod));
        const prodPlaceholders = produtoIdList.map((_, i) => `@${prefix}EcomProd${i}`).join(', ');
        produtoFpClause = `AND fp.PRODUTO IN (${prodPlaceholders})`;
      }
      if (usaBuscaProduto) {
        request.input(`${prefix}EcomBusca`, sql.VarChar, `%${produtoSearchTerm}%`);
        produtoFpClause += `\n          AND fp.PRODUTO IN (SELECT ps.PRODUTO FROM PRODUTOS ps WITH (NOLOCK) WHERE ps.DESC_PRODUTO LIKE @${prefix}EcomBusca)`;
      }
      const dimEcomClauses = buildDimClauses(request, `${prefix}Ecom`);

      const query = `
        SELECT ${topClause}
          ISNULL(fp.PRODUTO, '') AS PRODUTO,
          UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, '')))) AS DESCRICAO,
          ${categoriaExpr} AS CATEGORIA,
          MAX(UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, ''))))) AS GRUPO,
          MAX(UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, ''))))) AS SUBGRUPO,
          MAX(UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, ''))))) AS LINHA,
          MAX(UPPER(LTRIM(RTRIM(ISNULL(p.TIPO_PRODUTO, ''))))) AS TIPO_PRODUTO,
          MAX(UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, ''))))) AS COLECAO,
          ${gradeExpr} AS GRADE,
          MAX(ISNULL(pbsel.CODIGO_BARRA, '')) AS CODIGO_BARRA,
          ${corSelect}
          ${filialSelect}
          ${tamanhoSelect}
          ISNULL(p.CUSTO_REPOSICAO1, 0) AS CUSTO_UNIT,
          SUM(${qtdeExpr}) AS QTDE,
          SUM(${valorExpr}) AS VENDAS,
          SUM(${qtdeExpr} * ISNULL(fp.CUSTO_NA_DATA, 0)) AS CMV
        FROM FATURAMENTO f WITH (NOLOCK)
        JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
          ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
        LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
        OUTER APPLY (
          SELECT TOP 1 pb.CODIGO_BARRA
          FROM PRODUTOS_BARRA pb WITH (NOLOCK)
          WHERE pb.PRODUTO = fp.PRODUTO
            AND pb.CODIGO_BARRA IS NOT NULL
            AND pb.CODIGO_BARRA <> ''
            ${groupByCor ? "AND ISNULL(pb.COR_PRODUTO, '') = ISNULL(fp.COR_PRODUTO, '')" : ''}
          ORDER BY pb.CODIGO_BARRA
        ) pbsel
        ${tamanhoApply}
        ${corJoin}
        WHERE CAST(f.EMISSAO AS DATE) >= CAST(@${prefix}EcomStart AS DATE)
          AND CAST(f.EMISSAO AS DATE) < CAST(@${prefix}EcomEnd AS DATE)
          AND f.NOTA_CANCELADA = 0
          AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
          AND ${ecomFilialClause}
          ${linhaEcomClause}
          ${produtoFpClause}
          ${dimEcomClauses}
        GROUP BY ISNULL(fp.PRODUTO, ''), UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, '')))), ${categoriaExpr}${gradeGroupBy}, ISNULL(p.CUSTO_REPOSICAO1, 0)${corGroupBy}${filialGroupBy}${tamanhoGroupBy}
        ORDER BY VENDAS DESC
      `;
      const result = await request.query<RawRow>(query);
      // groupByFilial: perna histórica sai rotulada como e-commerce (o merge abaixo junta as
      // linhas que passam a ter a mesma chave).
      return result.recordset
        .map(mapRow)
        .map(r => (r.filial !== undefined ? { ...r, filial: ecomScope.relabel(r.filial) } : r))
        .filter(r => r.produto !== '');
    });
  };

  const [posCur, ecomCur, posPrev, ecomPrev] = await Promise.all([
    runPos(start, end, 'fp'),
    runEcom(start, end, 'fp'),
    includePrevious ? runPos(startPrev, endPrev, 'fpp') : Promise.resolve([]),
    includePrevious ? runEcom(startPrev, endPrev, 'fpp') : Promise.resolve([]),
  ]);

  const merged = new Map<string, FilialProdutoSalesRow>();
  [...posCur, ...ecomCur].forEach(r => {
    const key = filialProdutoMergeKey(r, groupByCor, groupByFilial, groupByTamanho);
    const existing = merged.get(key);
    if (existing) {
      existing.vendas += r.vendas;
      existing.qtde += r.qtde;
      existing.cmv = (existing.cmv ?? 0) + (r.cmv ?? 0);
      if (existing.custo === 0 && r.custo > 0) existing.custo = r.custo;
    } else {
      merged.set(key, { ...r });
    }
  });

  const prevMap = new Map<string, number>();
  [...posPrev, ...ecomPrev].forEach(r => {
    const key = filialProdutoMergeKey(r, groupByCor, groupByFilial, groupByTamanho);
    prevMap.set(key, (prevMap.get(key) ?? 0) + r.vendas);
  });

  merged.forEach(row => {
    row.vendasPrevious = prevMap.get(filialProdutoMergeKey(row, groupByCor, groupByFilial, groupByTamanho)) ?? 0;
  });

  return Array.from(merged.values()).sort((a, b) => b.vendas - a.vendas);
}

export interface ProdutoQtdePorFilialRow {
  produto: string;
  /** COR_PRODUTO quando groupByCor; senão string vazia */
  cor: string;
  filial: string;
  qtde: number;
  /** Faturamento líquido (valor) vendido na filial — trocas/descontos já abatidos. */
  vendas: number;
}

/**
 * Retorna a quantidade vendida de cada produto, decomposta por filial.
 * Usado para popular tooltips de "onde vendeu" na visão geral.
 */
export async function fetchProdutoQtdePorFilial(
  companyKey: CompanyKey,
  posFilialNames: string[],
  ecommerceFilialNames: string[],
  range: NormalizedRange,
  options?: { groupByCor?: boolean },
): Promise<ProdutoQtdePorFilialRow[]> {
  const groupByCor = options?.groupByCor === true;
  const start = range.start;
  const end = range.end;
  // Papel por período: pernas históricas (ex.: MSC até 19/11/2026) entram no FATURAMENTO
  // com corte de EMISSAO e voltam rotuladas como e-commerce.
  const ecomScope = buildEcomFaturamentoScope(
    ecommerceFilialNames.length > 0 ? await resolveCompanyLive(companyKey) : null,
    ecommerceFilialNames
  );

  type RawRow = { PRODUTO: string; FILIAL: string; QTDE: number; VENDAS?: number; COR_PRODUTO?: string };

  const runPos = (): Promise<ProdutoQtdePorFilialRow[]> => {
    if (posFilialNames.length === 0) return Promise.resolve([]);
    return withRequest(async (request) => {
      request.input('qtdStart', sql.DateTime, start);
      request.input('qtdEnd', sql.DateTime, end);
      posFilialNames.forEach((f, i) => request.input(`qtdF${i}`, sql.VarChar, f));
      const placeholders = posFilialNames.map((_, i) => `@qtdF${i}`).join(', ');
      const corSelect = groupByCor ? 'ISNULL(m.COR_PRODUTO, \'\') AS COR_PRODUTO,' : '';
      const corGroup = groupByCor ? ', ISNULL(m.COR_PRODUTO, \'\')' : '';
      const query = `
        WITH vendas_base AS (
          SELECT
            vp.TICKET,
            vp.CODIGO_FILIAL,
            vp.PRODUTO,
            ISNULL(vp.COR_PRODUTO, '') AS COR_PRODUTO,
            vp.TAMANHO,
            vp.QTDE,
            vp.PRECO_LIQUIDO,
            CAST((vp.QTDE * vp.PRECO_LIQUIDO * ISNULL(vp.FATOR_DESCONTO_VENDA, 0)) AS DECIMAL(38,6)) AS DESCONTO_VENDA,
            f.FILIAL
          FROM LOJA_VENDA_PRODUTO vp WITH (NOLOCK)
          INNER JOIN LOJA_VENDA v WITH (NOLOCK)
            ON v.CODIGO_FILIAL = vp.CODIGO_FILIAL AND v.TICKET = vp.TICKET
          LEFT JOIN FILIAIS f WITH (NOLOCK)
            ON f.COD_FILIAL = vp.CODIGO_FILIAL
          WHERE vp.DATA_VENDA >= @qtdStart
            AND vp.DATA_VENDA < @qtdEnd
            AND ISNULL(vp.QTDE_CANCELADA, 0) = 0
            AND f.FILIAL IN (${placeholders})
        ),
        trocas_item AS (
          SELECT
            vt.TICKET,
            vt.CODIGO_FILIAL,
            vt.PRODUTO,
            ISNULL(vt.COR_PRODUTO, '') AS COR_PRODUTO,
            vt.TAMANHO,
            SUM(vt.QTDE) AS QTDE_TROCA,
            CAST(SUM(vt.PRECO_LIQUIDO * vt.QTDE) AS DECIMAL(38,6)) AS VALOR_TROCA
          FROM LOJA_VENDA_TROCA vt WITH (NOLOCK)
          INNER JOIN LOJA_VENDA v WITH (NOLOCK)
            ON v.CODIGO_FILIAL = vt.CODIGO_FILIAL AND v.TICKET = vt.TICKET
          LEFT JOIN FILIAIS f WITH (NOLOCK)
            ON f.COD_FILIAL = vt.CODIGO_FILIAL
          WHERE vt.QTDE_CANCELADA = 0
            AND v.DATA_VENDA >= @qtdStart
            AND v.DATA_VENDA < @qtdEnd
            AND f.FILIAL IN (${placeholders})
          GROUP BY vt.TICKET, vt.CODIGO_FILIAL, vt.PRODUTO, ISNULL(vt.COR_PRODUTO, ''), vt.TAMANHO
        ),
        TrocasPuras AS (
          SELECT
            vt.PRODUTO,
            ISNULL(vt.COR_PRODUTO, '') AS COR_PRODUTO,
            f.FILIAL,
            CAST((0 - vt.PRECO_LIQUIDO * vt.QTDE) AS DECIMAL(38,6)) AS VALOR_LIQUIDO_CALC,
            (0 - vt.QTDE) AS QTDE_LIQUIDA_CALC
          FROM LOJA_VENDA_TROCA vt WITH (NOLOCK)
          INNER JOIN LOJA_VENDA v WITH (NOLOCK)
            ON v.CODIGO_FILIAL = vt.CODIGO_FILIAL AND v.TICKET = vt.TICKET
          LEFT JOIN FILIAIS f WITH (NOLOCK)
            ON f.COD_FILIAL = vt.CODIGO_FILIAL
          WHERE vt.QTDE_CANCELADA = 0
            AND v.DATA_VENDA >= @qtdStart
            AND v.DATA_VENDA < @qtdEnd
            AND f.FILIAL IN (${placeholders})
            AND NOT EXISTS (
              SELECT 1 FROM LOJA_VENDA_PRODUTO vp2 WITH (NOLOCK)
              WHERE vp2.TICKET = vt.TICKET
                AND vp2.CODIGO_FILIAL = vt.CODIGO_FILIAL
                AND vp2.PRODUTO = vt.PRODUTO
                AND ISNULL(vp2.COR_PRODUTO, '') = ISNULL(vt.COR_PRODUTO, '')
                AND ISNULL(vp2.TAMANHO, 0) = ISNULL(vt.TAMANHO, 0)
                AND ISNULL(vp2.QTDE_CANCELADA, 0) = 0
            )
        ),
        VendasComNumero AS (
          SELECT
            vb.FILIAL,
            vb.PRODUTO,
            vb.COR_PRODUTO,
            vb.TAMANHO,
            vb.QTDE,
            vb.PRECO_LIQUIDO,
            vb.DESCONTO_VENDA,
            vb.TICKET,
            vb.CODIGO_FILIAL,
            ROW_NUMBER() OVER (
              PARTITION BY vb.TICKET, vb.CODIGO_FILIAL, vb.PRODUTO, vb.COR_PRODUTO, vb.TAMANHO
              ORDER BY vb.TICKET, vb.CODIGO_FILIAL, vb.PRODUTO, vb.COR_PRODUTO, vb.TAMANHO
            ) AS RN
          FROM vendas_base vb
        ),
        movimentos AS (
          SELECT
            vcn.FILIAL,
            vcn.PRODUTO,
            vcn.COR_PRODUTO,
            CAST(
              CAST(vcn.PRECO_LIQUIDO * vcn.QTDE AS DECIMAL(38,6))
              - CAST(vcn.DESCONTO_VENDA AS DECIMAL(38,6))
              - CAST(CASE WHEN vcn.RN = 1 THEN ISNULL(ti.VALOR_TROCA, 0) ELSE 0 END AS DECIMAL(38,6))
            AS DECIMAL(38,6)) AS VALOR_LIQUIDO_CALC,
            (vcn.QTDE - CASE WHEN vcn.RN = 1 THEN ISNULL(ti.QTDE_TROCA, 0) ELSE 0 END) AS QTDE_LIQUIDA_CALC
          FROM VendasComNumero vcn
          LEFT JOIN trocas_item ti
            ON ti.TICKET = vcn.TICKET
            AND ti.CODIGO_FILIAL = vcn.CODIGO_FILIAL
            AND ti.PRODUTO = vcn.PRODUTO
            AND ti.COR_PRODUTO = vcn.COR_PRODUTO
            AND ISNULL(ti.TAMANHO, 0) = ISNULL(vcn.TAMANHO, 0)
          UNION ALL
          SELECT
            tp.FILIAL,
            tp.PRODUTO,
            tp.COR_PRODUTO,
            tp.VALOR_LIQUIDO_CALC,
            tp.QTDE_LIQUIDA_CALC
          FROM TrocasPuras tp
        )
        SELECT
          ISNULL(m.PRODUTO, '') AS PRODUTO,
          ${corSelect}
          ISNULL(m.FILIAL, '') AS FILIAL,
          SUM(m.QTDE_LIQUIDA_CALC) AS QTDE,
          SUM(m.VALOR_LIQUIDO_CALC) AS VENDAS
        FROM movimentos m
        WHERE m.FILIAL IS NOT NULL
        GROUP BY ISNULL(m.PRODUTO, ''), ISNULL(m.FILIAL, '')${corGroup}
      `;
      const result = await request.query<RawRow>(query);
      return result.recordset
        .map(r => ({
          produto: r.PRODUTO?.trim() ?? '',
          cor: groupByCor ? (r.COR_PRODUTO?.trim() ?? '') : '',
          filial: r.FILIAL?.trim() ?? '',
          qtde: Number(r.QTDE ?? 0),
          vendas: Number(r.VENDAS ?? 0),
        }))
        .filter(r => r.produto !== '');
    });
  };

  const runEcom = (): Promise<ProdutoQtdePorFilialRow[]> => {
    if (ecommerceFilialNames.length === 0) return Promise.resolve([]);
    return withRequest(async (request) => {
      request.input('qtdEcomStart', sql.DateTime, start);
      request.input('qtdEcomEnd', sql.DateTime, end);
      const ecomFilialClause = ecomScope.clause(request, 'qtdEcomF');
      if (!ecomFilialClause) return [];
      const corSelect = groupByCor ? 'ISNULL(fp.COR_PRODUTO, \'\') AS COR_PRODUTO,' : '';
      const corGroup = groupByCor ? ', ISNULL(fp.COR_PRODUTO, \'\')' : '';
      const query = `
        SELECT
          ISNULL(fp.PRODUTO, '') AS PRODUTO,
          ${corSelect}
          ISNULL(f.FILIAL, '') AS FILIAL,
          SUM(fp.QTDE) AS QTDE,
          SUM(ISNULL(fp.VALOR_LIQUIDO, 0)) AS VENDAS
        FROM FATURAMENTO f WITH (NOLOCK)
        JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
          ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
        WHERE CAST(f.EMISSAO AS DATE) >= CAST(@qtdEcomStart AS DATE)
          AND CAST(f.EMISSAO AS DATE) < CAST(@qtdEcomEnd AS DATE)
          AND f.NOTA_CANCELADA = 0
          AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
          AND ${ecomFilialClause}
        GROUP BY ISNULL(fp.PRODUTO, ''), ISNULL(f.FILIAL, '')${corGroup}
      `;
      const result = await request.query<RawRow>(query);
      return result.recordset
        .map(r => ({
          produto: r.PRODUTO?.trim() ?? '',
          cor: groupByCor ? (r.COR_PRODUTO?.trim() ?? '') : '',
          // Perna histórica → rótulo de e-commerce (o merge abaixo junta pela chave).
          filial: ecomScope.relabel(r.FILIAL ?? ''),
          qtde: Number(r.QTDE ?? 0),
          vendas: Number(r.VENDAS ?? 0),
        }))
        .filter(r => r.produto !== '');
    });
  };

  const [posRows, ecomRows] = await Promise.all([runPos(), runEcom()]);
  const merged = new Map<string, ProdutoQtdePorFilialRow>();
  for (const r of [...posRows, ...ecomRows]) {
    const k = `${r.produto}||${r.cor}||${r.filial}`;
    const ex = merged.get(k);
    if (ex) {
      ex.qtde += r.qtde;
      ex.vendas += r.vendas;
    } else {
      merged.set(k, { ...r });
    }
  }
  return Array.from(merged.values());
}

export interface ProdutoEstoquePorFilialRow {
  produto: string;
  cor: string;
  filial: string;
  estoque: number;
}

/**
 * Estoque líquido por produto e filial (e opcionalmente por cor).
 * Usado na Curva ABC para coluna de estoque e tooltip por filial.
 */
export async function fetchProdutoEstoquePorFilial(
  _companyKey: CompanyKey,
  posFilialNames: string[],
  ecommerceFilialNames: string[],
  options?: { groupByCor?: boolean },
): Promise<ProdutoEstoquePorFilialRow[]> {
  const groupByCor = options?.groupByCor === true;
  const allFiliais = [...new Set([...posFilialNames, ...ecommerceFilialNames])];
  if (allFiliais.length === 0) return [];

  return withRequest(async (request) => {
    allFiliais.forEach((f, i) => request.input(`estF${i}`, sql.VarChar, normalizeFilialFilterValue(f)));
    const placeholders = allFiliais.map((_, i) => `@estF${i}`).join(', ');
    const corSelect = groupByCor ? 'ISNULL(e.COR_PRODUTO, \'\') AS COR_PRODUTO,' : '';
    const corGroup = groupByCor ? ', ISNULL(e.COR_PRODUTO, \'\')' : '';
    const filialExpr = buildNormalizedFilialSqlExpr('e.FILIAL');
    const query = `
      SELECT
        ISNULL(e.PRODUTO, '') AS PRODUTO,
        ${corSelect}
        ISNULL(e.FILIAL, '') AS FILIAL,
        CAST(SUM(CASE WHEN ISNULL(e.ESTOQUE, 0) > 0 THEN e.ESTOQUE ELSE 0 END) AS FLOAT) AS POSITIVE_STOCK,
        CAST(SUM(CASE WHEN ISNULL(e.ESTOQUE, 0) < 0 THEN e.ESTOQUE ELSE 0 END) AS FLOAT) AS NEGATIVE_STOCK,
        COUNT(CASE WHEN ISNULL(e.ESTOQUE, 0) > 0 THEN 1 END) AS POSITIVE_COUNT
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      WHERE ${filialExpr} IN (${placeholders})
      GROUP BY ISNULL(e.PRODUTO, ''), ISNULL(e.FILIAL, '')${corGroup}
      HAVING ABS(SUM(ISNULL(e.ESTOQUE, 0))) > 0
    `;
    type RawRow = {
      PRODUTO: string;
      FILIAL: string;
      POSITIVE_STOCK: number;
      NEGATIVE_STOCK: number;
      POSITIVE_COUNT: number;
      COR_PRODUTO?: string;
    };
    const result = await request.query<RawRow>(query);
    return result.recordset
      .map(r => {
        const positiveStock = Number(r.POSITIVE_STOCK ?? 0);
        const negativeStock = Number(r.NEGATIVE_STOCK ?? 0);
        const positiveCount = Number(r.POSITIVE_COUNT ?? 0);
        const finalStock = Math.max(0, positiveStock); // negativos nunca contam

        return {
          produto: r.PRODUTO?.trim() ?? '',
          cor: groupByCor ? (r.COR_PRODUTO?.trim() ?? '') : '',
          filial: r.FILIAL?.trim() ?? '',
          estoque: Math.round(finalStock),
        };
      })
      .filter(r => r.produto !== '');
  });
}

export interface ProdutoEstoqueDetalhadoPorFilialRow {
  produto: string;
  descricao: string;
  categoria: string;
  subgrupo?: string;
  grade?: string;
  cor?: string;
  corDescricao?: string;
  filial: string;
  estoque: number;
}

export async function fetchProdutoEstoqueDetalhadoPorFilial(
  companyKey: CompanyKey,
  posFilialNames: string[],
  ecommerceFilialNames: string[],
  options?: { groupByCor?: boolean },
): Promise<ProdutoEstoqueDetalhadoPorFilialRow[]> {
  const groupByCor = options?.groupByCor === true;
  const allFiliais = [...new Set([...posFilialNames, ...ecommerceFilialNames])];
  if (allFiliais.length === 0) return [];

  const categoriaExpr = companyKey === 'nerd'
    ? `UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, ''))))`
    : `UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, ''))))`;
  const gradeExpr = companyKey === 'scarfme'
    ? `UPPER(LTRIM(RTRIM(ISNULL(p.GRADE, ''))))`
    : `''`;
  const gradeGroup = gradeExpr === `''` ? '' : `, ${gradeExpr}`;

  return withRequest(async (request) => {
    allFiliais.forEach((f, i) => request.input(`estDetF${i}`, sql.VarChar, normalizeFilialFilterValue(f)));
    const placeholders = allFiliais.map((_, i) => `@estDetF${i}`).join(', ');
    const corSelect = groupByCor
      ? `ISNULL(e.COR_PRODUTO, '') AS COR_PRODUTO,
          MAX(ISNULL(cor_ref.DESC_COR, '')) AS COR_DESCRICAO,`
      : '';
    const corJoin = groupByCor
      ? `LEFT JOIN (
          SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
          FROM PRODUTO_CORES WITH (NOLOCK)
          GROUP BY PRODUTO, COR_PRODUTO
        ) cor_ref ON RTRIM(LTRIM(cor_ref.PRODUTO)) = RTRIM(LTRIM(e.PRODUTO))
           AND (RTRIM(LTRIM(CAST(cor_ref.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(e.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, cor_ref.COR_PRODUTO) = TRY_CONVERT(INT, e.COR_PRODUTO) AND ${corSemColisaoSql(`cor_ref.PRODUTO`, `cor_ref.COR_PRODUTO`, `e.COR_PRODUTO`)}))`
      : '';
    const corGroup = groupByCor ? `, ISNULL(e.COR_PRODUTO, '')` : '';
    const filialExpr = buildNormalizedFilialSqlExpr('e.FILIAL');

    const query = `
      SELECT
        ISNULL(e.PRODUTO, '') AS PRODUTO,
        UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, '')))) AS DESCRICAO,
        ${categoriaExpr} AS CATEGORIA,
        MAX(UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, ''))))) AS SUBGRUPO,
        ${gradeExpr} AS GRADE,
        ${corSelect}
        ISNULL(e.FILIAL, '') AS FILIAL,
        CAST(SUM(CASE WHEN ISNULL(e.ESTOQUE, 0) > 0 THEN e.ESTOQUE ELSE 0 END) AS FLOAT) AS POSITIVE_STOCK,
        CAST(SUM(CASE WHEN ISNULL(e.ESTOQUE, 0) < 0 THEN e.ESTOQUE ELSE 0 END) AS FLOAT) AS NEGATIVE_STOCK,
        COUNT(CASE WHEN ISNULL(e.ESTOQUE, 0) > 0 THEN 1 END) AS POSITIVE_COUNT
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK)
        ON p.PRODUTO = e.PRODUTO
      ${corJoin}
      WHERE ${filialExpr} IN (${placeholders})
      GROUP BY
        ISNULL(e.PRODUTO, ''),
        UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, '')))),
        ${categoriaExpr},
        ISNULL(e.FILIAL, '')${gradeGroup}${corGroup}
      HAVING ABS(SUM(ISNULL(e.ESTOQUE, 0))) > 0
      ORDER BY SUM(CASE WHEN ISNULL(e.ESTOQUE, 0) > 0 THEN e.ESTOQUE ELSE 0 END) DESC
    `;

    type RawRow = {
      PRODUTO: string;
      DESCRICAO: string;
      CATEGORIA: string;
      SUBGRUPO?: string;
      GRADE?: string;
      COR_PRODUTO?: string;
      COR_DESCRICAO?: string;
      FILIAL: string;
      POSITIVE_STOCK: number;
      NEGATIVE_STOCK: number;
      POSITIVE_COUNT: number;
    };

    const result = await request.query<RawRow>(query);
    return result.recordset
      .map((row) => {
        const positiveStock = Number(row.POSITIVE_STOCK ?? 0);
        const negativeStock = Number(row.NEGATIVE_STOCK ?? 0);
        const positiveCount = Number(row.POSITIVE_COUNT ?? 0);
        const finalStock = Math.max(0, positiveStock); // negativos nunca contam

        return {
          produto: row.PRODUTO?.trim() ?? '',
          descricao: row.DESCRICAO?.trim() ?? '',
          categoria: row.CATEGORIA?.trim() ?? '',
          subgrupo: row.SUBGRUPO?.trim() ?? '',
          grade: row.GRADE?.trim() ?? '',
          cor: groupByCor ? (row.COR_PRODUTO?.trim() ?? '') : '',
          corDescricao: groupByCor ? (row.COR_DESCRICAO?.trim() ?? '') : '',
          filial: row.FILIAL?.trim() ?? '',
          estoque: Math.round(finalStock),
        };
      })
      .filter((row) => row.produto !== '');
  });
}

export async function fetchFilialProdutoVendedorSales(
  companyKey: CompanyKey,
  posFilialNames: string[],
  ecommerceFilialNames: string[],
  range: NormalizedRange,
  comparisonMode: 'month' | 'year' = 'month',
): Promise<FilialProdutoVendedorSalesRow[]> {
  const start = range.start;
  const end = range.end;
  const prev = shiftRangeByMonths(range, comparisonMode === 'year' ? -12 : -1);
  const startPrev = prev.start;
  const endPrev = prev.end;

  const categoriaExpr = companyKey === 'nerd'
    ? `UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, ''))))`
    : `UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, ''))))`;
  const gradeExpr = companyKey === 'scarfme'
    ? `UPPER(LTRIM(RTRIM(ISNULL(p.GRADE, ''))))`
    : `''`;
  const gradeGroupBy = gradeExpr === `''` ? '' : `, ${gradeExpr}`;

  // Papel por período: pernas históricas (ex.: MSC até 19/11/2026) entram no FATURAMENTO
  // de e-commerce com corte de EMISSAO (as linhas já saem como vendedor "ECOMMERCE").
  const ecomScope = buildEcomFaturamentoScope(
    ecommerceFilialNames.length > 0 ? await resolveCompanyLive(companyKey) : null,
    ecommerceFilialNames
  );

  type RawRow = {
    VENDEDOR: string;
    VENDEDOR_APELIDO: string;
    PRODUTO: string;
    DESCRICAO: string;
    CATEGORIA: string;
    GRADE: string;
    QTDE: number;
    VENDAS: number;
  };

  const runPos = (s: Date, e: Date, prefix: string): Promise<Array<Omit<FilialProdutoVendedorSalesRow, 'vendasPrevious'>>> => {
    if (posFilialNames.length === 0) return Promise.resolve([]);
    return withRequest(async (request) => {
      request.input(`${prefix}Start`, sql.DateTime, s);
      request.input(`${prefix}End`, sql.DateTime, e);
      posFilialNames.forEach((f, i) => request.input(`${prefix}F${i}`, sql.VarChar, f));
      const placeholders = posFilialNames.map((_, i) => `@${prefix}F${i}`).join(', ');

      const query = `
        SELECT TOP 5000
          ISNULL(
            LTRIM(RTRIM(lv.VENDEDOR_APELIDO)),
            ISNULL(LTRIM(RTRIM(lv.NOME_VENDEDOR)), LTRIM(RTRIM(CAST(v.VENDEDOR AS VARCHAR))))
          ) AS VENDEDOR_APELIDO,
          ISNULL(vp.PRODUTO, '') AS PRODUTO,
          UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, '')))) AS DESCRICAO,
          ${categoriaExpr} AS CATEGORIA,
          ${gradeExpr} AS GRADE,
          SUM(CASE WHEN vp.QTDE_CANCELADA = 0 THEN vp.QTDE ELSE 0 END) AS QTDE,
          SUM(
            CASE
              WHEN vp.QTDE_CANCELADA > 0 THEN 0
              ELSE (vp.PRECO_LIQUIDO * vp.QTDE) - (vp.QTDE * vp.PRECO_LIQUIDO * ISNULL(vp.FATOR_DESCONTO_VENDA, 0))
            END
          ) AS VENDAS
        FROM LOJA_VENDA_PRODUTO vp WITH (NOLOCK)
        INNER JOIN LOJA_VENDA v WITH (NOLOCK)
          ON v.CODIGO_FILIAL = vp.CODIGO_FILIAL AND v.TICKET = vp.TICKET
        LEFT JOIN FILIAIS f WITH (NOLOCK)
          ON f.COD_FILIAL = vp.CODIGO_FILIAL
        LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = vp.PRODUTO
        LEFT JOIN LOJA_VENDEDORES lv WITH (NOLOCK)
          ON LTRIM(RTRIM(CAST(v.VENDEDOR AS VARCHAR))) = LTRIM(RTRIM(CAST(lv.VENDEDOR AS VARCHAR)))
        WHERE vp.DATA_VENDA >= @${prefix}Start
          AND vp.DATA_VENDA < @${prefix}End
          AND vp.QTDE > 0
          AND f.FILIAL IN (${placeholders})
          AND v.VENDEDOR IS NOT NULL
        GROUP BY
          ISNULL(LTRIM(RTRIM(lv.VENDEDOR_APELIDO)), ISNULL(LTRIM(RTRIM(lv.NOME_VENDEDOR)), LTRIM(RTRIM(CAST(v.VENDEDOR AS VARCHAR))))),
          ISNULL(vp.PRODUTO, ''),
          UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, '')))),
          ${categoriaExpr}${gradeGroupBy}
        HAVING SUM(
          CASE
            WHEN vp.QTDE_CANCELADA > 0 THEN 0
            ELSE (vp.PRECO_LIQUIDO * vp.QTDE) - (vp.QTDE * vp.PRECO_LIQUIDO * ISNULL(vp.FATOR_DESCONTO_VENDA, 0))
          END
        ) > 0
        ORDER BY VENDAS DESC
      `;

      const result = await request.query<RawRow>(query);
      return result.recordset.map(r => ({
        vendedor: (r.VENDEDOR_APELIDO ?? r.VENDEDOR ?? '').trim() || 'SEM VENDEDOR',
        produto: r.PRODUTO?.trim() ?? '',
        descricao: r.DESCRICAO?.trim() ?? '',
        categoria: r.CATEGORIA?.trim() ?? '',
        grade: r.GRADE?.trim() ?? '',
        vendas: Math.round(Number(r.VENDAS ?? 0)),
        qtde: Math.round(Number(r.QTDE ?? 0)),
      })).filter(r => r.produto !== '');
    });
  };

  // Ecommerce: não há vendedor por item; agregamos como "ECOMMERCE"
  const runEcom = (s: Date, e: Date, prefix: string): Promise<Array<Omit<FilialProdutoVendedorSalesRow, 'vendasPrevious'>>> => {
    if (ecommerceFilialNames.length === 0) return Promise.resolve([]);
    return withRequest(async (request) => {
      request.input(`${prefix}EcomStart`, sql.DateTime, s);
      request.input(`${prefix}EcomEnd`, sql.DateTime, e);
      const ecomFilialClause = ecomScope.clause(request, `${prefix}EcomF`);
      if (!ecomFilialClause) return [];

      const query = `
        SELECT TOP 5000
          ISNULL(fp.PRODUTO, '') AS PRODUTO,
          UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, '')))) AS DESCRICAO,
          ${categoriaExpr} AS CATEGORIA,
          ${gradeExpr} AS GRADE,
          SUM(CASE WHEN fp.QTDE > 0 THEN fp.QTDE ELSE 0 END) AS QTDE,
          SUM(ISNULL(fp.VALOR_LIQUIDO, 0)) AS VENDAS
        FROM FATURAMENTO f WITH (NOLOCK)
        JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
          ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
        LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
        WHERE CAST(f.EMISSAO AS DATE) >= CAST(@${prefix}EcomStart AS DATE)
          AND CAST(f.EMISSAO AS DATE) < CAST(@${prefix}EcomEnd AS DATE)
          AND f.NOTA_CANCELADA = 0
          AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
          AND fp.QTDE > 0
          AND ${ecomFilialClause}
        GROUP BY ISNULL(fp.PRODUTO, ''), UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, '')))), ${categoriaExpr}${gradeGroupBy}
        HAVING SUM(ISNULL(fp.VALOR_LIQUIDO, 0)) > 0
        ORDER BY VENDAS DESC
      `;

      const result = await request.query<{ PRODUTO: string; DESCRICAO: string; CATEGORIA: string; GRADE: string; QTDE: number; VENDAS: number }>(query);
      return result.recordset.map(r => ({
        vendedor: 'ECOMMERCE',
        produto: r.PRODUTO?.trim() ?? '',
        descricao: r.DESCRICAO?.trim() ?? '',
        categoria: r.CATEGORIA?.trim() ?? '',
        grade: r.GRADE?.trim() ?? '',
        vendas: Math.round(Number(r.VENDAS ?? 0)),
        qtde: Math.round(Number(r.QTDE ?? 0)),
      })).filter(r => r.produto !== '');
    });
  };

  const [posCur, ecomCur, posPrev, ecomPrev] = await Promise.all([
    runPos(start, end, 'pvc'),
    runEcom(start, end, 'pvc'),
    runPos(startPrev, endPrev, 'pvp'),
    runEcom(startPrev, endPrev, 'pvp'),
  ]);

  const merged = new Map<string, FilialProdutoVendedorSalesRow>();
  [...posCur, ...ecomCur].forEach(r => {
    const key = `${r.vendedor}||${r.produto}||${r.categoria}||${r.grade}`;
    const existing = merged.get(key);
    if (existing) {
      existing.vendas += r.vendas;
      existing.qtde += r.qtde;
    } else {
      merged.set(key, { ...r, vendasPrevious: 0 });
    }
  });

  const prevMap = new Map<string, number>();
  [...posPrev, ...ecomPrev].forEach(r => {
    const key = `${r.vendedor}||${r.produto}||${r.categoria}||${r.grade}`;
    prevMap.set(key, (prevMap.get(key) ?? 0) + r.vendas);
  });

  merged.forEach((row, key) => {
    row.vendasPrevious = prevMap.get(key) ?? 0;
  });

  return Array.from(merged.values()).sort((a, b) => b.vendas - a.vendas);
}

/**
 * Estoque atual por produto (somando todas as cores/grades) nas filiais
 * informadas. Só conta saldos positivos (negativos nunca contam — regra do
 * estoque). Retorna um Map<código do produto (UPPER/trim), estoque>.
 */
export async function fetchStockByProduto(
  filiais: string[]
): Promise<Map<string, number>> {
  const filiaisNorm = Array.from(
    new Set((filiais || []).map((f) => (f || '').trim().toUpperCase()).filter(Boolean))
  );
  const map = new Map<string, number>();
  if (filiaisNorm.length === 0) return map;

  return withRequest(async (request) => {
    filiaisNorm.forEach((f, i) => request.input(`sf${i}`, sql.VarChar, f));
    const placeholders = filiaisNorm.map((_, i) => `@sf${i}`).join(', ');
    const query = `
      SELECT
        UPPER(LTRIM(RTRIM(ISNULL(e.PRODUTO, '')))) AS produto,
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) AS estoque
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      WHERE UPPER(LTRIM(RTRIM(ISNULL(e.FILIAL, '')))) IN (${placeholders})
      GROUP BY UPPER(LTRIM(RTRIM(ISNULL(e.PRODUTO, ''))))
    `;
    const result = await request.query<{ produto: string; estoque: number | null }>(query);
    for (const row of result.recordset) {
      const key = (row.produto ?? '').trim();
      if (!key) continue;
      map.set(key, Math.max(0, Number(row.estoque ?? 0)));
    }
    return map;
  });
}

/**
 * Descrição de cor (DESC_COR_PRODUTO) de todas as cores dos produtos pedidos.
 *
 * Existe para os PRODUTOS AGRUPADOS: o grupo é definido no nível produto, mas a
 * visão por cor precisa fundir "CP BASIC 1 AZUL + CP BASIC 2 AZUL". O código de
 * cor é escopado por produto, então a fusão só pode casar pela DESCRIÇÃO — e
 * estoque/qtde por filial não trazem descrição. Como só os membros de grupo
 * precisam disso (um punhado de produtos), sai numa consulta própria e barata
 * em vez de um JOIN extra nas consultas quentes.
 *
 * Retorna Map<buildProdutoAgrupadoCorLookupKey(produto, cor), DESC_COR_PRODUTO>.
 */
export async function fetchProdutoCorDescricoes(
  produtos: string[]
): Promise<ProdutoAgrupadoCorLookup> {
  const unique = Array.from(
    new Set(produtos.map((p) => String(p ?? '').trim()).filter(Boolean))
  );
  const lookup: ProdutoAgrupadoCorLookup = new Map();
  if (unique.length === 0) return lookup;

  // Lotes bem abaixo do teto de 2100 parâmetros do SQL Server.
  const BATCH_SIZE = 500;
  for (let i = 0; i < unique.length; i += BATCH_SIZE) {
    const batch = unique.slice(i, i + BATCH_SIZE);
    const rows = await withRequest(async (request) => {
      batch.forEach((produto, index) => {
        request.input(`corProd${index}`, sql.VarChar, produto);
      });
      const placeholders = batch.map((_, index) => `@corProd${index}`).join(', ');
      const result = await request.query<{
        PRODUTO: string;
        COR_PRODUTO: string | null;
        DESC_COR: string | null;
      }>(`
        SELECT
          LTRIM(RTRIM(PRODUTO)) AS PRODUTO,
          LTRIM(RTRIM(CAST(COR_PRODUTO AS VARCHAR(20)))) AS COR_PRODUTO,
          MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        WHERE LTRIM(RTRIM(PRODUTO)) IN (${placeholders})
        GROUP BY LTRIM(RTRIM(PRODUTO)), LTRIM(RTRIM(CAST(COR_PRODUTO AS VARCHAR(20))))
      `);
      return result.recordset;
    });

    for (const row of rows) {
      const desc = String(row.DESC_COR ?? '').trim();
      if (!desc) continue;
      lookup.set(buildProdutoAgrupadoCorLookupKey(row.PRODUTO, row.COR_PRODUTO), desc);
    }
  }

  return lookup;
}
