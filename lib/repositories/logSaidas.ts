import { withRequest } from "@/lib/db/connection";
import sql from "mssql";
import { corSemColisaoSql } from '@/lib/server/cor-colisoes';

export interface LogSaidaRow {
  romaneio: string;
  filialOrigem: string;
  filialDestino: string;
  filialOrigemCodigo?: string;
  filialDestinoCodigo?: string;
  dataEmissao: string;
  dataDigitacao?: string;
  responsavel: string;
  observacao: string;
  qtdProdutos: number;
  qtdItens: number;
  status: string;
  tipoRomaneio: string;
}

function buildSearchConfig(searchTerm = "") {
  const search = searchTerm.trim();
  if (!search) {
    return {
      hasSearch: false,
      isRomaneioSearch: false,
      like: "",
      exactRomaneio: "",
    };
  }

  const digits = search.replace(/\D/g, "");
  const exactRomaneio = digits ? digits.padStart(6, "0") : search;
  const isRomaneioSearch = digits.length >= 4 && /^[A-Za-z]?\d[\d\s.-]*$/.test(search);

  return {
    hasSearch: true,
    isRomaneioSearch,
    like: `%${search}%`,
    exactRomaneio,
  };
}

export async function fetchLogSaidas(
  limit = 200,
  dias = 90,
  searchTerm = "",
  filiais: string[] = []
): Promise<LogSaidaRow[]> {
  const limitClamp = Math.min(Math.max(limit || 200, 1), 1000);
  const diasClamp = Math.min(Math.max(dias || 30, 1), 365);
  const searchConfig = buildSearchConfig(searchTerm);

  // Filtro de filiais (origem) aplicado DENTRO do SQL, antes do TOP — evita que o teto
  // de linhas seja compartilhado entre empresas (NERD + SCARFME). Match por nome, igual
  // ao filtro da rota (trim + upper; sem colapsar espaço interno, pois config e DB já
  // estão padronizados — ex.: Galeão com 2 espaços).
  const filiaisNorm = Array.from(
    new Set((filiais || []).map((f) => (f || "").trim().toUpperCase()).filter(Boolean))
  );
  const hasFilialFilter = filiaisNorm.length > 0;
  const filialParams = filiaisNorm.map((_, i) => `@fil${i}`).join(", ");
  const filialFilterEstoque = hasFilialFilter
    ? `AND UPPER(LTRIM(RTRIM(ISNULL(es.FILIAL, '')))) IN (${filialParams})`
    : "";
  const filialFilterLoja = hasFilialFilter
    ? `AND UPPER(LTRIM(RTRIM(ISNULL(s.FILIAL, '')))) IN (${filialParams})`
    : "";
  const useDateFilter = !searchConfig.isRomaneioSearch;
  const dateFilterEstoque = useDateFilter
    ? `AND es.EMISSAO >= DATEADD(DAY, -${diasClamp}, GETDATE())`
    : "";
  const dateFilterLoja = useDateFilter
    ? `AND s.EMISSAO >= DATEADD(DAY, -${diasClamp}, GETDATE())`
    : "";
  const searchFilterEstoque = searchConfig.hasSearch
    ? `
          AND (
            LTRIM(RTRIM(es.ROMANEIO_PRODUTO)) = @searchExactRomaneio
            OR LTRIM(RTRIM(es.ROMANEIO_PRODUTO)) LIKE @searchLike
            OR LTRIM(RTRIM(ISNULL(es.FILIAL, ''))) LIKE @searchLike
            OR LTRIM(RTRIM(ISNULL(es.FILIAL_DESTINO, ''))) LIKE @searchLike
            OR LTRIM(RTRIM(ISNULL(fo.FILIAL, ''))) LIKE @searchLike
            OR LTRIM(RTRIM(ISNULL(fd.FILIAL, ''))) LIKE @searchLike
            OR LTRIM(RTRIM(ISNULL(es.RESPONSAVEL, ''))) LIKE @searchLike
            OR LTRIM(RTRIM(ISNULL(es.TIPO_ROMANEIO, ''))) LIKE @searchLike
            OR LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR(MAX), es.OBS), ''))) LIKE @searchLike
          )
        `
    : "";
  const searchFilterLoja = searchConfig.hasSearch
    ? `
          AND (
            LTRIM(RTRIM(s.ROMANEIO_PRODUTO)) = @searchExactRomaneio
            OR LTRIM(RTRIM(s.ROMANEIO_PRODUTO)) LIKE @searchLike
            OR LTRIM(RTRIM(ISNULL(s.FILIAL, ''))) LIKE @searchLike
            OR LTRIM(RTRIM(ISNULL(s.FILIAL_DESTINO, ''))) LIKE @searchLike
            OR LTRIM(RTRIM(ISNULL(fo2.FILIAL, ''))) LIKE @searchLike
            OR LTRIM(RTRIM(ISNULL(fd2.FILIAL, ''))) LIKE @searchLike
            OR LTRIM(RTRIM(ISNULL(s.RESPONSAVEL, ''))) LIKE @searchLike
            OR LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR(MAX), s.OBS), ''))) LIKE @searchLike
          )
        `
    : "";

  const saidas = await withRequest(async (req) => {
    if (searchConfig.hasSearch) {
      req.input("searchLike", sql.VarChar, searchConfig.like);
      req.input("searchExactRomaneio", sql.VarChar, searchConfig.exactRomaneio);
    }
    if (hasFilialFilter) {
      filiaisNorm.forEach((f, i) => req.input(`fil${i}`, sql.VarChar, f));
    }

    const query = `
      SELECT TOP (${limitClamp}) * FROM (
        SELECT
          es.ROMANEIO_PRODUTO,
          es.FILIAL AS FILIAL_ORIGEM,
          LTRIM(RTRIM(ISNULL(es.FILIAL_DESTINO, ''))) AS FILIAL_DESTINO,
          LTRIM(RTRIM(ISNULL(fo.COD_FILIAL, es.FILIAL))) AS FILIAL_ORIGEM_CODIGO,
          LTRIM(RTRIM(ISNULL(fd.COD_FILIAL, es.FILIAL_DESTINO))) AS FILIAL_DESTINO_CODIGO,
          es.EMISSAO,
          es.DATA_DIGITACAO,
          (CONVERT(VARCHAR(10), es.EMISSAO, 120) + 'T' + CONVERT(VARCHAR(8), es.EMISSAO, 108)) AS EMISSAO_STR,
          CASE
            WHEN es.DATA_DIGITACAO IS NOT NULL
            THEN (CONVERT(VARCHAR(10), es.DATA_DIGITACAO, 120) + 'T' + CONVERT(VARCHAR(8), es.DATA_DIGITACAO, 108))
            ELSE NULL
          END AS DATA_DIGITACAO_STR,
          es.RESPONSAVEL,
          ISNULL(es.OBS, '') AS OBS,
          ISNULL(es.TIPO_ROMANEIO, '') AS TIPO_ROMANEIO,
          (SELECT COUNT(*) FROM ESTOQUE_PROD1_SAI ep WITH (NOLOCK)
           WHERE ep.ROMANEIO_PRODUTO = es.ROMANEIO_PRODUTO AND ep.FILIAL = es.FILIAL) AS QTD_PRODUTOS,
          (SELECT ISNULL(SUM(ep.QTDE), 0) FROM ESTOQUE_PROD1_SAI ep WITH (NOLOCK)
           WHERE ep.ROMANEIO_PRODUTO = es.ROMANEIO_PRODUTO AND ep.FILIAL = es.FILIAL) AS QTD_ITENS
        FROM ESTOQUE_PROD_SAI es WITH (NOLOCK)
        LEFT JOIN FILIAIS fo WITH (NOLOCK)
          ON LTRIM(RTRIM(ISNULL(fo.COD_FILIAL, ''))) = LTRIM(RTRIM(ISNULL(es.FILIAL, '')))
          OR LTRIM(RTRIM(ISNULL(fo.FILIAL, ''))) = LTRIM(RTRIM(ISNULL(es.FILIAL, '')))
        LEFT JOIN FILIAIS fd WITH (NOLOCK)
          ON LTRIM(RTRIM(ISNULL(fd.COD_FILIAL, ''))) = LTRIM(RTRIM(ISNULL(es.FILIAL_DESTINO, '')))
          OR LTRIM(RTRIM(ISNULL(fd.FILIAL, ''))) = LTRIM(RTRIM(ISNULL(es.FILIAL_DESTINO, '')))
        WHERE 1 = 1
          -- Saída cancelada (LOJA_SAIDAS.SAIDA_CANCELADA) sai da lista, igual ao ramo de baixo:
          -- o estoque já voltou à origem por ajuste e o destino não pode mais confirmar.
          AND NOT EXISTS (
            SELECT 1 FROM LOJA_SAIDAS lsc WITH (NOLOCK)
            WHERE lsc.ROMANEIO_PRODUTO = es.ROMANEIO_PRODUTO
              AND lsc.FILIAL = es.FILIAL
              AND lsc.SAIDA_CANCELADA = 1
          )
          ${dateFilterEstoque}
          ${searchFilterEstoque}
          ${filialFilterEstoque}

        UNION ALL

        SELECT
          s.ROMANEIO_PRODUTO,
          s.FILIAL AS FILIAL_ORIGEM,
          LTRIM(RTRIM(ISNULL(s.FILIAL_DESTINO, ''))) AS FILIAL_DESTINO,
          LTRIM(RTRIM(ISNULL(fo2.COD_FILIAL, s.FILIAL))) AS FILIAL_ORIGEM_CODIGO,
          LTRIM(RTRIM(ISNULL(fd2.COD_FILIAL, s.FILIAL_DESTINO))) AS FILIAL_DESTINO_CODIGO,
          s.EMISSAO,
          NULL AS DATA_DIGITACAO,
          (CONVERT(VARCHAR(10), s.EMISSAO, 120) + 'T' + CONVERT(VARCHAR(8), s.EMISSAO, 108)) AS EMISSAO_STR,
          NULL AS DATA_DIGITACAO_STR,
          s.RESPONSAVEL,
          ISNULL(s.OBS, '') AS OBS,
          '' AS TIPO_ROMANEIO,
          ISNULL((
            SELECT COUNT(*) FROM LOJA_SAIDAS_PRODUTO sp WITH (NOLOCK)
            WHERE sp.ROMANEIO_PRODUTO = s.ROMANEIO_PRODUTO AND sp.FILIAL = s.FILIAL
          ), (
            SELECT COUNT(*) FROM ESTOQUE_PROD1_SAI ep WITH (NOLOCK)
            WHERE ep.ROMANEIO_PRODUTO = s.ROMANEIO_PRODUTO AND ep.FILIAL = s.FILIAL
          )) AS QTD_PRODUTOS,
          ISNULL((
            SELECT ISNULL(SUM(sp.QTDE_SAIDA), 0) FROM LOJA_SAIDAS_PRODUTO sp WITH (NOLOCK)
            WHERE sp.ROMANEIO_PRODUTO = s.ROMANEIO_PRODUTO AND sp.FILIAL = s.FILIAL
          ), (
            SELECT ISNULL(SUM(ep.QTDE), 0) FROM ESTOQUE_PROD1_SAI ep WITH (NOLOCK)
            WHERE ep.ROMANEIO_PRODUTO = s.ROMANEIO_PRODUTO AND ep.FILIAL = s.FILIAL
          )) AS QTD_ITENS
        FROM LOJA_SAIDAS s WITH (NOLOCK)
        LEFT JOIN FILIAIS fo2 WITH (NOLOCK)
          ON LTRIM(RTRIM(ISNULL(fo2.COD_FILIAL, ''))) = LTRIM(RTRIM(ISNULL(s.FILIAL, '')))
          OR LTRIM(RTRIM(ISNULL(fo2.FILIAL, ''))) = LTRIM(RTRIM(ISNULL(s.FILIAL, '')))
        LEFT JOIN FILIAIS fd2 WITH (NOLOCK)
          ON LTRIM(RTRIM(ISNULL(fd2.COD_FILIAL, ''))) = LTRIM(RTRIM(ISNULL(s.FILIAL_DESTINO, '')))
          OR LTRIM(RTRIM(ISNULL(fd2.FILIAL, ''))) = LTRIM(RTRIM(ISNULL(s.FILIAL_DESTINO, '')))
        WHERE NOT EXISTS (
          SELECT 1 FROM ESTOQUE_PROD_SAI es2 WITH (NOLOCK)
          WHERE es2.ROMANEIO_PRODUTO = s.ROMANEIO_PRODUTO
            AND LTRIM(RTRIM(ISNULL(es2.FILIAL, ''))) = LTRIM(RTRIM(ISNULL(s.FILIAL, '')))
        )
        AND (s.SAIDA_CANCELADA = 0 OR s.SAIDA_CANCELADA IS NULL)
        ${dateFilterLoja}
        ${searchFilterLoja}
        ${filialFilterLoja}
      ) AS unificado
      ORDER BY EMISSAO DESC, ROMANEIO_PRODUTO DESC
    `;

    const result = await req.query<{
      ROMANEIO_PRODUTO: string;
      FILIAL_ORIGEM: string;
      FILIAL_DESTINO: string | null;
      FILIAL_ORIGEM_CODIGO: string | null;
      FILIAL_DESTINO_CODIGO: string | null;
      EMISSAO: Date;
      DATA_DIGITACAO: Date | null;
      EMISSAO_STR: string;
      DATA_DIGITACAO_STR: string | null;
      RESPONSAVEL: string | null;
      OBS: string | null;
      QTD_PRODUTOS: number;
      QTD_ITENS: number;
      TIPO_ROMANEIO: string | null;
    }>(query);

    const rows = result.recordset;
    return rows.map((row) => ({
      romaneio: row.ROMANEIO_PRODUTO?.toString().trim() || "",
      filialOrigem: row.FILIAL_ORIGEM?.toString().trim() || "",
      filialDestino: row.FILIAL_DESTINO?.toString().trim() || "—",
      filialOrigemCodigo: row.FILIAL_ORIGEM_CODIGO?.toString().trim() || "",
      filialDestinoCodigo: row.FILIAL_DESTINO_CODIGO?.toString().trim() || "",
      dataEmissao:
        row.EMISSAO_STR != null && String(row.EMISSAO_STR).trim() !== ""
          ? String(row.EMISSAO_STR).trim()
          : row.EMISSAO
            ? new Date(row.EMISSAO).toISOString()
            : "",
      dataDigitacao:
        row.DATA_DIGITACAO_STR != null && String(row.DATA_DIGITACAO_STR).trim() !== ""
          ? String(row.DATA_DIGITACAO_STR).trim()
          : row.DATA_DIGITACAO
            ? new Date(row.DATA_DIGITACAO).toISOString()
            : undefined,
      responsavel: row.RESPONSAVEL?.toString().trim() || "",
      observacao: row.OBS?.toString().trim() || "",
      qtdProdutos: row.QTD_PRODUTOS || 0,
      qtdItens: row.QTD_ITENS || 0,
      status: "Concluída",
      tipoRomaneio: row.TIPO_ROMANEIO?.toString().trim() || "",
    }));
  });

  return saidas;
}

/**
 * Quantidade de cada produto×cor nos romaneios de saída informados, por
 * "romaneio|filial de origem" → "produto|cor" → qtde. É o lado Linx da
 * conferência gravada na confirmação (lib/server/romaneio-conferencia.ts).
 * Mesma origem das linhas do fetchLogSaidas: ESTOQUE_PROD1_SAI e, para a saída de
 * loja sem romaneio de estoque, LOJA_SAIDAS_PRODUTO.
 */
export async function fetchQtdeItensSaidas(
  romaneios: string[],
  filiais: string[]
): Promise<Map<string, Map<string, number>>> {
  const roms = Array.from(new Set(romaneios.map((r) => (r || "").trim()).filter(Boolean)));
  const fils = Array.from(new Set(filiais.map((f) => (f || "").trim().toUpperCase()).filter(Boolean)));
  const mapa = new Map<string, Map<string, number>>();
  if (roms.length === 0 || fils.length === 0) return mapa;

  // Linhas de estoque ganham das de loja na mesma saída (nunca soma as duas).
  const fonteDe = new Map<string, "EST" | "LOJA">();
  const CHUNK = 500;
  for (let i = 0; i < roms.length; i += CHUNK) {
    const lote = roms.slice(i, i + CHUNK);
    const rows = await withRequest(async (req) => {
      lote.forEach((r, j) => req.input(`rom${j}`, sql.VarChar, r));
      fils.forEach((f, j) => req.input(`fil${j}`, sql.VarChar, f));
      const romParams = lote.map((_, j) => `@rom${j}`).join(", ");
      const filParams = fils.map((_, j) => `@fil${j}`).join(", ");
      const result = await req.query<{
        FONTE: "EST" | "LOJA";
        ROMANEIO_PRODUTO: string;
        FILIAL: string;
        PRODUTO: string;
        COR_PRODUTO: string | null;
        QTDE: number | null;
      }>(`
        SELECT 'EST' AS FONTE, ep.ROMANEIO_PRODUTO, ep.FILIAL, ep.PRODUTO, ep.COR_PRODUTO, SUM(ep.QTDE) AS QTDE
        FROM ESTOQUE_PROD1_SAI ep WITH (NOLOCK)
        WHERE ep.ROMANEIO_PRODUTO IN (${romParams})
          AND UPPER(LTRIM(RTRIM(ISNULL(ep.FILIAL, '')))) IN (${filParams})
        GROUP BY ep.ROMANEIO_PRODUTO, ep.FILIAL, ep.PRODUTO, ep.COR_PRODUTO
        UNION ALL
        SELECT 'LOJA', sp.ROMANEIO_PRODUTO, sp.FILIAL, sp.PRODUTO, sp.COR_PRODUTO, SUM(sp.QTDE_SAIDA)
        FROM LOJA_SAIDAS_PRODUTO sp WITH (NOLOCK)
        WHERE sp.ROMANEIO_PRODUTO IN (${romParams})
          AND UPPER(LTRIM(RTRIM(ISNULL(sp.FILIAL, '')))) IN (${filParams})
        GROUP BY sp.ROMANEIO_PRODUTO, sp.FILIAL, sp.PRODUTO, sp.COR_PRODUTO
      `);
      return result.recordset;
    });

    for (const row of rows) {
      const chave = `${(row.ROMANEIO_PRODUTO || "").trim()}|${(row.FILIAL || "").trim().toUpperCase()}`;
      const fonte = fonteDe.get(chave);
      if (fonte === "EST" && row.FONTE === "LOJA") continue;
      if (fonte === "LOJA" && row.FONTE === "EST") mapa.delete(chave);
      fonteDe.set(chave, row.FONTE);
      const itens = mapa.get(chave) ?? new Map<string, number>();
      const item = `${(row.PRODUTO || "").trim()}|${(row.COR_PRODUTO || "").trim()}`;
      itens.set(item, (itens.get(item) ?? 0) + (Number(row.QTDE) || 0));
      mapa.set(chave, itens);
    }
  }
  return mapa;
}

export interface DefeitoItem {
  produto: string;
  descricao: string;
  cor?: string;
  corCodigo?: string;
  filialOrigem: string;
  quantidade: number;
  /** Preço de venda sugerido cadastrado (PRODUTOS.PRECO_REPOSICAO_1). */
  precoSugerido: number;
  /** quantidade × precoSugerido. */
  valorSugerido: number;
}

export interface DefeitosResult {
  itens: DefeitoItem[];
  totalQuantidade: number;
  totalValor: number;
  /** Linhas (produto×cor[×filial]) distintas com defeito — pode exceder os itens listados. */
  totalItens: number;
  itensListados: number;
}

export interface DefeitosParams {
  /** Filiais de ORIGEM válidas da empresa (escopo inventory) — evita vazar entre empresas. */
  filiaisOrigem: string[];
  /** Nome da filial de DESTINO de defeito (ex.: "NERD DEFEITOS", "BAZAR SCARF ME"). */
  defeitoFilialDestino: string;
  range: { start: Date; end: Date };
  /** Restringe a UMA filial de origem (loja). */
  filialOrigem?: string | null;
  /** Filtra pelo responsável do romaneio (quem registrou) — LIKE. */
  responsavel?: string;
  produtoId?: string;
  produtoSearchTerm?: string;
  /** Quebra por cor (padrão true → uma linha por produto×cor). */
  porCor?: boolean;
  limit?: number;
}

/**
 * Itens enviados para DEFEITO (ex.: filial "NERD DEFEITOS" / "BAZAR SCARF ME") —
 * romaneios de SAÍDA com tipo "DEFEITO" OU destino na filial de defeito. Agrega por
 * produto×cor (por padrão) trazendo quantidade, preço sugerido (PRECO_REPOSICAO_1) e
 * valor sugerido (qtd × preço). Devolve também os totais (quantidade e valor) do
 * recorte inteiro, sem o teto da lista. Filtros: filial de origem (loja), responsável,
 * produto/busca. Fonte: ESTOQUE_PROD_SAI + ESTOQUE_PROD1_SAI.
 */
export async function fetchDefeitos(params: DefeitosParams): Promise<DefeitosResult> {
  const {
    filiaisOrigem,
    defeitoFilialDestino,
    range,
    filialOrigem,
    responsavel,
    produtoId,
    produtoSearchTerm,
    porCor = true,
    limit = 200,
  } = params;

  const destino = (defeitoFilialDestino || "").trim().toUpperCase();
  const escopo = Array.from(
    new Set((filiaisOrigem || []).map((f) => (f || "").trim().toUpperCase()).filter(Boolean))
  );
  const topClamp = Math.min(Math.max(limit || 200, 1), 1000);

  return withRequest(async (req) => {
    req.input("startDate", sql.DateTime, range.start);
    req.input("endDate", sql.DateTime, range.end);
    req.input("defeitoDestino", sql.VarChar, destino);

    // Escopo de origem (empresa). Sem escopo, não filtra por empresa (evita resultado vazio indevido).
    let escopoFilter = "";
    if (escopo.length > 0) {
      escopo.forEach((f, i) => req.input(`org${i}`, sql.VarChar, f));
      escopoFilter = `AND UPPER(LTRIM(RTRIM(ISNULL(s.FILIAL, '')))) IN (${escopo.map((_, i) => `@org${i}`).join(", ")})`;
    }

    let filialOrigemFilter = "";
    if (filialOrigem && filialOrigem.trim()) {
      req.input("filialOrigem", sql.VarChar, filialOrigem.trim().toUpperCase());
      filialOrigemFilter = `AND UPPER(LTRIM(RTRIM(ISNULL(s.FILIAL, '')))) = @filialOrigem`;
    }

    let responsavelFilter = "";
    if (responsavel && responsavel.trim()) {
      req.input("responsavel", sql.VarChar, `%${responsavel.trim()}%`);
      responsavelFilter = `AND LTRIM(RTRIM(ISNULL(s.RESPONSAVEL, ''))) LIKE @responsavel`;
    }

    let produtoFilter = "";
    if (produtoId && produtoId.trim()) {
      req.input("produtoId", sql.VarChar, produtoId.trim());
      produtoFilter = "AND p.PRODUTO = @produtoId";
    } else if ((produtoSearchTerm?.trim() ?? "").length >= 2) {
      req.input("produtoSearch", sql.VarChar, `%${(produtoSearchTerm ?? "").trim()}%`);
      produtoFilter = "AND pr.DESC_PRODUTO LIKE @produtoSearch";
    }

    const defeitoCondicao = `
      AND (
        UPPER(LTRIM(RTRIM(ISNULL(s.TIPO_ROMANEIO, '')))) = 'DEFEITO'
        OR UPPER(LTRIM(RTRIM(ISNULL(s.FILIAL_DESTINO, '')))) = @defeitoDestino
      )`;

    const precoSugeridoExpr =
      "CASE WHEN pr.PRECO_REPOSICAO_1 IS NULL OR pr.PRECO_REPOSICAO_1 = 0 THEN 0 ELSE CAST(pr.PRECO_REPOSICAO_1 AS DECIMAL(18,2)) END";

    const whereCommon = `
      WHERE s.EMISSAO >= @startDate
        AND s.EMISSAO < @endDate
        ${defeitoCondicao}
        ${escopoFilter}
        ${filialOrigemFilter}
        ${responsavelFilter}
        ${produtoFilter}
    `;

    const fromCommon = `
      FROM ESTOQUE_PROD_SAI s WITH (NOLOCK)
      JOIN ESTOQUE_PROD1_SAI p WITH (NOLOCK)
        ON s.ROMANEIO_PRODUTO = p.ROMANEIO_PRODUTO
        AND LTRIM(RTRIM(ISNULL(s.FILIAL, ''))) = LTRIM(RTRIM(ISNULL(p.FILIAL, '')))
      LEFT JOIN PRODUTOS pr WITH (NOLOCK) ON pr.PRODUTO = p.PRODUTO
    `;

    // Totais do recorte inteiro (sem teto de linhas).
    const totalQuery = `
      SELECT
        SUM(ISNULL(p.QTDE, 0)) AS totalQuantidade,
        SUM(ISNULL(p.QTDE, 0) * (${precoSugeridoExpr})) AS totalValor,
        COUNT(*) AS linhas
      ${fromCommon}
      ${whereCommon}
    `;

    const corCodigoSelect = porCor ? "p.COR_PRODUTO AS corCodigo," : "'' AS corCodigo,";
    const corDescSelect = porCor ? "MAX(ISNULL(c.DESC_COR, '')) AS cor," : "'' AS cor,";
    const groupBy = porCor ? "p.PRODUTO, p.COR_PRODUTO" : "p.PRODUTO";

    const listQuery = `
      SELECT TOP (${topClamp})
        p.PRODUTO AS produto,
        MAX(ISNULL(pr.DESC_PRODUTO, '')) AS descricao,
        ${corCodigoSelect}
        ${corDescSelect}
        MAX(LTRIM(RTRIM(ISNULL(s.FILIAL, '')))) AS filialOrigem,
        SUM(ISNULL(p.QTDE, 0)) AS quantidade,
        MAX(${precoSugeridoExpr}) AS precoSugerido
      ${fromCommon}
      ${porCor ? `LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) c ON RTRIM(LTRIM(c.PRODUTO)) = RTRIM(LTRIM(p.PRODUTO))
         AND (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(p.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, p.COR_PRODUTO) AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `p.COR_PRODUTO`)}))` : ""}
      ${whereCommon}
      GROUP BY ${groupBy}
      ORDER BY quantidade DESC
    `;

    const totalResult = await req.query<{
      totalQuantidade: number | null;
      totalValor: number | null;
      linhas: number | null;
    }>(totalQuery);

    const listResult = await req.query<{
      produto: string;
      descricao: string;
      corCodigo: string;
      cor: string;
      filialOrigem: string;
      quantidade: number | null;
      precoSugerido: number | null;
    }>(listQuery);

    const totalRow = totalResult.recordset[0];
    const itens: DefeitoItem[] = listResult.recordset.map((row) => {
      const quantidade = Number(row.quantidade ?? 0);
      const precoSugerido = Number(row.precoSugerido ?? 0);
      return {
        produto: (row.produto ?? "").trim(),
        descricao: row.descricao?.trim() || "SEM DESCRIÇÃO",
        cor: row.cor?.trim() || undefined,
        corCodigo: row.corCodigo?.trim() || undefined,
        filialOrigem: row.filialOrigem?.trim() || "",
        quantidade,
        precoSugerido,
        valorSugerido: Number((quantidade * precoSugerido).toFixed(2)),
      };
    });

    return {
      itens,
      totalQuantidade: Number(totalRow?.totalQuantidade ?? 0),
      totalValor: Number(totalRow?.totalValor ?? 0),
      totalItens: Number(totalRow?.linhas ?? 0),
      itensListados: itens.length,
    };
  });
}

/**
 * Romaneio de saída de DEFEITO já emitido HOJE por uma filial (ou null).
 *
 * Base da TRAVA DE DEFEITO: só UM romaneio de defeito por filial por dia. Sem
 * ela cada gerente abria um romaneio por peça — dezenas de romaneios de 1 item
 * por dia, impossível de conferir na chegada.
 *
 * "Hoje" é o dia do RELÓGIO DO BANCO (`CAST(GETDATE() AS DATE)`), o mesmo que o
 * executor grava em `EMISSAO` — não o dia do processo Node (que já gravou
 * EMISSAO em UTC no passado e roda em outro fuso na Vercel).
 *
 * Conta como defeito o mesmo recorte de `fetchDefeitos`: `TIPO_ROMANEIO = 'DEFEITO'`
 * OU destino na filial de defeito da empresa. Romaneio cancelado em `LOJA_SAIDAS`
 * não conta (e romaneio EXCLUÍDO já sai da tabela, liberando o dia de novo).
 */
export interface RomaneioDefeitoDoDia {
  romaneio: string;
  filialOrigem: string;
  filialDestino: string;
  responsavel: string;
  dataEmissao: string;
  tipoRomaneio: string;
  qtdProdutos: number;
  qtdItens: number;
}

/** Colapsa espaços internos no SQL (ver Galeão RJ, com 2 espaços no nome). */
function sqlNomeNormalizado(coluna: string): string {
  return `REPLACE(REPLACE(REPLACE(UPPER(LTRIM(RTRIM(ISNULL(${coluna}, '')))), ' ', '<|>'), '>|<', ''), '<|>', ' ')`;
}

function normalizaNomeFilial(value: string | null | undefined): string {
  return (value || '').trim().replace(/\s+/g, ' ').toUpperCase();
}

export async function fetchRomaneioDefeitoDoDia(params: {
  /** Filial de origem — aceita o COD_FILIAL ou o nome da filial. */
  filialOrigem: string;
  /** Nome da filial de defeito da empresa (ex.: "NERD DEFEITOS"). Opcional. */
  defeitoFilialDestino?: string | null;
}): Promise<RomaneioDefeitoDoDia | null> {
  const filialAlvo = normalizaNomeFilial(params.filialOrigem);
  if (!filialAlvo) return null;
  const destino = normalizaNomeFilial(params.defeitoFilialDestino);

  return withRequest(async (req) => {
    req.input('filialAlvo', sql.VarChar, filialAlvo);
    if (destino) req.input('defeitoDestino', sql.VarChar, destino);

    const condicaoDefeito = destino
      ? `(UPPER(LTRIM(RTRIM(ISNULL(s.TIPO_ROMANEIO, '')))) = 'DEFEITO'
          OR ${sqlNomeNormalizado('s.FILIAL_DESTINO')} = @defeitoDestino)`
      : `UPPER(LTRIM(RTRIM(ISNULL(s.TIPO_ROMANEIO, '')))) = 'DEFEITO'`;

    const query = `
      SELECT TOP 1
        LTRIM(RTRIM(s.ROMANEIO_PRODUTO)) AS ROMANEIO,
        LTRIM(RTRIM(ISNULL(s.FILIAL, ''))) AS FILIAL_ORIGEM,
        LTRIM(RTRIM(ISNULL(s.FILIAL_DESTINO, ''))) AS FILIAL_DESTINO,
        LTRIM(RTRIM(ISNULL(s.RESPONSAVEL, ''))) AS RESPONSAVEL,
        LTRIM(RTRIM(ISNULL(s.TIPO_ROMANEIO, ''))) AS TIPO_ROMANEIO,
        (CONVERT(VARCHAR(10), s.EMISSAO, 120) + 'T' + CONVERT(VARCHAR(8), s.EMISSAO, 108)) AS EMISSAO_STR,
        (SELECT COUNT(*) FROM ESTOQUE_PROD1_SAI ep WITH (NOLOCK)
         WHERE ep.ROMANEIO_PRODUTO = s.ROMANEIO_PRODUTO AND ep.FILIAL = s.FILIAL) AS QTD_PRODUTOS,
        (SELECT ISNULL(SUM(ep.QTDE), 0) FROM ESTOQUE_PROD1_SAI ep WITH (NOLOCK)
         WHERE ep.ROMANEIO_PRODUTO = s.ROMANEIO_PRODUTO AND ep.FILIAL = s.FILIAL) AS QTD_ITENS
      FROM ESTOQUE_PROD_SAI s WITH (NOLOCK)
      LEFT JOIN FILIAIS f WITH (NOLOCK)
        ON ${sqlNomeNormalizado('f.FILIAL')} = ${sqlNomeNormalizado('s.FILIAL')}
      WHERE CAST(s.EMISSAO AS DATE) = CAST(GETDATE() AS DATE)
        AND (
          ${sqlNomeNormalizado('s.FILIAL')} = @filialAlvo
          OR UPPER(LTRIM(RTRIM(ISNULL(f.COD_FILIAL, '')))) = @filialAlvo
        )
        AND ${condicaoDefeito}
        -- Romaneio SEM item não conta: é cabeçalho órfão de execução que falhou
        -- no meio (o executor grava o cabeçalho antes dos itens). Se a trava
        -- contasse isso, uma falha de rede deixaria a loja sem enviar defeito no dia.
        AND EXISTS (
          SELECT 1 FROM ESTOQUE_PROD1_SAI ep WITH (NOLOCK)
          WHERE ep.ROMANEIO_PRODUTO = s.ROMANEIO_PRODUTO
            AND ${sqlNomeNormalizado('ep.FILIAL')} = ${sqlNomeNormalizado('s.FILIAL')}
        )
        AND NOT EXISTS (
          SELECT 1 FROM LOJA_SAIDAS ls WITH (NOLOCK)
          WHERE ls.ROMANEIO_PRODUTO = s.ROMANEIO_PRODUTO
            AND ${sqlNomeNormalizado('ls.FILIAL')} = ${sqlNomeNormalizado('s.FILIAL')}
            AND ls.SAIDA_CANCELADA = 1
        )
      ORDER BY s.EMISSAO ASC, s.ROMANEIO_PRODUTO ASC
    `;

    const result = await req.query<{
      ROMANEIO: string;
      FILIAL_ORIGEM: string;
      FILIAL_DESTINO: string | null;
      RESPONSAVEL: string | null;
      TIPO_ROMANEIO: string | null;
      EMISSAO_STR: string | null;
      QTD_PRODUTOS: number | null;
      QTD_ITENS: number | null;
    }>(query);

    const row = result.recordset[0];
    if (!row) return null;

    return {
      romaneio: row.ROMANEIO?.toString().trim() || '',
      filialOrigem: row.FILIAL_ORIGEM?.toString().trim() || '',
      filialDestino: row.FILIAL_DESTINO?.toString().trim() || '',
      responsavel: row.RESPONSAVEL?.toString().trim() || '',
      tipoRomaneio: row.TIPO_ROMANEIO?.toString().trim() || '',
      dataEmissao: row.EMISSAO_STR?.toString().trim() || '',
      qtdProdutos: Number(row.QTD_PRODUTOS ?? 0),
      qtdItens: Number(row.QTD_ITENS ?? 0),
    };
  });
}
