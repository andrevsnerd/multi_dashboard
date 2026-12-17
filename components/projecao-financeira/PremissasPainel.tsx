"use client";

import { useRef } from "react";

import type { OrcamentoAnoFinanceiro } from "@/lib/config/projecao-financeira";
import { CANAIS, MESES_ROTULO, type PremissasResolvidas } from "@/lib/projecao-financeira/motor";
import type {
  CanalProjecao,
  ImportacaoFornecedor,
  LinhaManualFluxo,
  PremissasProjecao,
} from "@/lib/projecao-financeira/tipos";

import { brl, dataBr, n0, pct } from "./format";
import styles from "./ProjecaoFinanceira.module.css";

interface Props {
  ano: number;
  orcamento: OrcamentoAnoFinanceiro;
  premissas: PremissasProjecao;
  resolvidas: PremissasResolvidas;
  podeEditar: boolean;
  onChange: (p: PremissasProjecao) => void;
  importacao: ImportacaoFornecedor | null;
  podeEnviar: boolean;
  enviando: boolean;
  onEnviarPlanilha: (arquivo: File) => void;
  mesesCoresAtivas: number;
}

const ROTULO_CANAL: Record<CanalProjecao, string> = { lojas: "Lojas", web: "Web (e-commerce)" };

export default function PremissasPainel({
  ano,
  orcamento,
  premissas,
  resolvidas,
  podeEditar,
  onChange,
  importacao,
  podeEnviar,
  enviando,
  onEnviarPlanilha,
  mesesCoresAtivas,
}: Props) {
  const arquivoRef = useRef<HTMLInputElement>(null);

  const setCrescimento = (canal: CanalProjecao, mes: number | "todos", valorPct: number | null) => {
    const atual = [...(premissas.crescimento?.[canal] ?? Array(12).fill(null))];
    while (atual.length < 12) atual.push(null);
    const v = valorPct === null ? null : valorPct / 100;
    if (mes === "todos") for (let i = 0; i < 12; i += 1) atual[i] = v;
    else atual[mes] = v;
    const limpo = atual.every((x) => x === null || x === undefined) ? undefined : atual;
    const crescimento = { ...(premissas.crescimento ?? {}) };
    if (limpo) crescimento[canal] = limpo;
    else delete crescimento[canal];
    onChange({ ...premissas, crescimento: Object.keys(crescimento).length ? crescimento : null });
  };

  const setVerba = (mes: number, valor: number | null) => {
    const atual = [...(premissas.orcadoCompras ?? Array(12).fill(null))];
    atual[mes] = valor;
    onChange({ ...premissas, orcadoCompras: atual.every((x) => x === null) ? null : atual });
  };

  const manuais = premissas.manuais ?? [];
  const setManuais = (lista: LinhaManualFluxo[]) => onChange({ ...premissas, manuais: lista });

  const input = (
    valor: number,
    editado: boolean,
    onBlur: (v: number | null) => void,
    opts: { width?: number; step?: string; chave: string }
  ) => (
    <input
      key={`${opts.chave}-${valor}`}
      type="number"
      step={opts.step ?? "1"}
      disabled={!podeEditar}
      className={`${styles.input} ${styles.inputNum} ${editado ? styles.inputEditado : ""}`}
      style={{ width: opts.width ?? 74 }}
      defaultValue={valor}
      onBlur={(e) => {
        const t = e.target.value.trim();
        onBlur(t === "" ? null : Number(t));
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
    />
  );

  const somaVerba = resolvidas.orcadoCompras.reduce((a, b) => a + b, 0);
  const somaBudget = orcamento.compras.reduce((a, b) => a + b, 0);

  return (
    <div>
      <section className={styles.secao}>
        <h3 className={styles.secaoTitulo}>Crescimento da venda (peças) por canal</h3>
        <p className={styles.secaoNota}>
          Projeção {ano} = venda do mesmo mês de {ano - 1} × (1 + crescimento). Ponto de partida: o BP 5 Anos do
          financeiro — lojas {pct(orcamento.crescimento.lojas)} e web {pct(orcamento.crescimento.web)} ({orcamento.fonte}).
          Edite um mês ou aplique um valor ao ano inteiro; célula roxa = editada. Campo vazio volta ao budget.
        </p>
        <div className={styles.tabelaWrap}>
          <table className={styles.tabela}>
            <thead>
              <tr>
                <th>Canal (%)</th>
                <th>Ano todo</th>
                {MESES_ROTULO.map((m) => (
                  <th key={m}>{m}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {CANAIS.map((canal) => (
                <tr key={canal}>
                  <td>{ROTULO_CANAL[canal]}</td>
                  <td>
                    <input
                      type="number"
                      step="0.1"
                      disabled={!podeEditar}
                      placeholder="—"
                      className={`${styles.input} ${styles.inputNum}`}
                      onKeyDown={(e) => {
                        if (e.key !== "Enter") return;
                        const t = (e.target as HTMLInputElement).value.trim();
                        if (t === "") return;
                        setCrescimento(canal, "todos", Number(t));
                        (e.target as HTMLInputElement).value = "";
                      }}
                      title="Digite e tecle Enter para aplicar aos 12 meses"
                    />
                  </td>
                  {resolvidas.crescimento[canal].map((g, i) => (
                    <td key={i}>
                      {input(
                        Math.round(g * 1000) / 10,
                        resolvidas.crescimentoEditado[canal][i],
                        (v) => setCrescimento(canal, i, v),
                        { step: "0.1", chave: `${canal}-${i}` }
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {podeEditar && premissas.crescimento && (
          <button type="button" className={styles.btnLink} onClick={() => onChange({ ...premissas, crescimento: null })}>
            voltar todo o crescimento ao budget
          </button>
        )}
      </section>

      <section className={styles.secao}>
        <h3 className={styles.secaoTitulo}>Verba para compras por mês (R$)</h3>
        <p className={styles.secaoNota}>
          Linha &ldquo;(-) CMV (varejo+web+corp)&rdquo; do budget, na visão caixa: {brl(somaBudget)} no ano. É contra ela que o
          fluxo mede o saldo. {Math.round(somaVerba) !== Math.round(somaBudget) && <>Com as edições: {brl(somaVerba)}.</>}
        </p>
        <div className={styles.tabelaWrap}>
          <table className={styles.tabela}>
            <thead>
              <tr>
                <th>Verba</th>
                {MESES_ROTULO.map((m) => (
                  <th key={m}>{m}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>R$</td>
                {resolvidas.orcadoCompras.map((v, i) => (
                  <td key={i}>
                    {input(Math.round(v), resolvidas.orcadoComprasEditado[i], (x) => setVerba(i, x), {
                      width: 92,
                      chave: `verba-${i}`,
                    })}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className={styles.secao}>
        <h3 className={styles.secaoTitulo}>Lançamentos manuais no fluxo</h3>
        <p className={styles.secaoNota}>
          O que não vem do Linx nem da planilha de fornecedores: compra do corporativo / private label, frete e imposto de
          importação, tecido de seda comprado em lote, sinal combinado fora do calendário. Entram como saída de compra e
          aparecem no fluxo com a etiqueta &ldquo;manual&rdquo;.
        </p>
        {manuais.length > 0 && (
          <div className={styles.tabelaWrap}>
            <table className={styles.tabela}>
              <thead>
                <tr>
                  <th>Descrição</th>
                  {MESES_ROTULO.map((m) => (
                    <th key={m}>{m}</th>
                  ))}
                  <th className={styles.colTotal}>Ano</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {manuais.map((m, idx) => (
                  <tr key={m.id}>
                    <td>
                      <input
                        key={`rot-${m.id}-${m.rotulo}`}
                        className={styles.input}
                        style={{ width: 210 }}
                        disabled={!podeEditar}
                        defaultValue={m.rotulo}
                        onBlur={(e) => {
                          const rotulo = e.target.value.trim() || m.rotulo;
                          setManuais(manuais.map((x, i) => (i === idx ? { ...x, rotulo } : x)));
                        }}
                      />
                    </td>
                    {m.valores.map((v, i) => (
                      <td key={i}>
                        {input(v, false, (x) => {
                          const valores = [...m.valores];
                          valores[i] = x ?? 0;
                          setManuais(manuais.map((y, j) => (j === idx ? { ...y, valores } : y)));
                        }, { width: 84, chave: `man-${m.id}-${i}` })}
                      </td>
                    ))}
                    <td className={styles.colTotal}>{n0(m.valores.reduce((a, b) => a + b, 0))}</td>
                    <td>
                      {podeEditar && (
                        <button
                          type="button"
                          className={styles.btnLink}
                          onClick={() => setManuais(manuais.filter((_, i) => i !== idx))}
                        >
                          remover
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {podeEditar && (
          <button
            type="button"
            className={styles.btn}
            style={{ marginTop: 8 }}
            onClick={() =>
              setManuais([
                ...manuais,
                { id: `m${Date.now().toString(36)}`, rotulo: "Novo lançamento", valores: Array(12).fill(0) },
              ])
            }
          >
            + Adicionar lançamento manual
          </button>
        )}
      </section>

      <section className={styles.secao}>
        <h3 className={styles.secaoTitulo}>Planilha de fornecedores (fornecedor-geral)</h3>
        <p className={styles.secaoNota}>
          Envie o arquivo do jeito que o financeiro manda (aba &ldquo;Salete + Outros Fornecedores&rdquo;). Cada envio substitui o
          anterior. Status PAGO vira &ldquo;Pago&rdquo; e o resto vira &ldquo;A pagar já contratado&rdquo;, pela Data Caixa; coleção DIVIDA
          (acordo) fica numa linha própria, fora da verba.
        </p>
        <div className={styles.acoes}>
          {importacao ? (
            <span className={styles.chip}>
              Posição {dataBr(importacao.dataReferencia)} · {n0(importacao.linhas)} lançamentos · enviada por{" "}
              {importacao.enviadoPor ?? "—"} em {dataBr(importacao.enviadoEm.slice(0, 10))}
            </span>
          ) : (
            <span className={`${styles.chip} ${styles.chipAlerta}`}>Nenhuma planilha enviada ainda</span>
          )}
          {podeEnviar && (
            <>
              <input
                ref={arquivoRef}
                type="file"
                accept=".xlsx,.xls"
                style={{ display: "none" }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) onEnviarPlanilha(f);
                  e.target.value = "";
                }}
              />
              <button type="button" className={styles.btn} disabled={enviando} onClick={() => arquivoRef.current?.click()}>
                {enviando ? "Enviando…" : "Enviar planilha atualizada"}
              </button>
            </>
          )}
        </div>
      </section>

      <section className={styles.secao}>
        <h3 className={styles.secaoTitulo}>Como a conta é feita</h3>
        <ol className={styles.explica}>
          <li>
            <b>Linha de compra</b> = tecido (subgrupo) + tamanho (grade), juntando Lenços, Aproveitamento e Descontinuado. Fora
            dos tecidos (acessórios, perfumaria…) a linha é a própria LINHA do Linx.
          </li>
          <li>
            <b>Venda</b> pela regra canônica (com trocas), separada em lojas e web. O mês em curso de {ano - 1} é completado com
            o mesmo mês do ano anterior × o índice recente da linha.
          </li>
          <li>
            <b>Estoque considerado</b> = só das cores (produto × cor) que venderam nos últimos {mesesCoresAtivas} meses. Cor
            parada não sustenta a venda projetada e fica fora.
          </li>
          <li>
            <b>Compra</b> na régua do Ciclo de Compra: compra-se no dia em que, sem comprar, o estoque acabaria antes de a
            mercadoria chegar (hoje + produção). A quantidade cobre a venda da cobertura a partir da chegada, descontado o
            saldo e o que já está em trânsito.
          </li>
          <li>
            <b>Desembolso</b> pelo calendário do fornecedor (o mesmo de Gastos de Compra). No mês, o verde é a parcela da
            compra feita ali e o cinza é o resto de compras anteriores.
          </li>
          <li>
            <b>Saldo</b> = verba do budget − (pago + a pagar da planilha + novas compras projetadas + manuais).
          </li>
        </ol>
      </section>
    </div>
  );
}
