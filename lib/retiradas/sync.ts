import "server-only";

import type { CompanyKey } from "@/lib/config/company";
import { shopifyGraphql } from "@/lib/shopify/client";
import { getShopifyCredentials, isShopifyCompany, type ShopifyCompany } from "@/lib/shopify/config";
import { detectarDestino, ehRetirada } from "@/lib/retiradas/destinos";
import {
  acquireRetiradaSyncLock,
  getRetiradaSyncState,
  removerNaoRetiradas,
  saveRetiradaSyncState,
  upsertRetiradasShopify,
  type RetiradaPedidoShopify,
} from "@/lib/retiradas/store";

/**
 * Varredura PRÓPRIA das retiradas no Shopify (não toca no espelho de pedidos nem no webhook
 * do módulo Shopify, que não guardam o frete). Duas fases, pra caber no custo da API:
 *   1. lista os pedidos alterados desde a última passada só com o título do frete (barato,
 *      250 por página);
 *   2. abre o detalhe (cliente, itens) só dos que são retirada.
 * Retomável por cursor, como a sincronização do Shopify.
 *
 * Roda quando o e-commerce abre a tela (no máx. 1×/min) ou clica em Atualizar.
 */

/**
 * Data de início PADRÃO: pedidos de retirada criados a partir daqui entram na tela. Antes
 * disso o e-commerce resolvia por fora — puxar o histórico encheria a fila de "aguardando
 * envio" com pedido entregue há semanas. O admin pode recuar a data na tela (gravada em
 * retiradas_ecommerce_sync.inicio); ver `inicioEfetivo`.
 */
export const RETIRADAS_INICIO = "2026-12-08T00:00:00-03:00";

/** Início em vigor: o escolhido na tela ou o padrão. */
export function inicioEfetivo(state: { inicio: string | null } | null): string {
  return state?.inicio ?? new Date(RETIRADAS_INICIO).toISOString();
}

const PAGE_SIZE = 250;
const DETAIL_CHUNK = 20;
const SINCE_OVERLAP_MS = 2 * 60 * 1000;

type Money = { shopMoney: { amount: string } } | null;

type GqlResumo = {
  id: string;
  updatedAt: string;
  test: boolean;
  shippingLine: { title: string | null } | null;
};

type GqlDetalhe = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  cancelledAt: string | null;
  test: boolean;
  displayFinancialStatus: string | null;
  phone: string | null;
  email: string | null;
  totalPriceSet: Money;
  shippingLine: { title: string | null } | null;
  customer: { displayName: string | null; phone: string | null; email: string | null } | null;
  shippingAddress: { name: string | null; phone: string | null } | null;
  billingAddress: { phone: string | null } | null;
  lineItems: {
    nodes: Array<{ title: string; variantTitle: string | null; sku: string | null; quantity: number; currentQuantity: number }>;
  };
};

const numericId = (gid: string) => gid.split("/").pop() ?? gid;
const clean = (s: string | null | undefined) => {
  const t = (s ?? "").trim();
  return t.length > 0 ? t : null;
};

/** Itens que sobraram no pedido; cancelado/devolvido inteiro mostra os itens originais. */
function itensDoPedido(o: GqlDetalhe) {
  const linhas = o.lineItems.nodes;
  const atuais = linhas.filter((l) => l.currentQuantity > 0);
  const usar = atuais.length > 0 ? atuais : linhas;
  return usar.map((l) => ({
    titulo: l.title,
    variante: clean(l.variantTitle),
    sku: clean(l.sku),
    qtde: atuais.length > 0 ? l.currentQuantity : l.quantity,
  }));
}

function mapDetalhe(company: CompanyKey, o: GqlDetalhe): RetiradaPedidoShopify {
  const titulo = clean(o.shippingLine?.title) ?? "";
  return {
    orderId: numericId(o.id),
    orderName: o.name,
    createdAt: o.createdAt,
    shopifyUpdatedAt: o.updatedAt,
    cancelledAt: o.cancelledAt,
    financialStatus: o.displayFinancialStatus,
    shippingTitle: titulo,
    customerName: clean(o.customer?.displayName) ?? clean(o.shippingAddress?.name),
    customerPhone:
      clean(o.customer?.phone) ?? clean(o.phone) ?? clean(o.shippingAddress?.phone) ?? clean(o.billingAddress?.phone),
    customerEmail: clean(o.customer?.email) ?? clean(o.email),
    total: Number(o.totalPriceSet?.shopMoney?.amount ?? 0) || 0,
    itens: itensDoPedido(o),
    destinoDetectado: detectarDestino(company, titulo),
  };
}

async function buscarDetalhes(company: ShopifyCompany, ids: string[]): Promise<GqlDetalhe[]> {
  const out: GqlDetalhe[] = [];
  for (let i = 0; i < ids.length; i += DETAIL_CHUNK) {
    const data = await shopifyGraphql<{ nodes: Array<GqlDetalhe | null> }>(
      company,
      `query($ids: [ID!]!) {
         nodes(ids: $ids) {
           ... on Order {
             id name createdAt updatedAt cancelledAt test displayFinancialStatus phone email
             totalPriceSet { shopMoney { amount } }
             shippingLine { title }
             customer { displayName phone email }
             shippingAddress { name phone }
             billingAddress { phone }
             lineItems(first: 30) { nodes { title variantTitle sku quantity currentQuantity } }
           }
         }
       }`,
      { ids: ids.slice(i, i + DETAIL_CHUNK) },
    );
    for (const node of data.nodes) if (node?.id) out.push(node);
  }
  return out;
}

export interface RetiradaSyncResult {
  ran: boolean;
  reason?: string;
  pedidos: number;
  complete: boolean;
  error?: string;
}

export async function sincronizarRetiradas(
  company: CompanyKey,
  options: { budgetMs?: number; minIntervalSeconds?: number } = {},
): Promise<RetiradaSyncResult> {
  if (!isShopifyCompany(company) || !getShopifyCredentials(company)) {
    return { ran: false, reason: "sem-shopify", pedidos: 0, complete: false };
  }
  const budgetMs = options.budgetMs ?? 12_000;
  const acquired = await acquireRetiradaSyncLock(company, Math.ceil(budgetMs / 1000) + 60, options.minIntervalSeconds ?? 60);
  if (!acquired) return { ran: false, reason: "recente-ou-em-execucao", pedidos: 0, complete: false };

  const state = await getRetiradaSyncState(company);
  const inicio = inicioEfetivo(state);
  const startedAt = Date.now();
  let querySince = state?.querySince ?? null;
  let cursor = state?.cursor ?? null;
  let maxUpdated: string | null = null;
  let pedidos = 0;
  let complete = false;

  try {
    while (Date.now() - startedAt < budgetMs) {
      const filtro = [`created_at:>='${inicio}'`, querySince ? `updated_at:>='${querySince}'` : null]
        .filter(Boolean)
        .join(" ");
      const data = await shopifyGraphql<{
        orders: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: GqlResumo[] };
      }>(
        company,
        `query($first: Int!, $after: String, $query: String) {
           orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
             pageInfo { hasNextPage endCursor }
             nodes { id updatedAt test shippingLine { title } }
           }
         }`,
        { first: PAGE_SIZE, after: cursor, query: filtro },
      );
      const page = data.orders;

      const retiradas = page.nodes.filter((n) => !n.test && ehRetirada(n.shippingLine?.title));
      const outros = page.nodes.filter((n) => !retiradas.includes(n)).map((n) => numericId(n.id));
      if (retiradas.length > 0) {
        const detalhes = await buscarDetalhes(company, retiradas.map((n) => n.id));
        // Revalida no detalhe: o frete pode ter mudado entre as duas chamadas.
        const validos = detalhes.filter((d) => !d.test && ehRetirada(d.shippingLine?.title));
        await upsertRetiradasShopify(company, validos.map((d) => mapDetalhe(company, d)));
        pedidos += validos.length;
      }
      await removerNaoRetiradas(company, outros);

      const last = page.nodes[page.nodes.length - 1]?.updatedAt;
      if (last && (!maxUpdated || last > maxUpdated)) maxUpdated = last;

      if (page.pageInfo.hasNextPage && page.pageInfo.endCursor) {
        cursor = page.pageInfo.endCursor;
        continue;
      }
      complete = true;
      const referencia = maxUpdated ?? querySince;
      querySince = referencia ? new Date(new Date(referencia).getTime() - SINCE_OVERLAP_MS).toISOString() : null;
      cursor = null;
      break;
    }
    await saveRetiradaSyncState(company, { querySince, cursor, complete, error: null });
    return { ran: true, pedidos, complete };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await saveRetiradaSyncState(company, { querySince, cursor, complete: false, error: message.slice(0, 500) });
    return { ran: true, pedidos, complete: false, error: message };
  }
}
