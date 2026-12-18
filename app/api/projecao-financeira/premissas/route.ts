import { NextResponse } from "next/server";

import { autorizarProjecaoFinanceira, empresaNegada } from "@/lib/auth/projecao-financeira-guard";
import { getOrcamentoFinanceiro } from "@/lib/config/projecao-financeira";
import { COMPRA_GASTO_FORNECEDORES } from "@/lib/utils/compra-gastos-agregacao";
import { gravarPremissas, lerPremissas } from "@/lib/projecao-financeira/store";
import type {
  AjusteLinha,
  LinhaManualFluxo,
  PremissasProjecao,
  PremissasResposta,
} from "@/lib/projecao-financeira/tipos";

/** Premissas editadas na tela (por cima do budget): crescimento, verba, linhas, manuais. */
export async function GET(request: Request) {
  const autorizado = await autorizarProjecaoFinanceira(request);
  if ("erro" in autorizado) return autorizado.erro;
  const { searchParams } = new URL(request.url);
  const company = searchParams.get("company") ?? "";
  const negada = empresaNegada(autorizado.auth, company);
  if (negada) return negada;
  const ano = Number(searchParams.get("ano"));
  if (!getOrcamentoFinanceiro(company, ano)) {
    return NextResponse.json({ error: "Sem orçamento para esse ano." }, { status: 404 });
  }
  const lido = await lerPremissas(company, ano);
  const body: PremissasResposta = {
    premissas: sanear(lido.dados),
    podeEditar: autorizado.auth.podeEditar,
    updatedBy: lido.updatedBy,
    updatedAt: lido.updatedAt,
  };
  return NextResponse.json(body);
}

export async function PUT(request: Request) {
  const autorizado = await autorizarProjecaoFinanceira(request, { exigirEdicao: true });
  if ("erro" in autorizado) return autorizado.erro;
  const body = (await request.json().catch(() => null)) as
    | { company?: string; ano?: number; premissas?: unknown }
    | null;
  const company = body?.company ?? "";
  const negada = empresaNegada(autorizado.auth, company);
  if (negada) return negada;
  const ano = Number(body?.ano);
  if (!getOrcamentoFinanceiro(company, ano)) {
    return NextResponse.json({ error: "Sem orçamento para esse ano." }, { status: 404 });
  }
  const premissas = sanear(body?.premissas);
  await gravarPremissas(company, ano, premissas, autorizado.auth.username);
  const lido = await lerPremissas(company, ano);
  const resp: PremissasResposta = {
    premissas: sanear(lido.dados),
    podeEditar: true,
    updatedBy: lido.updatedBy,
    updatedAt: lido.updatedAt,
  };
  return NextResponse.json(resp);
}

// ───────────────────────── saneamento ─────────────────────────

const FORNECEDORES = new Set<string>(COMPRA_GASTO_FORNECEDORES.map((f) => f.valor));

function num(v: unknown, min = -Infinity, max = Infinity): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, n));
}

function lista12(v: unknown, min: number, max: number): (number | null)[] | null {
  if (!Array.isArray(v)) return null;
  const out = Array.from({ length: 12 }, (_, i) => num(v[i], min, max));
  return out.some((x) => x !== null) ? out : null;
}

function sanear(raw: unknown): PremissasProjecao {
  const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out: PremissasProjecao = {};

  if (p.nivel === "sku" || p.nivel === "linha") out.nivel = p.nivel;

  const cres = p.crescimento as Record<string, unknown> | undefined;
  if (cres && typeof cres === "object") {
    const lojas = lista12(cres.lojas, -0.95, 5);
    const web = lista12(cres.web, -0.95, 5);
    if (lojas || web) out.crescimento = { ...(lojas ? { lojas } : {}), ...(web ? { web } : {}) };
  }

  const orc = lista12(p.orcadoCompras, 0, 1e9);
  if (orc) out.orcadoCompras = orc;

  const linhas = p.linhas as Record<string, unknown> | undefined;
  if (linhas && typeof linhas === "object") {
    const ls: Record<string, AjusteLinha> = {};
    for (const [key, v] of Object.entries(linhas).slice(0, 2000)) {
      if (!v || typeof v !== "object") continue;
      const a = v as Record<string, unknown>;
      const aj: AjusteLinha = {};
      const custo = num(a.custoUnit, 0, 1e6);
      if (custo !== null) aj.custoUnit = custo;
      if (typeof a.fornecedor === "string" && FORNECEDORES.has(a.fornecedor)) {
        aj.fornecedor = a.fornecedor as AjusteLinha["fornecedor"];
      }
      if (a.aba === "seda" || a.aba === "outros") aj.aba = a.aba;
      if (typeof a.ativa === "boolean") aj.ativa = a.ativa;
      const cob = num(a.coberturaDias, 1, 720);
      if (cob !== null) aj.coberturaDias = Math.round(cob);
      const prod = num(a.producaoDias, 0, 720);
      if (prod !== null) aj.producaoDias = Math.round(prod);
      if (Object.keys(aj).length > 0) ls[key.slice(0, 200)] = aj;
    }
    if (Object.keys(ls).length > 0) out.linhas = ls;
  }

  if (Array.isArray(p.manuais)) {
    const manuais: LinhaManualFluxo[] = [];
    for (const m of p.manuais.slice(0, 50)) {
      if (!m || typeof m !== "object") continue;
      const o = m as Record<string, unknown>;
      const rotulo = String(o.rotulo ?? "").trim().slice(0, 120);
      if (!rotulo) continue;
      manuais.push({
        id: String(o.id ?? "").slice(0, 60) || `m${manuais.length + 1}`,
        rotulo,
        valores: Array.from({ length: 12 }, (_, i) => num((o.valores as unknown[])?.[i], -1e9, 1e9) ?? 0),
        observacao: o.observacao ? String(o.observacao).slice(0, 500) : null,
      });
    }
    if (manuais.length > 0) out.manuais = manuais;
  }
  return out;
}
