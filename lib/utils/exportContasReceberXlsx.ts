import type { ReportRow } from "@/lib/reports/types";
import { CR_CATEGORIAS, CR_MES_FIELD } from "@/lib/reports/contas-receber";
import { buildReportFilename } from "@/lib/utils/reportFilename";
import { addNativeCharts, cellRef, colLetter as L, type NativeChartSpec } from "@/lib/utils/xlsxNativeCharts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sheet = any;

/**
 * Export da análise "Contas a receber": o MESMO arquivo entregue em nov/2026
 * (relatorios/Contas_a_Receber_Lojas_2025_2026.xlsx), montado a partir do resultado do Gerador:
 *   Leia primeiro → Visão geral → uma aba por ano → Venda por forma de pgto →
 *   % por forma de pgto → Premissas.
 * Taxas ficam em células nomeadas na aba Premissas (TAXA_DEBITO, TAXA_CREDITO_VISTA,
 * TAXA_CREDITO_PARCELADO): mudou a taxa, a planilha e os gráficos recalculam.
 * Gráficos nativos via `addNativeCharts` (o exceljs não desenha gráfico).
 */

export interface ExportContasReceberOptions {
  companyKey: string;
  companyName: string;
  range: { startDate: Date; endDate: Date };
  filialLabel?: string | null;
  vendas: ReportRow[];
  info: ReportRow | null;
  conferencia: ReportRow[];
  outros: ReportRow[];
}

const MESES = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];
const NAVY = "1F3864";
const TEAL = "2E75B6";
const GREEN_D = "375623";
const NUM = '#,##0;(#,##0);"–"';
const PCT = '0.0%;-0.0%;"–"';

const argb = (hex: string) => ({ argb: `FF${hex}` });
const fill = (hex: string) => ({ type: "pattern", pattern: "solid", fgColor: argb(hex) });
const font = (o: { size?: number; bold?: boolean; italic?: boolean; color?: string } = {}) => ({
  name: "Calibri",
  size: o.size ?? 10,
  bold: o.bold ?? false,
  italic: o.italic ?? false,
  color: argb(o.color ?? "000000"),
});
const thin = (hex: string) => ({ style: "thin", color: argb(hex) });
const brData = (iso: string) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "");
const br0 = (n: number) => Math.round(n).toLocaleString("pt-BR");
const pctTxt = (f: number) => `${(f * 100).toLocaleString("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 2 })}%`;
const q = (sheet: string) => `'${sheet.replace(/'/g, "''")}'`;

const F_TITLE = font({ size: 16, bold: true, color: NAVY });
const F_SUB = font({ italic: true, color: "595959" });
const F_HDR = font({ bold: true, color: "FFFFFF" });
const F_SEC = font({ bold: true, color: NAVY });
const F_TXT = font();
const F_BOLD = font({ bold: true });
const F_NET = font({ size: 11, bold: true, color: GREEN_D });
const F_NOTE = font({ size: 8, italic: true, color: "7F7F7F" });
const CENTER = { horizontal: "center", vertical: "middle", wrapText: true };
const RIGHT = { horizontal: "right", vertical: "middle" };
const LEFT_IND = { horizontal: "left", vertical: "middle", indent: 1 };

export async function exportContasReceberXlsx(rowsIn: ReportRow[], opts: ExportContasReceberOptions): Promise<void> {
  const final = await buildContasReceberXlsx(rowsIn, opts);
  const blob = new Blob([final as BlobPart], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = buildReportFilename({
    base: "contas-receber",
    companyKey: opts.companyKey,
    filialLabel: opts.filialLabel ?? undefined,
    range: opts.range,
  });
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/** Monta o arquivo (bytes do XLSX, já com os gráficos). Separado do download para dar para testar fora do navegador. */
export async function buildContasReceberXlsx(rowsIn: ReportRow[], opts: ExportContasReceberOptions): Promise<Uint8Array> {
  const excelJsMod = await import("exceljs");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ExcelJS = (excelJsMod as any).default ?? excelJsMod;
  const wb = new ExcelJS.Workbook();
  wb.calcProperties = { fullCalcOnLoad: true };
  const charts: NativeChartSpec[] = [];

  const rows = [...rowsIn].sort((a, b) => String(a[CR_MES_FIELD]).localeCompare(String(b[CR_MES_FIELD])));
  const vendas = [...opts.vendas].sort((a, b) => String(a[CR_MES_FIELD]).localeCompare(String(b[CR_MES_FIELD])));
  const info = opts.info ?? {};
  const hoje = String(info.HOJE ?? "");
  const txDeb = Number(info.TAXA_DEBITO ?? 0.011);
  const txVis = Number(info.TAXA_VISTA ?? 0.021);
  const txPar = Number(info.TAXA_PARCELADO ?? 0.023);
  const filialTitulo = opts.filialLabel && opts.filialLabel !== "todas-filiais" ? opts.filialLabel : null;
  const escopo = filialTitulo ? `${opts.companyName} · ${filialTitulo}` : opts.companyName;
  const anos = [...new Set(rows.map((r) => String(r[CR_MES_FIELD]).slice(0, 4)))].sort();

  // ---------- Leia primeiro (criada já, preenchida no fim: precisa dos números) ----------
  const lp: Sheet = wb.addWorksheet("Leia primeiro", { properties: { tabColor: argb("C00000") } });
  const vg: Sheet = wb.addWorksheet("Visão geral", { properties: { tabColor: argb(NAVY) } });

  // ---------- abas de ano ----------
  const netRow: Record<string, number> = {};
  const taxRow: Record<string, number> = {};
  const colDoMes: Record<string, Record<string, number>> = {}; // ano → "mm" → coluna
  for (const ano of anos) {
    const doAno = rows.filter((r) => String(r[CR_MES_FIELD]).startsWith(ano));
    const ws: Sheet = wb.addWorksheet(ano, { properties: { tabColor: argb(TEAL) } });
    ws.views = [{ state: "frozen", xSplit: 1, ySplit: 5, showGridLines: false }];
    const n = doAno.length;
    const tc = 2 + n; // coluna do total
    ws.getColumn(1).width = 44;
    for (let c = 2; c <= tc; c += 1) ws.getColumn(c).width = 12.5;
    ws.getColumn(tc).width = 14;
    colDoMes[ano] = {};
    ws.getCell(1, 1).value = `Contas a receber · Lojas físicas · ${escopo} · ${ano}`;
    ws.getCell(1, 1).font = F_TITLE;
    ws.getCell(2, 1).value =
      "Quanto entra no caixa em cada mês, pela data em que o dinheiro cai. Valores em R$. Taxas de cartão editáveis na aba Premissas.";
    ws.getCell(2, 1).font = F_SUB;
    const hr = 4;
    const h = ws.getCell(hr, 1);
    h.value = "Entrada no mês";
    h.font = F_HDR;
    h.fill = fill(NAVY);
    h.alignment = LEFT_IND;
    doAno.forEach((r, i) => {
      const c = ws.getCell(hr, 2 + i);
      c.value = String(r.MES);
      c.font = F_HDR;
      c.fill = fill(NAVY);
      c.alignment = CENTER;
      colDoMes[ano][String(r[CR_MES_FIELD]).slice(5, 7)] = 2 + i;
      const s = ws.getCell(hr + 1, 2 + i);
      s.value = String(r.SITUACAO ?? "").toLowerCase();
      s.font = F_NOTE;
      s.alignment = CENTER;
    });
    const t = ws.getCell(hr, tc);
    t.value = "Total";
    t.font = F_HDR;
    t.fill = fill(NAVY);
    t.alignment = CENTER;
    ws.getRow(hr).height = 22;
    ws.getCell(hr + 1, 1).value = "situação";
    ws.getCell(hr + 1, 1).font = F_NOTE;

    let r = hr + 2;
    const secao = (txt: string) => {
      for (let c = 1; c <= tc; c += 1) ws.getCell(r, c).fill = fill("F2F2F2");
      ws.getCell(r, 1).value = txt;
      ws.getCell(r, 1).font = F_SEC;
      r += 1;
    };
    const linha = (
      label: string,
      valor: (i: number, col: string) => unknown,
      o: { f?: object; fillHex?: string; border?: object; fmt?: string; total?: string | null } = {}
    ) => {
      const f = o.f ?? F_TXT;
      const fmt = o.fmt ?? NUM;
      ws.getCell(r, 1).value = label;
      ws.getCell(r, 1).font = f;
      ws.getCell(r, 1).alignment = LEFT_IND;
      for (let i = 0; i < n; i += 1) {
        const c = ws.getCell(r, 2 + i);
        c.value = valor(i, L(2 + i));
        c.numFmt = fmt;
        c.font = f;
        c.alignment = RIGHT;
      }
      const tot = ws.getCell(r, tc);
      tot.value = o.total === null ? null : { formula: o.total ?? `SUM(B${r}:${L(tc - 1)}${r})` };
      tot.numFmt = fmt;
      tot.font = { ...f, bold: true };
      tot.alignment = RIGHT;
      for (let c = 1; c <= tc; c += 1) {
        if (o.fillHex) ws.getCell(r, c).fill = fill(o.fillHex);
        if (o.border) ws.getCell(r, c).border = o.border;
      }
      r += 1;
      return r - 1;
    };

    secao("ENTRADAS BRUTAS");
    const ref: Record<string, number> = {};
    for (const cat of CR_CATEGORIAS) {
      ref[cat.key] = linha(cat.rotulo, (i) => Number(doAno[i][cat.key] ?? 0));
    }
    const first = ref.DINHEIRO;
    const last = ref.OUTROS;
    const tb = linha("Total bruto", (_, c) => ({ formula: `SUM(${c}${first}:${c}${last})` }), {
      f: F_BOLD,
      fillHex: "DDEBF7",
      border: { top: thin("808080") },
    });
    r += 1;
    secao("(–) TAXAS DA OPERADORA DE CARTÃO");
    const td = linha("Débito", (_, c) => ({ formula: `-${c}${ref.DEBITO}*TAXA_DEBITO` }));
    const tv = linha("Crédito à vista", (_, c) => ({ formula: `-${c}${ref.CRED_VISTA}*TAXA_CREDITO_VISTA` }));
    const tp = linha("Crédito parcelado", (_, c) => ({
      formula: `-SUM(${c}${ref.P30}:${c}${ref.P180})*TAXA_CREDITO_PARCELADO`,
    }));
    const tt = linha("Total de taxas", (_, c) => ({ formula: `SUM(${c}${td}:${c}${tp})` }), {
      f: F_BOLD,
      border: { top: thin("808080") },
    });
    r += 1;
    const net = linha("TOTAL LÍQUIDO QUE ENTRA", (_, c) => ({ formula: `${c}${tb}+${c}${tt}` }), {
      f: F_NET,
      fillHex: "E2EFDA",
      border: { top: { style: "medium", color: argb(GREEN_D) }, bottom: { style: "medium", color: argb(GREEN_D) } },
    });
    ws.getRow(net).height = 22;
    netRow[ano] = net;
    taxRow[ano] = tt;
    r += 1;
    secao("DE ONDE VEM O LÍQUIDO DO MÊS");
    const g1 = linha("À vista no dia (dinheiro + PIX + outros)", (_, c) => ({
      formula: `${c}${ref.DINHEIRO}+${c}${ref.PIX}+${c}${ref.OUTROS}`,
    }));
    linha("Débito (D+1)", (_, c) => ({ formula: `${c}${ref.DEBITO}+${c}${td}` }));
    linha("Crédito que vence em 30 dias", (_, c) => ({
      formula: `${c}${ref.CRED_VISTA}+${c}${tv}+${c}${ref.P30}*(1-TAXA_CREDITO_PARCELADO)`,
    }));
    linha("Crédito parcelado de 60 a 180 dias", (_, c) => ({
      formula: `SUM(${c}${ref.P60}:${c}${ref.P180})*(1-TAXA_CREDITO_PARCELADO)`,
    }));
    const pctF = (c: string) => `IFERROR((${c}${ref.CRED_VISTA}+SUM(${c}${ref.P30}:${c}${ref.P180}))/${c}${tb},0)`;
    linha("% da entrada que vem do cartão de crédito", (_, c) => ({ formula: pctF(c) }), {
      fmt: PCT,
      f: font({ italic: true, color: "595959" }),
      total: pctF(L(tc)),
    });
    r += 1;
    ws.getCell(r, 1).value =
      "* realizado = estimado pelas regras da operadora (o Linx não grava a baixa do recebimento). Ver aba Premissas.";
    ws.getCell(r, 1).font = F_NOTE;
    const temFuturo = doAno.some((x) => String(x.SITUACAO) !== "Realizado*");
    if (temFuturo && hoje) {
      r += 1;
      const resto = Number(info.RESTO_BRUTO ?? 0);
      const restoTxt =
        resto > 0 && ano === anos[anos.length - 1]
          ? ` Além disso, R$ ${br0(resto)} brutos (≈ R$ ${br0(Number(info.RESTO_LIQUIDO ?? 0))} líquidos) dessas vendas só entram depois do período.`
          : "";
      ws.getCell(r, 1).value = `Os meses depois de ${brData(hoje)} mostram só parcelas de vendas já feitas (não projeta venda nova).${restoTxt}`;
      ws.getCell(r, 1).font = F_NOTE;
    }
    ws.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 1 };
    charts.push({
      sheet: ano,
      from: { col: 0, row: r + 1 },
      to: { col: Math.min(tc, 13), row: r + 22 },
      dir: "col",
      grouping: "stacked",
      gapWidth: 60,
      series: [0, 1, 2, 3].map((k) => ({
        nameRef: cellRef(ano, 1, g1 + k),
        catRef: cellRef(ano, 2, hr, 1 + n, hr),
        valRef: cellRef(ano, 2, g1 + k, 1 + n, g1 + k),
        color: ["70AD47", "FFC000", "5B9BD5", NAVY][k],
      })),
    });
  }

  // ---------- Visão geral ----------
  vg.views = [{ state: "frozen", ySplit: 4, showGridLines: false }];
  vg.getCell(1, 1).value = `Contas a receber · Lojas físicas · ${escopo}${anos.length > 1 ? ` · ${anos.join(" x ")}` : ` · ${anos[0] ?? ""}`}`;
  vg.getCell(1, 1).font = F_TITLE;
  vg.getCell(2, 1).value = `Líquido que entra no caixa por mês (já descontada a taxa do cartão). Detalhe por prazo nas abas ${anos.join(" e ")}.`;
  vg.getCell(2, 1).font = F_SUB;
  const heads = ["Mês", ...anos.map((a) => `Líquido ${a}`)];
  const temVar = anos.length >= 2;
  if (temVar) heads.push("Variação");
  heads.push(...anos.map((a) => `Taxas ${a}`));
  heads.forEach((hTxt, i) => {
    const c = vg.getCell(4, 1 + i);
    c.value = hTxt;
    c.font = F_HDR;
    c.fill = fill(NAVY);
    c.alignment = CENTER;
    vg.getColumn(1 + i).width = i === 0 ? 12 : 16;
  });
  vg.getRow(4).height = 22;
  const colVar = temVar ? 2 + anos.length : 0;
  const colTax0 = 2 + anos.length + (temVar ? 1 : 0);
  for (let m = 0; m < 12; m += 1) {
    const rr = 5 + m;
    const mm = String(m + 1).padStart(2, "0");
    vg.getCell(rr, 1).value = MESES[m];
    vg.getCell(rr, 1).font = F_BOLD;
    vg.getCell(rr, 1).alignment = LEFT_IND;
    anos.forEach((a, k) => {
      const col = colDoMes[a][mm];
      const c = vg.getCell(rr, 2 + k);
      if (col) c.value = { formula: `${q(a)}!${L(col)}${netRow[a]}` };
      c.numFmt = NUM;
      c.font = F_TXT;
      c.alignment = RIGHT;
      const t = vg.getCell(rr, colTax0 + k);
      if (col) t.value = { formula: `-${q(a)}!${L(col)}${taxRow[a]}` };
      t.numFmt = NUM;
      t.font = F_TXT;
      t.alignment = RIGHT;
    });
    if (temVar) {
      const a1 = L(colVar - 2);
      const a2 = L(colVar - 1);
      const c = vg.getCell(rr, colVar);
      c.value = { formula: `IF(OR(${a1}${rr}="",${a2}${rr}=""),"",IFERROR(${a2}${rr}/${a1}${rr}-1,""))` };
      c.numFmt = PCT;
      c.font = F_TXT;
      c.alignment = RIGHT;
    }
    for (let cc = 1; cc < 1 + heads.length; cc += 1) vg.getCell(rr, cc).border = { bottom: thin("D9D9D9") };
  }
  const rt = 17;
  vg.getCell(rt, 1).value = "Total";
  for (let cc = 1; cc < 1 + heads.length; cc += 1) {
    const c = vg.getCell(rt, cc);
    if (cc > 1) {
      c.value =
        cc === colVar
          ? { formula: `IFERROR(${L(colVar - 1)}17/${L(colVar - 2)}17-1,"")` }
          : { formula: `SUM(${L(cc)}5:${L(cc)}16)` };
      c.numFmt = cc === colVar ? PCT : NUM;
      c.alignment = RIGHT;
    }
    c.font = F_NET;
    c.fill = fill("E2EFDA");
    c.border = { top: { style: "medium", color: argb(GREEN_D) }, bottom: { style: "medium", color: argb(GREEN_D) } };
  }
  vg.getCell(18, 1).value = hoje
    ? `Dados até ${brData(hoje)}: meses depois disso só têm parcelas de vendas já feitas — por isso caem no fim do período.`
    : "";
  vg.getCell(18, 1).font = F_NOTE;
  if (temVar) {
    vg.addConditionalFormatting({
      ref: `${L(colVar)}5:${L(colVar)}16`,
      rules: [
        {
          type: "colorScale",
          priority: 1,
          cfvo: [{ type: "num", value: -0.3 }, { type: "num", value: 0 }, { type: "num", value: 0.3 }],
          color: [argb("F8696B"), argb("FFFFFF"), argb("63BE7B")],
        },
      ],
    });
  }
  charts.push({
    sheet: "Visão geral",
    from: { col: heads.length + 1, row: 3 },
    to: { col: heads.length + 12, row: 22 },
    dir: "col",
    grouping: "clustered",
    gapWidth: 80,
    series: anos.map((a, k) => ({
      nameRef: cellRef("Visão geral", 2 + k, 4),
      catRef: cellRef("Visão geral", 1, 5, 1, 16),
      valRef: cellRef("Visão geral", 2 + k, 5, 2 + k, 16),
      color: ["9DC3E6", NAVY, "70AD47", "FFC000"][k % 4],
    })),
  });
  vg.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 1 };

  // ---------- Venda por forma de pgto ----------
  const VF = "Venda por forma de pgto";
  const vf: Sheet = wb.addWorksheet(VF, { properties: { tabColor: argb("A6A6A6") } });
  vf.views = [{ state: "frozen", xSplit: 1, ySplit: 4, showGridLines: false }];
  vf.getCell(1, 1).value = `Como as vendas foram pagas · por mês da venda · ${escopo}`;
  vf.getCell(1, 1).font = F_TITLE;
  vf.getCell(2, 1).value =
    "Valor pago nos caixas das lojas (R$), por forma. Prazo médio = dias, em média ponderada pelo valor, entre a venda e a entrada do dinheiro.";
  vf.getCell(2, 1).font = F_SUB;
  const formas: [string, string][] = [
    ["DINHEIRO", "Dinheiro"], ["PIX", "PIX"], ["DEBITO", "Débito"],
    ["CRED_1X", "Crédito 1x"], ["CRED_2X", "Crédito 2x"], ["CRED_3X", "Crédito 3x"],
    ["CRED_4X", "Crédito 4x"], ["CRED_5X", "Crédito 5x"], ["CRED_6X", "Crédito 6x"], ["OUTROS", "Outros"],
  ];
  const vfHdr = ["Mês da venda", ...formas.map((f) => f[1]), "Total", "% no crédito parcelado", "Prazo médio (dias)"];
  vfHdr.forEach((hTxt, i) => {
    const c = vf.getCell(4, 1 + i);
    c.value = hTxt;
    c.font = F_HDR;
    c.fill = fill(NAVY);
    c.alignment = CENTER;
    vf.getColumn(1 + i).width = i === 0 ? 18 : 14;
  });
  vf.getRow(4).height = 32;
  const ct = 2 + formas.length; // coluna Total (L)
  vendas.forEach((v, j) => {
    const rr = 5 + j;
    vf.getCell(rr, 1).value = String(v.MES);
    vf.getCell(rr, 1).font = F_BOLD;
    formas.forEach(([k], i) => {
      const c = vf.getCell(rr, 2 + i);
      c.value = Number(v[k] ?? 0);
      c.numFmt = NUM;
      c.font = F_TXT;
    });
    vf.getCell(rr, ct).value = { formula: `SUM(B${rr}:${L(ct - 1)}${rr})` };
    vf.getCell(rr, ct).numFmt = NUM;
    vf.getCell(rr, ct).font = F_BOLD;
    vf.getCell(rr, ct + 1).value = { formula: `IFERROR(SUM(F${rr}:J${rr})/${L(ct)}${rr},0)` };
    vf.getCell(rr, ct + 1).numFmt = PCT;
    vf.getCell(rr, ct + 2).value = Number(v.PRAZO_MEDIO ?? 0);
    vf.getCell(rr, ct + 2).numFmt = "0.0";
    const fimAno = String(v[CR_MES_FIELD]).endsWith("-12");
    for (let cc = 1; cc <= ct + 2; cc += 1) {
      vf.getCell(rr, cc).border = { bottom: fimAno ? { style: "medium", color: argb(NAVY) } : thin("D9D9D9") };
      if (cc > 1) vf.getCell(rr, cc).alignment = RIGHT;
    }
  });
  const vfLast = 4 + vendas.length;
  if (vendas.length > 0) {
    vf.addConditionalFormatting({
      ref: `${L(ct + 1)}5:${L(ct + 1)}${vfLast}`,
      rules: [{ type: "colorScale", priority: 2, cfvo: [{ type: "min" }, { type: "max" }], color: [argb("FFFFFF"), argb("F4B183")] }],
    });
    vf.addConditionalFormatting({
      ref: `${L(ct + 2)}5:${L(ct + 2)}${vfLast}`,
      rules: [{ type: "colorScale", priority: 3, cfvo: [{ type: "min" }, { type: "max" }], color: [argb("FFFFFF"), argb("9DC3E6")] }],
    });
  }
  vf.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 1 };

  // ---------- % por forma de pgto ----------
  const PF = "% por forma de pgto";
  const pf: Sheet = wb.addWorksheet(PF, { properties: { tabColor: argb("A6A6A6") } });
  pf.views = [{ state: "frozen", xSplit: 1, ySplit: 5, showGridLines: false }];
  pf.getColumn(1).width = 19;
  for (let c = 2; c <= 7; c += 1) pf.getColumn(c).width = 13.5;
  pf.getColumn(8).width = 15;
  pf.getColumn(9).width = 3;
  pf.getCell(1, 1).value = "Quanto cada forma de pagamento representa da venda";
  pf.getCell(1, 1).font = F_TITLE;
  pf.getCell(2, 1).value =
    "Percentual do valor vendido nas lojas físicas, por forma de pagamento. Mesma base da aba 'Venda por forma de pgto' (conferida com a venda oficial do dashboard). A linha soma 100%.";
  pf.getCell(2, 1).font = F_SUB;
  const FORMAS_PCT: [string, string[], string][] = [
    ["Dinheiro", ["B"], "70AD47"],
    ["PIX", ["C"], "A9D08E"],
    ["Débito", ["D"], "FFC000"],
    ["Crédito à vista (1x)", ["E"], "5B9BD5"],
    ["Crédito parcelado (2x a 6x)", ["F", "J"], NAVY],
    ["Outros", ["K"], "BFBFBF"],
  ];
  const S = q(VF);
  const cab = (row: number, primeiro: string, extras: string[], cols = FORMAS_PCT.map((f) => f[0])) => {
    [primeiro, ...cols, ...extras].forEach((hTxt, i) => {
      const c = pf.getCell(row, 1 + i);
      c.value = hTxt;
      c.font = F_HDR;
      c.fill = fill(NAVY);
      c.alignment = CENTER;
    });
    pf.getRow(row).height = 42;
  };
  // faixas de linha por ano na aba de venda
  const faixas: { lab: string; r1: number; r2: number }[] = [];
  for (const ano of [...new Set(vendas.map((v) => String(v[CR_MES_FIELD]).slice(0, 4)))].sort()) {
    const idx = vendas.map((v, i) => (String(v[CR_MES_FIELD]).startsWith(ano) ? i : -1)).filter((i) => i >= 0);
    const ultimo = vendas[idx[idx.length - 1]];
    const parcial = String(ultimo.MES).includes("(até");
    faixas.push({ lab: parcial && hoje ? `${ano} (até ${hoje.slice(8, 10)}/${hoje.slice(5, 7)})` : ano, r1: 5 + idx[0], r2: 5 + idx[idx.length - 1] });
  }
  const soma = (cols: string[], r1: number, r2: number) => `SUM(${S}!${cols[0]}${r1}:${cols[cols.length - 1]}${r2})`;
  pf.getCell(4, 1).value = "1.  No período, por ano";
  pf.getCell(4, 1).font = font({ size: 11, bold: true, color: NAVY });
  cab(5, "Ano", ["Total vendido (R$)"]);
  faixas.forEach((fx, k) => {
    const row = 6 + k;
    pf.getCell(row, 1).value = fx.lab;
    pf.getCell(row, 1).font = font({ size: 12, bold: true });
    FORMAS_PCT.forEach(([, cols], i) => {
      const c = pf.getCell(row, 2 + i);
      c.value = { formula: `IFERROR(${soma(cols, fx.r1, fx.r2)}/SUM(${S}!L${fx.r1}:L${fx.r2}),0)` };
      c.numFmt = PCT;
      c.font = font({ size: 12, bold: true });
      c.alignment = RIGHT;
    });
    const t = pf.getCell(row, 8);
    t.value = { formula: `SUM(${S}!L${fx.r1}:L${fx.r2})` };
    t.numFmt = NUM;
    t.alignment = RIGHT;
    for (let cc = 1; cc <= 8; cc += 1) pf.getCell(row, cc).border = { bottom: thin("D9D9D9") };
  });
  const b1End = 5 + faixas.length;
  pf.getCell(b1End + 1, 1).value = "Ex.: de cada R$ 100 vendidos no ano, quanto foi pago em cada forma.";
  pf.getCell(b1End + 1, 1).font = F_NOTE;

  const b2 = b1End + 3;
  pf.getCell(b2, 1).value = "2.  Crédito parcelado por nº de parcelas  (% da venda total)";
  pf.getCell(b2, 1).font = font({ size: 11, bold: true, color: NAVY });
  ["Ano", "2x", "3x", "4x", "5x", "6x", "Total parcelado"].forEach((hTxt, i) => {
    const c = pf.getCell(b2 + 1, 1 + i);
    c.value = hTxt;
    c.font = F_HDR;
    c.fill = fill(NAVY);
    c.alignment = CENTER;
  });
  faixas.forEach((fx, k) => {
    const row = b2 + 2 + k;
    pf.getCell(row, 1).value = fx.lab;
    pf.getCell(row, 1).font = font({ size: 12, bold: true });
    ["F", "G", "H", "I", "J"].forEach((colSrc, i) => {
      const c = pf.getCell(row, 2 + i);
      c.value = { formula: `IFERROR(${soma([colSrc], fx.r1, fx.r2)}/SUM(${S}!L${fx.r1}:L${fx.r2}),0)` };
      c.numFmt = PCT;
      c.alignment = RIGHT;
    });
    const t = pf.getCell(row, 7);
    t.value = { formula: `SUM(B${row}:F${row})` };
    t.numFmt = PCT;
    t.font = font({ size: 12, bold: true });
    t.alignment = RIGHT;
    for (let cc = 1; cc <= 7; cc += 1) pf.getCell(row, cc).border = { bottom: thin("D9D9D9") };
  });
  const b2End = b2 + 1 + faixas.length;
  pf.getCell(b2End + 1, 1).value = "Ex.: 6x = de cada R$ 100 vendidos, quanto foi parcelado em 6 vezes.";
  pf.getCell(b2End + 1, 1).font = F_NOTE;

  const b3 = b2End + 3;
  pf.getCell(b3, 1).value = "3.  Mês a mês  (% da venda de cada mês)";
  pf.getCell(b3, 1).font = font({ size: 11, bold: true, color: NAVY });
  cab(b3 + 1, "Mês da venda", ["Total vendido (R$)"]);
  const p1 = b3 + 2;
  vendas.forEach((v, j) => {
    const row = p1 + j;
    const src = 5 + j;
    pf.getCell(row, 1).value = { formula: `${S}!A${src}` };
    pf.getCell(row, 1).font = F_BOLD;
    FORMAS_PCT.forEach(([, cols], i) => {
      const num = cols.length === 1 ? `${S}!${cols[0]}${src}` : `SUM(${S}!${cols[0]}${src}:${cols[1]}${src})`;
      const c = pf.getCell(row, 2 + i);
      c.value = { formula: `IFERROR(${num}/${S}!L${src},0)` };
      c.numFmt = PCT;
      c.alignment = RIGHT;
    });
    pf.getCell(row, 8).value = { formula: `${S}!L${src}` };
    pf.getCell(row, 8).numFmt = NUM;
    pf.getCell(row, 8).alignment = RIGHT;
    const fimAno = String(v[CR_MES_FIELD]).endsWith("-12");
    for (let cc = 1; cc <= 8; cc += 1) {
      pf.getCell(row, cc).border = { bottom: fimAno ? { style: "medium", color: argb(NAVY) } : thin("D9D9D9") };
    }
  });
  const p2 = p1 + vendas.length - 1;
  if (vendas.length > 0) {
    FORMAS_PCT.forEach((_, i) =>
      pf.addConditionalFormatting({
        ref: `${L(2 + i)}${p1}:${L(2 + i)}${p2}`,
        rules: [{ type: "colorScale", priority: 10 + i, cfvo: [{ type: "min" }, { type: "max" }], color: [argb("FFFFFF"), argb("BDD7EE")] }],
      })
    );
    pf.getCell(p2 + 1, 1).value = "Cor mais forte = mês em que aquela forma pesou mais.";
    pf.getCell(p2 + 1, 1).font = F_NOTE;
    charts.push({
      sheet: PF,
      from: { col: 9, row: 3 },
      to: { col: 21, row: 3 + Math.max(8, 3 + faixas.length * 3) },
      dir: "bar",
      grouping: "percentStacked",
      gapWidth: 50,
      reverseCats: true,
      valFmt: "0%",
      dataLabelsFmt: "0%",
      series: FORMAS_PCT.map(([, , cor], i) => ({
        nameRef: cellRef(PF, 2 + i, 5),
        catRef: cellRef(PF, 1, 6, 1, b1End),
        valRef: cellRef(PF, 2 + i, 6, 2 + i, b1End),
        color: cor,
      })),
    });
    charts.push({
      sheet: PF,
      from: { col: 9, row: b3 },
      to: { col: 21, row: b3 + 22 },
      dir: "col",
      grouping: "percentStacked",
      gapWidth: 50,
      valFmt: "0%",
      series: FORMAS_PCT.map(([, , cor], i) => ({
        nameRef: cellRef(PF, 2 + i, b3 + 1),
        catRef: cellRef(PF, 1, p1, 1, p2),
        valRef: cellRef(PF, 2 + i, p1, 2 + i, p2),
        color: cor,
      })),
    });
  }
  pf.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 1 };

  // ---------- Premissas ----------
  const pr: Sheet = wb.addWorksheet("Premissas", { properties: { tabColor: argb("A6A6A6") } });
  pr.views = [{ showGridLines: false }];
  pr.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 1 };
  pr.getColumn(1).width = 4;
  pr.getColumn(2).width = 34;
  pr.getColumn(3).width = 14;
  pr.getColumn(4).width = 90;
  pr.getCell(1, 2).value = "Premissas e como ler esta planilha";
  pr.getCell(1, 2).font = F_TITLE;
  pr.getCell(3, 2).value = "Taxas da operadora (edite e a planilha recalcula)";
  pr.getCell(3, 2).font = F_SEC;
  ["Tipo", "Taxa", "De onde vem"].forEach((hTxt, i) => {
    const c = pr.getCell(4, 2 + i);
    c.value = hTxt;
    c.font = F_HDR;
    c.fill = fill(NAVY);
  });
  const fonteLinx = String(info.FONTE_TAXAS ?? "") === "linx";
  const taxas: [string, number, string, string][] = [
    ["Cartão de débito", txDeb, "TAXA_DEBITO", fonteLinx ? "Linx: tarifa de débito cadastrada. Bandeira sem tarifa no Linx (ex.: Redeshop) usa a mesma." : "Padrão (o Linx não tem tarifa de débito cadastrada)."],
    ["Crédito à vista (1x)", txVis, "TAXA_CREDITO_VISTA", fonteLinx ? "Linx: tarifa de crédito à vista cadastrada. Bandeira sem tarifa no Linx (ex.: Elo) usa a mesma." : "Padrão (o Linx não tem tarifa cadastrada)."],
    ["Crédito parcelado (2x a 6x)", txPar, "TAXA_CREDITO_PARCELADO", "Linx: uma taxa só para qualquer nº de parcelas. Na prática a taxa costuma subir com as parcelas — ajuste se tiver o contrato."],
  ];
  taxas.forEach(([lab, tx, nm, src], i) => {
    const rr = 5 + i;
    pr.getCell(rr, 2).value = lab;
    pr.getCell(rr, 2).font = F_TXT;
    const c = pr.getCell(rr, 3);
    c.value = tx;
    c.numFmt = "0.00%";
    c.font = font({ size: 11, bold: true, color: "0000FF" });
    c.fill = fill("FFF2CC");
    pr.getCell(rr, 4).value = src;
    pr.getCell(rr, 4).font = F_SUB;
    wb.definedNames.add(`'Premissas'!$C$${rr}`, nm);
  });
  const fechadas = String(info.LOJAS_FECHADAS ?? "");
  const regras: [string, string][] = [
    ["Prazos de recebimento", ""],
    ["Dinheiro, PIX", "Entram no dia da venda."],
    ["Cartão de débito", "Próximo dia útil (D+1)."],
    ["Crédito à vista", "30 dias após a venda, empurrado para o próximo dia útil."],
    ["Crédito parcelado", "Valor dividido igual entre as parcelas; parcela k entra 30×k dias após a venda (30, 60, … 180), no próximo dia útil."],
    ["Boleto, duplicata, vale funcionário", "Pelo vencimento gravado no Linx."],
    ["Dias úteis", "Sem fins de semana e sem feriados nacionais (inclui Carnaval, Sexta-feira Santa, Corpus Christi, 20/11)."],
    ["", ""],
    ["O que entra na conta", ""],
    ["Fonte", `Linx — pagamentos registrados nos caixas das lojas físicas (LOJA_VENDA_PARCELAS) de ${escopo}${fechadas ? `, incluindo lojas já fechadas (${fechadas})` : ""}.`],
    ["Valores", "Já líquidos de cancelamento e de troco. Inclui a diferença paga em trocas."],
    ["Período", `Recebimentos de ${brData(String(info.INICIO ?? ""))} a ${brData(String(info.FIM ?? ""))}; vendas até ${brData(String(info.FIM_VENDA ?? ""))} (inclui vendas de antes do período cujas parcelas caem nele).`],
    ["", ""],
    ["O que NÃO entra", ""],
    ["E-commerce", "Pagamento é feito no site/gateway, fora do caixa do Linx — não há forma de pagamento nem parcelas no Linx."],
    ["Vales e brindes", `Vale cliente, vale produto, vale presente, brindes: não é dinheiro novo entrando (R$ ${br0(Number(info.EXCLUIDO_VALES ?? 0))} no período).`],
    ["Recebimento real", "O Linx não grava a baixa dos recebíveis de cartão (CTB_CHEQUE_CARTAO parado desde antes de 2023), então as datas são calculadas pelas regras acima."],
    ["Não considerado", "Antecipação de recebíveis, aluguel de maquininha, chargeback, taxa de antecipação."],
    ["Futuro", hoje ? `Depois de ${brData(hoje)} só aparecem parcelas de vendas já feitas — não há projeção de venda nova.` : ""],
  ];
  let rr = 9;
  for (const [a, b] of regras) {
    if (a && !b) {
      pr.getCell(rr, 2).value = a;
      pr.getCell(rr, 2).font = F_SEC;
    } else {
      pr.getCell(rr, 2).value = a;
      pr.getCell(rr, 2).font = F_BOLD;
      pr.getCell(rr, 2).alignment = { vertical: "top" };
      pr.getCell(rr, 4).value = b;
      pr.getCell(rr, 4).font = F_TXT;
      pr.getCell(rr, 4).alignment = { wrapText: true, vertical: "top" };
    }
    rr += 1;
  }
  if (opts.outros.length > 0) {
    pr.getCell(rr + 1, 2).value = 'Detalhe de "Outros" (vendas do período)';
    pr.getCell(rr + 1, 2).font = F_SEC;
    opts.outros.forEach((o, i) => {
      pr.getCell(rr + 2 + i, 2).value = String(o.FORMA ?? "");
      pr.getCell(rr + 2 + i, 3).value = Number(o.VALOR ?? 0);
      pr.getCell(rr + 2 + i, 3).numFmt = NUM;
    });
  }

  // ---------- Leia primeiro ----------
  preencherLeiaPrimeiro(lp, { escopo, hoje, txDeb, txVis, txPar, info, conferencia: opts.conferencia, anos });

  const buffer = await wb.xlsx.writeBuffer();
  return addNativeCharts(buffer as ArrayBuffer, charts);
}

function preencherLeiaPrimeiro(
  lp: Sheet,
  d: {
    escopo: string;
    hoje: string;
    txDeb: number;
    txVis: number;
    txPar: number;
    info: ReportRow;
    conferencia: ReportRow[];
    anos: string[];
  }
): void {
  lp.views = [{ showGridLines: false }];
  lp.getColumn(1).width = 3;
  lp.getColumn(2).width = 30;
  for (const c of [3, 4, 5]) lp.getColumn(c).width = 24;
  const F_BODY = font({ size: 11 });
  const F_BODYB = font({ size: 11, bold: true });
  const WRAP = { wrapText: true, vertical: "top" };
  let row = 1;

  const h1 = (txt: string) => {
    lp.getCell(row, 2).value = txt;
    lp.getCell(row, 2).font = font({ size: 18, bold: true, color: NAVY });
    row += 1;
  };
  const h2 = (txt: string, cor = NAVY) => {
    row += 1;
    for (let c = 2; c <= 5; c += 1) lp.getCell(row, c).fill = fill(cor);
    lp.getCell(row, 2).value = txt;
    lp.getCell(row, 2).font = font({ size: 13, bold: true, color: "FFFFFF" });
    lp.getRow(row).height = 22;
    row += 1;
  };
  const par = (txt: string, o: { bold?: boolean; fillHex?: string; linhas?: number } = {}) => {
    lp.mergeCells(row, 2, row, 5);
    const c = lp.getCell(row, 2);
    c.value = txt;
    c.font = o.bold ? F_BODYB : F_BODY;
    c.alignment = WRAP;
    if (o.fillHex) for (let k = 2; k <= 5; k += 1) lp.getCell(row, k).fill = fill(o.fillHex);
    lp.getRow(row).height = 15.5 * (o.linhas ?? Math.max(1, Math.ceil(txt.length / 105))) + 3;
    row += 1;
  };
  const item = (rotulo: string, txt: string, fillHex?: string) => {
    lp.mergeCells(row, 3, row, 5);
    lp.getCell(row, 2).value = rotulo;
    lp.getCell(row, 2).font = F_BODYB;
    lp.getCell(row, 2).alignment = WRAP;
    lp.getCell(row, 3).value = txt;
    lp.getCell(row, 3).font = F_BODY;
    lp.getCell(row, 3).alignment = WRAP;
    for (let k = 2; k <= 5; k += 1) {
      if (fillHex) lp.getCell(row, k).fill = fill(fillHex);
      lp.getCell(row, k).border = { bottom: thin("D9D9D9") };
    }
    lp.getRow(row).height = 15.5 * Math.max(Math.ceil(txt.length / 78), Math.ceil(rotulo.length / 28), 1) + 4;
    row += 1;
  };
  const OK = "E2EFDA";
  const AV = "FFF2CC";
  const NO = "FCE4D6";

  h1("Leia primeiro: como entender esta planilha");
  par(`${d.escopo} · lojas físicas. Explicação em linguagem simples. Leva 3 minutos e evita tirar conclusão errada dos números.`, { linhas: 1 });

  h2("1.  O que esta planilha mostra");
  par("Mostra QUANTO DINHEIRO das vendas das lojas físicas ENTRA NO CAIXA da empresa em cada mês. Não é o mês em que a venda foi feita: é o mês em que o dinheiro realmente cai na conta.");
  par("Exemplo: uma cliente compra R$ 600 em 6x no cartão de crédito em janeiro. A venda é de janeiro, mas o dinheiro chega aos poucos: R$ 100 por mês, de fevereiro a julho. Esta planilha mostra esses R$ 100 em cada um desses meses.", { fillHex: "DDEBF7" });
  par('Por que precisamos calcular isso? Porque o sistema (Linx) só guarda a VENDA INTEIRA no dia em que ela foi feita. No exemplo acima, o Linx mostra apenas: "venda de R$ 600 em janeiro, no crédito, em 6 vezes". Ele NÃO registra que entraram R$ 100 em fevereiro, R$ 100 em março e assim por diante, nem a data em que a operadora do cartão pagou cada parcela. Essa divisão mês a mês é calculada pela regra normal do cartão. É daí que vem a parte aproximada desta planilha (item 2).', { bold: true, fillHex: AV });
  par("Por isso o dinheiro que entra em um mês é uma mistura: um pouco de vendas do próprio mês (dinheiro, PIX, débito) e muito de vendas dos meses anteriores (parcelas do cartão).");

  h2("2.  O que é número CERTO e o que é número APROXIMADO");
  item("✔  CERTO", "Quanto foi vendido em cada mês. Vem direto do sistema (Linx) e foi conferido com a venda oficial do dashboard — ver item 3.", OK);
  item("✔  CERTO", "Como cada venda foi paga: dinheiro, PIX, débito, crédito à vista ou parcelado — e em quantas vezes foi parcelado. Também vem direto do sistema.", OK);
  item("≈  APROXIMADO", "O MÊS em que o dinheiro do cartão entra. O Linx considera a venda inteira no dia da compra e não guarda quanto entrou de cada parcela em cada mês. Dividimos o valor pelo número de parcelas e colocamos cada uma 30 dias depois da anterior (no débito, o dia útil seguinte). Se a operadora atrasar ou adiantar alguns dias, parte do dinheiro pode cair no mês vizinho.", AV);
  item("≈  APROXIMADO", `A TAXA que a operadora desconta. Usamos as taxas cadastradas no sistema: ${pctTxt(d.txDeb)} no débito, ${pctTxt(d.txVis)} no crédito à vista e ${pctTxt(d.txPar)} no parcelado. As taxas do contrato real podem ser diferentes (o parcelado costuma ser mais caro quanto mais parcelas). Dá para trocar as taxas na aba Premissas (células amarelas) e a planilha recalcula sozinha.`, AV);
  item("≈  APROXIMADO", "Por consequência, o TOTAL LÍQUIDO (o que sobra depois da taxa) é uma boa estimativa, não o extrato do banco. Use para planejar o caixa, não para conciliar centavo a centavo.", AV);
  item("✘  NÃO É PREVISÃO", "Nenhum número desta planilha inventa venda futura. Os meses futuros mostram só as parcelas de vendas que JÁ aconteceram.", NO);

  h2("3.  A venda bate com o dashboard?");
  par("Somamos tudo o que foi pago nos caixas das lojas e comparamos com a venda oficial do dashboard (a mesma conta usada em todas as telas, que já desconta trocas e cancelamentos), nas mesmas lojas e meses:");
  ["Ano", "Venda oficial (dashboard)", "Pago nos caixas", "Diferença"].forEach((hTxt, k) => {
    const c = lp.getCell(row, 2 + k);
    c.value = hTxt;
    c.font = F_HDR;
    c.fill = fill(NAVY);
    c.alignment = CENTER;
  });
  row += 1;
  let maxPct = 0;
  for (const cf of d.conferencia) {
    const ano = String(cf.ANO ?? "");
    const ate = String(cf.ATE ?? "");
    const o = Number(cf.OFICIAL ?? 0);
    const p = Number(cf.PAGO ?? 0);
    if (o) maxPct = Math.max(maxPct, Math.abs(p - o) / o);
    const lab = ate && !ate.endsWith("-12-31") ? `${ano} (até ${ate.slice(8, 10)}/${ate.slice(5, 7)})` : ano;
    [lab, o, p, p - o].forEach((v, k) => {
      const c = lp.getCell(row, 2 + k);
      c.value = v;
      c.font = F_BODY;
      c.border = { bottom: thin("D9D9D9") };
      if (k) {
        c.numFmt = '"R$" #,##0;"−R$" #,##0';
        c.alignment = RIGHT;
      }
    });
    row += 1;
  }
  if (d.conferencia.length === 0) {
    par("Conferência indisponível nesta geração (a consulta da venda oficial não respondeu). Gere de novo para ver a comparação.");
  } else {
    const pctStr = (maxPct * 100).toLocaleString("pt-BR", { maximumFractionDigits: 3 });
    par(
      maxPct < 0.001
        ? `A diferença é praticamente zero (no máximo ${pctStr}%). Ou seja, a base de vendas desta planilha é a mesma do dashboard. O que é aproximado é só a DATA em que o dinheiro entra e a TAXA do cartão (item 2).`
        : `A diferença é de no máximo ${pctStr}%. A base de vendas é a do dashboard; o aproximado é a DATA em que o dinheiro entra e a TAXA do cartão (item 2).`,
      { bold: true }
    );
  }
  const fechadas = String(d.info.LOJAS_FECHADAS ?? "");
  if (fechadas) {
    par(`Observação: esta conta inclui lojas que já fecharam (${fechadas}), porque as parcelas delas ainda caíram no período. O total da rede no dashboard mostra só as lojas ativas e soma o e-commerce, por isso o número da tela não é igual ao desta planilha.`);
  }

  h2("4.  O que NÃO está nesta planilha", "C55A11");
  item("Vendas do site", "O e-commerce é pago no próprio site, fora do sistema das lojas. Não temos lá a forma de pagamento nem as parcelas, então ele não entra aqui.");
  item("Vales e brindes", `Vale-presente, vale-troca, vale-produto e brindes não são dinheiro novo entrando, então ficaram de fora (R$ ${br0(Number(d.info.EXCLUIDO_VALES ?? 0))} no período).`);
  item("Antecipação", "Se a empresa antecipa os recebíveis do cartão, o dinheiro entra ANTES do que aparece aqui, e com um desconto maior. A planilha não considera antecipação.");
  item("Outros custos", "Aluguel de maquininha e estornos de cartão (chargeback) não estão descontados.");

  if (d.hoje && String(d.info.FIM ?? "") >= d.hoje) {
    h2("5.  Atenção ao final do período", "C55A11");
    par(`Os dados vão até ${brData(d.hoje)}. Por isso o mês atual está incompleto e os meses seguintes aparecem bem mais baixos: eles só têm parcelas de vendas já feitas, porque as vendas futuras ainda não aconteceram. NÃO é queda de vendas.`, { bold: true });
    const resto = Number(d.info.RESTO_BRUTO ?? 0);
    if (resto > 0) {
      par(`Das vendas já feitas, cerca de R$ ${br0(resto)} (antes da taxa) ainda vão entrar só depois do período.`);
    }
  }

  h2("6.  O que tem em cada aba");
  item("Visão geral", `Quanto entra por mês, já sem a taxa do cartão${d.anos.length > 1 ? `, com ${d.anos.join(" e ")} lado a lado` : ""}.`);
  item(d.anos.join("  e  "), "O mesmo valor aberto por tipo: dinheiro, PIX, débito, crédito à vista e crédito parcelado em 30, 60, 90, 120, 150 e 180 dias; depois as taxas e o total líquido. A linha 'situação' indica: realizado* = mês que já passou (valor estimado), parcial = mês atual, a receber = mês futuro.");
  item("Venda por forma de pgto  e  % por forma de pgto", "Como os clientes pagaram em cada mês de VENDA: em reais (primeira aba) e em % do total (segunda aba — ex.: quanto da venda foi PIX, débito, crédito à vista ou parcelado). Também mostra quantos dias, em média, o dinheiro levou para entrar.");
  item("Premissas", "As taxas do cartão (células amarelas — pode alterar) e as regras técnicas usadas na conta.");

  h2("7.  Palavras que aparecem na planilha");
  item("Bruto", "Valor da venda, antes de a operadora descontar a taxa.");
  item("Líquido", "O que sobra depois da taxa — o que de fato entra na conta.");
  item("Taxa da operadora", "O que a empresa da maquininha (Rede, Cielo, Stone…) cobra em cada venda no cartão.");
  item("D+1", "Um dia útil depois da venda (é quando o débito cai).");
  item("Parcela de 60 dias", "A 2ª parcela de uma compra parcelada, que cai uns 2 meses depois da venda. A de 90 dias é a 3ª, e assim por diante.");
  item("Realizado*", "Mês que já passou. O asterisco lembra que a data exata e a taxa são estimadas (item 2).");
  lp.pageSetup = { orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
}
