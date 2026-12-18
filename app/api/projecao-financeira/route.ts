import { NextResponse } from "next/server";

import { autorizarProjecaoFinanceira, empresaNegada } from "@/lib/auth/projecao-financeira-guard";
import type { CompanyKey } from "@/lib/config/company";
import { getOrcamentoFinanceiro } from "@/lib/config/projecao-financeira";
import { fetchProjecaoFinanceiraDados } from "@/lib/repositories/projecaoFinanceira";

export const maxDuration = 300;

/**
 * Venda mensal por linha de compra × canal + estoque das cores ativas + trânsito + custo +
 * ciclo. A projeção em si é calculada na tela (motor puro), para que mexer em crescimento,
 * custo ou fornecedor não refaça a consulta.
 */
export async function GET(request: Request) {
  const autorizado = await autorizarProjecaoFinanceira(request);
  if ("erro" in autorizado) return autorizado.erro;

  const { searchParams } = new URL(request.url);
  const company = (searchParams.get("company") ?? "") as CompanyKey;
  const negada = empresaNegada(autorizado.auth, company);
  if (negada) return negada;
  const ano = Number(searchParams.get("ano"));
  if (!getOrcamentoFinanceiro(company, ano)) {
    return NextResponse.json({ error: `Sem orçamento cadastrado para ${company} ${ano}.` }, { status: 404 });
  }

  try {
    const dados = await fetchProjecaoFinanceiraDados(company, ano, {
      fresh: searchParams.get("fresh") === "1",
    });
    return NextResponse.json(dados);
  } catch (error) {
    console.error("Erro na projeção financeira", error);
    const msg = error instanceof Error ? error.message : "Erro ao carregar a projeção.";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
