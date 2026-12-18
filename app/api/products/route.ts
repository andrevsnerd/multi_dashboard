import { NextResponse } from 'next/server';

import { fetchProdutoCorDescricoes } from '@/lib/repositories/performance';
import { fetchProductsWithDetails, type ProductDetail } from '@/lib/repositories/products';
import { aggregateProductDetailsWithGroups } from '@/lib/utils/produto-agrupado-aggregation';
import { listProdutoAgrupadoGroups } from '@/lib/utils/produto-agrupado-store';
import { listProdutosDescontinuados } from '@/lib/utils/produto-descontinuado-store';
import { buildDescontinuadoKeySet, isProdutoDescontinuado } from '@/lib/utils/produtos-descontinuados';
import { listProdutosAposta } from '@/lib/utils/produto-aposta-store';
import { buildApostaKeySet, isProdutoAposta } from '@/lib/utils/produtos-aposta';
import type { CompanyKey } from '@/lib/config/company';
import { escopoDaRequest, filialDoEscopo, respostaSemFilial } from '@/lib/auth/escopo-filial-vendas';

// Evita timeout em produção (proxy/túnel); padrão seria 10s no Hobby.
export const maxDuration = 300;

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const company = searchParams.get('company') ?? undefined;
  // Gerente com filial atribuída: só a própria loja, venha o que vier na URL.
  const escopo = await escopoDaRequest(request, company);
  if (escopo.restrita && !escopo.filial) return respostaSemFilial();
  const filial = filialDoEscopo(escopo, searchParams.get('filial'));
  
  // Obter todos os valores para cada filtro (suporta múltiplos)
  const grupos = searchParams.getAll('grupo');
  const linhas = searchParams.getAll('linha');
  const colecoes = searchParams.getAll('colecao');
  const subgrupos = searchParams.getAll('subgrupo');
  const grades = searchParams.getAll('grade');
  const produtoId = searchParams.get('produtoId');
  const produtoSearchTerm = searchParams.get('produtoSearchTerm');
  
  const groupByColorParam = searchParams.get('groupByColor');
  const acimaDoTicketParam = searchParams.get('acimaDoTicket');
  const filterByRegistrationDateParam = searchParams.get('filterByRegistrationDate');
  const startParam = searchParams.get('start');
  const endParam = searchParams.get('end');

  if (!startParam || !endParam) {
    return NextResponse.json(
      { error: 'Parâmetros start e end são obrigatórios' },
      { status: 400 }
    );
  }

  const range = {
    start: startParam,
    end: endParam,
  };

  const groupByColor = groupByColorParam === 'true';
  const acimaDoTicket = acimaDoTicketParam === 'true';
  const filterByRegistrationDate = filterByRegistrationDateParam === 'true';

  try {
    const isKnownCompany = company === 'nerd' || company === 'scarfme';
    const [rawData, groupedProducts, descontinuados, apostas] = await Promise.all([
      fetchProductsWithDetails({
        company,
        range,
        filial: filial || null,
        grupos: grupos.length > 0 ? grupos : null,
        linhas: linhas.length > 0 ? linhas : null,
        colecoes: colecoes.length > 0 ? colecoes : null,
        subgrupos: subgrupos.length > 0 ? subgrupos : null,
        grades: grades.length > 0 ? grades : null,
        groupByColor,
        produtoId: produtoId || undefined,
        produtoSearchTerm: produtoSearchTerm || undefined,
        acimaDoTicket,
        filterByRegistrationDate,
      }),
      isKnownCompany ? listProdutoAgrupadoGroups(company as CompanyKey) : Promise.resolve([]),
      isKnownCompany ? listProdutosDescontinuados(company as CompanyKey) : Promise.resolve([]),
      isKnownCompany ? listProdutosAposta(company as CompanyKey) : Promise.resolve([]),
    ]);

    // Por cor o grupo quebra por cor (CAPA BASIC AZUL = CP BASIC 1 AZUL + CP BASIC 2 AZUL).
    // A fusão casa pela DESCRIÇÃO da cor — o código é escopado por produto. As linhas já
    // trazem descCorProduto; o cadastro entra como rede de segurança pra quem vier sem.
    const corDescricoes = groupByColor && groupedProducts.length > 0
      ? await fetchProdutoCorDescricoes(
          groupedProducts.flatMap((group) => group.members.map((member) => member.produto))
        )
      : null;

    const aggregated: ProductDetail[] = aggregateProductDetailsWithGroups(rawData, groupedProducts, {
      groupByColor,
      corDescricoes,
    });

    const descontinuadoKeys = buildDescontinuadoKeySet(descontinuados);
    const apostaKeys = buildApostaKeySet(apostas);
    const data: ProductDetail[] = aggregated.map((product) => ({
      ...product,
      descontinuado: isProdutoDescontinuado(descontinuadoKeys, product.productId),
      aposta: isProdutoAposta(apostaKeys, product.productId),
    }));

    return NextResponse.json({ data });
  } catch (error) {
    console.error('Erro ao carregar produtos', error);
    return NextResponse.json(
      { error: 'Erro ao carregar produtos' },
      { status: 500 }
    );
  }
}

