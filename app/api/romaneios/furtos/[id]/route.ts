import { NextRequest, NextResponse } from "next/server";

import { readOnlyBlock } from "@/lib/auth/route-guards";
import { findUserByUsername } from "@/lib/auth/users-store";
import { resolveCompanyDynamic } from "@/lib/config/company-server";
import {
  aprovarSolicitacaoFurto,
  descreverItensFurto,
  podeAprovarFurto,
  podeVerSolicitacao,
} from "@/lib/server/furto-pendente";
import {
  encerrarSemSaida,
  getSolicitacaoFurto,
  processandoPreso,
} from "@/lib/utils/furto-pendente-store";
import { getPermissaoByUsername } from "@/lib/utils/transferencia-permissoes-store";

/**
 * Uma saída por furto pedida pela loja (lib/server/furto-pendente.ts).
 *
 * GET  → solicitação + itens descritos.
 * POST { acao: "aprovar" }              → logística/admin: grava a saída no Linx
 *                                          (no nome do responsável da filial).
 * POST { acao: "recusar", motivo }      → logística/admin: nada sai.
 * POST { acao: "cancelar" }             → o próprio solicitante desiste.
 * Header: x-auth-username.
 */

async function carregar(request: NextRequest, id: string) {
  const username = request.headers.get("x-auth-username")?.trim();
  if (!username) {
    return { erro: NextResponse.json({ error: "Usuário não identificado" }, { status: 401 }) };
  }
  const user = await findUserByUsername(username);
  if (!user) {
    return { erro: NextResponse.json({ error: "Usuário não encontrado" }, { status: 403 }) };
  }
  const sol = await getSolicitacaoFurto(id);
  if (!sol) {
    return { erro: NextResponse.json({ error: "Saída por furto não encontrada" }, { status: 404 }) };
  }
  const [permissao, companyConfig] = await Promise.all([
    getPermissaoByUsername(user.username),
    resolveCompanyDynamic(sol.companyKey),
  ]);
  if (!podeVerSolicitacao(user, permissao, companyConfig, sol)) {
    return { erro: NextResponse.json({ error: "Sem permissão para esta filial" }, { status: 403 }) };
  }
  return { user, sol };
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const r = await carregar(request, id);
    if (r.erro) return r.erro;
    const { user, sol } = r;
    const itens = await descreverItensFurto(sol);
    return NextResponse.json({
      data: { ...sol, itens },
      podeAprovar:
        podeAprovarFurto(user.role) && (sol.status === "pendente" || processandoPreso(sol)),
      podeCancelar:
        sol.status === "pendente" && sol.solicitante.toLowerCase() === user.username.toLowerCase(),
    });
  } catch (error) {
    console.error("Erro ao ler saída por furto", error);
    return NextResponse.json({ error: "Erro ao ler saída por furto" }, { status: 500 });
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const username = request.headers.get("x-auth-username")?.trim();
    const readOnly = await readOnlyBlock(username);
    if (readOnly) return readOnly;

    const r = await carregar(request, id);
    if (r.erro) return r.erro;
    const { user, sol } = r;
    const body = (await request.json().catch(() => ({}))) as { acao?: string; motivo?: string };
    const acao = (body.acao || "").trim();

    if (acao === "aprovar") {
      if (!podeAprovarFurto(user.role)) {
        return NextResponse.json({ error: "Só a logística aprova saída por furto." }, { status: 403 });
      }
      const res = await aprovarSolicitacaoFurto(sol.id, user.username);
      if (!res.ok) {
        return NextResponse.json(
          { error: res.error, travaEstoqueNegativo: res.travaEstoqueNegativo ?? null },
          { status: res.status }
        );
      }
      return NextResponse.json({ success: true, romaneio: res.romaneio, jaExistia: res.jaExistia });
    }

    if (acao === "recusar") {
      if (!podeAprovarFurto(user.role)) {
        return NextResponse.json({ error: "Só a logística recusa saída por furto." }, { status: 403 });
      }
      const motivo = (body.motivo || "").trim();
      if (!motivo) {
        return NextResponse.json({ error: "Informe o motivo da recusa." }, { status: 400 });
      }
      const atualizada = await encerrarSemSaida(sol.id, "recusada", user.username, motivo);
      if (!atualizada) {
        return NextResponse.json({ error: "Esta saída por furto não está mais pendente. Atualize a tela." }, { status: 409 });
      }
      return NextResponse.json({ success: true });
    }

    if (acao === "cancelar") {
      if (sol.solicitante.toLowerCase() !== user.username.toLowerCase()) {
        return NextResponse.json({ error: "Só quem pediu pode cancelar." }, { status: 403 });
      }
      const atualizada = await encerrarSemSaida(sol.id, "cancelada", user.username, (body.motivo || "").trim());
      if (!atualizada) {
        return NextResponse.json({ error: "Esta saída por furto não está mais pendente. Atualize a tela." }, { status: 409 });
      }
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: "Ação inválida" }, { status: 400 });
  } catch (error) {
    console.error("Erro ao decidir saída por furto", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Erro ao decidir saída por furto" },
      { status: 500 }
    );
  }
}
