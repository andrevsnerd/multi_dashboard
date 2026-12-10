import { NextResponse } from "next/server";

import { concluirAutorizacao } from "@/lib/mercadolivre/auth";
import { isMlCompany } from "@/lib/mercadolivre/config";
import { consumirOAuthState } from "@/lib/mercadolivre/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/mercadolivre/callback?code=TG-...&state=...
 * Redirect URI cadastrada no DevCenter. O ML devolve o navegador para cá depois da
 * autorização; aqui troca o code pelos tokens e volta para a página do Mercado Livre.
 *
 * Sem header de usuário (é um redirect do ML): quem autoriza é o `state`, criado por
 * /conectar para um usuário com permissão e consumido uma única vez.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const voltar = (params: Record<string, string>) => {
    const dest = new URL("/scarfme/mercado-livre", url.origin);
    for (const [k, v] of Object.entries(params)) dest.searchParams.set(k, v);
    return NextResponse.redirect(dest);
  };

  const erroMl = url.searchParams.get("error");
  if (erroMl) {
    return voltar({ ml: "erro", msg: url.searchParams.get("error_description") || erroMl });
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) return voltar({ ml: "erro", msg: "Retorno do Mercado Livre sem code/state." });

  const origem = await consumirOAuthState(state).catch(() => null);
  if (!origem || !isMlCompany(origem.company)) {
    return voltar({ ml: "erro", msg: "Pedido de conexão expirado ou inválido. Clique em Conectar de novo." });
  }

  try {
    const me = await concluirAutorizacao(origem.company, code, origem.username);
    return voltar({ ml: "conectado", conta: me.nickname ?? String(me.id) });
  } catch (error) {
    console.error("[mercadolivre/callback]", error);
    const msg = error instanceof Error ? error.message : String(error);
    return voltar({ ml: "erro", msg: msg.slice(0, 300) });
  }
}
