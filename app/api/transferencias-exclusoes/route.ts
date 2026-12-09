import { NextResponse } from "next/server";

import { findUserByUsername } from "@/lib/auth/users-store";
import { canGerenciarExclusoesTransferencia, normalizeRole } from "@/lib/auth/permissions";
import {
  createExclusao,
  deleteExclusao,
  listExclusoes,
  sanitizeInput,
  setExclusaoAtiva,
  updateExclusao,
} from "@/lib/utils/transferencia-exclusao-store";

/**
 * Exclusões de sugestão do Controle de Transferências.
 *
 * GET  ?company=X           → regras (todas, ativas e inativas). Aberto: a régua de
 *                             todo usuário precisa delas para não sugerir o excluído.
 * POST {company, ...regra}  → cria (admin)
 * PUT  {company, id, ...}   → edita (admin)
 * PATCH {company, id, ativo}→ liga/desliga (admin)
 * DELETE ?company=X&id=N    → remove (admin)
 *
 * Painel e gravação: admin + logins de EXCLUSOES_TRANSFERENCIA_USERS (pedido do dono, 09/12/2026).
 */

function parseCompany(v: unknown): string | null {
  const c = String(v ?? "").trim().toLowerCase();
  return c === "nerd" || c === "scarfme" ? c : null;
}

async function exigirAdmin(request: Request): Promise<{ username: string } | { erro: NextResponse }> {
  const username = request.headers.get("x-auth-username")?.trim();
  if (!username) {
    return { erro: NextResponse.json({ error: "Usuário não identificado. Faça login novamente." }, { status: 401 }) };
  }
  const user = await findUserByUsername(username);
  if (!user || !canGerenciarExclusoesTransferencia(normalizeRole(user.role), username)) {
    return { erro: NextResponse.json({ error: "Sem permissão para alterar as exclusões de transferência." }, { status: 403 }) };
  }
  return { username };
}

export async function GET(request: Request) {
  const company = parseCompany(new URL(request.url).searchParams.get("company"));
  if (!company) return NextResponse.json({ error: "Parâmetro 'company' inválido." }, { status: 400 });
  try {
    const data = await listExclusoes(company);
    return NextResponse.json({ data });
  } catch (error) {
    console.error("[GET /api/transferencias-exclusoes]", error);
    return NextResponse.json({ error: "Erro ao carregar exclusões." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const auth = await exigirAdmin(request);
  if ("erro" in auth) return auth.erro;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const company = parseCompany(body?.company);
  if (!company) return NextResponse.json({ error: "Empresa inválida." }, { status: 400 });
  const input = sanitizeInput(body);
  if (typeof input === "string") return NextResponse.json({ error: input }, { status: 400 });
  try {
    const data = await createExclusao(company, input, auth.username);
    return NextResponse.json({ data });
  } catch (error) {
    console.error("[POST /api/transferencias-exclusoes]", error);
    return NextResponse.json({ error: "Erro ao gravar exclusão." }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  const auth = await exigirAdmin(request);
  if ("erro" in auth) return auth.erro;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const company = parseCompany(body?.company);
  const id = Number(body?.id);
  if (!company || !Number.isInteger(id)) {
    return NextResponse.json({ error: "Empresa ou regra inválida." }, { status: 400 });
  }
  const input = sanitizeInput(body);
  if (typeof input === "string") return NextResponse.json({ error: input }, { status: 400 });
  try {
    const data = await updateExclusao(company, id, input, auth.username);
    if (!data) return NextResponse.json({ error: "Regra não encontrada." }, { status: 404 });
    return NextResponse.json({ data });
  } catch (error) {
    console.error("[PUT /api/transferencias-exclusoes]", error);
    return NextResponse.json({ error: "Erro ao gravar exclusão." }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  const auth = await exigirAdmin(request);
  if ("erro" in auth) return auth.erro;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const company = parseCompany(body?.company);
  const id = Number(body?.id);
  if (!company || !Number.isInteger(id) || typeof body?.ativo !== "boolean") {
    return NextResponse.json({ error: "Parâmetros inválidos." }, { status: 400 });
  }
  try {
    const data = await setExclusaoAtiva(company, id, body.ativo, auth.username);
    if (!data) return NextResponse.json({ error: "Regra não encontrada." }, { status: 404 });
    return NextResponse.json({ data });
  } catch (error) {
    console.error("[PATCH /api/transferencias-exclusoes]", error);
    return NextResponse.json({ error: "Erro ao alterar exclusão." }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  const auth = await exigirAdmin(request);
  if ("erro" in auth) return auth.erro;
  const params = new URL(request.url).searchParams;
  const company = parseCompany(params.get("company"));
  const id = Number(params.get("id"));
  if (!company || !Number.isInteger(id)) {
    return NextResponse.json({ error: "Parâmetros inválidos." }, { status: 400 });
  }
  try {
    const ok = await deleteExclusao(company, id, auth.username);
    if (!ok) return NextResponse.json({ error: "Regra não encontrada." }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("[DELETE /api/transferencias-exclusoes]", error);
    return NextResponse.json({ error: "Erro ao remover exclusão." }, { status: 500 });
  }
}
