"use client";

import { useEffect, useState, type ReactNode } from "react";
import { format } from "date-fns";

import type { DateRangeValue } from "@/components/filters/DateRangeFilter";

import styles from "./VisaoFaturamentoPanel.module.css";

/**
 * Controle de Estoque · aba "Visão Faturamento".
 *
 * Ponte do período com números verdadeiros:
 *   abertura + compras − vendas ± outras movimentações = fechamento
 *  - abertura/fechamento: saldo reconstruído pelas 8 fontes de movimento a partir do
 *    estoque do Linx (o mesmo "Início do período" da aba Estoque);
 *  - compras: entradas na matriz;
 *  - vendas: faturamento oficial (igual ao Gerador → Vendas / Faturamento);
 *  - outras: ajustes, transferências, NFs que não são venda… (detalhado no card).
 * Valor custo = CUSTO_REPOSICAO1; valor venda do estoque = PRECO_REPOSICAO_1 (cadastro).
 */

interface Linha {
  pecas: number;
  custo: number;
  valorVenda: number;
}

interface VisaoFaturamentoData {
  abertura: Linha;
  compras: Linha;
  vendas: { pecas: number; valorLiquido: number; custo: number };
  outras: Linha;
  outrasDetalhe: {
    ajustes: number;
    transferencias: number;
    saidasForaDoFaturamento: number;
    vendaEmOutroCnpj: number;
    saldoNegativo: number;
  };
  fechamento: Linha;
}

interface VisaoFaturamentoPanelProps {
  companyKey: string;
  filial: string | null;
  filialLabel: string;
  range: DateRangeValue;
  grupos: string[];
  linhas: string[];
  colecoes: string[];
  subgrupos: string[];
  grades: string[];
  podeVerCusto: boolean;
}

function brl(value: number): string {
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 2 });
}

function pecas(value: number): string {
  return Math.round(value || 0).toLocaleString("pt-BR");
}

/** Número com sinal explícito (+/−), para o card de outras movimentações. */
function comSinal(texto: string, valor: number): string {
  if (Math.round(valor) === 0) return texto;
  return `${valor > 0 ? "+" : "−"}${texto.replace("-", "")}`;
}

type Tom = "abertura" | "compras" | "vendas" | "outras" | "fechamento";

function Icone({ tom }: { tom: Tom }) {
  const comum = { width: 20, height: 20, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  switch (tom) {
    case "abertura":
      return (
        <svg {...comum}>
          <path d="M3 7l9-4 9 4-9 4-9-4z" />
          <path d="M3 7v10l9 4 9-4V7" />
          <path d="M12 11v10" />
        </svg>
      );
    case "compras":
      return (
        <svg {...comum}>
          <path d="M1 4h13v12H1z" />
          <path d="M14 8h4l4 4v4h-8" />
          <circle cx="5.5" cy="18.5" r="2" />
          <circle cx="17.5" cy="18.5" r="2" />
        </svg>
      );
    case "vendas":
      return (
        <svg {...comum}>
          <path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z" />
          <path d="M3 6h18" />
          <path d="M16 10a4 4 0 0 1-8 0" />
        </svg>
      );
    case "outras":
      // setas indo e voltando
      return (
        <svg {...comum}>
          <path d="M17 3l4 4-4 4" />
          <path d="M3 7h18" />
          <path d="M7 21l-4-4 4-4" />
          <path d="M21 17H3" />
        </svg>
      );
    case "fechamento":
      return (
        <svg {...comum}>
          <path d="M21 8l-9-5-9 5v8l9 5 9-5z" />
          <path d="M9 12l2 2 4-4" />
        </svg>
      );
  }
}

interface CardProps {
  tom: Tom;
  titulo: string;
  legenda: string;
  pecasTexto: string;
  custoTexto: string;
  valorVendaTexto: string;
  valorVendaRotulo: string;
  podeVerCusto: boolean;
  detalhe?: ReactNode;
}

function CardFaturamento({ tom, titulo, legenda, pecasTexto, custoTexto, valorVendaTexto, valorVendaRotulo, podeVerCusto, detalhe }: CardProps) {
  return (
    <div className={`${styles.card} ${styles[tom]}`}>
      <div className={styles.cardTopo}>
        <div className={styles.cardIcone}>
          <Icone tom={tom} />
        </div>
        <div>
          <div className={styles.cardTitulo}>{titulo}</div>
          <div className={styles.cardLegenda}>{legenda}</div>
        </div>
      </div>

      <div className={styles.cardPecas}>
        {pecasTexto}
        <span className={styles.cardPecasUn}>peças</span>
      </div>

      <div className={styles.cardLinhas}>
        {podeVerCusto && (
          <div className={styles.cardLinha}>
            <span className={styles.cardLinhaRotulo}>Valor custo</span>
            <span className={styles.cardLinhaValor}>{custoTexto}</span>
          </div>
        )}
        <div className={styles.cardLinha}>
          <span className={styles.cardLinhaRotulo}>{valorVendaRotulo}</span>
          <span className={`${styles.cardLinhaValor} ${styles.cardLinhaDestaque}`}>{valorVendaTexto}</span>
        </div>
      </div>

      {detalhe && <div className={styles.cardDetalhe}>{detalhe}</div>}
    </div>
  );
}

function Operador({ simbolo }: { simbolo: string }) {
  return (
    <div className={styles.operador} aria-hidden>
      <span>{simbolo}</span>
    </div>
  );
}

function Esqueleto() {
  return (
    <div className={styles.gridEsqueleto}>
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className={`${styles.card} ${styles.esqueleto}`}>
          <div className={styles.esqLinha} style={{ width: "55%" }} />
          <div className={styles.esqLinha} style={{ width: "40%", height: 34, marginTop: 18 }} />
          <div className={styles.esqLinha} style={{ width: "85%", marginTop: 22 }} />
          <div className={styles.esqLinha} style={{ width: "75%" }} />
        </div>
      ))}
    </div>
  );
}

export default function VisaoFaturamentoPanel({
  companyKey,
  filial,
  filialLabel,
  range,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
  podeVerCusto,
}: VisaoFaturamentoPanelProps) {
  const [data, setData] = useState<VisaoFaturamentoData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  // Chave estável dos filtros (arrays novos a cada render não podem disparar o efeito).
  const chave = JSON.stringify([companyKey, filial, range.startDate.toISOString(), range.endDate.toISOString(), grupos, linhas, colecoes, subgrupos, grades, retry]);

  useEffect(() => {
    const controller = new AbortController();
    let estourouTempo = false;
    const timeoutId = setTimeout(() => {
      estourouTempo = true;
      controller.abort();
    }, 120_000);
    setLoading(true);
    setError(null);

    const params = new URLSearchParams({
      company: companyKey,
      dataType: "faturamento",
      start: range.startDate.toISOString(),
      end: range.endDate.toISOString(),
    });
    if (filial) params.set("filial", filial);
    grupos.forEach((g) => params.append("grupos", g));
    linhas.forEach((l) => params.append("linhas", l));
    colecoes.forEach((c) => params.append("colecoes", c));
    subgrupos.forEach((s) => params.append("subgrupos", s));
    grades.forEach((g) => params.append("grades", g));

    fetch(`/api/controle-estoque?${params.toString()}`, { cache: "no-store", signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error || "Erro ao carregar a visão de faturamento");
        }
        return (await res.json()) as { data: VisaoFaturamentoData };
      })
      .then((json) => {
        setData(json.data);
        setLoading(false);
      })
      .catch((err: unknown) => {
        // Abortado pela troca de filtro/desmontagem: a próxima carga assume.
        if (controller.signal.aborted && !estourouTempo) return;
        setError(estourouTempo ? "A consulta demorou muito tempo. Tente novamente." : err instanceof Error ? err.message : "Erro ao carregar");
        setLoading(false);
      })
      .finally(() => clearTimeout(timeoutId));

    return () => {
      clearTimeout(timeoutId);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `chave` resume todos os filtros
  }, [chave]);

  const inicio = format(range.startDate, "dd/MM/yyyy");
  const fim = format(range.endDate, "dd/MM/yyyy");
  const hoje = new Date();
  const fimEhHoje = range.endDate.getTime() >= new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate()).getTime();

  const d = data;
  const det = d?.outrasDetalhe;
  const linhasDetalhe: Array<[string, number]> = det
    ? [
        ["Ajustes de inventário", det.ajustes],
        ["Transferências entre filiais (líquido)", det.transferencias],
        ["NFs para fora (atacado, doação, bonificação…)", det.saidasForaDoFaturamento],
        ["Vendas lançadas em CNPJ sem estoque na tela", det.vendaEmOutroCnpj],
        ["Saldo negativo desconsiderado", det.saldoNegativo],
      ]
    : [];

  return (
    <section className={styles.painel}>
      <div className={styles.cabecalho}>
        <div>
          <h2 className={styles.titulo}>Visão Faturamento</h2>
          <p className={styles.subtitulo}>
            Período <strong>{inicio}</strong> a <strong>{fim}</strong> · {filialLabel}
          </p>
        </div>
      </div>

      {loading && !d ? (
        <Esqueleto />
      ) : error && !d ? (
        <div className={styles.erro}>
          {error}
          <button type="button" className={styles.botaoTentar} onClick={() => setRetry((r) => r + 1)}>
            Tentar novamente
          </button>
        </div>
      ) : d ? (
        <div className={loading ? styles.atualizando : undefined}>
          {error && (
            <div className={styles.erro}>
              Não foi possível atualizar ({error}). Mostrando a última consulta.
              <button type="button" className={styles.botaoTentar} onClick={() => setRetry((r) => r + 1)}>
                Tentar novamente
              </button>
            </div>
          )}
          <div className={styles.grid}>
            <CardFaturamento
              tom="abertura"
              titulo="Estoque de abertura"
              legenda={`saldo em ${inicio}`}
              pecasTexto={pecas(d.abertura.pecas)}
              custoTexto={brl(d.abertura.custo)}
              valorVendaTexto={brl(d.abertura.valorVenda)}
              valorVendaRotulo="Valor venda"
              podeVerCusto={podeVerCusto}
            />
            <Operador simbolo="+" />
            <CardFaturamento
              tom="compras"
              titulo="Compras no período"
              legenda="entradas de mercadoria na matriz"
              pecasTexto={pecas(d.compras.pecas)}
              custoTexto={brl(d.compras.custo)}
              valorVendaTexto={brl(d.compras.valorVenda)}
              valorVendaRotulo="Valor venda"
              podeVerCusto={podeVerCusto}
            />
            <Operador simbolo="−" />
            <CardFaturamento
              tom="vendas"
              titulo="Vendas no período"
              legenda="faturamento oficial · lojas + e-commerce"
              pecasTexto={pecas(d.vendas.pecas)}
              custoTexto={brl(d.vendas.custo)}
              valorVendaTexto={brl(d.vendas.valorLiquido)}
              valorVendaRotulo="Valor venda (faturamento)"
              podeVerCusto={podeVerCusto}
            />
            <Operador simbolo="±" />
            <CardFaturamento
              tom="outras"
              titulo="Outras movimentações"
              legenda="ajustes, transferências, NFs que não são venda"
              pecasTexto={comSinal(pecas(d.outras.pecas), d.outras.pecas)}
              custoTexto={comSinal(brl(d.outras.custo), d.outras.custo)}
              valorVendaTexto={comSinal(brl(d.outras.valorVenda), d.outras.valorVenda)}
              valorVendaRotulo="Valor venda"
              podeVerCusto={podeVerCusto}
              detalhe={
                <ul className={styles.detalheLista}>
                  {linhasDetalhe.map(([rotulo, valor]) => (
                    <li key={rotulo}>
                      <span>{rotulo}</span>
                      <strong>{comSinal(pecas(valor), valor)}</strong>
                    </li>
                  ))}
                </ul>
              }
            />
            <Operador simbolo="=" />
            <CardFaturamento
              tom="fechamento"
              titulo="Estoque de fechamento"
              legenda={fimEhHoje ? "estoque atual" : `saldo em ${fim}`}
              pecasTexto={pecas(d.fechamento.pecas)}
              custoTexto={brl(d.fechamento.custo)}
              valorVendaTexto={brl(d.fechamento.valorVenda)}
              valorVendaRotulo="Valor venda"
              podeVerCusto={podeVerCusto}
            />
          </div>

          <div className={styles.ponte}>
            <div className={styles.ponteTitulo}>Conferência</div>
            <div className={styles.ponteConta}>
              <span>{pecas(d.abertura.pecas)}</span>
              <em>+</em>
              <span>{pecas(d.compras.pecas)}</span>
              <em>−</em>
              <span>{pecas(d.vendas.pecas)}</span>
              <em>{d.outras.pecas < 0 ? "−" : "+"}</em>
              <span>{pecas(Math.abs(d.outras.pecas))}</span>
              <em>=</em>
              <strong>{pecas(d.fechamento.pecas)} peças</strong>
            </div>
            {podeVerCusto && (
              <div className={styles.ponteConta}>
                <span>{brl(d.abertura.custo)}</span>
                <em>+</em>
                <span>{brl(d.compras.custo)}</span>
                <em>−</em>
                <span>{brl(d.vendas.custo)}</span>
                <em>{d.outras.custo < 0 ? "−" : "+"}</em>
                <span>{brl(Math.abs(d.outras.custo))}</span>
                <em>=</em>
                <strong>{brl(d.fechamento.custo)} a custo</strong>
              </div>
            )}
          </div>

          <ul className={styles.notas}>
            <li>
              <strong>Abertura e fechamento</strong> são o saldo real em cada data: o estoque de hoje do Linx com todos os
              movimentos desfeitos até ali (vendas, trocas, NFs, romaneios, ajustes). Abertura = &quot;Início do período&quot; da aba Estoque.
            </li>
            <li>
              <strong>Vendas</strong> = faturamento oficial (trocas abatidas), o mesmo número do Gerador de Relatórios → Vendas / Faturamento.
            </li>
            <li>
              <strong>Outras movimentações</strong> = tudo o mais que mexeu no estoque no período, para a conta fechar.
              Só as linhas da tela entram (sem Private Label etc.).
            </li>
            <li>
              <strong>Valor venda</strong> do estoque = peças × preço de venda do cadastro
              {podeVerCusto && <>; <strong>valor custo</strong> = peças × custo de reposição do cadastro</>}.
            </li>
          </ul>
        </div>
      ) : null}
    </section>
  );
}
