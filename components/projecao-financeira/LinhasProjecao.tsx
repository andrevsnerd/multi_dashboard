"use client";

import { Fragment, useMemo, useState } from "react";

import { COMPRA_GASTO_FORNECEDORES, rotuloFornecedor } from "@/lib/utils/compra-gastos-agregacao";
import type { PerfilProjecao } from "@/lib/config/projecao-financeira";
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
  perfil: PerfilProjecao;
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

export default function LinhasProjecao({ aba, projecoes, totais, ano, perfil, hoje, mesesCoresAtivas, podeEditar, onAjuste }: Props) {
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
              <th>Total {aba === "seda" ? "seda" : perfil.temSeda ? "outros produtos" : "produtos"}</th>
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
          placeholder={perfil.temSeda ? "Buscar linha (ex.: 90X90, CETIM)" : "Buscar grupo (ex.: CAPAS, AUDIO)"}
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
                        <DetalheLinha p={p} ano={ano} temSeda={perfil.temSeda} podeEditar={podeEditar} onAjuste={onAjuste} />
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
  temSeda,
  podeEditar,
  onAjuste,
}: {
  p: ProjecaoLinha;
  ano: number;
  temSeda: boolean;
  podeEditar: boolean;
  onAjuste: (key: string, patch: AjusteLinha | null) => void;
}) {
  const l = p.linha;
  const anoAnt = String(ano - 1).slice(2);
  const [verPedidos, setVerPedidos] = useState(false);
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
        {temSeda && (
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
        )}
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
              (m) => (
                <DicaSkus p={p} ym={m.ym} tipo="venda">
                  <b className={styles.celProj}>{n0(m.total)}</b>
                </DicaSkus>
              ),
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
              (m) =>
                m.compraQtd > 0 ? (
                  <DicaSkus p={p} ym={m.ym} tipo="compra">
                    <span className={`${styles.tag} ${styles.tagCompra}`}>{n0(m.compraQtd)}</span>
                  </DicaSkus>
                ) : (
                  ""
                ),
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

      <TabelaSkus p={p} ano={ano} />

      {p.compras.length > 0 && (
        <div className={styles.resumoLinha} style={{ marginTop: 10, marginBottom: 0, flexDirection: "column", gap: 4 }}>
          <b>
            Pedidos projetados ({rotuloFornecedor(l.fornecedor)})
            {p.nivel === "sku" && <span className={styles.mut}> — os SKUs que pedem na mesma semana viram um pedido</span>}
          </b>
          {(verPedidos ? p.compras : p.compras.slice(0, PEDIDOS_VISIVEIS)).map((c) => (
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
          {p.compras.length > PEDIDOS_VISIVEIS && (
            <button type="button" className={styles.btnLink} style={{ alignSelf: "flex-start" }} onClick={() => setVerPedidos((v) => !v)}>
              {verPedidos ? "mostrar só os primeiros" : `mostrar os ${p.compras.length} pedidos`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const SKUS_NA_DICA = 12;

function qtdCurta(v: number): string {
  if (v >= 9.95) return n0(v);
  return v.toLocaleString("pt-BR", { maximumFractionDigits: 1 });
}

/**
 * Passar o mouse na venda projetada (ou na compra) de um mês: quais SKUs formam o número e
 * quanto de cada. Só na conta por SKU — na conta pela linha o número não vem de SKU.
 */
function DicaSkus({
  p,
  ym,
  tipo,
  children,
}: {
  p: ProjecaoLinha;
  ym: string;
  tipo: "venda" | "compra";
  children: React.ReactNode;
}) {
  const [pos, setPos] = useState<{ left: number; top: number; acima: boolean } | null>(null);
  if (p.nivel !== "sku" || p.skus.length === 0) return <>{children}</>;

  const mes = Number(ym.slice(5, 7)) - 1;
  const lista = pos
    ? p.skus
        .map((x) => ({ x, q: (tipo === "venda" ? x.demandaMeses[mes] : x.compraMeses[mes]) ?? 0 }))
        .filter((i) => i.q >= 0.05)
        .sort((a, b) => b.q - a.q)
    : [];
  const total = lista.reduce((a, i) => a + i.q, 0);
  const resto = lista.slice(SKUS_NA_DICA);

  return (
    <span
      className={styles.dicaAlvo}
      onMouseEnter={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        const acima = r.bottom + 340 > window.innerHeight;
        setPos({ left: Math.max(8, Math.min(r.left - 120, window.innerWidth - 400)), top: acima ? r.top - 6 : r.bottom + 6, acima });
      }}
      onMouseLeave={() => setPos(null)}
    >
      {children}
      {pos && (
        <span
          className={styles.dicaSkus}
          style={{ left: pos.left, top: pos.top, transform: pos.acima ? "translateY(-100%)" : undefined }}
        >
          <b>
            {tipo === "venda" ? "Venda projetada" : "Compra"} {mesAno(ym)}: {qtdCurta(total)} pç em {n0(lista.length, "0")} SKUs
          </b>
          {lista.slice(0, SKUS_NA_DICA).map(({ x, q }) => (
            <span key={x.sku.key} className={styles.dicaSkusLinha}>
              <span className={styles.dicaSkusNome}>
                {x.sku.descricao || x.sku.produto}
                {(x.sku.corDescricao || x.sku.cor) && <span className={styles.mut}> · {x.sku.corDescricao || x.sku.cor}</span>}
              </span>
              <b>{qtdCurta(q)}</b>
            </span>
          ))}
          {resto.length > 0 && (
            <span className={`${styles.dicaSkusLinha} ${styles.mut}`}>
              <span>+ {n0(resto.length)} SKUs</span>
              <span>{qtdCurta(resto.reduce((a, i) => a + i.q, 0))}</span>
            </span>
          )}
          {tipo === "venda" && <span className={styles.mut}>fração = venda média baixa repartida no mês</span>}
        </span>
      )}
    </span>
  );
}

const SKUS_VISIVEIS = 25;
const PEDIDOS_VISIVEIS = 8;

/**
 * Produto × cor da linha. Na conta por SKU mostra o que cada um compra e o que sobra; na conta
 * pela linha mostra só estoque × venda (é aí que se vê a sobra que a soma da linha esconde).
 */
function TabelaSkus({ p, ano }: { p: ProjecaoLinha; ano: number }) {
  const [todos, setTodos] = useState(false);
  const porSku = p.nivel === "sku";
  const skus = p.linha.skus;
  if (skus.length === 0) return null;

  const linhasSku = porSku
    ? p.skus
    : skus.map((sku) => ({ sku, custo: sku.custo, demandaAno: 0, duraAte: null, compraQtd: 0, compraValor: 0, sobraFimAno: 0, faltaAno: 0, demandaMeses: [], compraMeses: [] }));
  const visiveis = todos ? linhasSku : linhasSku.slice(0, SKUS_VISIVEIS);
  const cobertura = (est: number, vm: number) => (vm > 0 ? est / vm : est > 0 ? Infinity : 0);
  const sobraTotal = porSku ? p.skus.reduce((a, x) => a + x.sobraFimAno, 0) : 0;
  const sobraValor = porSku ? p.skus.reduce((a, x) => a + x.sobraFimAno * x.custo, 0) : 0;
  const comCompra = porSku ? p.skus.filter((x) => x.compraQtd > 0).length : 0;
  const parados = skus.filter((x) => cobertura(x.estoque, x.vendaMes) >= 6).length;

  return (
    <div style={{ marginTop: 12 }}>
      <div className={styles.resumoLinha} style={{ marginBottom: 6 }}>
        <b>Por SKU (produto × cor)</b>
        <span>{n0(skus.length, "0")} ativos</span>
        {porSku ? (
          <>
            <span>
              {n0(comCompra, "0")} compram em {ano}
            </span>
            <span title="Estoque que continua parado em 31/12 mesmo vendendo o projetado — sobra de um SKU não abate a compra de outro">
              sobra em 31/12: <b>{n0(sobraTotal, "0")} pç</b> ({brlCurto(sobraValor)} a custo)
            </span>
          </>
        ) : (
          <span className={styles.mut}>
            visão geral: o estoque de um SKU cobre a venda de outro — para ver por SKU, use o &ldquo;Ver por&rdquo; no topo
          </span>
        )}
        <span>{n0(parados, "0")} com 6+ meses de estoque</span>
      </div>
      <div className={styles.tabelaWrap}>
        <table className={`${styles.tabela} ${styles.tabelaInterna}`}>
          <thead>
            <tr>
              <th>Produto</th>
              <th>Cor</th>
              <th title="Estoque positivo da rede">Estoque</th>
              <th title="Venda média mensal recente (6 meses, os 3 últimos com peso dobrado)">Venda/mês</th>
              <th title="Estoque ÷ venda/mês">Cobertura</th>
              <th title="Fatia do SKU na venda recente da linha">Mix</th>
              {porSku && (
                <>
                  <th title="Último dia com estoque sem comprar nada">Dura até</th>
                  <th>Venda {ano}</th>
                  <th>Compra {ano}</th>
                  <th>Compra (R$)</th>
                  <th title="Estoque que sobra em 31/12">Sobra 31/12</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {visiveis.map((x) => {
              const cob = cobertura(x.sku.estoque, x.sku.vendaMes);
              return (
                <tr key={x.sku.key}>
                  <td>
                    {x.sku.descricao || x.sku.produto}
                    <span className={styles.metaLinha}>{x.sku.produto}</span>
                  </td>
                  <td>{x.sku.corDescricao || x.sku.cor || "—"}</td>
                  <td>{n0(x.sku.estoque, "0")}</td>
                  <td>{x.sku.vendaMes >= 0.95 ? n0(x.sku.vendaMes) : x.sku.vendaMes.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}</td>
                  <td className={cob >= 6 ? styles.neg : cob < 1 ? styles.mut : ""}>
                    {cob === Infinity ? "∞" : cob === 0 ? "0" : `${cob.toLocaleString("pt-BR", { maximumFractionDigits: 1 })} m`}
                  </td>
                  <td className={styles.mut}>
                    {((x.sku.mixLojas + x.sku.mixWeb) * 50).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%
                  </td>
                  {porSku && (
                    <>
                      <td>{x.duraAte ? dataBr(x.duraAte) : `passa de ${ano}`}</td>
                      <td>{n0(x.demandaAno)}</td>
                      <td>
                        {x.compraQtd > 0 ? <span className={`${styles.tag} ${styles.tagCompra}`}>{n0(x.compraQtd)}</span> : "—"}
                      </td>
                      <td>{n0(x.compraValor)}</td>
                      <td className={x.sobraFimAno >= 1 && x.compraQtd === 0 ? styles.neg : ""}>{n0(x.sobraFimAno)}</td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {linhasSku.length > SKUS_VISIVEIS && (
        <button type="button" className={styles.btnLink} onClick={() => setTodos((v) => !v)}>
          {todos ? "mostrar só os primeiros" : `mostrar todos os ${n0(linhasSku.length)} SKUs`}
        </button>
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
