import 'server-only';

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { dataSchema, texto } from '@/lib/mcp/shared';
import { getShopifyCredentials, type ShopifyCompany } from '@/lib/shopify/config';
import {
  buscarPedidoShopify,
  listarPedidosShopify,
  produtosVendidosShopify,
  rankingClientesShopify,
} from '@/lib/shopify/consultas';
import { fetchShopifyResumo, todayBrt } from '@/lib/shopify/dashboard';
import { fetchShopifyCmv } from '@/lib/shopify/cmv';
import { custoVariantesShopify, SITUACAO_CUSTO_LABEL, type CustoVariante } from '@/lib/shopify/custo-variantes';
import { ensureCatalogTables } from '@/lib/shopify/catalog-store';
import { getNeonSql } from '@/lib/db/neon';
import { runShopifyIncrementalSync } from '@/lib/shopify/sync';

/**
 * Visão SHOPIFY (loja online) no MCP — "Shopify Scarf Me" e "Shopify NERD". Mesmos dados e
 * regras da página /[company]/shopify: pedidos do site em tempo real (espelho no Neon,
 * webhook + varredura), venda sem frete com o frete sempre separado, dia = São Paulo.
 * É a visão operacional do site: NÃO somar com o faturamento do Linx (os mesmos pedidos
 * viram NF no Linx depois).
 */

const NOME: Record<ShopifyCompany, string> = { scarfme: 'Shopify Scarf Me', nerd: 'Shopify NERD' };

const empresaShopify = z
  .enum(['nerd', 'scarfme'])
  .describe('Loja Shopify: "scarfme" = Shopify Scarf Me (scarfme.com.br), "nerd" = Shopify NERD (nerdnerd.com.br).');

const inicioSchema = dataSchema.optional().describe('Início (dia do PEDIDO, horário de São Paulo). Padrão: hoje.');
const fimSchema = dataSchema.optional().describe('Fim, inclusivo. Padrão: igual ao início.');

const AVISO =
  'Fonte: Shopify (site), em tempo real. Venda = itens com desconto, SEM frete; frete à parte. ' +
  'Não somar com o faturamento do Linx (os mesmos pedidos viram NF no Linx depois).';

function periodo(inicio?: string, fim?: string) {
  const i = inicio ?? todayBrt();
  return { inicio: i, fim: fim ?? i };
}

/** Puxa do Shopify o que mudou (no máx. 1×/30 s) antes de ler — igual à página. */
async function atualizar(company: ShopifyCompany) {
  try {
    await runShopifyIncrementalSync(company, { budgetMs: 8_000, minIntervalSeconds: 30 });
  } catch {
    /* lê o espelho mesmo assim */
  }
}

function semShopify(company: ShopifyCompany) {
  return getShopifyCredentials(company) ? null : texto({ erro: `${NOME[company]} não está configurado.` });
}

const r2 = (v: number) => Math.round(v * 100) / 100;

const AVISO_CUSTO =
  'Custo = custo ATUAL do Linx (custo da cor; sem ele, o do produto) pelo vínculo variante Shopify → produto × cor ' +
  '(kit = soma dos componentes; sem vínculo confirmado, pelo SKU/código de barras). É o mesmo custo do relatório de CMV. ' +
  'Margem = venda (sem frete) − custo; só é calculada sobre as peças com custo conhecido.';

/** Custo de um grupo de variantes vendidas: CMV das peças com custo + o que ficou de fora. */
function custoDoGrupo(vars: Array<{ variantId: string; pecas: number }>, custos: Map<string, CustoVariante>) {
  let cmv = 0;
  let pecasComCusto = 0;
  let pecasSemCusto = 0;
  const situacoes = new Set<string>();
  for (const v of vars) {
    const c = custos.get(v.variantId);
    situacoes.add(c?.situacao ?? 'sem_vinculo');
    if (c?.custoUnit != null) {
      cmv += c.custoUnit * v.pecas;
      pecasComCusto += v.pecas;
    } else {
      pecasSemCusto += v.pecas;
    }
  }
  return { cmv: r2(cmv), pecasComCusto, pecasSemCusto, situacoes: [...situacoes] };
}

export function registerShopifyTools(server: McpServer) {
  server.registerTool(
    'shopify_resumo',
    {
      description:
        'Resumo de vendas da LOJA ONLINE (Shopify) — "Shopify Scarf Me" ou "Shopify NERD" — num período, em tempo real. ' +
        'Traz: venda líquida (sem frete), frete, venda + frete (= "Vendas totais" do painel do Shopify), pedidos pagos, ticket médio, ' +
        'peças, clientes, descontos, devoluções (no dia do reembolso), pendentes (Pix/boleto aguardando), cancelados; ' +
        'comparação com o período anterior (hoje × ontem até a mesma hora); venda por hora (1 dia) ou por dia; ' +
        'venda por estado e por forma de pagamento; 20 mais vendidos (na visão do Linx quando vinculados). ' +
        'Use para "quanto vendeu o site hoje", "vendas do e-commerce na semana", "ticket médio do site". ' +
        AVISO,
      inputSchema: { empresa: empresaShopify, inicio: inicioSchema, fim: fimSchema },
    },
    async ({ empresa, inicio, fim }) => {
      const erro = semShopify(empresa);
      if (erro) return erro;
      await atualizar(empresa);
      const p = periodo(inicio, fim);
      const r = await fetchShopifyResumo(empresa, p.inicio, p.fim);
      const k = r.kpis;
      const kp = r.kpisAnterior;
      return texto({
        loja: NOME[empresa],
        periodo: r.periodo,
        comparadoCom: r.anterior,
        kpis: {
          vendaLiquida: k.venda,
          frete: k.freteLiquido,
          vendaComFrete: k.venda + k.freteLiquido,
          pedidosPagos: k.pedidos,
          ticketMedio: k.ticketMedio,
          ticketMedioComFrete: k.pedidos > 0 ? (k.venda + k.freteLiquido) / k.pedidos : 0,
          pecas: k.itens,
          clientes: k.clientes,
          descontos: k.descontos,
          devolucoes: k.devolucoes,
          pendentes: { pedidos: k.pendentesQtd, valor: k.pendentesValor },
          cancelados: { pedidos: k.canceladosQtd, valor: k.canceladosValor },
        },
        periodoAnterior: {
          vendaLiquida: kp.venda,
          frete: kp.freteLiquido,
          pedidosPagos: kp.pedidos,
          ticketMedio: kp.ticketMedio,
          pecas: kp.itens,
        },
        serie: r.serie.map((s) => ({ quando: s.key, venda: s.venda, frete: s.frete, pedidos: s.pedidos, vendaAnterior: s.vendaAnterior })),
        porEstado: r.estados,
        porPagamento: r.pagamentos,
        maisVendidos: r.topProdutos.map((t) =>
          t.linx
            ? { linx: t.linx, nomeShopify: t.titulo, pecas: t.qtde, venda: t.venda, frete: t.frete }
            : { linx: null, nomeShopify: t.titulo, skus: t.skus, pecas: t.qtde, venda: t.venda, frete: t.frete },
        ),
        sincronizado: r.sync.ultimaExecucao,
        aviso: AVISO,
      });
    },
  );

  server.registerTool(
    'shopify_pedidos',
    {
      description:
        'Lista os PEDIDOS da loja online (Shopify Scarf Me / Shopify NERD) num período, mais recentes primeiro, ' +
        'com totais do filtro. Cada pedido: número (#65997), data/hora, status (pago, pendente, reembolsado, CANCELADO), envio, ' +
        'venda, desconto, frete, reembolsado, total, peças, cliente (nome, e-mail, cidade/UF), forma de pagamento e canal. ' +
        'Filtros: `status` (pagos | pendentes | cancelados | todos — padrão todos), `busca` (nº do pedido, cliente, e-mail, produto ou SKU), ' +
        '`uf` (estado de entrega), `limite` (padrão 100, máx. 500). ' + AVISO,
      inputSchema: {
        empresa: empresaShopify,
        inicio: inicioSchema,
        fim: fimSchema,
        status: z.enum(['pagos', 'pendentes', 'cancelados', 'todos']).optional().describe('Padrão: todos.'),
        busca: z.string().optional().describe('Trecho do nº do pedido, nome/e-mail do cliente, nome do produto ou SKU.'),
        uf: z.string().optional().describe('UF de entrega, ex.: "SP".'),
        limite: z.number().int().optional().describe('Máximo de pedidos (padrão 100, máx. 500).'),
      },
    },
    async ({ empresa, inicio, fim, status, busca, uf, limite }) => {
      const erro = semShopify(empresa);
      if (erro) return erro;
      await atualizar(empresa);
      const p = periodo(inicio, fim);
      const r = await listarPedidosShopify(empresa, { ...p, status, busca, uf, limite });
      return texto({ loja: NOME[empresa], periodo: p, ...r, aviso: AVISO });
    },
  );

  server.registerTool(
    'shopify_pedido',
    {
      description:
        'Detalhe de UM pedido da loja online (Shopify Scarf Me / Shopify NERD) pelo número (ex.: "#65997" ou "65997"): ' +
        'status, envio, pagamento, cliente e endereço (cidade/UF), valores (venda, desconto, frete, reembolso, total), ' +
        'itens (nome no Shopify, variante, SKU, qtde, preço, desconto e o produto/cor/código de barras do Linx quando vinculado) ' +
        'e reembolsos com data. O mesmo número aparece na OBS da NF do Linx.',
      inputSchema: { empresa: empresaShopify, numero: z.string().describe('Número do pedido, ex.: "#65997".') },
    },
    async ({ empresa, numero }) => {
      const erro = semShopify(empresa);
      if (erro) return erro;
      await atualizar(empresa);
      const r = await buscarPedidoShopify(empresa, numero);
      if (!r) return texto({ erro: `Pedido ${numero} não encontrado em ${NOME[empresa]}.` });
      const extras = new Map(
        r.itens.filter((i) => i.variantId).map((i) => [i.variantId as string, { sku: (i.sku as string | null) ?? null, barcode: i.barcode }]),
      );
      const custos = await custoVariantesShopify(empresa, [...extras.keys()], extras);
      let cmv = 0;
      let vendaComCusto = 0;
      let semCusto = 0;
      const itens = r.itens.map(({ variantId, ...i }) => {
        const c = variantId ? custos.get(variantId) : undefined;
        const custoUnit = c?.custoUnit ?? null;
        const qtde = i.qtdeAtual;
        const cmvItem = custoUnit != null ? r2(custoUnit * qtde) : null;
        if (cmvItem != null) {
          cmv += cmvItem;
          vendaComCusto += i.venda;
        } else if (qtde > 0) semCusto += 1;
        return {
          ...i,
          custoUnit,
          cmv: cmvItem,
          margem: cmvItem != null ? r2(i.venda - cmvItem) : null,
          custoOrigem: SITUACAO_CUSTO_LABEL[c?.situacao ?? 'sem_vinculo'],
          ...(c?.situacao === 'kit' ? { componentesKit: c.componentes } : {}),
        };
      });
      return texto({
        loja: NOME[empresa],
        ...r,
        itens,
        custo: {
          cmv: r2(cmv),
          vendaComCusto: r2(vendaComCusto),
          margem: r2(vendaComCusto - cmv),
          margemPct: vendaComCusto > 0 ? r2(((vendaComCusto - cmv) / vendaComCusto) * 100) : null,
          itensSemCusto: semCusto,
          aviso: AVISO_CUSTO,
        },
      });
    },
  );

  server.registerTool(
    'shopify_clientes',
    {
      description:
        'CLIENTES da loja online (Shopify Scarf Me / Shopify NERD) que compraram no período, por valor: nome, e-mail, cidade/UF, ' +
        'pedidos, venda, frete, peças, último pedido, primeiro pedido da vida, se é cliente NOVO (1ª compra no período) e o ' +
        'histórico total (pedidos e venda desde sempre). `busca` filtra por nome/e-mail; `limite` padrão 50 (máx. 500). ' +
        'Traz também quantos clientes distintos compraram no período. ' + AVISO,
      inputSchema: {
        empresa: empresaShopify,
        inicio: inicioSchema,
        fim: fimSchema,
        busca: z.string().optional().describe('Trecho do nome ou e-mail do cliente.'),
        limite: z.number().int().optional().describe('Máximo de clientes (padrão 50, máx. 500).'),
      },
    },
    async ({ empresa, inicio, fim, busca, limite }) => {
      const erro = semShopify(empresa);
      if (erro) return erro;
      await atualizar(empresa);
      const p = periodo(inicio, fim);
      const r = await rankingClientesShopify(empresa, { ...p, busca, limite });
      return texto({ loja: NOME[empresa], periodo: p, ...r, aviso: AVISO });
    },
  );

  server.registerTool(
    'shopify_produtos',
    {
      description:
        'PRODUTOS vendidos na loja online (Shopify Scarf Me / Shopify NERD) num período, por valor. ' +
        'Item vinculado ao Linx sai na visão do Linx (código do produto, descrição, cor e código de barras, somando todos os anúncios ' +
        'do Shopify daquele item); sem vínculo, sai o nome do Shopify e os SKUs. Cada linha: peças, pedidos, venda e frete rateado ' +
        'pelo valor do item, e o CUSTO atual do Linx pelo vínculo: custo unitário, CMV, margem (R$ e %) e markup, mais os totais do período. ' +
        '`busca` = trecho do nome, SKU, código do Linx ou código de barras; `limite` padrão 50 (máx. 1000). ' + AVISO + ' ' + AVISO_CUSTO,
      inputSchema: {
        empresa: empresaShopify,
        inicio: inicioSchema,
        fim: fimSchema,
        busca: z.string().optional().describe('Trecho do nome, SKU, código do produto no Linx ou código de barras.'),
        limite: z.number().int().optional().describe('Máximo de itens (padrão 50, máx. 1000).'),
      },
    },
    async ({ empresa, inicio, fim, busca, limite }) => {
      const erro = semShopify(empresa);
      if (erro) return erro;
      await atualizar(empresa);
      const p = periodo(inicio, fim);
      const brutos = await produtosVendidosShopify(empresa, { ...p, busca, limite });
      const extras = new Map<string, { sku: string | null; barcode: string | null }>();
      for (const it of brutos) for (const v of it._variantes) extras.set(v.variantId, { sku: v.sku, barcode: v.barcode });
      const custos = await custoVariantesShopify(empresa, [...extras.keys()], extras);

      let venda = 0;
      let vendaComCusto = 0;
      let cmvTotal = 0;
      let pecasSemCusto = 0;
      const itens = brutos.map(({ _variantes, ...it }) => {
        const g = custoDoGrupo(_variantes, custos);
        const completo = g.pecasSemCusto === 0 && g.pecasComCusto > 0;
        venda += it.venda;
        pecasSemCusto += g.pecasSemCusto;
        if (completo) {
          vendaComCusto += it.venda;
          cmvTotal += g.cmv;
        }
        return {
          ...it,
          custoUnit: g.pecasComCusto > 0 ? r2(g.cmv / g.pecasComCusto) : null,
          cmv: completo ? g.cmv : null,
          margem: completo ? r2(it.venda - g.cmv) : null,
          margemPct: completo && it.venda > 0 ? r2(((it.venda - g.cmv) / it.venda) * 100) : null,
          markup: completo && g.cmv > 0 ? r2(it.venda / g.cmv) : null,
          custoOrigem: g.situacoes.map((s) => SITUACAO_CUSTO_LABEL[s as CustoVariante['situacao']] ?? s),
          ...(g.pecasSemCusto > 0 ? { pecasSemCusto: g.pecasSemCusto } : {}),
        };
      });
      return texto({
        loja: NOME[empresa],
        periodo: p,
        totais: {
          venda: r2(venda),
          vendaComCusto: r2(vendaComCusto),
          cmv: r2(cmvTotal),
          margem: r2(vendaComCusto - cmvTotal),
          margemPct: vendaComCusto > 0 ? r2(((vendaComCusto - cmvTotal) / vendaComCusto) * 100) : null,
          coberturaCustoPct: venda > 0 ? r2((vendaComCusto / venda) * 100) : null,
          pecasSemCusto,
          observacao: 'Totais sobre os itens listados (respeita `limite`). Para o CMV do período inteiro, use shopify_cmv.',
        },
        itens,
        aviso: AVISO,
        avisoCusto: AVISO_CUSTO,
      });
    },
  );
  server.registerTool(
    'shopify_custos',
    {
      description:
        'CUSTO dos produtos do CATÁLOGO da loja online (Shopify Scarf Me / Shopify NERD), tenham vendido ou não: para cada variante do Shopify, ' +
        'o produto × cor do Linx a que está vinculada e o custo ATUAL do Linx (kit = soma dos componentes). ' +
        'Use para painéis de custo/margem do site, para conferir "quanto custa este anúncio" ou para achar variantes SEM custo ' +
        '(`somenteSemCusto`: sem vínculo, "não é Linx" ou produto do Linx sem custo cadastrado). ' +
        '`busca` = trecho do nome do anúncio, variante, SKU, código de barras ou código do produto no Linx; `limite` padrão 200 (máx. 2000). ' +
        AVISO_CUSTO,
      inputSchema: {
        empresa: empresaShopify,
        busca: z.string().optional().describe('Trecho do nome do anúncio/variante, SKU, código de barras ou código do Linx.'),
        somenteSemCusto: z.boolean().optional().describe('true = só as variantes sem custo conhecido.'),
        incluirArquivados: z.boolean().optional().describe('Inclui anúncios arquivados/rascunho (padrão: só ativos).'),
        limite: z.number().int().optional().describe('Máximo de variantes (padrão 200, máx. 2000).'),
      },
    },
    async ({ empresa, busca, somenteSemCusto, incluirArquivados, limite }) => {
      await ensureCatalogTables();
      const sql = getNeonSql();
      const params: unknown[] = [empresa];
      let filtro = incluirArquivados ? '' : ` AND COALESCE(UPPER(v.product_status), 'ACTIVE') = 'ACTIVE'`;
      if (busca?.trim()) {
        params.push(`%${busca.trim()}%`);
        const b = `$${params.length}`;
        filtro += ` AND (v.product_title ILIKE ${b} OR v.variant_title ILIKE ${b} OR v.sku ILIKE ${b} OR v.barcode ILIKE ${b}
                        OR m.produto ILIKE ${b} OR m.desc_produto ILIKE ${b}
                        OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(m.componentes, '[]'::jsonb)) c WHERE c->>'produto' ILIKE ${b}))`;
      }
      const max = Math.min(2000, Math.max(1, limite ?? 200));
      // Com somenteSemCusto o filtro só sai depois de resolver o custo: lê mais linhas.
      const teto = somenteSemCusto ? 5000 : max;
      const rows = (await sql.query(
        `SELECT v.variant_id, v.product_title, v.variant_title, v.sku, v.barcode, v.product_status, v.inventory_qty,
                m.status AS vinculo, COUNT(*) OVER () AS total
           FROM shopify_variants v
           LEFT JOIN shopify_variant_map m ON m.company = v.company AND m.variant_id = v.variant_id
          WHERE v.company = $1 ${filtro}
          ORDER BY v.product_title, v.variant_title
          LIMIT ${teto}`,
        params,
      )) as Array<Record<string, unknown>>;
      const total = Number(rows[0]?.total ?? 0);
      const custos = await custoVariantesShopify(
        empresa,
        rows.map((r) => String(r.variant_id)),
      );
      const porSituacao: Record<string, number> = {};
      let variantes = rows.map((r) => {
        const c = custos.get(String(r.variant_id));
        const situacao = c?.situacao ?? 'sem_vinculo';
        porSituacao[situacao] = (porSituacao[situacao] ?? 0) + 1;
        return {
          variantId: String(r.variant_id),
          anuncio: r.product_title,
          variante: r.variant_title,
          sku: r.sku ?? null,
          status: r.product_status ?? null,
          estoqueShopify: r.inventory_qty ?? null,
          vinculo: r.vinculo ?? 'pendente',
          custoUnit: c?.custoUnit ?? null,
          custoOrigem: SITUACAO_CUSTO_LABEL[situacao],
          linx: (c?.componentes ?? []).map((x) => ({
            produto: x.produto,
            cor: x.cor,
            descricao: x.descProduto,
            descCor: x.descCor,
            custo: x.custo,
            custoDa: x.origem,
          })),
        };
      });
      if (somenteSemCusto) variantes = variantes.filter((v) => v.custoUnit == null);
      return texto({
        loja: NOME[empresa],
        totalNoFiltro: total,
        resumoPorSituacao: Object.fromEntries(
          Object.entries(porSituacao).map(([k, n]) => [SITUACAO_CUSTO_LABEL[k as CustoVariante['situacao']] ?? k, n]),
        ),
        truncado: somenteSemCusto ? total > teto || variantes.length > max : total > max,
        variantes: variantes.slice(0, max),
        avisoCusto: AVISO_CUSTO,
      });
    },
  );

  server.registerTool(
    'shopify_cmv',
    {
      description:
        'CMV e MARGEM da loja online (Shopify Scarf Me / Shopify NERD) num período — a MESMA conta do relatório de CMV do Gerador ' +
        '(fonte "Shopify"): venda líquida por variante direto do relatório de vendas do Shopify (já líquida de devoluções, fecha ao ' +
        'centavo com o painel do Shopify) × custo ATUAL do Linx pelo vínculo (kit = soma dos componentes; sem vínculo, pelo SKU). ' +
        'Itens sem custo entram com CMV ESTIMADO pelo CMV % dos itens com custo (sinalizado). Frete fica fora do CMV. ' +
        'Use para "margem do site no mês", "CMV do e-commerce", "quanto custou o que o site vendeu". ' +
        '`itens` (padrão 50, máx. 2000) lista as variantes por venda. É aproximado por natureza (custo de hoje, venda do Shopify): ' +
        'o CMV exato do que já faturou é o do Linx (relatório CMV do Gerador com fonte Linx).',
      inputSchema: {
        empresa: empresaShopify,
        inicio: dataSchema.describe('Início (YYYY-MM-DD, fuso da loja).'),
        fim: dataSchema.describe('Fim, inclusivo.'),
        itens: z.number().int().optional().describe('Quantas variantes listar (padrão 50, máx. 2000; 0 = só totais).'),
      },
    },
    async ({ empresa, inicio, fim, itens }) => {
      const erro = semShopify(empresa);
      if (erro) return erro;
      let r: Awaited<ReturnType<typeof fetchShopifyCmv>>;
      try {
        r = await fetchShopifyCmv(empresa, inicio, fim);
      } catch (e) {
        return texto({ erro: `Não consegui ler o relatório de vendas do Shopify: ${e instanceof Error ? e.message : String(e)}` });
      }
      type Item = (typeof r.itens)[number];
      const semCustoDeProposito = (i: Item) => i.situacao === 'ajuste' || i.situacao === 'nao_linx';
      const comCusto = r.itens.filter((i) => i.cmv != null);
      const semProduto = r.itens.filter(semCustoDeProposito);
      const estimar = r.itens.filter((i) => i.cmv == null && !semCustoDeProposito(i));
      const soma = (l: Item[], f: (i: Item) => number) => l.reduce((s, i) => s + f(i), 0);
      const vendaComCusto = soma(comCusto, (i) => i.venda);
      const cmvComCusto = soma(comCusto, (i) => i.cmv ?? 0);
      const pct = vendaComCusto !== 0 ? cmvComCusto / vendaComCusto : 0;
      const vendaEstimada = soma(estimar, (i) => i.venda);
      const cmvEstimado = vendaEstimada * pct;
      const cmvTotal = cmvComCusto + cmvEstimado;
      const n = Math.min(2000, Math.max(0, itens ?? 50));
      return texto({
        loja: NOME[empresa],
        periodo: { inicio, fim },
        totais: {
          vendaLiquida: r2(r.netSales),
          frete: r2(r.frete),
          vendasTotais: r2(r.totalSales),
          cmv: r2(cmvTotal),
          margemBruta: r2(r.netSales - cmvTotal),
          margemBrutaPct: r.netSales !== 0 ? r2(((r.netSales - cmvTotal) / r.netSales) * 100) : null,
          cmvSobreVendaPct: r.netSales !== 0 ? r2((cmvTotal / r.netSales) * 100) : null,
        },
        composicao: {
          comCusto: { venda: r2(vendaComCusto), pecas: soma(comCusto, (i) => i.qtd), cmv: r2(cmvComCusto) },
          estimado: { venda: r2(vendaEstimada), pecas: soma(estimar, (i) => i.qtd), cmv: r2(cmvEstimado), variantes: estimar.length },
          semProduto: { venda: r2(soma(semProduto, (i) => i.venda)), observacao: 'ajustes/estornos sem item e "não é Linx": CMV 0' },
          coberturaCustoPct: r.netSales !== 0 ? r2((vendaComCusto / r.netSales) * 100) : null,
        },
        itens: [...r.itens]
          .sort((a, b) => b.venda - a.venda)
          .slice(0, n)
          .map((i) => ({
            anuncio: i.titulo,
            variante: i.variante,
            linx: i.produtos.length ? { produtos: i.produtos, cores: i.cores, descricao: i.descLinx } : null,
            pecas: i.qtd,
            venda: r2(i.venda),
            custoUnit: i.custoUnit,
            cmv: i.cmv != null ? r2(i.cmv) : null,
            cmvEstimado: i.cmv == null && !semCustoDeProposito(i) ? r2(i.venda * pct) : null,
            margem: i.cmv != null ? r2(i.venda - i.cmv) : null,
            situacao: i.situacao,
          })),
        aviso: AVISO_CUSTO,
      });
    },
  );
}
