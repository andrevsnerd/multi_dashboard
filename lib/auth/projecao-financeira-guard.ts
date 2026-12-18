import { NextResponse } from "next/server";

import { findUserByUsername } from "@/lib/auth/users-store";
import { canAccessCompany, hasFullPageAccess, normalizeRole, userHasPagePermission } from "@/lib/auth/permissions";
import type { RoleKey, UserSession } from "@/types/auth";

/**
 * Guarda da Projeção Financeira.
 *
 * Ler exige a página liberada (a tela é custo e caixa: a própria permissão já é restrita a
 * admin/diretor/logística/financeiro em ROLE_RESTRICTED_PERMISSIONS). Editar premissas e
 * enviar a planilha de fornecedores fica com quem alimenta o planejamento de compra — o
 * diretor lê, não grava.
 */
export const PROJECAO_FINANCEIRA_EDITOR_ROLES: RoleKey[] = ["admin", "logistica", "financeiro"];

export interface ProjecaoFinanceiraAuth {
  username: string;
  role: RoleKey;
  podeEditar: boolean;
  /** A tela tem uma aba por empresa: cada rota confere se o usuário vê a empresa pedida. */
  podeVerEmpresa: (company: string) => boolean;
}

/** 403 se o usuário não vê a empresa (allowedCompanies); null se pode seguir. */
export function empresaNegada(auth: ProjecaoFinanceiraAuth, company: string): NextResponse | null {
  if (auth.podeVerEmpresa(company)) return null;
  return NextResponse.json({ error: "Sem acesso a esta empresa." }, { status: 403 });
}

export async function autorizarProjecaoFinanceira(
  request: Request,
  opts: { exigirEdicao?: boolean } = {}
): Promise<{ auth: ProjecaoFinanceiraAuth } | { erro: NextResponse }> {
  const username = request.headers.get("x-auth-username")?.trim();
  if (!username) {
    return {
      erro: NextResponse.json({ error: "Usuário não identificado. Faça login novamente." }, { status: 401 }),
    };
  }

  const user = await findUserByUsername(username);
  if (!user) {
    return { erro: NextResponse.json({ error: "Usuário não encontrado." }, { status: 403 }) };
  }

  const role = normalizeRole(user.role);
  const session = { ...user, role } as unknown as UserSession;
  if (!userHasPagePermission(session, "projecao-financeira")) {
    return {
      erro: NextResponse.json({ error: "Sem permissão para a Projeção Financeira." }, { status: 403 }),
    };
  }

  const podeEditar = PROJECAO_FINANCEIRA_EDITOR_ROLES.includes(role);
  if (opts.exigirEdicao && !podeEditar) {
    return {
      erro: NextResponse.json(
        { error: "Sua função só consulta a Projeção Financeira." },
        { status: 403 }
      ),
    };
  }

  const podeVerEmpresa = (company: string) => hasFullPageAccess(role) || canAccessCompany(session, company);
  return { auth: { username, role, podeEditar, podeVerEmpresa } };
}
