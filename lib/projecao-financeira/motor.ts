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
import { crescimentoOrcadoMes, type OrcamentoAnoFinanceiro } from "@/lib/config/projecao-financeira";

import type {
  AbaProjecao,
  CanalProjecao,
  LinhaProjecaoDados,
  NivelConta,
  PremissasProjecao,
  ProjecaoFinanceiraDados,
  SkuDados,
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
  nivel: NivelConta;
  nivelEditado: boolean;
}

export function resolverPremissas(
  orcamento: OrcamentoAnoFinanceiro,
  premissas: PremissasProjecao | null,
  nivelPadrao: NivelConta = "linha"
): PremissasResolvidas {
  const nivelEd = premissas?.nivel === "sku" || premissas?.nivel === "linha" ? premissas.nivel : null;
  const crescimento = {} as Record<CanalProjecao, number[]>;
  const crescimentoEditado = {} as Record<CanalProjecao, boolean[]>;
  for (const canal of CANAIS) {
    const edit = premissas?.crescimento?.[canal] ?? [];
    crescimento[canal] = Array.from({ length: 12 }, (_, i) => {
      const v = edit[i];
      return typeof v === "number" && Number.isFinite(v) ? v : crescimentoOrcadoMes(orcamento, canal, i);
    });
    crescimentoEditado[canal] = Array.from({ length: 12 }, (_, i) => {
      const v = edit[i];
      return typeof v === "number" && Number.isFinite(v);
    });
  }
  const editCompras = premissas?.orcadoCompras ?? [];
  return {
    nivel: nivelEd ?? nivelPadrao,
    nivelEditado: nivelEd !== null && nivelEd !== nivelPadrao,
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
  /** Parte do valor que vem dos SKUs separados (ver `separar` em projetarLinha). */
  valorSeparado: number;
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
  /** Do desembolso acima, a parte dos SKUs separados (0 sem `separar`). */
  desembolsoNovoSeparado: number;
  desembolsoAnteriorSeparado: number;
}

/** Resultado de um SKU (só na conta por SKU). */
export interface ProjecaoSku {
  sku: SkuDados;
  custo: number;
  /** Demanda projetada no ano analisado (peças). */
  demandaAno: number;
  /** Último dia com estoque sem nenhuma compra nova. null = passa do horizonte. */
  duraAte: string | null;
  compraQtd: number;
  compraValor: number;
  /** Estoque que sobra em 31/12 do ano analisado. */
  sobraFimAno: number;
  /** Peças que faltaram (demanda sem estoque) no ano, mesmo comprando. */
  faltaAno: number;
  /** Venda projetada de cada mês do ano analisado (12, jan..dez). */
  demandaMeses: number[];
  /** Peças compradas (data do pedido) em cada mês do ano analisado (12). */
  compraMeses: number[];
}

export interface ProjecaoLinha {
  linha: LinhaResolvida;
  nivel: NivelConta;
  /** Na conta por SKU: um por SKU ativo; na conta pela linha: vazio. */
  skus: ProjecaoSku[];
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

interface ResultadoSimulacao {
  /** Compras: dia do pedido (índice) e peças (inteiras). */
  compras: { t: number; qtd: number }[];
  estoqueFim: Float64Array;
  chegou: Float64Array;
  vendido: Float64Array;
  faltou: Float64Array;
  faltouSemCompra: Float64Array;
  /** Índice do último dia com estoque sem compra nova (null = passa do horizonte). */
  duraAte: number | null;
}

/**
 * Estoque dia a dia de UMA unidade de conta (a linha inteira ou um SKU), com a régua do
 * modo ciclo: compra-se no dia em que, sem comprar, o saldo na chegada (hoje + produção) não
 * cobre a venda daquele dia; a quantidade cobre a venda da cobertura a partir da chegada,
 * menos o saldo na chegada e o que já vem dentro da cobertura.
 *
 * `S[k]` = estoque no começo do dia k já com o que chega nele. Sem compra nova, ele é
 * determinado; uma compra só mexe de `chegada` em diante, então basta refazer esse trecho —
 * O(dias) por compra em vez de O(dias × produção), o que importa quando são milhares de SKUs.
 */
function simularEstoque(
  dem: Float64Array,
  chegadasIniciais: Float64Array,
  estoque0: number,
  P: number,
  C: number,
  comprar: boolean,
  ultimoDiaDeCompra: number
): ResultadoSimulacao {
  const n = dem.length;
  const pipe = Float64Array.from(chegadasIniciais);
  const S = new Float64Array(n);
  const refazer = (de: number) => {
    for (let k = Math.max(1, de); k < n; k += 1) S[k] = Math.max(0, S[k - 1] - dem[k - 1]) + pipe[k];
  };
  S[0] = Math.max(0, estoque0) + pipe[0];
  refazer(1);

  const faltouSemCompra = new Float64Array(n);
  let duraAte: number | null = null;
  for (let k = 0; k < n; k += 1) {
    faltouSemCompra[k] = Math.max(0, dem[k] - S[k]);
    if (duraAte === null && dem[k] > EPS && S[k] + EPS < dem[k]) duraAte = Math.max(0, k - 1);
  }

  const compras: { t: number; qtd: number }[] = [];
  if (comprar) {
    const ultimo = Math.min(ultimoDiaDeCompra, n - 1 - P);
    for (let t = 0; t <= ultimo; t += 1) {
      const c = t + P;
      if (!(dem[c] > EPS && S[c] + EPS < dem[c])) continue;
      let necessidade = 0;
      let vindo = 0;
      for (let k = c; k < Math.min(n, c + C); k += 1) {
        necessidade += dem[k];
        if (k > c) vindo += pipe[k];
      }
      const qtd = Math.ceil(Math.max(0, necessidade - S[c] - vindo) - EPS);
      if (qtd <= 0) continue;
      pipe[c] += qtd;
      S[c] += qtd;
      refazer(c + 1);
      compras.push({ t, qtd });
    }
  }

  const estoqueFim = new Float64Array(n);
  const vendido = new Float64Array(n);
  const faltou = new Float64Array(n);
  for (let k = 0; k < n; k += 1) {
    vendido[k] = Math.min(S[k], dem[k]);
    faltou[k] = Math.max(0, dem[k] - S[k]);
    estoqueFim[k] = Math.max(0, S[k] - dem[k]);
  }
  // pipe[n] (chegada além do horizonte) fica fora, como antes.
  return { compras, estoqueFim, chegou: pipe.subarray(0, n), vendido, faltou, faltouSemCompra, duraAte };
}

export function projetarLinha(
  linha: LinhaResolvida,
  dados: Pick<ProjecaoFinanceiraDados, "ano" | "hoje" | "mesParcial" | "diasFechadosMesParcial">,
  premissas: PremissasResolvidas,
  /**
   * SKUs cujo valor de compra vai à parte no desembolso (ex.: lã China dentro da linha de lã).
   * O pedido continua um só; só a fatia do valor é marcada. Na conta pela linha, a fatia é a
   * parte desses SKUs na venda recente da linha.
   */
  separar?: (sku: SkuDados) => boolean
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

  // Demanda diária por canal (rateio do mês pelos dias; no mês em curso, só o que falta dele).
  const demLojas = new Float64Array(n);
  const demWeb = new Float64Array(n);
  const ymCache = new Map<string, [number, number]>();
  for (let i = 0; i < n; i += 1) {
    const ym = isoDoIndex(inicio + i).slice(0, 7);
    let porDia = ymCache.get(ym);
    if (porDia === undefined) {
      const par: [number, number] = [0, 0];
      CANAIS.forEach((canal, ci) => {
        const total = dem.demandaMes(ym, canal);
        if (ym === dados.mesParcial) {
          const restoDias = Math.max(1, diasNoMes(ym) - dados.diasFechadosMesParcial);
          par[ci] = Math.max(0, total - dem.venda(ym, canal)) / restoDias;
        } else {
          par[ci] = total / diasNoMes(ym);
        }
      });
      porDia = par;
      ymCache.set(ym, porDia);
    }
    demLojas[i] = porDia[0];
    demWeb[i] = porDia[1];
  }
  const demDia = new Float64Array(n);
  for (let i = 0; i < n; i += 1) demDia[i] = demLojas[i] + demWeb[i];

  const idxChegada = (data: string) => Math.min(n, Math.max(0, diaIndex(data) - inicio));
  const ultimoDiaDeCompra = fimAno - inicio;
  const idxFimAno = Math.min(n - 1, fimAno - inicio);
  const comprar = linha.ativa;

  // Resultado agregado da linha, dia a dia.
  const estoqueFimDia = new Float64Array(n);
  const chegouDia = new Float64Array(n);
  const vendidoDia = new Float64Array(n);
  const faltouDia = new Float64Array(n);
  /** Falta SEM nenhuma compra nova — é o que define o "dura até" da linha. */
  const faltouSemCompraDia = new Float64Array(n);
  /** Peças × valor compradas por dia (somadas entre SKUs). */
  const compraQtdDia = new Float64Array(n);
  const compraValorDia = new Float64Array(n);
  const compraValorSepDia = new Float64Array(n);
  const skusOut: ProjecaoSku[] = [];
  let estoqueInicial = 0;

  const somar = (res: ResultadoSimulacao, custo: number, separado = false) => {
    for (let k = 0; k < n; k += 1) {
      estoqueFimDia[k] += res.estoqueFim[k];
      chegouDia[k] += res.chegou[k];
      vendidoDia[k] += res.vendido[k];
      faltouDia[k] += res.faltou[k];
      faltouSemCompraDia[k] += res.faltouSemCompra[k];
    }
    for (const c of res.compras) {
      compraQtdDia[c.t] += c.qtd;
      compraValorDia[c.t] += c.qtd * custo;
      if (separado) compraValorSepDia[c.t] += c.qtd * custo;
    }
  };

  const nivel: NivelConta = premissas.nivel === "sku" && linha.skus.length > 0 ? "sku" : "linha";

  if (nivel === "linha") {
    const chegadas = new Float64Array(n + 1);
    for (const t of linha.transito) chegadas[idxChegada(t.data)] += Math.max(0, t.qtd);
    estoqueInicial = Math.max(0, linha.estoque.considerado);
    somar(simularEstoque(demDia, chegadas, estoqueInicial, P, C, comprar, ultimoDiaDeCompra), linha.custo);
    if (separar && linha.skus.length > 0) {
      const venda = linha.skus.reduce((a, sk) => a + sk.vendaMes, 0);
      const parte = linha.skus.reduce((a, sk) => a + (separar(sk) ? sk.vendaMes : 0), 0);
      const f = venda > 0 ? parte / venda : 0;
      for (let k = 0; k < n; k += 1) compraValorSepDia[k] = compraValorDia[k] * f;
    }
  } else {
    // Trânsito por SKU: casa pela cor; sem cor, reparte entre as cores do produto pelo mix;
    // produto que ainda não vendeu (lançamento), reparte pela linha toda.
    const chegadasSku = linha.skus.map(() => new Float64Array(n + 1));
    const idxSku = new Map(linha.skus.map((sk, i) => [sk.key, i]));
    const peso = (sk: SkuDados) => sk.mixLojas + sk.mixWeb;
    const reparte = (alvo: number[], idx: number, qtd: number) => {
      const tot = alvo.reduce((a, i) => a + peso(linha.skus[i]), 0);
      for (const i of alvo) chegadasSku[i][idx] += tot > 0 ? (qtd * peso(linha.skus[i])) / tot : qtd / alvo.length;
    };
    const todos = linha.skus.map((_, i) => i);
    for (const it of linha.transitoItens ?? []) {
      const qtd = Math.max(0, it.qtd);
      if (qtd <= 0) continue;
      const idx = idxChegada(it.data);
      const direto = it.sku ? idxSku.get(it.sku) : undefined;
      if (direto !== undefined) {
        chegadasSku[direto][idx] += qtd;
        continue;
      }
      const doProduto = todos.filter((i) => linha.skus[i].produto === it.produto);
      reparte(doProduto.length > 0 ? doProduto : todos, idx, qtd);
    }

    const demSku = new Float64Array(n);
    /** Mês (0..11) de cada dia — feito uma vez por linha, não por SKU. */
    const mesDia = new Int8Array(n);
    for (let k = 0; k < n; k += 1) mesDia[k] = Number(isoDoIndex(inicio + k).slice(5, 7)) - 1;
    const mesDoIndice = (k: number) => mesDia[k];
    linha.skus.forEach((sk, i) => {
      for (let k = 0; k < n; k += 1) demSku[k] = demLojas[k] * sk.mixLojas + demWeb[k] * sk.mixWeb;
      const est = Math.max(0, sk.estoque);
      estoqueInicial += est;
      const custo = sk.custo > 0 ? sk.custo : linha.custo;
      const res = simularEstoque(demSku, chegadasSku[i], est, P, C, comprar, ultimoDiaDeCompra);
      somar(res, custo, !!separar?.(sk));

      let demandaAno = 0;
      let faltaAno = 0;
      const demandaMeses = new Array<number>(12).fill(0);
      const compraMeses = new Array<number>(12).fill(0);
      for (let k = Math.max(0, inicioAno - inicio); k <= idxFimAno; k += 1) {
        demandaAno += demSku[k];
        faltaAno += res.faltou[k];
        demandaMeses[mesDoIndice(k)] += demSku[k];
      }
      let compraQtd = 0;
      for (const c of res.compras) {
        if (c.t > ultimoDiaDeCompra) continue;
        compraQtd += c.qtd;
        if (inicio + c.t >= inicioAno) compraMeses[mesDoIndice(c.t)] += c.qtd;
      }
      skusOut.push({
        sku: sk,
        custo,
        demandaAno,
        duraAte: res.duraAte === null ? null : isoDoIndex(inicio + res.duraAte),
        compraQtd,
        compraValor: compraQtd * custo,
        sobraFimAno: idxFimAno >= 0 ? res.estoqueFim[idxFimAno] : est,
        faltaAno,
        demandaMeses,
        compraMeses,
      });
    });
  }

  // "Dura até" da linha: último dia antes de faltar estoque para metade da venda do dia, sem
  // comprar nada (na conta pela linha é o dia em que a linha zera).
  let duraAte: string | null = null;
  for (let k = 0; k < n; k += 1) {
    if (demDia[k] > EPS && faltouSemCompraDia[k] > demDia[k] * (nivel === "sku" ? 0.5 : 0) + EPS) {
      duraAte = isoDoIndex(inicio + Math.max(0, k - 1));
      break;
    }
  }
  /** Dia de ruptura: faltou estoque para mais da metade da venda do dia (na linha: qualquer falta). */
  const ruptura = new Uint8Array(n);
  for (let k = 0; k < n; k += 1) {
    if (demDia[k] > EPS && faltouDia[k] > demDia[k] * (nivel === "sku" ? 0.5 : 0) + EPS) ruptura[k] = 1;
  }

  // Compras do dia viram pedidos. Na conta por SKU, os SKUs que pedem na mesma semana viram um
  // pedido só (uma compra por semana por linha), para o parcelamento e a tela não terem 1
  // pedido por dia.
  const compras: CompraProjetada[] = [];
  {
    let atual: { t: number; qtd: number; valor: number; valorSep: number } | null = null;
    const fechar = () => {
      if (!atual || atual.qtd <= 0) return;
      const data = isoDoIndex(inicio + atual.t);
      const valor = atual.valor;
      const parcelas = valor > 0 ? gerarParcelasModelo(valor, data, linha.fornecedor) : [];
      compras.push({
        data,
        chegada: isoDoIndex(inicio + Math.min(n - 1, atual.t + P)),
        qtd: atual.qtd,
        valor,
        antesDoAno: inicio + atual.t < inicioAno,
        valorSeparado: atual.valorSep,
        parcelas: (parcelas.length > 0 ? parcelas : valor > 0 ? [{ vencimento: data, valor }] : []).map((p) => ({
          vencimento: p.vencimento,
          valor: p.valor,
        })),
      });
    };
    const semana = (t: number) => (nivel === "sku" ? Math.floor((inicio + t + 3) / 7) : t);
    for (let t = 0; t < n; t += 1) {
      if (compraQtdDia[t] <= EPS) continue;
      if (atual && semana(atual.t) === semana(t)) {
        atual.qtd += compraQtdDia[t];
        atual.valor += compraValorDia[t];
        atual.valorSep += compraValorSepDia[t];
      } else {
        fechar();
        atual = { t, qtd: compraQtdDia[t], valor: compraValorDia[t], valorSep: compraValorSepDia[t] };
      }
    }
    fechar();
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
    const estoqueFim = idxFim >= 0 ? estoqueFimDia[idxFim] : estoqueInicial;
    // Mês que começa antes de hoje (o em curso) parte do estoque de hoje.
    const estoqueInicio = iniMes > 0 ? estoqueFimDia[Math.min(n - 1, iniMes - 1)] : estoqueInicial;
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
    let desembolsoNovoSeparado = 0;
    let desembolsoAnteriorSeparado = 0;
    for (const c of compras) {
      if (c.data.slice(0, 7) === ym) {
        compraQtd += c.qtd;
        compraValor += c.valor;
      }
      const fSep = c.valor > 0 ? c.valorSeparado / c.valor : 0;
      for (const p of c.parcelas) {
        if (p.vencimento.slice(0, 7) !== ym) continue;
        if (c.data.slice(0, 7) === ym) {
          desembolsoNovo += p.valor;
          desembolsoNovoSeparado += p.valor * fSep;
        } else {
          desembolsoAnterior += p.valor;
          desembolsoAnteriorSeparado += p.valor * fSep;
        }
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
      desembolsoNovoSeparado,
      desembolsoAnteriorSeparado,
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

  skusOut.sort((a, b) => b.compraValor - a.compraValor || b.sku.vendaMes - a.sku.vendaMes);
  return { linha, nivel, skus: skusOut, meses, antes, compras, duraAte, proximaCompra, totais, indice: dem.indice };
}

// ───────────────────────── totais por aba ─────────────────────────

/** Só o desembolso mês a mês, de tudo, só da parte separada ou do resto (o Fluxo de caixa usa). */
export interface DesembolsoMeses {
  meses: { desembolsoNovo: number; desembolsoAnterior: number }[];
}

export function desembolsoDasLinhas(
  projecoes: ProjecaoLinha[],
  parte: "tudo" | "separado" | "resto" = "tudo"
): DesembolsoMeses {
  const meses = Array.from({ length: 12 }, () => ({ desembolsoNovo: 0, desembolsoAnterior: 0 }));
  for (const p of projecoes) {
    p.meses.forEach((m, i) => {
      const novo =
        parte === "tudo" ? m.desembolsoNovo : parte === "separado" ? m.desembolsoNovoSeparado : m.desembolsoNovo - m.desembolsoNovoSeparado;
      const ant =
        parte === "tudo"
          ? m.desembolsoAnterior
          : parte === "separado"
            ? m.desembolsoAnteriorSeparado
            : m.desembolsoAnterior - m.desembolsoAnteriorSeparado;
      meses[i].desembolsoNovo += novo;
      meses[i].desembolsoAnterior += ant;
    });
  }
  return { meses };
}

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
