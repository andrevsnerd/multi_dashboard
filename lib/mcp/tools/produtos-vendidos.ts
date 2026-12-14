import 'server-only';

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { fetchProductsWithDetails, type ProductDetail } from '@/lib/repositories/products';
import { fetchProdutoCorDescricoes } from '@/lib/repositories/performance';
import { fetchProdutosComDesconto, fetchDescontoTotal } from '@/lib/repositories/vendedores-v2';
import { aggregateProductDetailsWithGroups } from '@/lib/utils/produto-agrupado-aggregation';
import { listProdutoAgrupadoGroups } from '@/lib/utils/produto-agrupado-store';
import { chaveCusto, fetchCustoAtual } from '@/lib/custos/custo-atual';
import type { CompanyKey } from '@/lib/config/company';
import { empresaSchema, dataSchema, listaOpcional, listaOuNull, texto } from '@/lib/mcp/shared';

/**
 * Tool `produtos_vendidos`: ranking de produtos vendidos em um PERÍODO arbitrário,
 * espelhando EXATAMENTE a página /produtos do dashboard.
 *
 * Usa a mesma fonte da página (`fetchProductsWithDetails` + agregação de produtos
 * agrupados), então traz FATURAMENTO (totalRevenue) e ordena por faturamento por
 * padrão — igual à tela. Com `porCor` (padrão true) separa por cor, e o estoque
 * vem por cor (igual ao "Por cor" da página). Período livre (datas exatas, mín 1 dia);
 * padrão = mês atual.
 */

const ordenarPorSchema = z
  .enum(['faturamento', 'quantidade', 'estoque'])
  .optional()
  .describe('Critério de ordenação (padrão: faturamento, igual à página /produtos).');

function defaultRange(): { inicio: string; fim: string } {
  const hoje = new Date();
  const inicioMes = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth(), 1));
  return {
    inicio: inicioMes.toISOString().slice(0, 10),
    fim: hoje.toISOString().slice(0, 10),
  };
}

export function registerProdutosVendidosTools(server: McpServer) {
  server.registerTool(
    'produtos_vendidos',
    {
      description:
        'Ranking de produtos vendidos em um PERÍODO (datas exatas), por empresa — espelha a página /produtos do dashboard. ' +
        'Traz FATURAMENTO, quantidade, preço médio, custo, markup, margem % e ESTOQUE de cada item, ordenado por faturamento (como na tela). ' +
        '`custo` = custo ATUAL do cadastro do Linx (da cor, senão do produto — o mesmo de custo_atual); `custoHistorico` = média do ' +
        'custo gravado nas vendas do período (custo da época). Markup e margem usam o custo atual. ' +
        'Use para "mais vendidos este mês/no mês passado", "o que vendeu ontem", "quanto a categoria X faturou entre datas". ' +
        'É O tool para "os N mais vendidos esse mês POR COR" (NERD e SCARF ME): já vem separado por produto×cor por padrão — só passe `limite`=N. ' +
        'Para ordenar por unidades em vez de faturamento, use ordenarPor="quantidade". ' +
        'Padrão: mês atual e separado POR COR (porCor=true) — assim dá pra ver vendas E estoque por produto x cor. ' +
        'Para um único dia, passe inicio=fim. Para um SKU específico e suas cores, passe `produto`. ' +
        'Filtros combináveis: filial + categoria (grupos p/ NERD; linhas/subgrupos/coleções/grades p/ SCARF ME) + `busca`. ' +
        '`busca` casa qualquer trecho da DESCRIÇÃO do produto (ex.: marca/termo "geonav", "lenço") — ideal para ações em produtos que ' +
        'compartilham um termo no nome. Devolve a lista (quais) e os totais do período (quanto faturou/vendeu o conjunto filtrado).',
      inputSchema: {
        empresa: empresaSchema,
        inicio: dataSchema.optional().describe('Início do período (YYYY-MM-DD). Padrão: 1º dia do mês atual.'),
        fim: dataSchema.optional().describe('Fim do período (YYYY-MM-DD), inclusivo. Padrão: hoje. Para 1 dia, igual a inicio.'),
        filial: z.string().optional().describe('Valor de filial (listar_filiais). Omitir = todas (rede).'),
        porCor: z
          .boolean()
          .optional()
          .describe('Separar por cor (padrão true). Quando true, vendas E estoque vêm por produto x cor.'),
        produto: z.string().optional().describe('Código de UM produto (SKU) para ver só ele e suas cores.'),
        grupos: listaOpcional('Grupos (NERD). Ex.: ["CAPAS"].'),
        linhas: listaOpcional('Linhas (SCARF ME). Ex.: ["PASHMINA"].'),
        subgrupos: listaOpcional('Subgrupos (SCARF ME).'),
        colecoes: listaOpcional('Coleções (SCARF ME).'),
        grades: listaOpcional('Grades (SCARF ME).'),
        busca: z
          .string()
          .optional()
          .describe('Trecho da DESCRIÇÃO do produto (ex.: "geonav", "lenço"). Casa qualquer produto cujo nome contém o termo. Combina com os filtros de categoria. Para SKU exato, use `produto`.'),
        ordenarPor: ordenarPorSchema,
        limite: z.number().int().min(1).max(300).optional().describe('Qtde de produtos (padrão 50).'),
      },
    },
    async ({ empresa, inicio, fim, filial, porCor, produto, grupos, linhas, subgrupos, colecoes, grades, busca, ordenarPor, limite }) => {
      const padrao = defaultRange();
      const range = { start: inicio ?? padrao.inicio, end: fim ?? padrao.fim };
      const groupByColor = porCor !== false; // padrão true (igual à página)

      const [rawData, gruposAgrupados] = await Promise.all([
        fetchProductsWithDetails({
          company: empresa,
          range,
          filial: filial ?? null,
          grupos: listaOuNull(grupos),
          linhas: listaOuNull(linhas),
          subgrupos: listaOuNull(subgrupos),
          colecoes: listaOuNull(colecoes),
          grades: listaOuNull(grades),
          groupByColor,
          produtoId: produto || undefined,
          produtoSearchTerm: !produto && busca ? busca : undefined,
        }),
        listProdutoAgrupadoGroups(empresa as CompanyKey),
      ]);

      // Por cor o produto agrupado quebra por cor; a fusão casa pela DESCRIÇÃO
      // (o código de cor é escopado por produto).
      const corDescricoes = groupByColor && gruposAgrupados.length > 0
        ? await fetchProdutoCorDescricoes(
            gruposAgrupados.flatMap((grupo) => grupo.members.map((membro) => membro.produto))
          )
        : null;

      // Custo ATUAL do cadastro (cor, senão produto) — o `cost` do repositório é a média do
      // custo GRAVADO nas vendas (custo da época) e fica só como `custoHistorico`.
      const corDe = (r: ProductDetail) => (groupByColor ? r.corProduto ?? null : null);
      const custosAtuais = await fetchCustoAtual(rawData.map((r) => ({ produto: r.productId, cor: corDe(r) })));
      const comCustoAtual = rawData.map((r) => {
        const c = custosAtuais.get(chaveCusto(r.productId, corDe(r)))?.custo;
        return c != null ? { ...r, cost: c, markup: c > 0 ? r.averagePrice / c : 0 } : r;
      });
      const semCustoAtual = new Set(
        rawData.filter((r) => custosAtuais.get(chaveCusto(r.productId, corDe(r)))?.custo == null).map((r) => r.productId)
      );

      const opcoes = { groupByColor, corDescricoes };
      const data: ProductDetail[] = aggregateProductDetailsWithGroups(comCustoAtual, gruposAgrupados, opcoes);
      const chaveLinha = (p: ProductDetail) => `${p.productId}|${p.corProduto ?? ''}`;
      const custoHistorico = new Map(
        aggregateProductDetailsWithGroups(rawData, gruposAgrupados, opcoes).map((p) => [chaveLinha(p), p.cost])
      );

      const criterio = ordenarPor ?? 'faturamento';
      const sortKey = (p: ProductDetail) =>
        criterio === 'quantidade'
          ? p.totalQuantity ?? 0
          : criterio === 'estoque'
            ? p.stock ?? p.estoqueRede ?? 0
            : p.totalRevenue ?? 0;

      const ordenadas = [...data].sort((a, b) => sortKey(b) - sortKey(a));

      const faturamentoTotal = data.reduce((s, p) => s + (p.totalRevenue ?? 0), 0);
      const quantidadeTotal = data.reduce((s, p) => s + (p.totalQuantity ?? 0), 0);

      const produtos = ordenadas.slice(0, limite ?? 50).map((p) => ({
        produto: p.productId,
        descricao: p.productName,
        cor: p.descCorProduto ?? null,
        corCodigo: p.corProduto ?? null,
        grade: p.grade ?? null,
        faturamento: p.totalRevenue,
        quantidade: p.totalQuantity,
        precoMedio: p.averagePrice,
        custo: p.cost,
        // Custo da cor/produto no cadastro HOJE; `custoHistorico` = média do custo gravado nas vendas do período.
        custoDa: p.isGroupedProduct ? 'atual' : semCustoAtual.has(p.productId) ? 'venda (sem custo no cadastro)' : 'atual',
        custoHistorico: custoHistorico.get(chaveLinha(p)) ?? null,
        markup: p.markup,
        margemPct:
          p.cost > 0 && p.averagePrice > 0 ? Math.round(((p.averagePrice - p.cost) / p.averagePrice) * 1000) / 10 : null,
        estoque: p.stock,
        estoqueRede: p.estoqueRede ?? p.stock,
        participacaoPct:
          faturamentoTotal > 0 ? Math.round(((p.totalRevenue ?? 0) / faturamentoTotal) * 1000) / 10 : 0,
      }));

      return texto({
        empresa,
        periodo: { inicio: range.start, fim: range.end },
        filial: filial ?? 'TODAS',
        porCor: groupByColor,
        ordenadoPor: criterio,
        totais: {
          itens: data.length,
          faturamento: faturamentoTotal,
          quantidade: quantidadeTotal,
        },
        produtos,
      });
    }
  );

  server.registerTool(
    'produtos_desconto',
    {
      description:
        'Descontos concedidos no período. Responde tanto o TOTAL ("quanto de desconto tivemos no mês" → totais.desconto, ' +
        'valor da empresa toda, sem corte) quanto o DETALHE por produto: lista os produtos vendidos COM desconto, ' +
        'POR PRODUTO×COR (padrão), com quanto foi descontado em cada (R$ e % do bruto), quantidade e faturamento líquido, ' +
        'do maior desconto ao menor. Para só o total da empresa, ignore a lista e use totais.desconto. ' +
        'Passe `vendedor` (apelido/código) para os descontos dados POR aquele vendedor (relaciona desconto × produto × vendedor). ' +
        'Filtros: filial, categoria (grupos/linhas/subgrupos/coleções/grades), `busca` (descrição) e `produto` (SKU). ' +
        'Padrão: mês atual. Para somar todas as cores num item só, passe porCor=false.',
      inputSchema: {
        empresa: empresaSchema,
        inicio: dataSchema.optional().describe('Início do período (YYYY-MM-DD). Padrão: 1º dia do mês atual.'),
        fim: dataSchema.optional().describe('Fim do período (YYYY-MM-DD). Padrão: hoje.'),
        filial: z.string().optional().describe('Valor de filial (listar_filiais). Omitir = todas.'),
        vendedor: z.string().optional().describe('Apelido/código do vendedor: limita aos descontos dados por ele.'),
        porCor: z.boolean().optional().describe('Quebrar por cor (padrão true → uma linha por produto×cor).'),
        grupos: listaOpcional('Grupos (NERD).'),
        linhas: listaOpcional('Linhas (SCARF ME).'),
        subgrupos: listaOpcional('Subgrupos (SCARF ME).'),
        colecoes: listaOpcional('Coleções (SCARF ME).'),
        grades: listaOpcional('Grades (SCARF ME).'),
        busca: z.string().optional().describe('Trecho da DESCRIÇÃO do produto (ex.: "geonav").'),
        produto: z.string().optional().describe('Código de UM produto (SKU) para ver só ele.'),
        limite: z.number().int().min(1).max(500).optional().describe('Qtde de itens (padrão 100).'),
      },
    },
    async ({ empresa, inicio, fim, filial, vendedor, porCor, grupos, linhas, subgrupos, colecoes, grades, busca, produto, limite }) => {
      const padrao = defaultRange();
      const range = { start: inicio ?? padrao.inicio, end: fim ?? padrao.fim };

      const filtros = {
        company: empresa,
        filial: filial ?? '',
        vendedor: vendedor?.trim() || undefined,
        range,
        grupos: listaOuNull(grupos) ?? undefined,
        linhas: listaOuNull(linhas) ?? undefined,
        colecoes: listaOuNull(colecoes) ?? undefined,
        subgrupos: listaOuNull(subgrupos) ?? undefined,
        grades: listaOuNull(grades) ?? undefined,
        produtoId: produto?.trim() || undefined,
        produtoSearchTerm: !produto && busca ? busca : undefined,
      };

      // Total real (sem cap) + lista detalhada (top N) em paralelo.
      const [total, lista] = await Promise.all([
        fetchDescontoTotal(filtros),
        fetchProdutosComDesconto({ ...filtros, porCor: porCor !== false, limit: limite ?? 100 }),
      ]);

      return texto({
        empresa,
        periodo: { inicio: range.start, fim: range.end },
        filial: filial ?? 'TODAS',
        vendedor: vendedor?.trim() || 'TODOS',
        porCor: porCor !== false,
        // totais = empresa toda no recorte (NÃO limitado por `limite`). Use para
        // "quanto de desconto no mês". A lista abaixo é o top N por desconto.
        totais: {
          desconto: total.desconto,
          faturamento: total.faturamento,
          descontoPct: total.descontoPct,
          itensComDesconto: total.itensComDesconto,
          itensListados: lista.length,
        },
        produtos: lista.map((p) => ({
          produto: p.produto,
          descricao: p.descricao,
          cor: p.cor ?? null,
          corCodigo: p.corCodigo ?? null,
          quantidade: p.quantidade,
          faturamento: p.faturamento,
          desconto: p.desconto,
          descontoPct: p.descontoPct,
        })),
      });
    }
  );
}
