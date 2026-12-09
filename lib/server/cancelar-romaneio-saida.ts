import sql from 'mssql';

import { getConnectionPool, withRequest } from '@/lib/db/connection';
import { ProxyPool, shouldUseProxy } from '@/lib/db/proxy';
import { encontrarNomeContagemLivre, executarAjusteContagem } from '@/lib/ajuste-estoque-executor';
import { resolveResponsavelLinx } from '@/lib/server/responsavel-linx';
import {
  anotarObsRomaneio,
  linhaCancelamentoNoRomaneio,
  montarObsCancelamentoRomaneio,
} from '@/lib/server/obs-operacao';
import { getConfirmados } from '@/lib/utils/romaneio-confirmacao-store';

/**
 * ════════════════════════════════════════════════════════════════════════════
 *  CANCELAR ROMANEIO DE SAÍDA — padrão do dono (09/12/2026, romaneio 034627).
 * ════════════════════════════════════════════════════════════════════════════
 *
 * Substitui o antigo "Excluir romaneio". O romaneio NÃO é apagado: apagar dispara
 * o LXD do Linx, que devolve o estoque sozinho e some com o rastro (e somado a um
 * ajuste devolve em dobro — ver exclusão de romaneio com retorno em dobro). Aqui:
 *
 *   1. LOJA_SAIDAS.SAIDA_CANCELADA = 1 (primeiro, como trava contra clique duplo).
 *      O LXU_LOJA_SAIDAS não mexe em estoque por esse campo — estoque só muda por
 *      SAIDA_ENCERRADA, que fica como está; ele apenas cancela a entrada vinculada
 *      do Linx, se existir. A lista de Romaneios esconde a saída e a confirmação
 *      de entrada a recusa.
 *   2. AJUSTE (contagem nativa, trigger LXI_ESTOQUE_PROD_CTG_AJUSTE) na origem
 *      devolvendo as peças tamanho a tamanho, com o OBS padrão
 *      `montarObsCancelamentoRomaneio` — é o que aparece no Extrato de Produto.
 *      Se o ajuste falhar, o cancelamento do passo 1 é desfeito.
 *   3. Linha "CANCELADO em ..." no OBS do romaneio.
 *
 * Só serve para saída que NÃO entrou no destino. Com entrada (no Linx ou
 * confirmação no dashboard), recusa: devolver à origem duplicaria a peça.
 */

const TAMANHOS = 48;

export interface CancelamentoItem {
  produto: string;
  cor: string;
  qtde: number;
  estoqueAtual: number;
  estoqueFinal: number;
  /** Alvo por posição da grade (1..48) depois da devolução. */
  tamanhos: Record<string, number>;
}

export interface CancelamentoPreview {
  romaneio: string;
  filial: string;
  filialDestino: string | null;
  dataRomaneio: string;
  responsavelRomaneio: string;
  itens: CancelamentoItem[];
  totalProdutos: number;
  totalItens: number;
  /** Motivo de não poder cancelar (null = pode). */
  bloqueio: string | null;
  hoje: string;
}

export interface CancelamentoParams {
  romaneio: string;
  /** Filial de origem (nome ou COD_FILIAL). */
  filial: string;
  /** Rótulo do destino (Neon) — checa confirmação feita no dashboard. */
  filialDestino?: string | null;
  companyKey?: string | null;
}

type Linha = Record<string, unknown>;

async function lerCancelamento(p: CancelamentoParams): Promise<CancelamentoPreview> {
  const romaneio = (p.romaneio || '').trim();
  const filialRef = (p.filial || '').trim();
  if (!romaneio || !filialRef) throw new Error('Informe romaneio e filial.');

  // Uma consulta por chamada: o proxy de produção devolve só um recordset.
  const consultar = <T = Linha>(texto: string) =>
    withRequest(async (req) => {
      req.input('rom', sql.VarChar, romaneio);
      req.input('fil', sql.VarChar, filialRef);
      const r = await req.query(texto);
      return (r.recordset ?? []) as unknown as T[];
    });
  const FILIAL_SQL = `(SELECT TOP 1 FILIAL FROM FILIAIS WITH (NOLOCK)
     WHERE LTRIM(RTRIM(FILIAL)) = @fil OR LTRIM(RTRIM(COD_FILIAL)) = @fil)`;
  const sa = Array.from({ length: TAMANHOS }, (_, i) => `ep.SA_${i + 1}`).join(', ');
  const es = Array.from({ length: TAMANHOS }, (_, i) => `e.ES${i + 1}`).join(', ');

  const [cab] = await consultar(`
    SELECT LTRIM(RTRIM(s.FILIAL)) AS FILIAL,
           LTRIM(RTRIM(ISNULL(s.RESPONSAVEL, ''))) AS RESPONSAVEL,
           CONVERT(VARCHAR(10), ISNULL(s.DATA_DIGITACAO, s.EMISSAO), 103) + ' ' +
             CONVERT(VARCHAR(5), ISNULL(s.DATA_DIGITACAO, s.EMISSAO), 108) AS DATA_ROM,
           CAST(s.OBS AS VARCHAR(MAX)) AS OBS,
           CAST(ISNULL(ls.SAIDA_CANCELADA, 0) AS INT) AS SAIDA_CANCELADA,
           CASE WHEN ls.ROMANEIO_PRODUTO IS NULL THEN 0 ELSE 1 END AS TEM_LOJA_SAIDA,
           CONVERT(VARCHAR(10), GETDATE(), 120) AS HOJE
      FROM ESTOQUE_PROD_SAI s WITH (NOLOCK)
      LEFT JOIN LOJA_SAIDAS ls WITH (NOLOCK)
        ON ls.ROMANEIO_PRODUTO = s.ROMANEIO_PRODUTO AND ls.FILIAL = s.FILIAL
     WHERE LTRIM(RTRIM(s.ROMANEIO_PRODUTO)) = @rom AND s.FILIAL = ${FILIAL_SQL}`);
  if (!cab) throw new Error(`Saída ${romaneio} não encontrada na filial ${filialRef}.`);

  const linhas = await consultar(`
    SELECT LTRIM(RTRIM(ep.PRODUTO)) AS PRODUTO, LTRIM(RTRIM(ep.COR_PRODUTO)) AS COR, ep.QTDE, ${sa},
           ISNULL(e.ESTOQUE, 0) AS ESTOQUE, ${es}
      FROM ESTOQUE_PROD1_SAI ep WITH (NOLOCK)
      LEFT JOIN ESTOQUE_PRODUTOS e WITH (NOLOCK)
        ON e.PRODUTO = ep.PRODUTO AND e.COR_PRODUTO = ep.COR_PRODUTO AND e.FILIAL = ep.FILIAL
     WHERE LTRIM(RTRIM(ep.ROMANEIO_PRODUTO)) = @rom AND ep.FILIAL = ${FILIAL_SQL}`);

  // Entrada no destino que referencia esta saída (Linx ou conferência do dashboard,
  // que grava "ENTRADA POR CONFIRMACAO DA SAIDA <rom>" / "REF SAIDA <rom>/...").
  const entradas = await consultar<{ ROM: string; FILIAL: string }>(`
    SELECT TOP 5 LTRIM(RTRIM(ROMANEIO_PRODUTO)) AS ROM, LTRIM(RTRIM(FILIAL)) AS FILIAL
      FROM LOJA_ENTRADAS WITH (NOLOCK)
     WHERE ISNULL(ENTRADA_CANCELADA, 0) = 0
       AND (LTRIM(RTRIM(ISNULL(ROMANEIO_NF_SAIDA, ''))) = @rom
            OR CAST(OBS AS VARCHAR(MAX)) LIKE '%SAIDA ' + @rom + '[^0-9]%'
            OR CAST(OBS AS VARCHAR(MAX)) LIKE '%SAIDA ' + @rom)
    UNION
    SELECT TOP 5 LTRIM(RTRIM(ROMANEIO_PRODUTO)), LTRIM(RTRIM(FILIAL))
      FROM ESTOQUE_PROD_ENT WITH (NOLOCK)
     WHERE CAST(OBS AS VARCHAR(MAX)) LIKE '%SAIDA ' + @rom + '[^0-9]%'
        OR CAST(OBS AS VARCHAR(MAX)) LIKE '%SAIDA ' + @rom`);

  const destinoObs = String(cab.OBS ?? '').match(/PARA:\s*([^|\n]+)/)?.[1]?.trim() || null;

  let bloqueio: string | null = null;
  const itens: CancelamentoItem[] = linhas.map((l) => {
    const qtde = Number(l.QTDE ?? 0);
    const estoqueAtual = Number(l.ESTOQUE ?? 0);
    const atual = Array.from({ length: TAMANHOS }, (_, i) => Number(l[`ES${i + 1}`] ?? 0));
    const saida = Array.from({ length: TAMANHOS }, (_, i) => Number(l[`SA_${i + 1}`] ?? 0));
    const tamanhos: Record<string, number> = {};
    for (let i = 0; i < TAMANHOS; i++) {
      const v = atual[i] + saida[i];
      if (v !== 0) tamanhos[String(i + 1)] = v;
    }
    const somaSaida = saida.reduce((a, b) => a + b, 0);
    if (!bloqueio && somaSaida !== qtde) {
      bloqueio = `${l.PRODUTO} cor ${l.COR}: quantidade (${qtde}) diferente da grade (${somaSaida}) no romaneio.`;
    }
    if (!bloqueio && atual.reduce((a, b) => a + b, 0) !== estoqueAtual) {
      bloqueio = `${l.PRODUTO} cor ${l.COR}: estoque total diferente da soma dos tamanhos na origem — acertar antes.`;
    }
    return {
      produto: String(l.PRODUTO ?? ''),
      cor: String(l.COR ?? ''),
      qtde,
      estoqueAtual,
      estoqueFinal: estoqueAtual + qtde,
      tamanhos,
    };
  });

  if (Number(cab.SAIDA_CANCELADA)) bloqueio = 'Romaneio já está cancelado.';
  else if (!Number(cab.TEM_LOJA_SAIDA)) {
    bloqueio = 'Romaneio sem registro de saída da loja (LOJA_SAIDAS) — não dá para marcar como cancelado.';
  } else if (itens.length === 0) bloqueio = 'Romaneio sem itens.';
  else if (entradas.length > 0) {
    bloqueio = `Já houve entrada desta saída no destino (romaneio ${entradas
      .map((e) => `${e.ROM} em ${e.FILIAL}`)
      .join(', ')}). Cancelar devolveria peça que chegou lá.`;
  }

  // Confirmação feita no dashboard (Neon), mesmo que a entrada no Linx tenha falhado.
  const destino = (p.filialDestino || '').trim();
  if (!bloqueio && p.companyKey && destino) {
    const confirmados = await getConfirmados(p.companyKey, romaneio, destino).catch(() => null);
    if (confirmados && [...confirmados.values()].some((q) => Number(q) > 0)) {
      bloqueio = 'O destino já confirmou itens deste romaneio. Desconfirme antes de cancelar.';
    }
  }

  return {
    romaneio,
    filial: String(cab.FILIAL),
    filialDestino: destino || destinoObs,
    dataRomaneio: String(cab.DATA_ROM ?? ''),
    responsavelRomaneio: String(cab.RESPONSAVEL ?? ''),
    itens,
    totalProdutos: itens.length,
    totalItens: itens.reduce((s, i) => s + i.qtde, 0),
    bloqueio,
    hoje: String(cab.HOJE),
  };
}

export async function previewCancelamentoSaida(p: CancelamentoParams): Promise<CancelamentoPreview> {
  return lerCancelamento(p);
}

async function marcarCancelada(romaneio: string, filial: string, cancelada: boolean): Promise<number> {
  return withRequest(async (req) => {
    req.input('rom', sql.VarChar, romaneio);
    req.input('fil', sql.VarChar, filial);
    // OUTPUT INTO conta só as linhas desta UPDATE (o trigger do Linx roda junto).
    const r = await req.query<{ N: number }>(`
      DECLARE @marcados TABLE (X INT);
      UPDATE LOJA_SAIDAS SET SAIDA_CANCELADA = ${cancelada ? 1 : 0}
      OUTPUT 1 INTO @marcados
       WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @rom AND LTRIM(RTRIM(FILIAL)) = @fil
         AND ISNULL(SAIDA_CANCELADA, 0) = ${cancelada ? 0 : 1};
      SELECT COUNT(*) AS N FROM @marcados;
    `);
    return Number(r.recordset?.[0]?.N ?? 0);
  });
}

export async function cancelarRomaneioSaida(
  p: CancelamentoParams & { username: string; motivo: string }
): Promise<{ nomeContagem: string; itensAjustados: number; somaDelta: number; obs: string }> {
  const motivo = (p.motivo || '').trim();
  if (motivo.length < 5) throw new Error('Explique o motivo do cancelamento.');

  const prev = await lerCancelamento(p);
  if (prev.bloqueio) throw new Error(prev.bloqueio);

  const responsavel = await resolveResponsavelLinx(p.username);
  const pool = (shouldUseProxy() ? new ProxyPool() : await getConnectionPool()) as unknown as {
    request: () => unknown;
  };

  // 1. Marca cancelado — e é a trava: dois cliques, só um passa.
  if ((await marcarCancelada(prev.romaneio, prev.filial, true)) === 0) {
    throw new Error('Romaneio já foi cancelado (ou não foi encontrado em LOJA_SAIDAS).');
  }

  // 2. Ajuste devolvendo as peças.
  const obs = montarObsCancelamentoRomaneio({
    romaneio: prev.romaneio,
    filialOrigem: prev.filial,
    filialDestino: prev.filialDestino,
    dataRomaneio: prev.dataRomaneio,
    responsavelRomaneio: prev.responsavelRomaneio,
    motivo,
    itens: prev.itens.map((i) => ({ produto: i.produto, corProduto: i.cor, quantidade: i.qtde })),
    tela: 'Romaneios - Cancelar romaneio',
    responsavelLinx: responsavel,
  });

  let resultado;
  try {
    const nomeContagem = await encontrarNomeContagemLivre(pool, `CANC${prev.romaneio}`);
    resultado = await executarAjusteContagem(pool, {
      filialNome: prev.filial,
      nomeContagem,
      emissao: `${prev.hoje} 00:00:00`,
      responsavel,
      obs,
      itens: prev.itens.map((i) => ({
        produto: i.produto,
        cor: i.cor,
        contagem: i.estoqueFinal,
        tamanhos: i.tamanhos,
      })),
    });
  } catch (err) {
    // Sem ajuste o estoque não voltou: o romaneio não pode ficar cancelado.
    await marcarCancelada(prev.romaneio, prev.filial, false).catch((e) =>
      console.error('[cancelar-romaneio] falhou ao desfazer o cancelamento', prev.romaneio, e)
    );
    throw err;
  }

  // 3. Rastro no próprio romaneio.
  await anotarObsRomaneio({
    tipo: 'saida',
    romaneio: prev.romaneio,
    filial: prev.filial,
    linha: linhaCancelamentoNoRomaneio({
      nomeContagem: resultado.nomeContagem,
      responsavelLinx: responsavel,
      motivo,
    }),
  });

  return {
    nomeContagem: resultado.nomeContagem,
    itensAjustados: resultado.itensAjustados,
    somaDelta: resultado.somaDelta,
    obs,
  };
}
