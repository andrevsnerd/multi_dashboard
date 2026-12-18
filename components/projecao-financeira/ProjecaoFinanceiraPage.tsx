"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { useAuth } from "@/components/auth/AuthContext";
import {
  getOrcamentoFinanceiro,
  grupoNovasCompras,
  perfilProjecao,
  skuChinaLa,
} from "@/lib/config/projecao-financeira";
import {
  desembolsoDasLinhas,
  projetarLinha,
  resolverLinha,
  resolverPremissas,
  totaisDasLinhas,
} from "@/lib/projecao-financeira/motor";
import { lerPlanilhaFornecedor } from "@/lib/projecao-financeira/fornecedor-planilha";
import type {
  AjusteLinha,
  CanalLancamento,
  FornecedorResposta,
  LancamentoFornecedor,
  NivelConta,
  PremissasProjecao,
  PremissasResposta,
  ProjecaoFinanceiraDados,
} from "@/lib/projecao-financeira/tipos";

import FluxoCaixa, { montarFluxo, type ReceitaRealizadaMes } from "./FluxoCaixa";
import LinhasProjecao from "./LinhasProjecao";
import PremissasPainel from "./PremissasPainel";
import { brl, brlCurto, dataBr, mesAno, n0, pct } from "./format";
import styles from "./ProjecaoFinanceira.module.css";

interface Props {
  companyKey: string;
  anos: number[];
}

type Aba = "outros" | "seda";

async function lerJson<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error || `Erro ${res.status}`);
  return body as T;
}

export default function ProjecaoFinanceiraPage({ companyKey, anos }: Props) {
  const { user } = useAuth();
  const username = user?.username ?? "";
  const [ano, setAno] = useState(() => anos[0]);
  const [recarga, setRecarga] = useState(0);
  const [fresh, setFresh] = useState(false);

  const [dados, setDados] = useState<ProjecaoFinanceiraDados | null>(null);
  const [erroDados, setErroDados] = useState<string | null>(null);
  const [carregando, setCarregando] = useState(false);
  const [segundos, setSegundos] = useState(0);

  const [premissas, setPremissas] = useState<PremissasProjecao>({});
  const [salvas, setSalvas] = useState<string>("{}");
  const [meta, setMeta] = useState<Omit<PremissasResposta, "premissas"> | null>(null);
  const [salvando, setSalvando] = useState(false);

  const [fornecedor, setFornecedor] = useState<FornecedorResposta | null>(null);
  const [receita, setReceita] = useState<ReceitaRealizadaMes[] | null>(null);
  const [aba, setAba] = useState<Aba>("outros");
  /** Painel de premissas aberto no topo (fica entre o cabeçalho e os números, que mudam ao vivo). */
  const [abrirPremissas, setAbrirPremissas] = useState(false);
  const [mensagem, setMensagem] = useState<{ tipo: "ok" | "erro"; texto: string } | null>(null);
  const [enviando, setEnviando] = useState(false);
  const [modalMes, setModalMes] = useState<string | null>(null);
  const [lancamentos, setLancamentos] = useState<LancamentoFornecedor[] | null>(null);
  const [podeMarcar, setPodeMarcar] = useState(false);

  const orcamento = getOrcamentoFinanceiro(companyKey, ano);
  const perfil = perfilProjecao(companyKey);
  const headers = useMemo(() => ({ "x-auth-username": username }), [username]);

  // ── cargas (dependem só do que identifica o dado; ver efeito-fetch-strictmode-guard) ──
  useEffect(() => {
    if (!username) return;
    let cancelado = false;
    setCarregando(true);
    setErroDados(null);
    setSegundos(0);
    const t0 = Date.now();
    const timer = setInterval(() => setSegundos(Math.round((Date.now() - t0) / 1000)), 1000);
    const qs = new URLSearchParams({ company: companyKey, ano: String(ano) });
    if (fresh) qs.set("fresh", "1");
    fetch(`/api/projecao-financeira?${qs}`, { headers, cache: "no-store" })
      .then((r) => lerJson<ProjecaoFinanceiraDados>(r))
      .then((d) => {
        if (!cancelado) setDados(d);
      })
      .catch((e: Error) => {
        if (!cancelado) setErroDados(e.message);
      })
      .finally(() => {
        clearInterval(timer);
        if (!cancelado) {
          setCarregando(false);
          setFresh(false);
        }
      });
    return () => {
      cancelado = true;
      clearInterval(timer);
    };
    // `fresh` só vale junto de uma recarga pedida; não é identidade do dado.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [username, companyKey, ano, recarga, headers]);

  useEffect(() => {
    if (!username) return;
    let cancelado = false;
    fetch(`/api/projecao-financeira/premissas?company=${companyKey}&ano=${ano}`, { headers, cache: "no-store" })
      .then((r) => lerJson<PremissasResposta>(r))
      .then((p) => {
        if (cancelado) return;
        setPremissas(p.premissas);
        setSalvas(JSON.stringify(p.premissas));
        setMeta({ podeEditar: p.podeEditar, updatedBy: p.updatedBy, updatedAt: p.updatedAt });
      })
      .catch((e: Error) => {
        if (!cancelado) setMensagem({ tipo: "erro", texto: `Premissas: ${e.message}` });
      });
    return () => {
      cancelado = true;
    };
  }, [username, companyKey, ano, headers]);

  const carregarFornecedor = useCallback(async () => {
    const r = await fetch(
      `/api/projecao-financeira/fornecedores?company=${companyKey}&de=${ano}-01&ate=${ano}-12`,
      { headers, cache: "no-store" }
    );
    return lerJson<FornecedorResposta>(r);
  }, [companyKey, ano, headers]);

  useEffect(() => {
    if (!username) return;
    let cancelado = false;
    carregarFornecedor()
      .then((f) => {
        if (!cancelado) setFornecedor(f);
      })
      .catch((e: Error) => {
        if (!cancelado) setMensagem({ tipo: "erro", texto: `Planilha de fornecedores: ${e.message}` });
      });
    fetch(`/api/projecao-financeira/receita?company=${companyKey}&ano=${ano}`, { headers, cache: "no-store" })
      .then((r) => lerJson<{ meses: ReceitaRealizadaMes[] }>(r))
      .then((x) => {
        if (!cancelado) setReceita(x.meses);
      })
      .catch(() => {
        // Receita realizada é informativa: sem ela a linha fica "—".
      });
    return () => {
      cancelado = true;
    };
  }, [username, companyKey, ano, headers, carregarFornecedor]);

  useEffect(() => {
    if (!modalMes || !username) return;
    let cancelado = false;
    setLancamentos(null);
    fetch(`/api/projecao-financeira/fornecedores?company=${companyKey}&mes=${modalMes}`, { headers, cache: "no-store" })
      .then((r) => lerJson<{ lancamentos: LancamentoFornecedor[]; podeEditar?: boolean }>(r))
      .then((x) => {
        if (cancelado) return;
        setLancamentos(x.lancamentos);
        setPodeMarcar(!!x.podeEditar);
      })
      .catch((e: Error) => {
        // Falha nunca vira "0 lançamentos": fecha o detalhe e diz o que houve.
        if (cancelado) return;
        setModalMes(null);
        setMensagem({ tipo: "erro", texto: `Lançamentos do mês não carregaram: ${e.message}` });
      });
    return () => {
      cancelado = true;
    };
  }, [modalMes, username, companyKey, headers]);

  // ── conta (tudo no cliente) ──
  /**
   * "Ver por" do topo: troca SKU × linha/grupo só na tela de quem está olhando (não suja as
   * premissas nem exige permissão de edição). null = o nível das premissas.
   */
  const [nivelVisao, setNivelVisao] = useState<NivelConta | null>(null);
  /** Premissas como estão gravadas/editadas (é o que o painel mostra). */
  const resolvidasPremissas = useMemo(
    () => (orcamento ? resolverPremissas(orcamento, premissas, perfil.nivelPadrao) : null),
    [orcamento, premissas, perfil.nivelPadrao]
  );
  /** O que a conta usa: as premissas com o "Ver por" de quem está olhando. */
  const resolvidas = useMemo(
    () =>
      resolvidasPremissas && nivelVisao ? { ...resolvidasPremissas, nivel: nivelVisao } : resolvidasPremissas,
    [resolvidasPremissas, nivelVisao]
  );

  const projecoes = useMemo(() => {
    if (!dados || !resolvidas) return null;
    return dados.linhas.map((l) => {
      const r = resolverLinha(l, premissas);
      // Lã: separa no desembolso só os SKUs com "C" (China lã) — ver grupoNovasCompras.
      const la = r.aba === "outros" && grupoNovasCompras(r) === "la";
      return projetarLinha(r, dados, resolvidas, la ? skuChinaLa : undefined);
    });
  }, [dados, resolvidas, premissas]);

  const porAba = useMemo(() => {
    if (!projecoes) return null;
    const outros = projecoes.filter((p) => p.linha.aba === "outros");
    const seda = projecoes.filter((p) => p.linha.aba === "seda");
    const ativasOutros = outros.filter((p) => p.linha.ativa);
    const doGrupo = (g: ReturnType<typeof grupoNovasCompras>) =>
      ativasOutros.filter((p) => grupoNovasCompras(p.linha) === g);
    const la = doGrupo("la");
    const outrosFluxo = desembolsoDasLinhas(doGrupo("outros"));
    const laResto = desembolsoDasLinhas(la, "resto");
    outrosFluxo.meses.forEach((m, i) => {
      m.desembolsoNovo += laResto.meses[i].desembolsoNovo;
      m.desembolsoAnterior += laResto.meses[i].desembolsoAnterior;
    });
    return {
      outros,
      seda,
      totOutros: totaisDasLinhas(ativasOutros),
      totSeda: totaisDasLinhas(seda.filter((p) => p.linha.ativa)),
      fluxoOutros: outrosFluxo,
      fluxoIndia: desembolsoDasLinhas(doGrupo("india")),
      fluxoChinaLa: desembolsoDasLinhas(la, "separado"),
    };
  }, [projecoes]);

  const fluxo = useMemo(() => {
    if (!orcamento || !resolvidas) return null;
    return montarFluxo({
      ano,
      orcamento,
      premissas: resolvidas,
      manuais: premissas.manuais ?? [],
      fornecedor,
      receita,
      outros: porAba?.fluxoOutros ?? null,
      seda: porAba?.totSeda ?? null,
      india: porAba?.fluxoIndia ?? null,
      chinaLa: porAba?.fluxoChinaLa ?? null,
    });
  }, [ano, orcamento, resolvidas, premissas.manuais, fornecedor, receita, porAba]);

  const sujo = JSON.stringify(premissas) !== salvas;
  const nEditadas =
    (premissas.nivel ? 1 : 0) +
    (premissas.crescimento ? Object.values(premissas.crescimento).flat().filter((v) => typeof v === "number").length : 0) +
    (premissas.orcadoCompras ?? []).filter((v) => typeof v === "number").length +
    Object.keys(premissas.linhas ?? {}).length +
    (premissas.manuais ?? []).length;
  const podeEditar = !!meta?.podeEditar;

  const onAjuste = useCallback((key: string, patch: AjusteLinha | null) => {
    setPremissas((p) => {
      const linhas = { ...(p.linhas ?? {}) };
      if (patch === null) {
        delete linhas[key];
      } else {
        const novo: AjusteLinha = { ...(linhas[key] ?? {}) };
        for (const [k, v] of Object.entries(patch) as [keyof AjusteLinha, unknown][]) {
          if (v === null || v === undefined || (typeof v === "number" && !Number.isFinite(v))) delete novo[k];
          else (novo as Record<string, unknown>)[k] = v;
        }
        if (Object.keys(novo).length) linhas[key] = novo;
        else delete linhas[key];
      }
      return { ...p, linhas };
    });
  }, []);

  const salvar = async () => {
    setSalvando(true);
    try {
      const r = await fetch("/api/projecao-financeira/premissas", {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ company: companyKey, ano, premissas }),
      });
      const p = await lerJson<PremissasResposta>(r);
      setPremissas(p.premissas);
      setSalvas(JSON.stringify(p.premissas));
      setMeta({ podeEditar: p.podeEditar, updatedBy: p.updatedBy, updatedAt: p.updatedAt });
      setMensagem({ tipo: "ok", texto: "Premissas salvas." });
    } catch (e) {
      setMensagem({ tipo: "erro", texto: `Não salvou: ${(e as Error).message}` });
    } finally {
      setSalvando(false);
    }
  };

  /** Corporativo/varejo do lançamento. Clicar na marcação atual desmarca. */
  const marcarCanal = async (l: LancamentoFornecedor, canal: CanalLancamento) => {
    if (!l.chave) return;
    const novo = l.canal === canal ? null : canal;
    const anterior = lancamentos;
    setLancamentos((ls) => (ls ?? []).map((x) => (x.chave === l.chave ? { ...x, canal: novo } : x)));
    try {
      const r = await fetch("/api/projecao-financeira/fornecedores", {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ company: companyKey, chave: l.chave, canal: novo }),
      });
      await lerJson(r);
      setFornecedor(await carregarFornecedor());
    } catch (e) {
      setLancamentos(anterior);
      setMensagem({ tipo: "erro", texto: `Marcação não gravada: ${(e as Error).message}` });
    }
  };

  const enviarPlanilha = async (arquivo: File) => {
    setEnviando(true);
    setMensagem(null);
    try {
      const XLSX = await import("xlsx");
      const leitura = lerPlanilhaFornecedor(XLSX, await arquivo.arrayBuffer(), { desde: `${ano - 1}-01-01` });
      if (leitura.lancamentos.length === 0) throw new Error("O arquivo não tem lançamentos a partir do ano anterior.");
      const r = await fetch("/api/projecao-financeira/fornecedores", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          company: companyKey,
          arquivo: arquivo.name,
          dataReferencia: leitura.dataReferencia,
          lancamentos: leitura.lancamentos,
          linhasIgnoradas: leitura.ignoradas,
        }),
      });
      const x = await lerJson<{ linhas: number }>(r);
      setFornecedor(await carregarFornecedor());
      setMensagem({
        tipo: "ok",
        texto: `Planilha atualizada: ${n0(x.linhas)} lançamentos desde ${ano - 1} (posição ${dataBr(leitura.dataReferencia)}). ${n0(leitura.ignoradas)} linhas sem data de caixa ou valor ficaram de fora.`,
      });
    } catch (e) {
      setMensagem({ tipo: "erro", texto: `Planilha não enviada: ${(e as Error).message}` });
    } finally {
      setEnviando(false);
    }
  };

  if (!orcamento || !resolvidas) {
    return <div className={styles.erro}>Sem orçamento cadastrado para {ano}.</div>;
  }

  // ── KPIs ──
  const soma = (f: (m: NonNullable<typeof fluxo>[number]) => number) => (fluxo ?? []).reduce((a, m) => a + f(m), 0);
  const verba = soma((m) => m.verba);
  const comprometido = soma((m) => m.pago + m.contratado);
  const projetado = soma((m) => m.projTotal);
  const manual = soma((m) => m.manualTotal);
  const saldoAno = verba - comprometido - projetado - manual;
  const receitaOrc = soma((m) => m.receitaOrcada);
  const piorMes = fluxo && fluxo.length > 0 ? fluxo.reduce((pior, m) => (m.saldo < pior.saldo ? m : pior)) : null;
  const imp = fornecedor?.importacao ?? null;
  const antesDoAno = (porAba?.totOutros.antes.compraValor ?? 0) + (porAba?.totSeda.antes.compraValor ?? 0);

  return (
    <div className={styles.wrapper}>
      <div className={styles.card}>
        <div className={styles.topBar}>
          <div>
            <h1 className={styles.titulo}>
              Projeção Financeira {ano} · {perfil.nome}
            </h1>
            <p className={styles.subtitulo}>
              Quanto vamos gastar em compras e quanto ainda cabe na verba — venda projetada por linha, estoque das cores
              que vendem, ciclo de compra e parcelamento de cada fornecedor.
            </p>
          </div>
          <div className={styles.acoes}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPremissas} ${abrirPremissas ? styles.btnPremissasAberto : ""}`}
              aria-expanded={abrirPremissas}
              onClick={() => setAbrirPremissas((v) => !v)}
              title="Crescimento, verba de compras, nível da conta, lançamentos manuais e planilha de fornecedores"
            >
              ⚙ Premissas
              {nEditadas > 0 && <span className={styles.premissasConta}>{nEditadas} editadas</span>}
              {sujo && <span className={`${styles.premissasConta} ${styles.premissasSujo}`}>não salvo</span>}
              <span aria-hidden>{abrirPremissas ? "▴" : "▾"}</span>
            </button>
            {anos.length > 1 && (
              <select className={styles.select} value={ano} onChange={(e) => setAno(Number(e.target.value))}>
                {anos.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            )}
            {dados && (
              <span className={styles.chip} title={`Consultado em ${new Date(dados.consultadoEm).toLocaleString("pt-BR")}`}>
                Linx até {dataBr(dados.hoje)}
              </span>
            )}
            <span
              className={`${styles.chip} ${imp || !perfil.usaPlanilhaFornecedor ? "" : styles.chipAlerta}`}
              title={imp ? `Enviada por ${imp.enviadoPor ?? "—"} em ${new Date(imp.enviadoEm).toLocaleString("pt-BR")}` : undefined}
            >
              {imp
                ? `Fornecedores: posição ${dataBr(imp.dataReferencia)}`
                : perfil.usaPlanilhaFornecedor
                  ? "Planilha de fornecedores não enviada"
                  : "Sem planilha de fornecedores"}
            </span>
            {fornecedor?.podeEnviar && (
              <label className={styles.btn} style={{ display: "inline-flex", alignItems: "center", cursor: "pointer" }}>
                {enviando ? "Enviando…" : "Atualizar planilha"}
                <input
                  type="file"
                  accept=".xlsx,.xls"
                  style={{ display: "none" }}
                  disabled={enviando}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) enviarPlanilha(f);
                    e.target.value = "";
                  }}
                />
              </label>
            )}
            <span className={styles.segmentado} role="group" aria-label="Nível da conta">
              <span className={styles.segRotulo}>Ver por</span>
              {(
                [
                  ["sku", "SKU", "Cada produto × cor com o próprio estoque: sobra de um não cobre a venda de outro"],
                  [
                    "linha",
                    `${perfil.rotuloLinha[0].toUpperCase()}${perfil.rotuloLinha.slice(1)} (geral)`,
                    `Estoque somado no ${perfil.rotuloLinha === "grupo" ? "grupo" : "na linha"}: o que sobra numa cor cobre a venda de outra`,
                  ],
                ] as [NivelConta, string, string][]
              ).map(([nv, rot, dica]) => (
                <button
                  key={nv}
                  type="button"
                  title={dica}
                  aria-pressed={resolvidas.nivel === nv}
                  className={`${styles.segBtn} ${resolvidas.nivel === nv ? styles.segAtivo : ""}`}
                  onClick={() => setNivelVisao(nv === resolvidasPremissas?.nivel ? null : nv)}
                >
                  {rot}
                </button>
              ))}
            </span>
            <button
              type="button"
              className={styles.btn}
              disabled={carregando}
              onClick={() => {
                setFresh(true);
                setRecarga((x) => x + 1);
              }}
              title="Consulta o Linx de novo (meses fechados inclusive)"
            >
              Recarregar
            </button>
          </div>
        </div>
      </div>

      {abrirPremissas && (
        <div className={`${styles.card} ${styles.cardPremissas}`}>
          <div className={styles.cardHead}>
            <div>
              <h2 className={styles.cardTitle}>Premissas {ano} · {perfil.nome}</h2>
              <p className={styles.cardSub}>
                Os números abaixo já mudam enquanto você edita; só ficam gravados para todos ao salvar.
                {meta?.updatedBy && (
                  <>
                    {" "}
                    Última gravação: {meta.updatedBy}
                    {meta.updatedAt ? ` em ${new Date(meta.updatedAt).toLocaleString("pt-BR")}` : ""}.
                  </>
                )}
                {!podeEditar && " Sua função só consulta."}
              </p>
            </div>
            <span className={styles.acoes}>
              {sujo && podeEditar && (
                <>
                  <button type="button" className={styles.btn} onClick={() => setPremissas(JSON.parse(salvas))} disabled={salvando}>
                    Descartar
                  </button>
                  <button type="button" className={`${styles.btn} ${styles.btnPrim}`} onClick={salvar} disabled={salvando}>
                    {salvando ? "Salvando…" : "Salvar premissas"}
                  </button>
                </>
              )}
              <button type="button" className={styles.btn} onClick={() => setAbrirPremissas(false)}>
                Fechar
              </button>
            </span>
          </div>
          <div className={styles.cardBody}>
            <PremissasPainel
              ano={ano}
              perfil={perfil}
              orcamento={orcamento}
              premissas={premissas}
              resolvidas={resolvidasPremissas!}
              podeEditar={podeEditar}
              onChange={(p) => {
                // Mudou o nível gravado: o "Ver por" volta a seguir as premissas.
                if ((p.nivel ?? null) !== (premissas.nivel ?? null)) setNivelVisao(null);
                setPremissas(p);
              }}
              importacao={imp}
              podeEnviar={!!fornecedor?.podeEnviar}
              enviando={enviando}
              onEnviarPlanilha={enviarPlanilha}
              mesesCoresAtivas={dados?.mesesCoresAtivas ?? 6}
            />
          </div>
        </div>
      )}

      {mensagem && (
        <div className={mensagem.tipo === "erro" ? styles.erro : styles.aviso} onClick={() => setMensagem(null)}>
          {mensagem.texto}
        </div>
      )}

      <div className={styles.kpis}>
        <div className={styles.kpi}>
          <div className={styles.kpiLabel}>Verba para compras {ano}</div>
          <div className={styles.kpiValor}>{brlCurto(verba)}</div>
          <div className={styles.kpiNota}>
            {perfil.temCorporativo ? "CMV caixa do budget" : "CMV do budget"}
            {resolvidas.orcadoComprasEditado.some(Boolean) ? " (editado)" : ""}
          </div>
        </div>
        <div className={styles.kpi}>
          <div className={styles.kpiLabel}>Já comprometido</div>
          <div className={styles.kpiValor}>{brlCurto(comprometido)}</div>
          <div className={styles.kpiNota}>
            {imp
              ? `pago + a pagar da planilha (posição ${dataBr(imp.dataReferencia)})`
              : perfil.usaPlanilhaFornecedor
                ? "envie a planilha de fornecedores"
                : "sem planilha de fornecedores desta empresa"}
          </div>
        </div>
        <div className={styles.kpi}>
          <div className={styles.kpiLabel}>Novas compras (desembolso)</div>
          <div className={styles.kpiValor}>{projecoes ? brlCurto(projetado) : "…"}</div>
          <div className={styles.kpiNota}>
            {perfil.temSeda
              ? `outros ${brlCurto(porAba?.totOutros.ano.desembolso ?? 0)} · seda ${brlCurto(porAba?.totSeda.ano.desembolso ?? 0)}`
              : `${porAba?.outros.filter((p) => p.linha.ativa).length ?? "…"} grupos com compra planejada`}
          </div>
        </div>
        {manual !== 0 && (
          <div className={styles.kpi}>
            <div className={styles.kpiLabel}>Manuais</div>
            <div className={styles.kpiValor}>{brlCurto(manual)}</div>
            <div className={styles.kpiNota}>{(premissas.manuais ?? []).length} lançamentos</div>
          </div>
        )}
        <div className={styles.kpi}>
          <div className={styles.kpiLabel}>Saldo da verba no ano</div>
          <div className={`${styles.kpiValor} ${saldoAno < 0 ? styles.neg : styles.pos}`}>{brlCurto(saldoAno)}</div>
          <div className={styles.kpiNota}>
            {piorMes ? `mês mais apertado: ${mesAno(piorMes.ym)} (${brlCurto(piorMes.saldo)})` : ""}
          </div>
        </div>
        <div className={styles.kpi}>
          <div className={styles.kpiLabel}>Receita orçada {ano}</div>
          <div className={styles.kpiValor}>{brlCurto(receitaOrc)}</div>
          <div className={styles.kpiNota}>
            saídas de compra = {receitaOrc > 0 ? pct((comprometido + projetado + manual) / receitaOrc, 0).replace("+", "") : "—"} da
            receita
          </div>
        </div>
      </div>

      {antesDoAno > 0 && (
        <div className={styles.aviso}>
          A projeção sugere {brl(antesDoAno)} em pedidos ainda em {ano - 1} (linhas que acabam antes de a compra chegar). Se
          algum já foi feito e está no &ldquo;a pagar&rdquo; da planilha, registre-o como Compra em trânsito: aí ele entra como
          estoque chegando e a projeção para de pedir de novo.
        </div>
      )}

      <div className={styles.card}>
        <div className={styles.cardHead}>
          <div>
            <h2 className={styles.cardTitle}>Fluxo de caixa de compras — orçado × realizado × projetado</h2>
            <p className={styles.cardSub}>
              Verba do budget contra o que já saiu, o que já está contratado e o que as compras projetadas vão pedir.
            </p>
          </div>
        </div>
        <div className={styles.cardBody}>
          {fluxo && (
            <FluxoCaixa
              meses={fluxo}
              perfil={perfil}
              manuais={premissas.manuais ?? []}
              temPlanilha={!!imp}
              onAbrirMes={(ym) => setModalMes(ym)}
            />
          )}
          {carregando && (
            <p className={styles.cardSub} style={{ marginTop: 6 }}>
              Calculando as compras projetadas… {segundos}s
            </p>
          )}
        </div>
      </div>

      <div className={styles.card}>
        <div className={styles.abas} role="tablist">
          {(
            [
              ["outros", perfil.temSeda ? "Outros produtos" : "Produtos", porAba?.outros.filter((p) => p.linha.ativa).length],
              ["seda", "Seda", porAba?.seda.filter((p) => p.linha.ativa).length],
            ] as [Aba, string, number | null | undefined][]
          )
            .filter(([k]) => k !== "seda" || perfil.temSeda)
            .map(([k, rot, conta]) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={aba === k}
              className={`${styles.aba} ${aba === k ? styles.abaAtiva : ""}`}
              onClick={() => setAba(k)}
            >
              {rot}
              {typeof conta === "number" && <span className={styles.abaConta}>{conta}</span>}
            </button>
          ))}
        </div>
        <div className={styles.cardBody}>
          <>
              {erroDados && <div className={styles.erro}>{erroDados}</div>}
              {carregando && !dados && (
                <div className={styles.carregando}>
                  Lendo venda mês a mês, estoque e trânsito… {segundos}s
                  <br />
                  <span className={styles.mut}>Na primeira abertura do dia pode levar até 2 minutos.</span>
                </div>
              )}
              {dados && porAba && (
                <LinhasProjecao
                  key={aba}
                  aba={aba}
                  projecoes={aba === "seda" ? porAba.seda : porAba.outros}
                  totais={aba === "seda" ? porAba.totSeda : porAba.totOutros}
                  ano={ano}
                  perfil={perfil}
                  hoje={dados.hoje}
                  mesesCoresAtivas={dados.mesesCoresAtivas}
                  podeEditar={podeEditar}
                  onAjuste={onAjuste}
                />
              )}
          </>

        </div>
      </div>

      {sujo && podeEditar && (
        <div className={styles.barraSalvar}>
          <span>
            Premissas alteradas — a tela já mostra o resultado, mas só fica gravado para todos ao salvar.
            {meta?.updatedBy && (
              <span className={styles.mut}>
                {" "}
                Última gravação: {meta.updatedBy}
                {meta.updatedAt ? ` em ${new Date(meta.updatedAt).toLocaleString("pt-BR")}` : ""}.
              </span>
            )}
          </span>
          <span className={styles.acoes}>
            <button type="button" className={styles.btn} onClick={() => setPremissas(JSON.parse(salvas))} disabled={salvando}>
              Descartar
            </button>
            <button type="button" className={`${styles.btn} ${styles.btnPrim}`} onClick={salvar} disabled={salvando}>
              {salvando ? "Salvando…" : "Salvar premissas"}
            </button>
          </span>
        </div>
      )}

      {modalMes && (
        <div className={styles.modalFundo} onClick={() => setModalMes(null)}>
          <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
            <div className={styles.cardHead}>
              <div>
                <h2 className={styles.cardTitle}>Planilha de fornecedores — caixa de {mesAno(modalMes)}</h2>
                <p className={styles.cardSub}>
                  {lancamentos
                    ? `${lancamentos.length} lançamentos · pago ${brl(lancamentos.filter((l) => l.status === "PAGO").reduce((a, l) => a + l.valor, 0))} · a pagar ${brl(lancamentos.filter((l) => l.status !== "PAGO").reduce((a, l) => a + l.valor, 0))}`
                    : "Carregando…"}
                </p>
                {lancamentos && lancamentos.length > 0 && (
                  <div className={styles.acoes} style={{ marginTop: 6 }}>
                    {(
                      [
                        ["corporativo", "Corporativo"],
                        ["varejo", "Varejo"],
                        [null, "Sem marcação"],
                      ] as [CanalLancamento | null, string][]
                    ).map(([canal, rot]) => {
                      const doCanal = lancamentos.filter((l) => (l.canal ?? null) === canal);
                      const total = doCanal.reduce((a, l) => a + l.valor, 0);
                      return (
                        <span key={rot} className={`${styles.chip} ${canal ? "" : styles.mut}`}>
                          <b>{rot}</b> {brl(total)} · {doCanal.length}
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
              <button type="button" className={styles.btn} onClick={() => setModalMes(null)}>
                Fechar
              </button>
            </div>
            <div className={styles.modalCorpo}>
              {lancamentos && (
                <table className={styles.tabela}>
                  <thead>
                    <tr>
                      <th>Descrição</th>
                      <th>Caixa</th>
                      <th>Competência</th>
                      <th>Classificação</th>
                      <th>Coleção</th>
                      <th>Status</th>
                      <th>Valor</th>
                      <th>Canal</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lancamentos.map((l, i) => (
                      <tr key={i}>
                        <td>
                          {l.descricao || "—"}
                          {l.loja && <span className={styles.metaLinha}>{l.loja}</span>}
                        </td>
                        <td>{dataBr(l.dataCaixa)}</td>
                        <td>{dataBr(l.dataCompetencia)}</td>
                        <td>{l.classificacao}</td>
                        <td>{l.colecao}</td>
                        <td>
                          <span className={`${styles.tag} ${l.status === "PAGO" ? styles.tagOk : styles.tagManual}`}>
                            {l.status === "PAGO" ? "pago" : "a pagar"}
                          </span>
                        </td>
                        <td>{brl(l.valor)}</td>
                        <td>
                          <span className={styles.acoes} style={{ gap: 4, flexWrap: "nowrap" }}>
                            {(
                              [
                                ["corporativo", "Corp."],
                                ["varejo", "Varejo"],
                              ] as [CanalLancamento, string][]
                            ).map(([canal, rot]) => (
                              <button
                                key={canal}
                                type="button"
                                disabled={!podeMarcar}
                                onClick={() => marcarCanal(l, canal)}
                                className={`${styles.tag} ${l.canal === canal ? (canal === "corporativo" ? styles.tagEdit : styles.tagCompra) : ""}`}
                                style={{
                                  border: l.canal === canal ? "1px solid currentColor" : "1px solid var(--b-200)",
                                  cursor: podeMarcar ? "pointer" : "default",
                                  opacity: l.canal && l.canal !== canal ? 0.45 : 1,
                                }}
                                title={l.canal === canal ? "Clique para desmarcar" : `Marcar como ${canal}`}
                              >
                                {rot}
                              </button>
                            ))}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
