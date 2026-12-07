"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";

import { useAuth } from "@/components/auth/AuthContext";
import { formatRomaneioDateTimeBrasilia } from "@/lib/utils/romaneios-date";
import styles from "./FurtoPendenteDetalhe.module.css";

/**
 * Saída por furto pedida pela loja (lib/server/furto-pendente.ts). A logística
 * aprova (a saída é gravada no Linx no nome do responsável da filial) ou recusa;
 * quem pediu pode cancelar enquanto está pendente.
 */

interface ItemDescrito {
  produto: string;
  descricao: string;
  corProduto: string | null;
  corDescricao: string;
  tamanho: number | null;
  tamanhoLabel: string;
  quantidade: number;
}

interface Solicitacao {
  id: string;
  filial: string;
  itens: ItemDescrito[];
  pecas: number;
  observacao: string;
  solicitante: string;
  responsavelLinx: string;
  solicitadoEm: string;
  status: "pendente" | "processando" | "aprovada" | "recusada" | "cancelada";
  decididoPor: string;
  decididoEm: string | null;
  motivo: string;
  romaneio: string;
  erro: string;
}

interface Resposta {
  data: Solicitacao;
  podeAprovar: boolean;
  podeCancelar: boolean;
}

const STATUS_LABEL: Record<Solicitacao["status"], string> = {
  pendente: "Aguardando logística",
  processando: "Gravando no Linx…",
  aprovada: "Aprovada — saída gravada",
  recusada: "Recusada pela logística",
  cancelada: "Cancelada por quem pediu",
};

export default function FurtoPendenteDetalhe({ companySlug, id }: { companySlug: string; id: string }) {
  const { user, isLoading: authLoading } = useAuth();
  const [dados, setDados] = useState<Resposta | null>(null);
  const [carregando, setCarregando] = useState(true);
  const [erro, setErro] = useState<string | null>(null);
  const [sucesso, setSucesso] = useState<string | null>(null);
  const [enviando, setEnviando] = useState(false);
  const [confirmandoAprovar, setConfirmandoAprovar] = useState(false);
  const [recusando, setRecusando] = useState(false);
  const [motivo, setMotivo] = useState("");

  const basePath = `/${companySlug}`;

  const carregar = useCallback(async () => {
    if (!user?.username) return;
    const response = await fetch(`/api/romaneios/furtos/${encodeURIComponent(id)}`, {
      headers: { "x-auth-username": user.username },
      cache: "no-store",
    });
    const json = (await response.json().catch(() => ({}))) as Partial<Resposta> & { error?: string };
    if (!response.ok || !json.data) {
      setErro(json.error || "Não foi possível abrir esta saída por furto.");
      setDados(null);
      return;
    }
    setDados(json as Resposta);
  }, [id, user?.username]);

  useEffect(() => {
    if (authLoading) return;
    let cancelado = false;
    setCarregando(true);
    carregar().finally(() => {
      if (!cancelado) setCarregando(false);
    });
    return () => {
      cancelado = true;
    };
  }, [authLoading, carregar]);

  async function decidir(acao: "aprovar" | "recusar" | "cancelar") {
    if (!user?.username || enviando) return;
    setEnviando(true);
    setErro(null);
    setSucesso(null);
    try {
      const response = await fetch(`/api/romaneios/furtos/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-auth-username": user.username },
        body: JSON.stringify({ acao, motivo: acao === "recusar" ? motivo : undefined }),
      });
      const json = (await response.json().catch(() => ({}))) as {
        error?: string;
        romaneio?: string;
        jaExistia?: boolean;
      };
      if (!response.ok) {
        setErro(json.error || "Não foi possível concluir.");
      } else if (acao === "aprovar") {
        setSucesso(
          json.jaExistia
            ? `Esta saída já tinha sido gravada no Linx (romaneio ${json.romaneio}). A solicitação foi fechada com ele.`
            : `Saída gravada no Linx: romaneio ${json.romaneio}.`
        );
      } else if (acao === "recusar") {
        setSucesso("Saída por furto recusada. Nada saiu do estoque.");
      } else {
        setSucesso("Pedido cancelado. Nada saiu do estoque.");
      }
      setConfirmandoAprovar(false);
      setRecusando(false);
      await carregar();
    } finally {
      setEnviando(false);
    }
  }

  if (authLoading || carregando) {
    return <div className={styles.aviso}>Carregando…</div>;
  }

  const sol = dados?.data;
  if (!sol) {
    return (
      <div className={styles.wrapper}>
        <Link href={`${basePath}/romaneios`} className={styles.voltar}>‹ Romaneios</Link>
        <div className={styles.erro}>{erro || "Saída por furto não encontrada."}</div>
      </div>
    );
  }

  const badgeClasse =
    sol.status === "aprovada"
      ? styles.badgeAprovada
      : sol.status === "recusada"
        ? styles.badgeRecusada
        : sol.status === "cancelada"
          ? styles.badgeCancelada
          : styles.badgePendente;
  const emAberto = sol.status === "pendente" || sol.status === "processando";
  const linkRomaneio = sol.romaneio
    ? `${basePath}/romaneios/${encodeURIComponent(sol.romaneio)}?tipo=saida&filialOrigem=${encodeURIComponent(sol.filial)}&filialDestino=&dataEmissao=${encodeURIComponent(sol.decididoEm ?? "")}&responsavel=${encodeURIComponent(sol.responsavelLinx)}&tipoRomaneio=FURTO`
    : null;

  return (
    <div className={styles.wrapper}>
      <Link href={`${basePath}/romaneios`} className={styles.voltar}>‹ Romaneios</Link>

      <div className={styles.cabecalho}>
        <h1 className={styles.titulo}>Saída por furto</h1>
        <span className={`${styles.badge} ${badgeClasse}`}>{STATUS_LABEL[sol.status]}</span>
      </div>

      {emAberto && (
        <div className={styles.aviso}>
          Nada saiu do estoque ainda. Quando a logística aprovar, a saída é gravada no Linx como romaneio
          de FURTO em nome do responsável da filial ({sol.responsavelLinx}).
        </div>
      )}
      {sol.status === "pendente" && sol.erro && (
        <div className={styles.erro}>Última tentativa de aprovar falhou: {sol.erro}</div>
      )}
      {erro && <div className={styles.erro}>{erro}</div>}
      {sucesso && <div className={styles.sucesso}>{sucesso}</div>}

      <div className={`${styles.painel} ${styles.dados}`}>
        <div>
          <div className={styles.rotulo}>Filial</div>
          <div className={styles.valor}>{sol.filial}</div>
        </div>
        <div>
          <div className={styles.rotulo}>Responsável (Linx)</div>
          <div className={styles.valor}>{sol.responsavelLinx}</div>
        </div>
        <div>
          <div className={styles.rotulo}>Informado em</div>
          <div className={styles.valor}>{formatRomaneioDateTimeBrasilia(sol.solicitadoEm)}</div>
        </div>
        <div>
          <div className={styles.rotulo}>Peças</div>
          <div className={styles.valor}>{sol.pecas}</div>
        </div>
        {sol.observacao && (
          <div style={{ gridColumn: "1 / -1" }}>
            <div className={styles.rotulo}>Observação da loja</div>
            <div className={styles.valor}>{sol.observacao}</div>
          </div>
        )}
        {sol.status === "aprovada" && (
          <div>
            <div className={styles.rotulo}>Romaneio no Linx</div>
            <div className={styles.valor}>
              {linkRomaneio ? <Link href={linkRomaneio}>#{sol.romaneio}</Link> : "-"}
            </div>
          </div>
        )}
        {(sol.status === "aprovada" || sol.status === "recusada") && sol.decididoPor && (
          <div>
            <div className={styles.rotulo}>{sol.status === "aprovada" ? "Autorizado por" : "Recusado por"}</div>
            <div className={styles.valor}>
              {sol.decididoPor}
              {sol.decididoEm ? ` · ${formatRomaneioDateTimeBrasilia(sol.decididoEm)}` : ""}
            </div>
          </div>
        )}
        {sol.status === "recusada" && sol.motivo && (
          <div style={{ gridColumn: "1 / -1" }}>
            <div className={styles.rotulo}>Motivo da recusa</div>
            <div className={styles.valor}>{sol.motivo}</div>
          </div>
        )}
      </div>

      <div className={styles.painel}>
        <table className={styles.tabela}>
          <thead>
            <tr>
              <th>Produto</th>
              <th>Cor</th>
              <th>Tamanho</th>
              <th className={styles.num}>Qtde</th>
            </tr>
          </thead>
          <tbody>
            {sol.itens.map((it, i) => (
              <tr key={`${it.produto}-${it.corProduto}-${it.tamanho}-${i}`}>
                <td>
                  {it.produto}
                  {it.descricao && <div className={styles.sub}>{it.descricao}</div>}
                </td>
                <td>
                  {it.corProduto || "-"}
                  {it.corDescricao && <div className={styles.sub}>{it.corDescricao}</div>}
                </td>
                <td>{it.tamanhoLabel || "-"}</td>
                <td className={styles.num}>{it.quantidade}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {(dados.podeAprovar || dados.podeCancelar) && (
        <div className={styles.acoes}>
          {dados.podeAprovar && !recusando && (
            confirmandoAprovar ? (
              <>
                <button
                  type="button"
                  className={`${styles.botao} ${styles.botaoAprovar}`}
                  disabled={enviando}
                  onClick={() => decidir("aprovar")}
                >
                  {enviando ? "Gravando…" : `Confirmar saída de ${sol.pecas} peça(s)`}
                </button>
                <button
                  type="button"
                  className={styles.botao}
                  disabled={enviando}
                  onClick={() => setConfirmandoAprovar(false)}
                >
                  Voltar
                </button>
              </>
            ) : (
              <button
                type="button"
                className={`${styles.botao} ${styles.botaoAprovar}`}
                disabled={enviando}
                onClick={() => setConfirmandoAprovar(true)}
              >
                Aprovar e dar saída
              </button>
            )
          )}
          {dados.podeAprovar && !confirmandoAprovar && (
            recusando ? (
              <div className={styles.recusaBox}>
                <textarea
                  className={styles.motivo}
                  placeholder="Motivo da recusa (a loja vê este texto)"
                  value={motivo}
                  onChange={(e) => setMotivo(e.target.value)}
                />
                <div className={styles.acoes}>
                  <button
                    type="button"
                    className={`${styles.botao} ${styles.botaoRecusar}`}
                    disabled={enviando || !motivo.trim()}
                    onClick={() => decidir("recusar")}
                  >
                    {enviando ? "Enviando…" : "Recusar"}
                  </button>
                  <button type="button" className={styles.botao} disabled={enviando} onClick={() => setRecusando(false)}>
                    Voltar
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className={`${styles.botao} ${styles.botaoRecusar}`}
                disabled={enviando}
                onClick={() => setRecusando(true)}
              >
                Recusar
              </button>
            )
          )}
          {dados.podeCancelar && !dados.podeAprovar && (
            <button
              type="button"
              className={`${styles.botao} ${styles.botaoRecusar}`}
              disabled={enviando}
              onClick={() => decidir("cancelar")}
            >
              {enviando ? "Cancelando…" : "Cancelar pedido"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
