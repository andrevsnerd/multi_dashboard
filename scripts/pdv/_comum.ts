/**
 * Base dos scripts de conferência PDV × retaguarda (ver docs/RUNBOOK_CONFERENCIA_PDV.md).
 *
 * Conexão com as MESMAS variáveis do app (.env.local: DB_SERVER, DB_DATABASE, DB_USERNAME,
 * DB_PASSWORD, DB_PORT) — nada de senha no código.
 *
 * ⚠️ Datas: o mssql converte `Date` para UTC. `new Date('2026-11-01T00:00:00')` (meia-noite
 * local) vira 03h UTC e CORTA O PRIMEIRO DIA INTEIRO da consulta. Aqui as datas entram como
 * texto 'YYYYMMDD' direto no SQL — use sempre `dataSql()`.
 */
import path from 'node:path';
import sql from 'mssql';

const RAIZ = path.resolve(__dirname, '..', '..');

export function carregarEnv(): void {
  try {
    process.loadEnvFile(path.join(RAIZ, '.env.local'));
  } catch {
    /* variáveis já podem vir do ambiente */
  }
  for (const v of ['DB_SERVER', 'DB_DATABASE', 'DB_USERNAME', 'DB_PASSWORD']) {
    if (!process.env[v]) throw new Error(`Falta ${v} (confira o .env.local).`);
  }
}

let pool: sql.ConnectionPool | null = null;

export async function db(): Promise<sql.ConnectionPool> {
  if (pool) return pool;
  carregarEnv();
  pool = await new sql.ConnectionPool({
    server: process.env.DB_SERVER!,
    database: process.env.DB_DATABASE!,
    user: process.env.DB_USERNAME!,
    password: process.env.DB_PASSWORD!,
    port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 1433,
    options: { encrypt: false, trustServerCertificate: true },
    requestTimeout: 600000,
    connectionTimeout: 30000,
  }).connect();
  return pool;
}

export async function q<T = Record<string, unknown>>(texto: string): Promise<T[]> {
  return (await (await db()).request().query(texto)).recordset as T[];
}

export async function fechar(): Promise<void> {
  if (pool) await pool.close();
  pool = null;
}

/** `--nome=valor` → valor; `--flag` → 'true'. */
export function arg(nome: string): string | undefined {
  const pref = `--${nome}`;
  for (const a of process.argv.slice(2)) {
    if (a === pref) return 'true';
    if (a.startsWith(pref + '=')) return a.slice(pref.length + 1);
  }
  return undefined;
}

export function lista(nome: string): string[] {
  return (arg(nome) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** '2026-11-01' → '20261101' (validado), para ir LITERAL no SQL. */
export function dataSql(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) throw new Error(`Data inválida: ${iso} (use AAAA-MM-DD)`);
  return iso.replace(/-/g, '');
}

/** Dia seguinte, em 'YYYYMMDD' — fim EXCLUSIVO das janelas. */
export function diaSeguinteSql(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

/** Escapa literal de texto para SQL (só usamos com valores vindos da linha de comando). */
export function s(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

export function codFilial(v: string): string {
  if (!/^\d{6}$/.test(v)) throw new Error(`CODIGO_FILIAL inválido: ${v} (6 dígitos, ex.: 000079)`);
  return v;
}

export const brl = (n: number) =>
  n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
