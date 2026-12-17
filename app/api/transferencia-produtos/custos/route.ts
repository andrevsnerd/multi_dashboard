import { NextResponse } from 'next/server';
import sql from 'mssql';

import { withRequest } from '@/lib/db/connection';
import { findUserByUsername } from '@/lib/auth/users-store';

export const maxDuration = 30;

/**
 * CUSTO dos itens da bipagem de Saídas/Entradas — só para logística e admin.
 *
 * POST /api/transferencia-produtos/custos
 *   headers: x-auth-username
 *   body:    { itens: [{ produto, cor }] }
 *   →        { custos: { "<produto>|<cor>": number } }
 *
 * Custo = o MESMO que o executor grava em `ESTOQUE_PROD1_ENT.CUSTO1` ao criar o
 * romaneio (`montarCustoEntradaSql` em lib/saida-entrada-executor.js):
 * PRODUTO_CORES.CUSTO_REPOSICAO1 da cor (cor exata primeiro, depois o
 * equivalente numérico '06' = '6'), com fallback em PRODUTOS.CUSTO_REPOSICAO1.
 * Assim o total da tela bate com o "Valor Total" do romaneio no Linx.
 *
 * Só leitura de cadastro. A função é conferida aqui no servidor: esconder na
 * tela não basta, custo é restrito.
 */

const MAX_ITENS = 2000;
const CHUNK = 300;

interface ItemEntrada {
  produto?: unknown;
  cor?: unknown;
}

function limpar(v: unknown): string {
  return v == null ? '' : String(v).trim();
}

function chaveCusto(produto: string, cor: string | null | undefined): string {
  return `${limpar(produto)}|${limpar(cor)}`;
}

export async function POST(request: Request) {
  const username = request.headers.get('x-auth-username')?.trim();
  if (!username) {
    return NextResponse.json({ error: 'Usuário não identificado.' }, { status: 401 });
  }
  const user = await findUserByUsername(username);
  if (!user || (user.role !== 'admin' && user.role !== 'logistica')) {
    return NextResponse.json({ error: 'Custo restrito à logística e ao admin.' }, { status: 403 });
  }

  let body: { itens?: ItemEntrada[] };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Corpo inválido.' }, { status: 400 });
  }

  const vistos = new Set<string>();
  const itens: Array<{ produto: string; cor: string }> = [];
  for (const it of Array.isArray(body.itens) ? body.itens : []) {
    const produto = limpar(it?.produto);
    if (!produto) continue;
    const cor = limpar(it?.cor);
    const chave = chaveCusto(produto, cor);
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    itens.push({ produto, cor });
  }
  if (itens.length > MAX_ITENS) {
    return NextResponse.json({ error: `Máximo de ${MAX_ITENS} itens por consulta.` }, { status: 400 });
  }

  const custos: Record<string, number> = {};
  try {
    for (let start = 0; start < itens.length; start += CHUNK) {
      const lote = itens.slice(start, start + CHUNK);
      const linhas = await withRequest(async (req) => {
        const valores = lote.map((it, i) => {
          req.input(`p${i}`, sql.VarChar, it.produto);
          req.input(`c${i}`, sql.VarChar, it.cor);
          return `SELECT ${i} AS IDX, @p${i} AS PRODUTO, @c${i} AS COR`;
        });
        const query = `
          ;WITH itens AS (
            ${valores.join('\n            UNION ALL ')}
          )
          SELECT
            i.IDX,
            ISNULL(NULLIF(pc.CUSTO_REPOSICAO1, 0), ISNULL(p.CUSTO_REPOSICAO1, 0)) AS CUSTO
          FROM itens i
          OUTER APPLY (
            SELECT TOP 1 c.CUSTO_REPOSICAO1
              FROM PRODUTO_CORES c WITH (NOLOCK)
             WHERE c.PRODUTO = i.PRODUTO
               AND (
                 LTRIM(RTRIM(c.COR_PRODUTO)) = i.COR
                 OR (i.COR <> '' AND TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, i.COR))
               )
             -- Cor exata primeiro: o 28.14.15 tem '01' BRANCO e '1' CANELA.
             ORDER BY CASE WHEN LTRIM(RTRIM(c.COR_PRODUTO)) = i.COR THEN 0 ELSE 1 END
          ) pc
          OUTER APPLY (
            SELECT TOP 1 pr.CUSTO_REPOSICAO1
              FROM PRODUTOS pr WITH (NOLOCK)
             WHERE pr.PRODUTO = i.PRODUTO
          ) p
        `;
        const r = await req.query<{ IDX: number; CUSTO: unknown }>(query);
        return r.recordset;
      });
      for (const row of linhas) {
        const it = lote[Number(row.IDX)];
        if (!it) continue;
        custos[chaveCusto(it.produto, it.cor)] = Number(row.CUSTO) || 0;
      }
    }
  } catch (error) {
    console.error('[transferencia-produtos/custos]', error);
    return NextResponse.json({ error: 'Falha ao consultar o custo.' }, { status: 500 });
  }

  return NextResponse.json({ custos });
}
