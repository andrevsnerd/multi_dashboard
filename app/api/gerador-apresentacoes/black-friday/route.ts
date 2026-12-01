import { NextResponse } from "next/server";

import { fetchBlackDescontoPresentation } from "@/lib/repositories/blackFridayDescontoPresentation";

// Venda por janela de desconto + estoque remontado + pedidos do Shopify: pode levar ~1 min.
export const maxDuration = 300;

type RequestBody = {
  company?: string;
  range?: { start?: string; end?: string };
};

export async function POST(request: Request) {
  let body: RequestBody;
  try {
    body = (await request.json()) as RequestBody;
  } catch {
    return NextResponse.json({ error: "Body JSON inválido." }, { status: 400 });
  }

  if (body.company !== "scarfme") {
    return NextResponse.json(
      { error: "Black Friday · Top com desconto disponível apenas para a ScarfMe." },
      { status: 400 }
    );
  }
  const start = body.range?.start ?? "";
  const end = body.range?.end ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) {
    return NextResponse.json({ error: "Informe o período (início e fim)." }, { status: 400 });
  }

  try {
    const data = await fetchBlackDescontoPresentation({ company: body.company, range: { start, end } });
    return NextResponse.json({ data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Erro ao gerar apresentação Black Friday", error);
    return NextResponse.json({ error: "Erro ao gerar a apresentação." }, { status: 500 });
  }
}
