import { NextResponse } from "next/server";

import { autorizarFaturamentoEcommerce, erroJson } from "@/lib/auth/faturamento-ecommerce-guard";
import { cancelarSaldoPedidoLinx, desfazerCancelamentoPedidoLinx } from "@/lib/repositories/faturamentoEcommerce/pedidos";
import type { PedidoLinxCancelamentoInput } from "@/lib/faturamento-ecommerce/types";

export const maxDuration = 60;

/** Cancela saldo do pedido (sem `itens` = todo o saldo). `simular: true` grava e desfaz. */
export async function POST(request: Request, ctx: { params: Promise<{ pedido: string }> }) {
  const { pedido } = await ctx.params;
  let body: { empresa?: string; itens?: PedidoLinxCancelamentoInput["itens"]; tipo?: string; obs?: string; simular?: boolean };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Corpo inválido." }, { status: 400 });
  }
  const a = await autorizarFaturamentoEcommerce(request, body.empresa, { escrita: true });
  if ("erro" in a) return a.erro;
  try {
    const data = await cancelarSaldoPedidoLinx({ empresa: a.auth.empresa, pedido, itens: body.itens, tipo: body.tipo, obs: body.obs }, { simular: Boolean(body.simular) });
    if (!data.simulacao) {
      console.info(`[faturamento-ecommerce] pedido ${pedido}: cancelamento ${data.numero} (${data.qtde} pç) por ${a.auth.username}`);
    }
    return NextResponse.json({ data });
  } catch (err) {
    console.error("[faturamento-ecommerce/pedidos/:pedido/cancelamento POST]", err);
    return erroJson(err, 400);
  }
}

/** Desfaz o cancelamento `numero` (o saldo volta a faturar). */
export async function DELETE(request: Request, ctx: { params: Promise<{ pedido: string }> }) {
  const { pedido } = await ctx.params;
  const sp = new URL(request.url).searchParams;
  const a = await autorizarFaturamentoEcommerce(request, sp.get("empresa"), { escrita: true });
  if ("erro" in a) return a.erro;
  try {
    const data = await desfazerCancelamentoPedidoLinx(
      { empresa: a.auth.empresa, pedido, numero: sp.get("numero") ?? "" },
      { simular: sp.get("simular") === "1" }
    );
    if (!data.simulacao) {
      console.info(`[faturamento-ecommerce] pedido ${pedido}: cancelamento ${data.numero} desfeito por ${a.auth.username}`);
    }
    return NextResponse.json({ data });
  } catch (err) {
    console.error("[faturamento-ecommerce/pedidos/:pedido/cancelamento DELETE]", err);
    return erroJson(err, 400);
  }
}
