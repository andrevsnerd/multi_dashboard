/**
 * Dados crus da Projeção Financeira: venda mensal por LINHA DE COMPRA × canal, estoque das
 * cores ativas, trânsito, custo e ciclo. A conta (projeção, compras, parcelas) é do motor,
 * que roda na tela — assim mexer numa premissa não refaz consulta.
 *
 * NENHUMA SQL de venda nova (regra do CLAUDE.md): a venda vem de `fetchFilialProdutoSales`
 * (lógica validada "com trocas", POS + e-commerce), uma chamada por mês e por canal; o estoque,
 * de `fetchEstoqueRedePorProduto` (fonte da Estoque Consulta: só saldos positivos contam).
 */

import { fetchFilialProdutoSales, type FilialProdutoSalesRow } from "@/lib/repositories/performance";
import {
  gravarVendasMesCache,
  lerVendasMesCache,
  type LinhaVendaCompacta,
  type VendasMesCompacto,
} from "@/lib/projecao-financeira/store";
import { fetchEstoqueRedePorProduto, type EstoqueRedeItemRow } from "@/lib/repositories/controleEstoque";
import { hojeBrasil } from "@/lib/repositories/planejamentoReceita";
import { resolveCompanyDynamic } from "@/lib/config/company-server";
import type { CompanyKey } from "@/lib/config/company";
import { ensureCompraCicloRuntime } from "@/lib/config/compra-ciclo-store";
import { resolveCicloCompra } from "@/lib/config/compra-ciclo";
import {
  LINHAS_SEM_COMPRA,
  abaPadrao,
  fornecedorPadrao,
  linhaDeCompra,
  normalizarGrade,
  normalizarTexto,
} from "@/lib/config/projecao-financeira";
import { listComprasTransitoFull } from "@/lib/utils/compra-transito-store";
import { normalizeRangeForQuery } from "@/lib/utils/date";
import { ymDe, ymDeslocado } from "@/lib/projecao-financeira/motor";
import type {
  LinhaProjecaoDados,
  ProjecaoFinanceiraDados,
  TransitoLinha,
} from "@/lib/projecao-financeira/tipos";

/** A Matriz não vende — fica fora do escopo de venda (igual à Projeção Compra). */
const MATRIZ_FILIAIS: Record<string, string[]> = {
  scarfme: ["SCARF ME - MATRIZ"],
  nerd: ["NERD"],
};

/** Cor ativa = vendeu em algum destes últimos meses (o mês em curso conta). */
export const MESES_CORES_ATIVAS = 6;

// ───────────────────────── cache ─────────────────────────

type MesVendas = VendasMesCompacto;

function compactar(rows: FilialProdutoSalesRow[]): LinhaVendaCompacta[] {
  // Soma por produto × cor (o mesmo produto pode vir em mais de uma linha da consulta).
  const m = new Map<string, LinhaVendaCompacta>();
  for (const r of rows) {
    const produto = (r.produto ?? "").trim();
    const cor = (r.cor ?? "").trim();
    const k = `${produto}||${cor}`;
    const qtde = Number(r.qtde) || 0;
    const ex = m.get(k);
    if (ex) {
      ex[5] += qtde;
      if (!ex[6] && r.custo > 0) ex[6] = r.custo;
    } else {
      m.set(k, [produto, cor, (r.linha || r.categoria || "").trim(), (r.subgrupo ?? "").trim(), (r.grade ?? "").trim(), qtde, Number(r.custo) || 0]);
    }
  }
  return Array.from(m.values());
}

/** Mês fechado quase não muda (só troca tardia): guarda 12 h. Mês em curso: 30 min. */
const TTL_FECHADO_MS = 12 * 60 * 60 * 1000;
const TTL_CORRENTE_MS = 30 * 60 * 1000;
const cacheMes = new Map<string, { em: number; dados: MesVendas }>();
const cacheResposta = new Map<string, { em: number; dados: ProjecaoFinanceiraDados }>();
const TTL_RESPOSTA_MS = 15 * 60 * 1000;

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

function ultimoDia(ym: string): string {
  const [a, m] = ym.split("-").map(Number);
  return `${ym}-${pad2(new Date(Date.UTC(a, m, 0)).getUTCDate())}`;
}

function addDias(iso: string, delta: number): string {
  const [a, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(a, m - 1, d, 12));
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

async function mapLimit<T, R>(items: T[], limite: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(limite, items.length) }, async () => {
      for (;;) {
        const i = cursor;
        cursor += 1;
        if (i >= items.length) return;
        out[i] = await fn(items[i]);
      }
    })
  );
  return out;
}

/** Erro nomeado: venda que não chegou NUNCA vira zero (ver compra-falha-silenciosa-nunca-zero). */
async function comRetry<T>(rotulo: string, fn: () => Promise<T>): Promise<T> {
  let ultimo: unknown;
  for (let tentativa = 0; tentativa < 3; tentativa += 1) {
    try {
      return await fn();
    } catch (erro) {
      ultimo = erro;
      await new Promise((r) => setTimeout(r, 800 * (tentativa + 1)));
    }
  }
  const msg = ultimo instanceof Error ? ultimo.message : String(ultimo);
  throw new Error(`Falha ao consultar ${rotulo}: ${msg}`);
}

/** Cor do Linx aparece como '06' e '6' em fontes diferentes — a chave ignora o zero à esquerda. */
function chaveCor(produto: string, cor: string | null | undefined): string {
  const c = String(cor ?? "").trim();
  const norm = /^\d+$/.test(c) ? String(Number(c)) : c.toUpperCase();
  return `${produto.trim()}||${norm}`;
}

// ───────────────────────── principal ─────────────────────────

export async function fetchProjecaoFinanceiraDados(
  companyKey: CompanyKey,
  ano: number,
  opts: { fresh?: boolean } = {}
): Promise<ProjecaoFinanceiraDados> {
  const hoje = hojeBrasil();
  const chaveResp = `${companyKey}|${ano}|${hoje.iso}`;
  const guardada = cacheResposta.get(chaveResp);
  if (!opts.fresh && guardada && Date.now() - guardada.em < TTL_RESPOSTA_MS) return guardada.dados;

  const company = await resolveCompanyDynamic(companyKey);
  if (!company) throw new Error("Empresa não encontrada");

  const ecommerce = new Set(company.ecommerceFilials ?? []);
  const matriz = new Set(MATRIZ_FILIAIS[companyKey] ?? []);
  const filiais = (company.filialFilters.sales ?? []).filter((f) => !matriz.has(f));
  const posMembers = filiais.filter((f) => !ecommerce.has(f));
  const ecomMembers = filiais.filter((f) => ecommerce.has(f));

  const mesParcial = ymDe(hoje.ano, hoje.mes);
  const diasFechados = hoje.dia - 1;
  const ontem = addDias(hoje.iso, -1);

  // Meses de venda necessários: o ano anterior inteiro (base) + o mesmo mês um ano antes do
  // mês em curso e dos 3 meses do índice recente (≈ 15 meses para trás). Mês futuro não tem venda.
  let inicio = ymDe(ano - 1, 1);
  const recuo = ymDeslocado(mesParcial, -15);
  if (recuo < inicio) inicio = recuo;
  if (ano - 1 > hoje.ano) inicio = ymDe(hoje.ano - 1, 1);
  const meses: string[] = [];
  for (let ym = inicio; ym <= mesParcial; ym = ymDeslocado(ym, 1)) meses.push(ym);

  const fechados = meses.filter((ym) => ym !== mesParcial);
  const doBanco = opts.fresh ? new Map<string, VendasMesCompacto>() : await lerVendasMesCache(companyKey, fechados);

  const [vendasPorMes, estoqueRows, transitos] = await Promise.all([
    mapLimit(meses, 4, async (ym) => {
      const parcial = ym === mesParcial;
      if (parcial && diasFechados <= 0) return { ym, pos: [], ecom: [] };
      const chave = `${companyKey}|${ym}|${parcial ? ontem : "cheio"}`;
      const hit = cacheMes.get(chave);
      const ttl = parcial ? TTL_CORRENTE_MS : TTL_FECHADO_MS;
      if (!opts.fresh && hit && Date.now() - hit.em < ttl) return { ym, ...hit.dados };
      const salvo = parcial ? undefined : doBanco.get(ym);
      if (salvo) {
        cacheMes.set(chave, { em: Date.now(), dados: salvo });
        return { ym, ...salvo };
      }
      const range = normalizeRangeForQuery({ start: `${ym}-01`, end: parcial ? ontem : ultimoDia(ym) });
      const op = { groupByCor: true, includePrevious: false as const, limit: 0 };
      const [pos, ecom] = await Promise.all([
        comRetry(`venda das lojas ${ym}`, () =>
          fetchFilialProdutoSales(companyKey, posMembers, [], range, "month", op)
        ),
        comRetry(`venda do e-commerce ${ym}`, () =>
          fetchFilialProdutoSales(companyKey, [], ecomMembers, range, "month", op)
        ),
      ]);
      const dados: MesVendas = { pos: compactar(pos), ecom: compactar(ecom) };
      cacheMes.set(chave, { em: Date.now(), dados });
      if (!parcial) await gravarVendasMesCache(companyKey, ym, dados);
      return { ym, ...dados };
    }),
    comRetry("estoque da rede", () => fetchEstoqueRedePorProduto({ company: companyKey })),
    listComprasTransitoFull(companyKey).catch((erro) => {
      // Trânsito é complemento: sem ele a projeção compra a mais, e a tela avisa.
      console.error("Projeção financeira: trânsito indisponível", erro);
      return null;
    }),
  ]);

  await ensureCompraCicloRuntime();

  // ── monta as linhas ──
  interface Acc {
    key: string;
    nome: string;
    subgrupo: string;
    grade: string;
    linhasQtd: Map<string, number>;
    vendas: Record<string, { lojas: number; web: number }>;
    custoQtd: number;
    custoSoma: number;
    custoQtdTodos: number;
    custoSomaTodos: number;
    estoqueConsiderado: number;
    estoqueTotal: number;
    skusAtivos: Set<string>;
    skusComEstoque: Set<string>;
    transito: TransitoLinha[];
  }
  const linhas = new Map<string, Acc>();
  const produtoLinha = new Map<string, string>();

  const acc = (linhaLinx: string, subgrupo: string, grade: string): Acc => {
    const { key, nome } = linhaDeCompra(linhaLinx, subgrupo, grade);
    let a = linhas.get(key);
    if (!a) {
      a = {
        key,
        nome,
        subgrupo: normalizarTexto(subgrupo),
        grade: normalizarGrade(normalizarTexto(grade)),
        linhasQtd: new Map(),
        vendas: {},
        custoQtd: 0,
        custoSoma: 0,
        custoQtdTodos: 0,
        custoSomaTodos: 0,
        estoqueConsiderado: 0,
        estoqueTotal: 0,
        skusAtivos: new Set(),
        skusComEstoque: new Set(),
        transito: [],
      };
      linhas.set(key, a);
    }
    return a;
  };

  const inicioAtivas = ymDeslocado(mesParcial, -(MESES_CORES_ATIVAS - 1));
  /** produto||cor que venderam na janela das cores ativas (líquido > 0). */
  const qtdAtiva = new Map<string, number>();

  for (const { ym, pos, ecom } of vendasPorMes) {
    for (const [rows, canal] of [
      [pos, "lojas"],
      [ecom, "web"],
    ] as const) {
      for (const [produto, cor, linhaCrua, subgrupo, grade, qtde, custo] of rows) {
        const linhaLinx = normalizarTexto(linhaCrua);
        const a = acc(linhaLinx, subgrupo, grade);
        produtoLinha.set(produto, a.key);
        const mes = (a.vendas[ym] ??= { lojas: 0, web: 0 });
        mes[canal] += qtde;
        a.linhasQtd.set(linhaLinx, (a.linhasQtd.get(linhaLinx) ?? 0) + Math.max(0, qtde));
        if (qtde > 0 && custo > 0) {
          a.custoQtdTodos += qtde;
          a.custoSomaTodos += qtde * custo;
          if (ym >= inicioAtivas) {
            a.custoQtd += qtde;
            a.custoSoma += qtde * custo;
          }
        }
        if (ym >= inicioAtivas) {
          const k = chaveCor(produto, cor);
          qtdAtiva.set(k, (qtdAtiva.get(k) ?? 0) + qtde);
        }
      }
    }
  }

  // Estoque: rede inteira (inclui a Matriz, que é onde a compra chega). Só positivo conta.
  const atributos = (r: EstoqueRedeItemRow) => acc(normalizarTexto(r.linha), r.subgrupo, r.grade);
  for (const r of estoqueRows) {
    const pos = Math.max(0, Number(r.positiveStock) || 0);
    if (pos <= 0) continue;
    const key = linhaDeCompra(r.linha, r.subgrupo, r.grade).key;
    if (!linhas.has(key)) continue; // linha sem venda no período: não há o que projetar
    const a = atributos(r);
    produtoLinha.set(r.produto.trim(), a.key);
    const k = chaveCor(r.produto, r.corCodigo);
    a.estoqueTotal += pos;
    a.skusComEstoque.add(k);
    if ((qtdAtiva.get(k) ?? 0) > 0) {
      a.estoqueConsiderado += pos;
      a.skusAtivos.add(k);
    }
  }

  // Trânsito confirmado e ainda não recebido.
  let transitoSemLinha = 0;
  if (transitos) {
    const pendentes = transitos.filter((t) => t.status !== "rascunho");
    const desconhecidos = new Set<string>();
    for (const t of pendentes) {
      for (const it of t.items ?? []) {
        if (it.status !== "em_transito") continue;
        if (!produtoLinha.has(it.produto.trim())) desconhecidos.add(it.produto.trim());
      }
    }
    if (desconhecidos.size > 0) {
      const extra = await fetchEstoqueRedePorProduto({
        company: companyKey,
        produtoIds: Array.from(desconhecidos).slice(0, 1500),
        incluirZerados: true,
      }).catch(() => [] as EstoqueRedeItemRow[]);
      for (const r of extra) {
        const key = linhaDeCompra(r.linha, r.subgrupo, r.grade).key;
        if (linhas.has(key)) produtoLinha.set(r.produto.trim(), key);
      }
    }
    for (const t of pendentes) {
      for (const it of t.items ?? []) {
        if (it.status !== "em_transito") continue;
        const key = produtoLinha.get(it.produto.trim());
        const qtd = Number(it.quantidade) || 0;
        if (!key || qtd <= 0) {
          if (qtd > 0) transitoSemLinha += qtd;
          continue;
        }
        const data = (it.dataRecebimento || hoje.iso).slice(0, 10);
        linhas.get(key)!.transito.push({
          data: data < hoje.iso ? hoje.iso : data,
          qtd,
          titulo: t.title,
        });
      }
    }
  }
  if (transitoSemLinha > 0) {
    console.warn(`Projeção financeira: ${transitoSemLinha} un em trânsito sem linha identificada`);
  }

  const saida: LinhaProjecaoDados[] = [];
  for (const a of linhas.values()) {
    const temVenda = Object.values(a.vendas).some((v) => v.lojas + v.web > 0);
    if (!temVenda && a.transito.length === 0) continue;
    const linhasOrdenadas = Array.from(a.linhasQtd.entries())
      .sort((x, y) => y[1] - x[1])
      .map(([l]) => l);
    const linhaPrincipal = linhasOrdenadas[0] ?? "";
    const ciclo = resolveCicloCompra(companyKey, { linha: linhaPrincipal, subgrupo: a.subgrupo });
    const custoUnit =
      a.custoQtd > 0 ? a.custoSoma / a.custoQtd : a.custoQtdTodos > 0 ? a.custoSomaTodos / a.custoQtdTodos : 0;
    // A linha só nasce desligada quando TODA a venda dela é de linha que não se compra mais.
    const ativaPadrao = linhasOrdenadas.some((l) => !LINHAS_SEM_COMPRA.has(l));
    // Os transitos do mesmo dia somam (vários itens da mesma compra).
    const porData = new Map<string, TransitoLinha>();
    for (const t of a.transito) {
      const k = `${t.data}|${t.titulo}`;
      const ex = porData.get(k);
      if (ex) ex.qtd += t.qtd;
      else porData.set(k, { ...t });
    }
    saida.push({
      key: a.key,
      nome: a.nome,
      subgrupo: a.subgrupo,
      grade: a.grade,
      linhas: linhasOrdenadas,
      abaPadrao: abaPadrao(linhaPrincipal, a.subgrupo),
      fornecedorPadrao: fornecedorPadrao(linhaPrincipal, a.subgrupo),
      ativaPadrao,
      coberturaDias: ciclo.coberturaDias,
      producaoDias: ciclo.producaoDias,
      grupoCiclo: ciclo.grupo,
      custoUnit: Math.round(custoUnit * 100) / 100,
      estoque: {
        considerado: a.estoqueConsiderado,
        total: a.estoqueTotal,
        skusAtivos: a.skusAtivos.size,
        skusComEstoque: a.skusComEstoque.size,
      },
      transito: Array.from(porData.values()).sort((x, y) => x.data.localeCompare(y.data)),
      vendas: a.vendas,
    });
  }

  const dados: ProjecaoFinanceiraDados = {
    company: companyKey,
    ano,
    hoje: hoje.iso,
    mesParcial,
    diasFechadosMesParcial: diasFechados,
    mesesCoresAtivas: MESES_CORES_ATIVAS,
    linhas: saida,
    consultadoEm: new Date().toISOString(),
  };
  cacheResposta.set(chaveResp, { em: Date.now(), dados });
  return dados;
}
