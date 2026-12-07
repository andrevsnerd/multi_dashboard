import { NextResponse } from "next/server";

import { fetchPerfilRedePresentation } from "@/lib/repositories/perfilRedePresentation";

// 24 meses × função canônica de venda (≈1,5 s/mês, 3 em paralelo) ≈ 15–30 s.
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
    return NextResponse.json({ error: "Perfil da Rede disponível apenas para a Scarf Me." }, { status: 400 });
  }
  if (!body.range?.start || !body.range?.end) {
    return NextResponse.json({ error: "Informe o período (início e fim)." }, { status: 400 });
  }

  try {
    const data = await fetchPerfilRedePresentation({
      company: body.company,
      range: { start: body.range.start, end: body.range.end },
    });
    return NextResponse.json({ data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Erro ao gerar o Perfil da Rede", error);
    const message = error instanceof Error && /Período inválido/.test(error.message) ? error.message : "Erro ao gerar a apresentação.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
