import { NextResponse } from "next/server";

import { hidesEcommerceDashboard } from "@/lib/auth/permissions";
import { findUserByUsername } from "@/lib/auth/users-store";
import { conciliarShopify } from "@/lib/shopify/conciliacao";
import { getShopifyCredentials, isShopifyCompany } from "@/lib/shopify/config";
import { runShopifyIncrementalSync } from "@/lib/shopify/sync";
import { normalizeRangeForQuery } from "@/lib/utils/date";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * GET /api/shopify/conciliacao?company=nerd|scarfme&start=<ISO>&end=<ISO>
 *
 * Confere a venda Shopify do dashboard (espelho no Neon) contra o relatório de vendas do
 * próprio Shopify, pedido a pedido nos dias que divergem. Mesmo período e mesma régua de
 * datas da tela principal (start/end como o /api/dashboard-data recebe).
 * Quem não vê e-commerce no dashboard (supervisor/gerente/somenteVarejo) não vê isto.
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const company = searchParams.get("company");
  if (!isShopifyCompany(company)) {
    return NextResponse.json({ error: "Parâmetro company inválido." }, { status: 400 });
  }
  if (!getShopifyCredentials(company)) {
    return NextResponse.json({ error: "Shopify não configurado para esta empresa." }, { status: 503 });
  }
  const start = searchParams.get("start");
  const end = searchParams.get("end");
  if (!start || !end) {
    return NextResponse.json({ error: "Parâmetros start e end são obrigatórios." }, { status: 400 });
  }

  const username = request.headers.get("x-auth-username")?.trim();
  if (!username) return NextResponse.json({ error: "Usuário não identificado." }, { status: 401 });
  const usuario = await findUserByUsername(username).catch(() => null);
  if (!usuario) return NextResponse.json({ error: "Usuário não encontrado." }, { status: 403 });
  if (hidesEcommerceDashboard(usuario, company)) {
    return NextResponse.json({ error: "Sem acesso ao e-commerce." }, { status: 403 });
  }

  // Mesma régua do dashboard: dias do usuário, cortados no relógio de São Paulo.
  const r = normalizeRangeForQuery({ start, end });
  const inicio = r.start.toISOString().slice(0, 10);
  const fimExclusivo = r.end.toISOString().slice(0, 10);

  try {
    await runShopifyIncrementalSync(company, { budgetMs: 8_000, minIntervalSeconds: 30 }).catch(() => null);
    const data = await conciliarShopify(company, inicio, fimExclusivo);
    return NextResponse.json({ data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[shopify/conciliacao] falhou", error);
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: `Não foi possível conferir com o Shopify: ${message}` }, { status: 500 });
  }
}
