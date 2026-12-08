"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { useAuth } from "@/components/auth/AuthContext";
import type { CompanyKey } from "@/lib/config/company";
import { RETIRADA_STATUS_LABEL, type RetiradaStatus } from "@/lib/retiradas/destinos";

import styles from "./RetiradasEcommercePage.module.css";

type Perfil = "admin" | "ecommerce" | "loja" | "consulta";

interface Item {
  titulo: string;
  variante: string | null;
  sku: string | null;
  qtde: number;
}

interface Pedido {
  orderId: string;
  orderName: string;
  createdAt: string;
  cancelledAt: string | null;
  financialStatus: string | null;
  shippingTitle: string;
  customerName: string | null;
  customerPhone: string | null;
  total: number;
  itens: Item[];
  destino: string | null;
  destinoLabel: string | null;
  destinoPor: string | null;
  enviadoPor: string | null;
  enviadoEm: string | null;
  recebidoPor: string | null;
  recebidoEm: string | null;
  status: RetiradaStatus;
}

interface Estado {
  escopo: {
    perfil: Perfil;
    podeEnviar: boolean;
    podeReceber: boolean;
    podeAlterarInicio: boolean;
    destinosLoja: string[];
  };
  destinos: Array<{ key: string; label: string }>;
  pedidos: Pedido[];
  sync: { ultimaVarredura: string | null; erro: string | null };
  inicio: string;
  inicioPadrao: string;
}

type Aba = RetiradaStatus | "todos";
type Acao = "enviar" | "desfazer-envio" | "receber" | "desfazer-recebimento" | "destino";

const PAGO = new Set(["PAID", "PARTIALLY_REFUNDED"]);
const POLL_MS = 60_000;

function dataHora(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** ISO → "YYYY-MM-DD" do dia em São Paulo (valor do <input type="date">). */
function diaSaoPaulo(iso: string): string {
  return new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
}

function diaCurto(iso: string): string {
  return new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

function moeda(valor: number): string {
  return valor.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function abasDoPerfil(perfil: Perfil): Aba[] {
  if (perfil === "loja") return ["em_transito", "recebido", "todos"];
  return ["aguardando_envio", "em_transito", "recebido", "cancelado", "todos"];
}

const ABA_LABEL: Record<Aba, string> = {
  aguardando_envio: "Aguardando envio",
  em_transito: "Enviados à loja",
  recebido: "Recebidos na loja",
  cancelado: "Cancelados",
  todos: "Todos",
};

const ABA_LABEL_LOJA: Partial<Record<Aba, string>> = {
  em_transito: "A receber",
  recebido: "Recebidos",
};

export default function RetiradasEcommercePage({ companyKey }: { companyKey: CompanyKey }) {
  const { user } = useAuth();
  const username = user?.username ?? "";

  const [estado, setEstado] = useState<Estado | null>(null);
  const [loading, setLoading] = useState(true);
  const [atualizando, setAtualizando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [aba, setAba] = useState<Aba | null>(null);
  const [lojaFiltro, setLojaFiltro] = useState("");
  const [busca, setBusca] = useState("");
  const [emAcao, setEmAcao] = useState<string | null>(null);
  /** Loja escolhida no seletor e ainda não gravada (pedido sem loja reconhecida). */
  const [destinoEscolhido, setDestinoEscolhido] = useState<Record<string, string>>({});
  /** Data de início em edição (admin); null = mostrando a gravada. */
  const [inicioEditado, setInicioEditado] = useState<string | null>(null);
  const [salvandoInicio, setSalvandoInicio] = useState(false);

  const carregar = useCallback(
    async (opcoes: { refresh?: boolean; silencioso?: boolean } = {}) => {
      if (!username) return;
      if (opcoes.refresh) setAtualizando(true);
      else if (!opcoes.silencioso) setLoading(true);
      try {
        const params = new URLSearchParams({ company: companyKey });
        if (opcoes.refresh) params.set("refresh", "1");
        const response = await fetch(`/api/retiradas-ecommerce?${params}`, {
          cache: "no-store",
          headers: { "x-auth-username": username },
        });
        const json = (await response.json()) as Estado & { error?: string };
        if (!response.ok) throw new Error(json.error || "Não foi possível carregar as retiradas.");
        setEstado(json);
        setError(null);
      } catch (cause) {
        if (!opcoes.silencioso) {
          setError(cause instanceof Error ? cause.message : "Não foi possível carregar as retiradas.");
        }
      } finally {
        setLoading(false);
        setAtualizando(false);
      }
    },
    [companyKey, username],
  );

  useEffect(() => {
    void carregar();
  }, [carregar]);

  // Fila viva: a loja vê o envio e o e-commerce vê o recebimento sem recarregar a página.
  useEffect(() => {
    if (!username) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void carregar({ silencioso: true });
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [carregar, username]);

  const perfil = estado?.escopo.perfil ?? null;
  const abas = useMemo(() => (perfil ? abasDoPerfil(perfil) : []), [perfil]);
  const abaAtiva: Aba | null = aba ?? (perfil === "consulta" ? "todos" : abas[0] ?? null);

  const contagem = useMemo(() => {
    const c: Record<Aba, number> = { aguardando_envio: 0, em_transito: 0, recebido: 0, cancelado: 0, todos: 0 };
    for (const p of estado?.pedidos ?? []) {
      if (lojaFiltro && p.destino !== lojaFiltro) continue;
      c[p.status] += 1;
      c.todos += 1;
    }
    return c;
  }, [estado, lojaFiltro]);

  const pedidos = useMemo(() => {
    const termo = busca.trim().toLowerCase();
    return (estado?.pedidos ?? []).filter((p) => {
      if (abaAtiva && abaAtiva !== "todos" && p.status !== abaAtiva) return false;
      if (lojaFiltro && p.destino !== lojaFiltro) return false;
      if (!termo) return true;
      return (
        p.orderName.toLowerCase().includes(termo) ||
        (p.customerName ?? "").toLowerCase().includes(termo) ||
        p.itens.some((i) => i.titulo.toLowerCase().includes(termo) || (i.sku ?? "").includes(termo))
      );
    });
  }, [estado, abaAtiva, lojaFiltro, busca]);

  const executar = useCallback(
    async (pedido: Pedido, acao: Acao, destino?: string) => {
      if (acao === "desfazer-envio" && !window.confirm(`Desfazer o envio do pedido ${pedido.orderName}?`)) return;
      if (
        acao === "desfazer-recebimento" &&
        !window.confirm(`Desfazer o recebimento do pedido ${pedido.orderName}? O e-commerce volta a vê-lo como não recebido.`)
      ) {
        return;
      }
      setEmAcao(pedido.orderId);
      setFeedback(null);
      setError(null);
      try {
        const response = await fetch("/api/retiradas-ecommerce", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-auth-username": username },
          body: JSON.stringify({ company: companyKey, orderId: pedido.orderId, acao, destino }),
        });
        const json = (await response.json()) as { pedido?: Pedido; error?: string };
        if (json.pedido) {
          const novo = json.pedido;
          setEstado((prev) =>
            prev ? { ...prev, pedidos: prev.pedidos.map((p) => (p.orderId === novo.orderId ? novo : p)) } : prev,
          );
        }
        if (!response.ok) throw new Error(json.error || "Não foi possível gravar.");
        const mensagens: Record<Acao, string> = {
          enviar: `Pedido ${pedido.orderName} enviado para ${json.pedido?.destinoLabel ?? "a loja"}.`,
          "desfazer-envio": `Envio do pedido ${pedido.orderName} desfeito.`,
          receber: `Recebimento do pedido ${pedido.orderName} confirmado.`,
          "desfazer-recebimento": `Recebimento do pedido ${pedido.orderName} desfeito.`,
          destino: `Loja do pedido ${pedido.orderName}: ${json.pedido?.destinoLabel ?? ""}.`,
        };
        setFeedback(mensagens[acao]);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Não foi possível gravar.");
      } finally {
        setEmAcao(null);
      }
    },
    [companyKey, username],
  );

  const enviar = useCallback(
    async (pedido: Pedido) => {
      const escolhido = destinoEscolhido[pedido.orderId];
      if (escolhido && escolhido !== pedido.destino) {
        await executar(pedido, "destino", escolhido);
      }
      await executar(pedido, "enviar");
    },
    [destinoEscolhido, executar],
  );

  const salvarInicio = useCallback(
    async (data: string) => {
      setSalvandoInicio(true);
      setError(null);
      setFeedback(null);
      try {
        const response = await fetch("/api/retiradas-ecommerce", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-auth-username": username },
          body: JSON.stringify({ company: companyKey, acao: "inicio", data }),
        });
        const json = (await response.json()) as { inicio?: string; error?: string };
        if (!response.ok || !json.inicio) throw new Error(json.error || "Não foi possível alterar a data.");
        setInicioEditado(null);
        setFeedback(`Retiradas a partir de ${diaCurto(json.inicio)}. Buscando no Shopify…`);
        await carregar({ refresh: true });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Não foi possível alterar a data.");
      } finally {
        setSalvandoInicio(false);
      }
    },
    [carregar, companyKey, username],
  );

  const subtitulo =
    perfil === "loja"
      ? "Pedidos do site que o e-commerce enviou para a sua loja. Confirme quando o pacote chegar: o e-commerce avisa o cliente que está pronto para retirada."
      : perfil === "consulta"
        ? "Acompanhamento das retiradas na loja (somente leitura)."
        : "Pedidos do Shopify com retirada na loja. Confirme o envio para a loja; quando ela confirmar o recebimento, avise o cliente que está pronto para retirada.";

  return (
    <div className={styles.wrapper}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.title}>Retiradas E-commerce</h1>
          <p className={styles.subtitle}>{subtitulo}</p>
        </div>
        {perfil && perfil !== "loja" && (
          <div className={styles.syncBox}>
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={() => void carregar({ refresh: true })}
              disabled={atualizando || loading}
            >
              {atualizando ? "Buscando no Shopify…" : "Atualizar do Shopify"}
            </button>
            <span className={styles.hint}>
              {estado?.sync.ultimaVarredura
                ? `Shopify conferido às ${dataHora(estado.sync.ultimaVarredura)}`
                : "Shopify ainda não conferido"}
            </span>
            {estado && estado.escopo.podeAlterarInicio ? (
              <form
                className={styles.inicioForm}
                onSubmit={(e) => {
                  e.preventDefault();
                  if (inicioEditado) void salvarInicio(inicioEditado);
                }}
              >
                <label className={styles.hint} htmlFor="retiradas-inicio">
                  Pedidos a partir de
                </label>
                <input
                  id="retiradas-inicio"
                  type="date"
                  className={styles.input}
                  value={inicioEditado ?? diaSaoPaulo(estado.inicio)}
                  min="2026-01-01"
                  max={diaSaoPaulo(new Date().toISOString())}
                  onChange={(e) => setInicioEditado(e.target.value)}
                  disabled={salvandoInicio}
                />
                <button
                  type="submit"
                  className={styles.secondaryButton}
                  disabled={salvandoInicio || !inicioEditado || inicioEditado === diaSaoPaulo(estado.inicio)}
                >
                  {salvandoInicio ? "Salvando…" : "Salvar"}
                </button>
                {diaSaoPaulo(estado.inicio) !== diaSaoPaulo(estado.inicioPadrao) && (
                  <button
                    type="button"
                    className={styles.linkButton}
                    disabled={salvandoInicio}
                    onClick={() => void salvarInicio(diaSaoPaulo(estado.inicioPadrao))}
                  >
                    voltar para {diaCurto(estado.inicioPadrao)}
                  </button>
                )}
              </form>
            ) : (
              estado && <span className={styles.hint}>Pedidos a partir de {diaCurto(estado.inicio)}</span>
            )}
          </div>
        )}
      </header>

      {estado?.sync.erro && perfil !== "loja" && (
        <div className={styles.warn}>Falha ao buscar no Shopify: {estado.sync.erro}</div>
      )}
      {error && <div className={styles.error}>{error}</div>}
      {feedback && <div className={styles.success}>{feedback}</div>}

      {estado && (
        <div className={styles.toolbar}>
          <div className={styles.tabs} role="tablist">
            {abas.map((a) => (
              <button
                key={a}
                type="button"
                role="tab"
                aria-selected={abaAtiva === a}
                className={`${styles.tab} ${abaAtiva === a ? styles.tabActive : ""}`}
                onClick={() => setAba(a)}
              >
                {(perfil === "loja" && ABA_LABEL_LOJA[a]) || ABA_LABEL[a]}
                <span className={styles.tabCount}>{contagem[a]}</span>
              </button>
            ))}
          </div>
          <div className={styles.filters}>
            {perfil !== "loja" && (
              <select
                className={styles.select}
                value={lojaFiltro}
                onChange={(e) => setLojaFiltro(e.target.value)}
                aria-label="Filtrar por loja"
              >
                <option value="">Todas as lojas</option>
                {estado.destinos.map((d) => (
                  <option key={d.key} value={d.key}>
                    {d.label}
                  </option>
                ))}
              </select>
            )}
            <input
              className={styles.input}
              placeholder="Pedido, cliente ou produto"
              value={busca}
              onChange={(e) => setBusca(e.target.value)}
            />
          </div>
        </div>
      )}

      {loading && !estado && <div className={styles.empty}>Carregando retiradas…</div>}

      {estado && perfil === "loja" && estado.escopo.destinosLoja.length === 0 && (
        <div className={styles.empty}>
          Sua filial não é ponto de retirada do site. Se deveria ser, peça ao admin para conferir a filial
          atribuída ao seu usuário.
        </div>
      )}

      {estado && pedidos.length === 0 && !(perfil === "loja" && estado.escopo.destinosLoja.length === 0) && (
        <div className={styles.empty}>
          Nenhum pedido aqui.
          {perfil !== "loja" && (
            <span className={styles.hint}> Entram os pedidos de retirada feitos a partir de {diaCurto(estado.inicio)}.</span>
          )}
        </div>
      )}

      {estado && pedidos.length > 0 && (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Pedido</th>
                <th>Cliente</th>
                <th>Itens</th>
                <th>Loja de retirada</th>
                <th>Situação</th>
                <th aria-label="Ação" />
              </tr>
            </thead>
            <tbody>
              {pedidos.map((p) => {
                const ocupado = emAcao === p.orderId;
                const podeEnviar = estado.escopo.podeEnviar;
                const podeReceber = estado.escopo.podeReceber;
                const escolhido = destinoEscolhido[p.orderId] ?? p.destino ?? "";
                return (
                  <tr key={p.orderId} className={styles[`row_${p.status}`]}>
                    <td>
                      <div className={styles.orderName}>{p.orderName}</div>
                      <div className={styles.hint}>{dataHora(p.createdAt)}</div>
                      <div className={styles.hint}>{moeda(p.total)}</div>
                    </td>
                    <td>
                      <div>{p.customerName ?? "—"}</div>
                      {p.customerPhone && <div className={styles.hint}>{p.customerPhone}</div>}
                    </td>
                    <td>
                      <ul className={styles.items}>
                        {p.itens.map((i, idx) => (
                          <li key={`${i.sku ?? i.titulo}-${idx}`}>
                            <strong>{i.qtde}×</strong> {i.titulo}
                            {i.variante && <span className={styles.hint}> · {i.variante}</span>}
                          </li>
                        ))}
                      </ul>
                    </td>
                    <td title={p.shippingTitle}>
                      {podeEnviar && !p.enviadoEm && p.status !== "cancelado" ? (
                        <select
                          className={`${styles.select} ${!escolhido ? styles.selectMissing : ""}`}
                          value={escolhido}
                          disabled={ocupado}
                          onChange={(e) => {
                            const valor = e.target.value;
                            setDestinoEscolhido((prev) => ({ ...prev, [p.orderId]: valor }));
                            if (valor && valor !== p.destino) void executar(p, "destino", valor);
                          }}
                        >
                          <option value="">Escolha a loja…</option>
                          {estado.destinos.map((d) => (
                            <option key={d.key} value={d.key}>
                              {d.label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <div className={styles.loja}>{p.destinoLabel ?? "—"}</div>
                      )}
                      {!p.destino && <div className={styles.badgeWarn}>Loja não reconhecida no frete</div>}
                      {p.destinoPor && <div className={styles.hint}>loja escolhida por {p.destinoPor}</div>}
                    </td>
                    <td>
                      <span className={`${styles.status} ${styles[`status_${p.status}`]}`}>
                        {perfil === "loja" && p.status === "em_transito"
                          ? "A caminho da loja"
                          : RETIRADA_STATUS_LABEL[p.status]}
                      </span>
                      {p.cancelledAt && p.status !== "cancelado" && (
                        <div className={styles.badgeDanger}>Cancelado no Shopify</div>
                      )}
                      {!p.cancelledAt && p.financialStatus && !PAGO.has(p.financialStatus) && (
                        <div className={styles.badgeWarn}>Pagamento: {p.financialStatus}</div>
                      )}
                      {p.enviadoEm && (
                        <div className={styles.hint}>
                          Enviado por {p.enviadoPor} · {dataHora(p.enviadoEm)}
                        </div>
                      )}
                      {p.recebidoEm && (
                        <div className={styles.hint}>
                          Recebido por {p.recebidoPor} · {dataHora(p.recebidoEm)}
                        </div>
                      )}
                      {p.status === "recebido" && perfil !== "loja" && (
                        <div className={styles.badgeOk}>Pode avisar o cliente</div>
                      )}
                    </td>
                    <td>
                      <div className={styles.actions}>
                      {p.status === "aguardando_envio" && podeEnviar && (
                        <button
                          type="button"
                          className={styles.primaryButton}
                          disabled={ocupado || !escolhido}
                          onClick={() => void enviar(p)}
                        >
                          {ocupado ? "Gravando…" : "Confirmar envio"}
                        </button>
                      )}
                      {p.status === "em_transito" && podeReceber && (perfil === "admin" || perfil === "loja") && (
                        <button
                          type="button"
                          className={styles.primaryButton}
                          disabled={ocupado}
                          onClick={() => void executar(p, "receber")}
                        >
                          {ocupado ? "Gravando…" : "Confirmar recebimento"}
                        </button>
                      )}
                      {p.status === "em_transito" && podeEnviar && (
                        <button
                          type="button"
                          className={styles.linkButton}
                          disabled={ocupado}
                          onClick={() => void executar(p, "desfazer-envio")}
                        >
                          Desfazer envio
                        </button>
                      )}
                      {p.status === "recebido" && podeReceber && (
                        <button
                          type="button"
                          className={styles.linkButton}
                          disabled={ocupado}
                          onClick={() => void executar(p, "desfazer-recebimento")}
                        >
                          Desfazer recebimento
                        </button>
                      )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
