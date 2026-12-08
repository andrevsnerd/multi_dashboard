import "server-only";

import { getNeonSql } from "@/lib/db/neon";
import type { CompanyKey } from "@/lib/config/company";

/**
 * Retiradas do e-commerce no Neon — sistema PRÓPRIO, sem Linx. Guarda a cópia do pedido
 * do Shopify (o que a loja precisa ver) e as duas confirmações: envio (e-commerce) e
 * recebimento (loja). Nada aqui mexe em estoque nem em romaneio.
 */

export interface RetiradaItem {
  titulo: string;
  variante: string | null;
  sku: string | null;
  qtde: number;
}

/** O que vem do Shopify (a varredura regrava sempre). */
export interface RetiradaPedidoShopify {
  orderId: string;
  orderName: string;
  createdAt: string;
  shopifyUpdatedAt: string;
  cancelledAt: string | null;
  financialStatus: string | null;
  shippingTitle: string;
  customerName: string | null;
  customerPhone: string | null;
  customerEmail: string | null;
  total: number;
  itens: RetiradaItem[];
  destinoDetectado: string | null;
}

export interface RetiradaRow extends RetiradaPedidoShopify {
  company: CompanyKey;
  destino: string | null;
  destinoPor: string | null;
  destinoEm: string | null;
  enviadoPor: string | null;
  enviadoEm: string | null;
  recebidoPor: string | null;
  recebidoEm: string | null;
}

export interface RetiradaSyncState {
  /** Data de início escolhida na tela (null = padrão RETIRADAS_INICIO). */
  inicio: string | null;
  querySince: string | null;
  cursor: string | null;
  lastRunAt: string | null;
  lastCompleteAt: string | null;
  lastError: string | null;
}

// ── DDL (memoiza a promessa e tolera corrida — ver memória ensure-table-ddl-corrida) ──

const DDL = [
  `CREATE TABLE IF NOT EXISTS retiradas_ecommerce (
     company TEXT NOT NULL,
     order_id TEXT NOT NULL,
     order_name TEXT NOT NULL,
     created_at TIMESTAMPTZ NOT NULL,
     shopify_updated_at TIMESTAMPTZ NOT NULL,
     cancelled_at TIMESTAMPTZ,
     financial_status TEXT,
     shipping_title TEXT NOT NULL,
     customer_name TEXT,
     customer_phone TEXT,
     customer_email TEXT,
     total NUMERIC(14,2) NOT NULL DEFAULT 0,
     itens JSONB NOT NULL DEFAULT '[]'::jsonb,
     destino_detectado TEXT,
     destino TEXT,
     destino_por TEXT,
     destino_em TIMESTAMPTZ,
     enviado_por TEXT,
     enviado_em TIMESTAMPTZ,
     recebido_por TEXT,
     recebido_em TIMESTAMPTZ,
     synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (company, order_id)
   )`,
  `CREATE INDEX IF NOT EXISTS retiradas_ecommerce_company_created_idx
     ON retiradas_ecommerce (company, created_at)`,
  `CREATE TABLE IF NOT EXISTS retiradas_ecommerce_sync (
     company TEXT PRIMARY KEY,
     query_since TIMESTAMPTZ,
     cursor TEXT,
     last_run_at TIMESTAMPTZ,
     last_complete_at TIMESTAMPTZ,
     last_error TEXT,
     locked_until TIMESTAMPTZ
   )`,
  `ALTER TABLE retiradas_ecommerce_sync ADD COLUMN IF NOT EXISTS inicio TIMESTAMPTZ`,
];

const TOLERATED_DDL_CODES = new Set(["23505", "42P07", "42710"]);
let ensurePromise: Promise<void> | null = null;

function ensureTables(): Promise<void> {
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

// ── Leitura ─────────────────────────────────────────────────────────────────

type DbRow = {
  company: string;
  order_id: string;
  order_name: string;
  created_at: Date | string;
  shopify_updated_at: Date | string;
  cancelled_at: Date | string | null;
  financial_status: string | null;
  shipping_title: string;
  customer_name: string | null;
  customer_phone: string | null;
  customer_email: string | null;
  total: string | number;
  itens: RetiradaItem[] | null;
  destino_detectado: string | null;
  destino: string | null;
  destino_por: string | null;
  destino_em: Date | string | null;
  enviado_por: string | null;
  enviado_em: Date | string | null;
  recebido_por: string | null;
  recebido_em: Date | string | null;
};

const iso = (v: Date | string | null): string | null =>
  v == null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString();

function fromDb(r: DbRow): RetiradaRow {
  return {
    company: r.company as CompanyKey,
    orderId: r.order_id,
    orderName: r.order_name,
    createdAt: iso(r.created_at) ?? "",
    shopifyUpdatedAt: iso(r.shopify_updated_at) ?? "",
    cancelledAt: iso(r.cancelled_at),
    financialStatus: r.financial_status,
    shippingTitle: r.shipping_title,
    customerName: r.customer_name,
    customerPhone: r.customer_phone,
    customerEmail: r.customer_email,
    total: Number(r.total) || 0,
    itens: Array.isArray(r.itens) ? r.itens : [],
    destinoDetectado: r.destino_detectado,
    destino: r.destino,
    destinoPor: r.destino_por,
    destinoEm: iso(r.destino_em),
    enviadoPor: r.enviado_por,
    enviadoEm: iso(r.enviado_em),
    recebidoPor: r.recebido_por,
    recebidoEm: iso(r.recebido_em),
  };
}

/**
 * Pedidos da tela: feitos a partir de `inicio`, ainda não recebidos pela loja ou recebidos
 * nos últimos `diasRecebidos` dias (histórico curto, pra ninguém se perder). Pedido de
 * antes do início fica gravado mas some da tela — voltar a data traz ele de volta.
 */
export async function listarRetiradas(
  company: CompanyKey,
  inicio: string,
  diasRecebidos = 30,
): Promise<RetiradaRow[]> {
  await ensureTables();
  const sql = getNeonSql();
  const rows = (await sql.query(
    `SELECT * FROM retiradas_ecommerce
      WHERE company = $1
        AND created_at >= $3::timestamptz
        AND (recebido_em IS NULL OR recebido_em >= now() - make_interval(days => $2))
      ORDER BY created_at DESC`,
    [company, diasRecebidos, inicio],
  )) as DbRow[];
  return rows.map(fromDb);
}

export async function getRetirada(company: CompanyKey, orderId: string): Promise<RetiradaRow | null> {
  await ensureTables();
  const sql = getNeonSql();
  const rows = (await sql.query(
    `SELECT * FROM retiradas_ecommerce WHERE company = $1 AND order_id = $2`,
    [company, orderId],
  )) as DbRow[];
  return rows[0] ? fromDb(rows[0]) : null;
}

// ── Escrita vinda do Shopify ────────────────────────────────────────────────

/**
 * Regrava os dados do Shopify. A loja escolhida à mão pelo e-commerce (destino_por) nunca
 * é sobrescrita pela detecção; sem escolha manual, o destino acompanha o título do frete.
 */
export async function upsertRetiradasShopify(company: CompanyKey, pedidos: RetiradaPedidoShopify[]): Promise<void> {
  if (pedidos.length === 0) return;
  await ensureTables();
  const sql = getNeonSql();
  const payload = pedidos.map((p) => ({
    order_id: p.orderId,
    order_name: p.orderName,
    created_at: p.createdAt,
    shopify_updated_at: p.shopifyUpdatedAt,
    cancelled_at: p.cancelledAt,
    financial_status: p.financialStatus,
    shipping_title: p.shippingTitle,
    customer_name: p.customerName,
    customer_phone: p.customerPhone,
    customer_email: p.customerEmail,
    total: p.total,
    itens: p.itens,
    destino_detectado: p.destinoDetectado,
  }));
  await sql.query(
    `INSERT INTO retiradas_ecommerce AS t (
       company, order_id, order_name, created_at, shopify_updated_at, cancelled_at,
       financial_status, shipping_title, customer_name, customer_phone, customer_email, total,
       itens, destino_detectado, destino, synced_at)
     SELECT $1, x.order_id, x.order_name, x.created_at, x.shopify_updated_at, x.cancelled_at,
       x.financial_status, x.shipping_title, x.customer_name, x.customer_phone, x.customer_email,
       x.total, COALESCE(x.itens, '[]'::jsonb), x.destino_detectado, x.destino_detectado, now()
     FROM jsonb_to_recordset($2::jsonb) AS x(
       order_id text, order_name text, created_at timestamptz, shopify_updated_at timestamptz,
       cancelled_at timestamptz, financial_status text, shipping_title text, customer_name text,
       customer_phone text, customer_email text, total numeric, itens jsonb, destino_detectado text)
     ON CONFLICT (company, order_id) DO UPDATE SET
       order_name = EXCLUDED.order_name,
       shopify_updated_at = EXCLUDED.shopify_updated_at,
       cancelled_at = EXCLUDED.cancelled_at,
       financial_status = EXCLUDED.financial_status,
       shipping_title = EXCLUDED.shipping_title,
       customer_name = EXCLUDED.customer_name,
       customer_phone = EXCLUDED.customer_phone,
       customer_email = EXCLUDED.customer_email,
       total = EXCLUDED.total,
       itens = EXCLUDED.itens,
       destino_detectado = EXCLUDED.destino_detectado,
       destino = CASE WHEN t.destino_por IS NULL AND t.enviado_em IS NULL
                      THEN EXCLUDED.destino_detectado ELSE t.destino END,
       synced_at = now()
     WHERE t.shopify_updated_at <= EXCLUDED.shopify_updated_at`,
    [company, JSON.stringify(payload)],
  );
}

/** Pedido que deixou de ser retirada (frete trocado no Shopify) e ainda não saiu: some da tela. */
export async function removerNaoRetiradas(company: CompanyKey, orderIds: string[]): Promise<void> {
  if (orderIds.length === 0) return;
  await ensureTables();
  const sql = getNeonSql();
  await sql.query(
    `DELETE FROM retiradas_ecommerce
      WHERE company = $1 AND order_id = ANY($2::text[]) AND enviado_em IS NULL`,
    [company, orderIds],
  );
}

// ── Confirmações (UPDATE condicional: a trava de estado mora no WHERE) ─────

export type RetiradaAcao = "enviar" | "desfazer-envio" | "receber" | "desfazer-recebimento";

const ACAO_SQL: Record<RetiradaAcao, string> = {
  enviar: `UPDATE retiradas_ecommerce SET enviado_por = $3, enviado_em = now()
            WHERE company = $1 AND order_id = $2 AND enviado_em IS NULL
              AND destino IS NOT NULL AND cancelled_at IS NULL
            RETURNING *`,
  "desfazer-envio": `UPDATE retiradas_ecommerce SET enviado_por = NULL, enviado_em = NULL
            WHERE company = $1 AND order_id = $2 AND enviado_em IS NOT NULL AND recebido_em IS NULL
            RETURNING *`,
  receber: `UPDATE retiradas_ecommerce SET recebido_por = $3, recebido_em = now()
            WHERE company = $1 AND order_id = $2 AND enviado_em IS NOT NULL AND recebido_em IS NULL
            RETURNING *`,
  "desfazer-recebimento": `UPDATE retiradas_ecommerce SET recebido_por = NULL, recebido_em = NULL
            WHERE company = $1 AND order_id = $2 AND recebido_em IS NOT NULL
            RETURNING *`,
};

/** Aplica a confirmação. null = o pedido já não estava no estado esperado (outra pessoa mexeu). */
export async function aplicarAcao(
  company: CompanyKey,
  orderId: string,
  acao: RetiradaAcao,
  username: string,
): Promise<RetiradaRow | null> {
  await ensureTables();
  const sql = getNeonSql();
  const params = acao === "enviar" || acao === "receber" ? [company, orderId, username] : [company, orderId];
  const rows = (await sql.query(ACAO_SQL[acao], params)) as DbRow[];
  return rows[0] ? fromDb(rows[0]) : null;
}

/** E-commerce escolhe/corrige a loja — só antes de enviar. */
export async function definirDestino(
  company: CompanyKey,
  orderId: string,
  destino: string,
  username: string,
): Promise<RetiradaRow | null> {
  await ensureTables();
  const sql = getNeonSql();
  const rows = (await sql.query(
    `UPDATE retiradas_ecommerce SET destino = $3, destino_por = $4, destino_em = now()
      WHERE company = $1 AND order_id = $2 AND enviado_em IS NULL
      RETURNING *`,
    [company, orderId, destino, username],
  )) as DbRow[];
  return rows[0] ? fromDb(rows[0]) : null;
}

// ── Estado da varredura ─────────────────────────────────────────────────────

export async function getRetiradaSyncState(company: CompanyKey): Promise<RetiradaSyncState | null> {
  await ensureTables();
  const sql = getNeonSql();
  const rows = (await sql.query(
    `SELECT inicio, query_since, cursor, last_run_at, last_complete_at, last_error
       FROM retiradas_ecommerce_sync WHERE company = $1`,
    [company],
  )) as Array<{
    inicio: Date | string | null;
    query_since: Date | string | null;
    cursor: string | null;
    last_run_at: Date | string | null;
    last_complete_at: Date | string | null;
    last_error: string | null;
  }>;
  const r = rows[0];
  if (!r) return null;
  return {
    inicio: iso(r.inicio),
    querySince: iso(r.query_since),
    cursor: r.cursor,
    lastRunAt: iso(r.last_run_at),
    lastCompleteAt: iso(r.last_complete_at),
    lastError: r.last_error,
  };
}

/** Trava entre instâncias; false = outra varredura rodando ou a última foi há < minIntervalSeconds. */
export async function acquireRetiradaSyncLock(
  company: CompanyKey,
  lockSeconds: number,
  minIntervalSeconds: number,
): Promise<boolean> {
  await ensureTables();
  const sql = getNeonSql();
  await sql.query(
    `INSERT INTO retiradas_ecommerce_sync (company) VALUES ($1) ON CONFLICT (company) DO NOTHING`,
    [company],
  );
  const rows = (await sql.query(
    `UPDATE retiradas_ecommerce_sync
        SET locked_until = now() + make_interval(secs => $2)
      WHERE company = $1
        AND (locked_until IS NULL OR locked_until < now())
        AND (last_run_at IS NULL OR last_run_at < now() - make_interval(secs => $3))
      RETURNING company`,
    [company, lockSeconds, minIntervalSeconds],
  )) as Array<{ company: string }>;
  return rows.length > 0;
}

export async function saveRetiradaSyncState(
  company: CompanyKey,
  patch: { querySince: string | null; cursor: string | null; complete: boolean; error: string | null },
): Promise<void> {
  const sql = getNeonSql();
  await sql.query(
    `UPDATE retiradas_ecommerce_sync
        SET query_since = $2, cursor = $3, last_run_at = now(),
            last_complete_at = CASE WHEN $4 THEN now() ELSE last_complete_at END,
            last_error = $5, locked_until = NULL
      WHERE company = $1`,
    [company, patch.querySince, patch.cursor, patch.complete, patch.error],
  );
}

/**
 * Troca a data de início. Zera o ponto da varredura (query_since/cursor/last_run_at): a
 * próxima passada percorre o Shopify inteiro desde a data nova, sem esperar o intervalo.
 */
export async function definirRetiradaInicio(company: CompanyKey, inicio: string): Promise<void> {
  await ensureTables();
  const sql = getNeonSql();
  await sql.query(
    `INSERT INTO retiradas_ecommerce_sync (company, inicio) VALUES ($1, $2::timestamptz)
     ON CONFLICT (company) DO UPDATE SET
       inicio = EXCLUDED.inicio, query_since = NULL, cursor = NULL, last_run_at = NULL`,
    [company, inicio],
  );
}
