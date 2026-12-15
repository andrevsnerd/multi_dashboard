/**
 * Controle de Estoque · aba "Visão Faturamento".
 *
 * Ponte do período para o financeiro, com números verdadeiros:
 *   Estoque de abertura   = saldo no início do período, reconstruído pelas 8 fontes de
 *                           movimento a partir do estoque do Linx (fetchEstoqueReconstruido)
 *   Compras no período    = entradas na matriz (definição da tela), só se a matriz está no escopo
 *   Vendas no período     = FATURAMENTO OFICIAL (fetchFilialProdutoSales, regra com trocas),
 *                           mesmo total do Gerador → Vendas / Faturamento; custo do cadastro mestre
 *   Outras movimentações  = tudo o mais que mexeu no estoque (ajustes, transferências de/para
 *                           fora do escopo, defeitos, NFs que não são venda…) — a diferença que
 *                           faz a conta fechar: abertura + compras − vendas + outras = fechamento
 *   Estoque de fechamento = saldo no fim do período (= estoque atual quando o período vai até hoje)
 *
 * Escopo de produto igual nos dois lados: as linhas da tela (sem Private Label etc.;
 * NERD = ELETRONICOS sem BAG/ASSISTENCIA). Valores: custo = CUSTO_REPOSICAO1,
 * venda = PRECO_REPOSICAO_1 (tabela mestre PRODUTOS, mesmo par do Gerador).
 */
import sql from 'mssql';

import { getFilialGroupMembers, resolveCompany, VAREJO_VALUE, type CompanyKey } from '@/lib/config/company';
import { liveNameForIncoming, resolveCompanyLive } from '@/lib/server/company-live';
import { withRequest } from '@/lib/db/connection';
import { fetchFilialProdutoSales } from '@/lib/repositories/performance';
import { fetchProdutosCustoPrecoMestre } from '@/lib/repositories/products';
import type { DateRangeInput } from '@/types/dashboard';

import { normalizeRangeForQuery } from '@/lib/utils/date';

import { fetchEstoqueReconstruido, somarEstoqueReconstruido, type EstoquePonteLinha } from './controleEstoque';

export interface VisaoFaturamentoParams {
  company?: string;
  filial?: string | null;
  range?: DateRangeInput;
  grupos?: string[] | null;
  linhas?: string[] | null;
  colecoes?: string[] | null;
  subgrupos?: string[] | null;
  grades?: string[] | null;
}

export interface VisaoFaturamento {
  abertura: EstoquePonteLinha;
  compras: EstoquePonteLinha;
  /** Faturamento oficial: peças, valor líquido e custo (peças × custo do cadastro). */
  vendas: { pecas: number; valorLiquido: number; custo: number };
  /**
   * Fechamento − abertura − compras + vendas. Valor de venda usa as vendas a preço de
   * cadastro (PRECO_REPOSICAO_1) para ficar na mesma régua dos estoques.
   */
  outras: EstoquePonteLinha;
  /** De onde vêm as peças de "outras" (somam exatamente outras.pecas). */
  outrasDetalhe: {
    /** Ajustes de inventário (contagens aplicadas). */
    ajustes: number;
    /**
     * Transferências entre filiais, líquido: romaneios, entradas/saídas de loja e NFs para
     * filiais do escopo (fora as compras). Perto de zero na rede; sobra = trânsito ou filial fora do escopo.
     */
    transferencias: number;
    /** Saídas para fora que não são faturamento oficial: NF de atacado, doação, bonificação… */
    saidasForaDoFaturamento: number;
    /**
     * Vendas oficiais lançadas numa filial cujo estoque não está na tela (loja vendendo no CNPJ
     * antigo): saem no card de Vendas mas não baixaram este estoque, então voltam aqui.
     */
    vendaEmOutroCnpj: number;
    /** Saldo negativo de SKU, que não conta no estoque (início ou fim). */
    saldoNegativo: number;
  };
  fechamento: EstoquePonteLinha;
}

const lista = (v?: string[] | null) => {
  const l = (v ?? []).map((x) => (x ?? '').trim()).filter(Boolean);
  return l.length > 0 ? l : null;
};
const limpar = (v: unknown) => String(v ?? '').trim().toUpperCase();

/**
 * Escopo de produto da tela em forma de lista de INCLUSÃO (a função de venda só filtra
 * por inclusão): Scarf Me = LINHAs do cadastro menos as excluídas da empresa;
 * NERD = GRUPOs da linha ELETRONICOS menos BAG e ASSISTENCIA (buildCategoriaExcludeNerd).
 */
async function escopoCadastro(company: string): Promise<string[]> {
  return withRequest(async (request) => {
    if (company === 'scarfme') {
      const excluidas = new Set((resolveCompany(company)?.excludedLines ?? []).map(limpar));
      const r = await request.query<{ V: string | null }>(
        `SELECT DISTINCT LTRIM(RTRIM(ISNULL(p.LINHA, ''))) AS V FROM PRODUTOS p WITH (NOLOCK)`
      );
      return r.recordset.map((x) => limpar(x.V)).filter((l) => l && l !== 'SEM LINHA' && !excluidas.has(l));
    }
    if (company === 'nerd') {
      request.input('vfLinhaNerd', sql.VarChar, 'ELETRONICOS');
      const r = await request.query<{ V: string | null }>(`
        SELECT DISTINCT LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, ''))) AS V
        FROM PRODUTOS p WITH (NOLOCK)
        WHERE UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, '')))) = @vfLinhaNerd
      `);
      return r.recordset
        .map((x) => limpar(x.V))
        .filter((g) => g && g !== 'SEM GRUPO' && g !== 'BAG' && g !== 'ASSISTENCIA');
    }
    return [];
  });
}

/**
 * Faturamento oficial no escopo da tela — `fetchFilialProdutoSales` (função canônica "com
 * trocas", a mesma do CMV do Gerador), produto a produto, somando TODAS as linhas.
 * Conferido: total igual ao Gerador → Vendas / Faturamento com as mesmas linhas.
 * Filiais resolvidas como em reportCmv.ts: rede = lojas + e-commerce; Varejo = só lojas;
 * loja = o grupo inteiro dela; filial de e-commerce = só e-commerce.
 */
async function fetchFaturamentoOficial(params: VisaoFaturamentoParams) {
  const { company, filial, range, grupos, linhas, colecoes, subgrupos, grades } = params;
  const cfg = await resolveCompanyLive(company);
  if (!company || !cfg) throw new Error('Empresa inválida');

  const ecomSet = new Set(cfg.ecommerceFilials ?? []);
  let pos = (cfg.filialFilters.sales ?? []).filter((f) => !ecomSet.has(f));
  let ecom = cfg.ecommerceFilials ?? [];
  if (filial === VAREJO_VALUE) {
    ecom = [];
  } else if (filial) {
    const viva = (await liveNameForIncoming(filial)) ?? filial;
    const membros = getFilialGroupMembers(cfg, viva);
    if (membros.some((m) => ecomSet.has(m))) pos = [];
    else {
      pos = membros;
      ecom = [];
    }
  }

  const precisaEscopo =
    (company === 'scarfme' && !lista(linhas)) || (company === 'nerd' && !lista(grupos));
  const escopo = precisaEscopo ? await escopoCadastro(company) : [];

  const rows = await fetchFilialProdutoSales(
    company as CompanyKey,
    pos,
    ecom,
    normalizeRangeForQuery({ start: range?.start, end: range?.end }),
    'month',
    {
      includePrevious: false,
      limit: 0,
      // NERD: escopo ELETRONICOS da tela (mesmo do dashboard).
      linhas: company === 'nerd' ? ['ELETRONICOS'] : null,
      dimensoes: {
        grupos: company === 'nerd' ? (lista(grupos) ?? escopo) : lista(grupos),
        linhas: company === 'nerd' ? null : (lista(linhas) ?? escopo),
        subgrupos: lista(subgrupos),
        grades: lista(grades),
        colecoes: lista(colecoes),
      },
    }
  );

  // Custo SEMPRE do cadastro mestre (mesma régua do estoque e do Gerador).
  const mestre = await fetchProdutosCustoPrecoMestre(rows.map((r) => r.produto));

  let pecas = 0;
  let valorLiquido = 0;
  let custo = 0;
  let valorPrecoCadastro = 0;
  // Soma TODAS as linhas da função canônica — nunca filtrar negativas/zeradas.
  for (const r of rows) {
    const m = mestre.get(String(r.produto ?? '').trim());
    pecas += r.qtde;
    valorLiquido += r.vendas;
    custo += (m?.custo ?? 0) * r.qtde;
    valorPrecoCadastro += (m?.precoSugerido ?? 0) * r.qtde;
  }
  return { pecas, valorLiquido, custo, valorPrecoCadastro };
}

export async function fetchVisaoFaturamento(params: VisaoFaturamentoParams): Promise<VisaoFaturamento> {
  const { company, filial, range, grupos, linhas, colecoes, subgrupos, grades } = params;
  if (!company) throw new Error('Empresa obrigatória');

  // Estoque (mesma reconstrução que dá o "Início do período" da aba Estoque) e faturamento em paralelo.
  const { start, end } = normalizeRangeForQuery({ start: range?.start, end: range?.end });
  const [rec, vendas] = await Promise.all([
    fetchEstoqueReconstruido({ company, filial: filial ?? null, grupos, linhas, colecoes, subgrupos, grades, ini: start, fim: end }),
    fetchFaturamentoOficial(params),
  ]);

  const tot = somarEstoqueReconstruido(rec);
  const linha = (x: EstoquePonteLinha): EstoquePonteLinha => ({ pecas: Math.round(x.pecas), custo: x.custo, valorVenda: x.valorVenda });
  const abertura = linha(tot.ini);
  const compras = linha(tot.compras);
  const fechamento = linha(tot.fim);
  const f = tot.fontes;
  const outrasPecas = fechamento.pecas - abertura.pecas - compras.pecas + vendas.pecas;
  const ajustes = Math.round(f.ctg);
  const transferencias = Math.round(f.ent - compras.pecas + f.sai + f.le + f.ls + f.nft);
  const saidasForaDoFaturamento = Math.round(f.ven + f.tro + f.venx + f.nf + vendas.pecas);
  const vendaEmOutroCnpj = Math.round(-f.venx);

  return {
    abertura,
    compras,
    vendas: { pecas: vendas.pecas, valorLiquido: vendas.valorLiquido, custo: vendas.custo },
    outras: {
      pecas: outrasPecas,
      custo: fechamento.custo - abertura.custo - compras.custo + vendas.custo,
      valorVenda: fechamento.valorVenda - abertura.valorVenda - compras.valorVenda + vendas.valorPrecoCadastro,
    },
    outrasDetalhe: {
      ajustes,
      transferencias,
      saidasForaDoFaturamento,
      vendaEmOutroCnpj,
      saldoNegativo: Math.round(outrasPecas - ajustes - transferencias - saidasForaDoFaturamento - vendaEmOutroCnpj),
    },
    fechamento,
  };
}
