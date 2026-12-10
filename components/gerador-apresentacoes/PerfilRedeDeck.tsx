"use client";

import { Fragment, type ReactNode, type RefObject } from "react";

import { presentationBrandName } from "@/lib/presentations/brand";
import type {
  PerfilColecaoRow,
  PerfilDimMix,
  PerfilHeatDetalhe,
  PerfilHeatRow,
  PerfilInicioTendencia,
  PerfilMonthPoint,
  PerfilProdutoTop,
  PerfilRedePayload,
  PerfilStoreSection,
  PerfilSubgrupoLinha,
  PerfilSubgrupoMatriz,
  PerfilTecidoSemestre,
} from "@/lib/repositories/perfilRedePresentation";

import styles from "./PerfilRedeDeck.module.css";

/**
 * Deck "Perfil da Rede e das Lojas". Mesmo DESIGN do Top Produtos (página 1280×905 =
 * A4 paisagem, coral, cabeçalho com chips, rodapé numerado), conteúdo próprio:
 *
 *   REDE  capa · lojas lado a lado · crescimento · top 10 · perfil do cliente ·
 *         3 páginas "onde cada coisa vende mais" (heatmaps loja × item) ·
 *         tecido por semestre · o que sobe e o que cai · coleções (mais / menos) ·
 *         coleção × loja
 *   LOJA  abertura (números + história) · top 10 · perfil vs rede · tendências e coleções
 *
 * Gráficos em SVG/HTML estático (o PDF rasteriza cada <section data-pdf-slide>).
 */

interface PerfilRedeDeckProps {
  report: PerfilRedePayload;
  logoDataUrl: string | null;
  coverDataUrl: string | null;
  coverTitle?: string;
  companyName: string;
  deckRef?: RefObject<HTMLDivElement | null>;
}

const SLIDE_W = 1280;
const SLIDE_H = 905;

const CORAL = "#ff7983";
const PRIOR = "#e2d8d6";

// ---------- formatação ----------
function fmtBRL(v: number): string {
  return v.toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });
}
function fmtBRL2(v: number): string {
  return v.toLocaleString("pt-BR", { style: "currency", currency: "BRL", minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtCompact(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e6) return `R$ ${(v / 1e6).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} mi`;
  if (a >= 1e3) return `R$ ${(v / 1e3).toLocaleString("pt-BR", { maximumFractionDigits: 0 })} mil`;
  return `R$ ${Math.round(v)}`;
}
function fmtInt(v: number): string {
  return Math.round(v).toLocaleString("pt-BR");
}
function fmtPct(v: number, d = 1): string {
  return `${v.toLocaleString("pt-BR", { minimumFractionDigits: d, maximumFractionDigits: d })}%`;
}
function fmtSigned(v: number, d = 1, suffix = "%"): string {
  const s = v.toLocaleString("pt-BR", { minimumFractionDigits: d, maximumFractionDigits: d });
  return `${v > 0 ? "+" : ""}${s}${suffix}`;
}
function fmtIdx(v: number): string {
  return `${v.toLocaleString("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}×`;
}
function pad2(v: number): string {
  return String(v).padStart(2, "0");
}
function cap(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : s;
}

// ---------- cor do heatmap (divergente: coral acima da rede, azul abaixo, cinza = igual) ----------
function mix(a: string, b: string, t: number): string {
  const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16));
  const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16));
  return `#${pa.map((x, i) => Math.round(x + (pb[i]! - x) * t).toString(16).padStart(2, "0")).join("")}`;
}
const HEAT_MID = "#f5f0ef";
function heatBg(index: number, share: number): string {
  if (share <= 0) return "#fcfaf9";
  if (index >= 1) return mix(HEAT_MID, "#ff6f7b", Math.min(1, (index - 1) / 1.3));
  return mix(HEAT_MID, "#8fb2dc", Math.min(1, (1 - index) / 0.6));
}

// ---------- peças reutilizáveis ----------
function GrowthPill({ value, abertura }: { value: number | null; abertura?: string | null }) {
  if (value === null) {
    return <span className={`${styles.pill} ${styles.pillFlat}`}>{abertura ? `desde ${abertura}` : "—"}</span>;
  }
  const cls = value > 1 ? styles.pillUp : value < -1 ? styles.pillDown : styles.pillFlat;
  return (
    <span className={`${styles.pill} ${cls}`}>
      {value > 1 ? "▲ " : value < -1 ? "▼ " : ""}
      {fmtSigned(value)}
    </span>
  );
}

/** Até 3 linhas de grade em valores redondos (1/2/2,5/5 × 10^k) abaixo do máximo. */
function niceTicks(max: number): number[] {
  const raw = max / 3;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = step; v <= max * 1.0001; v += step) out.push(v);
  return out;
}

/** Barra com topo arredondado (4px) ancorada na base. */
function barPath(x: number, y: number, w: number, h: number, r = 3): string {
  if (h <= 0) return "";
  const rr = Math.min(r, w / 2, h);
  return `M${x},${y + h} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${y + h} Z`;
}

/**
 * Ano recente × ano anterior, mês a mês (barras pareadas). Usa os meses do período
 * que têm o mesmo mês do ano anterior; sem isso, cai em barras simples.
 */
/** "caindo desde mai/26" — 1º mês da sequência abaixo/acima do mesmo mês do ano anterior. */
function InicioTxt({ inicio, subindo }: { inicio: PerfilInicioTendencia | null; subindo: boolean }) {
  if (!inicio) return null;
  const [verbo, passado, volta] = subindo ? ["subindo", "subiu", "voltou a cair"] : ["caindo", "caiu", "voltou a subir"];
  let txt: ReactNode;
  if (inicio.ate && inicio.ate === inicio.desde) {
    txt = (
      <>
        {passado} só em <b>{inicio.desde}</b>, depois {volta}
      </>
    );
  } else if (inicio.ate) {
    txt = (
      <>
        {passado} de <b>{inicio.desde}</b> a {inicio.ate}, depois {volta}
      </>
    );
  } else {
    txt = (
      <>
        {verbo} desde <b>{inicio.desde}</b>
        {inicio.desdeInicio ? " ou antes" : ""}
      </>
    );
  }
  return <div className={styles.mvWhen}>{txt}</div>;
}

function YoYChart({
  months,
  width,
  height,
  compact = false,
}: {
  months: PerfilMonthPoint[];
  width: number;
  height: number;
  compact?: boolean;
}) {
  const paired = months.filter((m) => m.anoAnterior !== null).slice(-12);
  const pts = paired.length > 0 ? paired : months.slice(-12);
  const hasPrior = paired.length > 0;
  const max = Math.max(1, ...pts.flatMap((p) => [p.faturamento, p.anoAnterior ?? 0]));
  const padL = compact ? 0 : 58;
  const padB = compact ? 14 : 34;
  const padT = compact ? 2 : 8;
  const plotH = height - padB - padT;
  const slot = (width - padL) / pts.length;
  const barW = Math.max(3, Math.min(compact ? 9 : 20, slot * (hasPrior ? 0.34 : 0.55)));
  const y = (v: number) => padT + plotH - (Math.max(0, v) / max) * plotH;
  const grid = compact ? [] : niceTicks(max);
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} style={{ display: "block" }}>
      {grid.map((g) => (
        <g key={g}>
          <line x1={padL} x2={width} y1={y(g)} y2={y(g)} stroke="#f1e9e7" strokeWidth={1} />
          <text x={padL - 8} y={y(g) + 3} textAnchor="end" fontSize={9} fill="#a2918e" fontFamily="Poppins, sans-serif">
            {fmtCompact(g)}
          </text>
        </g>
      ))}
      <line x1={padL} x2={width} y1={padT + plotH} y2={padT + plotH} stroke="#cdbebb" strokeWidth={1} />
      {pts.map((p, i) => {
        const cx = padL + i * slot + slot / 2;
        const prior = p.anoAnterior ?? 0;
        const growth = hasPrior && prior > 0 ? ((p.faturamento - prior) / prior) * 100 : null;
        return (
          <g key={p.month}>
            {hasPrior ? (
              <path d={barPath(cx - barW - 1, y(prior), barW, padT + plotH - y(prior))} fill={PRIOR} />
            ) : null}
            <path
              d={barPath(hasPrior ? cx + 1 : cx - barW / 2, y(p.faturamento), barW, padT + plotH - y(p.faturamento))}
              fill={CORAL}
            />
            {!compact || i === 0 || i === pts.length - 1 ? (
              <text
                x={cx}
                y={padT + plotH + (compact ? 11 : 14)}
                textAnchor="middle"
                fontSize={compact ? 8 : 9.5}
                fill="#8e7e7b"
                fontFamily="Poppins, sans-serif"
              >
                {p.label}
              </text>
            ) : null}
            {!compact && growth !== null ? (
              <text
                x={cx}
                y={padT + plotH + 28}
                textAnchor="middle"
                fontSize={8.5}
                fontWeight={600}
                fill={growth >= 0 ? "#b8323f" : "#3f6593"}
                fontFamily="Poppins, sans-serif"
              >
                {fmtSigned(growth, 0)}
              </text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

function YoYLegend({ months, comparacao }: { months: PerfilMonthPoint[]; comparacao: PerfilRedePayload["comparacao"] }) {
  const hasPrior = months.some((m) => m.anoAnterior !== null);
  return (
    <div className={styles.legend}>
      <span>
        <i style={{ background: CORAL }} />
        {comparacao.recenteLabel}
      </span>
      {hasPrior ? (
        <span>
          <i style={{ background: PRIOR }} />
          {comparacao.baseLabel} (mesmo mês, ano anterior)
        </span>
      ) : null}
    </div>
  );
}

/** Painel de mix. Rede: barra + variação em pp. Loja: barra da loja + marca da rede + índice. */
function MixPanel({ dim, mode }: { dim: PerfilDimMix; mode: "rede" | "loja" }) {
  // "Outros" (cauda somada) não entra na escala, senão encolhe todo o resto.
  const max = Math.max(
    1,
    ...dim.items
      .filter((i) => i.key !== "__outros__")
      .map((i) => Math.max(i.share, mode === "loja" ? i.redeShare : 0))
  );
  return (
    <div className={styles.panel}>
      <div className={styles.panelHead}>
        <b>{dim.label}</b>
        <span>{mode === "rede" ? "% fat. · var. ano" : "% loja · × rede"}</span>
      </div>
      {dim.items.map((it) => {
        const other = it.key === "__outros__";
        const hi = it.index >= 1.25 && it.share >= 3;
        const lo = it.index > 0 && it.index <= 0.75 && it.redeShare >= 3;
        return (
          <div key={it.key} className={styles.mx}>
            <div className={`${styles.mxLabel} ${other ? styles.other : ""}`}>
              {it.swatch ? (
                <span
                  className={`${styles.sw} ${it.swatch === "conic" ? styles.swMulti : ""}`}
                  style={it.swatch === "conic" ? undefined : { background: it.swatch }}
                />
              ) : null}
              {it.label}
            </div>
            <div className={styles.mxBar}>
              <span
                className={hi && mode === "loja" ? styles.hi : ""}
                style={{ width: `${Math.min(100, (it.share / max) * 100)}%`, opacity: other ? 0.45 : 1 }}
              />
              {mode === "loja" && !other ? <i style={{ left: `calc(${(it.redeShare / max) * 100}% - 1px)` }} /> : null}
            </div>
            <div className={styles.mxVal}>{fmtPct(it.share)}</div>
            {mode === "rede" ? (
              <div className={`${styles.mxDelta} ${it.deltaPp !== null && it.deltaPp >= 1.5 ? styles.hiTxt : it.deltaPp !== null && it.deltaPp <= -1.5 ? styles.loTxt : ""}`}>
                {it.deltaPp === null || other ? "" : fmtSigned(it.deltaPp, 1, " pp")}
              </div>
            ) : (
              <div className={`${styles.mxDelta} ${hi ? styles.hiTxt : lo ? styles.loTxt : ""}`}>
                {other || it.redeShare <= 0 ? "" : fmtIdx(it.index)}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Heatmap item × loja (célula = % do item no mix da loja; cor = acima/abaixo da rede). */
function Heatmap({
  title,
  sub,
  rows,
  stores,
  rowHeight,
  labelWidth = 150,
  pctDigits = 1,
}: {
  title: string;
  sub: string;
  rows: PerfilHeatRow[];
  stores: string[];
  rowHeight: number;
  labelWidth?: number;
  pctDigits?: number;
}) {
  const cols = `${labelWidth}px ${rows.some((r) => r.detalhe) ? 112 : 56}px repeat(${stores.length}, 1fr)`;
  return (
    <div>
      <div className={styles.hmTitle}>{title}</div>
      <div className={styles.hmSub}>{sub}</div>
      <div
        className={styles.hm}
        style={{ gridTemplateColumns: cols, gridTemplateRows: "30px", gridAutoRows: `${rowHeight}px` }}
      >
        <div className={`${styles.hmH} ${styles.left}`} style={{ height: 30 }}>
          Item
        </div>
        <div className={styles.hmH} style={{ height: 30 }}>
          Rede
        </div>
        {stores.map((s) => (
          <div key={s} className={styles.hmH} style={{ height: 30 }}>
            {s}
          </div>
        ))}
        {rows.map((r) => (
          <Fragment key={r.key}>
            <div className={styles.hmL}>
              {r.swatch ? (
                <span
                  className={`${styles.sw} ${r.swatch === "conic" ? styles.swMulti : ""}`}
                  style={r.swatch === "conic" ? undefined : { background: r.swatch }}
                />
              ) : null}
              {r.label}
            </div>
            <div className={`${styles.hmC} ${styles.rede} ${r.detalhe ? styles.hmDet : ""}`}>
              {r.detalhe ? <b>{fmtPct(r.redeShare, pctDigits)}</b> : fmtPct(r.redeShare, pctDigits)}
              <HeatDetalhe d={r.detalhe} />
            </div>
            {r.cells.map((c) => (
              <div
                key={c.store}
                className={`${styles.hmC} ${c.index >= 1.35 || (c.index > 0 && c.index <= 0.65) ? styles.strong : ""} ${
                  c.detalhe ? styles.hmDet : ""
                }`}
                style={{ background: heatBg(c.index, c.share) }}
              >
                {c.detalhe ? <b>{fmtPct(c.share, pctDigits)}</b> : c.share > 0 ? fmtPct(c.share, pctDigits) : "—"}
                <HeatDetalhe d={c.detalhe} />
              </div>
            ))}
          </Fragment>
        ))}
      </div>
    </div>
  );
}

/** Nome de subgrupo que cabe na célula: "Mousseline de Poliester" → "Mouss. Poliester". */
function subCurto(sub: string): string {
  return sub
    .replace(/^Mousseline de /i, "Mouss. ")
    .replace(/\s*\(([^)]+)\)/, " $1");
}

/** Dentro do peso da grade: subgrupo campeão e (P/M/G) tamanho campeão. */
function HeatDetalhe({ d }: { d?: PerfilHeatDetalhe }) {
  if (!d) return null;
  return (
    <>
      <span className={styles.hmSub1} title={d.subgrupo}>
        {subCurto(d.subgrupo)} <em>{fmtPct(d.subgrupoShare, 0)}</em>
      </span>
      {d.tamanho ? (
        <span className={styles.hmTam}>
          tam. <b>{d.tamanho}</b> <em>{fmtPct(d.tamanhoShare ?? 0, 0)}</em>
        </span>
      ) : null}
    </>
  );
}

const DECISAO_META = {
  REFORCAR: { label: "reforçar", bg: "#cdebd6", fg: "#0f5a2a" },
  MANTER: { label: "manter", bg: "#f5f0ef", fg: "#5b4d4a" },
  TIRAR: { label: "tirar", bg: "#f9cfd3", fg: "#8a1622" },
} as const;

/** Quantos meses o estoque dura: "3,8 meses", "1 mês", "2 anos+". */
function fmtCob(c: number | null): string {
  if (c === null) return "não vendeu";
  if (c >= 24) return "2 anos+";
  const v = c < 10 ? c.toFixed(1).replace(".", ",") : String(Math.round(c));
  return `${v} ${v === "1,0" || v === "1" ? "mês" : "meses"}`;
}

/** Subgrupo × loja: decisão (reforçar/manter/tirar) com a cobertura de estoque em meses. */
function SubDecisaoTable({
  rows,
  stores,
  rowHeight,
}: {
  rows: PerfilSubgrupoLinha[];
  stores: string[];
  rowHeight: number;
}) {
  const cols = `150px 128px repeat(${stores.length}, 1fr)`;
  return (
    <div
      className={styles.hm}
      style={{ gridTemplateColumns: cols, gridTemplateRows: "30px", gridAutoRows: `${rowHeight}px` }}
    >
      <div className={`${styles.hmH} ${styles.left}`}>Subgrupo</div>
      <div className={styles.hmH}>Rede · peças · dura</div>
      {stores.map((st) => (
        <div key={st} className={styles.hmH}>
          {st}
        </div>
      ))}
      {rows.map((r) => (
        <Fragment key={r.key}>
          <div className={styles.hmL}>{r.label}</div>
          <div className={`${styles.hmC} ${styles.rede} ${styles.sdRede}`}>
            {fmtInt(r.redeEstoque)} pç · {fmtCob(r.redeCobertura)}
          </div>
          {r.cells.map((c) => {
            const meta = c.decisao ? DECISAO_META[c.decisao] : null;
            return (
              <div
                key={c.store}
                className={`${styles.hmC} ${styles.sdCell}`}
                style={meta ? { background: meta.bg, color: meta.fg } : { background: "#fcfafa", color: "#c9bcb9" }}
              >
                {meta ? (
                  <>
                    <b>{meta.label}</b>
                    <span>{c.estoque > 0 || c.vendaMes > 0 ? fmtCob(c.cobertura) : ""}</span>
                  </>
                ) : (
                  "—"
                )}
              </div>
            );
          })}
        </Fragment>
      ))}
    </div>
  );
}

function HeatLegend() {
  return (
    <div className={styles.hmLegend}>
      <span>abaixo da rede</span>
      <i style={{ background: "#8fb2dc" }} />
      <i style={{ background: mix(HEAT_MID, "#8fb2dc", 0.5) }} />
      <i style={{ background: HEAT_MID }} />
      <i style={{ background: mix(HEAT_MID, "#ff6f7b", 0.5) }} />
      <i style={{ background: "#ff6f7b" }} />
      <span>acima da rede · célula = % do item no mix da loja</span>
    </div>
  );
}

function TecidoLegend({ ordem }: { ordem: PerfilRedePayload["tecidoOrdem"] }) {
  return (
    <div className={styles.tecLegend}>
      {ordem.map((o) => (
        <span key={o.key}>
          <i style={{ background: o.color }} />
          {o.label}
        </span>
      ))}
    </div>
  );
}

function HStack({ sem, colors }: { sem: PerfilTecidoSemestre; colors: Map<string, string> }) {
  if (!sem.comparavel) return <div className={styles.stackEmpty}>sem volume</div>;
  return (
    <div className={styles.stack}>
      {sem.slices
        .filter((s) => s.share > 0.3)
        .map((s) => (
          <span key={s.key} style={{ width: `${s.share}%`, background: colors.get(s.key) }} />
        ))}
    </div>
  );
}

function VStacks({
  semestres,
  colors,
  height,
}: {
  semestres: PerfilTecidoSemestre[];
  colors: Map<string, string>;
  height: number;
}) {
  return (
    <div className={styles.vstacks} style={{ gridTemplateColumns: `repeat(${semestres.length}, 1fr)` }}>
      {semestres.map((sem) => (
        <div key={sem.label}>
          {sem.comparavel ? (
            <div className={styles.vstack} style={{ height }}>
              {sem.slices
                .filter((s) => s.share > 0.3)
                .map((s) => (
                  <span key={s.key} style={{ height: `${s.share}%`, background: colors.get(s.key) }}>
                    {s.share >= 7 ? fmtPct(s.share, 0) : ""}
                  </span>
                ))}
            </div>
          ) : (
            <div className={styles.stackEmpty} style={{ height }}>
              sem volume
            </div>
          )}
          <div className={styles.vlabel}>
            {sem.label}
            {sem.foraDoPeriodo ? " ·" : ""}
          </div>
        </div>
      ))}
    </div>
  );
}

function ProdutosTable({ items, scopeWord }: { items: PerfilProdutoTop[]; scopeWord: string }) {
  return (
    <>
      <div className={`${styles.pr} ${styles.prHead}`}>
        <div>#</div>
        <div>Produto</div>
        <div>Grade</div>
        <div>Subgrupo · estampa</div>
        <div>Coleção</div>
        <div>Cores</div>
        <div>Líder = 100%</div>
        <div className={styles.tr}>Faturamento</div>
        <div className={styles.tr}>Peças</div>
        <div className={styles.tr}>% {scopeWord}</div>
      </div>
      <div className={styles.prRows}>
        {items.map((p) => (
          <div key={p.produto} className={`${styles.pr} ${styles.prRow} ${p.rank === 1 ? styles.top : ""}`}>
            <div className={styles.rk}>{pad2(p.rank)}</div>
            <div className={styles.nm}>
              <span className={styles.t}>{p.descricao}</span>
              <i>
                {p.produto} · {p.tipo}
              </i>
            </div>
            <div className={styles.cell}>{p.grade}</div>
            <div className={styles.cell}>
              <b>{p.subgrupo || "—"}</b>
              {p.estampa ? <em>{p.estampa}</em> : null}
            </div>
            <div className={styles.cell}>
              <b>{p.colecaoDesc || p.colecaoCode || "—"}</b>
              {p.colecaoDesc && p.colecaoCode ? <em>{p.colecaoCode}</em> : null}
            </div>
            <div className={styles.cell}>
              {p.cores} {p.cores === 1 ? "cor" : "cores"}
              {p.corTop ? <em>campeã: {cap(p.corTop)}</em> : null}
            </div>
            <div className={`${styles.bar} ${p.rank === 1 ? styles.strong : ""}`}>
              <span style={{ width: `${p.barPct}%` }} />
            </div>
            <div className={styles.num}>{fmtBRL(p.faturamento)}</div>
            <div className={styles.numSm}>{fmtInt(p.qtde)}</div>
            <div className={styles.numSm}>{fmtPct(p.perc)}</div>
          </div>
        ))}
      </div>
    </>
  );
}

function Story({ items }: { items: string[] }) {
  return (
    <div className={styles.story}>
      {items.map((t, i) => (
        <div key={i} className={styles.storyItem}>
          <u>{pad2(i + 1)}</u>
          <span>{t}</span>
        </div>
      ))}
    </div>
  );
}

function ColecoesTable({ rows, startRank }: { rows: PerfilColecaoRow[]; startRank: number }) {
  const max = Math.max(1, ...rows.map((r) => r.faturamento));
  return (
    <>
      <div className={`${styles.cl} ${styles.clHead}`}>
        <div>#</div>
        <div>Coleção · lançamento</div>
        <div className={styles.tr}>Faturamento</div>
        <div className={styles.tr}>% rede</div>
        <div className={styles.tr}>Média / mês</div>
        <div className={styles.tr}>Cresc. ano</div>
        <div>Onde mais se destaca</div>
      </div>
      <div className={styles.clRows}>
        {rows.map((c, i) => (
          <div key={c.code} className={`${styles.cl} ${styles.clRow}`}>
            <div className={styles.rk} style={{ fontSize: 15 }}>
              {pad2(startRank + i)}
            </div>
            <div>
              <div className={styles.clName}>
                {c.desc}
                <i>
                  {c.code}
                  {c.lancamento ? ` · desde ${c.lancamento}` : ""}
                  {` · ${c.produtos} ${c.produtos === 1 ? "produto" : "produtos"}`}
                </i>
              </div>
              <div className={styles.bar} style={{ height: 4, marginTop: 4 }}>
                <span style={{ width: `${(c.faturamento / max) * 100}%` }} />
              </div>
            </div>
            <div className={styles.num} style={{ fontSize: 12.5 }}>
              {fmtBRL(c.faturamento)}
            </div>
            <div className={styles.numSm}>{c.share > 0 && c.share < 0.05 ? "<0,1%" : fmtPct(c.share)}</div>
            <div className={styles.numSm}>
              {fmtBRL(c.mediaMensal)}
              <div className={styles.muted} style={{ fontSize: 8.5 }}>
                {c.mesesAtivos} {c.mesesAtivos === 1 ? "mês" : "meses"}
              </div>
            </div>
            <div className={styles.numSm}>
              {c.crescimento === null ? (
                <span className={styles.muted}>novo</span>
              ) : (
                <span className={c.crescimento >= 0 ? styles.up : styles.down} style={{ fontWeight: 600 }}>
                  {fmtSigned(c.crescimento, 0)}
                </span>
              )}
            </div>
            <div className={styles.cell}>
              {c.lojaDestaque && c.lojaDestaque.index >= 1.15 ? (
                <>
                  <b>{c.lojaDestaque.label}</b>
                  <em>
                    {fmtIdx(c.lojaDestaque.index)} o peso da rede · {fmtPct(c.lojaDestaque.share)} da loja
                  </em>
                </>
              ) : (
                <span className={styles.muted}>distribuída por igual</span>
              )}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

// ---------- deck ----------
export default function PerfilRedeDeck({
  report,
  logoDataUrl,
  coverDataUrl,
  coverTitle,
  companyName,
  deckRef,
}: PerfilRedeDeckProps) {
  const { period, comparacao, rede, stores, tecidoOrdem } = report;
  const brandName = presentationBrandName(companyName);
  const tecColors = new Map(tecidoOrdem.map((o) => [o.key, o.color]));
  const storeLabels = stores.map((s) => s.label);

  const titleRaw = (coverTitle?.trim() || "Perfil da rede").replace(/\s+/g, " ");
  const words = titleRaw.split(" ");
  const titleLead = words.slice(0, -1).join(" ");
  const titleTail = words.length > 1 ? words[words.length - 1] : titleRaw;

  const slideProps = {
    "data-pdf-slide": "",
    "data-pdf-width": String(SLIDE_W),
    "data-pdf-height": String(SLIDE_H),
  } as const;

  const mini = logoDataUrl ? (
    <img className={styles.mini} src={logoDataUrl} alt={brandName} />
  ) : (
    <span className={styles.miniWord}>{brandName}</span>
  );

  // Páginas montadas em ordem; o número sai da posição na lista.
  const pages: Array<{ key: string; titulo: string; section?: string; render: (n: number, total: number) => ReactNode }> = [];
  const footer = (n: number, total: number, section?: string) => (
    <div className={styles.fo}>
      <span>
        {brandName}  ·  {titleRaw}  ·  {period.label}
        {section ? `  ·  ${section}` : ""}
      </span>
      <b>
        {pad2(n)} / {pad2(total)}
      </b>
    </div>
  );
  const header = (eyebrow: string, title: ReactNode, sub: ReactNode, chips: ReactNode, fontSize = 27) => (
    <div className={styles.hd}>
      <div className={styles.ttl}>
        <span className={styles.eyebrow}>{eyebrow}</span>
        <h2 style={{ fontSize }}>
          {title}
          <small>{sub}</small>
        </h2>
      </div>
      <div className={styles.right}>
        {chips}
        {mini}
      </div>
    </div>
  );
  const chip = (label: string, value: ReactNode, coral = false) => (
    <div className={styles.chip}>
      <u>{label}</u>
      <strong className={coral ? styles.c : ""}>{value}</strong>
    </div>
  );
  const growthChip = (v: number | null) =>
    chip(
      "Crescimento no ano",
      v === null ? "—" : <span className={v >= 0 ? styles.up : styles.down}>{fmtSigned(v)}</span>
    );

  const heatSub = (h: { universo: string }) => `${h.universo} · ${period.label}`;

  // ================= REDE =================
  pages.push({
    key: "capa",
    titulo: "Capa",
    render: () => (
      <>
        <div className={styles.frame} />
        {coverDataUrl ? <img className={styles.model} src={coverDataUrl} alt="" /> : null}
        <div className={styles.cont}>
          {logoDataUrl ? (
            <img className={styles.logo} src={logoDataUrl} alt={brandName} />
          ) : (
            <span className={styles.wordmark}>{brandName}</span>
          )}
          <div className={styles.eyebrow}>Relatório de performance · rede e lojas</div>
          <h1>
            {titleLead}
            {titleLead ? <br /> : null}
            <em>{titleTail}</em>
          </h1>
          <div className={styles.month}>
            <div className={styles.rule} />
            <b>{period.label}</b>
            <span>{period.range}</span>
          </div>
          <div className={styles.lead}>
            A <b>visão geral da rede</b> e uma seção para <b>cada uma das {stores.length} lojas e canais ativos</b>:
            o que vende, como mudou e quais coleções seguram o resultado.
          </div>
        </div>
        <div className={styles.kpis}>
          <div className={styles.kpi}>
            <u>Faturamento</u>
            <strong>{fmtBRL(rede.faturamento)}</strong>
            <i>{period.duracao}</i>
          </div>
          <div className={styles.kpi}>
            <u>Peças</u>
            <strong>{fmtInt(rede.qtde)}</strong>
            <i>unidades líquidas</i>
          </div>
          <div className={styles.kpi}>
            <u>Crescimento</u>
            <strong>{rede.crescimento === null ? "—" : fmtSigned(rede.crescimento)}</strong>
            <i>{comparacao.label}</i>
          </div>
        </div>
        <div className={styles.foot}>
          Lojas ativas + e-commerce · lojas fechadas fora do relatório · comparação sempre ano contra ano
        </div>
      </>
    ),
  });

  pages.push({
    key: "lojas",
    titulo: "Lojas",
    section: "Visão geral",
    render: (n, total) => (
      <>
        {header(
          "Visão geral · rede",
          "A rede em uma página",
          <>
            Faturamento de cada loja no período e o crescimento {comparacao.label}. Ao lado, o que mais chama
            atenção — cada ponto é aprofundado nas páginas seguintes.
          </>,
          <>
            {chip("Faturamento", fmtBRL(rede.faturamento), true)}
            {chip("Peças", fmtInt(rede.qtde))}
            {growthChip(rede.crescimento)}
          </>
        )}
        <div className={styles.body}>
          <div className={styles.cols} style={{ gridTemplateColumns: "1.6fr 1fr" }}>
            <div className={styles.colBox}>
              <div className={`${styles.lj} ${styles.ljHead}`}>
                <div>#</div>
                <div>Loja</div>
                <div>Líder = 100%</div>
                <div className={styles.tr}>Faturamento</div>
                <div className={styles.tr}>% rede</div>
                <div className={styles.tr}>Preço médio</div>
                <div className={styles.tr}>Cresc. ano</div>
              </div>
              <div className={styles.ljRows}>
                {rede.lojas.map((l) => (
                  <div key={l.key} className={`${styles.lj} ${styles.ljRow} ${l.rank === 1 ? styles.first : ""}`}>
                    <div className={styles.rk} style={{ fontSize: 16 }}>
                      {pad2(l.rank)}
                    </div>
                    <div className={styles.ljName}>
                      {l.label}
                      <i>
                        {fmtInt(l.qtde)} peças{l.abertura ? ` · vende desde ${l.abertura}` : ""}
                      </i>
                    </div>
                    <div className={`${styles.bar} ${l.rank === 1 ? styles.strong : ""}`}>
                      <span style={{ width: `${l.barPct}%` }} />
                    </div>
                    <div className={styles.num}>{fmtBRL(l.faturamento)}</div>
                    <div className={styles.numSm}>{fmtPct(l.shareRede)}</div>
                    <div className={styles.numSm}>{fmtBRL2(l.precoMedio)}</div>
                    <div className={styles.tr}>
                      <GrowthPill value={l.crescimento} abertura={l.abertura} />
                    </div>
                  </div>
                ))}
              </div>
            </div>
            <div className={styles.colBox}>
              <div className={styles.boxTitle}>O que se destaca</div>
              <div className={styles.boxSub}>Leitura automática dos números do período</div>
              <Story items={rede.insights} />
            </div>
          </div>
        </div>
        {footer(n, total, "Visão geral")}
      </>
    ),
  });

  pages.push({
    key: "crescimento",
    titulo: "Crescimento",
    section: "Visão geral",
    render: (n, total) => (
      <>
        {header(
          "Crescimento · rede",
          "Mês a mês, ano contra ano",
          <>
            Cada mês do ano recente ao lado do mesmo mês do ano anterior — o número embaixo é a variação. Abaixo, o
            mesmo gráfico por loja.
          </>,
          <>
            {chip("Ano recente", fmtBRL(rede.months.slice(-12).reduce((s, m) => s + m.faturamento, 0)), true)}
            {chip(
              "Ano anterior",
              fmtBRL(rede.months.slice(-12).reduce((s, m) => s + (m.anoAnterior ?? 0), 0))
            )}
            {growthChip(rede.crescimento)}
          </>
        )}
        <div className={styles.body} style={{ paddingTop: 20 }}>
          <YoYLegend months={rede.months} comparacao={comparacao} />
          <div style={{ marginTop: 8 }}>
            <YoYChart months={rede.months} width={1160} height={250} />
          </div>
          <div className={styles.multi} style={{ marginTop: 16 }}>
            {stores.map((s) => (
              <div key={s.key} className={styles.multiCell}>
                <div className={styles.multiHead}>
                  <span>{s.label}</span>
                  <GrowthPill value={s.crescimento} abertura={s.abertura} />
                </div>
                <YoYChart months={s.months} width={368} height={62} compact />
              </div>
            ))}
          </div>
        </div>
        {footer(n, total, "Visão geral")}
      </>
    ),
  });

  pages.push({
    key: "top-rede",
    titulo: "Top 10 da rede",
    section: "Visão geral",
    render: (n, total) => {
      const fat = rede.topProdutos.reduce((s, p) => s + p.faturamento, 0);
      return (
        <>
          {header(
            "Top 10 · rede",
            "Os 10 produtos que mais faturaram",
            <>Ranking por produto (todas as cores somadas) — grade, subgrupo, estampa, coleção e a cor campeã.</>,
            <>
              {chip("Faturamento do top 10", fmtBRL(fat), true)}
              {chip("% da rede", fmtPct(rede.faturamento > 0 ? (fat / rede.faturamento) * 100 : 0))}
            </>
          )}
          <div className={styles.body}>
            <ProdutosTable items={rede.topProdutos} scopeWord="rede" />
          </div>
          {footer(n, total, "Visão geral")}
        </>
      );
    },
  });

  pages.push({
    key: "perfil-rede",
    titulo: "Perfil do cliente",
    section: "Visão geral",
    render: (n, total) => (
      <>
        {header(
          "Perfil do cliente · rede",
          "O que o cliente da rede compra",
          <>
            Peso de cada item no faturamento do período. À direita, quanto o peso mudou de {comparacao.baseLabel} para{" "}
            {comparacao.recenteLabel} (pontos percentuais).
          </>,
          <>{chip("Faturamento", fmtBRL(rede.faturamento), true)}</>
        )}
        <div className={styles.body} style={{ paddingTop: 22 }}>
          <div className={styles.panels}>
            {rede.dims.map((d) => (
              <MixPanel key={d.key} dim={d} mode="rede" />
            ))}
          </div>
          <div className={styles.panelLegend}>
            <span>Tecido, estampa e subgrupo consideram só as peças de tecido (lenços, echarpes, pashminas, roupas).</span>
            <span>
              <b className={styles.up}>+ pp</b> ganhou peso · <b className={styles.down}>− pp</b> perdeu peso
            </span>
          </div>
        </div>
        {footer(n, total, "Visão geral")}
      </>
    ),
  });

  // Afinidade: 2 páginas com 2 heatmaps cada + tamanho (com detalhe) e subgrupo sozinhos.
  const heatPairs: Array<[string, string]> = [
    ["tecido", "tipo"],
    ["estampa", "paleta"],
  ];
  for (const [a, b] of heatPairs) {
    const ha = rede.heatmaps.find((h) => h.dim === a)!;
    const hb = rede.heatmaps.find((h) => h.dim === b)!;
    const rowsTotal = ha.rows.length + hb.rows.length;
    const rowH = Math.max(19, Math.min(26, Math.floor((560 - 2 * 70) / Math.max(1, rowsTotal))));
    pages.push({
      key: `heat-${a}-${b}`,
      titulo: `Onde vende mais · ${ha.label} e ${hb.label}`,
      section: "Visão geral",
      render: (n, total) => (
        <>
          {header(
            "Onde cada coisa vende mais · loja × item",
            `${ha.label} e ${hb.label.toLowerCase()} por loja`,
            <>
              Cada célula é o peso do item no faturamento da loja. Coral = a loja vende proporcionalmente mais que a
              rede; azul = vende menos. Os destaques ao lado são as diferenças mais fortes.
            </>,
            <></>,
            26
          )}
          <div className={styles.body} style={{ paddingTop: 18, gap: 18 }}>
            {[ha, hb].map((h) => (
              <div key={h.dim} className={styles.hmWrap}>
                <Heatmap
                  title={h.label}
                  sub={heatSub(h)}
                  rows={h.rows}
                  stores={storeLabels}
                  rowHeight={rowH}
                />
                <div className={styles.dst} style={{ paddingTop: 34 }}>
                  {h.destaques.length === 0 ? (
                    <div className={styles.dstEmpty}>Nenhuma loja foge muito da média da rede.</div>
                  ) : (
                    h.destaques.slice(0, Math.max(2, Math.min(4, Math.floor((h.rows.length * rowH + 30) / 58)))).map((d) => (
                      <div key={`${d.item}-${d.store}`} className={styles.dstItem}>
                        <b>
                          {d.item} · {d.store}
                        </b>
                        <span>
                          {fmtIdx(d.index)} o peso da rede: {fmtPct(d.share)} da loja contra {fmtPct(d.redeShare)} na
                          rede
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            ))}
            <HeatLegend />
          </div>
          {footer(n, total, "Visão geral")}
        </>
      ),
    });
  }

  {
    const ht = rede.heatmaps.find((h) => h.dim === "tamanho")!;
    const rowH = Math.max(40, Math.min(54, Math.floor(430 / Math.max(1, ht.rows.length))));
    pages.push({
      key: "heat-tamanho",
      titulo: `Onde vende mais · ${ht.label}`,
      section: "Visão geral",
      render: (n, total) => (
        <>
          {header(
            "Onde cada coisa vende mais · loja × item",
            `${ht.label} por loja`,
            <>
              Número grande = peso da grade no faturamento da loja (coral = acima da rede, azul = abaixo). Embaixo, dentro
              dessa grade: o subgrupo que mais faturou e, nas grades P/M/G, o tamanho que mais vendeu (em peças).
            </>,
            <></>,
            26
          )}
          <div className={styles.body} style={{ paddingTop: 16, gap: 14 }}>
            <Heatmap
              title={ht.label}
              sub={heatSub(ht)}
              rows={ht.rows}
              stores={storeLabels}
              rowHeight={rowH}
              labelWidth={72}
            />
            <div className={styles.dstRow}>
              {ht.destaques.slice(0, 3).map((d) => (
                <div key={`${d.item}-${d.store}`} className={styles.dstItem}>
                  <b>
                    {d.item} · {d.store}
                  </b>
                  <span>
                    {fmtIdx(d.index)} o peso da rede: {fmtPct(d.share)} da loja contra {fmtPct(d.redeShare)} na rede
                  </span>
                </div>
              ))}
            </div>
            <HeatLegend />
          </div>
          {footer(n, total, "Visão geral")}
        </>
      ),
    });
  }

  {
    const hs = rede.heatmaps.find((h) => h.dim === "subgrupo")!;
    const rowH = Math.max(26, Math.min(40, Math.floor(440 / Math.max(1, hs.rows.length))));
    pages.push({
      key: "heat-subgrupo",
      titulo: `Onde vende mais · ${hs.label}`,
      section: "Visão geral",
      render: (n, total) => (
        <>
          {header(
            "Onde cada coisa vende mais · loja × item",
            `${hs.label} por loja`,
            <>
              Cada célula é o peso do subgrupo no faturamento de tecido da loja. Coral = a loja vende proporcionalmente
              mais que a rede; azul = vende menos. Os destaques ao lado são as diferenças mais fortes.
            </>,
            <></>,
            26
          )}
          <div className={styles.body} style={{ paddingTop: 18, gap: 18 }}>
            <div className={styles.hmWrap}>
              <Heatmap title={hs.label} sub={heatSub(hs)} rows={hs.rows} stores={storeLabels} rowHeight={rowH} />
              <div className={styles.dst} style={{ paddingTop: 34 }}>
                {hs.destaques.length === 0 ? (
                  <div className={styles.dstEmpty}>Nenhuma loja foge muito da média da rede.</div>
                ) : (
                  hs.destaques.slice(0, 5).map((d) => (
                    <div key={`${d.item}-${d.store}`} className={styles.dstItem}>
                      <b>
                        {d.item} · {d.store}
                      </b>
                      <span>
                        {fmtIdx(d.index)} o peso da rede: {fmtPct(d.share)} da loja contra {fmtPct(d.redeShare)} na
                        rede
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
            <HeatLegend />
          </div>
          {footer(n, total, "Visão geral")}
        </>
      ),
    });
  }

  pages.push({
    key: "tecido-semestre",
    titulo: "Tecido por semestre",
    section: "Tendências",
    render: (n, total) => {
      const sems = rede.tecido.semestres;
      const cols = `150px repeat(${sems.length}, 1fr) 300px`;
      const rows: Array<{ label: string; sem: PerfilTecidoSemestre[]; leitura: string | null }> = [
        { label: "REDE", sem: rede.tecido.semestres, leitura: rede.tecido.leitura },
        ...stores.map((s) => ({ label: s.label, sem: s.tecido.semestres, leitura: s.tecido.leitura })),
      ];
      return (
        <>
          {header(
            "Mudança de tendência · tecido",
            "Como o mix de tecidos mudou",
            <>
              Participação de cada tecido no faturamento das peças de tecido, semestre a semestre. Compare cada
              semestre com o mesmo semestre do ano anterior (estação com estação).
            </>,
            <></>
          )}
          <div className={styles.body} style={{ paddingTop: 18 }}>
            <TecidoLegend ordem={tecidoOrdem} />
            <div className={styles.semGrid} style={{ gridTemplateColumns: cols, rowGap: 0 }}>
              <div className={styles.semHead}>Loja</div>
              {sems.map((s) => (
                <div key={s.label} className={styles.semHead}>
                  {s.label}
                  {s.foraDoPeriodo ? <em> · ano anterior</em> : null}
                </div>
              ))}
              <div className={styles.semHead}>Leitura</div>
              {rows.map((r) => (
                <Fragment key={r.label}>
                  <div
                    className={styles.semStore}
                    style={{ borderBottom: "1px solid #f4ebe9", height: 52, display: "flex", alignItems: "center" }}
                  >
                    {r.label}
                  </div>
                  {r.sem.map((s) => (
                    <div
                      key={s.label}
                      style={{ borderBottom: "1px solid #f4ebe9", height: 52, display: "flex", alignItems: "center" }}
                    >
                      <div style={{ width: "100%" }}>
                        <HStack sem={s} colors={tecColors} />
                      </div>
                    </div>
                  ))}
                  <div
                    className={`${styles.semRead} ${r.leitura ? "" : styles.none}`}
                    style={{ borderBottom: "1px solid #f4ebe9", height: 52, display: "flex", alignItems: "center" }}
                  >
                    {r.leitura ?? "Sem mudança relevante no mix."}
                  </div>
                </Fragment>
              ))}
            </div>
          </div>
          {footer(n, total, "Tendências")}
        </>
      );
    },
  });

  pages.push({
    key: "movimentos",
    titulo: "O que sobe e o que cai",
    section: "Tendências",
    render: (n, total) => (
      <>
        {header(
          "Mudança de tendência · rede",
          "O que ganhou e o que perdeu espaço",
          <>
            Peso no faturamento, {comparacao.recenteLabel} × {comparacao.baseLabel}. “Desde” = 1º mês seguido acima
            (ou abaixo) do mesmo mês do ano anterior — estação não conta.
          </>,
          <></>
        )}
        <div className={styles.body} style={{ paddingTop: 8 }}>
          <div className={styles.mvGrid} style={{ rowGap: 8 }}>
            {rede.dims.map((d) => {
              const its = d.items.filter((i) => i.key !== "__outros__" && i.deltaPp !== null);
              const up = [...its].sort((a, b) => b.deltaPp! - a.deltaPp!).filter((i) => i.deltaPp! > 0.2).slice(0, 3);
              const down = [...its].sort((a, b) => a.deltaPp! - b.deltaPp!).filter((i) => i.deltaPp! < -0.2).slice(0, 3);
              const list = [...up, ...down.reverse()];
              const maxAbs = Math.max(1, ...list.map((i) => Math.abs(i.deltaPp!)));
              return (
                <div key={d.key}>
                  <div className={styles.panelHead}>
                    <b>{d.label}</b>
                    <span>peso antes → agora</span>
                  </div>
                  {list.length === 0 ? (
                    <div className={styles.dstEmpty}>Sem mudanças relevantes.</div>
                  ) : (
                    list.map((i) => {
                      const w = (Math.abs(i.deltaPp!) / maxAbs) * 50;
                      const pos = i.deltaPp! >= 0;
                      return (
                        <div key={i.key} className={styles.mv}>
                          <div className={styles.mvLabel}>
                            {i.label}{" "}
                            <span className={styles.muted} style={{ fontSize: 9 }}>
                              {fmtPct(i.shareBase!, 0)} → {fmtPct(i.shareRecente!, 0)}
                            </span>
                            <InicioTxt inicio={i.inicio} subindo={pos} />
                          </div>
                          <div className={styles.mvBar}>
                            <span
                              style={{
                                left: pos ? "50%" : `${50 - w}%`,
                                width: `${w}%`,
                                background: pos ? CORAL : "#8fb2dc",
                                borderRadius: pos ? "0 4px 4px 0" : "4px 0 0 4px",
                              }}
                            />
                          </div>
                          <div className={`${styles.mvVal} ${pos ? styles.up : styles.down}`}>
                            {fmtSigned(i.deltaPp!, 1, " pp")}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              );
            })}
          </div>
        </div>
        {footer(n, total, "Tendências")}
      </>
    ),
  });

  pages.push({
    key: "colecoes-top",
    titulo: "Coleções que mais performaram",
    section: "Coleções",
    render: (n, total) => (
      <>
        {header(
          "Coleções de royalties · as que mais performaram",
          `As ${rede.colecoesTop.length} de maior venda por mês`,
          <>
            Só as coleções de royalties do pacote mensal, ordenadas pela média por mês (desde o lançamento, ou desde o
            início do período). Crescimento {comparacao.label} e a loja onde a coleção pesa mais no mix.
          </>,
          <>
            {chip("Royalties com venda", fmtInt(rede.colecoesTotal))}
            {chip(
              "Peso das listadas",
              fmtPct(rede.colecoesTop.reduce((s, c) => s + c.share, 0)),
              true
            )}
          </>
        )}
        <div className={styles.body}>
          <ColecoesTable rows={rede.colecoesTop} startRank={1} />
          <div className={styles.note}>
            “Novo” = coleção sem venda relevante no ano anterior.
          </div>
        </div>
        {footer(n, total, "Coleções")}
      </>
    ),
  });

  pages.push({
    key: "colecoes-bottom",
    titulo: "Coleções com menor performance",
    section: "Coleções",
    render: (n, total) => (
      <>
        {header(
          "Coleções de royalties · as que menos performaram",
          `As ${rede.colecoesBottom.length} de menor venda por mês`,
          <>
            A outra metade das coleções de royalties, da menor média por mês para a maior (contada desde o lançamento ou o
            início do período).
          </>,
          <>{chip("Listadas", fmtInt(rede.colecoesBottom.length))}</>
        )}
        <div className={styles.body}>
          {rede.colecoesBottom.length === 0 ? (
            <div className={styles.dstEmpty}>Nenhuma coleção de royalties nesta metade.</div>
          ) : (
            <ColecoesTable rows={rede.colecoesBottom} startRank={1} />
          )}
          <div className={styles.note}>
            Média baixa pode ser coleção pequena (poucos produtos) ou lançada há pouco — confira o “desde” antes de decidir.
          </div>
        </div>
        {footer(n, total, "Coleções")}
      </>
    ),
  });

  pages.push({
    key: "colecao-loja",
    titulo: "Coleção × loja",
    section: "Coleções",
    render: (n, total) => {
      const rowsN = rede.colecaoHeatmap.rows.length;
      const rowH = Math.max(22, Math.min(40, Math.floor(540 / Math.max(1, rowsN))));
      return (
        <>
          {header(
            "Coleções · onde cada uma se destacou",
            "Peso de cada coleção no mix de cada loja",
            <>
              As coleções de royalties, da maior para a menor venda por mês. Coral = a coleção pesa mais na loja do que
              na rede; azul = pesa menos.
            </>,
            <></>
          )}
          <div className={styles.body} style={{ paddingTop: 18 }}>
            <Heatmap
              title="Coleção × loja"
              sub={`% do faturamento da loja · ${period.label}`}
              rows={rede.colecaoHeatmap.rows}
              stores={rede.colecaoHeatmap.stores}
              rowHeight={rowH}
              labelWidth={240}
            />
            <HeatLegend />
          </div>
          {footer(n, total, "Coleções")}
        </>
      );
    },
  });

  // ================= SUBGRUPOS (performance + manter/tirar) =================
  {
    const sg: PerfilSubgrupoMatriz = rede.subgrupos;
    const paginar = (all: PerfilSubgrupoLinha[]) => {
      const out: PerfilSubgrupoLinha[][] = [];
      for (let i = 0; i < all.length; i += sg.porPagina) out.push(all.slice(i, i + sg.porPagina));
      return out.length > 0 ? out : [[]];
    };
    const chunks = paginar(sg.rows);
    const chunksDec = paginar(sg.rowsDecisao);
    const pgOf = (len: number) => (i: number) => (len > 1 ? ` (${i + 1}/${len})` : "");
    const pg = pgOf(chunks.length);
    const pgDec = pgOf(chunksDec.length);
    const rowH = (n: number) => Math.max(15, Math.min(26, Math.floor(510 / Math.max(1, n))));

    chunks.forEach((rows, i) => {
      pages.push({
        key: `subgrupo-perf-${i}`,
        titulo: `Subgrupos · performance${pg(i)}`,
        section: "Subgrupos",
        render: (n, total) => (
          <>
            {header(
              "Subgrupos · como cada um performou",
              `Peso de cada subgrupo na rede e em cada loja${pg(i)}`,
              <>
                Todos os subgrupos com venda no período, do maior para o menor na rede. Célula = % do faturamento da
                loja. Coral = pesa mais na loja do que na rede; azul = pesa menos (sem cor abaixo de 0,1% da rede).
              </>,
              <>{chip("Subgrupos", fmtInt(sg.rows.length))}</>
            )}
            <div className={styles.body} style={{ paddingTop: 14 }}>
              <Heatmap
                title="Subgrupo × loja"
                sub={`% do faturamento da loja · ${period.label}`}
                rows={rows.map((r) => ({
                  key: r.key,
                  label: r.label,
                  redeShare: r.redeShare,
                  // Subgrupo com < 0,1% da rede: índice sobre quase nada vira ruído → cor neutra.
                  cells: r.cells.map((c) => ({
                    store: c.store,
                    share: c.share,
                    index: r.redeShare < 0.1 ? (c.share > 0 ? 1 : 0) : c.index,
                  })),
                }))}
                stores={sg.stores}
                rowHeight={rowH(rows.length)}
                labelWidth={190}
              />
              <HeatLegend />
            </div>
            {footer(n, total, "Subgrupos")}
          </>
        ),
      });
    });

    chunksDec.forEach((rows, i) => {
      pages.push({
        key: `subgrupo-decisao-${i}`,
        titulo: `Subgrupos · manter ou tirar${pgDec(i)}`,
        section: "Subgrupos",
        render: (n, total) => (
          <>
            {header(
              "Subgrupos · onde manter, onde tirar",
              `O que vende e o que está parado em cada loja${pgDec(i)}`,
              <>
                Cada quadradinho diz o que fazer com o subgrupo naquela loja. O número é quantos meses o estoque da
                loja dura, vendendo como vendeu de {sg.ritmoLabel}.
              </>,
              <>
                {chip(
                  "Tirar",
                  fmtInt(sg.rowsDecisao.reduce((a, r) => a + r.cells.filter((c) => c.decisao === "TIRAR").length, 0))
                )}
                {chip(
                  "Reforçar",
                  fmtInt(sg.rowsDecisao.reduce((a, r) => a + r.cells.filter((c) => c.decisao === "REFORCAR").length, 0)),
                  true
                )}
              </>
            )}
            <div className={styles.body} style={{ paddingTop: 12, gap: 10 }}>
              <div className={styles.sdLegenda}>
                <div style={{ background: DECISAO_META.REFORCAR.bg, color: DECISAO_META.REFORCAR.fg }}>
                  <b>Reforçar = mandar mais</b>
                  <span>
                    A loja vende bem esse subgrupo, mais que as outras lojas. E o estoque acaba em até{" "}
                    {sg.regra.reforcarCoberturaMax} meses.
                  </span>
                </div>
                <div style={{ background: DECISAO_META.MANTER.bg, color: DECISAO_META.MANTER.fg }}>
                  <b>Manter = deixar como está</b>
                  <span>Venda e estoque estão equilibrados. Não precisa mexer.</span>
                </div>
                <div style={{ background: DECISAO_META.TIRAR.bg, color: DECISAO_META.TIRAR.fg }}>
                  <b>Tirar = levar para outra loja</b>
                  <span>
                    A peça está parada. A loja vende bem menos que as outras e o estoque dura{" "}
                    {sg.regra.tirarCoberturaMin} meses ou mais. Ou dura mais de 1 ano, o dobro das outras lojas. Ou não
                    vendeu nada. Só conta com {sg.regra.tirarEstoqueMin} peças ou mais.
                  </span>
                </div>
              </div>
              <SubDecisaoTable rows={rows} stores={sg.stores} rowHeight={rowH(rows.length)} />
              <div className={styles.note}>
                “—” = a loja não vende e não tem estoque desse subgrupo. Estoque = o de hoje no Linx. A venda é a média do
                ano, então produto de inverno não vira “tirar” só porque é verão.
              </div>
            </div>
            {footer(n, total, "Subgrupos")}
          </>
        ),
      });
    });
  }

  // ================= LOJAS =================
  for (const s of stores) {
    pushStorePages(s);
  }

  function pushStorePages(s: PerfilStoreSection) {
    const section = s.label;
    const lojaWord = s.ecommerce ? "canal" : "loja";
    pages.push({
      key: `${s.key}-abertura`,
      titulo: `${s.label} · abertura`,
      section,
      render: (n, total) => (
        <>
          {header(
            `${s.ecommerce ? "Canal" : "Loja"} ${s.rank} de ${stores.length} · seção`,
            <span className={styles.storeTitle}>{s.label}</span>,
            <>
              {fmtPct(s.shareRede)} do faturamento da rede
              {s.abertura ? ` · vende desde ${s.abertura}` : ""} · {period.range}
            </>,
            <>
              {chip("Faturamento", fmtBRL(s.faturamento), true)}
              {chip("Peças", fmtInt(s.qtde))}
              {chip("Preço médio", fmtBRL2(s.precoMedio))}
              {growthChip(s.crescimento)}
            </>,
            50
          )}
          <div className={styles.body}>
            <div className={styles.cols} style={{ gridTemplateColumns: "1.25fr 1fr" }}>
              <div className={styles.colBox}>
                <div className={styles.boxTitle}>Mês a mês</div>
                <div className={styles.boxSub}>
                  <YoYLegend months={s.months} comparacao={comparacao} />
                </div>
                <YoYChart months={s.months} width={620} height={470} />
              </div>
              <div className={styles.colBox}>
                <div className={styles.boxTitle}>A história da {lojaWord}</div>
                <div className={styles.boxSub}>O que define o resultado e o cliente desta {lojaWord}</div>
                <Story items={s.insights} />
              </div>
            </div>
          </div>
          {footer(n, total, section)}
        </>
      ),
    });

    pages.push({
      key: `${s.key}-top`,
      titulo: `${s.label} · top 10`,
      section,
      render: (n, total) => {
        const fat = s.topProdutos.reduce((a, p) => a + p.faturamento, 0);
        return (
          <>
            {header(
              `Top 10 · ${s.label}`,
              `Os 10 produtos que mais faturaram`,
              <>Ranking por produto (todas as cores somadas) na {lojaWord} — grade, subgrupo, estampa, coleção e a cor campeã.</>,
              <>
                {chip("Faturamento do top 10", fmtBRL(fat), true)}
                {chip(`% da ${lojaWord}`, fmtPct(s.faturamento > 0 ? (fat / s.faturamento) * 100 : 0))}
              </>
            )}
            <div className={styles.body}>
              <ProdutosTable items={s.topProdutos} scopeWord={lojaWord} />
            </div>
            {footer(n, total, section)}
          </>
        );
      },
    });

    pages.push({
      key: `${s.key}-perfil`,
      titulo: `${s.label} · perfil`,
      section,
      render: (n, total) => (
        <>
          {header(
            `Perfil do cliente · ${s.label}`,
            `O cliente da ${lojaWord} × a rede`,
            <>
              A barra é o peso do item na {lojaWord}; o traço preto é o peso na rede. O número à direita diz quantas
              vezes a {lojaWord} vende proporcionalmente mais (coral) ou menos (azul) que a rede.
            </>,
            <>{chip("Faturamento", fmtBRL(s.faturamento), true)}</>
          )}
          <div className={styles.body} style={{ paddingTop: 22 }}>
            <div className={styles.panels}>
              {s.dims.map((d) => (
                <MixPanel key={d.key} dim={d} mode="loja" />
              ))}
            </div>
            <div className={styles.panelLegend}>
              <span>
                <i />
                peso na {lojaWord}
              </span>
              <span>
                <s />
                peso na rede
              </span>
              <span>
                <b className={styles.up}>1,5×</b> vende 50% mais que a rede · <b className={styles.down}>0,5×</b> vende
                metade
              </span>
            </div>
          </div>
          {footer(n, total, section)}
        </>
      ),
    });

    pages.push({
      key: `${s.key}-tendencias`,
      titulo: `${s.label} · tendências e coleções`,
      section,
      render: (n, total) => {
        const cols = s.colecoes.slice(0, 16);
        return (
          <>
            {header(
              `Tendências e coleções · ${s.label}`,
              "O que mudou e quais coleções seguram a venda",
              <>
                Tecido semestre a semestre, as maiores mudanças de peso ({comparacao.recenteLabel} contra{" "}
                {comparacao.baseLabel}) e como cada coleção de royalties vende na {lojaWord}.
              </>,
              <>{growthChip(s.crescimento)}</>
            )}
            <div className={styles.body}>
              <div className={styles.cols} style={{ gridTemplateColumns: "1fr 1.05fr" }}>
                <div className={styles.colBox}>
                  <div className={styles.boxTitle}>Tecido por semestre</div>
                  <TecidoLegend ordem={tecidoOrdem} />
                  <VStacks semestres={s.tecido.semestres} colors={tecColors} height={230} />
                  <div className={styles.semRead} style={{ fontSize: 11, marginTop: 10, minHeight: 32 }}>
                    {s.tecido.leitura ?? "Sem mudança relevante no mix de tecidos."}
                  </div>
                  <div className={styles.boxTitle} style={{ marginTop: 12 }}>
                    Maiores mudanças de peso
                  </div>
                  {s.tendencias.length === 0 ? (
                    <div className={styles.dstEmpty}>Sem ano anterior comparável.</div>
                  ) : (
                    s.tendencias.slice(0, 8).map((t) => {
                      const maxAbs = Math.max(1, ...s.tendencias.slice(0, 8).map((x) => Math.abs(x.deltaPp)));
                      const w = (Math.abs(t.deltaPp) / maxAbs) * 50;
                      const pos = t.deltaPp >= 0;
                      return (
                        <div key={`${t.dim}-${t.item}`} className={styles.mv}>
                          <div className={styles.mvLabel}>
                            <em>{t.dimLabel}</em>
                            {t.item}{" "}
                            <span className={styles.muted} style={{ fontSize: 9 }}>
                              {fmtPct(t.shareBase, 0)} → {fmtPct(t.shareRecente, 0)}
                            </span>
                            <InicioTxt inicio={t.inicio} subindo={pos} />
                          </div>
                          <div className={styles.mvBar}>
                            <span
                              style={{
                                left: pos ? "50%" : `${50 - w}%`,
                                width: `${w}%`,
                                background: pos ? CORAL : "#8fb2dc",
                                borderRadius: pos ? "0 4px 4px 0" : "4px 0 0 4px",
                              }}
                            />
                          </div>
                          <div className={`${styles.mvVal} ${pos ? styles.up : styles.down}`}>
                            {fmtSigned(t.deltaPp, 1, " pp")}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
                <div className={styles.colBox}>
                  <div className={styles.boxTitle}>Coleções de royalties na {lojaWord}</div>
                  <div className={styles.boxSub}>
                    × rede = peso da coleção na {lojaWord} dividido pelo peso na rede
                  </div>
                  <div className={`${styles.cs} ${styles.csHead}`}>
                    <div>Coleção</div>
                    <div className={styles.tr}>Faturamento</div>
                    <div className={styles.tr}>% {lojaWord}</div>
                    <div className={styles.tr}>× rede</div>
                  </div>
                  {cols.map((c) => {
                    const hi = (c.index ?? 0) >= 1.25;
                    const lo = c.index !== null && c.index <= 0.75;
                    return (
                      <div key={c.code} className={styles.cs}>
                        <div className={styles.clName} style={{ fontSize: 11 }}>
                          {c.desc}
                          <i>{c.code}</i>
                        </div>
                        <div className={styles.num} style={{ fontSize: 11.5 }}>
                          {fmtBRL(c.faturamento)}
                        </div>
                        <div className={styles.numSm}>{fmtPct(c.share)}</div>
                        <div
                          className={`${styles.numSm} ${hi ? styles.up : lo ? styles.down : ""}`}
                          style={{ fontWeight: hi || lo ? 700 : 400 }}
                        >
                          {c.index === null ? "—" : fmtIdx(c.index)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
            {footer(n, total, section)}
          </>
        );
      },
    });
  }

  const total = pages.length;
  return (
    <div ref={deckRef} className={styles.deck}>
      {pages.map((p, i) => (
        <section
          key={p.key}
          className={`${styles.page} ${i === 0 ? styles.cover : ""}`}
          {...slideProps}
          data-titulo={p.titulo}
          data-n={i + 1}
        >
          {p.render(i + 1, total)}
        </section>
      ))}
    </div>
  );
}

