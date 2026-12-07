import type { ReportRow } from "@/lib/reports/types";
import { CMV_TIPO_FIELD, type CmvLinhaTipo } from "@/lib/reports/cmv";
import { buildReportFilename } from "@/lib/utils/reportFilename";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Cell = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sheet = any;

/**
 * Export da análise "CMV": o MESMO layout do relatório de CMV entregue ao dono em 01/12/2026
 * (aba "CMV" com Lojas → Subtotal → E-commerce → Subtotal → TOTAL REDE, fórmulas vivas nos
 * subtotais e derivados, notas de cálculo; aba "Shopify por item" quando houver).
 * A ordem/colunas são fixas — independem do preset da tela.
 */

const MESES = [
  "Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
  "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro",
];

const BRL = '"R$" #,##0.00';
const INT = "#,##0";
const PCT = "0.0%";
const MK = '0.00"x"';

function fmtDate(d: Date): string {
  return d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function brl(n: number): string {
  return n.toLocaleString("pt-BR", { style: "currency", currency: "BRL", minimumFractionDigits: 2 });
}

/** "Novembro/2026" (mês cheio), "01/12/2026" (um dia) ou "01/11/2026 a 15/11/2026". */
function periodoTitulo(start: Date, end: Date): string {
  const mesmoDia = start.toDateString() === end.toDateString();
  if (mesmoDia) return fmtDate(start);
  const ultimoDoMes = new Date(end.getFullYear(), end.getMonth() + 1, 0).getDate();
  if (
    start.getDate() === 1 &&
    start.getMonth() === end.getMonth() &&
    start.getFullYear() === end.getFullYear() &&
    end.getDate() === ultimoDoMes
  ) {
    return `${MESES[start.getMonth()]}/${start.getFullYear()}`;
  }
  return `${fmtDate(start)} a ${fmtDate(end)}`;
}

export async function exportCmvXlsx(
  rows: ReportRow[],
  options: {
    companyKey: string;
    companyName: string;
    range: { startDate: Date; endDate: Date };
    filialLabel?: string | null;
    filtros: string[];
    itens: ReportRow[];
    info: ReportRow | null;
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
  wb.calcProperties = { fullCalcOnLoad: true };

  const scarf = options.companyKey === "scarfme";
  const COR = scarf ? "FFC2185B" : "FF1F2937";
  const COR_CL = scarf ? "FFFCE4EC" : "FFEEF0F3";
  const AMAR = "FFFFF8E1";
  const CINZA = "FF595959";
  const empresa = (options.companyName || options.companyKey).toUpperCase();
  const info = options.info ?? {};
  const fonteEcom = String(info.fonteEcom ?? "nenhum");
  const filtroProduto = Number(info.filtroProduto ?? 0) === 1;

  const tipoDe = (r: ReportRow) => String(r[CMV_TIPO_FIELD] ?? "") as CmvLinhaTipo;
  const lojas = rows.filter((r) => tipoDe(r) === "loja").sort((a, b) => Number(b.RECEITA ?? 0) - Number(a.RECEITA ?? 0));
  const ordemEcom: CmvLinhaTipo[] = ["ecom_vinculado", "ecom_estimado", "ecom_ajuste", "ecom_frete", "ecom_nf"];
  const ecom = ordemEcom.flatMap((t) => rows.filter((r) => tipoDe(r) === t));

  // ── Aba CMV ──
  const ws: Sheet = wb.addWorksheet("CMV", { views: [{ state: "frozen", ySplit: 4, showGridLines: false }] });
  [44, 18, 10, 18, 12, 18, 12, 12].forEach((w, i) => (ws.getColumn(i + 1).width = w));

  const titulo = ws.getCell("A1");
  titulo.value = `${empresa} — CMV de ${periodoTitulo(options.range.startDate, options.range.endDate)}`;
  titulo.font = { bold: true, size: 16, color: { argb: COR } };
  const canais =
    lojas.length > 0 && ecom.length > 0
      ? fonteEcom === "shopify"
        ? "Lojas (Linx) + E-commerce (Shopify)"
        : "Lojas + E-commerce"
      : lojas.length > 0
        ? "Lojas"
        : "E-commerce";
  const sub = [
    `Período ${fmtDate(options.range.startDate)} a ${fmtDate(options.range.endDate)}`,
    canais,
    `Filial: ${options.filialLabel ?? "Todas"}`,
    ...(options.filtros.length > 0 ? [`Filtro: ${options.filtros.join(" · ")}`] : []),
    "valores em R$",
  ].join(" · ");
  ws.getCell("A2").value = sub;
  ws.getCell("A2").font = { size: 10, italic: true, color: { argb: CINZA } };

  const headers = ["Filial", "Receita líquida", "Peças", "CMV", "CMV %", "Margem bruta", "Margem %", "Markup"];
  const H = 4;
  headers.forEach((t, i) => {
    const c: Cell = ws.getCell(H, i + 1);
    c.value = t;
    c.font = { bold: true, color: { argb: "FFFFFFFF" } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COR } };
    c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
  });
  ws.getRow(H).height = 22;

  const borda = { bottom: { style: "thin", color: { argb: "FFE0E0E0" } } };
  const derivadas = (r: number) => {
    ws.getCell(`E${r}`).value = { formula: `IF(B${r}=0,0,D${r}/B${r})` };
    ws.getCell(`F${r}`).value = { formula: `B${r}-D${r}` };
    ws.getCell(`G${r}`).value = { formula: `IF(B${r}=0,0,F${r}/B${r})` };
    ws.getCell(`H${r}`).value = { formula: `IF(D${r}=0,0,B${r}/D${r})` };
    const fmts = [BRL, INT, BRL, PCT, BRL, PCT, MK];
    "BCDEFGH".split("").forEach((col, i) => (ws.getCell(`${col}${r}`).numFmt = fmts[i]));
  };
  const estilo = (r: number, kind?: "sub" | "tot" | "est") => {
    for (let c = 1; c <= 8; c += 1) {
      const cell: Cell = ws.getCell(r, c);
      cell.border = borda;
      if (c > 1) cell.alignment = { horizontal: "right" };
      if (kind === "sub") {
        cell.font = { bold: true };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COR_CL } };
      }
      if (kind === "tot") {
        cell.font = { bold: true, size: 12, color: { argb: "FFFFFFFF" } };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COR } };
      }
      if (kind === "est") {
        cell.font = { italic: true };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: AMAR } };
      }
    }
    ws.getRow(r).height = kind === "tot" ? 24 : kind === "sub" ? 20 : 18;
  };
  const valores = (r: number, row: ReportRow) => {
    ws.getCell(`A${r}`).value = String(row.FILIAL ?? "");
    ws.getCell(`B${r}`).value = Number(row.RECEITA ?? 0);
    ws.getCell(`C${r}`).value = row.PECAS == null || row.PECAS === "" ? null : Number(row.PECAS);
    ws.getCell(`D${r}`).value = Number(row.CMV ?? 0);
  };
  const secao = (r: number, texto: string) => {
    ws.getCell(`A${r}`).value = texto;
    ws.getCell(`A${r}`).font = { bold: true, size: 10, color: { argb: COR } };
  };
  const subtotal = (r: number, texto: string, a: number, b: number) => {
    ws.getCell(`A${r}`).value = texto;
    for (const col of ["B", "C", "D"]) ws.getCell(`${col}${r}`).value = { formula: `SUM(${col}${a}:${col}${b})` };
    derivadas(r);
    estilo(r, "sub");
  };

  let r = H + 1;
  const subtotais: number[] = [];
  let rLojasSub: number | null = null;
  let rEcomSub: number | null = null;
  if (lojas.length > 0) {
    secao(r, "LOJAS FÍSICAS (Linx)");
    r += 1;
    const a = r;
    for (const row of lojas) {
      valores(r, row);
      derivadas(r);
      estilo(r);
      r += 1;
    }
    subtotal(r, "Subtotal Lojas", a, r - 1);
    subtotais.push(r);
    rLojasSub = r;
    r += 2;
  }
  if (ecom.length > 0) {
    secao(r, fonteEcom === "shopify" ? "E-COMMERCE (Shopify)" : "E-COMMERCE");
    r += 1;
    const a = r;
    let rVinc: number | null = null;
    for (const row of ecom) {
      const tipo = tipoDe(row);
      valores(r, row);
      if (tipo === "ecom_vinculado") rVinc = r;
      // Estimado: mesmo CMV % dos vinculados, em fórmula viva (igual à planilha original).
      if (tipo === "ecom_estimado" && rVinc != null) {
        ws.getCell(`A${r}`).value = "Shopify — itens sem vínculo (CMV estimado*)";
        ws.getCell(`D${r}`).value = { formula: `ROUND(B${r}*E${rVinc},2)` };
      }
      derivadas(r);
      estilo(r, tipo === "ecom_estimado" ? "est" : undefined);
      r += 1;
    }
    const rotulo =
      fonteEcom === "shopify" && !filtroProduto ? "Subtotal E-commerce (= Vendas totais do Shopify)" : "Subtotal E-commerce";
    subtotal(r, rotulo, a, r - 1);
    subtotais.push(r);
    rEcomSub = r;
    r += 2;
  }

  ws.getCell(`A${r}`).value = options.filialLabel ? `TOTAL ${String(options.filialLabel).toUpperCase()}` : `TOTAL REDE ${empresa}`;
  for (const col of ["B", "C", "D"]) {
    ws.getCell(`${col}${r}`).value = { formula: subtotais.map((s) => `${col}${s}`).join("+") || "0" };
  }
  derivadas(r);
  estilo(r, "tot");
  r += 2;

  // Filial E-COMMERCE do Linx (já faturado): referência ao lado do Shopify, FORA do total
  // acima (são os mesmos pedidos). Mostra a diferença e o total da rede pela visão Linx.
  const ref = rows.find((x) => tipoDe(x) === "ecom_linx_ref");
  if (ref) {
    secao(r, "E-COMMERCE NO LINX (já faturado) — referência, fora do total acima");
    r += 1;
    const rRef = r;
    valores(r, ref);
    ws.getCell(`A${r}`).value = "E-COMMERCE — notas faturadas no Linx";
    derivadas(r);
    estilo(r);
    r += 1;
    if (rEcomSub != null) {
      ws.getCell(`A${r}`).value = "Diferença Shopify − Linx (ainda não faturado, frete, datas)";
      for (const col of ["B", "C", "D"]) ws.getCell(`${col}${r}`).value = { formula: `${col}${rEcomSub}-${col}${rRef}` };
      derivadas(r);
      estilo(r, "est");
      r += 1;
    }
    ws.getCell(`A${r}`).value = `TOTAL REDE ${empresa} com e-commerce do Linx`;
    for (const col of ["B", "C", "D"]) {
      ws.getCell(`${col}${r}`).value = { formula: rLojasSub != null ? `${col}${rLojasSub}+${col}${rRef}` : `${col}${rRef}` };
    }
    derivadas(r);
    estilo(r, "sub");
    r += 2;
  }

  const notas: string[] = ["Como foi calculado:"];
  if (lojas.length > 0) {
    notas.push(
      '• Lojas: receita pela regra oficial de venda "com trocas" do Linx; CMV = qtde × custo gravado na venda, com as trocas/devoluções abatendo o CMV.'
    );
  }
  if (fonteEcom === "shopify") {
    const ns = Number(info.netSales ?? 0);
    const fr = Number(info.frete ?? 0);
    const ts = Number(info.totalSales ?? 0);
    notas.push(
      filtroProduto
        ? "• E-commerce: venda líquida do Shopify só dos produtos que passam no filtro (frete, ajustes e variantes sem vínculo ficam de fora com filtro de produto)."
        : `• E-commerce = "Vendas totais" do Shopify no período: ${brl(ts)} = venda líquida dos produtos ${brl(ns)} + frete cobrado ${brl(fr)}. O frete entra com CMV zero (não é mercadoria).`
    );
    notas.push(
      "• CMV do Shopify = peças líquidas vendidas por variante × custo atual do produto/cor no Linx, pelo vínculo Shopify→Linx do sistema (kits somam o custo dos componentes; variante sem vínculo usa o SKU)."
    );
    if (ecom.some((x) => tipoDe(x) === "ecom_estimado")) {
      notas.push("• *Itens sem vínculo nem SKU conhecido: CMV estimado com o mesmo CMV % dos itens vinculados (linhas em amarelo).");
    }
    if (ecom.some((x) => tipoDe(x) === "ecom_ajuste")) {
      notas.push("• Ajuste sem produto = estorno/edição lançado pelo Shopify sem item: mexe na receita e não tem custo.");
    }
    if (ref) {
      notas.push(
        "• E-commerce no Linx = notas já faturadas (100.02/100.022) da filial E-COMMERCE, com o CMV exato pelo custo da NF. Fica fora do total principal porque são os mesmos pedidos do Shopify; o último total mostra a rede pela visão Linx."
      );
    }
    notas.push('• Lista item a item na aba "Shopify por item".');
  } else if (fonteEcom === "linx") {
    notas.push(
      `• E-commerce pelas notas fiscais do Linx (100.02/100.022), CMV pelo custo da NF — o Shopify não respondeu${info.shopifyErro ? ` (${String(info.shopifyErro).slice(0, 120)})` : ""}.`
    );
  } else if (fonteEcom === "nerd-matriz") {
    notas.push("• E-commerce = notas de venda de e-commerce (100.02/100.022) emitidas pela Matriz; CMV pelo custo da NF.");
  }
  if (options.filtros.length > 0) notas.push(`• Filtros aplicados: ${options.filtros.join(" · ")}.`);
  notas.forEach((t, i) => {
    const c: Cell = ws.getCell(`A${r + i}`);
    c.value = t;
    c.font = { size: 9, color: { argb: CINZA }, bold: i === 0 };
  });
  ws.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };

  // ── Aba Shopify por item ──
  if (options.itens.length > 0) {
    const w2: Sheet = wb.addWorksheet("Shopify por item", { views: [{ state: "frozen", ySplit: 1, showGridLines: false }] });
    const cols = [
      ["Produto (Shopify)", 46], ["Variante", 30], ["Código Linx", 14], ["Cor Linx", 10], ["Descrição Linx", 38],
      ["Peças", 8], ["Venda líquida", 15], ["Custo unit. Linx", 14], ["CMV", 14], ["CMV %", 9], ["Situação", 34],
    ] as const;
    cols.forEach(([t, w], i) => {
      w2.getColumn(i + 1).width = w;
      const c: Cell = w2.getCell(1, i + 1);
      c.value = t;
      c.font = { bold: true, color: { argb: "FFFFFFFF" } };
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COR } };
      c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    });
    w2.getRow(1).height = 22;
    options.itens.forEach((it, idx) => {
      const i = idx + 2;
      const vals = [
        it.PRODUTO_SHOPIFY, it.VARIANTE, it.CODIGO_LINX, it.COR_LINX, it.DESC_LINX,
        Number(it.PECAS ?? 0), Number(it.VENDA ?? 0),
        it.CUSTO_UNIT == null || it.CUSTO_UNIT === "" ? null : Number(it.CUSTO_UNIT),
        Number(it.CMV ?? 0),
      ];
      vals.forEach((v, c) => (w2.getCell(i, c + 1).value = v ?? null));
      w2.getCell(i, 10).value = { formula: `IF(G${i}=0,"",I${i}/G${i})` };
      w2.getCell(i, 10).numFmt = PCT;
      w2.getCell(i, 11).value = String(it.SITUACAO ?? "");
      w2.getCell(i, 6).numFmt = INT;
      [7, 8, 9].forEach((c) => (w2.getCell(i, c).numFmt = BRL));
      if (Number(it.ESTIMADO ?? 0) === 1) {
        for (let c = 1; c <= 11; c += 1) {
          w2.getCell(i, c).fill = { type: "pattern", pattern: "solid", fgColor: { argb: AMAR } };
        }
      }
    });
    const last = options.itens.length + 1;
    const t = last + 1;
    w2.getCell(t, 1).value = "TOTAL";
    w2.getCell(t, 1).font = { bold: true };
    for (const [col, fmt] of [["F", INT], ["G", BRL], ["I", BRL]] as const) {
      const c: Cell = w2.getCell(`${col}${t}`);
      c.value = { formula: `SUM(${col}2:${col}${last})` };
      c.font = { bold: true };
      c.numFmt = fmt;
    }
    w2.autoFilter = { from: "A1", to: `K${last}` };
  }

  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer as ArrayBuffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = buildReportFilename({
    base: "cmv",
    companyKey: options.companyKey,
    filialLabel: options.filialLabel,
    range: options.range,
  });
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
