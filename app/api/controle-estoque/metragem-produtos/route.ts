import { NextResponse } from "next/server";

import {
  resolveMetragemProduto,
  resolveOrigemProducao,
  temRegrasMetragem,
  type MetragemProduto,
  type OrigemProducao,
} from "@/lib/config/metragem-produto";
import { fetchClassificacaoMetragemPorProdutos } from "@/lib/repositories/controleEstoque";

/**
 * Metragem de tecido por peça dos produtos pedidos. Só volta quem casa uma regra de
 * lib/config/metragem-produto.ts — produto ausente em `data` = sem metragem cadastrada.
 * `origem` traz TODO produto encontrado no cadastro (nacional / china / seda), inclusive
 * os sem metragem, para a tela avisar do mínimo da fábrica por estampa.
 *
 * POST { company, produtos: string[] }
 *   → { data: Record<produto, MetragemProduto>, origem: Record<produto, OrigemProducao> }
 */
export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { company?: string; produtos?: unknown };
    const companyKey = String(body?.company ?? "");
    if (!companyKey) {
      return NextResponse.json({ error: "company é obrigatório" }, { status: 400 });
    }
    const produtos = Array.isArray(body?.produtos)
      ? body.produtos.map((p) => String(p ?? "").trim()).filter(Boolean)
      : [];

    const data: Record<string, MetragemProduto> = {};
    const origem: Record<string, OrigemProducao> = {};
    if (produtos.length === 0 || !temRegrasMetragem(companyKey)) {
      return NextResponse.json({ data, origem });
    }

    const cadastro = await fetchClassificacaoMetragemPorProdutos(produtos);
    for (const [produto, classificacao] of cadastro) {
      const metragem = resolveMetragemProduto(companyKey, classificacao);
      if (metragem) data[produto] = metragem;
      origem[produto] = resolveOrigemProducao(classificacao);
    }
    return NextResponse.json({ data, origem });
  } catch (error) {
    console.error("Erro ao buscar metragem dos produtos", error);
    return NextResponse.json({ error: "Erro ao buscar metragem dos produtos" }, { status: 500 });
  }
}
