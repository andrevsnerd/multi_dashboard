import { NextResponse } from "next/server";

import { hasPostgres } from "@/lib/db/neon";
import {
  destinosDaEmpresa,
  getDestino,
  isRetiradasCompany,
  statusDaRetirada,
} from "@/lib/retiradas/destinos";
import { resolverEscopoRetiradas, type RetiradaEscopo } from "@/lib/retiradas/escopo";
import {
  aplicarAcao,
  definirDestino,
  definirRetiradaInicio,
  getRetirada,
  getRetiradaSyncState,
  listarRetiradas,
  type RetiradaAcao,
  type RetiradaRow,
} from "@/lib/retiradas/store";
import { RETIRADAS_INICIO, inicioEfetivo, sincronizarRetiradas } from "@/lib/retiradas/sync";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Retiradas do e-commerce (pedido Shopify com frete "Retire na loja…"). Sistema próprio,
 * sem Linx: o e-commerce confirma o envio pra loja, a loja confirma o recebimento.
 *
 * GET  /api/retiradas-ecommerce?company=scarfme[&refresh=1]
 * POST /api/retiradas-ecommerce  { company, orderId, acao, destino? }
 *      acao: enviar | desfazer-envio | receber | desfazer-recebimento | destino
 * POST /api/retiradas-ecommerce  { company, acao: "inicio", data: "YYYY-MM-DD" }  (só admin)
 * Header x-auth-username em tudo.
 */

function view(row: RetiradaRow) {
  const company = row.company;
  return {
    ...row,
    status: statusDaRetirada({ cancelado: !!row.cancelledAt, enviadoEm: row.enviadoEm, recebidoEm: row.recebidoEm }),
    destinoLabel: getDestino(company, row.destino)?.label ?? null,
  };
}

/** A loja só enxerga o que é dela e já saiu do e-commerce. */
function visivelPara(escopo: RetiradaEscopo, row: RetiradaRow): boolean {
  if (escopo.perfil !== "loja") return true;
  return !!row.enviadoEm && !!row.destino && escopo.destinosLoja.includes(row.destino);
}

function semNeon() {
  return NextResponse.json({ error: "Banco do dashboard (Neon) não configurado neste ambiente." }, { status: 503 });
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const company = searchParams.get("company");
  if (!isRetiradasCompany(company)) {
    return NextResponse.json({ error: "Empresa sem retirada na loja." }, { status: 400 });
  }
  if (!hasPostgres()) return semNeon();

  const { escopo, error } = await resolverEscopoRetiradas(request.headers.get("x-auth-username"), company);
  if (error) return error;

  // A loja só vê o que o e-commerce já confirmou aqui dentro: não precisa ir ao Shopify.
  let syncError: string | null = null;
  if (escopo.perfil !== "loja") {
    try {
      const refresh = searchParams.get("refresh") === "1";
      const result = await sincronizarRetiradas(company, { budgetMs: 12_000, minIntervalSeconds: refresh ? 10 : 60 });
      syncError = result.error ?? null;
    } catch (cause) {
      syncError = cause instanceof Error ? cause.message : String(cause);
      console.error("[retiradas-ecommerce] varredura falhou", cause);
    }
  }

  try {
    const state = await getRetiradaSyncState(company);
    const inicio = inicioEfetivo(state);
    const rows = await listarRetiradas(company, inicio);
    return NextResponse.json({
      escopo: {
        perfil: escopo.perfil,
        podeEnviar: escopo.podeEnviar,
        podeReceber: escopo.podeReceber,
        podeAlterarInicio: escopo.perfil === "admin",
        destinosLoja: escopo.destinosLoja,
      },
      destinos: destinosDaEmpresa(company).map((d) => ({ key: d.key, label: d.label })),
      pedidos: rows.filter((r) => visivelPara(escopo, r)).map(view),
      sync: {
        ultimaVarredura: state?.lastCompleteAt ?? null,
        erro: syncError ?? state?.lastError ?? null,
      },
      inicio,
      inicioPadrao: new Date(RETIRADAS_INICIO).toISOString(),
    });
  } catch (cause) {
    console.error("[retiradas-ecommerce] leitura falhou", cause);
    return NextResponse.json(
      { error: cause instanceof Error ? cause.message : "Não foi possível carregar as retiradas." },
      { status: 500 },
    );
  }
}

const ACOES = new Set<RetiradaAcao | "destino">(["enviar", "desfazer-envio", "receber", "desfazer-recebimento", "destino"]);

/** Por que a ação não passou — o pedido mudou de estado (outra pessoa mexeu) ou não pode. */
function motivoConflito(acao: RetiradaAcao | "destino", row: RetiradaRow): string {
  if (acao === "enviar") {
    if (row.enviadoEm) return `Já enviado por ${row.enviadoPor ?? "outro usuário"}.`;
    if (row.cancelledAt) return "Pedido cancelado no Shopify: não envie.";
    if (!row.destino) return "Escolha a loja de retirada antes de enviar.";
  }
  if (acao === "desfazer-envio") {
    if (row.recebidoEm) return "A loja já confirmou o recebimento: o envio não pode ser desfeito.";
    if (!row.enviadoEm) return "Este pedido não está enviado.";
  }
  if (acao === "receber") {
    if (row.recebidoEm) return `Já recebido por ${row.recebidoPor ?? "outro usuário"}.`;
    if (!row.enviadoEm) return "O e-commerce ainda não confirmou o envio deste pedido (ou desfez o envio).";
  }
  if (acao === "desfazer-recebimento" && !row.recebidoEm) return "Este pedido não está recebido.";
  if (acao === "destino" && row.enviadoEm) return "Pedido já enviado: a loja não pode mais ser trocada.";
  return "O pedido mudou enquanto a tela estava aberta. Atualize e tente de novo.";
}

/** "YYYY-MM-DD" (dia em São Paulo) → início do dia, ou null se inválido/fora da faixa. */
function inicioDoDia(data: string | undefined): string | null {
  if (!data || !/^\d{4}-\d{2}-\d{2}$/.test(data)) return null;
  const d = new Date(`${data}T00:00:00-03:00`);
  if (Number.isNaN(d.getTime())) return null;
  // Não pode ser no futuro; nem antes de 2026 (a varredura percorreria o histórico inteiro).
  if (d.getTime() > Date.now() || d.getTime() < new Date("2026-01-01T00:00:00-03:00").getTime()) return null;
  return d.toISOString();
}

async function alterarInicio(company: Parameters<typeof definirRetiradaInicio>[0], request: Request, data?: string) {
  if (!hasPostgres()) return semNeon();
  const { escopo, error } = await resolverEscopoRetiradas(request.headers.get("x-auth-username"), company);
  if (error) return error;
  if (escopo.perfil !== "admin") {
    return NextResponse.json({ error: "Só o admin altera a data de início." }, { status: 403 });
  }
  const inicio = inicioDoDia(data);
  if (!inicio) {
    return NextResponse.json({ error: "Data inválida: use um dia entre 01/01/2026 e hoje." }, { status: 400 });
  }
  await definirRetiradaInicio(company, inicio);
  return NextResponse.json({ inicio });
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as {
    company?: string;
    orderId?: string;
    acao?: string;
    destino?: string;
    data?: string;
  } | null;
  const company = body?.company ?? null;
  if (body?.acao === "inicio" && isRetiradasCompany(company)) {
    return alterarInicio(company, request, body.data);
  }
  const orderId = String(body?.orderId ?? "").trim();
  const acao = body?.acao as RetiradaAcao | "destino" | undefined;

  if (!isRetiradasCompany(company)) {
    return NextResponse.json({ error: "Empresa sem retirada na loja." }, { status: 400 });
  }
  if (!orderId || !acao || !ACOES.has(acao)) {
    return NextResponse.json({ error: "Pedido ou ação inválidos." }, { status: 400 });
  }
  if (!hasPostgres()) return semNeon();

  const { escopo, error } = await resolverEscopoRetiradas(request.headers.get("x-auth-username"), company);
  if (error) return error;

  const atual = await getRetirada(company, orderId);
  if (!atual) return NextResponse.json({ error: "Pedido de retirada não encontrado." }, { status: 404 });

  const ladoEcommerce = acao === "enviar" || acao === "desfazer-envio" || acao === "destino";
  if (ladoEcommerce && !escopo.podeEnviar) {
    return NextResponse.json({ error: "Só o e-commerce confirma o envio e escolhe a loja." }, { status: 403 });
  }
  if (!ladoEcommerce) {
    const daLoja = escopo.perfil === "admin" || (!!atual.destino && escopo.destinosLoja.includes(atual.destino));
    if (!escopo.podeReceber || !daLoja) {
      return NextResponse.json({ error: "Só a loja de retirada confirma o recebimento." }, { status: 403 });
    }
  }

  let atualizado: RetiradaRow | null;
  if (acao === "destino") {
    const destino = getDestino(company, body?.destino);
    if (!destino) return NextResponse.json({ error: "Loja de retirada inválida." }, { status: 400 });
    atualizado = await definirDestino(company, orderId, destino.key, escopo.username);
  } else {
    atualizado = await aplicarAcao(company, orderId, acao, escopo.username);
  }

  if (!atualizado) {
    const agora = (await getRetirada(company, orderId)) ?? atual;
    return NextResponse.json({ error: motivoConflito(acao, agora), pedido: view(agora) }, { status: 409 });
  }
  return NextResponse.json({ pedido: view(atualizado) });
}
