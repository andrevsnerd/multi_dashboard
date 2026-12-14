import 'server-only';

import sql from 'mssql';

import { withRequest } from '@/lib/db/connection';

/**
 * CUSTO ATUAL de produto × cor — fonte única para o MCP (e quem mais precisar).
 *
 * Regra (a mesma do CMV validado em lib/shopify/cmv.ts e do Gerador, que usa o custo do
 * cadastro e não o da época da venda):
 *   custo = PRODUTO_CORES.CUSTO_REPOSICAO1 da cor, quando > 0;
 *           senão PRODUTOS.CUSTO_REPOSICAO1;
 *           0 nos dois → null (sem custo cadastrado).
 * O custo por cor existe porque produto em modo cor (VARIA_PRECO_COR = 1) guarda o custo de
 * cada cor em PRODUTO_CORES e pode ter o do produto diferente (ou zerado).
 *
 * O custo GRAVADO na venda (LOJA_VENDA_PRODUTO.CUSTO / FATURAMENTO_PROD.CUSTO_NA_DATA) é o
 * custo da ÉPOCA — só serve para histórico/CMV realizado, nunca como "custo do produto".
 */

export type OrigemCusto = 'cor' | 'produto';

export interface CustoAtualProduto {
  produto: string;
  descProduto: string;
  /** PRODUTOS.CUSTO_REPOSICAO1 (0 quando vazio). */
  custoProduto: number;
  /** PRODUTOS.PRECO_REPOSICAO_1 (preço sugerido); null quando vazio. */
  precoSugerido: number | null;
  /** VARIA_PRECO_COR ou VARIA_CUSTO_COR = 1 → custo/preço por cor. */
  variaPorCor: boolean;
  cores: Array<{ cor: string; descCor: string; custoCor: number }>;
}

export interface CustoAtual {
  produto: string;
  cor: string | null;
  descProduto: string;
  descCor: string | null;
  /** Custo atual (regra acima). null = sem custo cadastrado. */
  custo: number | null;
  origem: OrigemCusto | null;
  precoSugerido: number | null;
}

const up = (s: unknown) => String(s ?? '').trim().toUpperCase();
/** "06" e "6" são a mesma cor (o código de cor é numérico na maioria dos produtos). */
const corKey = (s: unknown) => {
  const c = up(s);
  return /^\d+$/.test(c) ? String(Number(c)) : c;
};
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const r2 = (v: number) => Math.round(v * 100) / 100;

/** Custo e cores de cada produto (lotes de 500 — limite de parâmetros do IN). */
export async function fetchCustosProdutos(produtos: string[]): Promise<Map<string, CustoAtualProduto>> {
  const out = new Map<string, CustoAtualProduto>();
  const lista = [...new Set(produtos.map(up).filter(Boolean))];
  for (let i = 0; i < lista.length; i += 500) {
    const lote = lista.slice(i, i + 500);
    await withRequest(async (request) => {
      lote.forEach((p, k) => request.input(`p${k}`, sql.VarChar, p));
      const ph = lote.map((_, k) => `@p${k}`).join(', ');
      const rp = await request.query<Record<string, unknown>>(`
        SELECT UPPER(LTRIM(RTRIM(PRODUTO))) AS PRODUTO,
               LTRIM(RTRIM(ISNULL(DESC_PRODUTO, ''))) AS DESC_PRODUTO,
               ISNULL(CUSTO_REPOSICAO1, 0) AS CUSTO,
               ISNULL(PRECO_REPOSICAO_1, 0) AS PRECO,
               CASE WHEN CAST(ISNULL(VARIA_PRECO_COR, 0) AS INT) = 1
                      OR CAST(ISNULL(VARIA_CUSTO_COR, 0) AS INT) = 1 THEN 1 ELSE 0 END AS VARIA
          FROM PRODUTOS WITH (NOLOCK)
         WHERE UPPER(LTRIM(RTRIM(PRODUTO))) IN (${ph})`);
      for (const r of rp.recordset) {
        const preco = num(r.PRECO);
        out.set(String(r.PRODUTO), {
          produto: String(r.PRODUTO),
          descProduto: String(r.DESC_PRODUTO ?? ''),
          custoProduto: r2(num(r.CUSTO)),
          precoSugerido: preco > 0 ? r2(preco) : null,
          variaPorCor: num(r.VARIA) === 1,
          cores: [],
        });
      }
      const rc = await request.query<Record<string, unknown>>(`
        SELECT UPPER(LTRIM(RTRIM(PRODUTO))) AS PRODUTO, LTRIM(RTRIM(COR_PRODUTO)) AS COR,
               LTRIM(RTRIM(ISNULL(DESC_COR_PRODUTO, ''))) AS DESC_COR, ISNULL(CUSTO_REPOSICAO1, 0) AS CUSTO
          FROM PRODUTO_CORES WITH (NOLOCK)
         WHERE UPPER(LTRIM(RTRIM(PRODUTO))) IN (${ph})
         ORDER BY PRODUTO, COR_PRODUTO`);
      for (const r of rc.recordset) {
        out.get(String(r.PRODUTO))?.cores.push({
          cor: String(r.COR ?? ''),
          descCor: String(r.DESC_COR ?? ''),
          custoCor: r2(num(r.CUSTO)),
        });
      }
    });
  }
  return out;
}

/** Aplica a regra de custo atual a um produto já carregado (cor opcional). */
export function custoDaCor(p: CustoAtualProduto, cor?: string | null): CustoAtual {
  const c = cor != null && String(cor).trim() !== '' ? p.cores.find((x) => corKey(x.cor) === corKey(cor)) : undefined;
  let custo: number | null = null;
  let origem: OrigemCusto | null = null;
  if (c && c.custoCor > 0) {
    custo = c.custoCor;
    origem = 'cor';
  } else if (p.custoProduto > 0) {
    custo = p.custoProduto;
    origem = 'produto';
  }
  return {
    produto: p.produto,
    cor: c ? c.cor : cor != null && String(cor).trim() !== '' ? String(cor).trim() : null,
    descProduto: p.descProduto,
    descCor: c ? c.descCor : null,
    custo,
    origem,
    precoSugerido: p.precoSugerido,
  };
}

/** Chave estável produto×cor para casar resultados ("06" = "6"). */
export function chaveCusto(produto: string, cor?: string | null): string {
  return `${up(produto)}|${cor == null ? '' : corKey(cor)}`;
}

/**
 * Custo atual de vários produto×cor de uma vez. Devolve um Map por `chaveCusto`;
 * produto inexistente no Linx fica fora do Map.
 */
export async function fetchCustoAtual(
  alvos: Array<{ produto: string; cor?: string | null }>
): Promise<Map<string, CustoAtual>> {
  const produtos = await fetchCustosProdutos(alvos.map((a) => a.produto));
  const out = new Map<string, CustoAtual>();
  for (const a of alvos) {
    const p = produtos.get(up(a.produto));
    if (p) out.set(chaveCusto(a.produto, a.cor), custoDaCor(p, a.cor));
  }
  return out;
}

/**
 * Código de barras (inclui o código curto, que é o SKU do Shopify) → produto × cor,
 * via PRODUTOS_BARRA. Busca exata, lotes de 500.
 */
export async function resolverCodigosBarra(
  codigos: string[]
): Promise<Map<string, { produto: string; cor: string; tamanho: number | null }>> {
  const out = new Map<string, { produto: string; cor: string; tamanho: number | null }>();
  const lista = [...new Set(codigos.map((c) => String(c ?? '').trim()).filter(Boolean))];
  for (let i = 0; i < lista.length; i += 500) {
    const lote = lista.slice(i, i + 500);
    await withRequest(async (request) => {
      lote.forEach((c, k) => request.input(`c${k}`, sql.VarChar, c));
      const ph = lote.map((_, k) => `@c${k}`).join(', ');
      const r = await request.query<Record<string, unknown>>(`
        SELECT LTRIM(RTRIM(CODIGO_BARRA)) AS CB, UPPER(LTRIM(RTRIM(PRODUTO))) AS PRODUTO,
               LTRIM(RTRIM(ISNULL(COR_PRODUTO, ''))) AS COR, TAMANHO
          FROM PRODUTOS_BARRA WITH (NOLOCK)
         WHERE LTRIM(RTRIM(CODIGO_BARRA)) IN (${ph})`);
      for (const row of r.recordset) {
        out.set(String(row.CB), {
          produto: String(row.PRODUTO),
          cor: String(row.COR ?? ''),
          tamanho: row.TAMANHO == null ? null : num(row.TAMANHO),
        });
      }
    });
  }
  return out;
}
