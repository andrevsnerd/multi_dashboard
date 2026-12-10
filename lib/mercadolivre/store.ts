import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

import { getNeonSql } from "@/lib/db/neon";

import { type MlCompany } from "./config";

// ---------------------------------------------------------------------------
// DDL — memoiza a promessa e tolera corrida entre instâncias (CREATE ... IF NOT
// EXISTS não é atômico; ver lib/shopify/orders-store.ts).
// ---------------------------------------------------------------------------

const DDL = [
  // Uma conexão (conta ML autorizada) por empresa. Tokens CIFRADOS (AES-256-GCM,
  // chave derivada do ML_CLIENT_SECRET): o refresh token dá acesso de escrita à conta.
  `CREATE TABLE IF NOT EXISTS ml_conexao (
     company TEXT PRIMARY KEY,
     ml_user_id TEXT NOT NULL,
     nickname TEXT,
     site_id TEXT,
     access_token_enc TEXT NOT NULL,
     refresh_token_enc TEXT NOT NULL,
     expires_at TIMESTAMPTZ NOT NULL,
     scope TEXT,
     conectado_por TEXT,
     conectado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
     renovado_em TIMESTAMPTZ,
     refreshing_until TIMESTAMPTZ,
     ultimo_erro TEXT,
     ultimo_erro_em TIMESTAMPTZ
   )`,
  // `state` do OAuth: amarra o retorno do ML ao usuário do dashboard que clicou em Conectar.
  `CREATE TABLE IF NOT EXISTS ml_oauth_state (
     state TEXT PRIMARY KEY,
     company TEXT NOT NULL,
     username TEXT NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  // Fila de notificações (webhook). O aviso é só um ponteiro (`resource`); quem lê o
  // dado de verdade é o processador, consultando a API com token válido.
  `CREATE TABLE IF NOT EXISTS ml_notificacoes (
     id BIGSERIAL PRIMARY KEY,
     topic TEXT,
     resource TEXT,
     ml_user_id TEXT,
     application_id TEXT,
     attempts INTEGER,
     sent_at TIMESTAMPTZ,
     recebido_em TIMESTAMPTZ NOT NULL DEFAULT now(),
     app_confere BOOLEAN NOT NULL DEFAULT FALSE,
     processado_em TIMESTAMPTZ,
     erro TEXT,
     corpo JSONB
   )`,
  `CREATE INDEX IF NOT EXISTS ml_notificacoes_recebido_idx ON ml_notificacoes (recebido_em DESC)`,
  `CREATE INDEX IF NOT EXISTS ml_notificacoes_pendentes_idx
     ON ml_notificacoes (recebido_em) WHERE processado_em IS NULL`,
];

const TOLERATED_DDL_CODES = new Set(["23505", "42P07", "42710"]);

let ensurePromise: Promise<void> | null = null;

export function ensureMlTables(): Promise<void> {
  if (!ensurePromise) {
    ensurePromise = (async () => {
      const sql = getNeonSql();
      for (const statement of DDL) {
        try {
          await sql.query(statement);
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (!code || !TOLERATED_DDL_CODES.has(code)) throw error;
        }
      }
    })().catch((error) => {
      ensurePromise = null;
      throw error;
    });
  }
  return ensurePromise;
}

// ---------------------------------------------------------------------------
// Cifra dos tokens
// ---------------------------------------------------------------------------

function tokenKey(): Buffer {
  const secret = process.env.ML_CLIENT_SECRET?.trim();
  if (!secret) throw new Error("ML_CLIENT_SECRET não configurado.");
  return createHash("sha256").update(`ml-token:${secret}`).digest();
}

export function encryptToken(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", tokenKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), enc].map((b) => b.toString("base64")).join(".");
}

export function decryptToken(payload: string): string {
  const [iv, tag, enc] = payload.split(".").map((p) => Buffer.from(p, "base64"));
  if (!iv || !tag || !enc) throw new Error("Token gravado em formato inválido.");
  const decipher = createDecipheriv("aes-256-gcm", tokenKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
}

// ---------------------------------------------------------------------------
// Conexão
// ---------------------------------------------------------------------------

export interface MlConexaoRow {
  company: string;
  ml_user_id: string;
  nickname: string | null;
  site_id: string | null;
  access_token_enc: string;
  refresh_token_enc: string;
  expires_at: string;
  scope: string | null;
  conectado_por: string | null;
  conectado_em: string;
  renovado_em: string | null;
  refreshing_until: string | null;
  ultimo_erro: string | null;
  ultimo_erro_em: string | null;
}

export async function getConexao(company: MlCompany): Promise<MlConexaoRow | null> {
  await ensureMlTables();
  const sql = getNeonSql();
  const rows = (await sql.query(`SELECT * FROM ml_conexao WHERE company = $1`, [company])) as MlConexaoRow[];
  return rows[0] ?? null;
}

export async function salvarConexao(input: {
  company: MlCompany;
  mlUserId: string;
  nickname: string | null;
  siteId: string | null;
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
  scope: string | null;
  conectadoPor: string;
}): Promise<void> {
  await ensureMlTables();
  const sql = getNeonSql();
  await sql.query(
    `INSERT INTO ml_conexao (company, ml_user_id, nickname, site_id, access_token_enc, refresh_token_enc,
                             expires_at, scope, conectado_por, conectado_em)
     VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7), $8, $9, now())
     ON CONFLICT (company) DO UPDATE SET
       ml_user_id = EXCLUDED.ml_user_id,
       nickname = EXCLUDED.nickname,
       site_id = EXCLUDED.site_id,
       access_token_enc = EXCLUDED.access_token_enc,
       refresh_token_enc = EXCLUDED.refresh_token_enc,
       expires_at = EXCLUDED.expires_at,
       scope = EXCLUDED.scope,
       conectado_por = EXCLUDED.conectado_por,
       conectado_em = now(),
       renovado_em = NULL,
       refreshing_until = NULL,
       ultimo_erro = NULL,
       ultimo_erro_em = NULL`,
    [
      input.company,
      input.mlUserId,
      input.nickname,
      input.siteId,
      encryptToken(input.accessToken),
      encryptToken(input.refreshToken),
      input.expiresInSeconds,
      input.scope,
      input.conectadoPor,
    ],
  );
}

/**
 * Trava de renovação: o refresh token do ML é de USO ÚNICO. Duas instâncias renovando
 * juntas = a segunda usa um token já queimado e a conexão cai. Só quem pega a trava
 * renova; as outras esperam o token novo aparecer.
 */
export async function travarRenovacao(company: MlCompany): Promise<string | null> {
  const sql = getNeonSql();
  const rows = (await sql.query(
    `UPDATE ml_conexao SET refreshing_until = now() + interval '30 seconds'
      WHERE company = $1 AND (refreshing_until IS NULL OR refreshing_until < now())
      RETURNING refresh_token_enc`,
    [company],
  )) as { refresh_token_enc: string }[];
  return rows[0]?.refresh_token_enc ?? null;
}

export async function gravarRenovacao(
  company: MlCompany,
  tokens: { accessToken: string; refreshToken: string; expiresInSeconds: number; scope: string | null },
): Promise<void> {
  const sql = getNeonSql();
  await sql.query(
    `UPDATE ml_conexao SET
       access_token_enc = $2,
       refresh_token_enc = $3,
       expires_at = now() + make_interval(secs => $4),
       scope = COALESCE($5, scope),
       renovado_em = now(),
       refreshing_until = NULL,
       ultimo_erro = NULL,
       ultimo_erro_em = NULL
     WHERE company = $1`,
    [company, encryptToken(tokens.accessToken), encryptToken(tokens.refreshToken), tokens.expiresInSeconds, tokens.scope],
  );
}

export async function registrarErroConexao(company: MlCompany, erro: string): Promise<void> {
  const sql = getNeonSql();
  await sql.query(
    `UPDATE ml_conexao SET ultimo_erro = $2, ultimo_erro_em = now(), refreshing_until = NULL WHERE company = $1`,
    [company, erro.slice(0, 1000)],
  );
}

// ---------------------------------------------------------------------------
// State do OAuth
// ---------------------------------------------------------------------------

export async function criarOAuthState(company: MlCompany, username: string): Promise<string> {
  await ensureMlTables();
  const sql = getNeonSql();
  const state = randomBytes(24).toString("base64url");
  await sql.query(`DELETE FROM ml_oauth_state WHERE created_at < now() - interval '1 day'`);
  await sql.query(`INSERT INTO ml_oauth_state (state, company, username) VALUES ($1, $2, $3)`, [
    state,
    company,
    username,
  ]);
  return state;
}

/** Consome o state (uso único, vale 15 min). Devolve quem iniciou a conexão. */
export async function consumirOAuthState(state: string): Promise<{ company: string; username: string } | null> {
  await ensureMlTables();
  const sql = getNeonSql();
  const rows = (await sql.query(
    `DELETE FROM ml_oauth_state WHERE state = $1 AND created_at > now() - interval '15 minutes'
     RETURNING company, username`,
    [state],
  )) as { company: string; username: string }[];
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Notificações (webhook)
// ---------------------------------------------------------------------------

export interface MlNotificacaoInput {
  topic: string | null;
  resource: string | null;
  mlUserId: string | null;
  applicationId: string | null;
  attempts: number | null;
  sentAt: string | null;
  appConfere: boolean;
  corpo: unknown;
}

export async function registrarNotificacao(n: MlNotificacaoInput): Promise<void> {
  await ensureMlTables();
  const sql = getNeonSql();
  const sent = n.sentAt && !Number.isNaN(Date.parse(n.sentAt)) ? n.sentAt : null;
  await sql.query(
    `INSERT INTO ml_notificacoes (topic, resource, ml_user_id, application_id, attempts, sent_at, app_confere, corpo)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [n.topic, n.resource, n.mlUserId, n.applicationId, n.attempts, sent, n.appConfere, JSON.stringify(n.corpo ?? null)],
  );
}

export interface MlNotificacaoRow {
  id: string;
  topic: string | null;
  resource: string | null;
  ml_user_id: string | null;
  application_id: string | null;
  attempts: number | null;
  sent_at: string | null;
  recebido_em: string;
  app_confere: boolean;
  processado_em: string | null;
  erro: string | null;
}

export async function listarNotificacoes(limit = 100): Promise<MlNotificacaoRow[]> {
  await ensureMlTables();
  const sql = getNeonSql();
  return (await sql.query(
    `SELECT id::text, topic, resource, ml_user_id, application_id, attempts, sent_at, recebido_em,
            app_confere, processado_em, erro
       FROM ml_notificacoes ORDER BY recebido_em DESC LIMIT $1`,
    [limit],
  )) as MlNotificacaoRow[];
}

export interface MlNotificacaoResumo {
  topic: string | null;
  total: number;
  pendentes: number;
  ultima: string | null;
}

export async function resumoNotificacoes(dias = 7): Promise<MlNotificacaoResumo[]> {
  await ensureMlTables();
  const sql = getNeonSql();
  const rows = (await sql.query(
    `SELECT topic, COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE processado_em IS NULL)::int AS pendentes,
            MAX(recebido_em) AS ultima
       FROM ml_notificacoes
      WHERE recebido_em > now() - make_interval(days => $1) AND app_confere
      GROUP BY topic ORDER BY total DESC`,
    [dias],
  )) as MlNotificacaoResumo[];
  return rows;
}
