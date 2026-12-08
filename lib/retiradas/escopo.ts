import "server-only";

import { NextResponse } from "next/server";

import { findUserByUsername } from "@/lib/auth/users-store";
import { isReadOnlyRole, seesAllFiliais, userHasPagePermission } from "@/lib/auth/permissions";
import type { CompanyKey } from "@/lib/config/company";
import { getFilialById } from "@/lib/config/filial-registry";
import { idForName } from "@/lib/server/filial-resolver";
import { getPermissaoByUsername } from "@/lib/utils/transferencia-permissoes-store";
import { destinosDaEmpresa, filialIdsDoDestino } from "@/lib/retiradas/destinos";
import type { RoleKey } from "@/types/auth";

/**
 * Quem faz o quê na tela de Retiradas:
 *  - e-commerce (usuário cuja filial atribuída é uma perna do E-COMMERCE no registry — hoje
 *    `ecommerce` e `pablo.scarfme`): vê todos os pedidos, escolhe a loja, confirma o ENVIO;
 *  - loja (gerente de uma loja que é ponto de retirada): vê só os pedidos da sua loja que o
 *    e-commerce já enviou, e confirma o RECEBIMENTO;
 *  - admin: faz as duas pontas;
 *  - consulta (diretor, supervisor, financeiro, logística): vê tudo, não confirma nada.
 */

export type RetiradaPerfil = "admin" | "ecommerce" | "loja" | "consulta";

export interface RetiradaEscopo {
  username: string;
  role: RoleKey;
  perfil: RetiradaPerfil;
  /** Lojas (chave do destino) da filial do usuário — só no perfil loja. */
  destinosLoja: string[];
  podeEnviar: boolean;
  podeReceber: boolean;
}

/** filialAtribuida + adicionais (vêm como nome vivo, ou COD em cadastro antigo) → COD_FILIAL do registry. */
async function filiaisDoUsuario(username: string): Promise<string[]> {
  const permissao = await getPermissaoByUsername(username).catch(() => null);
  if (!permissao) return [];
  const refs = [permissao.filialAtribuida, ...(permissao.filiaisAdicionais ?? [])]
    .map((r) => (r ?? "").trim())
    .filter((r) => r && r.toUpperCase() !== "TODAS");
  const ids = new Set<string>();
  for (const ref of refs) {
    const id = (await idForName(ref).catch(() => null)) ?? (getFilialById(ref) ? ref : null);
    if (id) ids.add(getFilialById(id)?.id ?? id);
  }
  return [...ids];
}

export async function resolverEscopoRetiradas(
  username: string | null | undefined,
  company: CompanyKey,
): Promise<{ escopo: RetiradaEscopo; error?: undefined } | { escopo?: undefined; error: NextResponse }> {
  const normalized = username?.trim();
  if (!normalized) {
    return { error: NextResponse.json({ error: "Usuário não identificado. Faça login novamente." }, { status: 401 }) };
  }
  const user = await findUserByUsername(normalized);
  if (!user) {
    return { error: NextResponse.json({ error: "Usuário não encontrado." }, { status: 403 }) };
  }
  if (!userHasPagePermission({ ...user, permissions: user.permissions ?? [] }, "retiradas-ecommerce")) {
    return { error: NextResponse.json({ error: "Sem permissão para a tela de Retiradas." }, { status: 403 }) };
  }

  const base = { username: user.username, role: user.role, destinosLoja: [] as string[] };

  if (user.role === "admin") {
    return { escopo: { ...base, perfil: "admin", podeEnviar: true, podeReceber: true } };
  }
  if (isReadOnlyRole(user.role)) {
    return { escopo: { ...base, perfil: "consulta", podeEnviar: false, podeReceber: false } };
  }

  const filiais = await filiaisDoUsuario(user.username);
  const ehEcommerce = filiais.some((id) => {
    const def = getFilialById(id);
    return def?.ecommerce === true && def.company === company;
  });
  if (ehEcommerce) {
    return { escopo: { ...base, perfil: "ecommerce", podeEnviar: true, podeReceber: false } };
  }

  const destinosLoja = destinosDaEmpresa(company)
    .filter((d) => filialIdsDoDestino(d).some((id) => filiais.includes(id)))
    .map((d) => d.key);
  if (destinosLoja.length > 0) {
    return { escopo: { ...base, destinosLoja, perfil: "loja", podeEnviar: false, podeReceber: true } };
  }

  if (seesAllFiliais(user.role)) {
    return { escopo: { ...base, perfil: "consulta", podeEnviar: false, podeReceber: false } };
  }
  // Gerente de loja que não é ponto de retirada (ou sem filial atribuída): não vê pedido nenhum.
  return { escopo: { ...base, perfil: "loja", podeEnviar: false, podeReceber: false } };
}
