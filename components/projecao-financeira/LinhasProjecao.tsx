"use client";

import { Fragment, useMemo, useState } from "react";

import { COMPRA_GASTO_FORNECEDORES, rotuloFornecedor } from "@/lib/utils/compra-gastos-agregacao";
import type { ProjecaoLinha, TotaisAba } from "@/lib/projecao-financeira/motor";
import type { AbaProjecao, AjusteLinha } from "@/lib/projecao-financeira/tipos";
import type { CompraGastoFornecedor } from "@/lib/types/compra-gasto";

import { brl, brlCurto, custo, dataBr, dataCurta, mesAno, n0, pct } from "./format";
import styles from "./ProjecaoFinanceira.module.css";

interface Props {
  aba: AbaProjecao;
  projecoes: ProjecaoLinha[];
  totais: TotaisAba;
  ano: number;
  hoje: string;
  mesesCoresAtivas: number;
  podeEditar: boolean;
  onAjuste: (key: string, patch: AjusteLinha | null) => void;
}

type Ordem = "desembolso" | "duraAte" | "nome" | "venda";

function Duplo({ novo, anterior }: { novo: number; anterior: number }) {
  const total = novo + anterior;
  if (Math.round(total) === 0) return <span className={styles.mut}>—</span>;
  return (
    <span
      className={styles.duplo}
      title={`Parcela de compra feita no mês: ${brl(novo)}\nResto de parcelas de compra anterior: ${brl(anterior)}`}
    >
      <span className={styles.duploTotal}>{n0(total)}</span>
      {novo > 0.5 && anterior > 0.5 && (
        <span className={styles.duploPartes}>
          <span className={styles.parteNova}>{n0(novo)}</span>
          <span className={styles.parteAnterior}>+ {n0(anterior)}</span>
        </span>
      )}
      {novo > 0.5 && anterior <= 0.5 && (
        <span className={styles.duploPartes}>
          <span className={styles.parteNova}>nova</span>
        </span>
      )}
      {novo <= 0.5 && anterior > 0.5 && (
        <span className={styles.duploPartes}>
          <span className={styles.parteAnterior}>anteriores</span>
        </span>
      )}
    </span>
  );
}

function situacao(p: ProjecaoLinha, hoje: string) {
  if (!p.linha.ativa) return <span className={styles.tag}>sem compra</span>;
  if (p.compras.some((c) => c.data === hoje)) return <span className={`${styles.tag} ${styles.tagRuptura}`}>comprar agora</span>;
  if (p.totais.diasRuptura > 0) return <span className={`${styles.tag} ${styles.tagRuptura}`}>{p.totais.diasRuptura}d ruptura</span>;
  if (p.compras.length > 0 && p.linha.custo <= 0) return <span className={`${styles.tag} ${styles.tagManual}`}>sem custo</span>;
  return <span className={`${styles.tag} ${styles.tagOk}`}>ok</span>;
}

export default function LinhasProjecao({ aba, projecoes, totais, ano, hoje, mesesCoresAtivas, podeEditar, onAjuste }: Props) {
  const [busca, setBusca] = useState("");
  const [ordem, setOrdem] = useState<Ordem>("desembolso");
  const [mostrarInativas, setMostrarInativas] = useState(false);
  const [aberta, setAberta] = useState<string | null>(null);

  const visiveis = useMemo(() => {
    const t = busca.trim().toUpperCase();
    const lista = projecoes.filter(
      (p) =>
        (mostrarInativas || p.linha.ativa) &&
        (!t || p.linha.nome.includes(t) || p.linha.linhas.some((l) => l.includes(t)))
    );
    const cmp: Record<Ordem, (a: ProjecaoLinha, b: ProjecaoLinha) => number> = {
      desembolso: (a, b) => b.totais.desembolso + b.antes.desembolso - (a.totais.desembolso + a.antes.desembolso),
      duraAte: (a, b) => (a.duraAte ?? "9999").localeCompare(b.duraAte ?? "9999"),
      nome: (a, b) => a.linha.nome.localeCompare(b.linha.nome),
      venda: (a, b) => b.totais.demanda - a.totais.demanda,
    };
    return lista.sort(cmp[ordem]);
  }, [projecoes, busca, ordem, mostrarInativas]);

  const inativas = projecoes.filter((p) => !p.linha.ativa).length;
  const agora = projecoes.filter((p) => p.compras.some((c) => c.data === hoje)).length;
  const comRuptura = projecoes.filter((p) => p.linha.ativa && p.totais.diasRuptura > 0).length;
  const anoAnt = ano - 1;

  return (
    <div>
      <div className={styles.kpis} style={{ marginBottom: 12 }}>
        <div className={styles.kpi}>
          <div className={styles.kpiLabel}>Compras no ano (pedido)</div>
          <div className={styles.kpiValor}>{brlCurto(totais.ano.compraValor)}</div>
          <div className={styles.kpiNota}>{n0(totais.ano.compraQtd)} peças em {ano}</div>
        </div>
        <div className={styles.kpi}>
          <div className={styles.kpiLabel}>Desembolso em {ano}</div>
          <div className={styles.kpiValor}>{brlCurto(totais.ano.desembolso)}</div>
          <div className={styles.kpiNota}>parcelas das compras projetadas que vencem no ano</div>
        </div>
        <div className={styles.kpi}>
          <div className={styles.kpiLabel}>Comprar já</div>
          <div className={`${styles.kpiValor} ${agora > 0 ? styles.warnTxt : ""}`}>{agora} linhas</div>
          <div className={styles.kpiNota}>
            {brlCurto(totais.antes.compraValor)} em pedidos antes de jan/{String(ano).slice(2)} — confira se já não estão no
            &ldquo;a pagar&rdquo;
          </div>
        </div>
        <div className={styles.kpi}>
          <div className={styles.kpiLabel}>Com ruptura prevista</div>
          <div className={`${styles.kpiValor} ${comRuptura > 0 ? styles.neg : ""}`}>{comRuptura} linhas</div>
          <div className={styles.kpiNota}>estoque acaba antes de a compra chegar</div>
        </div>
        {totais.semCusto > 0 && (
          <div className={styles.kpi}>
            <div className={styles.kpiLabel}>Sem custo</div>
            <div className={`${styles.kpiValor} ${styles.warnTxt}`}>{totais.semCusto} linhas</div>
            <div className={styles.kpiNota}>compram, mas sem custo o desembolso fica zero — informe o custo</div>
          </div>
        )}
      </div>

      <div className={styles.tabelaWrap} style={{ marginBottom: 14 }}>
        <table className={styles.tabela}>
          <thead>
            <tr>
              <th>Total {aba === "seda" ? "seda" : "outros produtos"}</th>
              <th className={styles.colAgora} title={`Pedidos de hoje até 31/12/${anoAnt}`}>
                Até dez/{String(anoAnt).slice(2)}
              </th>
              {totais.meses.map((_, i) => (
                <th key={i}>{mesAno(`${ano}-${String(i + 1).padStart(2, "0")}`)}</th>
              ))}
              <th className={styles.colTotal}>{ano}</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Venda projetada (peças)</td>
              <td className={styles.colAgora} />
              {totais.meses.map((m, i) => (
                <td key={i} className={styles.celProj}>
                  {n0(m.demanda)}
                </td>
              ))}
              <td className={styles.colTotal}>{n0(totais.ano.demanda)}</td>
            </tr>
            <tr>
              <td>Compras — valor do pedido (R$)</td>
              <td className={styles.colAgora}>{n0(totais.antes.compraValor)}</td>
              {totais.meses.map((m, i) => (
                <td key={i}>{n0(m.compraValor)}</td>
              ))}
              <td className={styles.colTotal}>{n0(totais.ano.compraValor)}</td>
            </tr>
            <tr className={styles.linhaForte}>
              <td>
                Desembolso (R$)
                <span className={styles.metaLinha}>
                  <span className={styles.parteNova}>verde</span> = parcela da compra do mês ·{" "}
                  <span className={styles.parteAnterior}>cinza</span> = resto de compra anterior
                </span>
              </td>
              <td className={styles.colAgora}>{n0(totais.antes.desembolso)}</td>
              {totais.meses.map((m, i) => (
                <td key={i}>
                  <Duplo novo={m.desembolsoNovo} anterior={m.desembolsoAnterior} />
                </td>
              ))}
              <td className={styles.colTotal}>{n0(totais.ano.desembolso)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className={styles.filtros}>
        <input
          className={styles.input}
          style={{ width: 240 }}
          placeholder="Buscar linha (ex.: 90X90, CETIM)"
          value={busca}
          onChange={(e) => setBusca(e.target.value)}
        />
        <select className={styles.select} value={ordem} onChange={(e) => setOrdem(e.target.value as Ordem)}>
          <option value="desembolso">Ordenar: maior desembolso</option>
          <option value="duraAte">Ordenar: estoque acaba antes</option>
          <option value="venda">Ordenar: maior venda projetada</option>
          <option value="nome">Ordenar: nome</option>
        </select>
        {inativas > 0 && (
          <label className={styles.chip} style={{ cursor: "pointer" }}>
            <input type="checkbox" checked={mostrarInativas} onChange={(e) => setMostrarInativas(e.target.checked)} />
            mostrar {inativas} sem compra
          </label>
        )}
        <span className={styles.cardSub}>
          Estoque considerado = só as cores que venderam nos últimos {mesesCoresAtivas} meses. Clique numa linha para
          abrir o mês a mês.
        </span>
      </div>

      <div className={styles.tabelaWrap}>
        <table className={styles.tabela}>
          <thead>
            <tr>
              <th>Linha</th>
              <th title="Estoque das cores ativas (do total da rede)">Estoque</th>
              <th>Dura até</th>
              <th>Próx. compra</th>
              <th>Venda {anoAnt}</th>
              <th>Projeção {ano}</th>
              <th>Compras {ano}</th>
              <th>Desembolso {ano}</th>
              <th>Fornecedor</th>
              <th>Situação</th>
            </tr>
          </thead>
          <tbody>
            {visiveis.map((p) => {
              const l = p.linha;
              const isOpen = aberta === l.key;
              const cresc = p.totais.vendaAnoAnterior > 0 ? p.totais.demanda / p.totais.vendaAnoAnterior - 1 : null;
              const transito = l.transito.reduce((a, t) => a + t.qtd, 0);
              return (
                <Fragment key={l.key}>
                  <tr
                    className={`${styles.linhaRow} ${isOpen ? styles.linhaAberta : ""} ${!l.ativa ? styles.linhaInativa : ""}`}
                    onClick={() => setAberta(isOpen ? null : l.key)}
                  >
                    <td>
                      <span className={styles.caret}>{isOpen ? "▾" : "▸"}</span>
                      <span className={styles.nomeLinha}>{l.nome}</span>
                      <span className={styles.metaLinha} style={{ paddingLeft: 14 }}>
                        {l.linhas.slice(0, 3).join(" · ")} · ciclo {l.cobertura}d cob / {l.producao}d prod
                      </span>
                    </td>
                    <td title={`${n0(l.estoque.total, "0")} no total da rede · ${l.estoque.skusAtivos} de ${l.estoque.skusComEstoque} cores com estoque estão ativas`}>
                      {n0(l.estoque.considerado, "0")}
                      {l.estoque.total > l.estoque.considerado + 0.5 && (
                        <span className={styles.metaLinha}>de {n0(l.estoque.total)}</span>
                      )}
                      {transito > 0 && <span className={styles.metaLinha}>+{n0(transito)} em trânsito</span>}
                    </td>
                    <td className={p.duraAte && p.duraAte < `${ano}-01-01` ? styles.neg : ""}>
                      {p.duraAte ? dataBr(p.duraAte) : "após o ano"}
                    </td>
                    <td>
                      {p.proximaCompra ? (
                        <>
                          {p.proximaCompra.data === hoje ? <b className={styles.neg}>hoje</b> : dataBr(p.proximaCompra.data)}
                          <span className={styles.metaLinha}>{n0(p.proximaCompra.qtd)} pç</span>
                        </>
                      ) : (
                        <span className={styles.mut}>—</span>
                      )}
                    </td>
                    <td>{n0(p.totais.vendaAnoAnterior, "0")}</td>
                    <td className={styles.celProj}>
                      {n0(p.totais.demanda, "0")}
                      {cresc !== null && <span className={styles.metaLinha}>{pct(cresc)}</span>}
                    </td>
                    <td>
                      {p.totais.compraQtd > 0 ? (
                        <>
                          {brl(p.totais.compraValor)}
                          <span className={styles.metaLinha}>
                            {n0(p.totais.compraQtd)} pç · {p.compras.filter((c) => !c.antesDoAno).length} pedidos
                          </span>
                        </>
                      ) : (
                        <span className={styles.mut}>—</span>
                      )}
                    </td>
                    <td>
                      <b>{p.totais.desembolso > 0 ? brl(p.totais.desembolso) : "—"}</b>
                      {p.antes.desembolso > 0 && (
                        <span className={styles.metaLinha}>+{brl(p.antes.desembolso)} antes de jan</span>
                      )}
                    </td>
                    <td>
                      {rotuloFornecedor(l.fornecedor)}
                      {l.editado.fornecedor && <span className={`${styles.tag} ${styles.tagEdit}`}>editado</span>}
                    </td>
                    <td>{situacao(p, hoje)}</td>
                  </tr>
                  {isOpen && (
                    <tr className={styles.detalhe}>
                      <td colSpan={10}>
                        <DetalheLinha p={p} ano={ano} podeEditar={podeEditar} onAjuste={onAjuste} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {visiveis.length === 0 && (
              <tr>
                <td colSpan={10} className={styles.mut} style={{ textAlign: "center", padding: 18 }}>
                  Nenhuma linha {busca ? "com esse nome" : "nesta aba"}.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function DetalheLinha({
  p,
  ano,
  podeEditar,
  onAjuste,
}: {
  p: ProjecaoLinha;
  ano: number;
  podeEditar: boolean;
  onAjuste: (key: string, patch: AjusteLinha | null) => void;
}) {
  const l = p.linha;
  const anoAnt = String(ano - 1).slice(2);
  const algumEditado = Object.values(l.editado).some(Boolean);

  const numInput = (valor: number, editado: boolean, onChange: (v: number | null) => void, step = "1", width = 80) => (
    <input
      type="number"
      step={step}
      min={0}
      disabled={!podeEditar}
      className={`${styles.input} ${styles.inputNum} ${editado ? styles.inputEditado : ""}`}
      style={{ width }}
      defaultValue={Math.round(valor * 100) / 100}
      key={`${l.key}-${valor}`}
      onBlur={(e) => {
        const v = e.target.value.trim();
        onChange(v === "" ? null : Number(v));
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
    />
  );

  const linhaMeses = (
    rotulo: React.ReactNode,
    agora: React.ReactNode,
    cel: (m: ProjecaoLinha["meses"][number]) => React.ReactNode,
    total: React.ReactNode,
    className?: string
  ) => (
    <tr className={className}>
      <td>{rotulo}</td>
      <td className={styles.colAgora}>{agora}</td>
      {p.meses.map((m) => (
        <td key={m.ym}>{cel(m)}</td>
      ))}
      <td className={styles.colTotal}>{total}</td>
    </tr>
  );

  return (
    <div className={styles.detalheBox} onClick={(e) => e.stopPropagation()}>
      <div className={styles.controles}>
        <label className={styles.campo}>
          <span className={styles.campoLabel}>Fornecedor (forma de pagamento)</span>
          <select
            className={`${styles.select} ${l.editado.fornecedor ? styles.inputEditado : ""}`}
            value={l.fornecedor}
            disabled={!podeEditar}
            onChange={(e) => onAjuste(l.key, { fornecedor: e.target.value as CompraGastoFornecedor })}
            title={COMPRA_GASTO_FORNECEDORES.find((f) => f.valor === l.fornecedor)?.dica}
          >
            {COMPRA_GASTO_FORNECEDORES.map((f) => (
              <option key={f.valor} value={f.valor} title={f.dica}>
                {f.label}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.campo}>
          <span className={styles.campoLabel}>Custo unitário (R$)</span>
          {numInput(l.custo, l.editado.custo, (v) => onAjuste(l.key, { custoUnit: igualPadrao(v, l.custoUnit) }), "0.01", 96)}
        </label>
        <label className={styles.campo}>
          <span className={styles.campoLabel}>Cobertura (dias)</span>
          {numInput(l.cobertura, l.editado.ciclo, (v) => onAjuste(l.key, { coberturaDias: igualPadrao(v, l.coberturaDias) }))}
        </label>
        <label className={styles.campo}>
          <span className={styles.campoLabel}>Produção (dias)</span>
          {numInput(l.producao, l.editado.ciclo, (v) => onAjuste(l.key, { producaoDias: igualPadrao(v, l.producaoDias) }))}
        </label>
        <label className={styles.campo}>
          <span className={styles.campoLabel}>Aba</span>
          <select
            className={`${styles.select} ${l.editado.aba ? styles.inputEditado : ""}`}
            value={l.aba}
            disabled={!podeEditar}
            onChange={(e) => onAjuste(l.key, { aba: e.target.value as AbaProjecao })}
          >
            <option value="outros">Outros produtos</option>
            <option value="seda">Seda</option>
          </select>
        </label>
        <label className={styles.chip} style={{ cursor: podeEditar ? "pointer" : "default" }}>
          <input
            type="checkbox"
            checked={l.ativa}
            disabled={!podeEditar}
            onChange={(e) => onAjuste(l.key, { ativa: e.target.checked })}
          />
          planejar compra
        </label>
        {algumEditado && podeEditar && (
          <button type="button" className={styles.btnLink} onClick={() => onAjuste(l.key, null)}>
            voltar ao padrão
          </button>
        )}
      </div>

      <div className={styles.resumoLinha}>
        <span>
          Custo padrão: <b>{custo(l.custoUnit)}</b> (reposição média das vendas recentes)
        </span>
        <span>
          Estoque considerado: <b>{n0(l.estoque.considerado, "0")}</b> de {n0(l.estoque.total, "0")} ({l.estoque.skusAtivos}{" "}
          de {l.estoque.skusComEstoque} cores ativas)
        </span>
        <span>
          Índice recente: lojas <b>{pct(p.indice.lojas - 1)}</b> · web <b>{pct(p.indice.web - 1)}</b>
        </span>
        {l.transito.length > 0 && (
          <span>
            Em trânsito:{" "}
            {l.transito.map((t) => `${n0(t.qtd)} pç em ${dataBr(t.data)}`).join(" · ")}
          </span>
        )}
      </div>

      <div className={styles.tabelaWrap}>
        <table className={`${styles.tabela} ${styles.tabelaInterna}`}>
          <thead>
            <tr>
              <th>Mês</th>
              <th className={styles.colAgora}>Até dez/{anoAnt}</th>
              {p.meses.map((m) => (
                <th key={m.ym}>{mesAno(m.ym)}</th>
              ))}
              <th className={styles.colTotal}>{ano}</th>
            </tr>
          </thead>
          <tbody>
            {linhaMeses("Lojas", "", (m) => <span className={styles.celProj}>{n0(m.lojas)}</span>, n0(p.totais.demandaLojas))}
            {linhaMeses("Web", "", (m) => <span className={styles.celProj}>{n0(m.web)}</span>, n0(p.totais.demandaWeb))}
            {linhaMeses(
              "Venda projetada",
              "",
              (m) => <b className={styles.celProj}>{n0(m.total)}</b>,
              n0(p.totais.demanda),
              styles.linhaForte
            )}
            {linhaMeses(
              "Estoque no fim do mês",
              n0(l.estoque.considerado, "0"),
              (m) => (
                <span
                  className={m.estoqueFim < 0.5 ? styles.neg : ""}
                  style={{ cursor: "help" }}
                  title={
                    `Começou o mês com ${n0(m.estoqueInicio, "0")}\n` +
                    `+ chegou ${n0(m.chegou, "0")} (compras e trânsito)\n` +
                    `− vendeu ${n0(m.vendido, "0")}\n` +
                    `= ${n0(m.estoqueFim, "0")} no fim do mês` +
                    (m.vendido + 0.5 < m.total ? `\n\nFaltou estoque para ${n0(m.total - m.vendido)} das ${n0(m.total)} peças projetadas.` : "")
                  }
                >
                  {n0(m.estoqueFim, "0")}
                </span>
              ),
              ""
            )}
            {linhaMeses(
              "Compra (peças)",
              p.antes.compraQtd > 0 ? <b>{n0(p.antes.compraQtd)}</b> : "",
              (m) => (m.compraQtd > 0 ? <span className={`${styles.tag} ${styles.tagCompra}`}>{n0(m.compraQtd)}</span> : ""),
              n0(p.totais.compraQtd)
            )}
            {linhaMeses(
              "Compra (R$)",
              n0(p.antes.compraValor),
              (m) => n0(m.compraValor),
              n0(p.totais.compraValor)
            )}
            {linhaMeses(
              "Desembolso (R$)",
              n0(p.antes.desembolso),
              (m) => <DuploSimples novo={m.desembolsoNovo} anterior={m.desembolsoAnterior} />,
              n0(p.totais.desembolso),
              styles.linhaForte
            )}
          </tbody>
        </table>
      </div>

      {p.compras.length > 0 && (
        <div className={styles.resumoLinha} style={{ marginTop: 10, marginBottom: 0, flexDirection: "column", gap: 4 }}>
          <b>Pedidos projetados ({rotuloFornecedor(l.fornecedor)})</b>
          {p.compras.map((c) => (
            <span key={c.data}>
              {dataBr(c.data)} → chega {dataBr(c.chegada)}: <b>{n0(c.qtd)} pç</b> · {brl(c.valor)}
              {c.parcelas.length > 0 && (
                <span className={styles.mut}>
                  {" "}
                  — parcelas {c.parcelas.map((x) => `${dataCurta(x.vencimento)} ${brlCurto(x.valor)}`).join(", ")}
                </span>
              )}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** Digitar o próprio valor de fábrica não é edição: apaga o ajuste em vez de gravar o mesmo número. */
function igualPadrao(v: number | null, padrao: number): number | null {
  if (v === null || !Number.isFinite(v)) return null;
  return Math.abs(v - padrao) < 0.005 ? null : v;
}

function DuploSimples({ novo, anterior }: { novo: number; anterior: number }) {
  return <Duplo novo={novo} anterior={anterior} />;
}
