/**
 * Pacote mensal de coleções (ScarfMe): os decks "Relatório Completo de Coleção"
 * que o dono envia todo mês, um PDF por coleção. A ordem é a dos arquivos.
 *
 * `slug` é o nome do arquivo (`<slug>-<mês>.pdf`, ex.: isa-outubro.pdf).
 * `destaque` liga o slide extra de conjunto com esse termo (mesma regra do campo
 * "Produtos com o nome" da página) — a Isabela Capeto sai sempre com os Dracena.
 *
 * `COLECOES_ROYALTY` é a lista completa das collabs de royalties (Perfil da Rede e
 * reajuste de preço usam ela). O pacote mensal é essa lista menos as marcadas com
 * `exportMensal: false` — collab que paga royalty mas não sai no pacote de PDFs.
 */
export interface ExportMensalColecao {
  slug: string;
  code: string;
  destaque?: string;
  /** false = é collab royalty, mas fica fora do pacote mensal de PDFs. */
  exportMensal?: boolean;
}

export const COLECOES_ROYALTY: ExportMensalColecao[] = [
  { slug: "andre-vasco", code: "V1", exportMensal: false },
  { slug: "astrid", code: "X15" },
  { slug: "aurora", code: "Z8" },
  { slug: "caiman", code: "V9" },
  { slug: "cerrado", code: "T4" },
  { slug: "chemise", code: "X8" },
  { slug: "consuelo", code: "Z2" },
  { slug: "dri-conti", code: "Z4" },
  { slug: "entretons", code: "V6" },
  { slug: "fabio", code: "Z7" },
  { slug: "galisteu-carnaval", code: "U5" },
  { slug: "galisteu-copa", code: "Y3" },
  { slug: "galisteu-desert", code: "Y5" },
  { slug: "galisteu-race", code: "X4" },
  { slug: "galisteu-western", code: "Z5" },
  { slug: "galisteu", code: "T6" },
  { slug: "gringa", code: "K1" },
  { slug: "isa", code: "X7", destaque: "Dracena" },
  { slug: "jd-surreal", code: "U6" },
  { slug: "ju-helcer", code: "X2" },
  { slug: "paula-lima", code: "U4" },
  { slug: "portinari", code: "X10" },
  { slug: "suelen", code: "Y7" },
  { slug: "tarsila", code: "U7" },
  { slug: "toy", code: "Q6" },
  { slug: "waura", code: "S9" },
];

export const EXPORT_MENSAL_COLECOES: ExportMensalColecao[] = COLECOES_ROYALTY.filter(
  (c) => c.exportMensal !== false
);

const MESES = [
  "janeiro",
  "fevereiro",
  "marco",
  "abril",
  "maio",
  "junho",
  "julho",
  "agosto",
  "setembro",
  "outubro",
  "novembro",
  "dezembro",
];

/**
 * Sufixo do arquivo a partir do período (AAAA-MM-DD): mês único → "outubro";
 * meses diferentes → "setembro-outubro"; anos diferentes levam o ano em cada ponta.
 */
export function exportMensalPeriodoSlug(start: string, end: string): string {
  const [ys, ms] = start.split("-").map(Number);
  const [ye, me] = end.split("-").map(Number);
  const mes = (m: number) => MESES[m - 1] ?? String(m);
  if (ys === ye && ms === me) return mes(ms);
  if (ys === ye) return `${mes(ms)}-${mes(me)}`;
  return `${mes(ms)}-${ys}-${mes(me)}-${ye}`;
}

export function exportMensalFileName(slug: string, start: string, end: string): string {
  return `${slug}-${exportMensalPeriodoSlug(start, end)}.pdf`;
}
