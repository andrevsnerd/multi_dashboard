import { NextResponse } from 'next/server';

import { carregarColisoesCor } from '@/lib/server/cor-colisoes';

/**
 * GET /api/cores/colisoes → { colisoes: ["28.14.15|1", ...] }
 *
 * Produtos com '06' e '6' cadastrados como cores DIFERENTES. As telas usam a
 * lista para não juntar essas cores (regra em lib/utils/cor-chave.ts).
 */
export async function GET() {
  const colisoes = await carregarColisoesCor();
  return NextResponse.json(
    { colisoes: [...colisoes] },
    { headers: { 'Cache-Control': 'private, max-age=300' } }
  );
}
