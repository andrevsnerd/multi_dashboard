/** Formatação da Projeção Financeira. Soma exata, arredonda só aqui. */

const int = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
const dec2 = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Inteiro com separador de milhar; zero vira traço (célula vazia lê melhor numa grade de meses). */
export function n0(v: number | null | undefined, zero = "—"): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const r = Math.round(v);
  if (r === 0) return zero;
  return int.format(r);
}

export function brl(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `R$ ${int.format(Math.round(v))}`;
}

/** R$ 1,25 mi / R$ 352 mil — para KPI e rótulo de gráfico. */
export function brlCurto(v: number): string {
  const a = Math.abs(v);
  const sinal = v < 0 ? "−" : "";
  if (a >= 1_000_000) return `${sinal}R$ ${(a / 1_000_000).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} mi`;
  if (a >= 1_000) return `${sinal}R$ ${Math.round(a / 1_000).toLocaleString("pt-BR")} mil`;
  return `${sinal}R$ ${Math.round(a).toLocaleString("pt-BR")}`;
}

export function custo(v: number): string {
  return `R$ ${dec2.format(v)}`;
}

export function pct(v: number, casas = 1): string {
  const s = (v * 100).toLocaleString("pt-BR", { minimumFractionDigits: casas, maximumFractionDigits: casas });
  return `${v > 0 ? "+" : ""}${s}%`;
}

export function dataBr(iso: string | null | undefined): string {
  if (!iso) return "—";
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(2, 4)}`;
}

export function dataCurta(iso: string | null | undefined): string {
  if (!iso) return "—";
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
}

const MES = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];
export function mesAno(ym: string): string {
  return `${MES[Number(ym.slice(5, 7)) - 1]}/${ym.slice(2, 4)}`;
}
