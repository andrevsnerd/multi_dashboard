"use client";

import Link from "next/link";
import { Fragment, useEffect, useMemo, useState } from "react";

import {
  detalharHorizonte,
  indiceDoModo,
  montarPerfil,
  projetarHorizonte,
  projetarMesCheio,
  type CriterioMes,
  type MesSerie,
  type ModoProjecao,
} from "@/lib/utils/projecao-realista";
import {
  REGRAS_CURVA,
  REGRA_LABEL,
  type RegraProjecao,
} from "@/lib/utils/projecao-regras";
import type { CompanyKey } from "@/lib/config/company";

import styles from "./ProjecaoCompraPage.module.css";

/**
 * Aba "Embalagens" da Projeção Compra.
 *
 * Diferente das abas Produtos e Tickets, aqui não existe recorte de cadastro: a lista é
 * FIXA (as embalagens da ScarfMe) e cada linha tem a sua própria série, porque cada uma vem
 * de um filtro de ticket diferente — ver [embalagens.ts](@/lib/config/embalagens).
 *
 * A régua oficial é "Repetir o ano anterior" (decisão do dono, 16/12/2026): cada mês gasta o
 * mesmo que o mesmo mês do ano anterior, sem índice de variação entre anos.
 *
 * A tabela mostra os MESES DO HORIZONTE (da data base até "Vender até"), não os do ano da
 * data base: a pergunta da tela é "quanto vou gastar até aquela data e com quanto estoque
 * chego lá". Cada linha diz o estoque de hoje, o consumo mês a mês, o total, o estoque que
 * sobra na data escolhida e o que comprar. As linhas vêm separadas pelos grupos de
 * `GRUPOS_EMBALAGEM` (caixas de lenço, sacolas…), cada um com o seu subtotal.
 *
 * Clicar numa linha abre o ano da data base contra o anterior, mês a mês.
 *
 * O estoque é digitado (embalagem não é produto do Linx, não tem saldo para consultar), mas
 * NÃO aqui: quem altera é a tela "Embalagens e Aviamentos" (Rede ScarfMe). Esta aba só lê o
 * mesmo registro, a cada "Gerar projeção".
 */

interface EmbalagemSerie {
  id: string;
  nome: string;
  nota?: string;
  grupo?: string;
  temRegra: boolean;
  janelas: Record<string, number>;
  mensal: MesSerie[];
}

interface Resposta {
  dataBase: string;
  itens: EmbalagemSerie[];
  estoque: Record<string, number>;
  error?: string;
}

const MES_NOME = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];

function fmt(n: number): string {
  return n.toLocaleString("pt-BR", { maximumFractionDigits: 0 });
}
function fmtPct(v: number | null, dec = 1): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const sinal = v > 0 ? "+" : "";
  return `${sinal}${(v * 100).toLocaleString("pt-BR", { minimumFractionDigits: dec, maximumFractionDigits: dec })}%`;
}
function diasNoMes(ano: number, mes: number): number {
  return new Date(Date.UTC(ano, mes, 0)).getUTCDate();
}
/** 'yyyy-MM-dd' + n dias, em UTC puro (sem fuso: é só aritmética de calendário). */
function somarDias(ymd: string, dias: number): string {
  const d = new Date(Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10))));
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}
function ymdBr(ymd: string): string {
  return `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}`;
}
function chaveMes(ano: number, mes: number): string {
  return `${ano}-${String(mes).padStart(2, "0")}`;
}

/** O que dispara a consulta: a tela só busca quando o usuário manda gerar. */
export interface PedidoEmbalagens {
  dataBase: string;
  filial: string | null;
}

interface Props {
  companyKey: CompanyKey;
  pedido: PedidoEmbalagens | null;
  /** Data base e horizonte AO VIVO: mudar "Vender até" ou a regra recalcula sem nova consulta. */
  dataBase: string;
  diasHorizonte: number;
  regra: RegraProjecao;
  /** Avisa a tela-mãe que a consulta está em andamento (o "calculando" é de lá). */
  onLoadingChange?: (carregando: boolean) => void;
}

/** Uma célula de mês do ANO DA DATA BASE (usada no comparativo da linha clicada). */
interface MesCelula {
  /** 'yyyy-MM' */
  mes: string;
  /** Valor que a célula mostra: realizado no mês fechado, projeção no resto. */
  valor: number | null;
  /** O que entra no total do ano (no mês em curso é o mês cheio, não o parcial). */
  valorAno: number;
  qtdeAnoAnterior: number;
  parcial: boolean;
  futuro: boolean;
  criterio: CriterioMes | null;
}

/** Um mês do horizonte (data base → "Vender até"), igual para todas as linhas. */
interface MesHorizonte {
  ano: number;
  mes: number;
  /** 'yyyy-MM' */
  chave: string;
  diasUsados: number;
  diasDoMes: number;
}

/** O consumo de uma linha num mês do horizonte. */
interface ParteLinha {
  /** Consumo do mês CHEIO, pela régua. */
  mesCheio: number;
  /** O que entra no horizonte (mês cheio × dias usados ÷ dias do mês). */
  parcela: number;
}

/** Uma linha da tabela, com a série do ano e a projeção já resolvidas. */
interface LinhaEmbalagem {
  item: EmbalagemSerie;
  grupo: string;
  /** false = embalagem sem regra: a linha existe mas não projeta. */
  temRegra: boolean;
  /** Nada fechou no ano ainda (data base em janeiro): a curva não tem de onde sair. */
  disponivel: boolean;
  estoque: number;
  /** Ano da data base — só o comparativo da linha clicada usa. */
  meses: MesCelula[];
  totalAno: number;
  totalAnoAnterior: number;
  /** Consumo de cada mês do horizonte, por chave 'yyyy-MM'. */
  partes: Map<string, ParteLinha>;
  /** Consumo projetado entre a data base e "Vender até". */
  necessidade: number;
  /** Estoque de hoje − consumo do horizonte. Negativo = vai faltar. */
  estoqueNaData: number;
  /** Dia em que o estoque de hoje acaba, se acabar dentro do horizonte ('yyyy-MM-dd'). */
  acabaEm: string | null;
  sugestao: number;
}

/** Soma de um grupo de linhas (subtotal do grupo e total geral). */
interface Soma {
  estoque: number;
  porMes: Map<string, number>;
  necessidade: number;
  estoqueNaData: number;
  sugestao: number;
}

function somar(linhas: LinhaEmbalagem[]): Soma {
  const porMes = new Map<string, number>();
  let estoque = 0;
  let necessidade = 0;
  let sugestao = 0;
  linhas.forEach((l) => {
    if (!l.temRegra) return;
    estoque += l.estoque;
    necessidade += l.necessidade;
    sugestao += l.sugestao;
    l.partes.forEach((p, chave) => porMes.set(chave, (porMes.get(chave) ?? 0) + p.parcela));
  });
  return { estoque, porMes, necessidade, estoqueNaData: estoque - necessidade, sugestao };
}

export default function ProjecaoEmbalagensPanel({
  companyKey,
  pedido,
  dataBase,
  diasHorizonte,
  regra,
  onLoadingChange,
}: Props) {
  const [itens, setItens] = useState<EmbalagemSerie[]>([]);
  const [estoqueAtual, setEstoqueAtual] = useState<Record<string, number>>({});
  const [carregando, setCarregando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const [expandida, setExpandida] = useState<string | null>(null);

  // ── Consulta: só quando o pedido muda (gerar projeção) ──
  useEffect(() => {
    if (!pedido) return;
    const params = new URLSearchParams({ company: companyKey, base: pedido.dataBase });
    if (pedido.filial) params.set("filial", pedido.filial);

    let cancelado = false;
    setCarregando(true);
    onLoadingChange?.(true);
    setErro(null);
    fetch(`/api/projecao-embalagens?${params.toString()}`, { cache: "no-store" })
      .then(async (r) => {
        const json = (await r.json()) as Resposta;
        if (!r.ok) throw new Error(json?.error || "Erro ao calcular a projeção de embalagens");
        return json;
      })
      .then((json) => {
        if (cancelado) return;
        setItens(Array.isArray(json.itens) ? json.itens : []);
        setEstoqueAtual(json.estoque ?? {});
      })
      .catch((e: Error) => {
        if (cancelado) return;
        setItens([]);
        setErro(e.message || "Erro ao calcular a projeção de embalagens");
      })
      .finally(() => {
        if (cancelado) return;
        setCarregando(false);
        onLoadingChange?.(false);
      });
    return () => {
      cancelado = true;
    };
    // `onLoadingChange` fica fora de propósito: é um callback recriado a cada render da
    // tela-mãe e entraria em laço de carga — ver [[efeito-fetch-strictmode-guard]].
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyKey, pedido]);

  const modoCurva: ModoProjecao | null = REGRAS_CURVA[regra] ?? null;
  const anoBase = Number(dataBase.slice(0, 4));
  /** Último dia do horizonte = a data "Vender até" da tela. */
  const venderAte = diasHorizonte > 0 ? somarDias(dataBase, diasHorizonte - 1) : dataBase;

  /** Os meses que o horizonte atravessa — as colunas da tabela. */
  const mesesHorizonte: MesHorizonte[] = useMemo(() => {
    const out: MesHorizonte[] = [];
    let ano = Number(dataBase.slice(0, 4));
    let mes = Number(dataBase.slice(5, 7));
    let dia = Number(dataBase.slice(8, 10));
    let restantes = diasHorizonte;
    // Mesmo teto do motor: um erro de digitação na data não vira laço infinito.
    for (let guard = 0; restantes > 0 && guard < 48; guard += 1) {
      const dm = diasNoMes(ano, mes);
      const usados = Math.min(restantes, dm - dia + 1);
      out.push({ ano, mes, chave: chaveMes(ano, mes), diasUsados: usados, diasDoMes: dm });
      restantes -= usados;
      dia = 1;
      if (mes === 12) {
        ano += 1;
        mes = 1;
      } else {
        mes += 1;
      }
    }
    return out;
  }, [dataBase, diasHorizonte]);

  // ── Projeção linha a linha ──
  const linhas: LinhaEmbalagem[] = useMemo(() => {
    return itens.map((item) => {
      const perfil = montarPerfil(item.mensal);
      const indice = modoCurva ? indiceDoModo(perfil, modoCurva) : perfil.indice;
      const estoque = Math.max(0, Number(estoqueAtual[item.id] ?? 0) || 0);

      const curva = modoCurva !== null;
      // Regra de janela: o ritmo medido nos últimos N dias, esticado.
      const diasRegra = curva ? diasHorizonte : Number(regra);
      const consumoJanela = Number(item.janelas?.[String(diasRegra)] ?? 0) || 0;
      const disponivel =
        item.temRegra && (curva ? perfil.ultimoMesReal >= 1 && diasHorizonte > 0 : true);
      const ritmoJanela = !curva && diasRegra > 0 ? consumoJanela / diasRegra : 0;

      // Consumo de cada mês do horizonte — a soma deles É a necessidade.
      const partes = new Map<string, ParteLinha>();
      if (disponivel && curva) {
        detalharHorizonte(item.mensal, perfil, modoCurva, indice, dataBase, diasHorizonte).forEach(
          (p) => partes.set(chaveMes(p.ano, p.mes), { mesCheio: p.mesCheio, parcela: p.parcela })
        );
      } else if (disponivel) {
        mesesHorizonte.forEach((m) =>
          partes.set(m.chave, {
            mesCheio: ritmoJanela * m.diasDoMes,
            parcela: ritmoJanela * m.diasUsados,
          })
        );
      }
      const necessidade = !disponivel
        ? 0
        : curva
        ? projetarHorizonte(item.mensal, perfil, modoCurva, indice, dataBase, diasHorizonte)
        : ritmoJanela * diasHorizonte;

      // Em que dia o estoque de hoje acaba: percorre o horizonte acumulando o consumo e,
      // no mês em que ele passa do estoque, acha o dia pela média diária daquele mês.
      let acabaEm: string | null = null;
      if (disponivel && necessidade > estoque) {
        let acumulado = 0;
        let inicioMes = dataBase;
        for (const m of mesesHorizonte) {
          const parcela = partes.get(m.chave)?.parcela ?? 0;
          if (parcela > 0 && acumulado + parcela >= estoque) {
            const porDia = parcela / m.diasUsados;
            const dias = Math.min(m.diasUsados - 1, Math.floor((estoque - acumulado) / porDia));
            acabaEm = somarDias(inicioMes, Math.max(0, dias));
            break;
          }
          acumulado += parcela;
          inicioMes = chaveMes(m.mes === 12 ? m.ano + 1 : m.ano, m.mes === 12 ? 1 : m.mes + 1) + "-01";
        }
      }

      const ritmoDia = curva
        ? diasHorizonte > 0
          ? necessidade / diasHorizonte
          : 0
        : ritmoJanela;

      // Série do ANO DA DATA BASE (o comparativo da linha clicada): mês fechado é o
      // realizado, mês futuro é a projeção, mês em curso mostra o mês CHEIO projetado.
      const meses: MesCelula[] = item.mensal.map((m) => {
        const mesNum = Number(m.mes.slice(5, 7));
        let projetado: number | null = null;
        let criterio: CriterioMes | null = null;
        if (!item.temRegra) {
          projetado = null;
        } else if (modoCurva) {
          const r = projetarMesCheio(perfil, mesNum, modoCurva);
          projetado = perfil.ultimoMesReal >= 1 ? r.valor : null;
          criterio = r.criterio;
        } else {
          projetado = ritmoDia * diasNoMes(anoBase, mesNum);
        }
        const valorAno = m.futuro
          ? projetado ?? 0
          : m.parcial
          ? Math.max(m.qtde, projetado ?? 0)
          : m.qtde;
        return {
          mes: m.mes,
          valor: m.futuro ? projetado : m.parcial ? valorAno : m.qtde,
          valorAno,
          qtdeAnoAnterior: m.qtdeAnoAnterior,
          parcial: m.parcial,
          futuro: m.futuro,
          criterio,
        };
      });

      return {
        item,
        grupo: item.grupo || "Outras",
        temRegra: item.temRegra,
        disponivel,
        estoque,
        meses,
        totalAno: meses.reduce((s, m) => s + m.valorAno, 0),
        totalAnoAnterior: meses.reduce((s, m) => s + m.qtdeAnoAnterior, 0),
        partes,
        necessidade,
        estoqueNaData: estoque - necessidade,
        acabaEm,
        sugestao: disponivel ? Math.max(0, Math.ceil(necessidade - estoque)) : 0,
      };
    });
  }, [itens, modoCurva, regra, dataBase, diasHorizonte, estoqueAtual, anoBase, mesesHorizonte]);

  /** As linhas separadas por grupo, na ordem em que a API manda (a de `GRUPOS_EMBALAGEM`). */
  const grupos = useMemo(() => {
    const mapa = new Map<string, LinhaEmbalagem[]>();
    linhas.forEach((l) => {
      if (!mapa.has(l.grupo)) mapa.set(l.grupo, []);
      mapa.get(l.grupo)!.push(l);
    });
    return Array.from(mapa, ([nome, doGrupo]) => ({ nome, linhas: doGrupo, soma: somar(doGrupo) }));
  }, [linhas]);

  const totais = useMemo(() => {
    const comRegra = linhas.filter((l) => l.temRegra);
    return {
      ...somar(linhas),
      linhas: comRegra.length,
      semRegra: linhas.length - comRegra.length,
      itensAComprar: comRegra.filter((l) => l.sugestao > 0).length,
      itensQueAcabam: comRegra.filter((l) => l.disponivel && l.estoqueNaData < 0).length,
    };
  }, [linhas]);

  const linhaExpandida = linhas.find((l) => l.item.id === expandida) ?? null;
  /** Colunas: nome + estoque + meses + total + estoque na data + comprar. */
  const totalColunas = 2 + mesesHorizonte.length + 3;

  if (!pedido) {
    return (
      <div className={styles.emptyPanel}>
        <div className={styles.emptyTitle}>Gere a projeção</div>
        <div className={styles.emptyText}>
          Escolha a data base e o “Vender até” e clique em <strong>Gerar projeção</strong>. A lista
          de embalagens é fixa — cada linha vem do seu próprio filtro de ticket.
        </div>
      </div>
    );
  }

  /** Tooltip do estoque na data: a frase que responde "com quanto eu chego lá". */
  const textoEstoqueNaData = (estoque: number, consumo: number, acabaEm: string | null) => {
    const sobra = estoque - consumo;
    const conta = `hoje ${fmt(estoque)} − consumo ${fmt(Math.round(consumo))} até ${ymdBr(venderAte)}`;
    if (sobra >= 0) {
      return `Em ${ymdBr(venderAte)} você terá ${fmt(Math.round(sobra))} de estoque (${conta}).`;
    }
    return (
      `Em ${ymdBr(venderAte)} faltarão ${fmt(Math.round(-sobra))} (${conta}).` +
      (acabaEm ? ` O estoque de hoje acaba por volta de ${ymdBr(acabaEm)}.` : "")
    );
  };

  /** Célula do estoque na data: positivo é o que sobra, negativo é o que vai faltar. */
  const celulaEstoqueNaData = (valor: number, titulo: string, negrito = false) => (
    <td
      className={`${styles.num} ${valor < 0 ? styles.varDown : ""}`}
      style={negrito ? { fontWeight: 700 } : undefined}
      title={titulo}
    >
      {fmt(Math.round(valor))}
    </td>
  );

  /** Linha de subtotal (de um grupo) ou de total geral — as mesmas colunas da tabela. */
  const linhaSoma = (rotulo: string, soma: Soma, classe: string) => (
    <tr className={classe}>
      <td className={`${styles.tdLeft} ${styles.stickyCol}`}>{rotulo}</td>
      <td className={styles.num}>{fmt(soma.estoque)}</td>
      {mesesHorizonte.map((m) => (
        <td key={m.chave} className={`${styles.num} ${styles.cellMes}`}>
          <span className={styles.cellQtd}>{fmt(Math.round(soma.porMes.get(m.chave) ?? 0))}</span>
        </td>
      ))}
      <td className={`${styles.num} ${styles.colTotal}`}>
        <span className={styles.cellQtd}>{fmt(Math.round(soma.necessidade))}</span>
      </td>
      {celulaEstoqueNaData(
        soma.estoqueNaData,
        `${rotulo}: ${textoEstoqueNaData(soma.estoque, soma.necessidade, null)}`,
        true
      )}
      <td className={styles.num}>{fmt(soma.sugestao)}</td>
    </tr>
  );

  return (
    <>
      {erro && <div className={styles.erro}>{erro}</div>}

      {/* ── KPIs ─────────────────────────────────────────────────────────── */}
      <div className={styles.kpiStrip}>
        <div className={styles.kpi}>
          <span className={styles.kpiLabel}>Unidades a comprar</span>
          <span className={styles.kpiValue}>{fmt(totais.sugestao)}</span>
          <span className={styles.kpiHint}>
            {fmt(totais.itensAComprar)} de {fmt(totais.linhas)} embalagens
          </span>
        </div>
        <div className={styles.kpi}>
          <span className={styles.kpiLabel}>Consumo até {ymdBr(venderAte)}</span>
          <span className={styles.kpiValue}>{fmt(Math.round(totais.necessidade))}</span>
          <span className={styles.kpiHint}>
            de {ymdBr(dataBase)} a {ymdBr(venderAte)} · {fmt(diasHorizonte)} dias
          </span>
        </div>
        <div className={styles.kpi}>
          <span className={styles.kpiLabel}>Estoque hoje</span>
          <span className={styles.kpiValue}>{fmt(totais.estoque)}</span>
          <span className={styles.kpiHint}>contagem digitada, não o Linx</span>
        </div>
        <div className={styles.kpi}>
          <span className={styles.kpiLabel}>Acabam antes de {ymdBr(venderAte)}</span>
          <span className={styles.kpiValue}>{fmt(totais.itensQueAcabam)}</span>
          <span className={styles.kpiHint}>
            de {fmt(totais.linhas)} embalagens — estoque de hoje não chega até a data
          </span>
        </div>
        {/* Só aparece se alguma embalagem visível estiver sem regra — hoje as pendentes
            estão ocultas (`oculta` em embalagens.ts), então o KPI não polui a faixa. */}
        {totais.semRegra > 0 && (
          <div className={styles.kpi}>
            <span className={styles.kpiLabel}>Sem regra</span>
            <span className={styles.kpiValue}>{fmt(totais.semRegra)}</span>
            <span className={styles.kpiHint}>aguardando o filtro de ticket</span>
          </div>
        )}
      </div>

      {/* ── Embalagem × mês do horizonte ─────────────────────────────────── */}
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <span className={styles.cardTitle}>
            Embalagens de {ymdBr(dataBase)} até {ymdBr(venderAte)} · {REGRA_LABEL[regra]}
          </span>
          <div className={styles.legend}>
            <span className={styles.legendItem}>
              <span className={`${styles.dot} ${styles.dotParcial}`} />
              mês da data base (só os dias que faltam)
            </span>
            <span className={styles.legendItem}>
              <span className={`${styles.dot} ${styles.dotProj}`} />
              projetado
            </span>
          </div>
          <div className={styles.embActions}>
            <span className={styles.embAviso}>
              Estoque da Rede ScarfMe ·{" "}
              <Link href={`/${companyKey}/embalagens-aviamentos`}>alterar em Embalagens e Aviamentos</Link>
            </span>
          </div>
        </div>
        <div className={`${styles.tableScroll} ${styles.tableScrollFixo}`}>
          <table
            className={`${styles.table} ${styles.mensalTable} ${styles.embTable} ${styles.tabelaFixa}`}
          >
            <thead>
              <tr>
                <th className={`${styles.thLeft} ${styles.stickyCol}`}>Embalagem</th>
                <th title="Contagem digitada em Embalagens e Aviamentos">Estoque hoje</th>
                {mesesHorizonte.map((m) => (
                  <th
                    key={m.chave}
                    title={
                      m.diasUsados < m.diasDoMes
                        ? `${MES_NOME[m.mes - 1]}/${m.ano}: entram ${m.diasUsados} de ${m.diasDoMes} dias`
                        : `${MES_NOME[m.mes - 1]}/${m.ano}: mês inteiro`
                    }
                  >
                    {MES_NOME[m.mes - 1]}/{String(m.ano).slice(2)}
                    {m.diasUsados < m.diasDoMes && (
                      <span className={styles.embThDias}>{m.diasUsados} d</span>
                    )}
                  </th>
                ))}
                <th className={styles.colTotal} title={`Consumo de ${ymdBr(dataBase)} até ${ymdBr(venderAte)}`}>
                  Total até {ymdBr(venderAte).slice(0, 5)}
                </th>
                <th title="Estoque de hoje − consumo até a data. Negativo = vai faltar.">
                  Estoque em {ymdBr(venderAte).slice(0, 5)}
                </th>
                <th>Comprar</th>
              </tr>
            </thead>
            <tbody>
              {linhas.length === 0 ? (
                <tr>
                  <td className={`${styles.tdLeft} ${styles.stickyCol}`} colSpan={totalColunas}>
                    <span className={styles.muted}>
                      {carregando ? "Carregando…" : "Sem dados para o escopo."}
                    </span>
                  </td>
                </tr>
              ) : (
                grupos.map((g, gi) => (
                  <Fragment key={g.nome}>
                    {/* Respiro entre um grupo e outro — é o que faz os grupos se lerem
                        separados sem virar uma tabela por grupo. */}
                    {gi > 0 && (
                      <tr className={styles.embGrupoGap} aria-hidden="true">
                        <td colSpan={totalColunas} />
                      </tr>
                    )}
                    <tr className={styles.embGrupoHead}>
                      <td className={`${styles.tdLeft} ${styles.stickyCol}`}>{g.nome}</td>
                      <td colSpan={totalColunas - 1} />
                    </tr>
                    {g.linhas.map((l) => {
                      const ativa = expandida === l.item.id;
                      return (
                        <tr
                          key={l.item.id}
                          className={ativa ? styles.embRowAtiva : undefined}
                          onClick={() => setExpandida(ativa ? null : l.item.id)}
                          title={l.item.nota ?? ""}
                        >
                          <td className={`${styles.tdLeft} ${styles.stickyCol}`}>
                            {l.item.nome}
                            {!l.temRegra && <span className={styles.embSemRegra}>sem regra</span>}
                          </td>
                          <td className={styles.num}>{fmt(l.estoque)}</td>
                          {mesesHorizonte.map((m, mi) => {
                            const parte = l.partes.get(m.chave);
                            const parcial = m.diasUsados < m.diasDoMes;
                            return (
                              <td
                                key={m.chave}
                                className={`${styles.num} ${styles.cellMes} ${
                                  mi === 0 && parcial ? styles.cellParcial : styles.cellProj
                                }`}
                                title={
                                  parte
                                    ? `${MES_NOME[m.mes - 1]}/${m.ano} · ${REGRA_LABEL[regra]}: ${fmt(
                                        Math.round(parte.mesCheio)
                                      )} no mês cheio${
                                        parcial
                                          ? ` · entram ${m.diasUsados} de ${m.diasDoMes} dias = ${fmt(
                                              Math.round(parte.parcela)
                                            )}`
                                          : ""
                                      }`
                                    : ""
                                }
                              >
                                <span className={styles.cellQtd}>
                                  {parte ? fmt(Math.round(parte.parcela)) : "—"}
                                </span>
                              </td>
                            );
                          })}
                          <td className={`${styles.num} ${styles.colTotal}`}>
                            <span className={styles.cellQtd}>
                              {l.disponivel ? fmt(Math.round(l.necessidade)) : "—"}
                            </span>
                          </td>
                          {l.disponivel ? (
                            celulaEstoqueNaData(
                              l.estoqueNaData,
                              textoEstoqueNaData(l.estoque, l.necessidade, l.acabaEm)
                            )
                          ) : (
                            <td className={styles.num}>—</td>
                          )}
                          <td className={`${styles.num} ${l.sugestao > 0 ? styles.embComprar : ""}`}>
                            {l.disponivel ? fmt(l.sugestao) : "—"}
                          </td>
                        </tr>
                      );
                    })}
                    {/* Subtotal só faz sentido com mais de uma linha no grupo. */}
                    {g.linhas.length > 1 && linhaSoma(`Total ${g.nome.toLowerCase()}`, g.soma, styles.embSubtotal)}
                  </Fragment>
                ))
              )}
            </tbody>
            {linhas.length > 0 && <tfoot>{linhaSoma("Total geral", totais, "")}</tfoot>}
          </table>
        </div>
      </div>

      {/* ── Comparação com o ano anterior, da embalagem escolhida ────────── */}
      {linhaExpandida && <ComparativoAno linha={linhaExpandida} anoBase={anoBase} />}
    </>
  );
}

/** O ano da embalagem escolhida contra o mesmo mês do ano anterior. */
function ComparativoAno({ linha, anoBase }: { linha: LinhaEmbalagem; anoBase: number }) {
  const variacao =
    linha.totalAnoAnterior > 0 ? linha.totalAno / linha.totalAnoAnterior - 1 : null;

  return (
    <div className={styles.card}>
      <div className={styles.cardHead}>
        <span className={styles.cardTitle}>
          {linha.item.nome} · {anoBase} contra {anoBase - 1}
        </span>
        {linha.item.nota && <span className={styles.embAviso}>{linha.item.nota}</span>}
      </div>
      <div className={styles.tableScroll}>
        <table className={`${styles.table} ${styles.mensalTable} ${styles.tabelaFixa}`}>
          <thead>
            <tr>
              <th className={`${styles.thLeft} ${styles.stickyCol}`}>Série</th>
              {linha.meses.map((m) => (
                <th key={m.mes}>{MES_NOME[Number(m.mes.slice(5, 7)) - 1]}</th>
              ))}
              <th className={styles.colTotal}>Total</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className={`${styles.tdLeft} ${styles.stickyCol}`}>{anoBase}</td>
              {linha.meses.map((m) => {
                const pct =
                  m.qtdeAnoAnterior > 0 && m.valor != null ? m.valor / m.qtdeAnoAnterior - 1 : null;
                return (
                  <td
                    key={m.mes}
                    className={`${styles.num} ${styles.cellMes} ${
                      m.futuro ? styles.cellProj : m.parcial ? styles.cellParcial : ""
                    }`}
                  >
                    <span className={styles.cellQtd}>
                      {m.valor == null ? "—" : fmt(Math.round(m.valor))}
                    </span>
                    {/* Sem venda no mesmo mês do ano anterior não há comparação: célula
                        vazia, em vez de um "—" que chama atenção sem dizer nada. */}
                    {pct == null ? (
                      <span className={styles.cellPct} aria-hidden="true" />
                    ) : (
                      <span
                        className={`${styles.cellPct} ${pct >= 0 ? styles.varUp : styles.varDown}`}
                      >
                        {fmtPct(pct)}
                      </span>
                    )}
                    {(m.parcial || m.futuro) && <span className={styles.cellFlag}>proj.</span>}
                  </td>
                );
              })}
              <td className={`${styles.num} ${styles.colTotal}`}>
                <span className={styles.cellQtd}>{fmt(Math.round(linha.totalAno))}</span>
                <span
                  className={`${styles.cellPct} ${
                    variacao == null ? styles.muted : variacao >= 0 ? styles.varUp : styles.varDown
                  }`}
                >
                  {fmtPct(variacao)}
                </span>
              </td>
            </tr>
            <tr>
              <td className={`${styles.tdLeft} ${styles.stickyCol}`}>{anoBase - 1}</td>
              {linha.meses.map((m) => (
                <td key={m.mes} className={`${styles.num} ${styles.cellMes}`}>
                  <span className={styles.cellQtd}>{fmt(m.qtdeAnoAnterior)}</span>
                </td>
              ))}
              <td className={`${styles.num} ${styles.colTotal}`}>
                <span className={styles.cellQtd}>{fmt(linha.totalAnoAnterior)}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
