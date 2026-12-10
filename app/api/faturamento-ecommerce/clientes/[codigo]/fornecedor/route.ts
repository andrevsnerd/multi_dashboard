import { NextResponse } from "next/server";

import { autorizarFaturamentoEcommerce, erroJson } from "@/lib/auth/faturamento-ecommerce-guard";
import { atualizarFornecedorFlagsFat, fetchClienteFat } from "@/lib/repositories/faturamentoEcommerce/clientes";
import type { FornecedorFlags } from "@/lib/faturamento-ecommerce/types";

export const maxDuration = 60;

/** Marca/desmarca as caixas "Fornece …" do cadastro de fornecedor (FORNECEDORES). */
export async function PATCH(request: Request, ctx: { params: Promise<{ codigo: string }> }) {
  const { codigo } = await ctx.params;
  let body: { empresa?: string; fornecedor?: Partial<FornecedorFlags> };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Corpo inválido." }, { status: 400 });
  }
  const a = await autorizarFaturamentoEcommerce(request, body.empresa, { escrita: true });
  if ("erro" in a) return a.erro;
  const f = body.fornecedor;
  if (!f) return NextResponse.json({ error: "Marcações ausentes." }, { status: 400 });
  try {
    await atualizarFornecedorFlagsFat(codigo, {
      materiais: f.materiais === true,
      materialConsumo: f.materialConsumo === true,
      produtoAcabado: f.produtoAcabado === true,
      outros: f.outros === true,
      beneficiador: f.beneficiador === true,
    });
    const data = await fetchClienteFat(codigo);
    return NextResponse.json({ data });
  } catch (err) {
    console.error("[faturamento-ecommerce/clientes/:codigo/fornecedor PATCH]", err);
    return erroJson(err, 400);
  }
}
