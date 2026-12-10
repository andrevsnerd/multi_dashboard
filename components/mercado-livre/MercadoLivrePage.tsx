"use client";

import { useCallback, useEffect, useState } from "react";

import { useAuth } from "@/components/auth/AuthContext";

import styles from "./MercadoLivrePage.module.css";

interface MlStatus {
  podeGravar: boolean;
  config: {
    clientIdConfigurado: boolean;
    secretConfigurado: boolean;
    appId: string | null;
    redirectUri: string;
    webhookUrl: string;
    callbackPadrao: string;
  };
  conexao: {
    mlUserId: string;
    nickname: string | null;
    siteId: string | null;
    scope: string | null;
    conectadoPor: string | null;
    conectadoEm: string;
    renovadoEm: string | null;
    expiraEm: string;
    ultimoErro: string | null;
    ultimoErroEm: string | null;
  } | null;
  teste:
    | { ok: true; conta: { id: number; nickname: string; site_id: string; seller_reputation?: { level_id?: string | null } } }
    | { ok: false; erro: string }
    | null;
  resumo: { topic: string | null; total: number; pendentes: number; ultima: string | null }[];
  notificacoes: {
    id: string;
    topic: string | null;
    resource: string | null;
    ml_user_id: string | null;
    application_id: string | null;
    attempts: number | null;
    sent_at: string | null;
    recebido_em: string;
    app_confere: boolean;
    processado_em: string | null;
    erro: string | null;
  }[];
}

const AUTO_REFRESH_MS = 30_000;

/** Tópicos a marcar no DevCenter (fase 1: pedidos e anúncios). */
const TOPICOS = [
  { id: "orders_v2", desc: "Pedidos (venda nova, pagamento, cancelamento)" },
  { id: "items", desc: "Anúncios (mudança de status, preço, estoque)" },
  { id: "questions", desc: "Perguntas de comprador (demora derruba reputação)" },
];

function dataHora(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

function CopiarCampo({ rotulo, valor }: { rotulo: string; valor: string }) {
  const [copiado, setCopiado] = useState(false);
  return (
    <div className={styles.copyRow}>
      <span className={styles.copyLabel}>{rotulo}</span>
      <code className={styles.copyValue}>{valor}</code>
      <button
        type="button"
        className={styles.btnGhost}
        onClick={() => {
          void navigator.clipboard.writeText(valor).then(() => {
            setCopiado(true);
            setTimeout(() => setCopiado(false), 1500);
          });
        }}
      >
        {copiado ? "Copiado" : "Copiar"}
      </button>
    </div>
  );
}

export default function MercadoLivrePage({ companyKey }: { companyKey: "scarfme" }) {
  const { user } = useAuth();
  const username = user?.username ?? "";

  const [status, setStatus] = useState<MlStatus | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [aviso, setAviso] = useState<{ tipo: "ok" | "erro"; texto: string } | null>(null);
  const [carregando, setCarregando] = useState(false);
  const [testando, setTestando] = useState(false);
  const [conectando, setConectando] = useState(false);

  const carregar = useCallback(
    async (testar = false) => {
      if (!username) return;
      if (testar) setTestando(true);
      else setCarregando(true);
      try {
        const qs = new URLSearchParams({ company: companyKey });
        if (testar) qs.set("testar", "1");
        const res = await fetch(`/api/mercadolivre/status?${qs}`, {
          cache: "no-store",
          headers: { "x-auth-username": username },
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? `Erro ${res.status}`);
        setStatus(json as MlStatus);
        setErro(null);
      } catch (e) {
        setErro(e instanceof Error ? e.message : String(e));
      } finally {
        setCarregando(false);
        setTestando(false);
      }
    },
    [companyKey, username],
  );

  // Retorno do login no ML (?ml=conectado|erro): mostra o aviso e limpa a URL.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ml = params.get("ml");
    if (!ml) return;
    if (ml === "conectado") {
      setAviso({ tipo: "ok", texto: `Conta conectada: ${params.get("conta") ?? ""}` });
    } else {
      setAviso({ tipo: "erro", texto: params.get("msg") ?? "Falha ao conectar." });
    }
    window.history.replaceState(null, "", window.location.pathname);
  }, []);

  useEffect(() => {
    void carregar();
    const id = setInterval(() => void carregar(), AUTO_REFRESH_MS);
    return () => clearInterval(id);
  }, [carregar]);

  const conectar = async () => {
    setConectando(true);
    try {
      const res = await fetch("/api/mercadolivre/conectar", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-auth-username": username },
        body: JSON.stringify({ company: companyKey }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `Erro ${res.status}`);
      window.location.href = json.url as string;
    } catch (e) {
      setAviso({ tipo: "erro", texto: e instanceof Error ? e.message : String(e) });
      setConectando(false);
    }
  };

  const cfg = status?.config;
  const cx = status?.conexao;
  const configurado = Boolean(cfg?.clientIdConfigurado && cfg?.secretConfigurado);
  const expirado = cx ? new Date(cx.expiraEm).getTime() < Date.now() : false;

  return (
    <div className={styles.wrapper}>
      <header className={styles.hero}>
        <div>
          <p className={styles.eyebrow}>Marketplace · Scarf Me</p>
          <h1 className={styles.title}>Mercado Livre</h1>
          <p className={styles.subtitle}>
            Conexão da conta Scarf Me com a API do Mercado Livre e recebimento das notificações (pedidos,
            anúncios, perguntas). O Shopify é a origem de preço e estoque; o ML espelha. Módulo isolado do Linx.
          </p>
        </div>
        <div className={styles.heroStatus}>
          <span className={`${styles.dot} ${cx && !cx.ultimoErro ? styles.dotOk : configurado ? styles.dotWarn : styles.dotBad}`} />
          <div>
            <strong>{cx ? `Conectado · ${cx.nickname ?? cx.mlUserId}` : configurado ? "Não conectado" : "App não configurado"}</strong>
            <span>{carregando ? "Atualizando…" : "Atualiza a cada 30 s"}</span>
          </div>
        </div>
      </header>

      {aviso && (
        <div className={aviso.tipo === "ok" ? styles.alertOk : styles.alertErro}>
          {aviso.texto}
          <button type="button" className={styles.alertClose} onClick={() => setAviso(null)}>
            ×
          </button>
        </div>
      )}
      {erro && <div className={styles.alertErro}>{erro}</div>}

      <div className={styles.grid}>
        <section className={styles.card}>
          <h2 className={styles.cardTitle}>Conta conectada</h2>
          {!status ? (
            <p className={styles.muted}>Carregando…</p>
          ) : cx ? (
            <>
              <dl className={styles.kv}>
                <dt>Conta</dt>
                <dd>
                  {cx.nickname ?? "—"} <span className={styles.muted}>(ID {cx.mlUserId}{cx.siteId ? ` · ${cx.siteId}` : ""})</span>
                </dd>
                <dt>Conectada por</dt>
                <dd>
                  {cx.conectadoPor ?? "—"} em {dataHora(cx.conectadoEm)}
                </dd>
                <dt>Token</dt>
                <dd>
                  {expirado ? "expirado (renova na próxima chamada)" : `válido até ${dataHora(cx.expiraEm)}`}
                  {cx.renovadoEm ? <span className={styles.muted}> · renovado em {dataHora(cx.renovadoEm)}</span> : null}
                </dd>
                <dt>Escopos</dt>
                <dd>{cx.scope ?? "—"}</dd>
              </dl>
              {cx.ultimoErro && (
                <p className={styles.erroTexto}>
                  Último erro ({dataHora(cx.ultimoErroEm)}): {cx.ultimoErro}
                </p>
              )}
              {status.teste && (
                <p className={status.teste.ok ? styles.okTexto : styles.erroTexto}>
                  {status.teste.ok
                    ? `API respondeu: ${status.teste.conta.nickname} (ID ${status.teste.conta.id}, ${status.teste.conta.site_id})`
                    : `Teste falhou: ${status.teste.erro}`}
                </p>
              )}
              <div className={styles.actions}>
                <button type="button" className={styles.btn} disabled={testando} onClick={() => void carregar(true)}>
                  {testando ? "Testando…" : "Testar conexão"}
                </button>
                {status.podeGravar && (
                  <button type="button" className={styles.btnGhost} disabled={!configurado || conectando} onClick={conectar}>
                    {conectando ? "Abrindo o ML…" : "Reconectar"}
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <p className={styles.muted}>
                {configurado
                  ? "Clique em Conectar e entre na conta SCARF ME do Mercado Livre para autorizar a aplicação."
                  : "Falta cadastrar ML_CLIENT_ID e ML_CLIENT_SECRET na Vercel (sai do DevCenter quando a aplicação for aprovada)."}
              </p>
              {status.podeGravar ? (
                <div className={styles.actions}>
                  <button type="button" className={styles.btn} disabled={!configurado || conectando} onClick={conectar}>
                    {conectando ? "Abrindo o ML…" : "Conectar conta do Mercado Livre"}
                  </button>
                </div>
              ) : (
                <p className={styles.muted}>Sua função é somente leitura: peça a um admin para conectar.</p>
              )}
            </>
          )}
        </section>

        <section className={styles.card}>
          <h2 className={styles.cardTitle}>Configuração no DevCenter</h2>
          {cfg ? (
            <>
              <ul className={styles.checklist}>
                <li className={cfg.clientIdConfigurado ? styles.checkOk : styles.checkPend}>
                  ML_CLIENT_ID {cfg.appId ? `(${cfg.appId})` : "— pendente"}
                </li>
                <li className={cfg.secretConfigurado ? styles.checkOk : styles.checkPend}>
                  ML_CLIENT_SECRET {cfg.secretConfigurado ? "" : "— pendente"}
                </li>
              </ul>
              <CopiarCampo rotulo="URI de redirect" valor={cfg.redirectUri} />
              <CopiarCampo rotulo="URL de notificações" valor={cfg.webhookUrl} />
              <p className={styles.muted}>Tópicos para marcar:</p>
              <ul className={styles.topicos}>
                {TOPICOS.map((t) => (
                  <li key={t.id}>
                    <code>{t.id}</code> {t.desc}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className={styles.muted}>Carregando…</p>
          )}
        </section>
      </div>

      <section className={styles.card}>
        <div className={styles.cardHeaderRow}>
          <h2 className={styles.cardTitle}>Notificações recebidas</h2>
          <span className={styles.muted}>
            {status?.resumo.length
              ? `7 dias: ${status.resumo.map((r) => `${r.topic ?? "?"} ${r.total}`).join(" · ")}`
              : "Nenhuma nos últimos 7 dias"}
          </span>
        </div>
        {status && status.notificacoes.length === 0 ? (
          <p className={styles.muted}>
            Nada recebido ainda. Abra a URL de notificações no navegador: se responder{" "}
            <code>{`{"status":"ok"}`}</code>, o endereço está no ar.
          </p>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Recebido</th>
                  <th>Tópico</th>
                  <th>Recurso</th>
                  <th>Usuário ML</th>
                  <th>Tentativas</th>
                  <th>Origem</th>
                  <th>Situação</th>
                </tr>
              </thead>
              <tbody>
                {status?.notificacoes.map((n) => (
                  <tr key={n.id}>
                    <td>{dataHora(n.recebido_em)}</td>
                    <td>{n.topic ?? "—"}</td>
                    <td className={styles.mono}>{n.resource ?? "—"}</td>
                    <td>{n.ml_user_id ?? "—"}</td>
                    <td>{n.attempts ?? "—"}</td>
                    <td>{n.app_confere ? "nosso app" : <span className={styles.warnTexto}>app não confere</span>}</td>
                    <td>
                      {n.erro ? (
                        <span className={styles.erroTexto}>{n.erro}</span>
                      ) : n.processado_em ? (
                        `processado ${dataHora(n.processado_em)}`
                      ) : (
                        <span className={styles.muted}>na fila</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
