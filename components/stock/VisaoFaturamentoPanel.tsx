"use client";

import { useEffect, useState } from "react";
import { format } from "date-fns";

import type { DateRangeValue } from "@/components/filters/DateRangeFilter";

import styles from "./VisaoFaturamentoPanel.module.css";

/**
 * Controle de Estoque · aba "Visão Faturamento".
 *
 *  - Estoque: abertura e fechamento do período, saldo real reconstruído pelas 8 fontes de
 *    movimento a partir do estoque do Linx (abertura = "Início do período" da aba Estoque);
 *  - Entradas: entradas de mercadoria na matriz no período;
 *  - Vendas: faturamento oficial (igual ao Gerador → Vendas / Faturamento).
 * Valor custo = CUSTO_REPOSICAO1; valor venda do estoque = PRECO_REPOSICAO_1 (cadastro).
 */

interface Linha {
  pecas: number;
  custo: number;
  valorVenda: number;
}

interface VisaoFaturamentoData {
  abertura: Linha;
  fechamento: Linha;
  entradas: Linha;
  vendas: { pecas: number; valorLiquido: number; custo: number };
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

const svg = {
  width: 20,
  height: 20,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

function IconeEstoque() {
  return (
    <svg {...svg}>
      <path d="M3 7l9-4 9 4-9 4-9-4z" />
      <path d="M3 7v10l9 4 9-4V7" />
      <path d="M12 11v10" />
    </svg>
  );
}

function IconeEntradas() {
  return (
    <svg {...svg}>
      <path d="M12 3v12" />
      <path d="M7 10l5 5 5-5" />
      <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
    </svg>
  );
}

function IconeVendas() {
  return (
    <svg {...svg}>
      <path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z" />
      <path d="M3 6h18" />
      <path d="M16 10a4 4 0 0 1-8 0" />
    </svg>
  );
}

/** Linhas de valor (custo só para quem pode ver; valor venda sempre). */
function Valores({ custo, valorVenda, rotuloVenda, podeVerCusto }: { custo: number; valorVenda: number; rotuloVenda: string; podeVerCusto: boolean }) {
  return (
    <div className={styles.valores}>
      {podeVerCusto && (
        <div className={styles.valor}>
          <span className={styles.valorRotulo}>Valor custo</span>
          <span className={styles.valorNumero}>{brl(custo)}</span>
        </div>
      )}
      <div className={styles.valor}>
        <span className={styles.valorRotulo}>{rotuloVenda}</span>
        <span className={`${styles.valorNumero} ${styles.valorDestaque}`}>{brl(valorVenda)}</span>
      </div>
    </div>
  );
}

function Pecas({ valor }: { valor: number }) {
  return (
    <div className={styles.pecas}>
      {pecas(valor)}
      <span className={styles.pecasUn}>peças</span>
    </div>
  );
}

function Esqueleto() {
  return (
    <div className={styles.grid}>
      {[0, 1, 2].map((i) => (
        <div key={i} className={`${styles.card} ${styles.esqueleto} ${i === 0 ? styles.cardEstoque : ""}`}>
          <div className={styles.esqLinha} style={{ width: "35%" }} />
          <div className={styles.esqLinha} style={{ width: "45%", height: 34, marginTop: 22 }} />
          <div className={styles.esqLinha} style={{ width: "85%", marginTop: 24 }} />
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

  return (
    <section className={styles.painel}>
      <div className={styles.cabecalho}>
        <h2 className={styles.titulo}>Visão Faturamento</h2>
        <p className={styles.subtitulo}>
          Período <strong>{inicio}</strong> a <strong>{fim}</strong> · {filialLabel}
        </p>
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
            {/* ─── Estoque: abertura → fechamento ─── */}
            <div className={`${styles.card} ${styles.cardEstoque} ${styles.tomEstoque}`}>
              <div className={styles.cardTopo}>
                <div className={styles.cardIcone}>
                  <IconeEstoque />
                </div>
                <div className={styles.cardTitulo}>Estoque</div>
              </div>

              <div className={styles.estoqueColunas}>
                <div className={`${styles.estoqueColuna} ${styles.colAbertura}`}>
                  <div className={styles.momento}>
                    <span className={styles.momentoNome}>Abertura</span>
                    <span className={styles.momentoData}>{inicio}</span>
                  </div>
                  <Pecas valor={d.abertura.pecas} />
                  <Valores custo={d.abertura.custo} valorVenda={d.abertura.valorVenda} rotuloVenda="Valor venda" podeVerCusto={podeVerCusto} />
                </div>

                <div className={styles.seta} aria-hidden>
                  <svg {...svg} width={18} height={18}>
                    <path d="M5 12h14" />
                    <path d="M13 6l6 6-6 6" />
                  </svg>
                </div>

                <div className={`${styles.estoqueColuna} ${styles.colFechamento}`}>
                  <div className={styles.momento}>
                    <span className={styles.momentoNome}>Fechamento</span>
                    <span className={styles.momentoData}>{fimEhHoje ? "estoque atual" : fim}</span>
                  </div>
                  <Pecas valor={d.fechamento.pecas} />
                  <Valores custo={d.fechamento.custo} valorVenda={d.fechamento.valorVenda} rotuloVenda="Valor venda" podeVerCusto={podeVerCusto} />
                </div>
              </div>
            </div>

            {/* ─── Entradas ─── */}
            <div className={`${styles.card} ${styles.tomEntradas}`}>
              <div className={styles.cardTopo}>
                <div className={styles.cardIcone}>
                  <IconeEntradas />
                </div>
                <div>
                  <div className={styles.cardTitulo}>Entradas</div>
                  <div className={styles.cardLegenda}>mercadoria recebida na matriz</div>
                </div>
              </div>
              <Pecas valor={d.entradas.pecas} />
              <Valores custo={d.entradas.custo} valorVenda={d.entradas.valorVenda} rotuloVenda="Valor venda" podeVerCusto={podeVerCusto} />
            </div>

            {/* ─── Vendas ─── */}
            <div className={`${styles.card} ${styles.tomVendas}`}>
              <div className={styles.cardTopo}>
                <div className={styles.cardIcone}>
                  <IconeVendas />
                </div>
                <div>
                  <div className={styles.cardTitulo}>Vendas</div>
                  <div className={styles.cardLegenda}>faturamento oficial · lojas + e-commerce</div>
                </div>
              </div>
              <Pecas valor={d.vendas.pecas} />
              <Valores custo={d.vendas.custo} valorVenda={d.vendas.valorLiquido} rotuloVenda="Faturamento" podeVerCusto={podeVerCusto} />
            </div>
          </div>

          <ul className={styles.notas}>
            <li>
              <strong>Abertura e fechamento</strong> são o saldo real em cada data (abertura = &quot;Início do período&quot; da aba Estoque).
            </li>
            <li>
              <strong>Vendas</strong> = faturamento oficial com trocas abatidas, o mesmo número do Gerador de Relatórios → Vendas / Faturamento.
            </li>
            <li>
              <strong>Valor venda</strong> do estoque e das entradas = peças × preço de venda do cadastro
              {podeVerCusto && <>; <strong>valor custo</strong> = peças × custo de reposição do cadastro</>}.
            </li>
          </ul>
        </div>
      ) : null}
    </section>
  );
}
