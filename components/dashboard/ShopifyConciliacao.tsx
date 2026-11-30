"use client";

import { useEffect, useState } from "react";

import styles from "./ShopifyConciliacao.module.css";

/**
 * Botão "Shopify confere / diferença" da tela principal + modal com o porquê
 * (pedido do dono, 30/11/2026). Fica vermelho quando a venda Shopify do dashboard
 * não bate com o site do Shopify no período. Dados: /api/shopify/conciliacao.
 */

type Categoria =
  | "pedido_antigo_alterado"
  | "pedido_alterado_depois"
  | "pagamento_nao_aprovado"
  | "nao_sincronizado"
  | "aguardando"
  | "devolucao"
  | "outro";

interface Item {
  categoria: Categoria;
  dia: string;
  pedido: string;
  adminUrl: string | null;
  criadoEm: string | null;
  status: string | null;
  cancelado: boolean;
  vendaShopify: number;
  vendaDashboard: number;
  freteShopify: number;
  freteDashboard: number;
  diferenca: number;
}

interface Conciliacao {
  periodo: { inicio: string; fim: string };
  geradoEm: string;
  shopify: { venda: number; frete: number; pedidos: number };
  dashboard: { venda: number; frete: number; pedidos: number };
  diferenca: { venda: number; frete: number; total: number };
  diferencaAguardando: number;
  situacao: "ok" | "aguardando" | "divergente";
  categorias: Array<{ categoria: Categoria; pedidos: number; diferenca: number }>;
  itens: Item[];
  naoExplicado: number;
  diasNaoDetalhados: string[];
}

const TEXTO: Record<Categoria, { titulo: string; explicacao: string }> = {
  pedido_antigo_alterado: {
    titulo: "Pedido antigo que foi alterado",
    explicacao:
      "Alguém abriu um pedido feito antes e acrescentou (ou tirou) produto. O Shopify conta essa mudança no dia em que ela foi feita. O dashboard deixa no dia em que o pedido foi feito.",
  },
  pedido_alterado_depois: {
    titulo: "Pedido deste período alterado depois",
    explicacao:
      "O pedido foi feito neste período e alterado mais tarde. O dashboard já conta a alteração aqui, no dia do pedido. O Shopify vai contar no dia em que ela foi feita.",
  },
  pagamento_nao_aprovado: {
    titulo: "Pagamento não aprovado (Pix ou boleto)",
    explicacao:
      "O cliente fez o pedido e não pagou. O Shopify conta como venda até o pedido ser cancelado. O dashboard só conta pedido pago. Cancelando o pedido no Shopify, a diferença some.",
  },
  nao_sincronizado: {
    titulo: "Pedido que não chegou no dashboard",
    explicacao:
      "O pedido está no Shopify, mas ainda não apareceu no dashboard. Normalmente se resolve sozinho em poucos minutos. Se continuar, avise.",
  },
  aguardando: {
    titulo: "Pedidos de agora há pouco",
    explicacao: "Ainda estão entrando de um lado ou do outro. Somem sozinhos em alguns minutos e não deixam o botão vermelho.",
  },
  devolucao: {
    titulo: "Devolução lançada diferente",
    explicacao: "O estorno foi lançado com data ou valor diferente no Shopify e no dashboard.",
  },
  outro: {
    titulo: "Mesmo pedido, valor diferente",
    explicacao: "O pedido está nos dois lados, mas com valor diferente (por exemplo, desconto ou frete alterado depois).",
  },
};

const STATUS: Record<string, string> = {
  PAID: "Pago",
  PARTIALLY_PAID: "Pago em parte",
  PARTIALLY_REFUNDED: "Reembolsado em parte",
  REFUNDED: "Reembolsado",
  PENDING: "Pendente",
  AUTHORIZED: "Autorizado",
  EXPIRED: "Expirado",
  VOIDED: "Anulado",
};

const brl = (v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const brlSinal = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${brl(Math.abs(v))}`;
const diaBr = (ymd: string) => `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}`;
const dataBr = (iso: string) =>
  new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric" });

interface Props {
  companyKey: "nerd" | "scarfme";
  lojaLabel: string;
  startDate: Date;
  endDate: Date;
  username: string | null;
  /** Muda quando o dashboard recarrega: confere de novo junto. */
  reloadKey?: string | number;
}

export default function ShopifyConciliacao({ companyKey, lojaLabel, startDate, endDate, username, reloadKey }: Props) {
  const [data, setData] = useState<Conciliacao | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [carregando, setCarregando] = useState(false);
  const [aberto, setAberto] = useState(false);
  const [tentativa, setTentativa] = useState(0);

  const startIso = startDate.toISOString();
  const endIso = endDate.toISOString();

  useEffect(() => {
    if (!username) return;
    let ativo = true;
    const ehHoje = new Date(endIso).toDateString() === new Date().toDateString();
    const params = new URLSearchParams({
      company: companyKey,
      start: startIso,
      end: ehHoje ? new Date().toISOString() : endIso,
    });
    async function carregar() {
      setCarregando(true);
      setErro(null);
      try {
        const res = await fetch(`/api/shopify/conciliacao?${params.toString()}`, {
          cache: "no-store",
          headers: { "x-auth-username": username as string },
        });
        const json = (await res.json().catch(() => ({}))) as { data?: Conciliacao; error?: string };
        if (!res.ok || !json.data) throw new Error(json.error ?? `HTTP ${res.status}`);
        if (ativo) setData(json.data);
      } catch (e) {
        if (ativo) {
          setData(null);
          setErro(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (ativo) setCarregando(false);
      }
    }
    void carregar();
    return () => {
      ativo = false;
    };
  }, [companyKey, startIso, endIso, username, reloadKey, tentativa]);

  useEffect(() => {
    if (!aberto) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setAberto(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [aberto]);

  let classe = styles.neutro;
  let texto = `${lojaLabel}: conferindo…`;
  if (!carregando && erro) {
    texto = `${lojaLabel}: não conferido`;
  } else if (!carregando && data) {
    if (data.situacao === "divergente") {
      classe = styles.divergente;
      texto = `⚠ ${lojaLabel}: diferença de ${brl(Math.abs(data.diferenca.total - data.diferencaAguardando))}`;
    } else if (data.situacao === "aguardando") {
      classe = styles.aguardando;
      texto = `${lojaLabel}: sincronizando`;
    } else {
      classe = styles.ok;
      texto = `✓ ${lojaLabel} confere`;
    }
  }

  return (
    <>
      <button
        type="button"
        className={`${styles.botao} ${classe}`}
        onClick={() => (erro && !data ? setTentativa((t) => t + 1) : setAberto(true))}
        disabled={carregando && !data}
        title={erro ? `${erro} — clique para tentar de novo` : "Compara a venda do Shopify no dashboard com o site do Shopify"}
      >
        {texto}
      </button>

      {aberto && data && (
        <div className={styles.overlay} onClick={() => setAberto(false)} role="presentation">
          <div className={styles.modal} role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className={styles.header}>
              <h2 className={styles.title}>{lojaLabel}: dashboard × site do Shopify</h2>
              <span className={styles.periodo}>
                {diaBr(data.periodo.inicio)} a {diaBr(data.periodo.fim)}
              </span>
              <button type="button" className={styles.fechar} onClick={() => setAberto(false)} aria-label="Fechar">
                ×
              </button>
            </div>

            <div className={styles.corpo}>
              <table className={styles.comparativo}>
                <thead>
                  <tr>
                    <th />
                    <th>Site do Shopify</th>
                    <th>Dashboard</th>
                    <th>Diferença</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Venda (sem frete)</td>
                    <td>{brl(data.shopify.venda)}</td>
                    <td>{brl(data.dashboard.venda)}</td>
                    <td className={Math.abs(data.diferenca.venda) >= 0.01 ? styles.valorDif : undefined}>{brlSinal(data.diferenca.venda)}</td>
                  </tr>
                  <tr>
                    <td>Frete</td>
                    <td>{brl(data.shopify.frete)}</td>
                    <td>{brl(data.dashboard.frete)}</td>
                    <td className={Math.abs(data.diferenca.frete) >= 0.01 ? styles.valorDif : undefined}>{brlSinal(data.diferenca.frete)}</td>
                  </tr>
                  <tr className={styles.linhaTotal}>
                    <td>Total</td>
                    <td>{brl(data.shopify.venda + data.shopify.frete)}</td>
                    <td>{brl(data.dashboard.venda + data.dashboard.frete)}</td>
                    <td className={Math.abs(data.diferenca.total) >= 0.01 ? styles.valorDif : undefined}>{brlSinal(data.diferenca.total)}</td>
                  </tr>
                </tbody>
              </table>
              <p className={styles.nota}>
                &ldquo;Site do Shopify&rdquo; = relatório de vendas do Shopify (vendas líquidas + frete = &ldquo;Vendas totais&rdquo;).
                Diferença positiva = o Shopify mostra mais que o dashboard.
              </p>

              {data.itens.length === 0 && Math.abs(data.diferenca.total) < 0.01 && (
                <div className={styles.tudoCerto}>Tudo certo: o dashboard bate com o Shopify ao centavo neste período.</div>
              )}

              {data.categorias.map((c) => {
                const itens = data.itens.filter((i) => i.categoria === c.categoria);
                return (
                  <section key={c.categoria} className={styles.secao}>
                    <div className={styles.secaoTopo}>
                      <h3 className={styles.secaoTitulo}>{TEXTO[c.categoria].titulo}</h3>
                      <span className={styles.secaoValor}>
                        {c.pedidos} {c.pedidos === 1 ? "pedido" : "pedidos"} · {brlSinal(c.diferenca)}
                      </span>
                    </div>
                    <p className={styles.explicacao}>{TEXTO[c.categoria].explicacao}</p>
                    <div className={styles.tabelaWrap}>
                      <table className={styles.tabela}>
                        <thead>
                          <tr>
                            <th>Pedido</th>
                            <th>Feito em</th>
                            <th>Shopify conta em</th>
                            <th>Situação</th>
                            <th className={styles.num}>Shopify</th>
                            <th className={styles.num}>Dashboard</th>
                            <th className={styles.num}>Diferença</th>
                          </tr>
                        </thead>
                        <tbody>
                          {itens.map((i) => (
                            <tr key={`${i.dia}-${i.pedido}`}>
                              <td>
                                {i.adminUrl ? (
                                  <a href={i.adminUrl} target="_blank" rel="noreferrer">
                                    {i.pedido}
                                  </a>
                                ) : (
                                  i.pedido
                                )}
                              </td>
                              <td>{i.criadoEm ? dataBr(i.criadoEm) : "—"}</td>
                              <td>{diaBr(i.dia)}</td>
                              <td>
                                {i.status ? STATUS[i.status] ?? i.status : "—"}
                                {i.cancelado ? " · cancelado" : ""}
                              </td>
                              <td className={styles.num}>{brl(i.vendaShopify + i.freteShopify)}</td>
                              <td className={styles.num}>{brl(i.vendaDashboard + i.freteDashboard)}</td>
                              <td className={`${styles.num} ${styles.valorDif}`}>{brlSinal(i.diferenca)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>
                );
              })}

              {Math.abs(data.naoExplicado) >= 0.01 && (
                <section className={styles.secao}>
                  <div className={styles.secaoTopo}>
                    <h3 className={styles.secaoTitulo}>Diferença sem pedido identificado</h3>
                    <span className={styles.secaoValor}>{brlSinal(data.naoExplicado)}</span>
                  </div>
                  <p className={styles.explicacao}>
                    Parte da diferença não foi ligada a um pedido específico. Pode ser arredondamento do Shopify ou um caso
                    novo: vale avisar para investigar.
                  </p>
                </section>
              )}

              {data.diasNaoDetalhados.length > 0 && (
                <p className={styles.nota}>
                  Período longo: {data.diasNaoDetalhados.length} dias com diferença pequena não foram abertos pedido a pedido (
                  {data.diasNaoDetalhados.slice(0, 10).map(diaBr).join(", ")}
                  {data.diasNaoDetalhados.length > 10 ? "…" : ""}). Escolha um período menor para ver esses dias.
                </p>
              )}

              <p className={styles.rodape}>
                Conferido às{" "}
                {new Date(data.geradoEm).toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" })}
                . O número do dashboard não muda com esta conferência: ela só explica a diferença.
              </p>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
