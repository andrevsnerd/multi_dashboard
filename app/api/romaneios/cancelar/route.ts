import { NextRequest, NextResponse } from 'next/server';

import { findUserByUsername } from '@/lib/auth/users-store';
import { canCancelarRomaneio } from '@/lib/auth/permissions';
import { cancelarRomaneioSaida, previewCancelamentoSaida } from '@/lib/server/cancelar-romaneio-saida';

export const dynamic = 'force-dynamic';

/**
 * Cancelar romaneio de SAÍDA (substitui o "Excluir romaneio").
 *   GET  ?romaneio=&filial=&filialDestino=&companyKey=  → prévia (itens, estoque, bloqueio)
 *   POST { romaneio, filial, filialDestino?, companyKey?, motivo } → executa
 * Lógica e regras: lib/server/cancelar-romaneio-saida.ts.
 */
async function autorizar(request: NextRequest) {
  const username = request.headers.get('x-auth-username')?.trim();
  if (!username) {
    return { erro: NextResponse.json({ error: 'Usuário não identificado. Faça login novamente.' }, { status: 401 }) };
  }
  const user = await findUserByUsername(username);
  if (!user) return { erro: NextResponse.json({ error: 'Usuário não encontrado.' }, { status: 403 }) };
  if (!canCancelarRomaneio(user.username) && user.role !== 'admin') {
    return {
      erro: NextResponse.json({ error: 'Sem permissão para cancelar romaneio.' }, { status: 403 }),
    };
  }
  return { username: user.username };
}

export async function GET(request: NextRequest) {
  try {
    const auth = await autorizar(request);
    if (auth.erro) return auth.erro;
    const sp = request.nextUrl.searchParams;
    const preview = await previewCancelamentoSaida({
      romaneio: sp.get('romaneio') || '',
      filial: sp.get('filial') || '',
      filialDestino: sp.get('filialDestino'),
      companyKey: sp.get('companyKey'),
    });
    return NextResponse.json(preview);
  } catch (error) {
    console.error('[romaneios/cancelar] preview', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Erro ao carregar o romaneio.' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await autorizar(request);
    if (auth.erro) return auth.erro;
    const body = (await request.json()) as {
      romaneio?: string;
      filial?: string;
      filialDestino?: string | null;
      companyKey?: string | null;
      motivo?: string;
    };
    const resultado = await cancelarRomaneioSaida({
      romaneio: body.romaneio || '',
      filial: body.filial || '',
      filialDestino: body.filialDestino ?? null,
      companyKey: body.companyKey ?? null,
      motivo: body.motivo || '',
      username: auth.username!,
    });
    return NextResponse.json({ success: true, ...resultado });
  } catch (error) {
    console.error('[romaneios/cancelar] executar', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Erro ao cancelar o romaneio.' },
      { status: 500 }
    );
  }
}
