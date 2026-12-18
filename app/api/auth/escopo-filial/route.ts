import { NextResponse } from "next/server";

import { escopoDaRequest } from "@/lib/auth/escopo-filial-vendas";

/**
 * Escopo de filial do usuário nas telas de venda (Dashboard, Produtos, Vendedores).
 * A tela usa só para travar o filtro; quem garante o escopo são as rotas de dados.
 */
export async function GET(request: Request) {
  const company = new URL(request.url).searchParams.get("company");
  const escopo = await escopoDaRequest(request, company);
  return NextResponse.json(
    { restrita: escopo.restrita, filial: escopo.filial, rotulo: escopo.rotulo },
    { headers: { "Cache-Control": "no-store" } },
  );
}
