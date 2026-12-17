/**
 * Motor da Projeção Financeira — PURO (sem I/O), roda na tela a cada edição de premissa.
 *
 * 1. DEMANDA por linha × canal × mês do ano analisado:
 *      projeção[ano, m] = venda[ano−1, m] (mês cheio) × (1 + crescimento[canal, m])
 *    O mês em curso do ano−1 ainda não fechou: o que falta dele é estimado pelo mesmo mês do
 *    ano anterior × o índice recente da linha (soma dos últimos 3 meses fechados ÷ mesmos meses
 *    um ano antes, limitado a 0,30–2,00 — a régua de projecao-realista.ts). Depois do ano
 *    analisado a demanda encadeia o crescimento mais uma vez (é só o "olhar à frente" que a
 *    decisão de compra de novembro/dezembro precisa).
 *
 * 2. ESTOQUE dia a dia, a partir de hoje: parte do estoque CONSIDERADO (só as cores que
 *    venderam nos últimos meses — estoque de cor parada não sustenta a venda projetada), soma
 *    o que está em trânsito na data de chegada e desconta a demanda do dia. Faltou estoque =
 *    dia de ruptura (a venda não acontece; o estoque não fica negativo).
 *
 * 3. COMPRA na régua do modo ciclo da Compra Ideal (compra-ideal.ts): compra-se no dia em
 *    que, sem comprar, o estoque acabaria antes de a mercadoria chegar (hoje + produção). A
 *    quantidade é 1 ciclo: a demanda da cobertura a partir da chegada − o saldo que ainda
 *    houver na chegada − o que já estiver vindo dentro da cobertura.
 *
 * 4. DESEMBOLSO: cada compra vira parcelas pelo calendário do fornecedor
 *    (`gerarParcelasModelo`, o mesmo de Gastos de Compra). No mês, separa-se o que é parcela
 *    da compra feita naquele mês ("nova") do que é resto de compra anterior ("anteriores").
 *
 * Somar exato, arredondar só na exibição.
 */

import { gerarParcelasModelo } from "@/lib/utils/compra-gastos-agregacao";
import type { OrcamentoAnoFinanceiro } from "@/lib/config/projecao-financeira";

import type {
  AbaProjecao,
  CanalProjecao,
  LinhaProjecaoDados,
  PremissasProjecao,
  ProjecaoFinanceiraDados,
} from "./tipos";
import type { CompraGastoFornecedor } from "@/lib/types/compra-gasto";

export const CANAIS: CanalProjecao[] = ["lojas", "web"];
export const MESES_ROTULO = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];

const DIA_MS = 86_400_000;

// ───────────────────────── datas ─────────────────────────

export function ymDe(ano: number, mes: number): string {
  return `${ano}-${String(mes).padStart(2, "0")}`;
}

export function ymDeslocado(ym: string, meses: number): string {
  const [a, m] = ym.split("-").map(Number);
  const total = a * 12 + (m - 1) + meses;
  return ymDe(Math.floor(total / 12), (total % 12) + 1);
}

function diasNoMes(ym: string): number {
  const [a, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(a, m, 0)).getUTCDate();
}

function diaIndex(iso: string): number {
  const [a, m, d] = iso.slice(0, 10).split("-").map(Number);
  return Math.round(Date.UTC(a, m - 1, d) / DIA_MS);
}

function isoDoIndex(idx: number): string {
  return new Date(idx * DIA_MS).toISOString().slice(0, 10);
}

// ───────────────────────── premissas ─────────────────────────

export interface PremissasResolvidas {
  crescimento: Record<CanalProjecao, number[]>;
  /** true no mês × canal editado na tela (difere do budget). */
  crescimentoEditado: Record<CanalProjecao, boolean[]>;
  orcadoCompras: number[];
  orcadoComprasEditado: boolean[];
}

export function resolverPremissas(
  orcamento: OrcamentoAnoFinanceiro,
  premissas: PremissasProjecao | null
): PremissasResolvidas {
  const crescimento = {} as Record<CanalProjecao, number[]>;
  const crescimentoEditado = {} as Record<CanalProjecao, boolean[]>;
  for (const canal of CANAIS) {
    const edit = premissas?.crescimento?.[canal] ?? [];
    crescimento[canal] = Array.from({ length: 12 }, (_, i) => {
      const v = edit[i];
      return typeof v === "number" && Number.isFinite(v) ? v : orcamento.crescimento[canal];
    });
    crescimentoEditado[canal] = Array.from({ length: 12 }, (_, i) => {
      const v = edit[i];
      return typeof v === "number" && Number.isFinite(v);
    });
  }
  const editCompras = premissas?.orcadoCompras ?? [];
  return {
    crescimento,
    crescimentoEditado,
    orcadoCompras: orcamento.compras.map((v, i) => {
      const e = editCompras[i];
      return typeof e === "number" && Number.isFinite(e) ? e : v;
    }),
    orcadoComprasEditado: orcamento.compras.map((_, i) => {
      const e = editCompras[i];
      return typeof e === "number" && Number.isFinite(e);
    }),
  };
}

export interface LinhaResolvida extends LinhaProjecaoDados {
  custo: number;
  fornecedor: CompraGastoFornecedor;
  aba: AbaProjecao;
  ativa: boolean;
  cobertura: number;
  producao: number;
  editado: { custo: boolean; fornecedor: boolean; aba: boolean; ativa: boolean; ciclo: boolean };
}

export function resolverLinha(linha: LinhaProjecaoDados, premissas: PremissasProjecao | null): LinhaResolvida {
  const aj = premissas?.linhas?.[linha.key] ?? {};
  const custoEd = typeof aj.custoUnit === "number" && aj.custoUnit >= 0;
  const cobEd = typeof aj.coberturaDias === "number" && aj.coberturaDias > 0;
  const prodEd = typeof aj.producaoDias === "number" && aj.producaoDias >= 0;
  return {
    ...linha,
    custo: custoEd ? (aj.custoUnit as number) : linha.custoUnit,
    fornecedor: aj.fornecedor ?? linha.fornecedorPadrao,
    aba: aj.aba ?? linha.abaPadrao,
    ativa: typeof aj.ativa === "boolean" ? aj.ativa : linha.ativaPadrao,
    cobertura: cobEd ? (aj.coberturaDias as number) : linha.coberturaDias,
    producao: prodEd ? (aj.producaoDias as number) : linha.producaoDias,
    editado: {
      custo: custoEd,
      fornecedor: !!aj.fornecedor,
      aba: !!aj.aba,
      ativa: typeof aj.ativa === "boolean",
      ciclo: cobEd || prodEd,
    },
  };
}

// ───────────────────────── demanda ─────────────────────────

const INDICE_MIN = 0.3;
const INDICE_MAX = 2;

interface ContextoDemanda {
  ano: number;
  mesParcial: string;
  diasFechados: number;
  crescimento: Record<CanalProjecao, number[]>;
}

/** Demanda mensal (unidades) de uma linha, por canal, para qualquer mês ≥ mês em curso. */
export function criarDemandaLinha(linha: LinhaProjecaoDados, ctx: ContextoDemanda) {
  const venda = (ym: string, canal: CanalProjecao) => Math.max(0, linha.vendas[ym]?.[canal] ?? 0);

  // Índice recente da linha por canal (razão de somas, últimos 3 meses fechados).
  const indice = {} as Record<CanalProjecao, number>;
  for (const canal of CANAIS) {
    let atual = 0;
    let anterior = 0;
    for (let k = 1; k <= 3; k += 1) {
      const ym = ymDeslocado(ctx.mesParcial, -k);
      atual += venda(ym, canal);
      anterior += venda(ymDeslocado(ym, -12), canal);
    }
    const bruto = anterior > 0 ? atual / anterior : 1;
    indice[canal] = Math.min(INDICE_MAX, Math.max(INDICE_MIN, bruto));
  }

  const cache = new Map<string, number>();

  /** Mês CHEIO estimado (realizado se já fechou). Só para meses ≤ o ano anterior ao analisado. */
  function mesCheio(ym: string, canal: CanalProjecao): number {
    if (ym < ctx.mesParcial) return venda(ym, canal);
    const k = `c|${ym}|${canal}`;
    const hit = cache.get(k);
    if (hit !== undefined) return hit;
    let v: number;
    if (ym === ctx.mesParcial) {
      const real = venda(ym, canal);
      const dias = diasNoMes(ym);
      const resto = Math.max(0, dias - ctx.diasFechados);
      const anoAnt = venda(ymDeslocado(ym, -12), canal);
      const estimadoResto =
        anoAnt > 0
          ? anoAnt * indice[canal] * (resto / dias)
          : ctx.diasFechados > 0
            ? (real / ctx.diasFechados) * resto
            : 0;
      v = real + estimadoResto;
    } else {
      v = mesCheio(ymDeslocado(ym, -12), canal) * indice[canal];
    }
    cache.set(k, v);
    return v;
  }

  /** Demanda do mês (unidades). Ano analisado = base × (1+g); depois dele, encadeia g. */
  function demandaMes(ym: string, canal: CanalProjecao): number {
    const [a, m] = ym.split("-").map(Number);
    if (a < ctx.ano) return mesCheio(ym, canal);
    const k = `d|${ym}|${canal}`;
    const hit = cache.get(k);
    if (hit !== undefined) return hit;
    const g = ctx.crescimento[canal][m - 1] ?? 0;
    const base = a === ctx.ano ? mesCheio(ymDe(a - 1, m), canal) : demandaMes(ymDe(a - 1, m), canal);
    const v = Math.max(0, base * (1 + g));
    cache.set(k, v);
    return v;
  }

  return { demandaMes, mesCheio, indice, venda };
}

// ───────────────────────── simulação ─────────────────────────

export interface ParcelaProjetada {
  vencimento: string;
  valor: number;
}

export interface CompraProjetada {
  data: string;
  chegada: string;
  qtd: number;
  valor: number;
  /** true = data antes do 1º dia do ano analisado (sinal de "comprar agora"). */
  antesDoAno: boolean;
  parcelas: ParcelaProjetada[];
}

export interface MesProjecaoLinha {
  ym: string;
  lojas: number;
  web: number;
  total: number;
  /** Base: mesmo mês do ano anterior (mês cheio; o mês em curso vem estimado). */
  base: number;
  /** Venda realizada (só em mês do ano analisado que já começou). */
  realizado: number | null;
  estoqueFim: number;
  /** Para explicar o estoque do fim do mês: início + chegou − vendido = fim. */
  estoqueInicio: number;
  chegou: number;
  vendido: number;
  diasRuptura: number;
  compraQtd: number;
  compraValor: number;
  /** Parcelas que vencem no mês, de compra feita NO PRÓPRIO mês. */
  desembolsoNovo: number;
  /** Parcelas que vencem no mês, de compra feita ANTES. */
  desembolsoAnterior: number;
}

export interface ProjecaoLinha {
  linha: LinhaResolvida;
  meses: MesProjecaoLinha[];
  /** Compras com data antes do ano analisado (hoje → 31/12 do ano anterior). */
  antes: { compraQtd: number; compraValor: number; desembolso: number };
  compras: CompraProjetada[];
  /** Último dia com estoque se nada mais for comprado (considera trânsito). null = passa do horizonte. */
  duraAte: string | null;
  proximaCompra: CompraProjetada | null;
  totais: {
    demanda: number;
    demandaLojas: number;
    demandaWeb: number;
    vendaAnoAnterior: number;
    compraQtd: number;
    compraValor: number;
    desembolso: number;
    diasRuptura: number;
  };
  indice: Record<CanalProjecao, number>;
}

const EPS = 1e-6;

export function projetarLinha(
  linha: LinhaResolvida,
  dados: Pick<ProjecaoFinanceiraDados, "ano" | "hoje" | "mesParcial" | "diasFechadosMesParcial">,
  premissas: PremissasResolvidas
): ProjecaoLinha {
  const { ano } = dados;
  const dem = criarDemandaLinha(linha, {
    ano,
    mesParcial: dados.mesParcial,
    diasFechados: dados.diasFechadosMesParcial,
    crescimento: premissas.crescimento,
  });

  const inicio = diaIndex(dados.hoje);
  const fimAno = diaIndex(`${ano}-12-31`);
  const inicioAno = diaIndex(`${ano}-01-01`);
  const P = Math.max(0, Math.round(linha.producao));
  const C = Math.max(1, Math.round(linha.cobertura));
  const fimHorizonte = Math.max(fimAno, inicio) + P + C + 2;
  const n = fimHorizonte - inicio + 1;

  // Demanda diária (rateio do mês pelos dias; no mês em curso, só o que falta dele).
  const demDia = new Float64Array(n);
  const ymCache = new Map<string, number>();
  for (let i = 0; i < n; i += 1) {
    const ym = isoDoIndex(inicio + i).slice(0, 7);
    let porDia = ymCache.get(ym);
    if (porDia === undefined) {
      const total = dem.demandaMes(ym, "lojas") + dem.demandaMes(ym, "web");
      if (ym === dados.mesParcial) {
        const real = dem.venda(ym, "lojas") + dem.venda(ym, "web");
        const restoDias = Math.max(1, diasNoMes(ym) - dados.diasFechadosMesParcial);
        porDia = Math.max(0, total - real) / restoDias;
      } else {
        porDia = total / diasNoMes(ym);
      }
      ymCache.set(ym, porDia);
    }
    demDia[i] = porDia;
  }

  // Trânsito entra no dia da chegada (no passado = hoje).
  const chegadas = new Float64Array(n + 1);
  for (const t of linha.transito) {
    const idx = Math.min(n, Math.max(0, diaIndex(t.data) - inicio));
    chegadas[idx] += Math.max(0, t.qtd);
  }

  // "Dura até": sem nenhuma compra nova.
  let duraAte: string | null = null;
  {
    let s = Math.max(0, linha.estoque.considerado);
    for (let i = 0; i < n; i += 1) {
      s += chegadas[i];
      if (demDia[i] > EPS && s + EPS < demDia[i]) {
        duraAte = isoDoIndex(inicio + Math.max(0, i - 1));
        break;
      }
      s -= demDia[i];
    }
  }

  const pipe = Float64Array.from(chegadas);
  const compras: CompraProjetada[] = [];
  const estoqueFimDia = new Float64Array(n);
  const chegouDia = new Float64Array(n);
  const vendidoDia = new Float64Array(n);
  const ruptura = new Uint8Array(n);
  let estoque = Math.max(0, linha.estoque.considerado);
  const ultimoDiaDeCompra = fimAno - inicio;

  for (let t = 0; t < n; t += 1) {
    estoque += pipe[t];
    chegouDia[t] += pipe[t];

    if (linha.ativa && t <= ultimoDiaDeCompra) {
      const chegada = t + P;
      if (chegada < n) {
        // Saldo no começo do dia da chegada, sem comprar nada agora.
        let s = estoque;
        for (let k = t; k < chegada; k += 1) {
          s = Math.max(0, s - demDia[k]);
          s += pipe[k + 1];
        }
        if (P === 0) s = estoque;
        if (demDia[chegada] > EPS && s + EPS < demDia[chegada]) {
          let necessidade = 0;
          let vindo = 0;
          for (let k = chegada; k < Math.min(n, chegada + C); k += 1) {
            necessidade += demDia[k];
            if (k > chegada) vindo += pipe[k];
          }
          const qtd = Math.ceil(Math.max(0, necessidade - s - vindo) - EPS);
          if (qtd > 0) {
            pipe[chegada] += qtd;
            if (P === 0) {
              estoque += qtd;
              chegouDia[t] += qtd;
            }
            const data = isoDoIndex(inicio + t);
            const valor = qtd * linha.custo;
            const parcelas = valor > 0 ? gerarParcelasModelo(valor, data, linha.fornecedor) : [];
            compras.push({
              data,
              chegada: isoDoIndex(inicio + chegada),
              qtd,
              valor,
              antesDoAno: inicio + t < inicioAno,
              parcelas: (parcelas.length > 0 ? parcelas : valor > 0 ? [{ vencimento: data, valor }] : []).map(
                (p) => ({ vencimento: p.vencimento, valor: p.valor })
              ),
            });
          }
        }
      }
    }

    if (demDia[t] > EPS && estoque + EPS < demDia[t]) ruptura[t] = 1;
    vendidoDia[t] = Math.min(estoque, demDia[t]);
    estoque = Math.max(0, estoque - demDia[t]);
    estoqueFimDia[t] = estoque;
  }

  // ── agregação mensal do ano analisado ──
  const meses: MesProjecaoLinha[] = [];
  const totais = {
    demanda: 0,
    demandaLojas: 0,
    demandaWeb: 0,
    vendaAnoAnterior: 0,
    compraQtd: 0,
    compraValor: 0,
    desembolso: 0,
    diasRuptura: 0,
  };
  for (let m = 1; m <= 12; m += 1) {
    const ym = ymDe(ano, m);
    const lojas = dem.demandaMes(ym, "lojas");
    const web = dem.demandaMes(ym, "web");
    const iniMes = diaIndex(`${ym}-01`) - inicio;
    const fimMes = iniMes + diasNoMes(ym) - 1;
    let diasRuptura = 0;
    for (let k = Math.max(0, iniMes); k <= Math.min(n - 1, fimMes); k += 1) diasRuptura += ruptura[k];
    const idxFim = Math.min(n - 1, fimMes);
    const estoqueFim = idxFim >= 0 ? estoqueFimDia[idxFim] : Math.max(0, linha.estoque.considerado);
    // Mês que começa antes de hoje (o em curso) parte do estoque de hoje.
    const estoqueInicio = iniMes > 0 ? estoqueFimDia[Math.min(n - 1, iniMes - 1)] : Math.max(0, linha.estoque.considerado);
    let chegou = 0;
    let vendido = 0;
    for (let k = Math.max(0, iniMes); k <= Math.min(n - 1, fimMes); k += 1) {
      chegou += chegouDia[k];
      vendido += vendidoDia[k];
    }
    const realizado = ym < dados.mesParcial ? dem.venda(ym, "lojas") + dem.venda(ym, "web") : ym === dados.mesParcial ? dem.venda(ym, "lojas") + dem.venda(ym, "web") : null;

    let compraQtd = 0;
    let compraValor = 0;
    let desembolsoNovo = 0;
    let desembolsoAnterior = 0;
    for (const c of compras) {
      if (c.data.slice(0, 7) === ym) {
        compraQtd += c.qtd;
        compraValor += c.valor;
      }
      for (const p of c.parcelas) {
        if (p.vencimento.slice(0, 7) !== ym) continue;
        if (c.data.slice(0, 7) === ym) desembolsoNovo += p.valor;
        else desembolsoAnterior += p.valor;
      }
    }
    const base = dem.mesCheio(ymDe(ano - 1, m), "lojas") + dem.mesCheio(ymDe(ano - 1, m), "web");
    meses.push({
      ym,
      lojas,
      web,
      total: lojas + web,
      base,
      realizado,
      estoqueFim,
      estoqueInicio,
      chegou,
      vendido,
      diasRuptura,
      compraQtd,
      compraValor,
      desembolsoNovo,
      desembolsoAnterior,
    });
    totais.demanda += lojas + web;
    totais.demandaLojas += lojas;
    totais.demandaWeb += web;
    totais.vendaAnoAnterior += base;
    totais.compraQtd += compraQtd;
    totais.compraValor += compraValor;
    totais.desembolso += desembolsoNovo + desembolsoAnterior;
    totais.diasRuptura += diasRuptura;
  }

  const antes = { compraQtd: 0, compraValor: 0, desembolso: 0 };
  for (const c of compras) {
    if (c.antesDoAno) {
      antes.compraQtd += c.qtd;
      antes.compraValor += c.valor;
    }
    for (const p of c.parcelas) if (p.vencimento < `${ano}-01-01`) antes.desembolso += p.valor;
  }

  const hojeIso = dados.hoje;
  const proximaCompra = compras.find((c) => c.data >= hojeIso) ?? null;

  return { linha, meses, antes, compras, duraAte, proximaCompra, totais, indice: dem.indice };
}

// ───────────────────────── totais por aba ─────────────────────────

export interface TotaisMes {
  compraValor: number;
  compraQtd: number;
  desembolsoNovo: number;
  desembolsoAnterior: number;
  demanda: number;
}

export interface TotaisAba {
  meses: TotaisMes[];
  antes: { compraValor: number; compraQtd: number; desembolso: number };
  ano: { compraValor: number; compraQtd: number; desembolso: number; demanda: number };
  semCusto: number;
}

export function totaisDasLinhas(projecoes: ProjecaoLinha[]): TotaisAba {
  const meses: TotaisMes[] = Array.from({ length: 12 }, () => ({
    compraValor: 0,
    compraQtd: 0,
    desembolsoNovo: 0,
    desembolsoAnterior: 0,
    demanda: 0,
  }));
  const antes = { compraValor: 0, compraQtd: 0, desembolso: 0 };
  const ano = { compraValor: 0, compraQtd: 0, desembolso: 0, demanda: 0 };
  let semCusto = 0;
  for (const p of projecoes) {
    if (p.linha.ativa && p.linha.custo <= 0 && p.compras.length > 0) semCusto += 1;
    p.meses.forEach((m, i) => {
      meses[i].compraValor += m.compraValor;
      meses[i].compraQtd += m.compraQtd;
      meses[i].desembolsoNovo += m.desembolsoNovo;
      meses[i].desembolsoAnterior += m.desembolsoAnterior;
      meses[i].demanda += m.total;
    });
    antes.compraValor += p.antes.compraValor;
    antes.compraQtd += p.antes.compraQtd;
    antes.desembolso += p.antes.desembolso;
    ano.compraValor += p.totais.compraValor;
    ano.compraQtd += p.totais.compraQtd;
    ano.desembolso += p.totais.desembolso;
    ano.demanda += p.totais.demanda;
  }
  return { meses, antes, ano, semCusto };
}
