import { NextResponse } from 'next/server';
import {
  fetchVendedoresList,
  aggregateVendedoresByFilialLabel,
} from '@/lib/repositories/vendedores-v2';
import { getFilialGroupMembers } from '@/lib/config/company';
import { resolveCompanyDynamic } from '@/lib/config/company-server';
import { escopoDaRequest, filialDoEscopo, respostaSemFilial } from '@/lib/auth/escopo-filial-vendas';

/** Timeout menor: queries otimizadas com CTEs. */
export const maxDuration = 120;

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const company = searchParams.get('company') ?? undefined;
  // Gerente com filial atribuída: só a própria loja, venha o que vier na URL.
  const escopo = await escopoDaRequest(request, company);
  if (escopo.restrita && !escopo.filial) return respostaSemFilial();
  const filial = filialDoEscopo(escopo, searchParams.get('filial') ?? null);
  const startParam = searchParams.get('start');
  const endParam = searchParams.get('end');
  const range =
    startParam && endParam
      ? { start: startParam, end: endParam }
      : undefined;

  const grupos = searchParams.getAll('grupo');
  const linhas = searchParams.getAll('linha');
  const colecoes = searchParams.getAll('colecao');
  const subgrupos = searchParams.getAll('subgrupo');
  const grades = searchParams.getAll('grade');
  const produtoId = searchParams.get('produtoId') ?? undefined;
  const produtoSearchTerm = searchParams.get('produtoSearchTerm') ?? undefined;

  /** light=0 ou false = inclui grupo/subgrupo mais vendido (mais lento). Default = light. */
  const light = searchParams.get('light') !== '0' && searchParams.get('light') !== 'false';
  const compareParam = searchParams.get('compare');
  const comparisonMode: 'month' | 'year' | undefined =
    compareParam === 'year' ? 'year' : compareParam === 'month' ? 'month' : undefined;

  const companyConfig = await resolveCompanyDynamic(company);

  // Expande grupo de filiais (ex: PAULISTA FFF → [FFF, RSR, FFFR])
  let filials: string[] | undefined;
  if (filial && companyConfig) {
    const members = getFilialGroupMembers(companyConfig, filial);
    if (members.length > 1) filials = members;
  }

  try {
    const rawList = await fetchVendedoresList({
      company,
      filial: filials ? null : (filial || null),
      filials,
      range,
      grupos,
      linhas,
      colecoes,
      subgrupos,
      grades,
      produtoId,
      produtoSearchTerm,
      light,
      comparisonMode,
    });
    const data = aggregateVendedoresByFilialLabel(rawList, companyConfig);
    return NextResponse.json({ data });
  } catch (error) {
    console.error('Erro ao carregar vendedores', error);
    if (error instanceof Error && 'code' in error && error.code === 'ETIMEOUT') {
      return NextResponse.json(
        { error: 'Timeout: A consulta demorou muito.', code: 'ETIMEOUT' },
        { status: 504 }
      );
    }
    return NextResponse.json(
      { error: 'Erro ao carregar vendedores' },
      { status: 500 }
    );
  }
}
