import { NextRequest, NextResponse } from "next/server";

import { findUserByUsername } from "@/lib/auth/users-store";
import { resolveCompanyDynamic } from "@/lib/config/company-server";
import { podeAprovarFurto, podeVerSolicitacao } from "@/lib/server/furto-pendente";
import { listarSolicitacoesFurto } from "@/lib/utils/furto-pendente-store";
import { getPermissaoByUsername } from "@/lib/utils/transferencia-permissoes-store";

/**
 * GET /api/romaneios/furtos?company=nerd
 * Saídas por furto pedidas pela loja (lib/server/furto-pendente.ts): as em
 * aberto e as recusadas/canceladas dos últimos 30 dias. As aprovadas viram
 * romaneio no Linx e aparecem pela listagem normal de saídas.
 * Header: x-auth-username.
 */
export async function GET(request: NextRequest) {
  try {
    const username = request.headers.get("x-auth-username")?.trim();
    const companyKey = request.nextUrl.searchParams.get("company")?.trim();
    if (!companyKey) {
      return NextResponse.json({ error: "Parâmetro company é obrigatório" }, { status: 400 });
    }
    if (!username) {
      return NextResponse.json({ error: "Usuário não identificado" }, { status: 401 });
    }
    const user = await findUserByUsername(username);
    if (!user) {
      return NextResponse.json({ error: "Usuário não encontrado" }, { status: 403 });
    }

    const [solicitacoes, permissao, companyConfig] = await Promise.all([
      listarSolicitacoesFurto(companyKey, 30),
      getPermissaoByUsername(user.username),
      resolveCompanyDynamic(companyKey),
    ]);

    const visiveis = solicitacoes
      .filter((s) => s.status !== "aprovada")
      .filter((s) => podeVerSolicitacao(user, permissao, companyConfig, s))
      .map((s) => ({
        id: s.id,
        filial: s.filial,
        status: s.status,
        pecas: s.pecas,
        qtdProdutos: new Set(s.itens.map((i) => `${i.produto}|${i.corProduto ?? ""}`)).size,
        solicitante: s.solicitante,
        responsavelLinx: s.responsavelLinx,
        solicitadoEm: s.solicitadoEm,
        decididoEm: s.decididoEm,
        motivo: s.motivo,
        erro: s.erro,
      }));

    return NextResponse.json({ data: visiveis, podeAprovar: podeAprovarFurto(user.role) });
  } catch (error) {
    console.error("Erro ao listar saídas por furto", error);
    return NextResponse.json({ error: "Erro ao listar saídas por furto" }, { status: 500 });
  }
}
