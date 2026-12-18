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
  abaPadrao,
  fornecedorPadrao,
  linhaDeCompra,
  normalizarGrade,
  normalizarTexto,
  perfilProjecao,
} from "@/lib/config/projecao-financeira";
import { listComprasTransitoFull } from "@/lib/utils/compra-transito-store";
import { normalizeRangeForQuery } from "@/lib/utils/date";
import { ymDe, ymDeslocado } from "@/lib/projecao-financeira/motor";
import type {
  LinhaProjecaoDados,
  ProjecaoFinanceiraDados,
  SkuDados,
  TransitoItem,
  TransitoLinha,
} from "@/lib/projecao-financeira/tipos";

/** A Matriz não vende — fica fora do escopo de venda (igual à Projeção Compra). */
const MATRIZ_FILIAIS: Record<string, string[]> = {
  scarfme: ["SCARF ME - MATRIZ"],
  nerd: ["NERD"],
};

/** Cor ativa = vendeu em algum destes últimos meses (o mês em curso conta). */
export const MESES_CORES_ATIVAS = 6;

/**
 * Peso de cada mês no MIX do SKU (fatia de cada produto × cor na venda da linha), do mais
 * recente (mês em curso, levado a mês cheio) para o mais antigo. Os 3 mais recentes pesam o
 * dobro: capa de celular troca de modelo rápido e o mix tem que acompanhar.
 */
const PESOS_MIX = [2, 2, 2, 1, 1, 1];

// ───────────────────────── cache ─────────────────────────

type MesVendas = VendasMesCompacto;

/**
 * O 3º campo da linha compacta é a dimensão que vira linha de compra: LINHA do Linx na Scarf
 * Me, GRUPO_PRODUTO na NERD (perfil da empresa). O cache mensal é por empresa, então cada uma
 * guarda o seu.
 */
function compactar(rows: FilialProdutoSalesRow[], porGrupo: boolean): LinhaVendaCompacta[] {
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
      const dimensao = porGrupo ? r.grupo || r.categoria : r.linha || r.categoria;
      m.set(k, [produto, cor, (dimensao || "").trim(), (r.subgrupo ?? "").trim(), (r.grade ?? "").trim(), qtde, Number(r.custo) || 0]);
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
  const perfil = perfilProjecao(companyKey);
  const porGrupo = perfil.dimensaoLinha === "grupo";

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
      const dados: MesVendas = { pos: compactar(pos, porGrupo), ecom: compactar(ecom, porGrupo) };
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
    transitoItens: TransitoItem[];
  }
  /** Um produto × cor na janela do mix. */
  interface AccSku {
    produto: string;
    cor: string;
    linhaKey: string;
    /** Venda ponderada pelos PESOS_MIX, por canal. */
    pesoLojas: number;
    pesoWeb: number;
    custoQtd: number;
    custoSoma: number;
    estoque: number;
    descricao: string;
    corDescricao: string;
  }
  const linhas = new Map<string, Acc>();
  const skus = new Map<string, AccSku>();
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
        transitoItens: [],
      };
      linhas.set(key, a);
    }
    return a;
  };

  const inicioAtivas = ymDeslocado(mesParcial, -(MESES_CORES_ATIVAS - 1));
  /** Peso do mês no mix (0 fora da janela). O mês em curso vale como mês cheio. */
  const pesoMix = (ym: string): number => {
    for (let k = 0; k < PESOS_MIX.length; k += 1) {
      if (ymDeslocado(mesParcial, -k) !== ym) continue;
      if (k > 0) return PESOS_MIX[k];
      if (diasFechados <= 0) return 0;
      const [aa, mm] = mesParcial.split("-").map(Number);
      const dias = new Date(Date.UTC(aa, mm, 0)).getUTCDate();
      return PESOS_MIX[0] * (dias / diasFechados);
    }
    return 0;
  };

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
        const w = pesoMix(ym);
        if (w > 0) {
          const k = chaveCor(produto, cor);
          let sk = skus.get(k);
          if (!sk) {
            sk = {
              produto: produto.trim(),
              cor: String(cor ?? "").trim(),
              linhaKey: a.key,
              pesoLojas: 0,
              pesoWeb: 0,
              custoQtd: 0,
              custoSoma: 0,
              estoque: 0,
              descricao: "",
              corDescricao: "",
            };
            skus.set(k, sk);
          }
          if (canal === "lojas") sk.pesoLojas += w * qtde;
          else sk.pesoWeb += w * qtde;
          if (qtde > 0 && custo > 0) {
            sk.custoQtd += qtde;
            sk.custoSoma += qtde * custo;
          }
        }
      }
    }
  }

  /** SKU ativo = venda líquida ponderada positiva na janela (mesma ideia das "cores ativas"). */
  const skuAtivo = (sk: AccSku) => sk.pesoLojas + sk.pesoWeb > 0;

  // Estoque: rede inteira (inclui a Matriz, que é onde a compra chega). Só positivo conta.
  const dimensao = (r: EstoqueRedeItemRow) => (porGrupo ? r.grupo : r.linha);
  const atributos = (r: EstoqueRedeItemRow) => acc(normalizarTexto(dimensao(r)), r.subgrupo, r.grade);
  for (const r of estoqueRows) {
    const pos = Math.max(0, Number(r.positiveStock) || 0);
    if (pos <= 0) continue;
    const key = linhaDeCompra(dimensao(r), r.subgrupo, r.grade).key;
    if (!linhas.has(key)) continue; // linha sem venda no período: não há o que projetar
    const a = atributos(r);
    produtoLinha.set(r.produto.trim(), a.key);
    const k = chaveCor(r.produto, r.corCodigo);
    a.estoqueTotal += pos;
    a.skusComEstoque.add(k);
    const sk = skus.get(k);
    if (sk && skuAtivo(sk)) {
      a.estoqueConsiderado += pos;
      a.skusAtivos.add(k);
      sk.estoque += pos;
      if (!sk.descricao) sk.descricao = (r.descricao ?? "").trim();
      if (!sk.corDescricao) sk.corDescricao = (r.cor ?? "").trim();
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
        const key = linhaDeCompra(dimensao(r), r.subgrupo, r.grade).key;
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
        const dataEfetiva = data < hoje.iso ? hoje.iso : data;
        const linhaAcc = linhas.get(key)!;
        linhaAcc.transito.push({ data: dataEfetiva, qtd, titulo: t.title });
        const skuK = it.corProduto ? chaveCor(it.produto, it.corProduto) : null;
        linhaAcc.transitoItens.push({
          data: dataEfetiva,
          qtd,
          produto: it.produto.trim(),
          sku: skuK && skus.get(skuK)?.linhaKey === key && skuAtivo(skus.get(skuK)!) ? skuK : null,
        });
      }
    }
  }
  if (transitoSemLinha > 0) {
    console.warn(`Projeção financeira: ${transitoSemLinha} un em trânsito sem linha identificada`);
  }

  // Nome de SKU ativo sem estoque (o nome vem da linha de estoque; zerado não aparece nela).
  const semNome = new Set<string>();
  for (const sk of skus.values()) if (skuAtivo(sk) && !sk.descricao) semNome.add(sk.produto);
  if (semNome.size > 0) {
    const nomes = await fetchEstoqueRedePorProduto({
      company: companyKey,
      produtoIds: Array.from(semNome).slice(0, 3000),
      incluirZerados: true,
    }).catch(() => [] as EstoqueRedeItemRow[]);
    for (const r of nomes) {
      const sk = skus.get(chaveCor(r.produto, r.corCodigo));
      if (!sk) continue;
      if (!sk.descricao) sk.descricao = (r.descricao ?? "").trim();
      if (!sk.corDescricao) sk.corDescricao = (r.cor ?? "").trim();
    }
  }

  // SKUs ativos por linha, com o mix (fatia da venda ponderada) por canal.
  const skusPorLinha = new Map<string, SkuDados[]>();
  {
    const somaLinha = new Map<string, { lojas: number; web: number }>();
    for (const sk of skus.values()) {
      if (!skuAtivo(sk)) continue;
      const t = somaLinha.get(sk.linhaKey) ?? { lojas: 0, web: 0 };
      t.lojas += Math.max(0, sk.pesoLojas);
      t.web += Math.max(0, sk.pesoWeb);
      somaLinha.set(sk.linhaKey, t);
    }
    const somaPesos = PESOS_MIX.reduce((x, y) => x + y, 0);
    for (const [k, sk] of skus) {
      if (!skuAtivo(sk)) continue;
      const t = somaLinha.get(sk.linhaKey)!;
      const total = t.lojas + t.web;
      const pesoTotal = Math.max(0, sk.pesoLojas) + Math.max(0, sk.pesoWeb);
      // Canal sem venda na linha: usa a fatia do total (o SKU que mais vende na loja vende no site).
      const mixTotal = total > 0 ? pesoTotal / total : 0;
      const lista = skusPorLinha.get(sk.linhaKey) ?? [];
      lista.push({
        key: k,
        produto: sk.produto,
        cor: sk.cor,
        descricao: sk.descricao,
        corDescricao: sk.corDescricao,
        estoque: sk.estoque,
        mixLojas: t.lojas > 0 ? Math.max(0, sk.pesoLojas) / t.lojas : mixTotal,
        mixWeb: t.web > 0 ? Math.max(0, sk.pesoWeb) / t.web : mixTotal,
        vendaMes: Math.round((pesoTotal / somaPesos) * 100) / 100,
        custo: sk.custoQtd > 0 ? Math.round((sk.custoSoma / sk.custoQtd) * 100) / 100 : 0,
      });
      skusPorLinha.set(sk.linhaKey, lista);
    }
    for (const lista of skusPorLinha.values()) lista.sort((x, y) => y.vendaMes - x.vendaMes);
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
    const ativaPadrao = linhasOrdenadas.some((l) => !perfil.linhasSemCompra.has(l));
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
      abaPadrao: abaPadrao(linhaPrincipal, a.subgrupo, companyKey),
      fornecedorPadrao: fornecedorPadrao(linhaPrincipal, a.subgrupo, companyKey),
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
      transitoItens: a.transitoItens,
      skus: skusPorLinha.get(a.key) ?? [],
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
