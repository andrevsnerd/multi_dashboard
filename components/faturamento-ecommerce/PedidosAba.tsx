"use client";

import { Fragment, useCallback, useEffect, useState, type FormEvent } from "react";

import { PADROES, type EmpresaFat } from "@/lib/faturamento-ecommerce/config";
import type {
  ClienteFatDetalhe,
  FatLookups,
  PedidoLinxDetalhe,
  PedidoLinxInput,
  PedidoLinxItem,
  PedidoLinxResumo,
} from "@/lib/faturamento-ecommerce/types";

import { fmtBRL, fmtData, fmtDoc, useFatApi } from "./api";
import { ItensCard, rotuloEntrega, type ItemTela } from "./FaturamentoAba";
import styles from "./FaturamentoEcommerce.module.css";

interface Props {
  empresa: EmpresaFat;
  lookups: FatLookups;
  podeGravar: boolean;
  ativo: boolean;
  /** Cliente escolhido na aba Clientes (atalho para um pedido novo). */
  clienteSelecionado: ClienteFatDetalhe | null;
  onIrParaClientes: () => void;
  /** Leva o pedido para a aba Faturamento (NF a partir do saldo dele). */
  onFaturar: (p: PedidoLinxDetalhe) => Promise<void>;
}

const STATUS_LABEL: Record<PedidoLinxResumo["status"], { label: string; tom: string }> = {
  aberto: { label: "aberto", tom: "alerta" },
  parcial: { label: "faturado em parte", tom: "neutro" },
  faturado: { label: "faturado", tom: "ok" },
  cancelado: { label: "cancelado", tom: "erro" },
};

const chaveItem = (i: { produto: string; cor: string; entrega: string; itemPedido: string; tamanho: number }) =>
  `${i.produto}|${i.cor}|${i.entrega}|${i.itemPedido}|${i.tamanho}`;
const temVariasEntregas = (d: PedidoLinxDetalhe) => d.itens.some((i) => rotuloEntrega(i.entrega));

/**
 * Pedidos de venda do Linx (form 080201SPK): criar, alterar (o já faturado/cancelado fica), excluir
 * enquanto nenhuma NF saiu, cancelar/desfazer saldo e mandar faturar — a NF baixa o saldo, e o pedido
 * pode sair em várias NFs. O envio da NF-e à SEFAZ continua no Linx.
 */
export default function PedidosAba(props: Props) {
  const [sub, setSub] = useState<"lista" | "editor">("lista");
  const [editando, setEditando] = useState<PedidoLinxDetalhe | null>(null);
  const [chaveEditor, setChaveEditor] = useState(0);
  const [versaoLista, setVersaoLista] = useState(0);

  const abrirEditor = (p: PedidoLinxDetalhe | null) => {
    setEditando(p);
    setChaveEditor((k) => k + 1);
    setSub("editor");
  };

  return (
    <div className={styles.wrapper}>
      <div className={styles.subtabs}>
        <button
          type="button"
          className={`${styles.subtab} ${sub === "lista" ? styles.subtabAtiva : ""}`}
          onClick={() => setSub("lista")}
        >
          Pedidos
        </button>
        <button
          type="button"
          className={`${styles.subtab} ${sub === "editor" ? styles.subtabAtiva : ""}`}
          onClick={() => setSub("editor")}
        >
          {editando ? `Alterar pedido ${editando.pedido}` : "Novo pedido"}
        </button>
      </div>
      <div hidden={sub !== "lista"}>
        <ListaPedidos
          {...props}
          ativo={props.ativo && sub === "lista"}
          versao={versaoLista}
          onEditar={abrirEditor}
          onNovo={() => abrirEditor(null)}
        />
      </div>
      <div hidden={sub !== "editor"}>
        <EditorPedido
          key={chaveEditor}
          {...props}
          inicial={editando}
          onAlterado={() => setVersaoLista((v) => v + 1)}
          onNovo={() => abrirEditor(null)}
          onExcluido={() => {
            setVersaoLista((v) => v + 1);
            abrirEditor(null);
            setSub("lista");
          }}
        />
      </div>
    </div>
  );
}

// ── Lista ───────────────────────────────────────────────────────────────────

function ListaPedidos({
  empresa,
  lookups,
  podeGravar,
  ativo,
  versao,
  onFaturar,
  onEditar,
  onNovo,
}: Props & { versao: number; onEditar: (p: PedidoLinxDetalhe) => void; onNovo: () => void }) {
  const api = useFatApi(empresa);
  const { get } = api;
  const [status, setStatus] = useState("abertos");
  const [busca, setBusca] = useState("");
  const [filial, setFilial] = useState("");
  const [lista, setLista] = useState<PedidoLinxResumo[] | null>(null);
  const [carregando, setCarregando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const [aberto, setAberto] = useState<string | null>(null);
  const [detalhes, setDetalhes] = useState<Record<string, PedidoLinxDetalhe>>({});
  const [ocupado, setOcupado] = useState<string | null>(null);
  const [excluir, setExcluir] = useState<PedidoLinxResumo | null>(null);
  const [cancelar, setCancelar] = useState<PedidoLinxDetalhe | null>(null);
  const [desfazer, setDesfazer] = useState<{ pedido: string; numero: string; qtde: number } | null>(null);

  const carregar = useCallback(
    async (e?: FormEvent) => {
      e?.preventDefault();
      setCarregando(true);
      setErro(null);
      try {
        setLista(await get<PedidoLinxResumo[]>("/pedidos", { status, busca: busca.trim(), filial }));
        setDetalhes({});
      } catch (err) {
        setErro((err as Error).message);
      } finally {
        setCarregando(false);
      }
    },
    [get, status, busca, filial]
  );

  // Carrega ao abrir a aba e sempre que um pedido for salvo/excluído no editor.
  const [versaoCarregada, setVersaoCarregada] = useState<number | null>(null);
  useEffect(() => {
    if (!ativo || versaoCarregada === versao) return;
    setVersaoCarregada(versao);
    void carregar();
  }, [ativo, versao, versaoCarregada, carregar]);

  const recarregarDetalhe = async (pedido: string): Promise<PedidoLinxDetalhe> => {
    const d = await api.get<PedidoLinxDetalhe>(`/pedidos/${pedido}`);
    setDetalhes((prev) => ({ ...prev, [pedido]: d }));
    return d;
  };

  const acao = async (pedido: string, fn: (d: PedidoLinxDetalhe) => Promise<void> | void) => {
    setOcupado(pedido);
    setErro(null);
    setAviso(null);
    try {
      // Sempre com o pedido fresco (o saldo pode ter mudado no Linx).
      await fn(await recarregarDetalhe(pedido));
    } catch (err) {
      setErro((err as Error).message);
    } finally {
      setOcupado(null);
    }
  };

  const confirmarExclusao = async () => {
    if (!excluir) return;
    const p = excluir.pedido;
    setOcupado(p);
    setErro(null);
    try {
      await api.del(`/pedidos/${p}`);
      setExcluir(null);
      setAviso(`Pedido ${p} excluído do Linx.`);
      await carregar();
    } catch (err) {
      setErro((err as Error).message);
      setExcluir(null);
    } finally {
      setOcupado(null);
    }
  };

  const confirmarDesfazer = async () => {
    if (!desfazer) return;
    setOcupado(desfazer.pedido);
    setErro(null);
    try {
      await api.del(`/pedidos/${desfazer.pedido}/cancelamento`, { numero: desfazer.numero });
      setAviso(`Cancelamento ${desfazer.numero} desfeito: ${desfazer.qtde} peça(s) voltaram a faturar no pedido ${desfazer.pedido}.`);
      setDesfazer(null);
      await carregar();
    } catch (err) {
      setErro((err as Error).message);
      setDesfazer(null);
    } finally {
      setOcupado(null);
    }
  };

  return (
    <div className={styles.card}>
      <div className={styles.cardHead}>
        <h2 className={styles.cardTitle}>Pedidos de venda</h2>
        {podeGravar && (
          <button type="button" className={`${styles.btnPrimario} ${styles.btnMini}`} onClick={onNovo}>
            + Novo pedido
          </button>
        )}
      </div>
      <form className={styles.linhaBusca} onSubmit={carregar}>
        <select className={styles.select} style={{ maxWidth: 180 }} value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="abertos">A faturar</option>
          <option value="faturados">Faturados</option>
          <option value="cancelados">Com saldo cancelado</option>
          <option value="todos">Todos</option>
        </select>
        {lookups.filiaisNota.length > 1 && (
          <select className={styles.select} style={{ maxWidth: 260 }} value={filial} onChange={(e) => setFilial(e.target.value)}>
            <option value="">Todas as filiais</option>
            {lookups.filiaisNota.map((f) => (
              <option key={f.filial} value={f.filial}>
                {f.filial}
              </option>
            ))}
          </select>
        )}
        <input
          className={styles.input}
          placeholder="nº do pedido, cliente (nome ou código) ou texto da OBS"
          value={busca}
          onChange={(e) => setBusca(e.target.value)}
        />
        <button type="submit" className={styles.btn} disabled={carregando}>
          {carregando ? "Buscando…" : "Buscar"}
        </button>
      </form>
      <p className={styles.muted}>
        Pedidos digitados aqui, no Linx ou vindos do Corporativo. Sem busca, mostra os do último ano. O pedido não mexe no
        estoque: a baixa acontece na NF, que pode faturar o pedido inteiro ou em partes. O que não for sair, cancele o saldo.
      </p>
      {erro && <div className={styles.erroBox}>{erro}</div>}
      {aviso && <div className={styles.okBox}>{aviso}</div>}

      <div className={styles.tabelaWrap}>
        <table className={styles.tabela}>
          <thead>
            <tr>
              <th>Pedido</th>
              <th>Emissão</th>
              <th>Cliente</th>
              <th>Filial</th>
              <th className={styles.num}>Peças</th>
              <th className={styles.num}>Faturadas</th>
              <th className={styles.num}>Canceladas</th>
              <th className={styles.num}>A faturar</th>
              <th className={styles.num}>Valor a faturar</th>
              <th>Situação</th>
              <th>Digitado por</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {lista && lista.length === 0 && (
              <tr>
                <td colSpan={12} className={styles.vazio}>
                  Nenhum pedido encontrado.
                </td>
              </tr>
            )}
            {!lista && !erro && (
              <tr>
                <td colSpan={12} className={styles.vazio}>
                  {carregando ? "Carregando…" : "—"}
                </td>
              </tr>
            )}
            {lista?.map((p) => {
              const st = STATUS_LABEL[p.status];
              const podeExcluir = podeGravar && p.nfs === 0 && p.qtdeEntregue === 0;
              return (
                <Fragment key={p.pedido}>
                  <tr>
                    <td className={styles.mono}>
                      <strong>{p.pedido}</strong>
                    </td>
                    <td>{fmtData(p.emissao)}</td>
                    <td>
                      {p.cliente}
                      {p.clienteCodigo && <span className={styles.muted}> · {p.clienteCodigo}</span>}
                    </td>
                    <td>{p.filial}</td>
                    <td className={styles.num}>{p.qtdeOriginal}</td>
                    <td className={styles.num}>{p.qtdeEntregue}</td>
                    <td className={styles.num}>{p.qtdeCancelada || ""}</td>
                    <td className={styles.num}>
                      <strong>{p.qtdeEntregar}</strong>
                    </td>
                    <td className={styles.num}>{fmtBRL(p.valorEntregar)}</td>
                    <td>
                      <span className={`${styles.badge} ${styles[`badge_${st.tom}`]}`}>{st.label}</span>
                      {p.nfs > 0 && <span className={styles.muted}> {p.nfs} NF{p.nfs === 1 ? "" : "s"}</span>}
                    </td>
                    <td className={styles.muted}>{p.criadoPor === "CORP WEB" ? "Corporativo" : p.criadoPor}</td>
                    <td>
                      <div className={styles.acoes} style={{ flexWrap: "nowrap" }}>
                        <button
                          type="button"
                          className={`${styles.btnTexto} ${styles.btnMini}`}
                          onClick={async () => {
                            if (aberto === p.pedido) return setAberto(null);
                            setAberto(p.pedido);
                            if (!detalhes[p.pedido]) {
                              try {
                                await recarregarDetalhe(p.pedido);
                              } catch (err) {
                                setErro((err as Error).message);
                              }
                            }
                          }}
                        >
                          {aberto === p.pedido ? "fechar" : "ver"}
                        </button>
                        {podeGravar && p.qtdeEntregar > 0 && (
                          <button
                            type="button"
                            className={`${styles.btnPrimario} ${styles.btnMini}`}
                            disabled={ocupado !== null}
                            onClick={() => acao(p.pedido, onFaturar)}
                          >
                            {ocupado === p.pedido ? "…" : "Faturar"}
                          </button>
                        )}
                        {podeGravar && (
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnMini}`}
                            disabled={ocupado !== null}
                            onClick={() => acao(p.pedido, onEditar)}
                          >
                            Alterar
                          </button>
                        )}
                        {podeGravar && p.qtdeEntregar > 0 && (
                          <button
                            type="button"
                            className={`${styles.btnTexto} ${styles.btnMini}`}
                            disabled={ocupado !== null}
                            onClick={() => acao(p.pedido, (d) => setCancelar(d))}
                          >
                            cancelar saldo
                          </button>
                        )}
                        {podeExcluir && (
                          <button
                            type="button"
                            className={`${styles.btnTexto} ${styles.btnMini}`}
                            disabled={ocupado !== null}
                            onClick={() => setExcluir(p)}
                          >
                            excluir
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  {aberto === p.pedido && (
                    <tr>
                      <td colSpan={12}>
                        {detalhes[p.pedido] ? (
                          <DetalhePedido
                            d={detalhes[p.pedido]}
                            onDesfazer={
                              podeGravar ? (c) => setDesfazer({ pedido: p.pedido, numero: c.numero, qtde: c.qtde }) : undefined
                            }
                          />
                        ) : (
                          <span className={styles.muted}>Carregando…</span>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {excluir && (
        <div className={styles.modalOverlay} role="dialog" aria-modal="true">
          <div className={styles.modal}>
            <h2 className={styles.cardTitle}>Excluir o pedido {excluir.pedido}?</h2>
            <p>
              {excluir.cliente} — {excluir.qtdeOriginal} peça(s), {fmtBRL(excluir.valorOriginal)}.
            </p>
            <div className={styles.avisoBox}>
              O pedido sai do Linx. Só dá para excluir pedido que nenhuma NF faturou (senão, cancele o saldo).
              {excluir.criadoPor === "CORP WEB" && " O pedido do Corporativo fica como cancelado."}
            </div>
            <div className={styles.acoes}>
              <button type="button" className={styles.btnPerigo} onClick={confirmarExclusao} disabled={ocupado !== null}>
                {ocupado ? "Excluindo…" : "Sim, excluir"}
              </button>
              <button type="button" className={styles.btnTexto} onClick={() => setExcluir(null)}>
                Voltar
              </button>
            </div>
          </div>
        </div>
      )}

      {desfazer && (
        <div className={styles.modalOverlay} role="dialog" aria-modal="true">
          <div className={styles.modal}>
            <h2 className={styles.cardTitle}>Desfazer o cancelamento {desfazer.numero}?</h2>
            <p>
              {desfazer.qtde} peça(s) voltam a faturar no pedido {desfazer.pedido}.
            </p>
            <div className={styles.acoes}>
              <button type="button" className={styles.btnPrimario} onClick={confirmarDesfazer} disabled={ocupado !== null}>
                {ocupado ? "Desfazendo…" : "Sim, desfazer"}
              </button>
              <button type="button" className={styles.btnTexto} onClick={() => setDesfazer(null)}>
                Voltar
              </button>
            </div>
          </div>
        </div>
      )}

      {cancelar && (
        <CancelarSaldoModal
          empresa={empresa}
          d={cancelar}
          onFechar={() => setCancelar(null)}
          onCancelado={async (msg) => {
            setCancelar(null);
            setAviso(msg);
            await carregar();
          }}
        />
      )}
    </div>
  );
}

function DetalhePedido({
  d,
  onDesfazer,
}: {
  d: PedidoLinxDetalhe;
  onDesfazer?: (c: PedidoLinxDetalhe["cancelamentos"][number]) => void;
}) {
  const entregas = temVariasEntregas(d);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div className={styles.muted}>
        Cond. pagamento {d.condicaoPgto || "—"} · tabela {d.tabelaPreco || "—"} · {d.transportadora || "sem transportadora"}
        {d.corporativo && " · pedido do Corporativo"}
        {d.obs && <> · OBS: {d.obs}</>}
      </div>
      <table className={styles.tabela}>
        <thead>
          <tr>
            <th>Produto</th>
            <th>Cor</th>
            <th>Tam.</th>
            {entregas && <th>Entrega</th>}
            <th className={styles.num}>Preço</th>
            <th className={styles.num}>Pedido</th>
            <th className={styles.num}>Faturado</th>
            <th className={styles.num}>Cancelado</th>
            <th className={styles.num}>A faturar</th>
            <th className={styles.num}>Estoque {d.filial}</th>
          </tr>
        </thead>
        <tbody>
          {d.itens.map((i) => (
            <tr key={chaveItem(i)}>
              <td>
                <span className={styles.mono}>{i.produto}</span> {i.descricao}
              </td>
              <td>
                {i.cor} {i.descCor}
              </td>
              <td>{i.tamanhoLabel}</td>
              {entregas && <td>{rotuloEntrega(i.entrega) || "sem data"}</td>}
              <td className={styles.num}>{fmtBRL(i.preco)}</td>
              <td className={styles.num}>{i.qtdeOriginal}</td>
              <td className={styles.num}>{i.qtdeEntregue}</td>
              <td className={styles.num}>{i.qtdeCancelada || ""}</td>
              <td className={styles.num}>
                <strong>{i.saldo}</strong>
              </td>
              <td className={styles.num}>{i.estoque ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {d.notas.length > 0 && (
        <div className={styles.muted}>
          NFs:{" "}
          {d.notas
            .map((x) => `${x.nf}/${x.serie} (${fmtData(x.emissao)}, ${x.qtde} pç${x.cancelada ? ", CANCELADA" : ""})`)
            .join(" · ")}
        </div>
      )}
      {d.cancelamentos.length > 0 && (
        <div className={styles.muted} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <span>Cancelamentos:</span>
          {d.cancelamentos.map((c) => (
            <span key={c.numero}>
              nº {c.numero} ({fmtData(c.data)}, {c.qtde} pç, {fmtBRL(c.valor)}
              {c.tipo ? `, ${c.tipo.toLowerCase()}` : ""}
              {c.obs ? ` — ${c.obs}` : ""})
              {onDesfazer && (
                <>
                  {" "}
                  <button type="button" className={`${styles.btnTexto} ${styles.btnMini}`} onClick={() => onDesfazer(c)}>
                    desfazer
                  </button>
                </>
              )}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Cancelar saldo ──────────────────────────────────────────────────────────

function CancelarSaldoModal({
  empresa,
  d,
  onFechar,
  onCancelado,
}: {
  empresa: EmpresaFat;
  d: PedidoLinxDetalhe;
  onFechar: () => void;
  onCancelado: (msg: string) => Promise<void>;
}) {
  const api = useFatApi(empresa);
  const comSaldo = d.itens.filter((i) => i.saldo > 0);
  const [qtdes, setQtdes] = useState<Record<string, number>>(() => Object.fromEntries(comSaldo.map((i) => [chaveItem(i), i.saldo])));
  const [tipo, setTipo] = useState("DESISTENCIA");
  const [obs, setObs] = useState("");
  const [gravando, setGravando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const entregas = temVariasEntregas(d);
  const total = comSaldo.reduce((s, i) => s + (qtdes[chaveItem(i)] ?? 0), 0);
  const valor = comSaldo.reduce((s, i) => s + (qtdes[chaveItem(i)] ?? 0) * i.preco, 0);

  const gravar = async () => {
    setGravando(true);
    setErro(null);
    try {
      const itens = comSaldo
        .filter((i) => (qtdes[chaveItem(i)] ?? 0) > 0)
        .map((i: PedidoLinxItem) => ({
          produto: i.produto,
          cor: i.cor,
          entrega: i.entrega,
          itemPedido: i.itemPedido,
          tamanho: i.tamanho,
          qtde: qtdes[chaveItem(i)],
        }));
      const r = await api.send<{ numero: string; qtde: number; valor: number }>(`/pedidos/${d.pedido}/cancelamento`, "POST", {
        itens,
        tipo,
        obs,
      });
      await onCancelado(`Pedido ${d.pedido}: cancelamento nº ${r.numero} — ${r.qtde} peça(s), ${fmtBRL(r.valor)}.`);
    } catch (err) {
      setErro((err as Error).message);
    } finally {
      setGravando(false);
    }
  };

  return (
    <div className={styles.modalOverlay} role="dialog" aria-modal="true">
      <div className={styles.modal} style={{ maxWidth: 900, width: "95vw" }}>
        <h2 className={styles.cardTitle}>Cancelar saldo do pedido {d.pedido}</h2>
        <p className={styles.muted}>
          {d.cliente} — o que for cancelado sai do &quot;a faturar&quot; (o pedido continua registrando o que foi pedido). Não mexe
          no estoque. Dá para desfazer depois.
        </p>
        <div className={styles.tabelaWrap} style={{ maxHeight: 360, overflowY: "auto" }}>
          <table className={styles.tabela}>
            <thead>
              <tr>
                <th>Produto</th>
                <th>Cor</th>
                <th>Tam.</th>
                {entregas && <th>Entrega</th>}
                <th className={styles.num}>A faturar</th>
                <th className={styles.num}>Cancelar</th>
              </tr>
            </thead>
            <tbody>
              {comSaldo.map((i) => {
                const k = chaveItem(i);
                return (
                  <tr key={k}>
                    <td>
                      <span className={styles.mono}>{i.produto}</span> {i.descricao}
                    </td>
                    <td>
                      {i.cor} {i.descCor}
                    </td>
                    <td>{i.tamanhoLabel}</td>
                    {entregas && <td>{rotuloEntrega(i.entrega) || "sem data"}</td>}
                    <td className={styles.num}>{i.saldo}</td>
                    <td className={styles.num}>
                      <input
                        className={`${styles.input} ${styles.inputNum}`}
                        style={{ width: 70 }}
                        value={String(qtdes[k] ?? 0)}
                        onChange={(e) => {
                          const q = Math.max(0, Math.min(i.saldo, Math.round(Number(e.target.value.replace(/\D/g, "")) || 0)));
                          setQtdes((prev) => ({ ...prev, [k]: q }));
                        }}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className={styles.grid}>
          <label className={styles.campo}>
            <span className={styles.label}>Motivo</span>
            <select className={styles.select} value={tipo} onChange={(e) => setTipo(e.target.value)}>
              <option value="DESISTENCIA">Desistência</option>
              <option value="DIVERGENCIA">Divergência</option>
            </select>
          </label>
          <label className={`${styles.campo} ${styles.span2}`}>
            <span className={styles.label}>Observação</span>
            <input className={styles.input} value={obs} onChange={(e) => setObs(e.target.value)} />
          </label>
        </div>
        {erro && <div className={styles.erroBox}>{erro}</div>}
        <div className={styles.acoes}>
          <button type="button" className={styles.btnPerigo} onClick={gravar} disabled={gravando || total === 0}>
            {gravando ? "Cancelando…" : `Cancelar ${total} peça(s) — ${fmtBRL(valor)}`}
          </button>
          <button
            type="button"
            className={styles.btnTexto}
            onClick={() => setQtdes(Object.fromEntries(comSaldo.map((i) => [chaveItem(i), 0])))}
            disabled={gravando}
          >
            zerar
          </button>
          <button type="button" className={styles.btnTexto} onClick={onFechar} disabled={gravando}>
            Voltar
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Novo / alterar ──────────────────────────────────────────────────────────

/** Itens do pedido para alterar: uma linha por tamanho, com a linha do pedido e o mínimo (faturado + cancelado). */
function itensParaEditar(d: PedidoLinxDetalhe): ItemTela[] {
  return d.itens
    .filter((i) => i.qtdeOriginal > 0)
    .map((i, k) => ({
      chave: `${chaveItem(i)}|${k}`,
      produto: i.produto,
      descricao: i.descricao,
      cor: i.cor,
      descCor: i.descCor,
      tamanho: i.tamanho,
      tamanhoLabel: i.tamanhoLabel,
      qtde: i.qtdeOriginal,
      preco: i.preco,
      estoque: i.estoque,
      pedidoEntrega: i.entrega,
      pedidoItem: i.itemPedido,
      minimo: i.qtdeEntregue + i.qtdeCancelada,
    }));
}

function EditorPedido({
  empresa,
  lookups,
  podeGravar,
  clienteSelecionado,
  onIrParaClientes,
  onFaturar,
  inicial,
  onAlterado,
  onNovo,
  onExcluido,
}: Props & {
  inicial: PedidoLinxDetalhe | null;
  onAlterado: () => void;
  onNovo: () => void;
  onExcluido: () => void;
}) {
  const api = useFatApi(empresa);
  const padrao = PADROES[empresa].nota;
  // Pedido de atacado sai, em geral, pela Matriz (fora do rodízio); sem ela, pela principal.
  const filialPadrao = lookups.filiaisNota.find((f) => f.extra)?.filial ?? lookups.filialNotaPadrao;
  const travado = Boolean(inicial?.cabecalhoTravado);

  const [cliente, setCliente] = useState<ClienteFatDetalhe | null>(inicial ? null : clienteSelecionado);
  const [codigoCliente, setCodigoCliente] = useState("");
  const [erroCliente, setErroCliente] = useState<string | null>(null);
  const [filial, setFilial] = useState(inicial?.filial ?? filialPadrao);
  const [condicao, setCondicao] = useState(inicial?.condicaoPgto || clienteSelecionado?.condicaoPgto || padrao.condicaoPgto);
  const [tabela, setTabela] = useState(inicial?.tabelaPreco || clienteSelecionado?.codigoTabPreco || "01");
  const [tipoFrete, setTipoFrete] = useState(inicial?.tipoFrete || padrao.tipoFrete);
  const [transp, setTransp] = useState(inicial?.transportadora || padrao.transportadora);
  const [redesp, setRedesp] = useState(inicial?.transpRedespacho || inicial?.transportadora || padrao.transpRedespacho);
  const [obs, setObs] = useState(inicial?.obs ?? "");
  const [itens, setItens] = useState<ItemTela[]>(() => (inicial ? itensParaEditar(inicial) : []));
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const [salvo, setSalvo] = useState<{ pedido: string; novo: boolean } | null>(null);
  const [excluindo, setExcluindo] = useState(false);
  const [confirmarExclusao, setConfirmarExclusao] = useState(false);
  const [faturando, setFaturando] = useState(false);

  // Alterando: carrega o cadastro do cliente do pedido. (`get` é estável; o objeto `api` não.)
  const { get } = api;
  const codigoClienteInicial = inicial?.clienteCodigo;
  useEffect(() => {
    if (!codigoClienteInicial) return;
    let vivo = true;
    get<ClienteFatDetalhe>(`/clientes/${codigoClienteInicial}`)
      .then((c) => {
        if (vivo) setCliente(c);
      })
      .catch((e: Error) => {
        if (vivo) setErroCliente(e.message);
      });
    return () => {
      vivo = false;
    };
  }, [get, codigoClienteInicial]);

  /** Cliente novo no pedido: condição e tabela de preço passam a ser as do cadastro dele. */
  const trocarCliente = (c: ClienteFatDetalhe | null) => {
    setCliente(c);
    if (c) {
      if (c.condicaoPgto) setCondicao(c.condicaoPgto);
      if (c.codigoTabPreco) setTabela(c.codigoTabPreco);
    }
  };

  const carregarCliente = async (e?: FormEvent) => {
    e?.preventDefault();
    setErroCliente(null);
    try {
      trocarCliente(await api.get<ClienteFatDetalhe>(`/clientes/${codigoCliente.replace(/\D/g, "")}`));
    } catch (err) {
      setErroCliente((err as Error).message);
    }
  };

  const editavel = !inicial || inicial.editavel;
  const subtotal = itens.reduce((s, i) => s + i.qtde * i.preco, 0);
  const pecas = itens.reduce((s, i) => s + i.qtde, 0);

  const salvar = async () => {
    if (!cliente) return;
    setSalvando(true);
    setErro(null);
    setSalvo(null);
    const pedido: PedidoLinxInput = {
      empresa,
      pedido: inicial?.pedido,
      filial,
      clienteCodigo: cliente.codigo,
      condicaoPgto: condicao,
      tabelaPreco: tabela,
      tipoFrete,
      transportadora: transp,
      transpRedespacho: redesp,
      obs,
      // Linha que já existe vai com a chave dela; tamanho zerado também vai (zera aquele tamanho).
      itens: itens
        .filter((i) => i.qtde > 0 || i.pedidoEntrega)
        .map((i) => ({
          produto: i.produto,
          cor: i.cor,
          tamanho: i.tamanho,
          qtde: i.qtde,
          preco: i.preco,
          entrega: i.pedidoEntrega,
          itemPedido: i.pedidoItem,
        })),
    };
    try {
      const r = await api.send<{ pedido: string; novo: boolean }>("/pedidos", "POST", { pedido });
      setSalvo(r);
      onAlterado();
    } catch (err) {
      setErro((err as Error).message);
    } finally {
      setSalvando(false);
    }
  };

  const faturarSalvo = async (pedido: string) => {
    setFaturando(true);
    setErro(null);
    try {
      await onFaturar(await api.get<PedidoLinxDetalhe>(`/pedidos/${pedido}`));
    } catch (err) {
      setErro((err as Error).message);
    } finally {
      setFaturando(false);
    }
  };

  const excluir = async () => {
    if (!inicial) return;
    setExcluindo(true);
    setErro(null);
    try {
      await api.del(`/pedidos/${inicial.pedido}`);
      onExcluido();
    } catch (err) {
      setErro((err as Error).message);
    } finally {
      setExcluindo(false);
      setConfirmarExclusao(false);
    }
  };

  if (salvo) {
    return (
      <div className={styles.okBox}>
        <strong>
          Pedido {salvo.pedido} {salvo.novo ? "criado" : "alterado"} no Linx — {pecas} peça(s), {fmtBRL(subtotal)}.
        </strong>
        <div>
          O pedido não mexe no estoque. Para faturar, gere a NF a partir dele (inteiro ou em partes).
          {inicial?.corporativo && " O pedido do Corporativo foi atualizado com os itens novos."}
        </div>
        <div className={styles.acoes}>
          {podeGravar && (
            <button type="button" className={`${styles.btnPrimario} ${styles.btnMini}`} onClick={() => faturarSalvo(salvo.pedido)} disabled={faturando}>
              {faturando ? "Abrindo…" : "Faturar agora"}
            </button>
          )}
          <button type="button" className={`${styles.btn} ${styles.btnMini}`} onClick={onNovo}>
            Novo pedido
          </button>
        </div>
        {erro && <div className={styles.erroBox}>{erro}</div>}
      </div>
    );
  }

  return (
    <div className={styles.wrapper}>
      {inicial && !inicial.editavel && (
        <div className={styles.avisoBox}>O pedido {inicial.pedido} não é de produto acabado — altere pelo Linx.</div>
      )}
      {inicial?.corporativo && (
        <div className={styles.infoBox}>
          Pedido do e-commerce Corporativo: ao salvar, o pedido no Corporativo passa a ter os mesmos itens; ao excluir, fica
          cancelado lá.
        </div>
      )}
      {travado && (
        <div className={styles.infoBox}>
          O pedido {inicial?.pedido} já tem peça faturada ou cancelada: cliente e filial ficam; nos itens, o já faturado/cancelado
          é o mínimo de cada tamanho. O que não vai sair, cancele o saldo na lista.
        </div>
      )}

      {/* Cliente */}
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <h2 className={styles.cardTitle}>{inicial ? `Pedido ${inicial.pedido} — cliente` : "Cliente do pedido"}</h2>
          {!travado && (
            <button type="button" className={styles.btnTexto} onClick={onIrParaClientes}>
              buscar / cadastrar na aba Clientes
            </button>
          )}
        </div>
        {cliente ? (
          <div className={styles.clienteResumo}>
            <span>
              <strong>{cliente.codigo}</strong> — {cliente.razaoSocial}
            </span>
            <span>{fmtDoc(cliente.cpfCnpj)}</span>
            <span>
              {cliente.endereco.cidade}/{cliente.endereco.uf}
            </span>
            <span className={styles.muted}>Linx: {cliente.nomeClifor}</span>
            {editavel && !travado && (
              <button type="button" className={`${styles.btnTexto} ${styles.btnMini}`} onClick={() => trocarCliente(null)}>
                trocar
              </button>
            )}
          </div>
        ) : inicial ? (
          <span className={styles.muted}>{erroCliente ? "" : "Carregando o cliente…"}</span>
        ) : (
          <>
            <form className={styles.linhaBusca} onSubmit={carregarCliente}>
              <input
                className={styles.input}
                placeholder="Código do cliente (ex.: 835350)"
                value={codigoCliente}
                onChange={(e) => setCodigoCliente(e.target.value)}
              />
              <button type="submit" className={styles.btn} disabled={!codigoCliente.trim()}>
                Carregar
              </button>
            </form>
            {clienteSelecionado && (
              <div>
                <button type="button" className={`${styles.btnTexto} ${styles.btnMini}`} onClick={() => trocarCliente(clienteSelecionado)}>
                  usar o cliente escolhido na aba Clientes: {clienteSelecionado.codigo} — {clienteSelecionado.razaoSocial}
                </button>
              </div>
            )}
          </>
        )}
        {erroCliente && <div className={styles.erroBox}>{erroCliente}</div>}
      </div>

      {/* Cabeçalho */}
      <div className={styles.card}>
        <h2 className={styles.cardTitle}>Cabeçalho do pedido</h2>
        <div className={styles.grid}>
          <label className={styles.campo}>
            <span className={styles.label}>Filial (a NF do pedido sai por ela)</span>
            <select className={styles.select} value={filial} onChange={(e) => setFilial(e.target.value)} disabled={!editavel || travado}>
              {lookups.filiaisNota.map((f) => (
                <option key={f.filial} value={f.filial}>
                  {f.extra ? `${f.rotulo ?? "EXTRA"} — ` : ""}
                  {f.filial}
                </option>
              ))}
            </select>
          </label>
          <Sel label="Cond. pagamento" value={condicao} onChange={setCondicao} opcoes={lookups.condicoesPgto} disabled={!editavel} />
          <Sel label="Tabela de preço" value={tabela} onChange={setTabela} opcoes={lookups.tabelasPreco} disabled={!editavel} />
          <Sel label="Tipo de frete" value={tipoFrete} onChange={setTipoFrete} opcoes={lookups.tiposFrete} disabled={!editavel} />
          <Sel label="Transportadora" value={transp} onChange={setTransp} opcoes={lookups.transportadoras} disabled={!editavel} />
          <Sel label="Transp. redespacho" value={redesp} onChange={setRedesp} opcoes={lookups.transportadoras} disabled={!editavel} />
          <label className={`${styles.campo} ${styles.span2}`}>
            <span className={styles.label}>OBS (vai para a NF do pedido — ex.: ordem de compra do cliente)</span>
            <textarea
              className={styles.input}
              rows={2}
              value={obs}
              onChange={(e) => setObs(e.target.value)}
              disabled={!editavel}
              style={{ resize: "vertical" }}
            />
          </label>
        </div>
        <p className={styles.muted}>
          Preço dos itens vem da tabela {tabela}. Trocar a tabela não muda o preço dos itens já incluídos.
        </p>
      </div>

      {editavel ? (
        <ItensCard empresa={empresa} filial={filial} itens={itens} setItens={setItens} tabela={tabela} semObs titulo="Itens do pedido" />
      ) : (
        inicial && <DetalhePedido d={inicial} />
      )}

      {editavel && (
        <div className={styles.card}>
          <div className={styles.cardHead}>
            <h2 className={styles.cardTitle}>
              {pecas} peça(s) · {fmtBRL(subtotal)}
            </h2>
            <div className={styles.acoes}>
              {podeGravar && inicial?.podeExcluir && (
                <button type="button" className={styles.btnTexto} onClick={() => setConfirmarExclusao(true)} disabled={salvando || excluindo}>
                  excluir pedido
                </button>
              )}
              {podeGravar && (
                <button
                  type="button"
                  className={styles.btnPrimario}
                  onClick={salvar}
                  disabled={!cliente || pecas === 0 || salvando || excluindo}
                >
                  {salvando ? "Salvando…" : inicial ? "Salvar alterações no Linx" : "Salvar pedido no Linx"}
                </button>
              )}
            </div>
          </div>
          {!cliente && !inicial && <p className={styles.muted}>Escolha o cliente para salvar.</p>}
          {erro && <div className={styles.erroBox}>{erro}</div>}
        </div>
      )}

      {confirmarExclusao && inicial && (
        <div className={styles.modalOverlay} role="dialog" aria-modal="true">
          <div className={styles.modal}>
            <h2 className={styles.cardTitle}>Excluir o pedido {inicial.pedido}?</h2>
            <div className={styles.avisoBox}>
              O pedido sai do Linx. Só dá para excluir pedido que nenhuma NF faturou.
              {inicial.corporativo && " O pedido do Corporativo fica como cancelado."}
            </div>
            <div className={styles.acoes}>
              <button type="button" className={styles.btnPerigo} onClick={excluir} disabled={excluindo}>
                {excluindo ? "Excluindo…" : "Sim, excluir"}
              </button>
              <button type="button" className={styles.btnTexto} onClick={() => setConfirmarExclusao(false)}>
                Voltar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Sel({
  label,
  value,
  onChange,
  opcoes,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  opcoes: { value: string; label: string }[];
  disabled?: boolean;
}) {
  const lista = opcoes.some((o) => o.value === value) ? opcoes : [{ value, label: value || "—" }, ...opcoes];
  return (
    <label className={styles.campo}>
      <span className={styles.label}>{label}</span>
      <select className={styles.select} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
        {lista.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}
