import { NextResponse } from "next/server";

import { autorizarFaturamentoEcommerce, erroJson } from "@/lib/auth/faturamento-ecommerce-guard";
import { listarPedidosLinx, salvarPedidoLinx } from "@/lib/repositories/faturamentoEcommerce/pedidos";
import type { PedidoLinxInput } from "@/lib/faturamento-ecommerce/types";
import { resolveResponsavelLinx } from "@/lib/server/responsavel-linx";

export const maxDuration = 60;

/** Pedidos de venda (VENDAS) das filiais da empresa: abertos, faturados ou todos. */
export async function GET(request: Request) {
  const sp = new URL(request.url).searchParams;
  const a = await autorizarFaturamentoEcommerce(request, sp.get("empresa"));
  if ("erro" in a) return a.erro;
  try {
    const data = await listarPedidosLinx({
      empresa: a.auth.empresa,
      status: sp.get("status") ?? undefined,
      busca: sp.get("busca") ?? undefined,
      filial: sp.get("filial") ?? undefined,
    });
    return NextResponse.json({ data });
  } catch (err) {
    console.error("[faturamento-ecommerce/pedidos GET]", err);
    return erroJson(err);
  }
}

/** Cria (sem `pedido.pedido`) ou regrava um pedido de venda no Linx. */
export async function POST(request: Request) {
  let body: { pedido?: PedidoLinxInput; simular?: boolean };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Corpo inválido." }, { status: 400 });
  }
  const pedido = body.pedido;
  const a = await autorizarFaturamentoEcommerce(request, pedido?.empresa, { escrita: true });
  if ("erro" in a) return a.erro;
  if (!pedido) return NextResponse.json({ error: "Dados do pedido ausentes." }, { status: 400 });
  try {
    // APROVADO_POR/CONFERIDO_POR = usuário do Linx do login — nunca o que vem da tela.
    const responsavel = await resolveResponsavelLinx(a.auth.username);
    const data = await salvarPedidoLinx({ ...pedido, empresa: a.auth.empresa, responsavel }, { simular: Boolean(body.simular) });
    if (!data.simulacao) {
      console.info(
        `[faturamento-ecommerce] pedido ${data.pedido} ${data.novo ? "criado" : "alterado"} por ${a.auth.username} (${pedido.filial})`
      );
    }
    return NextResponse.json({ data });
  } catch (err) {
    console.error("[faturamento-ecommerce/pedidos POST]", err);
    return erroJson(err, 400);
  }
}
