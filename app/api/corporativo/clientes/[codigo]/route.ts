import { NextResponse } from "next/server";

import { findUserByUsername } from "@/lib/auth/users-store";
import { readOnlyBlock } from "@/lib/auth/route-guards";
import { isCorporativoStaff, normalizeRole } from "@/lib/auth/permissions";
import type { ClienteCorporativoInput } from "@/lib/corporativo/types";
import {
  atualizarClienteCorporativo,
  fetchClienteCorporativoDetalhe,
} from "@/lib/repositories/clienteCorporativo";

export const maxDuration = 30;

export async function GET(_request: Request, ctx: { params: Promise<{ codigo: string }> }) {
  const { codigo } = await ctx.params;
  try {
    const data = await fetchClienteCorporativoDetalhe(codigo);
    if (!data) {
      return NextResponse.json({ error: "Cliente não encontrado." }, { status: 404 });
    }
    return NextResponse.json({ data });
  } catch (error) {
    console.error("Erro ao buscar cliente corporativo", error);
    return NextResponse.json({ error: "Erro ao buscar cliente." }, { status: 500 });
  }
}

/** Edita um cliente já cadastrado no Linx (exceto código, nome no sistema e CPF/CNPJ). */
export async function PUT(request: Request, ctx: { params: Promise<{ codigo: string }> }) {
  const username = request.headers.get("x-auth-username")?.trim();
  const user = username ? await findUserByUsername(username) : null;
  // Só a equipe do corporativo edita cadastro — o cliente da loja (cliente_corporativo)
  // não pode mexer em limite, prazo ou tabela de preço de ninguém.
  if (!user || !isCorporativoStaff(normalizeRole(user.role))) {
    return NextResponse.json({ error: "Não autorizado a editar clientes." }, { status: 401 });
  }
  const readOnly = await readOnlyBlock(username);
  if (readOnly) return readOnly;

  const { codigo } = await ctx.params;
  let body: ClienteCorporativoInput;
  try {
    body = (await request.json()) as ClienteCorporativoInput;
  } catch {
    return NextResponse.json({ error: "Corpo da requisição inválido." }, { status: 400 });
  }

  try {
    const atual = await fetchClienteCorporativoDetalhe(codigo);
    if (!atual) {
      return NextResponse.json({ error: "Cliente não encontrado." }, { status: 404 });
    }
    // Identidade vem do cadastro atual, nunca do corpo: tipo de pessoa e documento não mudam aqui.
    const salvo = await atualizarClienteCorporativo(codigo, {
      ...body,
      tipoPessoa: atual.tipoPessoa,
      cpfCnpj: atual.cpfCnpj,
    });
    return NextResponse.json({ data: salvo });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Erro ao salvar cliente.";
    console.error("Erro ao editar cliente corporativo", error);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
