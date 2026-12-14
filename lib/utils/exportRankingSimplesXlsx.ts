import type { ReportRow, ReportSummaryMetric } from "@/lib/reports/types";
import { RANKING_CANAL_FIELD } from "@/lib/reports/ranking-vendedores";
import { buildReportFilename } from "@/lib/utils/reportFilename";
import { downloadXlsxWorkbook } from "@/lib/utils/exportRelatorioXlsx";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ExcelJSSheet = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ExcelJSCell = any;

// ── Paleta do layout "simples" ──
const FONT = "Arial";
const ACC = "FF4F46E5";
const DARK = "FF1F2937";
const SOFT = "FFEEF2FF";
const GRID = "FFE5E7EB";
const MUTED = "FF6B7280";
const TEXT = "FF111827";
const ZEBRA = "FFF9FAFB";
const WHITE = "FFFFFFFF";
const MEDAL: Record<number, { fill: string; icon: string }> = {
  1: { fill: "FFFDE68A", icon: "🥇" },
  2: { fill: "FFE5E7EB", icon: "🥈" },
  3: { fill: "FFFED7AA", icon: "🥉" },
};

const FMT_BRL = 'R$ #,##0.00;-R$ #,##0.00;"-"';
const FMT_INT = '#,##0;-#,##0;"-"';
const FMT_PCT = '0.0%;-0.0%;"-"';
/** Tamanho máximo da barra (em blocos) do maior valor. */
const BARRA = 15;

const solid = (argb: string) => ({ type: "pattern" as const, pattern: "solid" as const, fgColor: { argb } });
const BOTTOM = { bottom: { style: "thin" as const, color: { argb: GRID } } };

const num = (v: ReportRow[string]): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const fmtDate = (d: Date) =>
  d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" });
/** "MORUMBI 1" → "Morumbi 1"; "THAÍS LIMA" → "Thaís Lima". */
const titleCase = (s: string) =>
  s
    .trim()
    .toLocaleLowerCase("pt-BR")
    .replace(/(^|[\s/(-])(\p{L})/gu, (_, sep: string, ch: string) => sep + ch.toLocaleUpperCase("pt-BR"));

function writeTitle(ws: ExcelJSSheet, ncols: number, title: string, sub: string) {
  ws.mergeCells(1, 1, 1, ncols);
  const t = ws.getCell(1, 1);
  t.value = title;
  t.font = { name: FONT, bold: true, size: 16, color: { argb: WHITE } };
  t.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  t.fill = solid(ACC);
  ws.getRow(1).height = 34;
  ws.mergeCells(2, 1, 2, ncols);
  const s = ws.getCell(2, 1);
  s.value = sub;
  s.font = { name: FONT, size: 10, italic: true, color: { argb: MUTED } };
  s.alignment = { horizontal: "left", indent: 1, wrapText: true };
  ws.getRow(2).height = 28;
}

function writeHeader(ws: ExcelJSSheet, row: number, labels: string[]) {
  labels.forEach((label, i) => {
    const c = ws.getCell(row, i + 1);
    c.value = label;
    c.font = { name: FONT, bold: true, size: 10, color: { argb: WHITE } };
    c.fill = solid(DARK);
    c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
  });
  ws.getRow(row).height = 26;
}

interface BodyOpts {
  fmt?: string;
  bold?: boolean;
  italic?: boolean;
  align?: "left" | "center" | "right";
  color?: string;
  fill?: string | null;
  size?: number;
}
function body(cell: ExcelJSCell, value: unknown, o: BodyOpts = {}) {
  cell.value = value;
  cell.font = { name: FONT, size: o.size ?? 10, bold: !!o.bold, italic: !!o.italic, color: { argb: o.color ?? TEXT } };
  if (o.fmt) cell.numFmt = o.fmt;
  cell.alignment = { vertical: "middle", ...(o.align ? { horizontal: o.align } : {}) };
  cell.border = BOTTOM;
  if (o.fill) cell.fill = solid(o.fill);
}

function writeTotal(ws: ExcelJSSheet, row: number, values: Array<{ v: unknown; fmt?: string; center?: boolean }>) {
  values.forEach((x, i) => {
    const c = ws.getCell(row, i + 1);
    c.value = x.v;
    c.font = { name: FONT, bold: true, size: 10, color: { argb: WHITE } };
    c.fill = solid(DARK);
    if (x.fmt) c.numFmt = x.fmt;
    c.alignment = { vertical: "middle", ...(x.center ? { horizontal: "center" } : {}) };
  });
  ws.getRow(row).height = 22;
}

const f = (formula: string) => ({ formula });
const barra = (col: string, row: number, first: number, last: number) =>
  f(`REPT("█",ROUND(MAX(0,${col}${row})/MAX(1,MAX(${col}$${first}:${col}$${last}))*${BARRA},0))`);

/**
 * Export "simples" do Ranking de vendedores (preset `exportRankingSimples`): o mesmo
 * relatório que a consulta gera, em 3 abas enxutas.
 *
 * - **Ranking:** cartões (peças, faturamento, preço médio, vendedores), pódio em
 *   ouro/prata/bronze, % das peças e barra. Vendedor com saldo ≤ 0 (só troca/devolução
 *   no período) fica cinza no fim, sem posição; o e-commerce também, por não ser vendedor.
 *   Ambos entram no TOTAL, que bate com a venda líquida.
 * - **Por loja:** totais somados item a item (sideTable `lojas`).
 * - **Por produto:** cada produto filtrado com quem mais vendeu (sideTable `produtos`).
 *
 * Fixo: as colunas do preset não mudam o layout. Faturamento = regra com trocas do fetcher.
 */
export async function exportRankingSimplesXlsx(
  rows: ReportRow[],
  options: {
    companyKey: string;
    companyName?: string;
    range: { startDate: Date; endDate: Date };
    filialLabel?: string | null;
    summary?: ReportSummaryMetric[];
    produtos: ReportRow[];
    lojas: ReportRow[];
    /** Descrição legível dos filtros usados (ex.: 'Busca: "infinity"', "Grupo: CAPAS"). */
    filtros: string[];
    /** Termo/produto/grupo que dá nome ao relatório e ao arquivo. */
    fileHint?: string | null;
  }
): Promise<void> {
  if (rows.length === 0) {
    alert("Não há dados para exportar");
    return;
  }

  const excelJsMod = await import("exceljs");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ExcelJS = (excelJsMod as any).default ?? excelJsMod;
  const wb = new ExcelJS.Workbook();

  const filialTxt =
    options.filialLabel && options.filialLabel !== "todas-filiais" ? options.filialLabel : "todas as lojas";
  const periodoTxt = `${fmtDate(options.range.startDate)} a ${fmtDate(options.range.endDate)}`;
  const filtroTxt = options.filtros.length > 0 ? options.filtros.join(" · ") : "todos os produtos";
  const sub = [options.companyName, filialTxt, periodoTxt, filtroTxt, "venda líquida com trocas"]
    .filter(Boolean)
    .join(" · ");
  const hint = options.fileHint?.trim() ? titleCase(options.fileHint) : null;
  const tituloBase = hint ? `Ranking de vendas · ${hint}` : "Ranking de vendas";

  // Ordem fixa: ranqueados (saldo > 0) → saldo ≤ 0 → e-commerce.
  const isEcom = (r: ReportRow) => r[RANKING_CANAL_FIELD] === "ECOMMERCE";
  const vendedores = rows.filter((r) => !isEcom(r));
  const ranqueados = vendedores
    .filter((r) => num(r.QTDE) > 0)
    .sort((a, b) => num(b.QTDE) - num(a.QTDE) || num(b.FATURAMENTO) - num(a.FATURAMENTO));
  const ajustes = vendedores
    .filter((r) => num(r.QTDE) <= 0)
    .sort((a, b) => num(b.FATURAMENTO) - num(a.FATURAMENTO));
  const ecom = rows.filter(isEcom);

  // ════════════════════════ Aba 1: Ranking ════════════════════════
  const ws = wb.addWorksheet("Ranking", {
    views: [{ showGridLines: false, state: "frozen", ySplit: 8 }],
    pageSetup: { orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  ws.columns = [8, 30, 18, 9, 11, 15, 13, 22].map((width) => ({ width }));
  const NC = 8;
  writeTitle(ws, NC, tituloBase, sub);

  const first = 9;
  const lastVend = first + ranqueados.length + ajustes.length - 1; // fim dos vendedores
  const last = lastVend + ecom.length;
  const tot = last + 1;

  // Cartões
  const kpis: Array<[string, string, string, number]> = [
    ["Peças vendidas", `D${tot}`, FMT_INT, 1],
    ["Faturamento", `F${tot}`, FMT_BRL, 3],
    ["Preço médio", `IFERROR(F${tot}/D${tot},0)`, FMT_BRL, 5],
    ["Vendedores", `COUNTIF(D${first}:D${lastVend},">0")`, FMT_INT, 7],
  ];
  for (const [label, formula, fmt, col] of kpis) {
    ws.mergeCells(4, col, 4, col + 1);
    ws.mergeCells(5, col, 5, col + 1);
    const a = ws.getCell(4, col);
    a.value = label;
    a.font = { name: FONT, size: 9, bold: true, color: { argb: MUTED } };
    const b = ws.getCell(5, col);
    b.value = f(formula);
    b.numFmt = fmt;
    b.font = { name: FONT, size: 16, bold: true, color: { argb: ACC } };
    for (const rr of [4, 5]) {
      for (const cc of [col, col + 1]) {
        const c = ws.getCell(rr, cc);
        c.fill = solid(SOFT);
        c.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
      }
    }
  }
  ws.getRow(5).height = 28;

  writeHeader(ws, 8, ["#", "Vendedor", "Loja", "Peças", "% das peças", "Faturamento", "Preço médio", ""]);

  let r = first;
  ranqueados.forEach((x, i) => {
    const pos = i + 1;
    const medal = MEDAL[pos];
    const fill = medal ? medal.fill : pos % 2 === 0 ? ZEBRA : null;
    const bold = !!medal;
    body(ws.getCell(r, 1), medal ? `${medal.icon} ${pos}` : pos, { align: "center", bold, fill });
    body(ws.getCell(r, 2), titleCase(String(x.VENDEDOR ?? "")), { bold, fill });
    body(ws.getCell(r, 3), titleCase(String(x.FILIAL ?? "")), { color: MUTED, fill });
    body(ws.getCell(r, 4), num(x.QTDE), { fmt: FMT_INT, bold: true, align: "center", fill });
    body(ws.getCell(r, 5), f(`IFERROR(D${r}/D$${tot},0)`), { fmt: FMT_PCT, align: "center", fill });
    body(ws.getCell(r, 6), num(x.FATURAMENTO), { fmt: FMT_BRL, fill });
    body(ws.getCell(r, 7), f(`IFERROR(F${r}/D${r},0)`), { fmt: FMT_BRL, fill });
    body(ws.getCell(r, 8), barra("D", r, first, last), { color: ACC, fill });
    r += 1;
  });
  const cinza = (x: ReportRow, obs: string, nome: string) => {
    body(ws.getCell(r, 1), "—", { align: "center", color: MUTED });
    body(ws.getCell(r, 2), nome, { italic: true, color: MUTED });
    body(ws.getCell(r, 3), titleCase(String(x.FILIAL ?? "")), { color: MUTED });
    body(ws.getCell(r, 4), num(x.QTDE), { fmt: FMT_INT, align: "center", color: MUTED });
    body(ws.getCell(r, 5), f(`IFERROR(D${r}/D$${tot},0)`), { fmt: FMT_PCT, align: "center", color: MUTED });
    body(ws.getCell(r, 6), num(x.FATURAMENTO), { fmt: FMT_BRL, color: MUTED });
    body(ws.getCell(r, 7), num(x.QTDE) > 0 ? f(`IFERROR(F${r}/D${r},0)`) : null, { fmt: FMT_BRL, color: MUTED });
    body(ws.getCell(r, 8), obs, { italic: true, color: MUTED, size: 9 });
    r += 1;
  };
  for (const x of ajustes) {
    const obs = num(x.QTDE) === 0 ? "troca sem peça (só ajuste de ticket)" : "devolução de peça vendida antes";
    cinza(x, obs, titleCase(String(x.VENDEDOR ?? "")));
  }
  for (const x of ecom) cinza(x, "site (sem vendedor)", "E-commerce");

  writeTotal(ws, tot, [
    { v: "" },
    { v: "TOTAL" },
    { v: "" },
    { v: f(`SUM(D${first}:D${last})`), fmt: FMT_INT, center: true },
    { v: f(`SUM(E${first}:E${last})`), fmt: FMT_PCT, center: true },
    { v: f(`SUM(F${first}:F${last})`), fmt: FMT_BRL },
    { v: f(`IFERROR(F${tot}/D${tot},0)`), fmt: FMT_BRL },
    { v: "" },
  ]);

  ws.mergeCells(tot + 2, 1, tot + 3, NC);
  const nota = ws.getCell(tot + 2, 1);
  nota.value =
    "Faturamento = venda líquida da regra validada do sistema (preço líquido − desconto − trocas), " +
    "o mesmo número do Gerador de Relatórios › Ranking de vendedores. Linhas cinzas sem posição são " +
    "trocas/devoluções lançadas no período" +
    (ecom.length > 0 ? " e o e-commerce (sem vendedor)" : "") +
    "; entram no TOTAL.";
  nota.font = { name: FONT, size: 8, italic: true, color: { argb: MUTED } };
  nota.alignment = { wrapText: true, vertical: "top" };

  // ════════════════════════ Aba 2: Por loja ════════════════════════
  const wl = wb.addWorksheet("Por loja", {
    views: [{ showGridLines: false, state: "frozen", ySplit: 4 }],
    pageSetup: { orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  wl.columns = [8, 22, 9, 11, 15, 13, 11, 22].map((width) => ({ width }));
  writeTitle(wl, 8, `${tituloBase} · por loja`, sub);
  writeHeader(wl, 4, ["#", "Loja", "Peças", "% das peças", "Faturamento", "Preço médio", "Vendedores", ""]);
  const lojas = options.lojas ?? [];
  const l0 = 5;
  const ll = l0 + Math.max(lojas.length, 1) - 1;
  const lt = ll + 1;
  let pos = 0;
  lojas.forEach((x, i) => {
    const row = l0 + i;
    const ecomRow = isEcom(x);
    if (!ecomRow) pos += 1;
    const medal = !ecomRow ? MEDAL[pos] : undefined;
    const fill = medal ? medal.fill : ecomRow ? null : pos % 2 === 0 ? ZEBRA : null;
    const color = ecomRow ? MUTED : TEXT;
    body(wl.getCell(row, 1), ecomRow ? "—" : medal ? `${medal.icon} ${pos}` : pos, {
      align: "center",
      bold: !!medal,
      fill,
      color,
    });
    body(wl.getCell(row, 2), ecomRow ? "E-commerce" : titleCase(String(x.FILIAL ?? "")), { bold: !!medal, fill, color });
    body(wl.getCell(row, 3), num(x.QTDE), { fmt: FMT_INT, bold: true, align: "center", fill, color });
    body(wl.getCell(row, 4), f(`IFERROR(C${row}/C$${lt},0)`), { fmt: FMT_PCT, align: "center", fill, color });
    body(wl.getCell(row, 5), num(x.FATURAMENTO), { fmt: FMT_BRL, fill, color });
    body(wl.getCell(row, 6), f(`IFERROR(E${row}/C${row},0)`), { fmt: FMT_BRL, fill, color });
    body(wl.getCell(row, 7), x.VENDEDORES == null ? null : num(x.VENDEDORES), {
      fmt: FMT_INT,
      align: "center",
      fill,
      color,
    });
    body(wl.getCell(row, 8), barra("C", row, l0, ll), { color: ACC, fill });
  });
  writeTotal(wl, lt, [
    { v: "" },
    { v: "TOTAL" },
    { v: f(`SUM(C${l0}:C${ll})`), fmt: FMT_INT, center: true },
    { v: f(`SUM(D${l0}:D${ll})`), fmt: FMT_PCT, center: true },
    { v: f(`SUM(E${l0}:E${ll})`), fmt: FMT_BRL },
    { v: f(`IFERROR(E${lt}/C${lt},0)`), fmt: FMT_BRL },
    { v: "" },
    { v: "" },
  ]);
  if (lojas.some((x) => !isEcom(x) && num(x.VENDEDORES) > 0)) {
    wl.mergeCells(lt + 2, 1, lt + 2, 8);
    const n = wl.getCell(lt + 2, 1);
    n.value = "Somado item a item: vendedor que vendeu em mais de uma loja conta em cada uma delas.";
    n.font = { name: FONT, size: 8, italic: true, color: { argb: MUTED } };
  }

  // ════════════════════════ Aba 3: Por produto ════════════════════════
  const wp = wb.addWorksheet("Por produto", {
    views: [{ showGridLines: false, state: "frozen", ySplit: 4 }],
    pageSetup: { orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  wp.columns = [6, 13, 42, 9, 11, 15, 26, 12].map((width) => ({ width }));
  writeTitle(wp, 8, `${tituloBase} · por produto`, sub);
  writeHeader(wp, 4, ["#", "Código", "Produto", "Peças", "% das peças", "Faturamento", "Quem mais vendeu", "Peças dele(a)"]);
  const produtos = options.produtos ?? [];
  const p0 = 5;
  const pl = p0 + Math.max(produtos.length, 1) - 1;
  const pt = pl + 1;
  produtos.forEach((p, i) => {
    const row = p0 + i;
    const fill = (i + 1) % 2 === 0 ? ZEBRA : null;
    body(wp.getCell(row, 1), i + 1, { align: "center", fill });
    body(wp.getCell(row, 2), String(p.PRODUTO ?? ""), { color: MUTED, fill });
    body(wp.getCell(row, 3), String(p.DESCRICAO ?? "").trim(), { fill });
    body(wp.getCell(row, 4), num(p.QTDE), { fmt: FMT_INT, bold: true, align: "center", fill });
    body(wp.getCell(row, 5), f(`IFERROR(D${row}/D$${pt},0)`), { fmt: FMT_PCT, align: "center", fill });
    body(wp.getCell(row, 6), num(p.FATURAMENTO), { fmt: FMT_BRL, fill });
    body(wp.getCell(row, 7), p.DESTAQUE ? titleCase(String(p.DESTAQUE)) : "—", { fill });
    body(wp.getCell(row, 8), p.DESTAQUE_QTDE == null ? null : num(p.DESTAQUE_QTDE), {
      fmt: FMT_INT,
      align: "center",
      fill,
    });
  });
  writeTotal(wp, pt, [
    { v: "" },
    { v: "" },
    { v: "TOTAL" },
    { v: f(`SUM(D${p0}:D${pl})`), fmt: FMT_INT, center: true },
    { v: f(`SUM(E${p0}:E${pl})`), fmt: FMT_PCT, center: true },
    { v: f(`SUM(F${p0}:F${pl})`), fmt: FMT_BRL },
    { v: "" },
    { v: "" },
  ]);

  await downloadXlsxWorkbook(
    wb,
    buildReportFilename({
      base: "ranking-simples",
      hint: options.fileHint ?? null,
      companyKey: options.companyKey,
      filialLabel: options.filialLabel,
      range: options.range,
    })
  );
}
