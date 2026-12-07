/**
 * ════════════════════════════════════════════════════════════════════════════
 *  SAÍDA POR FURTO — PEDIDO DA LOJA, APROVAÇÃO DA LOGÍSTICA (07/12/2026)
 * ════════════════════════════════════════════════════════════════════════════
 *
 * Regra do dono: a saída por FURTO dada pela loja não baixa estoque na hora. O
 * `/api/saidas-entradas-produtos/executar` passa todas as travas de sempre
 * (permissão de filial, tamanho, saldo) e, em vez de gravar no Linx, guarda a
 * lista em `saida_furto_pendente` (lib/utils/furto-pendente-store.ts).
 *
 * A logística/admin aprova em Romaneios → a saída é gravada AGORA, igual à saída
 * direta da tela Saídas e Entradas, com RESPONSAVEL = usuário do Linx de quem
 * pediu (resolvido no pedido). Quem aprovou fica só no Neon — não vai ao Linx.
 *
 * Quem pede aprovação: todo mundo que não é admin/logística
 * (`canRevisarConferencia`). Admin e logística continuam dando saída direta.
 *
 * Dupla gravação: o OBS da saída leva `REF FURTO <id>`. Antes de gravar, a
 * aprovação procura essa marca no Linx — se um timeout do proxy escondeu uma
 * gravação que deu certo, a solicitação é fechada com o romaneio que já existe
 * em vez de sair em dobro.
 */

import { getConnectionPool, query } from "@/lib/db/connection";
import { shouldUseProxy, ProxyPool } from "@/lib/db/proxy";
import { canRevisarConferencia, seesAllFiliais } from "@/lib/auth/permissions";
import type { RoleKey } from "@/types/auth";
import { executeSaidaLote } from "@/lib/saida-entrada-executor";
import { montarObsOperacao } from "@/lib/server/obs-operacao";
import { carregarGrades } from "@/lib/server/grade-produto";
import { mensagemTravaEstoqueNegativo, verificarSaldoSaida } from "@/lib/server/trava-estoque-negativo";
import type { CompanyConfig } from "@/lib/config/company";
import {
  operaNaFilial,
  verTodasAsFiliais,
  type PermissaoFiliais,
} from "@/lib/utils/transferencia-permissoes-filiais";
import {
  devolverParaPendente,
  marcarAprovada,
  travarParaAprovar,
  type SolicitacaoFurto,
} from "@/lib/utils/furto-pendente-store";

/** Tipo do romaneio no Linx (ESTOQUE_ROMANEIO_TIPO, cadastrado em 26/10/2026). */
export const TIPO_FURTO = "FURTO";

export function isTipoFurto(tipo: string | null | undefined): boolean {
  return (
    (tipo || "")
      .trim()
      .toUpperCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "") === TIPO_FURTO
  );
}

/** Saída por furto desta função precisa da aprovação da logística? */
export function furtoPrecisaAprovacao(role: RoleKey | undefined | null): boolean {
  return !canRevisarConferencia(role);
}

/** Quem aprova/recusa: admin e logística. */
export function podeAprovarFurto(role: RoleKey | undefined | null): boolean {
  return canRevisarConferencia(role);
}

/**
 * Quem enxerga a solicitação: quem vê todas as filiais, quem opera na filial
 * da peça e o próprio solicitante.
 */
export function podeVerSolicitacao(
  user: { username: string; role: RoleKey },
  permissao: PermissaoFiliais | null | undefined,
  companyConfig: CompanyConfig | null | undefined,
  sol: SolicitacaoFurto
): boolean {
  if (seesAllFiliais(user.role)) return true;
  if (sol.solicitante.toLowerCase() === user.username.toLowerCase()) return true;
  if (verTodasAsFiliais(permissao, companyConfig)) return true;
  return operaNaFilial(permissao, companyConfig, sol.filial);
}

function lit(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

function marcaObs(id: string): string {
  return `REF FURTO ${id}`;
}

function dataHoraBrasil(isoStr: string): string {
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr;
  return d
    .toLocaleString("pt-BR", {
      timeZone: "America/Sao_Paulo",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    })
    .replace(",", "");
}

/** Romaneio de saída já gravado para esta solicitação (marca no OBS), se houver. */
async function buscarSaidaJaGravada(sol: SolicitacaoFurto): Promise<string | null> {
  const desde = new Date(new Date(sol.solicitadoEm).getTime() - 24 * 3600 * 1000);
  const desdeSql = Number.isNaN(desde.getTime()) ? "2026-12-01" : desde.toISOString().slice(0, 10);
  const rows = await query<{ ROMANEIO: string }>(`
    SELECT TOP 1 RTRIM(ROMANEIO_PRODUTO) AS ROMANEIO
      FROM ESTOQUE_PROD_SAI WITH (NOLOCK)
     WHERE FILIAL IN (SELECT FILIAL FROM FILIAIS WITH (NOLOCK)
                       WHERE LTRIM(RTRIM(FILIAL)) = ${lit(sol.filial.trim())} OR LTRIM(RTRIM(COD_FILIAL)) = ${lit(sol.filial.trim())})
       AND EMISSAO >= ${lit(desdeSql)}
       AND OBS LIKE ${lit(`%${marcaObs(sol.id)}%`)}
  `);
  return rows[0]?.ROMANEIO?.trim() || null;
}

export type ResultadoAprovacao =
  | { ok: true; romaneio: string; jaExistia: boolean }
  | {
      ok: false;
      status: number;
      error: string;
      travaEstoqueNegativo?: unknown;
    };

/**
 * Aprova e grava a saída no Linx. Só uma chamada passa (pendente → processando);
 * se a gravação falhar, a solicitação volta a pendente com o erro.
 */
export async function aprovarSolicitacaoFurto(id: string, aprovador: string): Promise<ResultadoAprovacao> {
  const sol = await travarParaAprovar(id, aprovador);
  if (!sol) {
    return {
      ok: false,
      status: 409,
      error: "Esta saída por furto não está mais pendente (já foi aprovada, recusada ou cancelada). Atualize a tela.",
    };
  }

  try {
    // Timeout anterior que, na verdade, gravou: fecha com o romaneio que existe.
    const jaGravada = await buscarSaidaJaGravada(sol);
    if (jaGravada) {
      await marcarAprovada(sol.id, aprovador, jaGravada);
      return { ok: true, romaneio: jaGravada, jaExistia: true };
    }

    // Saldo de novo: entre o pedido e a aprovação a peça pode ter saído por outro caminho.
    const travaSaldo = await verificarSaldoSaida(sol.filial, sol.itens);
    if (travaSaldo) {
      const msg = mensagemTravaEstoqueNegativo(travaSaldo);
      await devolverParaPendente(sol.id, msg);
      return { ok: false, status: 409, error: msg, travaEstoqueNegativo: travaSaldo };
    }

    const obsUsuario = [
      sol.observacao.trim(),
      `FURTO INFORMADO EM ${dataHoraBrasil(sol.solicitadoEm)} | ${marcaObs(sol.id)}`,
    ]
      .filter(Boolean)
      .join("\n");
    // Igual à saída direta da tela: quem aparece é o responsável da filial que pediu.
    const observacao = montarObsOperacao({
      operacao: "saida",
      tipoRomaneio: TIPO_FURTO,
      filial: sol.filial,
      filialDestino: null,
      origem: null,
      romaneioSaida: null,
      itens: sol.itens,
      tela: "Saidas e Entradas",
      usuario: sol.solicitante,
      responsavelLinx: sol.responsavelLinx,
      obsUsuario,
    });

    const pool = shouldUseProxy() ? new ProxyPool() : await getConnectionPool();
    const result = (await executeSaidaLote(pool, {
      itens: sol.itens,
      filial: sol.filial,
      filialDestino: null,
      tipoRomaneio: TIPO_FURTO,
      responsavel: sol.responsavelLinx,
      observacao,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)) as { romaneio?: string };

    const romaneio = (result?.romaneio || "").toString().trim();
    for (let tentativa = 1; tentativa <= 3; tentativa++) {
      try {
        await marcarAprovada(sol.id, aprovador, romaneio);
        break;
      } catch (e) {
        // A saída já está no Linx; a marca no OBS fecha a solicitação na próxima tentativa.
        console.error(`[furto-pendente] saída ${romaneio} gravada, mas não deu para fechar a solicitação ${sol.id}`, e);
      }
    }
    return { ok: true, romaneio, jaExistia: false };
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Erro ao gravar a saída no Linx";
    console.error(`[furto-pendente] erro ao aprovar ${sol.id}`, e);
    try {
      await devolverParaPendente(sol.id, msg);
    } catch (e2) {
      console.error(`[furto-pendente] não deu para devolver ${sol.id} a pendente`, e2);
    }
    return { ok: false, status: 500, error: msg };
  }
}

export interface ItemFurtoDescrito {
  produto: string;
  descricao: string;
  corProduto: string | null;
  corDescricao: string;
  tamanho: number | null;
  tamanhoLabel: string;
  quantidade: number;
}

/** Descrição de produto, cor e tamanho para a tela (só leitura). */
export async function descreverItensFurto(sol: SolicitacaoFurto): Promise<ItemFurtoDescrito[]> {
  const produtos = [...new Set(sol.itens.map((i) => i.produto.trim()).filter(Boolean))];
  const descricoes = new Map<string, string>();
  const cores = new Map<string, string>();
  let grades = new Map<string, { tamanhos: Array<{ ordinal: number; label: string }> }>();
  if (produtos.length > 0) {
    const lista = produtos.map(lit).join(",");
    try {
      const [prods, cors, gr] = await Promise.all([
        query<{ PRODUTO: string; DESC_PRODUTO: string }>(`
          SELECT RTRIM(PRODUTO) AS PRODUTO, RTRIM(DESC_PRODUTO) AS DESC_PRODUTO
            FROM PRODUTOS WITH (NOLOCK) WHERE PRODUTO IN (${lista})
        `),
        query<{ PRODUTO: string; COR_PRODUTO: string; DESC_COR: string }>(`
          SELECT RTRIM(PRODUTO) AS PRODUTO, RTRIM(COR_PRODUTO) AS COR_PRODUTO, MAX(RTRIM(DESC_COR_PRODUTO)) AS DESC_COR
            FROM PRODUTO_CORES WITH (NOLOCK) WHERE PRODUTO IN (${lista})
           GROUP BY PRODUTO, COR_PRODUTO
        `),
        carregarGrades(produtos),
      ]);
      for (const p of prods) descricoes.set(p.PRODUTO.trim(), (p.DESC_PRODUTO || "").trim());
      for (const c of cors) cores.set(`${c.PRODUTO.trim()}|${c.COR_PRODUTO.trim()}`, (c.DESC_COR || "").trim());
      grades = gr;
    } catch (e) {
      // Descrição é só para leitura: sem ela a tela mostra os códigos.
      console.error("[furto-pendente] erro ao descrever itens", e);
    }
  }
  return sol.itens.map((it) => {
    const produto = it.produto.trim();
    const cor = (it.corProduto ?? "").toString().trim();
    const grade = grades.get(produto);
    const tam = it.tamanho ? grade?.tamanhos.find((t) => t.ordinal === it.tamanho) : undefined;
    return {
      produto,
      descricao: descricoes.get(produto) ?? "",
      corProduto: cor || null,
      corDescricao: cores.get(`${produto}|${cor}`) ?? "",
      tamanho: it.tamanho ?? null,
      // Grade de tamanho único não mostra rótulo (o tamanho é o base).
      tamanhoLabel: tam && (grade?.tamanhos.length ?? 0) > 1 ? tam.label : "",
      quantidade: it.quantidade,
    };
  });
}
