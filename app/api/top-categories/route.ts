import { NextResponse } from 'next/server';

import { fetchTopCategories } from '@/lib/repositories/sales';
import { escopoDaRequest, filialDoEscopo, respostaSemFilial } from '@/lib/auth/escopo-filial-vendas';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const limit = Number(searchParams.get('limit') ?? '');
  const company = searchParams.get('company') ?? undefined;
  // Gerente com filial atribuída: só a própria loja, venha o que vier na URL.
  const escopo = await escopoDaRequest(request, company);
  if (escopo.restrita && !escopo.filial) return respostaSemFilial();
  const filial = filialDoEscopo(escopo, searchParams.get('filial'));
  const linhasParam = searchParams.getAll('linha');
  const linhas = linhasParam.length > 0 ? linhasParam : null;
  const startParam = searchParams.get('start');
  const endParam = searchParams.get('end');
  const range =
    startParam && endParam
      ? {
          start: startParam,
          end: endParam,
        }
      : undefined;

  try {
    const data = await fetchTopCategories({
      limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
      company,
      range,
      filial: filial || null,
      linhas,
    });

    return NextResponse.json({ data });
  } catch (error) {
    console.error('Erro ao carregar top categorias', error);
    return NextResponse.json(
      { error: 'Erro ao carregar top categorias' },
      { status: 500 }
    );
  }
}


