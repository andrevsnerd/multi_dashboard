import { NextResponse } from "next/server";

import { autorizarMercadoLivre } from "@/lib/auth/mercado-livre-guard";
import { testarConexao, type MlUserMe } from "@/lib/mercadolivre/auth";
import {
  ML_CALLBACK_PATH,
  ML_PUBLIC_ORIGIN,
  ML_WEBHOOK_PATH,
  getMlAppId,
  getMlCredentials,
  getMlRedirectUri,
} from "@/lib/mercadolivre/config";
import { getConexao, listarNotificacoes, resumoNotificacoes } from "@/lib/mercadolivre/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/mercadolivre/status?company=scarfme[&testar=1]
 * Configuração, conexão (sem tokens) e últimas notificações. `testar=1` chama a API do
 * ML de verdade (renova o token se preciso) e devolve a conta.
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const r = await autorizarMercadoLivre(request, searchParams.get("company"));
  if ("erro" in r) return r.erro;
  const { company } = r.auth;

  try {
    const [conexao, notificacoes, resumo] = await Promise.all([
      getConexao(company),
      listarNotificacoes(100),
      resumoNotificacoes(7),
    ]);

    let teste: { ok: true; conta: MlUserMe } | { ok: false; erro: string } | null = null;
    if (searchParams.get("testar") === "1" && conexao) {
      try {
        teste = { ok: true, conta: await testarConexao(company) };
      } catch (error) {
        teste = { ok: false, erro: error instanceof Error ? error.message : String(error) };
      }
    }
    // Depois do teste a conexão pode ter sido renovada: relê para mostrar a validade nova.
    const conexaoAtual = teste ? await getConexao(company) : conexao;

    return NextResponse.json(
      {
        podeGravar: r.auth.podeGravar,
        config: {
          clientIdConfigurado: Boolean(getMlAppId()),
          secretConfigurado: Boolean(getMlCredentials()),
          appId: getMlAppId() || null,
          redirectUri: getMlRedirectUri(),
          webhookUrl: `${ML_PUBLIC_ORIGIN}${ML_WEBHOOK_PATH}`,
          callbackPadrao: `${ML_PUBLIC_ORIGIN}${ML_CALLBACK_PATH}`,
        },
        conexao: conexaoAtual
          ? {
              mlUserId: conexaoAtual.ml_user_id,
              nickname: conexaoAtual.nickname,
              siteId: conexaoAtual.site_id,
              scope: conexaoAtual.scope,
              conectadoPor: conexaoAtual.conectado_por,
              conectadoEm: conexaoAtual.conectado_em,
              renovadoEm: conexaoAtual.renovado_em,
              expiraEm: conexaoAtual.expires_at,
              ultimoErro: conexaoAtual.ultimo_erro,
              ultimoErroEm: conexaoAtual.ultimo_erro_em,
            }
          : null,
        teste,
        resumo,
        notificacoes,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("[mercadolivre/status]", error);
    return NextResponse.json({ error: "Erro ao carregar o status do Mercado Livre." }, { status: 500 });
  }
}
