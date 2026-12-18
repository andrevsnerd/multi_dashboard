import { NextResponse } from "next/server";

import { autorizarProjecaoFinanceira, empresaNegada } from "@/lib/auth/projecao-financeira-guard";
import {
  fornecedorPorMes,
  gravarCanalLancamento,
  lancamentosDoMes,
  substituirLancamentosFornecedor,
  ultimaImportacaoFornecedor,
} from "@/lib/projecao-financeira/store";
import type { FornecedorResposta, LancamentoFornecedor } from "@/lib/projecao-financeira/tipos";

/**
 * Planilha "fornecedor-geral" do financeiro.
 *  GET  ?company&de=YYYY-MM&ate=YYYY-MM   → soma por mês de caixa (pago × a pagar × dívida)
 *  GET  ?company&mes=YYYY-MM               → lançamentos do mês (detalhe)
 *  POST { company, arquivo, dataReferencia, lancamentos, linhasIgnoradas } → substitui tudo
 *  PATCH { company, chave, canal: "corporativo" | "varejo" | null } → marca o lançamento
 */
export async function GET(request: Request) {
  const autorizado = await autorizarProjecaoFinanceira(request);
  if ("erro" in autorizado) return autorizado.erro;
  const { searchParams } = new URL(request.url);
  const company = searchParams.get("company") ?? "";
  const negada = empresaNegada(autorizado.auth, company);
  if (negada) return negada;
  const ymOk = (v: string | null) => !!v && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

  try {
    const mes = searchParams.get("mes");
    if (ymOk(mes)) {
      return NextResponse.json({
        lancamentos: await lancamentosDoMes(company, mes!),
        podeEditar: autorizado.auth.podeEditar,
      });
    }
    const de = searchParams.get("de");
    const ate = searchParams.get("ate");
    if (!ymOk(de) || !ymOk(ate)) {
      return NextResponse.json({ error: "Informe de/ate no formato YYYY-MM." }, { status: 400 });
    }
    const [importacao, meses] = await Promise.all([
      ultimaImportacaoFornecedor(company),
      fornecedorPorMes(company, de!, ate!),
    ]);
    const body: FornecedorResposta = { importacao, meses, podeEnviar: autorizado.auth.podeEditar };
    return NextResponse.json(body);
  } catch (error) {
    console.error("Erro ao ler planilha de fornecedores", error);
    return NextResponse.json({ error: "Erro ao ler a planilha de fornecedores." }, { status: 500 });
  }
}

const DATA = /^\d{4}-\d{2}-\d{2}$/;

export async function POST(request: Request) {
  const autorizado = await autorizarProjecaoFinanceira(request, { exigirEdicao: true });
  if ("erro" in autorizado) return autorizado.erro;
  const body = (await request.json().catch(() => null)) as {
    company?: string;
    arquivo?: string;
    dataReferencia?: string | null;
    lancamentos?: unknown[];
    linhasIgnoradas?: number;
  } | null;
  const company = body?.company ?? "";
  const negada = empresaNegada(autorizado.auth, company);
  if (negada) return negada;
  if (!company || !Array.isArray(body?.lancamentos)) {
    return NextResponse.json({ error: "Envio sem lançamentos." }, { status: 400 });
  }
  if (body.lancamentos.length > 60000) {
    return NextResponse.json({ error: "Arquivo grande demais (mais de 60 mil linhas)." }, { status: 413 });
  }

  const texto = (v: unknown, max: number) => String(v ?? "").slice(0, max);
  const lancamentos: LancamentoFornecedor[] = [];
  let invalidas = 0;
  for (const raw of body.lancamentos) {
    const l = (raw ?? {}) as Record<string, unknown>;
    const dataCaixa = String(l.dataCaixa ?? "");
    const valor = Number(l.valor);
    if (!DATA.test(dataCaixa) || !Number.isFinite(valor)) {
      invalidas += 1;
      continue;
    }
    const comp = String(l.dataCompetencia ?? "");
    lancamentos.push({
      dataCaixa,
      dataCompetencia: DATA.test(comp) ? comp : null,
      valor: Math.round(valor * 100) / 100,
      status: l.status === "PAGO" ? "PAGO" : "PENDENTE",
      classificacao: texto(l.classificacao, 120),
      colecao: texto(l.colecao, 120),
      descricao: texto(l.descricao, 300),
      matriz: texto(l.matriz, 40),
      loja: texto(l.loja, 120),
      formaPgto: texto(l.formaPgto, 60),
    });
  }
  // Envio vazio apagaria o razão inteiro: recusa em vez de "atualizar" para nada.
  if (lancamentos.length === 0) {
    return NextResponse.json({ error: "Nenhum lançamento válido no arquivo." }, { status: 400 });
  }

  const dataRef = body.dataReferencia && DATA.test(body.dataReferencia) ? body.dataReferencia : null;
  try {
    await substituirLancamentosFornecedor(company, lancamentos, {
      dataReferencia: dataRef,
      arquivo: texto(body.arquivo, 200),
      linhas: lancamentos.length,
      linhasIgnoradas: (Number(body.linhasIgnoradas) || 0) + invalidas,
      enviadoPor: autorizado.auth.username,
    });
  } catch (error) {
    console.error("Erro ao gravar planilha de fornecedores", error);
    return NextResponse.json({ error: "Erro ao gravar a planilha. Nada foi alterado." }, { status: 500 });
  }
  return NextResponse.json({ ok: true, linhas: lancamentos.length, invalidas });
}

export async function PATCH(request: Request) {
  const autorizado = await autorizarProjecaoFinanceira(request, { exigirEdicao: true });
  if ("erro" in autorizado) return autorizado.erro;
  const body = (await request.json().catch(() => null)) as {
    company?: string;
    chave?: string;
    canal?: string | null;
  } | null;
  const company = body?.company ?? "";
  const negada = empresaNegada(autorizado.auth, company);
  if (negada) return negada;
  const chave = String(body?.chave ?? "");
  const canal = body?.canal === "corporativo" || body?.canal === "varejo" ? body.canal : null;
  if (!company || !/^[0-9a-f]{24}$/.test(chave) || (body?.canal != null && canal === null)) {
    return NextResponse.json({ error: "Marcação inválida." }, { status: 400 });
  }
  try {
    await gravarCanalLancamento(company, chave, canal, autorizado.auth.username);
    return NextResponse.json({ ok: true, chave, canal });
  } catch (error) {
    console.error("Erro ao marcar lançamento", error);
    return NextResponse.json({ error: "Não gravou a marcação." }, { status: 500 });
  }
}
