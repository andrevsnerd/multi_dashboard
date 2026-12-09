import { NextResponse } from "next/server";

import { autorizarFaturamentoEcommerce, erroJson } from "@/lib/auth/faturamento-ecommerce-guard";
import { detalharPedidoLinx, excluirPedidoLinx } from "@/lib/repositories/faturamentoEcommerce/pedidos";

export const maxDuration = 60;

/** Pedido com itens por tamanho (pedido, faturado, saldo), estoque e as NFs dele. */
export async function GET(request: Request, ctx: { params: Promise<{ pedido: string }> }) {
  const { pedido } = await ctx.params;
  const a = await autorizarFaturamentoEcommerce(request, new URL(request.url).searchParams.get("empresa"));
  if ("erro" in a) return a.erro;
  try {
    const data = await detalharPedidoLinx({ empresa: a.auth.empresa, pedido });
    if (!data) return NextResponse.json({ error: `Pedido ${pedido} não encontrado.` }, { status: 404 });
    return NextResponse.json({ data });
  } catch (err) {
    console.error("[faturamento-ecommerce/pedidos/:pedido GET]", err);
    return erroJson(err, 400);
  }
}

/** Exclui um pedido que nada faturou. */
export async function DELETE(request: Request, ctx: { params: Promise<{ pedido: string }> }) {
  const { pedido } = await ctx.params;
  const a = await autorizarFaturamentoEcommerce(request, new URL(request.url).searchParams.get("empresa"), { escrita: true });
  if ("erro" in a) return a.erro;
  try {
    await excluirPedidoLinx({ empresa: a.auth.empresa, pedido });
    console.info(`[faturamento-ecommerce] pedido ${pedido} excluído por ${a.auth.username}`);
    return NextResponse.json({ data: { pedido } });
  } catch (err) {
    console.error("[faturamento-ecommerce/pedidos/:pedido DELETE]", err);
    return erroJson(err, 400);
  }
}
