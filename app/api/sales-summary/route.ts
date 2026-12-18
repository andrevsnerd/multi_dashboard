import { NextResponse } from 'next/server';

import { fetchSalesSummary } from '@/lib/repositories/sales';
import { escopoDaRequest, filialDoEscopo, respostaSemFilial } from '@/lib/auth/escopo-filial-vendas';

// Pro: até 300s. Evita "context canceled" no túnel quando vendas+estoque demoram.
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
  const acimaDoTicketParam = searchParams.get('acimaDoTicket');
  const filterByRegistrationDateParam = searchParams.get('filterByRegistrationDate');
  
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
    const acimaDoTicket = acimaDoTicketParam === 'true';
    const filterByRegistrationDate = filterByRegistrationDateParam === 'true';

    const {
      summary,
      currentPeriodLastSaleDate,
      availableRange,
    } = await fetchSalesSummary({
      company,
      range,
      filial: filial || null,
      grupos: grupos.length > 0 ? grupos : null,
      linhas: linhas.length > 0 ? linhas : null,
      colecoes: colecoes.length > 0 ? colecoes : null,
      subgrupos: subgrupos.length > 0 ? subgrupos : null,
      grades: grades.length > 0 ? grades : null,
      produtoId: produtoId || undefined,
      produtoSearchTerm: produtoSearchTerm || undefined,
      acimaDoTicket,
      filterByRegistrationDate,
    });

    return NextResponse.json({
      data: summary,
      lastAvailableDate: currentPeriodLastSaleDate?.toISOString() ?? null,
      availableRange: {
        start: availableRange.start ? availableRange.start.toISOString() : null,
        end: availableRange.end ? availableRange.end.toISOString() : null,
      },
    });
  } catch (error) {
    console.error('Erro ao carregar resumo de vendas', error);
    
    // Log detalhado do erro
    if (error instanceof Error) {
      console.error('Erro detalhado:', {
        message: error.message,
        stack: error.stack,
        name: error.name,
        ...(error as any),
      });
    } else {
      console.error('Erro não é instância de Error:', error);
    }
    
    // Verificar se é um erro de timeout
    if (error instanceof Error && 'code' in error && error.code === 'ETIMEOUT') {
      return NextResponse.json(
        { 
          error: 'Timeout: A consulta demorou muito para ser executada. Tente novamente.',
          code: 'ETIMEOUT'
        },
        { status: 504 } // Gateway Timeout
      );
    }
    
    // Retornar mensagem de erro mais informativa
    const errorMessage = error instanceof Error ? error.message : 'Erro desconhecido';
    return NextResponse.json(
      { error: 'Erro ao carregar resumo de vendas', details: errorMessage },
      { status: 500 }
    );
  }
}



