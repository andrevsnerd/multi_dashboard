import { NextResponse } from "next/server";

import { autorizarProjecaoFinanceira, empresaNegada } from "@/lib/auth/projecao-financeira-guard";
import { getOrcamentoFinanceiro } from "@/lib/config/projecao-financeira";
import { fetchReceitaRealizadaMensal, hojeBrasil } from "@/lib/repositories/planejamentoReceita";

export const maxDuration = 120;

/**
 * Receita realizada por mês (lojas e web) do ano analisado — a mesma consulta do Planejamento
 * de Receita (`fetchSalesTotals`, regra canônica). Separada da rota principal para o fluxo
 * aparecer sem esperar a projeção por linha.
 */
export async function GET(request: Request) {
  const autorizado = await autorizarProjecaoFinanceira(request);
  if ("erro" in autorizado) return autorizado.erro;
  const { searchParams } = new URL(request.url);
  const company = searchParams.get("company") ?? "";
  const negada = empresaNegada(autorizado.auth, company);
  if (negada) return negada;
  const ano = Number(searchParams.get("ano"));
  if (!getOrcamentoFinanceiro(company, ano)) {
    return NextResponse.json({ error: "Sem orçamento para esse ano." }, { status: 404 });
  }
  // Ano que ainda não começou não tem realizado: responde na hora em vez de consultar 12 meses
  // (a consulta compartilhada também mede o ano anterior, ~1 min, que aqui não é usado).
  if (ano > hojeBrasil().ano) {
    return NextResponse.json({
      meses: Array.from({ length: 12 }, (_, i) => ({ mes: i + 1, status: "futuro", lojas: 0, web: 0, aaLojas: 0, aaWeb: 0 })),
    });
  }

  try {
    const { meses } = await fetchReceitaRealizadaMensal(company, ano);
    return NextResponse.json({
      meses: meses.map((m) => ({ mes: m.mes, status: m.status, lojas: m.lojas, web: m.web, aaLojas: m.aaLojas, aaWeb: m.aaWeb })),
    });
  } catch (error) {
    console.error("Erro na receita realizada", error);
    return NextResponse.json({ error: "Erro ao ler a receita realizada." }, { status: 500 });
  }
}
