"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@/components/auth/AuthContext";
import { isCorporativoStaff, isReadOnlyRole, normalizeRole } from "@/lib/auth/permissions";
import type { ClienteCorporativoDetalhe, CorporativoLookups } from "@/lib/corporativo/types";
import { ClienteCorporativoForm } from "../_components/ClienteCorporativoForm";
import { formStateToInput, UF_REGIAO, type EnderecoFields, type FormState } from "../_components/formTypes";
import { detalheToFormState, detalheToViewOptions } from "../_components/mapDetalhe";
import styles from "../corporativo.module.css";

type CepTarget = "principal" | "cobranca" | "entrega";

function fmtData(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("pt-BR");
}

export default function DetalheClienteCorporativoPage() {
  const params = useParams<{ codigo: string }>();
  const codigo = params?.codigo ?? "";
  const { user } = useAuth();
  const podeEditar = !!user && isCorporativoStaff(normalizeRole(user.role)) && !isReadOnlyRole(user.role);

  const [data, setData] = useState<ClienteCorporativoDetalhe | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [okMsg, setOkMsg] = useState<string | null>(null);

  // Edição
  const [editando, setEditando] = useState(false);
  const [form, setForm] = useState<FormState | null>(null);
  const [lookups, setLookups] = useState<CorporativoLookups | null>(null);
  const [carregandoLookups, setCarregandoLookups] = useState(false);
  const [saving, setSaving] = useState(false);
  const [buscandoCep, setBuscandoCep] = useState<CepTarget | null>(null);

  const carregar = useCallback(async () => {
    if (!codigo) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/corporativo/clientes/${codigo}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Cliente não encontrado.");
      setData(json.data as ClienteCorporativoDetalhe);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro ao carregar cliente.");
    } finally {
      setLoading(false);
    }
  }, [codigo]);

  useEffect(() => {
    void carregar();
  }, [carregar]);

  async function iniciarEdicao() {
    if (!data) return;
    setError(null);
    setOkMsg(null);
    setForm(detalheToFormState(data));
    setEditando(true);
    if (lookups) return;
    setCarregandoLookups(true);
    try {
      const res = await fetch("/api/corporativo/lookups");
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Erro ao carregar opções do formulário.");
      setLookups(json.data as CorporativoLookups);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro ao carregar opções do formulário.");
      setEditando(false);
      setForm(null);
    } finally {
      setCarregandoLookups(false);
    }
  }

  function cancelarEdicao() {
    setEditando(false);
    setForm(null);
    setError(null);
  }

  const set = useCallback(<K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((f) => (f ? { ...f, [key]: value } : f));
  }, []);

  const setEnd = useCallback((bloco: "cobranca" | "entrega", key: keyof EnderecoFields, value: string) => {
    setForm((f) => (f ? { ...f, [bloco]: { ...f[bloco], [key]: value } } : f));
  }, []);

  async function buscarCep(target: CepTarget) {
    if (!form || !data) return;
    const bloco = target === "principal" ? form : form[target];
    const raw = bloco.cep.replace(/\D/g, "");
    if (raw.length !== 8) return;
    // Sem isso, só sair do campo CEP já sobrescreveria o endereço gravado pelo do ViaCEP.
    const original = target === "principal" ? data.endereco : data[target];
    if (raw === (original.cep || "").replace(/\D/g, "") && bloco.codMunicipioIbge) return;
    setBuscandoCep(target);
    try {
      const res = await fetch(`/api/corporativo/cep/${raw}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "CEP não encontrado.");
      const d = json.data;
      setForm((f) => {
        if (!f) return f;
        if (target === "principal") {
          return {
            ...f,
            cep: raw,
            endereco: d.endereco || f.endereco,
            bairro: d.bairro || f.bairro,
            cidade: d.cidade || f.cidade,
            uf: d.uf || f.uf,
            regiao: d.uf && UF_REGIAO[d.uf] ? UF_REGIAO[d.uf] : f.regiao,
            codMunicipioIbge: d.codMunicipioIbge || f.codMunicipioIbge,
          };
        }
        return {
          ...f,
          [target]: {
            ...f[target],
            cep: raw,
            endereco: d.endereco || f[target].endereco,
            bairro: d.bairro || f[target].bairro,
            cidade: d.cidade || f[target].cidade,
            uf: d.uf || f[target].uf,
            codMunicipioIbge: d.codMunicipioIbge || f[target].codMunicipioIbge,
          },
        };
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro ao consultar CEP.");
    } finally {
      setBuscandoCep(null);
    }
  }

  function validar(f: FormState): string | null {
    const isPJ = f.tipoPessoa === "PJ";
    if (!f.razaoSocial.trim()) return isPJ ? "Informe a razão social." : "Informe o nome completo.";
    if (!f.cep.replace(/\D/g, "")) return "Informe o CEP.";
    if (!f.endereco.trim()) return "Informe o endereço.";
    if (!f.cidade.trim()) return "Informe a cidade.";
    if (!f.uf.trim()) return "Informe a UF.";
    if (!f.codMunicipioIbge.trim()) return "Código IBGE ausente — busque pelo CEP para preenchê-lo.";
    if (!f.ddd1.replace(/\D/g, "") || !f.telefone1.replace(/\D/g, "")) return "Informe DDD e telefone.";
    if (!f.filial) return "Selecione a filial.";
    return null;
  }

  async function salvar() {
    if (!form || !data) return;
    setError(null);
    setOkMsg(null);
    const v = validar(form);
    if (v) {
      setError(v);
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }

    const payload = formStateToInput(form);
    // IE/RG: se não foi mexido, regrava o valor original (cadastros antigos usam 999…/000…
    // como "não informado" e o formulário mostra isso como Isento).
    const inicial = detalheToFormState(data);
    if (form.isento === inicial.isento && form.rgIe === inicial.rgIe) {
      payload.rgIe = data.rgIe;
    } else if (form.isento) {
      payload.rgIe = "ISENTO";
    }
    if (form.indicadorFiscal === "") payload.indicadorFiscal = undefined;

    setSaving(true);
    try {
      const res = await fetch(`/api/corporativo/clientes/${codigo}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...(user?.username ? { "x-auth-username": user.username } : {}),
        },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Erro ao salvar.");
      setEditando(false);
      setForm(null);
      await carregar();
      setOkMsg("Alterações salvas no Linx.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro ao salvar.");
    } finally {
      setSaving(false);
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }

  const emEdicao = editando && !!form && !!lookups;

  return (
    <div className={styles.page}>
      <div className={styles.container}>
        <div className={styles.topbar}>
          <div>
            <div className={styles.eyebrow}>Corporativo</div>
            <h1 className={styles.title}>
              {data ? data.nomeClifor : "Cliente"}{" "}
              {data && <span className={styles.pill}>{data.codigo}</span>}
            </h1>
            <p className={styles.subtitle}>
              {data
                ? `Cadastrado em ${fmtData(data.cadastramento)}${data.inativo ? " — inativo" : ""}.${
                    emEdicao ? " Editando — as alterações vão direto para o Linx." : ""
                  }`
                : "Carregando cadastro…"}
            </p>
          </div>
          <div className={styles.headerActions}>
            {data && podeEditar && !editando && (
              <button type="button" className={`${styles.btn} ${styles.btnPrimary}`} onClick={iniciarEdicao}>
                Editar cliente
              </button>
            )}
            <Link href="/corporativo" className={styles.linkBack}>← Voltar para a lista</Link>
          </div>
        </div>

        {error && <div className={`${styles.alert} ${styles.alertError}`}>{error}</div>}
        {okMsg && <div className={`${styles.alert} ${styles.alertOk}`}>{okMsg}</div>}
        {(loading || carregandoLookups) && (
          <div className={styles.card}><p className={styles.muted}>Carregando…</p></div>
        )}

        {data && !loading && !emEdicao && !carregandoLookups && (
          <ClienteCorporativoForm
            readOnly
            form={detalheToFormState(data)}
            options={detalheToViewOptions(data)}
          />
        )}

        {emEdicao && form && lookups && (
          <>
            <ClienteCorporativoForm
              form={form}
              lockIdentity
              options={lookups}
              setField={set}
              setEnderecoField={setEnd}
              onBuscarCep={buscarCep}
              buscandoCep={buscandoCep}
            />
            <div className={styles.footerBar}>
              <div className={styles.codePreview}>
                Cliente <strong>{data?.codigo}</strong>
              </div>
              <div style={{ display: "flex", gap: 10 }}>
                <button type="button" className={styles.btn} disabled={saving} onClick={cancelarEdicao}>
                  Cancelar
                </button>
                <button type="button" className={`${styles.btn} ${styles.btnPrimary}`} disabled={saving} onClick={salvar}>
                  {saving ? "Salvando…" : "Salvar alterações"}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
