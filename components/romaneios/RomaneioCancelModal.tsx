"use client";

import { useEffect, useState } from "react";

import { useAuth } from "@/components/auth/AuthContext";
import styles from "./RomaneioCancelModal.module.css";

interface PreviewItem {
  produto: string;
  cor: string;
  qtde: number;
  estoqueAtual: number;
  estoqueFinal: number;
}

interface PreviewResponse {
  filial: string;
  filialDestino: string | null;
  totalProdutos: number;
  totalItens: number;
  itens: PreviewItem[];
  bloqueio: string | null;
}

interface RomaneioCancelModalProps {
  romaneio: string;
  /** Filial de origem da saída. */
  filialOrigem: string;
  /** Rótulo do destino — para checar confirmação já feita no dashboard. */
  filialDestino?: string | null;
  companyKey: string;
  onClose: () => void;
  onCancelled: () => void;
}

/**
 * Cancelar romaneio de SAÍDA (substituiu o "Excluir romaneio", 09/12/2026).
 * Não apaga o romaneio: devolve as peças à origem por ajuste com OBS padrão e
 * marca a saída como cancelada. Regras em lib/server/cancelar-romaneio-saida.ts.
 */
export default function RomaneioCancelModal({
  romaneio,
  filialOrigem,
  filialDestino,
  companyKey,
  onClose,
  onCancelled,
}: RomaneioCancelModalProps) {
  const { user } = useAuth();
  const username = user?.username ?? "";

  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [executing, setExecuting] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const [motivo, setMotivo] = useState("");

  useEffect(() => {
    let ativo = true;
    const params = new URLSearchParams({ romaneio, filial: filialOrigem, companyKey });
    if (filialDestino) params.set("filialDestino", filialDestino);
    fetch(`/api/romaneios/cancelar?${params.toString()}`, {
      headers: { "x-auth-username": username },
      cache: "no-store",
    })
      .then(async (res) => {
        const j = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error((j as { error?: string }).error || "Falha ao carregar o romaneio");
        if (ativo) setPreview(j as PreviewResponse);
      })
      .catch((e) => ativo && setErro(e instanceof Error ? e.message : "Erro ao carregar o romaneio"))
      .finally(() => ativo && setLoading(false));
    return () => {
      ativo = false;
    };
  }, [romaneio, filialOrigem, filialDestino, companyKey, username]);

  const fechar = () => {
    if (!executing) onClose();
  };

  const motivoOk = motivo.trim().length >= 5;

  const confirmar = async () => {
    if (!motivoOk || executing) return;
    setExecuting(true);
    setErro(null);
    try {
      const res = await fetch("/api/romaneios/cancelar", {
        method: "POST",
        headers: { "x-auth-username": username, "Content-Type": "application/json" },
        body: JSON.stringify({ romaneio, filial: filialOrigem, filialDestino, companyKey, motivo: motivo.trim() }),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(j.error || "Falha ao cancelar o romaneio");
      onCancelled();
    } catch (e) {
      setErro(e instanceof Error ? e.message : "Erro ao cancelar o romaneio");
      setExecuting(false);
    }
  };

  return (
    <div className={styles.overlay} onClick={fechar}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
        <h2 className={styles.title}>Cancelar romaneio #{romaneio}</h2>

        {loading ? (
          <p className={styles.subtitle}>Carregando dados...</p>
        ) : !preview ? (
          <>
            {erro && <p className={styles.erro}>{erro}</p>}
            <div className={styles.actions}>
              <button type="button" className={styles.btnCancel} onClick={fechar}>
                Fechar
              </button>
            </div>
          </>
        ) : (
          <>
            <p className={styles.confirmText}>
              As <strong>{preview.totalItens} peça(s)</strong> ({preview.totalProdutos} produto(s)) voltam ao
              estoque de <strong>{preview.filial}</strong> por ajuste, com observação explicando o cancelamento.
              O romaneio não é apagado: fica marcado como cancelado e{" "}
              {preview.filialDestino ? <strong>{preview.filialDestino}</strong> : "o destino"} não pode mais
              confirmar a entrada.
            </p>
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Produto</th>
                    <th>Cor</th>
                    <th className={styles.num}>Qtd</th>
                    <th className={styles.num}>Atual</th>
                    <th className={styles.num}>Ficará</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.itens.map((it, i) => (
                    <tr key={`${it.produto}-${it.cor}-${i}`}>
                      <td>{it.produto}</td>
                      <td>{it.cor || "-"}</td>
                      <td className={styles.num}>{it.qtde}</td>
                      <td className={styles.num}>{it.estoqueAtual}</td>
                      <td className={styles.num}>
                        <strong>{it.estoqueFinal}</strong>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {preview.bloqueio ? (
              <p className={styles.erro}>{preview.bloqueio}</p>
            ) : (
              <>
                <label className={styles.motivoLabel} htmlFor="motivo-cancelamento">
                  Motivo do cancelamento (vai na observação do ajuste)
                </label>
                <textarea
                  id="motivo-cancelamento"
                  className={styles.motivo}
                  value={motivo}
                  onChange={(e) => setMotivo(e.target.value)}
                  placeholder="Ex.: romaneio emitido errado; entrada não foi confirmada"
                  maxLength={300}
                  disabled={executing}
                />
              </>
            )}

            {erro && <p className={styles.erro}>{erro}</p>}

            <div className={styles.actions}>
              <button type="button" className={styles.btnCancel} onClick={fechar} disabled={executing}>
                Voltar
              </button>
              {!preview.bloqueio && (
                <button
                  type="button"
                  className={styles.btnDanger}
                  onClick={confirmar}
                  disabled={executing || !motivoOk}
                  title={motivoOk ? undefined : "Escreva o motivo"}
                >
                  {executing ? "Cancelando..." : "Confirmar cancelamento"}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
