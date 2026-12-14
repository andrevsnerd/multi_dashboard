import 'server-only';

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { custoDaCor, fetchCustosProdutos, resolverCodigosBarra } from '@/lib/custos/custo-atual';
import { texto } from '@/lib/mcp/shared';

/**
 * Tool `custo_atual`: o custo ATUAL do cadastro do Linx, por produto × cor — a fonte única
 * de custo do MCP (lib/custos/custo-atual.ts). Painéis que mostram custo/margem devem
 * ler daqui, e não do custo gravado nas vendas (que é o custo da época da venda).
 */
export function registerCustosTools(server: McpServer) {
  server.registerTool(
    'custo_atual',
    {
      description:
        'CUSTO ATUAL de produtos no cadastro do Linx (o custo que vale HOJE), por produto e por cor, com o preço sugerido e o markup ' +
        'sugerido. Aceita, misturados, códigos de PRODUTO (ex.: "13.46.0313"), CÓDIGOS DE BARRAS (EAN ou o código curto) e SKUs do ' +
        'Shopify (o SKU do site é o código de barras curto do Linx). Código de barras/SKU já aponta para a cor. ' +
        'Regra do custo: custo da COR (PRODUTO_CORES) quando existe; senão o do PRODUTO (PRODUTOS.CUSTO_REPOSICAO1) — `custoDa` diz qual. ' +
        'Use SEMPRE esta tool para custo/margem em painéis e conferências: o `custo` de rankings de venda pode vir do custo gravado na ' +
        'venda (custo da época). Para anúncios/variantes do Shopify sem SKU, use shopify_custos.',
      inputSchema: {
        codigos: z
          .array(z.string())
          .min(1)
          .max(3000)
          .describe('Códigos de produto, códigos de barras ou SKUs do Shopify (até 3000).'),
        porCor: z
          .boolean()
          .optional()
          .describe('Para código de PRODUTO: lista cada cor com o seu custo (padrão true). false = uma linha por produto.'),
      },
    },
    async ({ codigos, porCor }) => {
      const lista = [...new Set(codigos.map((c) => c.trim()).filter(Boolean))];
      const separarCores = porCor !== false;

      // 1) Tenta cada código como PRODUTO; o que não for, como código de barras/SKU.
      const produtos = await fetchCustosProdutos(lista);
      const restantes = lista.filter((c) => !produtos.has(c.toUpperCase()));
      const barras = await resolverCodigosBarra(restantes);
      const faltantes = [...new Set([...barras.values()].map((b) => b.produto).filter((p) => !produtos.has(p)))];
      if (faltantes.length > 0) {
        for (const [k, v] of await fetchCustosProdutos(faltantes)) produtos.set(k, v);
      }

      const itens: Array<Record<string, unknown>> = [];
      const naoEncontrados: string[] = [];
      for (const codigo of lista) {
        const p = produtos.get(codigo.toUpperCase());
        if (p) {
          const base = {
            codigo,
            tipoCodigo: 'produto',
            produto: p.produto,
            descricao: p.descProduto,
            custoProduto: p.custoProduto || null,
            precoSugerido: p.precoSugerido,
            variaPorCor: p.variaPorCor,
          };
          const geral = custoDaCor(p, null);
          if (separarCores && p.cores.length > 0) {
            itens.push({
              ...base,
              custo: geral.custo,
              custoDa: geral.origem,
              cores: p.cores.map((c) => {
                const x = custoDaCor(p, c.cor);
                return {
                  cor: c.cor,
                  descCor: c.descCor,
                  custo: x.custo,
                  custoDa: x.origem,
                  markupSugerido: x.custo && p.precoSugerido ? Math.round((p.precoSugerido / x.custo) * 100) / 100 : null,
                };
              }),
            });
          } else {
            itens.push({
              ...base,
              custo: geral.custo,
              custoDa: geral.origem,
              markupSugerido: geral.custo && p.precoSugerido ? Math.round((p.precoSugerido / geral.custo) * 100) / 100 : null,
            });
          }
          continue;
        }
        const b = barras.get(codigo);
        const pb = b ? produtos.get(b.produto) : undefined;
        if (b && pb) {
          const x = custoDaCor(pb, b.cor);
          itens.push({
            codigo,
            tipoCodigo: 'codigo_barras',
            produto: pb.produto,
            descricao: pb.descProduto,
            cor: x.cor,
            descCor: x.descCor,
            tamanho: b.tamanho,
            custo: x.custo,
            custoDa: x.origem,
            custoProduto: pb.custoProduto || null,
            precoSugerido: pb.precoSugerido,
            markupSugerido: x.custo && pb.precoSugerido ? Math.round((pb.precoSugerido / x.custo) * 100) / 100 : null,
          });
          continue;
        }
        naoEncontrados.push(codigo);
      }

      return texto({
        consultados: lista.length,
        encontrados: itens.length,
        naoEncontrados,
        semCusto: itens.filter((i) => i.custo == null).map((i) => i.codigo),
        itens,
        regra:
          'custo = custo da cor (PRODUTO_CORES.CUSTO_REPOSICAO1) quando > 0; senão PRODUTOS.CUSTO_REPOSICAO1; null = sem custo cadastrado. ' +
          'É o custo de HOJE (muda quando o custo é alterado no Linx), não o da época da venda.',
      });
    }
  );
}
