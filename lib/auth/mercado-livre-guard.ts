import { NextResponse } from "next/server";

import { findUserByUsername } from "@/lib/auth/users-store";
import {
  canAccessCompany,
  hasFullPageAccess,
  isReadOnlyRole,
  normalizeRole,
  roleAllowsPermission,
} from "@/lib/auth/permissions";
import { isMlCompany, type MlCompany } from "@/lib/mercadolivre/config";
import type { RoleKey, UserSession } from "@/types/auth";

const PERMISSAO = "mercado-livre";

export interface MlAuth {
  username: string;
  role: RoleKey;
  company: MlCompany;
  podeGravar: boolean;
}

/**
 * Mercado Livre: confere usuário (header x-auth-username), permissão da página,
 * acesso à Scarf Me e — quando `escrita` (conectar a conta) — se a função grava.
 */
export async function autorizarMercadoLivre(
  request: Request,
  companyRaw: unknown,
  opts: { escrita?: boolean } = {},
): Promise<{ auth: MlAuth } | { erro: NextResponse }> {
  const username = request.headers.get("x-auth-username")?.trim();
  if (!username) {
    return { erro: NextResponse.json({ error: "Usuário não identificado. Faça login novamente." }, { status: 401 }) };
  }
  if (!isMlCompany(companyRaw)) {
    return { erro: NextResponse.json({ error: "Mercado Livre só existe na Scarf Me." }, { status: 400 }) };
  }
  const user = await findUserByUsername(username);
  if (!user) return { erro: NextResponse.json({ error: "Usuário não encontrado." }, { status: 403 }) };

  const role = normalizeRole(user.role);
  const sessao = { ...user, role } as unknown as UserSession;
  const temPagina =
    roleAllowsPermission(role, PERMISSAO) &&
    (hasFullPageAccess(role) || (user.permissions ?? []).includes(PERMISSAO as never));
  if (!temPagina) {
    return { erro: NextResponse.json({ error: "Sem permissão para o Mercado Livre." }, { status: 403 }) };
  }
  if (!canAccessCompany(sessao, companyRaw)) {
    return { erro: NextResponse.json({ error: "Sem acesso a esta empresa." }, { status: 403 }) };
  }
  const podeGravar = !isReadOnlyRole(role);
  if (opts.escrita && !podeGravar) {
    return { erro: NextResponse.json({ error: "Acesso somente leitura: esta função não conecta a conta." }, { status: 403 }) };
  }
  return { auth: { username, role, company: companyRaw, podeGravar } };
}
