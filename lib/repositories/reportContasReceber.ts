import sql from "mssql";

import { withRequest } from "@/lib/db/connection";
import { getFilialGroupMembers, VAREJO_VALUE, type CompanyKey } from "@/lib/config/company";
import { getFilialById } from "@/lib/config/filial-registry";
import { liveNameForIncoming, resolveCompanyLive } from "@/lib/server/company-live";
import { fetchSalesTotals } from "@/lib/services/salesTotals";
import { normalizeRangeForQuery } from "@/lib/utils/date";
import {
  CR_CATEGORIAS,
  CR_FORMAS_VENDA,
  CR_MES_FIELD,
  CR_SIDE_CONFERENCIA,
  CR_SIDE_INFO,
  CR_SIDE_OUTROS,
  CR_SIDE_VENDAS,
  type CrCategoriaKey,
} from "@/lib/reports/contas-receber";
import type { ReportFilters, ReportResult, ReportRow, ReportSummaryMetric } from "@/lib/reports/types";

/**
 * Análise "Contas a receber (lojas físicas)" — a mesma conta da planilha
 * relatorios/Contas_a_Receber_Lojas_2025_2026.xlsx (nov/2026), agora no Gerador.
 *
 * FONTE: o PAGAMENTO registrado no caixa das lojas (`LOJA_VENDA_PGTO` + `LOJA_VENDA_PARCELAS`):
 * forma de pagamento (`TIPOS_PGTO`), valor e nº de parcelas do cartão. Não é conta de venda —
 * é "como a venda foi paga" —, por isso não passa pelas funções canônicas de venda; o total
 * pago é CONFERIDO contra a venda oficial (`fetchSalesTotals`, regra com trocas) e a
 * conferência vai junto no resultado (bateu a 0,002% em 2025/2026).
 *   - `VALOR` já vem líquido de cancelamento e de troco (linha cancelada grava 0).
 *   - Vales e brindes não são dinheiro entrando → fora (somados à parte).
 *
 * DATA DE RECEBIMENTO (estimada — o Linx guarda a venda inteira, não a baixa das parcelas;
 * `CTB_CHEQUE_CARTAO` está parado desde antes de 2023):
 *   - dinheiro, PIX e "outros" sem vencimento: no dia da venda;
 *   - débito: próximo dia útil;
 *   - crédito 1x: 30 dias depois; parcelado: valor ÷ parcelas, parcela k em 30×k dias;
 *     sempre empurrado para o próximo dia útil (sem fim de semana e feriado nacional);
 *   - boleto, duplicata, vale funcionário: pelo VENCIMENTO gravado.
 * TAXAS: as cadastradas no Linx (`ADMINISTRADORAS_CARTAO_TARIFA`): débito, crédito à vista e
 * crédito parcelado (o Linx tem uma taxa só para 2x a 6x). Sem cadastro, 1,1% / 2,1% / 2,3%.
 *
 * ESCOPO: lojas da empresa (pelo cadastro de filiais; loja já fechada entra pela EMPRESA do
 * Linx que ela divide com uma loja do cadastro), ou a filial escolhida (grupo inteiro).
 * E-commerce não passa pelo caixa — fica de fora.
 */

const TIPOS_EXCLUIDOS = new Set(["V", "R", "&", "X", "T", "Q", "Y", "W", ">"]);
const TIPOS_CREDITO = new Set(["A", "I", "B"]);
const TIPOS_DEBITO = new Set(["E", "K"]);
const TIPOS_PIX = new Set(["Z", "|"]);
/** Folga de venda antes do início: a 6ª parcela cai em ~180 dias (+ dias úteis). */
const DIAS_ANTES = 200;
const TAXAS_PADRAO = { debito: 0.011, vista: 0.021, parcelado: 0.023 };
const MESES = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];

const round2 = (n: number) => Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function parseYmd(s: string): Date {
  return new Date(`${s}T00:00:00Z`);
}
function addDias(d: Date, n: number): Date {
  return new Date(d.getTime() + n * 86400000);
}
function hojeSaoPaulo(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
}
function mesLabel(ym: string): string {
  const [y, m] = ym.split("-");
  return `${MESES[Number(m) - 1]}/${y.slice(2)}`;
}
function normNome(s: unknown): string {
  return String(s ?? "").trim().replace(/\s+/g, " ").toUpperCase();
}

// ---------- dias úteis: fim de semana + feriados nacionais/bancários ----------
function pascoa(y: number): Date {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31), dia = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(y, mes - 1, dia));
}
const feriadosCache = new Map<number, Set<string>>();
function feriadosDoAno(y: number): Set<string> {
  let s = feriadosCache.get(y);
  if (s) return s;
  s = new Set(["01-01", "04-21", "05-01", "09-07", "10-12", "11-02", "11-15", "11-20", "12-25"].map((md) => `${y}-${md}`));
  const p = pascoa(y);
  for (const off of [-48, -47, -2, 60]) s.add(ymd(addDias(p, off))); // carnaval seg/ter, sexta santa, corpus christi
  feriadosCache.set(y, s);
  return s;
}
function diaUtil(d: Date): Date {
  let x = d;
  while (x.getUTCDay() === 0 || x.getUTCDay() === 6 || feriadosDoAno(x.getUTCFullYear()).has(ymd(x))) {
    x = addDias(x, 1);
  }
  return x;
}

interface LinhaPgto {
  data: string;
  tipo: string;
  forma: string | null;
  parcelas: number;
  venc: string | null;
  valor: number;
}

interface FilialPgto {
  cod: string;
  nome: string;
  nomeRaw: string;
  empresa: number | null;
}

/** Taxas cadastradas no Linx; a mais frequente de cada tipo, sem as de filial específica. */
async function fetchTaxasLinx(): Promise<{ debito: number; vista: number; parcelado: number; fonte: string }> {
  try {
    const rows = await withRequest(async (request) => {
      const r = await request.query(`
        SELECT UPPER(RTRIM(DESC_TARIFA)) AS descr, MAXIMO_PARCELAS AS maxParc, TAXA_ADMINISTRACAO AS taxa
        FROM ADMINISTRADORAS_CARTAO_TARIFA WITH (NOLOCK)
        WHERE TAXA_ADMINISTRACAO > 0 AND COD_FILIAL IS NULL
          AND (FIM_VIGENCIA IS NULL OR FIM_VIGENCIA >= GETDATE())`);
      return r.recordset as { descr: string; maxParc: number | null; taxa: number }[];
    });
    const moda = (vals: number[]) => {
      if (vals.length === 0) return null;
      const cont = new Map<number, number>();
      vals.forEach((v) => cont.set(v, (cont.get(v) ?? 0) + 1));
      return [...cont.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
    };
    const deb = moda(rows.filter((r) => r.descr.includes("DEBITO")).map((r) => Number(r.taxa)));
    const cred = rows.filter((r) => !r.descr.includes("DEBITO"));
    const vis = moda(cred.filter((r) => Number(r.maxParc ?? 1) <= 1).map((r) => Number(r.taxa)));
    const par = moda(cred.filter((r) => Number(r.maxParc ?? 1) > 1).map((r) => Number(r.taxa)));
    const fonte = deb != null && vis != null && par != null ? "linx" : "padrão";
    const frac = (pct: number) => Math.round(pct * 10000) / 1000000; // 2,1 → 0,021 (sem lixo de float)
    return {
      debito: deb != null ? frac(deb) : TAXAS_PADRAO.debito,
      vista: vis != null ? frac(vis) : TAXAS_PADRAO.vista,
      parcelado: par != null ? frac(par) : TAXAS_PADRAO.parcelado,
      fonte,
    };
  } catch {
    return { ...TAXAS_PADRAO, fonte: "padrão" };
  }
}

export async function fetchContasReceber(filters: ReportFilters): Promise<ReportResult> {
  const company = await resolveCompanyLive(filters.company);
  if (!company) return { rows: [], total: 0, truncated: false };
  const companyKey = company.key as CompanyKey;

  const range = normalizeRangeForQuery({ start: filters.start, end: filters.end });
  const inicio = ymd(range.start);
  const fim = ymd(addDias(range.end, -1)); // inclusivo
  const hoje = hojeSaoPaulo();
  const fimVenda = fim < hoje ? fim : hoje; // venda só até hoje: o resto do período é "a receber"
  const vendaIni = ymd(addDias(range.start, -DIAS_ANTES));
  const vendaFimExcl = ymd(addDias(parseYmd(fimVenda), 1));
  const avisos: string[] = [];

  // ---------- 1. lojas com pagamento na janela → escopo ----------
  const filiais = await withRequest(async (request) => {
    request.input("ini", sql.DateTime, parseYmd(vendaIni));
    request.input("fim", sql.DateTime, parseYmd(vendaFimExcl));
    const r = await request.query(`
      SELECT RTRIM(g.CODIGO_FILIAL) AS cod, MAX(RTRIM(f.FILIAL)) AS nome, MAX(f.FILIAL) AS nomeRaw,
             MAX(f.EMPRESA) AS empresa
      FROM LOJA_VENDA_PGTO g WITH (NOLOCK)
      LEFT JOIN FILIAIS f WITH (NOLOCK) ON f.COD_FILIAL = g.CODIGO_FILIAL
      WHERE g.DATA >= @ini AND g.DATA < @fim
      GROUP BY g.CODIGO_FILIAL`);
    return r.recordset as FilialPgto[];
  });

  // EMPRESA do Linx → empresa do dashboard, aprendida das lojas do cadastro (loja fechada
  // divide a EMPRESA com uma loja ativa da mesma rede).
  const votos = new Map<number, Map<string, number>>();
  for (const f of filiais) {
    const reg = getFilialById(f.cod);
    if (!reg || f.empresa == null) continue;
    const m = votos.get(f.empresa) ?? new Map<string, number>();
    m.set(reg.company, (m.get(reg.company) ?? 0) + 1);
    votos.set(f.empresa, m);
  }
  const empresaDe = (f: FilialPgto): string => {
    const reg = getFilialById(f.cod);
    if (reg) return reg.company;
    const m = f.empresa != null ? votos.get(f.empresa) : undefined;
    if (m && m.size > 0) return [...m.entries()].sort((a, b) => b[1] - a[1])[0][0];
    return /NERD/i.test(f.nome ?? "") ? "nerd" : "scarfme";
  };
  let escopo = filiais.filter((f) => empresaDe(f) === companyKey);

  if (filters.filial && filters.filial !== VAREJO_VALUE) {
    const live = (await liveNameForIncoming(filters.filial)) ?? filters.filial;
    const membros = new Set(getFilialGroupMembers(company, live).map(normNome));
    membros.add(normNome(live));
    escopo = escopo.filter((f) => membros.has(normNome(f.nome)));
    const ecom = new Set((company.ecommerceFilials ?? []).map(normNome));
    if (escopo.length === 0 && [...membros].some((m) => ecom.has(m))) {
      avisos.push("E-commerce não passa pelo caixa das lojas: não há forma de pagamento nem parcelas no Linx.");
    }
  }

  const taxas = await fetchTaxasLinx();

  // ---------- 2. pagamentos agregados por dia × forma × parcelas ----------
  let linhas: LinhaPgto[] = [];
  if (escopo.length > 0) {
    linhas = await withRequest(async (request) => {
      request.input("ini", sql.DateTime, parseYmd(vendaIni));
      request.input("fim", sql.DateTime, parseYmd(vendaFimExcl));
      escopo.forEach((f, i) => request.input(`f${i}`, sql.VarChar, f.cod));
      const inList = escopo.map((_, i) => `@f${i}`).join(", ");
      const r = await request.query(`
        SELECT CONVERT(char(10), g.DATA, 120) AS data,
               RTRIM(p.TIPO_PGTO) AS tipo,
               MAX(RTRIM(tp.DESC_TIPO_PGTO)) AS forma,
               CASE WHEN p.TIPO_PGTO IN ('A','I','B') THEN ISNULL(NULLIF(p.PARCELAS_CARTAO, 0), 1) ELSE 0 END AS parcelas,
               CASE WHEN p.TIPO_PGTO IN ('$','J','F') AND p.VENCIMENTO > g.DATA
                    THEN CONVERT(char(10), p.VENCIMENTO, 120) ELSE NULL END AS venc,
               SUM(p.VALOR) AS valor
        FROM LOJA_VENDA_PGTO g WITH (NOLOCK)
        JOIN LOJA_VENDA_PARCELAS p WITH (NOLOCK)
          ON p.CODIGO_FILIAL = g.CODIGO_FILIAL AND p.TERMINAL = g.TERMINAL
         AND p.LANCAMENTO_CAIXA = g.LANCAMENTO_CAIXA
        LEFT JOIN TIPOS_PGTO tp WITH (NOLOCK) ON tp.TIPO_PGTO = p.TIPO_PGTO
        WHERE g.DATA >= @ini AND g.DATA < @fim AND p.VALOR <> 0
          AND g.CODIGO_FILIAL IN (${inList})
        GROUP BY CONVERT(char(10), g.DATA, 120), p.TIPO_PGTO,
                 CASE WHEN p.TIPO_PGTO IN ('A','I','B') THEN ISNULL(NULLIF(p.PARCELAS_CARTAO, 0), 1) ELSE 0 END,
                 CASE WHEN p.TIPO_PGTO IN ('$','J','F') AND p.VENCIMENTO > g.DATA
                      THEN CONVERT(char(10), p.VENCIMENTO, 120) ELSE NULL END`);
      return (r.recordset as LinhaPgto[]).map((x) => ({
        ...x,
        parcelas: Number(x.parcelas) || 0,
        valor: Number(x.valor) || 0,
      }));
    });
  }

  // ---------- 3. distribuição pelas datas de recebimento ----------
  const receb = new Map<string, Record<CrCategoriaKey, number>>(); // mês (no período) → bruto por prazo
  const venda = new Map<string, Record<string, number>>(); // mês da venda (no período) → forma
  const prazoNum = new Map<string, number>();
  const outrosDet = new Map<string, number>();
  const pagoPorAno = new Map<string, number>(); // conferência: tudo que foi pago (inclui vales)
  let excluido = 0;
  let restoBruto = 0;
  let restoLiquido = 0;

  const taxaDe = (cat: CrCategoriaKey) =>
    cat === "DEBITO" ? taxas.debito : cat === "CRED_VISTA" ? taxas.vista : cat.startsWith("P") && cat !== "PIX" ? taxas.parcelado : 0;
  const add = (cat: CrCategoriaKey, d: Date, v: number) => {
    const s = ymd(d);
    if (s > fim) {
      restoBruto += v;
      restoLiquido += v * (1 - taxaDe(cat));
      return;
    }
    if (s < inicio) return;
    const ym = s.slice(0, 7);
    let r = receb.get(ym);
    if (!r) {
      r = Object.fromEntries(CR_CATEGORIAS.map((c) => [c.key, 0])) as Record<CrCategoriaKey, number>;
      receb.set(ym, r);
    }
    r[cat] += v;
  };

  for (const l of linhas) {
    const d0 = parseYmd(l.data);
    const naJanelaVenda = l.data >= inicio && l.data <= fimVenda;
    const mv = l.data.slice(0, 7);
    if (naJanelaVenda) pagoPorAno.set(mv.slice(0, 4), (pagoPorAno.get(mv.slice(0, 4)) ?? 0) + l.valor);
    if (TIPOS_EXCLUIDOS.has(l.tipo)) {
      if (naJanelaVenda) excluido += l.valor;
      continue;
    }
    let coluna: string;
    let dias = 0;
    if (l.tipo === "D") {
      add("DINHEIRO", d0, l.valor);
      coluna = "DINHEIRO";
    } else if (TIPOS_PIX.has(l.tipo)) {
      add("PIX", d0, l.valor);
      coluna = "PIX";
    } else if (TIPOS_DEBITO.has(l.tipo)) {
      const dr = diaUtil(addDias(d0, 1));
      add("DEBITO", dr, l.valor);
      coluna = "DEBITO";
      dias = (dr.getTime() - d0.getTime()) / 86400000;
    } else if (TIPOS_CREDITO.has(l.tipo)) {
      const n = Math.max(1, Math.min(6, l.parcelas || 1));
      coluna = `CRED_${n}X`;
      if (n === 1) {
        const dr = diaUtil(addDias(d0, 30));
        add("CRED_VISTA", dr, l.valor);
        dias = (dr.getTime() - d0.getTime()) / 86400000;
      } else {
        for (let k = 1; k <= n; k += 1) {
          const dr = diaUtil(addDias(d0, 30 * k));
          add(`P${30 * k}` as CrCategoriaKey, dr, l.valor / n);
          dias += (dr.getTime() - d0.getTime()) / 86400000 / n;
        }
      }
    } else {
      const dr = l.venc ? parseYmd(l.venc) : d0;
      add("OUTROS", dr, l.valor);
      coluna = "OUTROS";
      dias = (dr.getTime() - d0.getTime()) / 86400000;
      if (naJanelaVenda) {
        const nome = l.forma || l.tipo;
        outrosDet.set(nome, (outrosDet.get(nome) ?? 0) + l.valor);
      }
    }
    if (naJanelaVenda) {
      const v = venda.get(mv) ?? Object.fromEntries(CR_FORMAS_VENDA.map((k) => [k, 0]));
      v[coluna] = (v[coluna] ?? 0) + l.valor;
      venda.set(mv, v);
      prazoNum.set(mv, (prazoNum.get(mv) ?? 0) + l.valor * dias);
    }
  }

  // ---------- 4. linhas: um mês de recebimento por linha ----------
  const meses: string[] = [];
  for (let d = parseYmd(`${inicio.slice(0, 7)}-01`); ymd(d) <= fim; ) {
    meses.push(ymd(d).slice(0, 7));
    d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  }
  const rows: ReportRow[] = meses.map((ym) => {
    const r = receb.get(ym);
    const val = (k: CrCategoriaKey) => round2(r?.[k] ?? 0);
    const parc = val("P30") + val("P60") + val("P90") + val("P120") + val("P150") + val("P180");
    const bruto = CR_CATEGORIAS.reduce((s, c) => s + val(c.key), 0);
    const taxasMes = -(val("DEBITO") * taxas.debito + val("CRED_VISTA") * taxas.vista + parc * taxas.parcelado);
    const mesIni = `${ym}-01`;
    const [y, m] = ym.split("-").map(Number);
    const mesFimExcl = ymd(new Date(Date.UTC(y, m, 1)));
    const situacao = mesFimExcl <= hoje ? "Realizado*" : mesIni <= hoje ? "Parcial" : "A receber";
    const row: ReportRow = {
      [CR_MES_FIELD]: ym,
      MES: mesLabel(ym),
      SITUACAO: situacao,
      BRUTO: round2(bruto),
      TAXAS: round2(taxasMes),
      LIQUIDO: round2(bruto + taxasMes),
      PCT_CREDITO: bruto !== 0 ? round2(((val("CRED_VISTA") + parc) / bruto) * 100) : 0,
    };
    for (const c of CR_CATEGORIAS) row[c.key] = val(c.key);
    return row;
  });

  // ---------- 5. venda por forma (mês da venda) ----------
  const vendaRows: ReportRow[] = [...venda.keys()].sort().map((mv) => {
    const v = venda.get(mv)!;
    const total = CR_FORMAS_VENDA.reduce((s, k) => s + (v[k] ?? 0), 0);
    const parcelado = ["CRED_2X", "CRED_3X", "CRED_4X", "CRED_5X", "CRED_6X"].reduce((s, k) => s + (v[k] ?? 0), 0);
    const parcial = mv === hoje.slice(0, 7) && fimVenda === hoje;
    const row: ReportRow = {
      [CR_MES_FIELD]: mv,
      MES: mesLabel(mv) + (parcial ? ` (até ${hoje.slice(8, 10)}/${hoje.slice(5, 7)})` : ""),
      TOTAL: round2(total),
      PCT_PARCELADO: total ? round2((parcelado / total) * 100) : 0,
      PRAZO_MEDIO: total ? Math.round(((prazoNum.get(mv) ?? 0) / total) * 10) / 10 : 0,
    };
    for (const k of CR_FORMAS_VENDA) row[k] = round2(v[k] ?? 0);
    return row;
  });

  // ---------- 6. conferência com a venda oficial (regra com trocas) ----------
  const conferencia: ReportRow[] = [];
  const nomesEscopo = escopo.map((f) => f.nomeRaw).filter(Boolean);
  if (nomesEscopo.length > 0 && inicio <= fimVenda) {
    const anos = new Set<string>();
    for (let y = Number(inicio.slice(0, 4)); y <= Number(fimVenda.slice(0, 4)); y += 1) anos.add(String(y));
    for (const ano of anos) {
      const a = inicio > `${ano}-01-01` ? inicio : `${ano}-01-01`;
      const b = fimVenda < `${ano}-12-31` ? fimVenda : `${ano}-12-31`;
      try {
        const t = await fetchSalesTotals({
          company: companyKey,
          range: normalizeRangeForQuery({ start: a, end: b }),
          filiais: nomesEscopo,
        });
        conferencia.push({
          ANO: ano,
          ATE: b,
          OFICIAL: round2(t.vendas),
          PAGO: round2(pagoPorAno.get(ano) ?? 0),
        });
      } catch (e) {
        console.error("[contas-receber] conferência com a venda oficial falhou", e);
      }
    }
  }

  const fechadas = escopo.filter((f) => !getFilialById(f.cod)).map((f) => f.nome).sort();
  const totBruto = rows.reduce((s, r) => s + Number(r.BRUTO ?? 0), 0);
  const totTaxas = rows.reduce((s, r) => s + Number(r.TAXAS ?? 0), 0);
  const summary: ReportSummaryMetric[] = [
    { label: "Entrada bruta", value: round2(totBruto), format: "currency" },
    { label: "Taxas do cartão", value: round2(totTaxas), format: "currency" },
    { label: "Líquido que entra", value: round2(totBruto + totTaxas), format: "currency" },
    { label: "Fica para depois do período (bruto)", value: round2(restoBruto), format: "currency" },
  ];

  const info: ReportRow = {
    INICIO: inicio,
    FIM: fim,
    HOJE: hoje,
    FIM_VENDA: fimVenda,
    TAXA_DEBITO: taxas.debito,
    TAXA_VISTA: taxas.vista,
    TAXA_PARCELADO: taxas.parcelado,
    FONTE_TAXAS: taxas.fonte,
    EXCLUIDO_VALES: round2(excluido),
    RESTO_BRUTO: round2(restoBruto),
    RESTO_LIQUIDO: round2(restoLiquido),
    LOJAS: escopo.length,
    LOJAS_FECHADAS: fechadas.join(", "),
    AVISOS: avisos.join(" "),
  };

  return {
    rows,
    total: rows.length,
    truncated: false,
    summary,
    sideTables: {
      [CR_SIDE_VENDAS]: vendaRows,
      [CR_SIDE_INFO]: [info],
      [CR_SIDE_CONFERENCIA]: conferencia,
      [CR_SIDE_OUTROS]: [...outrosDet.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([FORMA, VALOR]) => ({ FORMA, VALOR: round2(VALOR) })),
    },
  };
}
