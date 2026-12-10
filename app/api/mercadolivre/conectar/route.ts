import { NextResponse } from "next/server";

import { autorizarMercadoLivre } from "@/lib/auth/mercado-livre-guard";
import { montarUrlAutorizacao } from "@/lib/mercadolivre/auth";
import { getMlCredentials } from "@/lib/mercadolivre/config";
import { criarOAuthState } from "@/lib/mercadolivre/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/mercadolivre/conectar  { company: "scarfme" }
 * Gera o `state` (amarrado ao usuário que clicou) e devolve a URL de autorização do ML.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as { company?: unknown };
  const r = await autorizarMercadoLivre(request, body.company, { escrita: true });
  if ("erro" in r) return r.erro;

  if (!getMlCredentials()) {
    return NextResponse.json(
      { error: "Aplicação do Mercado Livre não configurada: faltam ML_CLIENT_ID e ML_CLIENT_SECRET na Vercel." },
      { status: 503 },
    );
  }

  try {
    const state = await criarOAuthState(r.auth.company, r.auth.username);
    return NextResponse.json({ url: montarUrlAutorizacao(state) });
  } catch (error) {
    console.error("[mercadolivre/conectar]", error);
    return NextResponse.json({ error: "Não foi possível iniciar a conexão." }, { status: 500 });
  }
}
