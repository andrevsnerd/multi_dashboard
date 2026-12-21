"use client";

import { Fragment, useState } from "react";

import type { OrcamentoAnoFinanceiro, PerfilProjecao } from "@/lib/config/projecao-financeira";
import { MESES_ROTULO, ymDe, type DesembolsoMeses, type PremissasResolvidas } from "@/lib/projecao-financeira/motor";
import type { FornecedorMes, FornecedorResposta, LinhaManualFluxo } from "@/lib/projecao-financeira/tipos";

import { brl, brlCurto, mesAno, n0 } from "./format";
import styles from "./ProjecaoFinanceira.module.css";

export interface ReceitaRealizadaMes {
  mes: number;
  status: "fechado" | "corrente" | "futuro";
  lojas: number;
  web: number;
}

export interface MesFluxo {
  ym: string;
  receitaOrcada: number;
  receitaLojas: number;
  receitaWeb: number;
  receitaCorp: number;
  receitaRealizada: number | null;
  verba: number;
  verbaEditada: boolean;
  pago: number;
  contratado: number;
  divida: number;
  projOutros: number;
  projSeda: number;
  projIndia: number;
  projChinaLa: number;
  /** Todas as novas compras projetadas do mês. */
  projTotal: number;
  /** Do projetado: parcela de compra feita no próprio mês. */
  projNovo: number;
  /** Do projetado: resto de parcelas de compra anterior. */
  projAnterior: number;
  manuais: number[];
  manualTotal: number;
  saidas: number;
  saldo: number;
  porClassificacao: Record<string, { pago: number; pendente: number }>;
  porCanal: FornecedorMes["porCanal"];
}

export function montarFluxo(args: {
  ano: number;
  orcamento: OrcamentoAnoFinanceiro;
  premissas: PremissasResolvidas;
  manuais: LinhaManualFluxo[];
  fornecedor: FornecedorResposta | null;
  receita: ReceitaRealizadaMes[] | null;
  outros: DesembolsoMeses | null;
  seda: DesembolsoMeses | null;
  india: DesembolsoMeses | null;
  chinaLa: DesembolsoMeses | null;
}): MesFluxo[] {
  const { ano, orcamento, premissas, manuais, fornecedor, receita, outros, seda, india, chinaLa } = args;
  return Array.from({ length: 12 }, (_, i) => {
    const ym = ymDe(ano, i + 1);
    const f = fornecedor?.meses.find((m) => m.ym === ym);
    const r = receita?.find((x) => x.mes === i + 1);
    const grupos = [outros, seda, india, chinaLa].map((t) => t?.meses[i]);
    const [projOutros, projSeda, projIndia, projChinaLa] = grupos.map((g) =>
      g ? g.desembolsoNovo + g.desembolsoAnterior : 0
    );
    const projTotal = projOutros + projSeda + projIndia + projChinaLa;
    const vals = manuais.map((m) => Number(m.valores[i]) || 0);
    const manualTotal = vals.reduce((a, b) => a + b, 0);
    const pago = f?.pago ?? 0;
    const contratado = f?.pendente ?? 0;
    const saidas = pago + contratado + projTotal + manualTotal;
    const verba = premissas.orcadoCompras[i] ?? 0;
    const saldo = verba - saidas;
    return {
      ym,
      receitaLojas: orcamento.receita.lojas[i],
      receitaWeb: orcamento.receita.web[i],
      receitaCorp: orcamento.receita.corporativo[i],
      receitaOrcada: orcamento.receita.lojas[i] + orcamento.receita.web[i] + orcamento.receita.corporativo[i],
      receitaRealizada: r && r.status !== "futuro" ? r.lojas + r.web : null,
      verba,
      verbaEditada: premissas.orcadoComprasEditado[i],
      pago,
      contratado,
      divida: f?.divida ?? 0,
      projOutros,
      projSeda,
      projIndia,
      projChinaLa,
      projTotal,
      projNovo: grupos.reduce((a, g) => a + (g?.desembolsoNovo ?? 0), 0),
      projAnterior: grupos.reduce((a, g) => a + (g?.desembolsoAnterior ?? 0), 0),
      manuais: vals,
      manualTotal,
      saidas,
      saldo,
      porClassificacao: f?.porClassificacao ?? {},
      porCanal: f?.porCanal ?? {
        corporativo: { pago: 0, pendente: 0 },
        varejo: { pago: 0, pendente: 0 },
        semMarcacao: { pago: 0, pendente: 0 },
      },
    };
  });
}

interface Props {
  meses: MesFluxo[];
  perfil: PerfilProjecao;
  manuais: LinhaManualFluxo[];
  temPlanilha: boolean;
  onAbrirMes: (ym: string) => void;
}

const SERIES = [
  { key: "pago", label: "Pago (planilha)", cor: "var(--serie-pago)" },
  { key: "contratado", label: "A pagar já contratado (planilha)", cor: "var(--serie-contratado)" },
  { key: "projetado", label: "Novas compras projetadas", cor: "var(--serie-projetado)" },
  { key: "manual", label: "Lançamentos manuais", cor: "var(--serie-manual)" },
] as const;

/** Classificações da planilha de fornecedores abertas embaixo do "A pagar já contratado". */
const CLASSIFICACOES_A_PAGAR = [
  ["Salete", "salete"],
  ["Embalagens", "embalage"],
] as const;

function valorSerie(m: MesFluxo, key: (typeof SERIES)[number]["key"]): number {
  if (key === "pago") return m.pago;
  if (key === "contratado") return m.contratado;
  if (key === "projetado") return m.projTotal;
  return Math.max(0, m.manualTotal);
}

export default function FluxoCaixa({ meses, perfil, manuais, temPlanilha, onAbrirMes }: Props) {
  const [hover, setHover] = useState<number | null>(null);
  const [abrirReceita, setAbrirReceita] = useState(false);
  const [abrirClassif, setAbrirClassif] = useState(false);

  const escala = Math.max(1, ...meses.map((m) => Math.max(m.saidas, m.verba)));
  const ALTURA = 138;
  const soma = (f: (m: MesFluxo) => number) => meses.reduce((a, m) => a + f(m), 0);
  // Classificações do a pagar que não têm linha própria (Salete e Embalagens têm).
  const aPagarDe = (m: MesFluxo, c: string) => m.porClassificacao[c]?.pendente ?? 0;
  const ehDestacada = (c: string) => CLASSIFICACOES_A_PAGAR.some(([, chave]) => c.toLowerCase().includes(chave));
  const classificacoes = Array.from(new Set(meses.flatMap((m) => Object.keys(m.porClassificacao))))
    .filter((c) => !ehDestacada(c) && soma((m) => aPagarDe(m, c)) > 0.5)
    .sort((a, b) => soma((m) => aPagarDe(m, b)) - soma((m) => aPagarDe(m, a)));
  const temDivida = meses.some((m) => m.divida !== 0);

  const linha = (
    rotulo: React.ReactNode,
    valor: (m: MesFluxo) => number | null,
    opts: { className?: string; total?: boolean; clicavel?: boolean; corValor?: (v: number) => string } = {}
  ) => {
    const tot = opts.total === false ? null : soma((m) => valor(m) ?? 0);
    return (
      <tr className={opts.className}>
        <td>{rotulo}</td>
        {meses.map((m) => {
          const v = valor(m);
          return (
            <td
              key={m.ym}
              className={`${opts.corValor && v !== null ? opts.corValor(v) : ""} ${opts.clicavel && v ? styles.celClick : ""}`}
              onClick={opts.clicavel && v ? () => onAbrirMes(m.ym) : undefined}
              title={opts.clicavel && v ? "Ver lançamentos da planilha" : undefined}
            >
              {v === null ? <span className={styles.mut}>—</span> : n0(v)}
            </td>
          );
        })}
        <td className={`${styles.colTotal} ${opts.corValor && tot !== null ? opts.corValor(tot) : ""}`}>
          {tot === null ? "" : n0(tot)}
        </td>
      </tr>
    );
  };

  /** Pago ou a pagar separado pela marcação feita no detalhe do mês (clique no valor). */
  const canalLinhas = (campo: "pago" | "pendente") =>
    !perfil.temCorporativo ? null : (
    <>
      {linha("corporativo", (m) => m.porCanal.corporativo[campo], { className: styles.sub })}
      {linha("varejo", (m) => m.porCanal.varejo[campo], { className: styles.sub })}
      {linha(
        <span className={styles.mut}>sem marcação</span>,
        (m) => m.porCanal.semMarcacao[campo],
        { className: `${styles.sub} ${styles.mut}` }
      )}
    </>
  );

  const corSaldo = (v: number) => (v < -0.5 ? styles.neg : v > 0.5 ? styles.pos : "");
  const h = hover !== null ? meses[hover] : null;

  return (
    <div>
      <div className={styles.legenda} aria-label="Legenda do gráfico">
        {SERIES.map((s) => (
          <span key={s.key} className={styles.legItem}>
            <span className={styles.dot} style={{ background: s.cor }} />
            {s.label}
          </span>
        ))}
        <span className={styles.legItem}>
          <span className={styles.legVerba} />
          Verba para compras (budget)
        </span>
      </div>

      <div className={styles.grafico} onMouseLeave={() => setHover(null)} role="img" aria-label="Saídas de compra por mês contra a verba do budget">
        {meses.map((m, i) => (
          <div key={m.ym} className={styles.colGraf} onMouseEnter={() => setHover(i)}>
            <div className={styles.pilha}>
              {SERIES.map((s) => {
                const v = valorSerie(m, s.key);
                if (v <= 0) return null;
                return (
                  <div
                    key={s.key}
                    className={styles.seg}
                    style={{ height: Math.max(2, (v / escala) * ALTURA), background: s.cor }}
                  />
                );
              })}
            </div>
            <div className={styles.verba} style={{ bottom: 18 + (m.verba / escala) * ALTURA }} />
            <div className={styles.mesGraf}>{MESES_ROTULO[i]}</div>
          </div>
        ))}
        {h && hover !== null && (
          <div
            className={styles.tooltip}
            style={hover < 6 ? { left: `${((hover + 1) / 12) * 100}%` } : { right: `${((12 - hover) / 12) * 100}%` }}
          >
            <h4>{mesAno(h.ym)}</h4>
            {SERIES.map((s) => (
              <div key={s.key} className={styles.ttLinha}>
                <span className={styles.rotulo}>
                  <span className={styles.dot} style={{ background: s.cor }} />
                  {s.label}
                </span>
                <b>{brl(valorSerie(h, s.key))}</b>
              </div>
            ))}
            <div className={styles.ttLinha} style={{ borderTop: "1px solid var(--b-200)", marginTop: 4, paddingTop: 4 }}>
              <span>Total de saídas</span>
              <b>{brl(h.saidas)}</b>
            </div>
            <div className={styles.ttLinha}>
              <span>Verba do budget</span>
              <b>{brl(h.verba)}</b>
            </div>
            <div className={styles.ttLinha}>
              <span>Saldo do mês</span>
              <b className={corSaldo(h.saldo)}>{brl(h.saldo)}</b>
            </div>
          </div>
        )}
      </div>

      <div className={styles.tabelaWrap} style={{ marginTop: 12 }}>
        <table className={styles.tabela}>
          <thead>
            <tr>
              <th>R$</th>
              {meses.map((m) => (
                <th key={m.ym}>{mesAno(m.ym)}</th>
              ))}
              <th className={styles.colTotal}>Ano</th>
            </tr>
          </thead>
          <tbody>
            <tr className={styles.grupo}>
              <td colSpan={14}>Receita</td>
            </tr>
            {linha(
              <button type="button" className={styles.btnLink} onClick={() => setAbrirReceita((v) => !v)}>
                {abrirReceita ? "▾" : "▸"} Receita orçada (budget)
              </button>,
              (m) => m.receitaOrcada
            )}
            {abrirReceita && (
              <>
                {linha("Lojas", (m) => m.receitaLojas, { className: styles.sub })}
                {linha("Web", (m) => m.receitaWeb, { className: styles.sub })}
                {perfil.temCorporativo && linha("Corporativo", (m) => m.receitaCorp, { className: styles.sub })}
              </>
            )}
            {linha("Receita realizada (lojas + web)", (m) => m.receitaRealizada)}

            <tr className={styles.grupo}>
              <td colSpan={14}>Compras</td>
            </tr>
            {linha(
              <span className={styles.rotulo}>
                <span className={styles.legVerba} /> Verba para compras
                {meses.some((m) => m.verbaEditada) && <span className={`${styles.tag} ${styles.tagEdit}`}>editada</span>}
              </span>,
              (m) => m.verba,
              { className: styles.linhaForte }
            )}
            {linha(
              <span className={styles.rotulo}>
                <span className={styles.dot} style={{ background: "var(--serie-pago)" }} /> Pago
                {!temPlanilha && <span className={`${styles.tag} ${styles.tagManual}`}>sem planilha</span>}
              </span>,
              (m) => m.pago,
              { clicavel: true }
            )}
            {meses.some((m) => m.pago > 0.5) && canalLinhas("pago")}
            {linha(
              <span className={styles.rotulo}>
                <span className={styles.dot} style={{ background: "var(--serie-contratado)" }} /> A pagar já contratado
              </span>,
              (m) => m.contratado,
              { clicavel: true }
            )}
            {canalLinhas("pendente")}
            {perfil.usaPlanilhaFornecedor &&
              CLASSIFICACOES_A_PAGAR.map(([rotulo, chave]) => (
                <Fragment key={chave}>
                  {linha(
                    `${rotulo} (classificação)`,
                    (m) =>
                      Object.entries(m.porClassificacao).reduce(
                        (a, [c, v]) => a + (c.toLowerCase().includes(chave) ? v.pendente : 0),
                        0
                      ),
                    { className: styles.sub }
                  )}
                </Fragment>
              ))}
            {classificacoes.length > 0 &&
              linha(
                <button type="button" className={styles.btnLink} onClick={() => setAbrirClassif((v) => !v)}>
                  {abrirClassif ? "▾" : "▸"} outras classificações
                </button>,
                (m) => classificacoes.reduce((a, c) => a + aPagarDe(m, c), 0),
                { className: styles.sub }
              )}
            {abrirClassif &&
              classificacoes.map((c) => (
                <Fragment key={c}>
                  {linha(<span style={{ paddingLeft: 14 }}>{c}</span>, (m) => aPagarDe(m, c), { className: styles.sub })}
                </Fragment>
              ))}
            {linha(
              <span className={styles.rotulo}>
                <span className={styles.dot} style={{ background: "var(--serie-projetado)" }} /> Novas compras
                {perfil.temSeda ? " · Outros produtos" : ""}
              </span>,
              (m) => m.projOutros
            )}
            {perfil.temSeda &&
              (
                [
                  ["Seda", (m: MesFluxo) => m.projSeda],
                  ["Índia", (m: MesFluxo) => m.projIndia],
                  ["China lã", (m: MesFluxo) => m.projChinaLa],
                ] as const
              ).map(([rotulo, valor]) => (
                <Fragment key={rotulo}>
                  {linha(
                    <span className={styles.rotulo}>
                      <span className={styles.dot} style={{ background: "var(--serie-projetado)" }} /> Novas compras ·{" "}
                      {rotulo}
                    </span>,
                    valor
                  )}
                </Fragment>
              ))}
            {linha("Parcela de compra do próprio mês", (m) => m.projNovo, { className: styles.sub })}
            {linha("Resto de compra anterior", (m) => m.projAnterior, { className: styles.sub })}
            {manuais.map((mm, idx) => (
              <Fragment key={mm.id}>
                {linha(
                  <span className={styles.rotulo}>
                    <span className={styles.dot} style={{ background: "var(--serie-manual)" }} /> {mm.rotulo}
                    <span className={`${styles.tag} ${styles.tagManual}`}>manual</span>
                  </span>,
                  (m) => m.manuais[idx] ?? 0
                )}
              </Fragment>
            ))}
            {linha("Saldo do mês (verba − saídas)", (m) => m.saldo, { className: styles.linhaSaldo, corValor: corSaldo })}
            {temDivida && (
              <>
                <tr className={styles.grupo}>
                  <td colSpan={14}>Fora da verba</td>
                </tr>
                {linha(
                  <span className={styles.rotulo}>
                    Acordo / dívida com fornecedor <span className={styles.tag}>coleção DIVIDA</span>
                  </span>,
                  (m) => m.divida,
                  { clicavel: true }
                )}
              </>
            )}
          </tbody>
        </table>
      </div>
      <p className={styles.cardSub} style={{ marginTop: 8 }}>
        Valores em reais pela data de caixa. Clique em Pago ou A pagar para ver os lançamentos da planilha.
        Maior saída do ano: {brlCurto(Math.max(...meses.map((m) => m.saidas)))}.
      </p>
    </div>
  );
}
