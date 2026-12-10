import { NextResponse } from "next/server";

import { getMlAppId } from "@/lib/mercadolivre/config";
import { registrarNotificacao } from "@/lib/mercadolivre/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Webhook do Mercado Livre — URL cadastrada no DevCenter:
 *   https://multi-dashboard.vercel.app/api/mercadolivre/webhook
 *
 * - GET: teste de vida (abrir no navegador antes de cadastrar).
 * - POST: aviso do ML. O ML NÃO assina a notificação (não há HMAC; o x-signature é do
 *   Mercado Pago). O aviso é só um ponteiro ({ resource: "/orders/123", topic, ... }),
 *   então: (1) confere o application_id; (2) não confia no corpo — quem lê o dado é o
 *   processador, na API do ML com token válido; (3) responde 200 SEMPRE e rápido: se
 *   demorar ou der erro o ML reenvia e o mesmo aviso é processado duas vezes.
 *
 * Aqui só se ENFILEIRA (tabela ml_notificacoes). Nada é processado dentro da requisição.
 */
export async function GET() {
  return NextResponse.json({
    status: "ok",
    service: "ml-webhook",
    appIdConfigurado: Boolean(getMlAppId()),
  });
}

function texto(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  return String(v).slice(0, 500);
}

export async function POST(request: Request) {
  let aviso: Record<string, unknown> | null = null;
  try {
    const raw = await request.text();
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) aviso = parsed as Record<string, unknown>;
  } catch {
    // corpo inválido: responde 200 assim mesmo para o ML não reenviar
  }
  if (!aviso) return NextResponse.json({ recebido: true });

  const appId = getMlAppId();
  const applicationId = texto(aviso.application_id);
  const appConfere = Boolean(appId) && applicationId === appId;

  // Antes do ML_CLIENT_ID estar na Vercel, registra tudo (marcado como "não confere")
  // para dar para ver o teste do ML chegando. Depois, aviso de outro app é descartado
  // sem gravar — a URL é pública e qualquer um pode mandar POST aqui.
  if (appId && !appConfere) {
    console.warn(`[ml-webhook] aviso ignorado: application_id ${applicationId} não confere`);
    return NextResponse.json({ recebido: true });
  }

  try {
    const attempts = Number(aviso.attempts);
    await registrarNotificacao({
      topic: texto(aviso.topic),
      resource: texto(aviso.resource),
      mlUserId: texto(aviso.user_id),
      applicationId,
      attempts: Number.isFinite(attempts) ? attempts : null,
      sentAt: texto(aviso.sent),
      appConfere,
      corpo: aviso,
    });
  } catch (error) {
    // Falha no Neon não pode virar erro para o ML (ele reenviaria em loop); fica no log.
    console.error("[ml-webhook] falha ao gravar aviso", error, JSON.stringify(aviso).slice(0, 500));
  }

  return NextResponse.json({ recebido: true });
}
