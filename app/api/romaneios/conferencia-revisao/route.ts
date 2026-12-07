import { NextResponse } from "next/server";
import { findUserByUsername } from "@/lib/auth/users-store";
import { canRevisarConferencia, isReadOnlyRole } from "@/lib/auth/permissions";
import { getPermissaoByUsername } from "@/lib/utils/transferencia-permissoes-store";
import { operaNaFilial } from "@/lib/utils/transferencia-permissoes-filiais";
import { getActiveFilial } from "@/lib/config/company";
import { resolveCompanyDynamic } from "@/lib/config/company-server";
import {
  getRevisao,
  resolverRevisao,
  resolverSinalizacao,
  sinalizarDivergencia,
  type ItemRevisao,
} from "@/lib/utils/romaneio-revisao-store";
import { agoraBrasil, anotarObsRomaneio } from "@/lib/server/obs-operacao";

/**
 * Divergência de conferência — ver lib/utils/romaneio-revisao-store.ts.
 *
 * GET  ?company&romaneio&filialDestino → { revisao }
 * POST { acao: "sinalizar" } — a loja sinaliza o que contou diferente. Só aviso:
 *      a entrada é completa (regra 04/12/2026), nada vai ao Linx por aqui.
 * POST { acao: "resolver", resultado: "procede" | "nao_procede", obs } — logística
 *      verifica a sinalização com as lojas e fecha.
 * POST { acao: "cancelar" } — fecha uma conferência antiga `pendente` (fluxo que
 *      não é mais aberto) para a loja conferir de novo.
 * POST { acao: "enviar" } — DESATIVADO em 04/12/2026: a loja não manda mais
 *      conferência parcial; confirma completo e sinaliza.
 *
 * A APROVAÇÃO das `pendente` antigas continua sendo a própria confirmação
 * (`confirmar-lote` em /api/romaneio-confirmar-entrada com `aprovacaoRevisao`).
 */

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const companyKey = url.searchParams.get("company") ?? "";
    const romaneioId = url.searchParams.get("romaneio") ?? "";
    const filialDestino = url.searchParams.get("filialDestino") ?? "";
    if (!companyKey || !romaneioId || !filialDestino) {
      return NextResponse.json({ error: "Parâmetros company, romaneio e filialDestino são obrigatórios" }, { status: 400 });
    }
    const companyConfig = await resolveCompanyDynamic(companyKey);
    const fd = (getActiveFilial(companyConfig, filialDestino) || filialDestino).trim();
    const revisao = await getRevisao(companyKey, romaneioId, fd);
    return NextResponse.json({ revisao });
  } catch (err) {
    console.error("GET conferencia-revisao:", err);
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erro interno" }, { status: 500 });
  }
}

function normalizarItens(raw: unknown): ItemRevisao[] {
  if (!Array.isArray(raw)) return [];
  const out: ItemRevisao[] = [];
  for (const it of raw as Array<Record<string, unknown>>) {
    const produto = String(it?.produto ?? "").trim();
    if (!produto) continue;
    let tamanhos: Record<number, number> | null = null;
    if (it.tamanhos && typeof it.tamanhos === "object") {
      tamanhos = {};
      for (const [k, v] of Object.entries(it.tamanhos as Record<string, unknown>)) {
        const t = Number(k);
        const q = Math.floor(Number(v));
        if (Number.isInteger(t) && t >= 1 && t <= 48 && Number.isFinite(q) && q >= 0) tamanhos[t] = q;
      }
      if (Object.keys(tamanhos).length === 0) tamanhos = null;
    }
    out.push({
      produto,
      corProduto: String(it.corProduto ?? "").trim(),
      qtdeEnviada: Math.max(0, Math.floor(Number(it.qtdeEnviada) || 0)),
      qtdeConferida: Math.max(0, Math.floor(Number(it.qtdeConferida) || 0)),
      tamanhos,
    });
  }
  return out;
}

export async function POST(request: Request) {
  try {
    const username = request.headers.get("x-auth-username")?.trim();
    if (!username) {
      return NextResponse.json({ error: "Usuário não identificado. Faça login novamente." }, { status: 401 });
    }
    const user = await findUserByUsername(username);
    if (!user) return NextResponse.json({ error: "Usuário não encontrado" }, { status: 403 });
    if (isReadOnlyRole(user.role)) {
      return NextResponse.json({ error: "Acesso somente leitura." }, { status: 403 });
    }

    const body = (await request.json()) as {
      acao: "enviar" | "cancelar" | "sinalizar" | "resolver";
      resultado?: string;
      obs?: string;
      romaneioEntrada?: string;
      companyKey: string;
      romaneioId: string;
      filialDestino: string;
      filialOrigem?: string;
      dataRomaneio?: string;
      itens?: unknown;
    };
    const { acao, companyKey, romaneioId } = body;
    if (!companyKey || !romaneioId || !body.filialDestino) {
      return NextResponse.json({ error: "Campos obrigatórios: companyKey, romaneioId, filialDestino" }, { status: 400 });
    }
    const companyConfig = await resolveCompanyDynamic(companyKey);
    const fd = (getActiveFilial(companyConfig, body.filialDestino) || body.filialDestino).trim();
    const revisor = canRevisarConferencia(user.role);

    // Mesma checagem de filial da confirmação: a loja só mexe no que é dela.
    if (!revisor) {
      const permissao = await getPermissaoByUsername(username);
      if (!permissao) return NextResponse.json({ error: "Sem permissão configurada." }, { status: 403 });
      const filialOk =
        !permissao.filialAtribuida ||
        permissao.filialAtribuida === "TODAS" ||
        permissao.filialAtribuida === fd ||
        operaNaFilial(permissao, companyConfig, fd) ||
        permissao.filiaisDestino.length === 0 ||
        permissao.filiaisDestino.some((f) => getActiveFilial(companyConfig, f || "").trim() === fd);
      if (!filialOk) return NextResponse.json({ error: "Sem permissão para esta filial." }, { status: 403 });
    }

    if (acao === "enviar") {
      return NextResponse.json(
        {
          error:
            "A conferência parcial não vai mais para a logística: confirme o romaneio (entra como saiu) e a divergência fica sinalizada. Atualize a tela.",
        },
        { status: 410 }
      );
    }

    if (acao === "sinalizar") {
      const itens = normalizarItens(body.itens);
      if (itens.length === 0) {
        return NextResponse.json({ error: "Sinalização sem itens." }, { status: 400 });
      }
      const filialOrigem = (body.filialOrigem ?? "").trim();
      const ok = await sinalizarDivergencia({
        companyKey,
        romaneioId,
        filialDestino: fd,
        filialOrigem,
        dataRomaneio: body.dataRomaneio ?? "",
        itens,
        enviadoPor: username,
        romaneioEntrada: body.romaneioEntrada,
      });
      if (!ok) {
        return NextResponse.json(
          { error: "Este romaneio já tem uma conferência resolvida pela logística — atualize a tela." },
          { status: 409 }
        );
      }
      const pecasEnviadas = itens.reduce((s, it) => s + it.qtdeEnviada, 0);
      const pecasConferidas = itens.reduce((s, it) => s + it.qtdeConferida, 0);
      const itensDif = itens.filter((it) => it.qtdeConferida !== it.qtdeEnviada).length;
      // Rastro no OBS do romaneio conferido (best-effort, como as outras anotações).
      await anotarObsRomaneio({
        tipo: filialOrigem ? "saida" : "entrada",
        romaneio: romaneioId,
        filial: filialOrigem || fd,
        linha:
          `DIVERGENCIA SINALIZADA EM ${fd} (ENTRADA COMPLETA) | loja contou ${pecasConferidas}/${pecasEnviadas} pecas, ` +
          `${itensDif} item(ns) diferente(s) | POR: ${username} | ${agoraBrasil()}`,
      }).catch((e) => console.error("Erro ao anotar OBS da sinalização", e));
      const revisao = await getRevisao(companyKey, romaneioId, fd);
      return NextResponse.json({ success: true, revisao });
    }

    if (acao === "resolver") {
      if (!revisor) {
        return NextResponse.json({ error: "Só a logística verifica divergência sinalizada." }, { status: 403 });
      }
      const resultado = body.resultado === "procede" || body.resultado === "nao_procede" ? body.resultado : null;
      if (!resultado) {
        return NextResponse.json({ error: "Informe se a divergência procede ou não." }, { status: 400 });
      }
      const obs = (body.obs ?? "").trim().slice(0, 1000);
      const ok = await resolverSinalizacao({
        companyKey,
        romaneioId,
        filialDestino: fd,
        status: resultado,
        resolvidoPor: username,
        obs,
      });
      if (!ok) {
        return NextResponse.json({ error: "Não há divergência sinalizada em aberto — atualize a tela." }, { status: 409 });
      }
      const revisao = await getRevisao(companyKey, romaneioId, fd);
      await anotarObsRomaneio({
        tipo: revisao?.filialOrigem ? "saida" : "entrada",
        romaneio: romaneioId,
        filial: revisao?.filialOrigem || fd,
        linha:
          `DIVERGENCIA EM ${fd} VERIFICADA: ${resultado === "procede" ? "PROCEDE" : "NAO PROCEDE"}` +
          `${obs ? ` | ${obs.replace(/s+/g, " ").slice(0, 200)}` : ""} | POR: ${username} | ${agoraBrasil()}`,
      }).catch((e) => console.error("Erro ao anotar OBS da verificação", e));
      return NextResponse.json({ success: true, revisao });
    }

    if (acao === "cancelar") {
      const atual = await getRevisao(companyKey, romaneioId, fd);
      if (!atual || atual.status !== "pendente") {
        return NextResponse.json({ error: "Não há conferência aguardando a logística." }, { status: 409 });
      }
      await resolverRevisao({ companyKey, romaneioId, filialDestino: fd, status: "cancelada", resolvidoPor: username });
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: "Ação inválida." }, { status: 400 });
  } catch (err) {
    console.error("POST conferencia-revisao:", err);
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erro interno" }, { status: 500 });
  }
}
