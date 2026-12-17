/**
 * Leitura da planilha "fornecedor-geral" (aba "Salete + Outros Fornecedores") exatamente como o
 * financeiro envia: cabeçalho na linha que tiver "Data Caixa" e "Valor", data da posição na
 * célula de data logo acima do cabeçalho (C4 no arquivo de 17/12/2026).
 *
 * Roda no NAVEGADOR (o arquivo tem ~3 MB e 34 mil linhas; o servidor recebe só o que interessa
 * ao fluxo). As colunas são achadas pelo NOME, não pela posição — coluna nova ou trocada de
 * lugar não quebra a leitura. A coluna sem título logo depois de "Matriz" é a loja/centro.
 *
 * Datas: lidas pelo número serial do Excel (não por Date do JS), para o fuso do navegador não
 * puxar 01/07 para 30/06.
 */

import type * as XLSXType from "xlsx";

import type { LancamentoFornecedor } from "./tipos";

export interface LeituraFornecedor {
  lancamentos: LancamentoFornecedor[];
  dataReferencia: string | null;
  totalLinhas: number;
  ignoradas: number;
  /** Linhas fora da janela pedida (caixa antes de `desde`) — não são erro, só não vão. */
  foraDaJanela: number;
  aba: string;
}

function semAcento(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function chave(v: unknown): string {
  return semAcento(String(v ?? ""))
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function texto(v: unknown): string {
  return String(v ?? "").replace(/\s+/g, " ").trim();
}

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

/** Serial do Excel (ou texto dd/mm/aaaa) → YYYY-MM-DD. Ano < 2000 = data vazia da planilha. */
function dataIso(XLSX: typeof XLSXType, v: unknown): string | null {
  if (typeof v === "number" && Number.isFinite(v)) {
    const p = XLSX.SSF.parse_date_code(v);
    if (!p || p.y < 2000) return null;
    return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
  }
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const y = v.getFullYear();
    if (y < 2000) return null;
    return `${y}-${pad2(v.getMonth() + 1)}-${pad2(v.getDate())}`;
  }
  const s = texto(v);
  const br = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (br) {
    let y = Number(br[3]);
    if (y < 100) y += 2000;
    if (y < 2000) return null;
    return `${y}-${pad2(Number(br[2]))}-${pad2(Number(br[1]))}`;
  }
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso && Number(iso[1]) >= 2000) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  return null;
}

function numero(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = texto(v).replace(/R\$\s?/i, "").replace(/\s/g, "");
  if (!s) return null;
  // "-R$ 1.234,56" / "1,234.56"
  const neg = s.startsWith("-") || /^\(.*\)$/.test(s);
  const limpo = s.replace(/[()\-]/g, "");
  const br = /,\d{1,2}$/.test(limpo);
  const n = Number(br ? limpo.replace(/\./g, "").replace(",", ".") : limpo.replace(/,/g, ""));
  if (!Number.isFinite(n)) return null;
  return neg ? -n : n;
}

export function lerPlanilhaFornecedor(
  XLSX: typeof XLSXType,
  buffer: ArrayBuffer,
  opts: { desde: string }
): LeituraFornecedor {
  const wb = XLSX.read(buffer, { type: "array", cellDates: false });
  // A aba é a que tiver o cabeçalho; na prática, a primeira.
  for (const nome of wb.SheetNames) {
    const ws = wb.Sheets[nome];
    const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, blankrows: false, defval: null });
    const idxCab = rows.findIndex((r) => {
      const ks = (r ?? []).map(chave);
      return ks.includes("data caixa") && ks.some((k) => k === "valor");
    });
    if (idxCab < 0) continue;

    const cab = rows[idxCab].map(chave);
    const col = (...nomes: string[]) => cab.findIndex((k) => nomes.includes(k));
    const cDataComp = col("data competencia");
    const cDataCaixa = col("data caixa");
    const cValor = col("valor");
    const cColecao = col("colecao");
    const cDescricao = col("descricao despesa", "descricao");
    const cMatriz = col("matriz");
    const cClassif = col("classificacao");
    const cForma = col("forma de pgto", "forma de pagamento");
    const cStatus = col("status");
    // Coluna sem título logo depois de "Matriz" = loja/centro (BARRA SHOPPING, Corporativo…).
    const cLoja = cMatriz >= 0 && !cab[cMatriz + 1] ? cMatriz + 1 : -1;

    if (cDataCaixa < 0 || cValor < 0) continue;

    // Data da posição: a primeira data nas linhas acima do cabeçalho.
    let dataReferencia: string | null = null;
    for (let i = 0; i < idxCab && !dataReferencia; i += 1) {
      for (const v of rows[i] ?? []) {
        const d = dataIso(XLSX, v);
        if (d) {
          dataReferencia = d;
          break;
        }
      }
    }

    const lancamentos: LancamentoFornecedor[] = [];
    let ignoradas = 0;
    let foraDaJanela = 0;
    let total = 0;
    for (let i = idxCab + 1; i < rows.length; i += 1) {
      const r = rows[i] ?? [];
      if (!r.some((v) => v !== null && v !== "")) continue;
      total += 1;
      const dataCaixa = dataIso(XLSX, r[cDataCaixa]);
      const valor = numero(r[cValor]);
      if (!dataCaixa || valor === null || valor === 0) {
        ignoradas += 1;
        continue;
      }
      if (dataCaixa < opts.desde) {
        foraDaJanela += 1;
        continue;
      }
      const status = chave(cStatus >= 0 ? r[cStatus] : "") === "pago" ? "PAGO" : "PENDENTE";
      lancamentos.push({
        dataCaixa,
        dataCompetencia: cDataComp >= 0 ? dataIso(XLSX, r[cDataComp]) : null,
        // A planilha grava a saída negativa; aqui saída é positiva (crédito fica negativo).
        valor: Math.round(-valor * 100) / 100,
        status,
        classificacao: cClassif >= 0 ? texto(r[cClassif]) : "",
        colecao: cColecao >= 0 ? texto(r[cColecao]) : "",
        descricao: cDescricao >= 0 ? texto(r[cDescricao]).slice(0, 300) : "",
        matriz: cMatriz >= 0 ? texto(r[cMatriz]) : "",
        loja: cLoja >= 0 ? texto(r[cLoja]) : "",
        formaPgto: cForma >= 0 ? texto(r[cForma]) : "",
      });
    }
    return { lancamentos, dataReferencia, totalLinhas: total, ignoradas, foraDaJanela, aba: nome };
  }
  throw new Error('Não achei o cabeçalho com "Data Caixa" e "Valor" em nenhuma aba do arquivo.');
}
