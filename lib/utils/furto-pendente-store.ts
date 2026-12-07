/**
 * SAÍDA POR FURTO AGUARDANDO A LOGÍSTICA (regra do dono, 07/12/2026).
 *
 * O gerente que dá saída por FURTO não baixa o estoque na hora: a lista fica
 * guardada aqui como `pendente` e aparece em Romaneios ("Saída pendente" + aba
 * Furtos). A logística (ou admin) confere e aprova; só aí a saída vai ao Linx,
 * como um romaneio normal no nome do RESPONSÁVEL DA FILIAL que pediu
 * (`responsavel_linx`, resolvido no pedido). A logística é só quem autorizou:
 * fica registrada aqui (`decidido_por`) e não aparece no Linx.
 *
 * Status:
 *   pendente     → aguardando a logística; nada saiu do estoque.
 *   processando  → aprovação em andamento (trava contra aprovar duas vezes).
 *   aprovada     → saída gravada no Linx (`romaneio`).
 *   recusada     → a logística recusou (`motivo`); nada saiu.
 *   cancelada    → o próprio solicitante desistiu; nada saiu.
 */

import { randomUUID } from "crypto";

import { getNeonSql, hasPostgres } from "@/lib/db/neon";

export type StatusFurto = "pendente" | "processando" | "aprovada" | "recusada" | "cancelada";

export interface ItemFurto {
  produto: string;
  corProduto: string | null;
  quantidade: number;
  /** Posição da grade (1..48), já resolvida no pedido (tamanho efetivo). */
  tamanho: number | null;
}

export interface SolicitacaoFurto {
  id: string;
  companyKey: string;
  /** Filial operacional (ativa) de onde a peça sai. */
  filial: string;
  itens: ItemFurto[];
  pecas: number;
  /** Texto digitado pelo gerente. */
  observacao: string;
  /** Login do dashboard de quem pediu. */
  solicitante: string;
  /** Usuário do Linx de quem pediu — vai no RESPONSAVEL do romaneio. */
  responsavelLinx: string;
  solicitadoEm: string;
  status: StatusFurto;
  decididoPor: string;
  decididoEm: string | null;
  motivo: string;
  romaneio: string;
  /** Último erro ao tentar aprovar (a solicitação volta a pendente). */
  erro: string;
}

function lerCodigo(e: unknown): string {
  return (e as { code?: string })?.code ?? "";
}

let tablePromise: Promise<void> | null = null;
async function ensureTable(sql: ReturnType<typeof getNeonSql>) {
  if (!tablePromise) {
    tablePromise = (async () => {
      try {
        await sql`
          CREATE TABLE IF NOT EXISTS saida_furto_pendente (
            id               TEXT PRIMARY KEY,
            company_key      TEXT NOT NULL,
            filial           TEXT NOT NULL,
            itens            JSONB NOT NULL,
            pecas            INTEGER NOT NULL,
            observacao       TEXT NOT NULL DEFAULT '',
            solicitante      TEXT NOT NULL,
            responsavel_linx TEXT NOT NULL,
            solicitado_em    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            status           TEXT NOT NULL,
            decidido_por     TEXT NOT NULL DEFAULT '',
            decidido_em      TIMESTAMPTZ,
            motivo           TEXT NOT NULL DEFAULT '',
            romaneio         TEXT NOT NULL DEFAULT '',
            erro             TEXT NOT NULL DEFAULT ''
          )
        `;
      } catch (e) {
        // Outra instância criou ao mesmo tempo (memória ensure-table-ddl-corrida).
        if (!["23505", "42P07"].includes(lerCodigo(e))) throw e;
      }
      try {
        await sql`CREATE INDEX IF NOT EXISTS saida_furto_pendente_company_status ON saida_furto_pendente (company_key, status)`;
      } catch (e) {
        if (!["23505", "42P07", "42710"].includes(lerCodigo(e))) throw e;
      }
    })().catch((e) => {
      tablePromise = null;
      throw e;
    });
  }
  return tablePromise;
}

function sqlPronto() {
  if (!hasPostgres()) {
    throw new Error("Banco de solicitações indisponível (Neon não configurado). A saída por furto não foi registrada.");
  }
  return getNeonSql();
}

function iso(value: unknown): string {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapRow(r: any): SolicitacaoFurto {
  const itens = (typeof r.itens === "string" ? JSON.parse(r.itens) : r.itens) as ItemFurto[];
  return {
    id: String(r.id),
    companyKey: String(r.company_key),
    filial: String(r.filial),
    itens: Array.isArray(itens) ? itens : [],
    pecas: Number(r.pecas) || 0,
    observacao: String(r.observacao ?? ""),
    solicitante: String(r.solicitante ?? ""),
    responsavelLinx: String(r.responsavel_linx ?? ""),
    solicitadoEm: iso(r.solicitado_em),
    status: String(r.status) as StatusFurto,
    decididoPor: String(r.decidido_por ?? ""),
    decididoEm: iso(r.decidido_em) || null,
    motivo: String(r.motivo ?? ""),
    romaneio: String(r.romaneio ?? ""),
    erro: String(r.erro ?? ""),
  };
}

export async function criarSolicitacaoFurto(p: {
  companyKey: string;
  filial: string;
  itens: ItemFurto[];
  observacao: string | null;
  solicitante: string;
  responsavelLinx: string;
}): Promise<SolicitacaoFurto> {
  const sql = sqlPronto();
  await ensureTable(sql);
  const id = randomUUID();
  const itens = p.itens.map((it) => ({
    produto: (it.produto || "").trim(),
    corProduto: it.corProduto == null ? null : String(it.corProduto).trim(),
    quantidade: Math.floor(Number(it.quantidade)) || 0,
    tamanho: it.tamanho ?? null,
  }));
  const pecas = itens.reduce((s, it) => s + it.quantidade, 0);
  const rows = await sql`
    INSERT INTO saida_furto_pendente
      (id, company_key, filial, itens, pecas, observacao, solicitante, responsavel_linx, status)
    VALUES
      (${id}, ${p.companyKey.trim().toLowerCase()}, ${p.filial.trim()}, ${JSON.stringify(itens)}::jsonb,
       ${pecas}, ${(p.observacao || "").trim()}, ${p.solicitante}, ${p.responsavelLinx}, 'pendente')
    RETURNING *
  `;
  return mapRow(rows[0]);
}

export async function getSolicitacaoFurto(id: string): Promise<SolicitacaoFurto | null> {
  const sql = sqlPronto();
  await ensureTable(sql);
  const rows = await sql`SELECT * FROM saida_furto_pendente WHERE id = ${id}`;
  return rows.length ? mapRow(rows[0]) : null;
}

/**
 * Solicitações da empresa: as em aberto (pendente/processando) sempre, e as já
 * decididas dos últimos `dias` dias (para a aba Furtos e para o gerente saber
 * o que foi recusado).
 */
export async function listarSolicitacoesFurto(companyKey: string, dias = 30): Promise<SolicitacaoFurto[]> {
  if (!hasPostgres()) return [];
  const sql = getNeonSql();
  await ensureTable(sql);
  const rows = await sql`
    SELECT * FROM saida_furto_pendente
     WHERE company_key = ${companyKey.trim().toLowerCase()}
       AND (status IN ('pendente', 'processando')
            OR solicitado_em >= NOW() - (${dias} || ' days')::interval)
     ORDER BY solicitado_em DESC
  `;
  return rows.map(mapRow);
}

/** Aprovação parada em `processando` há mais que isto (processo caiu no meio) pode ser retomada. */
export const PROCESSANDO_PRESO_MINUTOS = 10;

/** `processando` antigo o bastante para ser retomado (a marca no OBS evita saída em dobro). */
export function processandoPreso(sol: Pick<SolicitacaoFurto, "status" | "decididoEm">): boolean {
  if (sol.status !== "processando" || !sol.decididoEm) return false;
  return Date.now() - new Date(sol.decididoEm).getTime() > PROCESSANDO_PRESO_MINUTOS * 60 * 1000;
}

/**
 * Trava a solicitação para aprovar: só UMA chamada passa (pendente → processando).
 * `null` = já não estava pendente (outra pessoa aprovou/recusou, ou o solicitante cancelou).
 */
export async function travarParaAprovar(id: string, por: string): Promise<SolicitacaoFurto | null> {
  const sql = sqlPronto();
  await ensureTable(sql);
  const rows = await sql`
    UPDATE saida_furto_pendente
       SET status = 'processando', decidido_por = ${por}, decidido_em = NOW(), erro = ''
     WHERE id = ${id}
       AND (status = 'pendente'
            OR (status = 'processando'
                AND decidido_em < NOW() - (${PROCESSANDO_PRESO_MINUTOS} || ' minutes')::interval))
     RETURNING *
  `;
  return rows.length ? mapRow(rows[0]) : null;
}

/** A gravação no Linx falhou: volta a pendente, com o erro para a logística ver. */
export async function devolverParaPendente(id: string, erro: string): Promise<void> {
  const sql = sqlPronto();
  await sql`
    UPDATE saida_furto_pendente
       SET status = 'pendente', decidido_por = '', decidido_em = NULL, erro = ${erro.slice(0, 2000)}
     WHERE id = ${id} AND status = 'processando'
  `;
}

export async function marcarAprovada(id: string, por: string, romaneio: string): Promise<void> {
  const sql = sqlPronto();
  await sql`
    UPDATE saida_furto_pendente
       SET status = 'aprovada', decidido_por = ${por}, decidido_em = NOW(), romaneio = ${romaneio}, erro = ''
     WHERE id = ${id}
  `;
}

/** Recusa (logística) ou cancelamento (solicitante). Só sai de `pendente`. */
export async function encerrarSemSaida(
  id: string,
  status: "recusada" | "cancelada",
  por: string,
  motivo: string
): Promise<SolicitacaoFurto | null> {
  const sql = sqlPronto();
  await ensureTable(sql);
  const rows = await sql`
    UPDATE saida_furto_pendente
       SET status = ${status}, decidido_por = ${por}, decidido_em = NOW(), motivo = ${motivo.trim()}
     WHERE id = ${id} AND status = 'pendente'
     RETURNING *
  `;
  return rows.length ? mapRow(rows[0]) : null;
}
