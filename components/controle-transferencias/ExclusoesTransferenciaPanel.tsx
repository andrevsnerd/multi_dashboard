"use client";

import { useMemo, useState } from "react";

import MultiSelectFilter from "@/components/filters/MultiSelectFilter";
import type { ProdutoTransferencia } from "@/lib/repositories/controleTransferencias";
import {
  buildExclusaoIndex,
  criteriosVazios,
  EXCLUSAO_DIMENSOES,
  isExcluida,
  PAPEL_LABEL,
  valorDimensao,
  type ExclusaoCriterios,
  type ExclusaoDimensao,
  type ExclusaoPapel,
  type TransferenciaExclusao,
} from "@/lib/utils/transferencia-exclusoes";

import styles from "./ExclusoesTransferenciaPanel.module.css";

interface Props {
  companyKey: string;
  username: string;
  regras: TransferenciaExclusao[];
  /** Dataset da régua: fonte das opções dos filtros e da contagem de itens afetados. */
  data: ProdutoTransferencia[];
  /** Filiais (nome de exibição) que aparecem na conta. */
  filiaisDisponiveis: string[];
  onChange: () => void | Promise<void>;
}

interface Rascunho {
  id: number | null;
  filiais: string[];
  papel: ExclusaoPapel;
  criterios: ExclusaoCriterios;
  observacao: string;
}

const RASCUNHO_VAZIO: Rascunho = { id: null, filiais: [], papel: "ambos", criterios: {}, observacao: "" };

function contarItens(data: ProdutoTransferencia[], regra: Pick<TransferenciaExclusao, "filiais" | "criterios" | "papel">) {
  const filial = regra.filiais[0];
  if (!filial) return 0;
  const idx = buildExclusaoIndex([
    {
      id: 0,
      companyKey: "",
      filiais: [filial],
      papel: regra.papel,
      criterios: regra.criterios,
      ativo: true,
      observacao: null,
      createdBy: null,
      createdAt: "",
      updatedBy: null,
      updatedAt: "",
    },
  ]);
  const papel = regra.papel === "destino" ? "destino" : "origem";
  return data.reduce((n, item) => n + (isExcluida(idx, item, filial, papel) ? 1 : 0), 0);
}

export default function ExclusoesTransferenciaPanel({
  companyKey,
  username,
  regras,
  data,
  filiaisDisponiveis,
  onChange,
}: Props) {
  const [aberto, setAberto] = useState(true);
  const [rascunho, setRascunho] = useState<Rascunho | null>(null);
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);

  const ativas = regras.filter((r) => r.ativo).length;

  // Opções de cada dimensão vêm do próprio dataset da régua; opções do rascunho em
  // edição entram mesmo se sumiram do dado (para poder desmarcar).
  const opcoes = useMemo(() => {
    const out = {} as Record<ExclusaoDimensao, string[]>;
    for (const d of EXCLUSAO_DIMENSOES) {
      const set = new Set<string>();
      for (const item of data) {
        const v = valorDimensao(item, d.key).trim();
        if (v) set.add(v);
      }
      for (const v of rascunho?.criterios[d.key] ?? []) set.add(v);
      out[d.key] = Array.from(set).sort((a, b) => a.localeCompare(b, "pt-BR"));
    }
    return out;
  }, [data, rascunho?.criterios]);

  const produtoOpcoes = useMemo(() => {
    const desc = new Map<string, string>();
    for (const item of data) if (!desc.has(item.produto)) desc.set(item.produto, item.descricao);
    return opcoes.produto.map((p) => ({ value: p, label: desc.get(p) ? `${p} · ${desc.get(p)}` : p }));
  }, [data, opcoes.produto]);

  const filialOpcoes = useMemo(() => {
    const set = new Set(filiaisDisponiveis);
    for (const f of rascunho?.filiais ?? []) set.add(f);
    return Array.from(set).sort((a, b) => a.localeCompare(b, "pt-BR"));
  }, [filiaisDisponiveis, rascunho?.filiais]);

  async function chamar(method: string, body?: unknown, query?: string) {
    setErro(null);
    setSalvando(true);
    try {
      const res = await fetch(`/api/transferencias-exclusoes${query ?? ""}`, {
        method,
        headers: { "Content-Type": "application/json", "x-auth-username": username },
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(json.error || "Erro ao gravar.");
      await onChange();
      return true;
    } catch (e) {
      setErro(e instanceof Error ? e.message : "Erro ao gravar.");
      return false;
    } finally {
      setSalvando(false);
    }
  }

  async function salvarRascunho() {
    if (!rascunho) return;
    if (rascunho.filiais.length === 0) {
      setErro("Escolha pelo menos uma filial.");
      return;
    }
    if (
      criteriosVazios(rascunho.criterios) &&
      !window.confirm(
        "Nenhum filtro de produto: a(s) filial(is) sai(em) da conta para TODOS os itens. Confirmar?"
      )
    ) {
      return;
    }
    const payload = {
      company: companyKey,
      id: rascunho.id ?? undefined,
      filiais: rascunho.filiais,
      papel: rascunho.papel,
      criterios: rascunho.criterios,
      observacao: rascunho.observacao,
      ativo: true,
    };
    const ok = await chamar(rascunho.id ? "PUT" : "POST", payload);
    if (ok) setRascunho(null);
  }

  function editar(r: TransferenciaExclusao) {
    setErro(null);
    setRascunho({
      id: r.id,
      filiais: r.filiais,
      papel: r.papel,
      criterios: r.criterios,
      observacao: r.observacao ?? "",
    });
  }

  function setCriterio(dim: ExclusaoDimensao, valores: string[]) {
    setRascunho((r) => (r ? { ...r, criterios: { ...r.criterios, [dim]: valores } } : r));
  }

  return (
    <section className={styles.panel}>
      <header className={styles.head}>
        <button type="button" className={styles.toggleOpen} onClick={() => setAberto((v) => !v)}>
          <span className={styles.caret}>{aberto ? "▾" : "▸"}</span>
          Exclusões de sugestão
          <span className={styles.badgeAdmin}>restrito</span>
          <span className={ativas > 0 ? styles.countOn : styles.countOff}>
            {ativas} ativa{ativas === 1 ? "" : "s"}
          </span>
        </button>
        {aberto && !rascunho ? (
          <button
            type="button"
            className={styles.btnPrimary}
            onClick={() => {
              setErro(null);
              setRascunho({ ...RASCUNHO_VAZIO });
            }}
          >
            + Nova exclusão
          </button>
        ) : null}
      </header>

      {aberto ? (
        <div className={styles.body}>
          <p className={styles.hint}>
            A filial sai da conta de transferência para os itens que casam com os filtros. Filtros
            diferentes se somam (E); valores no mesmo filtro são alternativas (OU). Vale para todos os
            usuários desta tela.
          </p>

          {regras.length === 0 && !rascunho ? (
            <div className={styles.empty}>Nenhuma exclusão cadastrada.</div>
          ) : null}

          <ul className={styles.list}>
            {regras.map((r) => {
              const afetados = contarItens(data, r);
              return (
                <li key={r.id} className={`${styles.rule} ${r.ativo ? styles.ruleOn : styles.ruleOff}`}>
                  <label className={styles.switch} title={r.ativo ? "Desativar" : "Ativar"}>
                    <input
                      type="checkbox"
                      checked={r.ativo}
                      disabled={salvando}
                      onChange={(e) => void chamar("PATCH", { company: companyKey, id: r.id, ativo: e.target.checked })}
                    />
                    <span className={styles.slider} />
                  </label>
                  <div className={styles.ruleMain}>
                    <div className={styles.ruleLine}>
                      <span className={r.ativo ? styles.statusOn : styles.statusOff}>
                        {r.ativo ? "ATIVO" : "DESATIVADO"}
                      </span>
                      {r.filiais.map((f) => (
                        <span key={f} className={styles.chipFilial}>
                          {f}
                        </span>
                      ))}
                      <span className={styles.papel}>{PAPEL_LABEL[r.papel]}</span>
                    </div>
                    <div className={styles.ruleLine}>
                      {criteriosVazios(r.criterios) ? (
                        <span className={styles.chipTodos}>Todos os itens</span>
                      ) : (
                        EXCLUSAO_DIMENSOES.filter((d) => r.criterios[d.key]?.length).map((d) => (
                          <span key={d.key} className={styles.chipCrit}>
                            <b>{d.label}:</b> {r.criterios[d.key]!.join(", ")}
                          </span>
                        ))
                      )}
                      <span className={styles.afetados}>
                        {afetados} {afetados === 1 ? "item" : "itens"} (produto × cor) na conta hoje
                      </span>
                    </div>
                    {r.observacao ? <div className={styles.obs}>{r.observacao}</div> : null}
                  </div>
                  <div className={styles.ruleActions}>
                    <button type="button" className={styles.btnLink} disabled={salvando} onClick={() => editar(r)}>
                      Editar
                    </button>
                    <button
                      type="button"
                      className={styles.btnDanger}
                      disabled={salvando}
                      onClick={() => {
                        if (window.confirm("Remover esta exclusão? A filial volta a entrar na conta desses itens.")) {
                          void chamar("DELETE", undefined, `?company=${encodeURIComponent(companyKey)}&id=${r.id}`);
                        }
                      }}
                    >
                      Remover
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>

          {rascunho ? (
            <div className={styles.form}>
              <div className={styles.formTitle}>{rascunho.id ? "Editar exclusão" : "Nova exclusão"}</div>
              <div className={styles.formRow}>
                <MultiSelectFilter
                  label="Filiais"
                  value={rascunho.filiais}
                  options={filialOpcoes}
                  onChange={(v) => setRascunho((r) => (r ? { ...r, filiais: v } : r))}
                />
                <label className={styles.field}>
                  <span>O que bloquear</span>
                  <select
                    value={rascunho.papel}
                    onChange={(e) =>
                      setRascunho((r) => (r ? { ...r, papel: e.target.value as ExclusaoPapel } : r))
                    }
                  >
                    {(Object.keys(PAPEL_LABEL) as ExclusaoPapel[]).map((p) => (
                      <option key={p} value={p}>
                        {PAPEL_LABEL[p]}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className={styles.formRow}>
                {EXCLUSAO_DIMENSOES.map((d) =>
                  opcoes[d.key].length === 0 ? null : (
                    <MultiSelectFilter
                      key={d.key}
                      label={d.label}
                      value={rascunho.criterios[d.key] ?? []}
                      options={d.key === "produto" ? produtoOpcoes : opcoes[d.key]}
                      onChange={(v) => setCriterio(d.key, v)}
                    />
                  )
                )}
              </div>
              <label className={`${styles.field} ${styles.fieldWide}`}>
                <span>Observação (opcional)</span>
                <input
                  type="text"
                  value={rascunho.observacao}
                  maxLength={500}
                  onChange={(e) => setRascunho((r) => (r ? { ...r, observacao: e.target.value } : r))}
                />
              </label>
              <div className={styles.preview}>
                {rascunho.filiais.length > 0
                  ? `${contarItens(data, rascunho)} itens (produto × cor) casam com estes filtros.`
                  : "Escolha a filial para ver quantos itens casam."}
              </div>
              <div className={styles.formActions}>
                <button type="button" className={styles.btnPrimary} disabled={salvando} onClick={() => void salvarRascunho()}>
                  {salvando ? "Gravando…" : "Salvar"}
                </button>
                <button type="button" className={styles.btnLink} disabled={salvando} onClick={() => setRascunho(null)}>
                  Cancelar
                </button>
              </div>
            </div>
          ) : null}

          {erro ? <div className={styles.error}>{erro}</div> : null}
        </div>
      ) : null}
    </section>
  );
}
