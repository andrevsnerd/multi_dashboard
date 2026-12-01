"use client";

import type { RefObject } from "react";

import { presentationBrandName } from "@/lib/presentations/brand";
import type {
  BlackDescontoItem,
  BlackDescontoPayload,
  BlackKit,
} from "@/lib/repositories/blackFridayDescontoPresentation";

import styles from "./BlackDescontoDeck.module.css";

/**
 * Deck "Black Friday · Top com desconto". Mesmo molde visual do Top Produtos
 * (slides 1280×905 = A4 paisagem, `data-pdf-slide` + data-pdf-width/height, que o
 * export PDF da página lê para clonar cada slide no tamanho exato).
 *
 * Slides: capa · resumo · top geral · sumário por subgrupo · 1 página por subgrupo
 * principal · estoque antes × depois · parados que venderam · kits do Shopify.
 */

interface BlackDescontoDeckProps {
  report: BlackDescontoPayload;
  logoDataUrl: string | null;
  coverDataUrl: string | null;
  /** Título da capa; a última palavra sai em itálico. */
  coverTitle?: string;
  companyName: string;
  deckRef?: RefObject<HTMLDivElement | null>;
}

const SLIDE_W = 1280;
const SLIDE_H = 905;
const DEFAULT_TITLE = "Top da Black Friday";
/** Linhas do sumário; o que passar disso vira uma linha "demais subgrupos". */
const SUMARIO_MAX = 13;

function fmtCurrency(value: number): string {
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL", minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
/** Preço de etiqueta: sem centavos quando é redondo (R$ 328 · R$ 196,80). */
function fmtPreco(value: number | null): string {
  if (value === null) return "—";
  const redondo = Math.abs(value - Math.round(value)) < 0.005;
  return value.toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
    minimumFractionDigits: redondo ? 0 : 2,
    maximumFractionDigits: redondo ? 0 : 2,
  });
}
/** Valor curto para tiles: R$ 493,8 mil. */
function fmtCurto(value: number): string {
  if (Math.abs(value) >= 1_000_000) return `R$ ${(value / 1_000_000).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} mi`;
  if (Math.abs(value) >= 10_000) return `R$ ${(value / 1000).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} mil`;
  return fmtCurrency(value);
}
function fmtInt(value: number): string {
  return Math.round(value).toLocaleString("pt-BR");
}
function fmtPct(value: number | null, digits = 1): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${value.toLocaleString("pt-BR", { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`;
}
function pad2(value: number): string {
  return String(value).padStart(2, "0");
}
function fmtData(iso: string): string {
  const [y, m, d] = iso.split("-");
  return y && m && d ? `${d}/${m}` : iso;
}
function fmtDataAno(iso: string): string {
  const [y, m, d] = iso.split("-");
  return y && m && d ? `${d}/${m}/${y.slice(2)}` : iso || "—";
}
function coresLabel(cores: string[]): string {
  if (cores.length === 0) return "—";
  if (cores.length === 1) return cores[0];
  return `${cores.length} cores`;
}

export default function BlackDescontoDeck({
  report,
  logoDataUrl,
  coverDataUrl,
  coverTitle,
  companyName,
  deckRef,
}: BlackDescontoDeckProps) {
  const { period, totals, top, categorias, escoamento, parados, kits, totalPages } = report;
  const brandName = presentationBrandName(companyName);

  const titleRaw = (coverTitle?.trim() || DEFAULT_TITLE).replace(/\s+/g, " ");
  const words = titleRaw.split(" ");
  const titleLead = words.slice(0, -1).join(" ");
  const titleTail = words.length > 1 ? words[words.length - 1] : titleRaw;

  const footerLeft = `${brandName}  ·  ${titleRaw}  ·  ${period.label}  ·  produtos com desconto`;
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

  const footer = (pageNumber: number, prefix?: string) => (
    <div className={styles.fo}>
      <span>{footerLeft}</span>
      <b>
        {prefix ? `${prefix}  ·  ` : ""}
        {pad2(pageNumber)} / {pad2(totalPages)}
      </b>
    </div>
  );

  const paginasCategoria = categorias.filter((c) => c.temPagina);

  // Numeração: capa · resumo · top · sumário · categorias · estoque · parados · kits.
  let n = 1;
  const pCapa = n++;
  const pResumo = n++;
  const pTop = n++;
  const pSumario = n++;
  const pCategorias = paginasCategoria.map(() => n++);
  const pEstoque = n++;
  const pParados = n++;
  const pKits = n++;

  const headerRow = (segundaColuna: string) => (
    <div className={`${styles.rwB} ${styles.hrow}`}>
      <div>#</div>
      <div>Produto</div>
      <div>{segundaColuna}</div>
      <div>Preço cheio → com desconto</div>
      <div>Comparativo · líder = 100%</div>
      <div className={styles.tr}>Faturamento</div>
      <div className={styles.tr}>Qtde</div>
      <div className={styles.tr}>Estoque antes → depois</div>
    </div>
  );

  // ScarfMe quebra SEMPRE por subgrupo: no top geral a coluna mostra o subgrupo; na
  // página do subgrupo, o grupo (o mesmo tecido aparece em lenço, echarpe…).
  const itemRow = (item: BlackDescontoItem, noTopGeral: boolean) => {
    const rankClass =
      item.rank === 1 ? styles.top : item.rank === 2 ? styles.r2 : item.rank === 3 ? styles.r3 : "";
    return (
      <div key={`${item.rank}-${item.produto}`} className={`${styles.rwB} ${styles.row} ${rankClass}`}>
        <div className={styles.rk}>{pad2(item.rank)}</div>
        <div className={styles.nm}>
          <span className={styles.t}>{item.descricao}</span>
          <i>
            {item.produto}
            {item.grade ? ` · ${item.grade}` : ""}
            {item.desde && item.desde > period.start ? ` · desconto desde ${fmtData(item.desde)}` : ""}
          </i>
        </div>
        <div className={styles.cat}>
          <b>{noTopGeral ? item.subgrupo : item.grupo}</b>
          {coresLabel(item.cores)}
        </div>
        <div className={styles.preco}>
          <s>{fmtPreco(item.precoCheio)}</s>
          <b>{fmtPreco(item.precoDesconto)}</b>
          {item.descontoPct !== null ? <span className={styles.off}>−{Math.round(item.descontoPct)}%</span> : null}
        </div>
        <div className={styles.bar}>
          <span style={{ width: `${item.barPct}%` }} />
        </div>
        <div className={styles.ft}>{fmtCurrency(item.faturamento)}</div>
        <div className={styles.qt}>{fmtInt(item.qtde)}</div>
        <div className={styles.est}>
          {fmtInt(item.estoqueAntes)}
          <i>→</i>
          <b>{fmtInt(item.estoqueDepois)}</b>
        </div>
      </div>
    );
  };

  // ---- estoque: escala comum das barras pareadas ----
  const estoqueMax = Math.max(1, ...categorias.map((c) => c.estoqueAntes), ...categorias.map((c) => c.estoqueDepois));
  const categoriasEstoque = categorias.filter((c) => c.estoqueAntes > 0 || c.estoqueDepois > 0).slice(0, 10);

  // ---- kits ----
  const kitCards = kits.lencos.slice(0, 2);
  const kitOutros = [...kits.lencos.slice(2), ...kits.outros];
  const kitTotais = kitCards.reduce(
    (s, k) => ({ pedidos: s.pedidos + k.pedidos, pecas: s.pecas + k.pecas, liquido: s.liquido + k.liquido, kits: s.kits + k.kits }),
    { pedidos: 0, pecas: 0, liquido: 0, kits: 0 }
  );
  const kitCor = ["#ff7983", "#16110f", "#cdbebb", "#ffb0b6"];

  const kitCard = (k: BlackKit, i: number) => {
    const totalPecas = Math.max(1, k.pecas);
    return (
      <div key={k.titulo} className={`${styles.kitCard} ${i === 0 ? styles.one : ""}`}>
        {i === 0 && <div className={styles.cut} />}
        <h3>{k.titulo}</h3>
        <div className={styles.kSub}>
          Promoção automática do site · o cliente escolhe as estampas
          {k.primeiroDia ? ` · pedidos de ${fmtData(k.primeiroDia)} a ${fmtData(k.ultimoDia)}` : ""}
        </div>
        <div className={styles.kitNums}>
          <div>
            <u>Pedidos</u>
            <b>{fmtInt(k.pedidos)}</b>
          </div>
          <div>
            <u>Kits montados</u>
            <b>{fmtInt(k.kits)}</b>
          </div>
          <div>
            <u>Peças</u>
            <b>{fmtInt(k.pecas)}</b>
          </div>
          <div>
            <u>Venda líquida</u>
            <b className={styles.c}>{fmtCurrency(k.liquido)}</b>
          </div>
          <div>
            <u>Desconto do kit</u>
            <b>{fmtCurrency(k.desconto)}</b>
          </div>
          <div>
            <u>Ticket por pedido</u>
            <b>{fmtCurrency(k.ticketMedio)}</b>
          </div>
        </div>
        <div className={styles.split}>
          {k.porMedida.slice(0, 4).map((m, j) => (
            <span key={m.medida} style={{ width: `${(m.pecas / totalPecas) * 100}%`, background: kitCor[j] }} />
          ))}
        </div>
        <div className={styles.splitLeg}>
          {k.porMedida.slice(0, 4).map((m, j) => (
            <span key={m.medida}>
              <i style={{ background: kitCor[j] }} />
              <b>{m.medida}</b> {fmtInt(m.pecas)} peças · {fmtCurrency(m.liquido)}
            </span>
          ))}
        </div>
        <div className={styles.estTitle}>Estampas mais escolhidas</div>
        <div className={styles.estampas}>
          {k.topEstampas.slice(0, 6).map((e) => (
            <div key={`${e.nome}-${e.medida}`}>
              <span>
                {e.nome}
                <i>{e.medida}</i>
              </span>
              <span>{fmtInt(e.pecas)}</span>
            </div>
          ))}
        </div>
      </div>
    );
  };

  return (
    <div ref={deckRef} className={styles.deck}>
      {/* ============ 01 — CAPA ============ */}
      <section className={`${styles.page} ${styles.cover}`} {...slideProps} data-titulo="Capa" data-n={pCapa}>
        <div className={styles.frame} />
        {coverDataUrl ? <img className={styles.model} src={coverDataUrl} alt="" /> : null}
        <div className={styles.cont}>
          {logoDataUrl ? (
            <img className={styles.logo} src={logoDataUrl} alt={brandName} />
          ) : (
            <span className={styles.wordmark}>{brandName}</span>
          )}
          <div className={styles.eyebrow}>Relatório de performance · produtos com desconto</div>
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
            Os produtos que estavam <b>com desconto</b> e mais venderam, o <b>estoque antes e depois</b>,
            os <b>parados que voltaram a girar</b> e os <b>kits montados no site</b>.
          </div>
        </div>
        <div className={styles.kpis}>
          <div className={styles.kpi}>
            <u>Venda com desconto</u>
            <strong>{fmtCurrency(totals.faturamento)}</strong>
            <i>{fmtPct(totals.percPeriodo)} do faturamento do {period.label.includes("–") ? "período" : "mês"}</i>
          </div>
          <div className={styles.kpi}>
            <u>Peças</u>
            <strong>{fmtInt(totals.pecas)}</strong>
            <i>{fmtInt(totals.produtosComVenda)} produtos com desconto venderam</i>
          </div>
        </div>
        <div className={styles.foot}>
          Venda pela regra única do Linx (loja + e-commerce, com trocas) · kits pelo Shopify
        </div>
      </section>

      {/* ============ 02 — RESUMO ============ */}
      <section className={styles.page} {...slideProps} data-titulo="Resumo" data-n={pResumo}>
        <div className={styles.hd}>
          <div className={styles.ttl}>
            <span className={styles.eyebrow}>Resumo · {period.label}</span>
            <h2 style={{ fontSize: "31px" }}>
              A Black em números
              <small>
                O que os produtos com desconto venderam em {period.longLabel}, quanto estoque saiu, quantos
                parados acordaram e o que os kits do site renderam.
              </small>
            </h2>
          </div>
          <div className={styles.right}>
            <div className={styles.chip}>
              <u>Faturamento total</u>
              <strong>{fmtCurrency(totals.faturamentoPeriodo)}</strong>
            </div>
            <div className={styles.chip}>
              <u>Peças totais</u>
              <strong>{fmtInt(totals.pecasPeriodo)}</strong>
            </div>
            {mini}
          </div>
        </div>
        <div className={styles.body}>
          <div className={styles.tiles}>
            <div className={`${styles.tile} ${styles.hot}`}>
              <u>Venda com desconto</u>
              <strong>{fmtCurto(totals.faturamento)}</strong>
              <i>
                <b>{fmtPct(totals.percPeriodo)}</b> de tudo que a rede faturou no período
              </i>
            </div>
            <div className={styles.tile}>
              <u>Peças com desconto</u>
              <strong>{fmtInt(totals.pecas)}</strong>
              <i>
                {fmtPct(totals.pecasPeriodo > 0 ? (totals.pecas / totals.pecasPeriodo) * 100 : null)} das{" "}
                {fmtInt(totals.pecasPeriodo)} peças vendidas
              </i>
            </div>
            <div className={styles.tile}>
              <u>Produtos que venderam</u>
              <strong>
                {fmtInt(totals.produtosComVenda)}
                <small>de</small>
                {fmtInt(totals.produtosEmDesconto)}
              </strong>
              <i>produtos com preço rebaixado no período em {fmtInt(totals.categorias)} subgrupos</i>
            </div>
            <div className={styles.tile}>
              <u>Desconto médio</u>
              <strong>{fmtPct(totals.descontoMedioPct, 0)}</strong>
              <i>sobre o preço cheio, ponderado pelas peças vendidas</i>
            </div>
            <div className={`${styles.tile} ${styles.hot}`}>
              <u>Estoque dos itens com desconto</u>
              <strong>
                {fmtInt(totals.estoqueAntes)}
                <small>→</small>
                {fmtInt(totals.estoqueDepois)}
              </strong>
              <i>
                peças antes e depois · <b>{fmtPct(totals.escoamentoPct, 0)}</b> do estoque inicial vendido
              </i>
            </div>
            <div className={styles.tile}>
              <u>Parados que venderam</u>
              <strong>{fmtInt(parados.total)}</strong>
              <i>
                produtos · <b>{fmtInt(parados.pecas)}</b> peças · {fmtCurto(parados.faturamento)} ·{" "}
                {fmtInt(parados.semVendaAntes)} sem nenhuma venda nos 90 dias anteriores
              </i>
            </div>
            <div className={styles.tile}>
              <u>Kits de lenços no site</u>
              <strong>{kits.disponivel ? fmtInt(kitTotais.kits) : "—"}</strong>
              <i>
                {kits.disponivel ? (
                  <>
                    kits montados em <b>{fmtInt(kitTotais.pedidos)}</b> pedidos · {fmtInt(kitTotais.pecas)} lenços
                  </>
                ) : (
                  "Shopify indisponível nesta geração"
                )}
              </i>
            </div>
            <div className={styles.tile}>
              <u>Venda dos kits (Shopify)</u>
              <strong>{kits.disponivel ? fmtCurto(kitTotais.liquido) : "—"}</strong>
              <i>{kitCards.map((k) => k.titulo).join(" + ") || "sem kits no período"}</i>
            </div>
          </div>
          <div className={styles.lerNota}>
            <b>Com desconto</b> = preço rebaixado no Linx (lotes da Black e demais rebaixas do período); a venda conta
            só a partir do dia em que o desconto entrou e só nas cores rebaixadas. <b>Estoque</b> antes = início do
            período, depois = fim do período, remontado pelo movimento do Linx (só saldos positivos).{" "}
            <b>Kits</b> vêm do Shopify (pedidos pagos, valor sem frete) e não se somam ao faturamento do Linx.
          </div>
        </div>
        {footer(pResumo)}
      </section>

      {/* ============ 03 — TOP GERAL ============ */}
      <section className={styles.page} {...slideProps} data-titulo="Top geral" data-n={pTop}>
        <div className={styles.hd}>
          <div className={styles.ttl}>
            <span className={styles.eyebrow}>Top {top.length} · todos os produtos com desconto</span>
            <h2 style={{ fontSize: "27px" }}>
              Campeões com desconto
              <small>
                Ranking por faturamento em {period.longLabel}, somando loja e e-commerce, só enquanto o produto
                esteve com desconto — cada produto soma as cores rebaixadas.
              </small>
            </h2>
          </div>
          <div className={styles.right}>
            <div className={styles.chip}>
              <u>Faturamento do top {top.length}</u>
              <strong className={styles.c}>{fmtCurrency(top.reduce((s, i) => s + i.faturamento, 0))}</strong>
            </div>
            <div className={styles.chip}>
              <u>Peças</u>
              <strong>{fmtInt(top.reduce((s, i) => s + i.qtde, 0))}</strong>
            </div>
            <div className={styles.chip}>
              <u>% da venda c/ desconto</u>
              <strong>
                {fmtPct(totals.faturamento > 0 ? (top.reduce((s, i) => s + i.faturamento, 0) / totals.faturamento) * 100 : null)}
              </strong>
            </div>
            {mini}
          </div>
        </div>
        <div className={styles.body}>
          {headerRow("Subgrupo · cores")}
          <div className={`${styles.rows} ${styles.dense}`}>{top.map((i) => itemRow(i, true))}</div>
        </div>
        {footer(pTop)}
      </section>

      {/* ============ 04 — SUMÁRIO POR SUBGRUPO ============ */}
      <section className={styles.page} {...slideProps} data-titulo="Subgrupos" data-n={pSumario}>
        <div className={styles.hd}>
          <div className={styles.ttl}>
            <span className={styles.eyebrow}>Sumário · subgrupos</span>
            <h2 style={{ fontSize: "27px" }}>
              Onde o desconto vendeu
              <small>
                Venda com desconto por subgrupo, em ordem de faturamento. Os{" "}
                {paginasCategoria.length} principais têm uma página com o próprio top 10.
              </small>
            </h2>
          </div>
          <div className={styles.right}>
            <div className={styles.chip}>
              <u>Subgrupos</u>
              <strong className={styles.c}>{categorias.length}</strong>
            </div>
            <div className={styles.chip}>
              <u>Venda com desconto</u>
              <strong>{fmtCurrency(totals.faturamento)}</strong>
            </div>
            {mini}
          </div>
        </div>
        <div className={styles.body}>
          <div className={`${styles.srow} ${styles.hrow}`}>
            <div>#</div>
            <div>Subgrupo</div>
            <div>Comparativo · líder = 100%</div>
            <div className={styles.tr}>Faturamento</div>
            <div className={styles.tr}>Peças</div>
            <div className={styles.tr}>Produtos</div>
            <div className={styles.tr}>Estoque antes → depois</div>
            <div className={styles.tr}>Vendido do estoque</div>
          </div>
          <div className={styles.srows}>
            {categorias.slice(0, SUMARIO_MAX).map((c) => (
              <div key={c.categoria} className={styles.srow}>
                <div className={styles.sn}>{pad2(c.rank)}</div>
                <div className={styles.sc}>
                  {c.categoria}
                  <em className={c.temPagina ? undefined : styles.semPagina}>
                    {fmtPct(c.percDesconto)} da venda com desconto{c.temPagina ? "" : " · sem página própria"}
                  </em>
                </div>
                <div className={styles.sb}>
                  <span style={{ width: `${c.barPct}%` }} />
                </div>
                <div className={styles.sf}>{fmtCurrency(c.faturamento)}</div>
                <div className={styles.sq}>{fmtInt(c.qtde)}</div>
                <div className={styles.sq}>{fmtInt(c.produtos)}</div>
                <div className={styles.se}>
                  {fmtInt(c.estoqueAntes)} → {fmtInt(c.estoqueDepois)}
                </div>
                <div className={styles.sp}>{fmtPct(c.escoamentoPct, 0)}</div>
              </div>
            ))}
            {categorias.length > SUMARIO_MAX
              ? (() => {
                  const resto = categorias.slice(SUMARIO_MAX);
                  const fat = resto.reduce((s, c) => s + c.faturamento, 0);
                  const antes = resto.reduce((s, c) => s + c.estoqueAntes, 0);
                  const depois = resto.reduce((s, c) => s + c.estoqueDepois, 0);
                  const qtde = resto.reduce((s, c) => s + c.qtde, 0);
                  return (
                    <div className={styles.srow}>
                      <div className={styles.sn}>+</div>
                      <div className={styles.sc}>
                        Demais {resto.length} subgrupos
                        <em className={styles.semPagina}>{resto.map((c) => c.categoria).join(" · ")}</em>
                      </div>
                      <div />
                      <div className={styles.sf}>{fmtCurrency(fat)}</div>
                      <div className={styles.sq}>{fmtInt(qtde)}</div>
                      <div className={styles.sq}>{fmtInt(resto.reduce((s, c) => s + c.produtos, 0))}</div>
                      <div className={styles.se}>
                        {fmtInt(antes)} → {fmtInt(depois)}
                      </div>
                      <div className={styles.sp}>{fmtPct(antes > 0 ? Math.min(100, (qtde / antes) * 100) : null, 0)}</div>
                    </div>
                  );
                })()
              : null}
          </div>
        </div>
        {footer(pSumario)}
      </section>

      {/* ============ UMA PÁGINA POR SUBGRUPO PRINCIPAL ============ */}
      {paginasCategoria.map((c, idx) => {
        const pageNo = pCategorias[idx];
        const titleSize = c.categoria.length <= 15 ? "36px" : c.categoria.length <= 21 ? "31px" : "27px";
        return (
          <section key={c.categoria} className={styles.page} {...slideProps} data-titulo={c.categoria} data-n={pageNo}>
            <div className={styles.hd}>
              <div className={styles.ttl}>
                <span className={styles.eyebrow}>Top {c.items.length} · subgrupo com desconto</span>
                <h2 style={{ fontSize: titleSize }}>
                  {c.categoria}
                  <small>
                    {c.rank}º subgrupo em venda com desconto · {fmtInt(c.produtos)} produtos venderam ·{" "}
                    {fmtInt(c.qtde)} peças · estoque {fmtInt(c.estoqueAntes)} → {fmtInt(c.estoqueDepois)}
                  </small>
                </h2>
              </div>
              <div className={styles.right}>
                <div className={styles.chip}>
                  <u>Faturamento</u>
                  <strong className={styles.c}>{fmtCurrency(c.faturamento)}</strong>
                </div>
                <div className={styles.chip}>
                  <u>Peças</u>
                  <strong>{fmtInt(c.qtde)}</strong>
                </div>
                <div className={styles.chip}>
                  <u>% c/ desconto</u>
                  <strong>{fmtPct(c.percDesconto)}</strong>
                </div>
                <div className={styles.chip}>
                  <u>Vendido do estoque</u>
                  <strong>{fmtPct(c.escoamentoPct, 0)}</strong>
                </div>
                {mini}
              </div>
            </div>
            <div className={styles.body}>
              {headerRow("Grupo · cores")}
              <div className={styles.rows}>{c.items.map((i) => itemRow(i, false))}</div>
              {c.items.length < 10 ? (
                <div className={styles.note}>Todos os produtos com desconto que venderam neste subgrupo estão listados acima.</div>
              ) : null}
            </div>
            {footer(pageNo, c.categoria)}
          </section>
        );
      })}

      {/* ============ ESTOQUE ANTES × DEPOIS ============ */}
      <section className={styles.page} {...slideProps} data-titulo="Estoque" data-n={pEstoque}>
        <div className={styles.hd}>
          <div className={styles.ttl}>
            <span className={styles.eyebrow}>Estoque · antes × depois</span>
            <h2 style={{ fontSize: "27px" }}>
              Quanto estoque o desconto girou
              <small>
                Estoque da rede no início ({fmtDataAno(period.start)}) e no fim ({fmtDataAno(period.end)}) do período,
                só dos produtos e cores que estiveram com desconto. Entradas no meio do caminho (reposição) entram no
                “depois”.
              </small>
            </h2>
          </div>
          <div className={styles.right}>
            <div className={styles.chip}>
              <u>Antes</u>
              <strong>{fmtInt(totals.estoqueAntes)}</strong>
            </div>
            <div className={styles.chip}>
              <u>Depois</u>
              <strong className={styles.c}>{fmtInt(totals.estoqueDepois)}</strong>
            </div>
            <div className={styles.chip}>
              <u>Vendido do estoque</u>
              <strong>{fmtPct(totals.escoamentoPct, 0)}</strong>
            </div>
            {mini}
          </div>
        </div>
        <div className={styles.body}>
          <div className={styles.estq}>
            <div className={styles.estqCol}>
              <div className={styles.estqTitle}>
                <span>Por subgrupo · peças</span>
                <span className={styles.legend}>
                  <span>
                    <i className={styles.lA} />
                    antes
                  </span>
                  <span>
                    <i className={styles.lD} />
                    depois
                  </span>
                </span>
              </div>
              <div className={styles.pairs}>
                {categoriasEstoque.map((c) => (
                  <div key={c.categoria} className={styles.pair}>
                    <div className={styles.pn}>{c.categoria}</div>
                    <div className={styles.pbars}>
                      <div className={`${styles.pb} ${styles.pbA}`}>
                        <span style={{ width: `${(c.estoqueAntes / estoqueMax) * 100}%` }} />
                      </div>
                      <div className={`${styles.pb} ${styles.pbD}`}>
                        <span style={{ width: `${(c.estoqueDepois / estoqueMax) * 100}%` }} />
                      </div>
                    </div>
                    <div className={styles.pv}>
                      <b>{fmtPct(c.escoamentoPct, 0)}</b>
                      {fmtInt(c.estoqueAntes)} → {fmtInt(c.estoqueDepois)}
                    </div>
                  </div>
                ))}
              </div>
            </div>
            <div className={styles.estqCol}>
              <div className={styles.estqTitle}>
                <span>Maiores escoamentos · vendido ÷ estoque inicial</span>
              </div>
              <div className={styles.escRows}>
                {escoamento.map((i) => (
                  <div key={i.produto} className={styles.esc}>
                    <div className={styles.en}>{pad2(i.rank)}</div>
                    <div className={styles.et}>
                      {i.descricao}
                      <i>
                        {i.subgrupo} · {fmtInt(i.qtde)} vendidas · {fmtPreco(i.precoDesconto)}
                        {i.descontoPct !== null ? ` (−${Math.round(i.descontoPct)}%)` : ""}
                      </i>
                    </div>
                    <div className={styles.ev}>
                      {fmtInt(i.estoqueAntes)} → {fmtInt(i.estoqueDepois)}
                    </div>
                    <div className={styles.ep}>
                      {fmtPct(i.estoqueAntes > 0 ? Math.min(100, (i.qtde / i.estoqueAntes) * 100) : null, 0)}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
        {footer(pEstoque)}
      </section>

      {/* ============ PARADOS QUE VENDERAM ============ */}
      <section className={styles.page} {...slideProps} data-titulo="Parados" data-n={pParados}>
        <div className={styles.hd}>
          <div className={styles.ttl}>
            <span className={styles.eyebrow}>Parados · voltaram a vender</span>
            <h2 style={{ fontSize: "27px" }}>
              {fmtInt(parados.total)} parados venderam
              <small>{parados.criterio} Vale para qualquer produto, com ou sem desconto.</small>
            </h2>
          </div>
          <div className={styles.right}>
            <div className={styles.chip}>
              <u>Peças vendidas</u>
              <strong className={styles.c}>{fmtInt(parados.pecas)}</strong>
            </div>
            <div className={styles.chip}>
              <u>Faturamento</u>
              <strong>{fmtCurrency(parados.faturamento)}</strong>
            </div>
            <div className={styles.chip}>
              <u>Sem venda em 90 dias</u>
              <strong>{fmtInt(parados.semVendaAntes)}</strong>
            </div>
            <div className={styles.chip}>
              <u>Estavam com desconto</u>
              <strong>{fmtInt(parados.emDesconto)}</strong>
            </div>
            {mini}
          </div>
        </div>
        <div className={styles.body}>
          <div className={styles.park}>
            <div className={`${styles.prow} ${styles.parkHead}`}>
              <div>Produto</div>
              <div>Subgrupo</div>
              <div className={styles.tr}>Cadastro</div>
              <div className={styles.tr}>Venda 90 dias antes</div>
              <div className={styles.tr}>Estoque antes</div>
              <div className={styles.tr}>Cobertura antes</div>
              <div className={styles.tr}>Vendido agora</div>
              <div className={styles.tr}>Estoque depois</div>
            </div>
            <div className={styles.prows}>
              {parados.items.map((p) => (
                <div key={p.produto} className={styles.prow}>
                  <div className={styles.nm}>
                    <span className={styles.t}>
                      {p.descricao}
                      {p.emDesconto ? <span className={styles.tag}>com desconto</span> : null}
                    </span>
                    <i>
                      {p.produto}
                      {p.grade ? ` · ${p.grade}` : ""} · {fmtCurrency(p.faturamento)}
                    </i>
                  </div>
                  <div className={styles.cat}>{p.subgrupo || p.grupo}</div>
                  <div className={styles.px}>{fmtDataAno(p.cadastro)}</div>
                  <div className={styles.px}>{fmtInt(p.venda90)}</div>
                  <div className={styles.px}>{fmtInt(p.estoqueAntes)}</div>
                  <div className={styles.px}>
                    {p.coberturaMeses === null ? "sem giro" : `${fmtInt(p.coberturaMeses)} meses`}
                  </div>
                  <div className={styles.pq}>{fmtInt(p.qtde)}</div>
                  <div className={styles.px}>{fmtInt(p.estoqueDepois)}</div>
                </div>
              ))}
            </div>
            {parados.indicados.map((p) => (
              <div key={p.produto} className={styles.indicado}>
                <b>{p.descricao}</b> ({p.produto}) — {fmtInt(p.qtde)} peças · {fmtCurrency(p.faturamento)} · estoque{" "}
                {fmtInt(p.estoqueAntes)} → {fmtInt(p.estoqueDepois)}. {p.indicado}.
              </div>
            ))}
          </div>
        </div>
        {footer(pParados)}
      </section>

      {/* ============ KITS DO SHOPIFY ============ */}
      <section className={styles.page} {...slideProps} data-titulo="Kits" data-n={pKits}>
        <div className={styles.hd}>
          <div className={styles.ttl}>
            <span className={styles.eyebrow}>Kits · montados pelos clientes no site</span>
            <h2 style={{ fontSize: "27px" }}>
              Kits de lenços da Black
              <small>
                Promoções automáticas do Shopify: o cliente monta o kit no carrinho com as estampas que quiser.
                Pedidos pagos em {period.longLabel}; venda líquida das peças do kit, sem frete. Visão do site — não
                somar com o faturamento do Linx.
              </small>
            </h2>
          </div>
          <div className={styles.right}>
            <div className={styles.chip}>
              <u>Pedidos com kit</u>
              <strong>{kits.disponivel ? fmtInt(kitTotais.pedidos) : "—"}</strong>
            </div>
            <div className={styles.chip}>
              <u>Lenços nos kits</u>
              <strong>{kits.disponivel ? fmtInt(kitTotais.pecas) : "—"}</strong>
            </div>
            <div className={styles.chip}>
              <u>Venda líquida</u>
              <strong className={styles.c}>{kits.disponivel ? fmtCurrency(kitTotais.liquido) : "—"}</strong>
            </div>
            {mini}
          </div>
        </div>
        <div className={styles.body}>
          {!kits.disponivel || kitCards.length === 0 ? (
            <div className={styles.kitAviso}>
              {kits.erro
                ? `Não foi possível ler os pedidos do Shopify nesta geração (${kits.erro}). Gere de novo para incluir os kits.`
                : "Nenhum kit de lenços no período."}
            </div>
          ) : (
            <div className={styles.kits}>
              <div className={styles.kitCards} style={{ gridTemplateColumns: `repeat(${kitCards.length}, 1fr)` }}>
                {kitCards.map(kitCard)}
              </div>
              {kitOutros.length > 0 ? (
                <div className={styles.outros}>
                  <div className={`${styles.orow} ${styles.ohd}`}>
                    <div>Outras promoções automáticas do site no período</div>
                    <div>Pedidos</div>
                    <div>Peças</div>
                    <div>Kits</div>
                    <div>Desconto</div>
                    <div>Venda líquida</div>
                  </div>
                  {kitOutros.slice(0, 5).map((k) => (
                    <div key={k.titulo} className={styles.orow}>
                      <div>{k.titulo}</div>
                      <div>{fmtInt(k.pedidos)}</div>
                      <div>{fmtInt(k.pecas)}</div>
                      <div>{fmtInt(k.kits)}</div>
                      <div>{fmtCurrency(k.desconto)}</div>
                      <div>{fmtCurrency(k.liquido)}</div>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          )}
        </div>
        {footer(pKits)}
      </section>

    </div>
  );
}
