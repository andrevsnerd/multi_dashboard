/**
 * Gráficos NATIVOS do Excel num arquivo gerado pelo exceljs (que não desenha gráfico).
 *
 * Recebe o buffer do `wb.xlsx.writeBuffer()` e injeta, por aba, um drawing com gráficos de
 * barra/coluna que apontam para células da planilha (sem cache: o Excel desenha ao abrir,
 * a partir das fórmulas — se o usuário muda uma taxa, o gráfico acompanha).
 *
 * Uso: export de Contas a receber. É genérico; serve para qualquer export que precise de
 * gráfico de barra (agrupado, empilhado ou 100%).
 */

export interface NativeChartSeries {
  /** Célula com o nome da série, ex.: `'2025'!$A$30` (use `cellRef`). */
  nameRef: string;
  /** Faixa das categorias, ex.: `'2025'!$B$4:$M$4`. */
  catRef: string;
  /** Faixa dos valores. */
  valRef: string;
  /** Cor RGB sem "#", ex.: "1F3864". */
  color: string;
}

export interface NativeChartSpec {
  /** Nome da aba onde o gráfico fica. */
  sheet: string;
  /** Canto superior esquerdo e inferior direito, em coluna/linha 0-based. */
  from: { col: number; row: number };
  to: { col: number; row: number };
  /** "col" = colunas verticais; "bar" = barras horizontais. */
  dir: "col" | "bar";
  grouping: "clustered" | "stacked" | "percentStacked";
  series: NativeChartSeries[];
  /** Formato do eixo de valores (default "#,##0"). */
  valFmt?: string;
  /** Mostra o valor em cada barra com este formato (ex.: "0%"). */
  dataLabelsFmt?: string;
  /** Inverte a ordem das categorias (útil em barra horizontal: 1ª categoria em cima). */
  reverseCats?: boolean;
  gapWidth?: number;
}

/** Referência absoluta de célula/faixa com o nome da aba entre aspas. */
export function cellRef(sheet: string, col1: number, row1: number, col2?: number, row2?: number): string {
  const s = `'${sheet.replace(/'/g, "''")}'`;
  const a = `$${colLetter(col1)}$${row1}`;
  if (col2 === undefined || row2 === undefined) return `${s}!${a}`;
  return `${s}!${a}:$${colLetter(col2)}$${row2}`;
}

/** 1 → "A", 27 → "AA". */
export function colLetter(n: number): string {
  let s = "";
  let x = n;
  while (x > 0) {
    const r = (x - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    x = Math.floor((x - 1) / 26);
  }
  return s;
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const unesc = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function chartXml(spec: NativeChartSpec): string {
  const catPos = spec.dir === "col" ? "b" : "l";
  const valPos = spec.dir === "col" ? "l" : "b";
  const overlap = spec.grouping === "clustered" ? -10 : 100;
  const series = spec.series
    .map(
      (s, i) => `<c:ser><c:idx val="${i}"/><c:order val="${i}"/>
<c:tx><c:strRef><c:f>${esc(s.nameRef)}</c:f></c:strRef></c:tx>
<c:spPr><a:solidFill><a:srgbClr val="${s.color}"/></a:solidFill><a:ln><a:solidFill><a:srgbClr val="${s.color}"/></a:solidFill></a:ln></c:spPr>
<c:invertIfNegative val="0"/>
<c:cat><c:strRef><c:f>${esc(s.catRef)}</c:f></c:strRef></c:cat>
<c:val><c:numRef><c:f>${esc(s.valRef)}</c:f></c:numRef></c:val>
</c:ser>`
    )
    .join("");
  const dLbls = spec.dataLabelsFmt
    ? `<c:dLbls><c:numFmt formatCode="${esc(spec.dataLabelsFmt)}" sourceLinked="0"/><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:defRPr></a:pPr><a:endParaRPr lang="pt-BR"/></a:p></c:txPr><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>`
    : "";
  const txt = (sz: number) =>
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${sz}"><a:solidFill><a:srgbClr val="595959"/></a:solidFill></a:defRPr></a:pPr><a:endParaRPr lang="pt-BR"/></a:p></c:txPr>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<c:roundedCorners val="0"/>
<c:chart>
<c:autoTitleDeleted val="1"/>
<c:plotArea><c:layout/>
<c:barChart><c:barDir val="${spec.dir}"/><c:grouping val="${spec.grouping}"/><c:varyColors val="0"/>
${series}${dLbls}
<c:gapWidth val="${spec.gapWidth ?? 60}"/><c:overlap val="${overlap}"/>
<c:axId val="111"/><c:axId val="222"/></c:barChart>
<c:catAx><c:axId val="111"/><c:scaling><c:orientation val="${spec.reverseCats ? "maxMin" : "minMax"}"/></c:scaling><c:delete val="0"/><c:axPos val="${catPos}"/><c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:ln><a:solidFill><a:srgbClr val="BFBFBF"/></a:solidFill></a:ln></c:spPr>${txt(900)}<c:crossAx val="222"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>
<c:valAx><c:axId val="222"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${valPos}"/><c:numFmt formatCode="${esc(spec.valFmt ?? "#,##0")}" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:ln><a:noFill/></a:ln></c:spPr>${txt(900)}<c:crossAx val="111"/><c:crosses val="${spec.reverseCats ? "max" : "autoZero"}"/><c:crossBetween val="between"/></c:valAx>
</c:plotArea>
<c:legend><c:legendPos val="t"/><c:overlay val="0"/>${txt(900)}</c:legend>
<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/>
</c:chart>
<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln><a:solidFill><a:srgbClr val="D9D9D9"/></a:solidFill></a:ln></c:spPr>
</c:chartSpace>`;
}

function drawingXml(anchors: { spec: NativeChartSpec; rid: string; id: number }[]): string {
  const body = anchors
    .map(
      ({ spec, rid, id }) => `<xdr:twoCellAnchor editAs="oneCell">
<xdr:from><xdr:col>${spec.from.col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${spec.from.row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>
<xdr:to><xdr:col>${spec.to.col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${spec.to.row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>
<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${id + 1}" name="Gráfico ${id}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>
<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>
<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="${rid}"/></a:graphicData></a:graphic>
</xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${body}</xdr:wsDr>`;
}

const REL_DRAWING = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing";
const REL_CHART = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart";
const CT_DRAWING = "application/vnd.openxmlformats-officedocument.drawing+xml";
const CT_CHART = "application/vnd.openxmlformats-officedocument.drawingml.chart+xml";

/** Injeta os gráficos e devolve o arquivo novo. Aba sem gráfico fica intacta. */
export async function addNativeCharts(
  buffer: ArrayBuffer | Uint8Array,
  charts: NativeChartSpec[]
): Promise<Uint8Array> {
  const JSZipMod = await import("jszip");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const JSZip = (JSZipMod as any).default ?? JSZipMod;
  const zip = await JSZip.loadAsync(buffer);
  if (charts.length === 0) return zip.generateAsync({ type: "uint8array" });

  const workbookXml: string = await zip.file("xl/workbook.xml").async("string");
  const wbRels: string = await zip.file("xl/_rels/workbook.xml.rels").async("string");
  const sheetPath = new Map<string, string>();
  for (const tag of workbookXml.match(/<sheet\b[^>]*\/>/g) ?? []) {
    const name = /\bname="([^"]*)"/.exec(tag)?.[1];
    const rid = /\br:id="([^"]*)"/.exec(tag)?.[1];
    if (!name || !rid) continue;
    const rel = new RegExp(`<Relationship\\b[^>]*Id="${rid}"[^>]*/>`).exec(wbRels)?.[0] ?? "";
    const target = /Target="([^"]*)"/.exec(rel)?.[1];
    if (target) sheetPath.set(unesc(name), `xl/${target.replace(/^\/?xl\//, "").replace(/^\//, "")}`);
  }

  let ct: string = await zip.file("[Content_Types].xml").async("string");
  const existentes = Object.keys(zip.files);
  let nDrawing = existentes.filter((f) => /^xl\/drawings\/drawing\d+\.xml$/.test(f)).length;
  let nChart = existentes.filter((f) => /^xl\/charts\/chart\d+\.xml$/.test(f)).length;
  const overrides: string[] = [];

  const porAba = new Map<string, NativeChartSpec[]>();
  charts.forEach((c) => porAba.set(c.sheet, [...(porAba.get(c.sheet) ?? []), c]));

  for (const [aba, specs] of porAba) {
    const path = sheetPath.get(aba);
    if (!path || !zip.file(path)) continue;
    nDrawing += 1;
    const drawingName = `drawing${nDrawing}.xml`;
    const anchors: { spec: NativeChartSpec; rid: string; id: number }[] = [];
    const drawingRels: string[] = [];
    specs.forEach((spec, i) => {
      nChart += 1;
      const chartName = `chart${nChart}.xml`;
      zip.file(`xl/charts/${chartName}`, chartXml(spec));
      overrides.push(`<Override PartName="/xl/charts/${chartName}" ContentType="${CT_CHART}"/>`);
      const rid = `rId${i + 1}`;
      drawingRels.push(`<Relationship Id="${rid}" Type="${REL_CHART}" Target="../charts/${chartName}"/>`);
      anchors.push({ spec, rid, id: i + 1 });
    });
    zip.file(`xl/drawings/${drawingName}`, drawingXml(anchors));
    zip.file(
      `xl/drawings/_rels/${drawingName}.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${drawingRels.join("")}</Relationships>`
    );
    overrides.push(`<Override PartName="/xl/drawings/${drawingName}" ContentType="${CT_DRAWING}"/>`);

    // rels da aba → drawing
    const sheetFile = path.split("/").pop()!;
    const relsPath = path.replace(sheetFile, `_rels/${sheetFile}.rels`);
    const ridDrawing = `rIdNativeDrawing${nDrawing}`;
    const relEntry = `<Relationship Id="${ridDrawing}" Type="${REL_DRAWING}" Target="../drawings/${drawingName}"/>`;
    const relsAtual: string | null = zip.file(relsPath) ? await zip.file(relsPath).async("string") : null;
    zip.file(
      relsPath,
      relsAtual
        ? relsAtual.replace("</Relationships>", `${relEntry}</Relationships>`)
        : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relEntry}</Relationships>`
    );

    // <drawing r:id> na posição certa do CT_Worksheet (antes de legacyDrawing/tableParts/extLst)
    let sx: string = await zip.file(path).async("string");
    if (!/xmlns:r=/.test(sx.slice(0, 1000))) {
      sx = sx.replace(
        /<worksheet\b/,
        '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
      );
    }
    const tag = `<drawing r:id="${ridDrawing}"/>`;
    const marcos = ["<legacyDrawing", "<legacyDrawingHF", "<picture", "<oleObjects", "<controls", "<webPublishItems", "<tableParts", "<extLst", "</worksheet>"];
    const pos = marcos.map((m) => sx.indexOf(m)).filter((i) => i >= 0).sort((a, b) => a - b)[0];
    sx = sx.slice(0, pos) + tag + sx.slice(pos);
    zip.file(path, sx);
  }

  ct = ct.replace("</Types>", `${overrides.join("")}</Types>`);
  zip.file("[Content_Types].xml", ct);
  return zip.generateAsync({ type: "uint8array" });
}
