import { withRequest } from '@/lib/db/connection';
import { chaveColisao, type ColisoesCor } from '@/lib/utils/cor-chave';

/**
 * Produtos com '06' e '6' (ou '01' e '1'...) cadastrados como cores DIFERENTES
 * em PRODUTO_CORES. A lista é minúscula (1 produto em 04/12/2026: 28.14.15) e
 * muda só quando alguém cadastra cor, então fica em memória por alguns minutos.
 * Regra completa em lib/utils/cor-chave.ts.
 *
 * Sem 'server-only' de propósito: os repositórios que usam isto também rodam em
 * scripts de Node.
 */
const TTL_MS = 10 * 60 * 1000;

type Cache = { em: number; colisoes: Set<string>; produtos: Set<string> };
let cache: Cache | null = null;
let carregando: Promise<Cache | null> | null = null;

function recarregar(): Promise<Cache | null> {
  if (carregando) return carregando;
  carregando = (async () => {
    try {
      const rows = await withRequest(async (req) => {
        const r = await req.query<{ PRODUTO: string; COR: string }>(`
          SELECT LTRIM(RTRIM(PRODUTO)) AS PRODUTO, LTRIM(RTRIM(COR_PRODUTO)) AS COR
            FROM PRODUTO_CORES WITH (NOLOCK)
           WHERE TRY_CONVERT(INT, COR_PRODUTO) IS NOT NULL
             AND EXISTS (SELECT 1 FROM PRODUTO_CORES x WITH (NOLOCK)
                          WHERE x.PRODUTO = PRODUTO_CORES.PRODUTO
                            AND x.COR_PRODUTO <> PRODUTO_CORES.COR_PRODUTO
                            AND TRY_CONVERT(INT, x.COR_PRODUTO) = TRY_CONVERT(INT, PRODUTO_CORES.COR_PRODUTO))
        `);
        return r.recordset;
      });
      cache = {
        em: Date.now(),
        colisoes: new Set(rows.map((r) => chaveColisao(r.PRODUTO, r.COR))),
        produtos: new Set(rows.map((r) => r.PRODUTO.trim())),
      };
      return cache;
    } catch (error) {
      // Mantém o cache velho, se houver; sem ele, o SQL usa a checagem completa.
      console.error('[cor-colisoes] falha ao carregar', error);
      return cache;
    } finally {
      carregando = null;
    }
  })();
  return carregando;
}

export async function carregarColisoesCor(): Promise<ColisoesCor> {
  if (cache && Date.now() - cache.em < TTL_MS) return cache.colisoes;
  const c = await recarregar();
  return c?.colisoes ?? new Set<string>();
}

/** Último conjunto carregado (síncrono). Chame `carregarColisoesCor` antes no fluxo. */
export function colisoesCorAtuais(): ColisoesCor {
  return cache?.colisoes ?? new Set<string>();
}

/**
 * Condição SQL que completa o "OR TRY_CONVERT(INT, A) = TRY_CONVERT(INT, B)" dos
 * joins de cor: o '06' = '6' só vale fora dos produtos com as duas formas
 * cadastradas (nesses, só a cor exata casa).
 *
 * Com a lista em memória vira `produto NOT IN ('28.14.15')` — barato em consulta
 * grande. Antes da 1ª carga (ou se ela falhar) devolve a checagem completa no
 * PRODUTO_CORES, que é correta mas pesada, e dispara a carga.
 */
export function corSemColisaoSql(produto: string, corA: string, corB: string): string {
  if (!cache || Date.now() - cache.em >= TTL_MS) void recarregar();
  if (!cache) {
    return `NOT EXISTS (SELECT 1 FROM PRODUTO_CORES cz1 WITH (NOLOCK) JOIN PRODUTO_CORES cz2 WITH (NOLOCK) ON cz2.PRODUTO = cz1.PRODUTO WHERE cz1.PRODUTO = ${produto} AND cz1.COR_PRODUTO = ${corA} AND cz2.COR_PRODUTO = ${corB})`;
  }
  if (cache.produtos.size === 0) return '1 = 1';
  const lista = [...cache.produtos].map((p) => `'${p.replace(/'/g, "''")}'`).join(', ');
  return `${produto} NOT IN (${lista})`;
}
