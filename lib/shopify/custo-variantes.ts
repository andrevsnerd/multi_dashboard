import 'server-only';

import { getNeonSql } from '@/lib/db/neon';
import { chaveCusto, fetchCustoAtual, resolverCodigosBarra, type CustoAtual } from '@/lib/custos/custo-atual';
import { ensureCatalogTables, type MapaComponente } from '@/lib/shopify/catalog-store';
import type { ShopifyCompany } from '@/lib/shopify/config';

/**
 * Custo ATUAL do Linx para variantes do Shopify, pelo vínculo variante → produto × cor
 * (`shopify_variant_map`). Mesma resolução do CMV do Shopify (lib/shopify/cmv.ts), mas
 * lendo SKU/código de barras do espelho no Neon em vez da API (não gasta cota do Shopify):
 *
 *   1. vínculo confirmado com componentes → KIT: custo = soma dos componentes;
 *   2. vínculo confirmado → produto × cor do vínculo;
 *   3. `nao_linx` (vale-presente, taxa…) → sem custo, de propósito;
 *   4. sem vínculo confirmado → SKU e depois código de barras exatos em PRODUTOS_BARRA
 *      (é pelo SKU que o Linx fatura o pedido; kit "A/B" precisa de todos os códigos);
 *   5. nada disso → sem custo.
 * Custo = regra de lib/custos/custo-atual.ts (cor, senão produto). O Shopify da Scarf Me
 * não tem custo cadastrado: custo é só o do Linx.
 */

export type SituacaoCustoVariante =
  | 'vinculado' // vínculo confirmado
  | 'kit' // vínculo confirmado com componentes
  | 'sku' // sem vínculo, achado pelo SKU / código de barras
  | 'nao_linx' // marcado como "não é produto do Linx"
  | 'sem_vinculo' // nada encontrado
  | 'sem_custo'; // achou o produto, mas o Linx não tem custo cadastrado

export interface CustoVariante {
  variantId: string;
  situacao: SituacaoCustoVariante;
  /** Custo unitário atual (kit = soma). null = desconhecido. */
  custoUnit: number | null;
  componentes: Array<{
    produto: string;
    cor: string | null;
    descProduto: string;
    descCor: string | null;
    custo: number | null;
    origem: CustoAtual['origem'];
  }>;
}

type Alvo = { produto: string; cor: string | null };

const partes = (v: unknown) =>
  String(v ?? '')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * @param variantIds ids como gravados no espelho (shopify_order_lines.variant_id / shopify_variants).
 * @param codigosExtras SKU/código de barras conhecidos por fora (ex.: da linha do pedido),
 *   para variantes que já saíram do catálogo.
 */
export async function custoVariantesShopify(
  company: ShopifyCompany,
  variantIds: string[],
  codigosExtras?: Map<string, { sku: string | null; barcode: string | null }>
): Promise<Map<string, CustoVariante>> {
  const ids = [...new Set(variantIds.map((v) => String(v ?? '').trim()).filter(Boolean))];
  const out = new Map<string, CustoVariante>();
  if (ids.length === 0) return out;

  await ensureCatalogTables();
  const sql = getNeonSql();
  const rows = (await sql.query(
    `SELECT ids.id AS variant_id, m.status, m.produto, m.cor_produto, m.componentes,
            v.sku, v.barcode
       FROM unnest($2::text[]) AS ids(id)
       LEFT JOIN shopify_variant_map m ON m.company = $1 AND m.variant_id = ids.id
       LEFT JOIN shopify_variants v ON v.company = $1 AND v.variant_id = ids.id`,
    [company, ids]
  )) as Array<Record<string, unknown>>;

  // 1) Resolve cada variante para o(s) produto×cor do Linx.
  const resolvidos = new Map<string, { alvos: Alvo[]; situacao: SituacaoCustoVariante }>();
  const porCodigo: Array<{ id: string; sku: string[]; bar: string[] }> = [];
  for (const r of rows) {
    const id = String(r.variant_id);
    const comps = (r.componentes as MapaComponente[] | null) ?? null;
    if (r.status === 'vinculado' && comps && comps.length > 0) {
      resolvidos.set(id, {
        alvos: comps.map((c) => ({ produto: String(c.produto ?? ''), cor: c.cor ?? null })),
        situacao: 'kit',
      });
      continue;
    }
    if (r.status === 'vinculado' && r.produto) {
      resolvidos.set(id, {
        alvos: [{ produto: String(r.produto), cor: r.cor_produto == null ? null : String(r.cor_produto) }],
        situacao: 'vinculado',
      });
      continue;
    }
    if (r.status === 'nao_linx') {
      resolvidos.set(id, { alvos: [], situacao: 'nao_linx' });
      continue;
    }
    const extra = codigosExtras?.get(id);
    porCodigo.push({
      id,
      sku: partes(r.sku ?? extra?.sku),
      bar: partes(r.barcode ?? extra?.barcode),
    });
  }

  if (porCodigo.length > 0) {
    const barras = await resolverCodigosBarra(porCodigo.flatMap((p) => [...p.sku, ...p.bar]));
    for (const p of porCodigo) {
      for (const lista of [p.sku, p.bar]) {
        if (lista.length === 0) continue;
        const alvos = lista.map((c) => barras.get(c)).filter((x): x is NonNullable<typeof x> => !!x);
        if (alvos.length === lista.length) {
          resolvidos.set(p.id, { alvos: alvos.map((a) => ({ produto: a.produto, cor: a.cor })), situacao: 'sku' });
          break;
        }
      }
      if (!resolvidos.has(p.id)) resolvidos.set(p.id, { alvos: [], situacao: 'sem_vinculo' });
    }
  }

  // 2) Custo atual no Linx.
  const custos = await fetchCustoAtual([...resolvidos.values()].flatMap((r) => r.alvos));
  for (const [id, r] of resolvidos) {
    const componentes = r.alvos.map((a) => {
      const c = custos.get(chaveCusto(a.produto, a.cor));
      return {
        produto: a.produto.trim().toUpperCase(),
        cor: a.cor,
        descProduto: c?.descProduto ?? '',
        descCor: c?.descCor ?? null,
        custo: c?.custo ?? null,
        origem: c?.origem ?? null,
      };
    });
    const completo = componentes.length > 0 && componentes.every((c) => c.custo != null);
    const custoUnit = completo ? Math.round(componentes.reduce((s, c) => s + (c.custo ?? 0), 0) * 100) / 100 : null;
    out.set(id, {
      variantId: id,
      situacao: componentes.length > 0 && !completo ? 'sem_custo' : r.situacao,
      custoUnit,
      componentes,
    });
  }
  return out;
}

/** Rótulo curto da situação, para o modelo explicar ao usuário de onde veio o custo. */
export const SITUACAO_CUSTO_LABEL: Record<SituacaoCustoVariante, string> = {
  vinculado: 'custo do Linx pelo vínculo confirmado',
  kit: 'kit: soma do custo dos componentes no Linx',
  sku: 'sem vínculo confirmado: achado pelo SKU/código de barras no Linx',
  nao_linx: 'não é produto do Linx (sem custo)',
  sem_vinculo: 'sem vínculo com o Linx (sem custo)',
  sem_custo: 'produto do Linx sem custo cadastrado',
};
