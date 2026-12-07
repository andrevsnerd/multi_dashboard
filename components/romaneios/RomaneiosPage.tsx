"use client";

import { useState, useEffect } from "react";
import Link from "next/link";

import { useAuth } from "@/components/auth/AuthContext";
import {
  formatRomaneioDateTimeBrasilia,
  parseRomaneioDateTime,
} from "@/lib/utils/romaneios-date";
import RomaneioDeleteModal from "./RomaneioDeleteModal";
import RomaneiosDuplicadosPanel from "./RomaneiosDuplicadosPanel";
import TravaInventarioPanel, { fmtDia, type TravaInventarioFilial } from "./TravaInventarioPanel";
import styles from "./RomaneiosPage.module.css";

export interface RomaneioListItem {
  tipo: "saida" | "entrada" | "transito";
  romaneio: string;
  filialOrigem: string;
  filialDestino: string;
  filialOrigemCodigo?: string;
  filialDestinoCodigo?: string;
  dataEmissao: string;
  responsavel: string;
  qtdProdutos: number;
  qtdItens: number;
  status: string;
  destinoCodigo?: string | null;
  tipoRomaneio?: string;
  qtdConfirmados?: number;
  /** Só quando a saída foi confirmada com alteração (gravado na confirmação). */
  conferencia?: {
    itensOk: number;
    itensTotal: number;
    pecasConfirmadas: number;
    pecasRomaneio: number;
  };
  /**
   * A loja contou diferente e sinalizou; entrou como saiu. `sinalizada` = aguarda a
   * logística verificar; `procede`/`nao_procede` = já verificada.
   */
  divergenciaSinalizada?: {
    status?: "sinalizada" | "procede" | "nao_procede";
    enviadoPor: string;
    enviadoEm: string;
    pecasEnviadas: number;
    pecasConferidas: number;
  };
  /** Conferência parcial da loja aguardando a revisão da logística (nada entrou ainda). */
  revisaoPendente?: {
    enviadoPor: string;
    enviadoEm: string;
    pecasEnviadas: number;
    pecasConferidas: number;
  };
}

/** Saída por furto pedida pela loja (Neon — ainda não é romaneio no Linx). */
export interface FurtoSolicitacaoItem {
  id: string;
  filial: string;
  status: "pendente" | "processando" | "aprovada" | "recusada" | "cancelada";
  pecas: number;
  qtdProdutos: number;
  solicitante: string;
  responsavelLinx: string;
  solicitadoEm: string;
  decididoEm: string | null;
  motivo: string;
  erro: string;
}

async function fetchFurtos(companySlug: string, username?: string | null): Promise<FurtoSolicitacaoItem[]> {
  if (!username) return [];
  const params = new URLSearchParams({ company: companySlug });
  const response = await fetch(`/api/romaneios/furtos?${params.toString()}`, {
    headers: { "x-auth-username": username },
    cache: "no-store",
  });
  if (!response.ok) return [];
  const json = (await response.json().catch(() => ({}))) as { data?: FurtoSolicitacaoItem[] };
  return json.data ?? [];
}

function isTipoFurto(tipo: string | null | undefined): boolean {
  return (tipo || "").trim().toUpperCase() === "FURTO";
}

function furtoEmAberto(f: FurtoSolicitacaoItem): boolean {
  return f.status === "pendente" || f.status === "processando";
}

/** Divergência sinalizada que a logística ainda não verificou (sem status = resposta antiga = aberta). */
function divergenciaAberta(rom: RomaneioListItem): boolean {
  const d = rom.tipo === "saida" ? rom.divergenciaSinalizada : undefined;
  return !!d && (d.status ?? "sinalizada") === "sinalizada";
}

/**
 * A contagem da loja sobre o romaneio INTEIRO (ex.: 9/10). A sinalização guarda só
 * os itens daquela conferência — numa conferência que completou um romaneio já
 * parcialmente confirmado, são só os que faltavam —, então a diferença dela é
 * aplicada ao total de peças do romaneio. Também desconta o que uma conferência
 * anterior (regra antiga) já devolveu à origem como "não chegou" — 034459: 116
 * saíram, 2 voltaram, 5 sinalizadas → a loja contou 109, não 111.
 */
function contagemRomaneioInteiro(
  rom: RomaneioListItem,
  d: NonNullable<RomaneioListItem["divergenciaSinalizada"]>
): { conferidas: number; total: number } {
  const total = rom.qtdItens > 0 ? rom.qtdItens : d.pecasEnviadas;
  const devolvidas = rom.conferencia
    ? Math.max(0, rom.conferencia.pecasRomaneio - rom.conferencia.pecasConfirmadas)
    : 0;
  return { conferidas: Math.max(0, total - d.pecasEnviadas + d.pecasConferidas - devolvidas), total };
}

function cleanDestinoValue(value: string | null | undefined): string {
  const trimmed = (value || "").trim();
  if (!trimmed || trimmed === "-" || trimmed === "\u2014") return "";
  return trimmed;
}

interface FilialOption {
  codFilial: string;
  filial: string;
  displayName?: string;
  activeFilial?: string;
  aliases?: string[];
  members?: string[];
}

interface RomaneiosPageProps {
  companySlug: string;
  companyName: string;
}

async function fetchLogSaidas(
  companySlug: string,
  username?: string | null
): Promise<RomaneioListItem[]> {
  const params = new URLSearchParams({ company: companySlug });
  const url = `/api/romaneios/saidas?${params.toString()}`;
  const headers: Record<string, string> = {};
  if (username) headers["x-auth-username"] = username;
  const response = await fetch(url, { headers, cache: "no-store" });
  if (!response.ok) return [];
  const json = (await response.json()) as { data: Omit<RomaneioListItem, "tipo">[] };
  return (json.data || []).map((row) => ({ ...row, tipo: "saida" as const }));
}

async function fetchLogEntradas(
  companySlug: string,
  username?: string | null
): Promise<RomaneioListItem[]> {
  const params = new URLSearchParams({ company: companySlug });
  const url = `/api/romaneios/entradas?${params.toString()}`;
  const headers: Record<string, string> = {};
  if (username) headers["x-auth-username"] = username;
  const response = await fetch(url, { headers, cache: "no-store" });
  if (!response.ok) return [];
  const json = (await response.json()) as { data: Omit<RomaneioListItem, "tipo">[] };
  return (json.data || []).map((row) => ({ ...row, tipo: "entrada" as const }));
}

async function fetchLogTransito(
  companySlug: string,
  username?: string | null
): Promise<RomaneioListItem[]> {
  const params = new URLSearchParams({ company: companySlug });
  const url = `/api/romaneios/transito?${params.toString()}`;
  const headers: Record<string, string> = {};
  if (username) headers["x-auth-username"] = username;
  const response = await fetch(url, { headers, cache: "no-store" });
  if (!response.ok) return [];
  const json = (await response.json()) as { data: Omit<RomaneioListItem, "tipo">[] };
  return (json.data || []).map((row) => ({ ...row, tipo: "transito" as const }));
}

/** Travas de inventário aplicadas pelo admin (Neon — não consulta o Linx). */
async function fetchTravas(companySlug: string): Promise<TravaInventarioFilial[]> {
  const params = new URLSearchParams({ company: companySlug });
  const response = await fetch(`/api/romaneios/trava-inventario?${params.toString()}`, { cache: "no-store" });
  if (!response.ok) return [];
  const json = (await response.json().catch(() => ({}))) as { travas?: TravaInventarioFilial[] };
  return json.travas ?? [];
}

/** Dia (YYYY-MM-DD, horário de Brasília) de uma data de romaneio. */
function diaDoRomaneio(value: string): string {
  const parsed = parseRomaneioDateTime(value);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
}

type TabType = "saida" | "entrada" | "transito" | "revisao" | "divergencias" | "furtos" | "duplicados";

export default function RomaneiosPage({ companySlug }: RomaneiosPageProps) {
  const { user, isLoading: authLoading } = useAuth();
  const [saidas, setSaidas] = useState<RomaneioListItem[]>([]);
  const [entradas, setEntradas] = useState<RomaneioListItem[]>([]);
  const [transitos, setTransitos] = useState<RomaneioListItem[]>([]);
  const [filiais, setFiliais] = useState<FilialOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<TabType>("saida");
  const [searchTerm, setSearchTerm] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<RomaneioListItem | null>(null);
  const [travas, setTravas] = useState<TravaInventarioFilial[]>([]);
  const [furtos, setFurtos] = useState<FurtoSolicitacaoItem[]>([]);

  const isAdmin = user?.role === "admin";
  const isLogistica = user?.role === "logistica";
  const podeVerFilialConsiderada = isAdmin || isLogistica;

  function handleDeleted(rom: RomaneioListItem) {
    const matches = (r: RomaneioListItem) =>
      !(r.romaneio === rom.romaneio && r.filialOrigem === rom.filialOrigem && r.filialDestino === rom.filialDestino);
    if (rom.tipo === "saida") setSaidas((prev) => prev.filter(matches));
    else if (rom.tipo === "entrada") setEntradas((prev) => prev.filter(matches));
    setDeleteTarget(null);
  }

  function getFilialOption(filialValue: string | null | undefined) {
    const filial = (filialValue || "").trim();
    if (!filial) return null;
    const filialKey = filial.toUpperCase();
    return filiais.find((f) =>
      f.codFilial.trim().toUpperCase() === filialKey ||
      f.filial.trim().toUpperCase() === filialKey ||
      (f.activeFilial || "").trim().toUpperCase() === filialKey ||
      (f.aliases ?? []).some((alias) => alias.trim().toUpperCase() === filialKey)
    );
  }

  function getFilialDisplayName(filialValue: string | null | undefined) {
    const filial = (filialValue || "").trim();
    if (!filial) return "";
    const option = getFilialOption(filial);
    return option?.displayName || option?.filial || filial;
  }

  function getFilialSearchValues(filialValue: string | null | undefined) {
    const filial = (filialValue || "").trim();
    const option = getFilialOption(filial);
    const values = [
      filial,
      option?.codFilial,
      option?.filial,
      option?.displayName,
      option?.activeFilial,
      ...(option?.aliases ?? []),
    ];

    return Array.from(
      new Set(values.map((value) => (value || "").trim()).filter(Boolean))
    );
  }

  // Parte do nome que distingue esta filial das demais do mesmo grupo (rodízio).
  // Ex.: E-COMMERCE pode ser "MSC COMERCIO DE LENCOS LT" ou "AKS ..." → "MSC"/"AKS".
  // Só retorna algo quando o grupo tem >1 membro (há o que distinguir).
  function getFilialConsideradaSigla(filialValue: string | null | undefined) {
    const raw = (filialValue || "").trim();
    if (!raw) return "";
    const option = getFilialOption(raw);
    const members = option?.members ?? [];
    if (members.length <= 1) return "";

    const norm = (s: string) => s.trim().toUpperCase();
    const tokenize = (s: string) =>
      s
        .replace(/[-‐-―−]/g, " ")
        .split(/\s+/)
        .map((t) => t.trim())
        .filter(Boolean);

    // O nome específico considerado: o membro que casa com o valor bruto salvo,
    // ou o próprio valor bruto (preserva o histórico, mesmo se hoje o ativo é outro).
    const rawKey = norm(raw);
    const considerado =
      members.find((m) => norm(m) === rawKey) || raw;

    const rawTokens = tokenize(considerado);
    const outrosTokens = new Set(
      members
        .filter((m) => norm(m) !== norm(considerado))
        .flatMap(tokenize)
        .map((t) => t.toUpperCase())
    );
    const unicos = rawTokens.filter((t) => !outrosTokens.has(t.toUpperCase()));
    if (unicos.length === 0) return rawTokens[rawTokens.length - 1] || "";

    // Preferir códigos curtos (MSC, AKS, CMS, LLL, FFF) quando existirem.
    const curtos = unicos.filter((t) => t.length <= 4);
    return (curtos.length > 0 ? curtos : unicos).join(" ");
  }

  function getDestinoFiltroValue(romaneio: RomaneioListItem) {
    return romaneio.tipo === "saida"
      ? cleanDestinoValue(romaneio.destinoCodigo) || cleanDestinoValue(romaneio.filialDestino)
      : cleanDestinoValue(romaneio.filialDestino);
  }

  /**
   * Romaneio pendente de filial TRAVADA, com data anterior ao corte → só consulta.
   * Mesma regra do servidor (que é quem bloqueia de fato); aqui é só o selo.
   */
  function getTravaInventario(romaneio: RomaneioListItem): TravaInventarioFilial | null {
    if (travas.length === 0 || romaneio.tipo === "entrada") return null; // entrada não tem confirmação na tela
    const confirmados = romaneio.qtdConfirmados ?? 0;
    if (romaneio.tipo === "saida" && romaneio.qtdProdutos > 0 && confirmados >= romaneio.qtdProdutos) return null;
    const chaves = new Set(
      getFilialSearchValues(getDestinoFiltroValue(romaneio)).map((v) => v.toUpperCase())
    );
    const trava = travas.find(
      (t) => chaves.has(t.filial.trim().toUpperCase()) || (!!t.codFilial && chaves.has(t.codFilial.trim().toUpperCase()))
    );
    if (!trava) return null;
    const dia = diaDoRomaneio(romaneio.dataEmissao);
    return !dia || dia < trava.dataCorte ? trava : null;
  }

  useEffect(() => {
    if (authLoading) return;
    let cancelled = false;
    fetchTravas(companySlug).then((data) => {
      if (!cancelled) setTravas(data);
    });
    // Saídas por furto da loja aguardando a logística (não estão no Linx ainda).
    fetchFurtos(companySlug, user?.username).then((data) => {
      if (!cancelled) setFurtos(data);
    });
    Promise.all([
      fetchLogSaidas(companySlug, user?.username),
      fetchLogEntradas(companySlug, user?.username),
      fetchLogTransito(companySlug, user?.username),
      fetch(
        `/api/transferencia-produtos/filiais?${new URLSearchParams({ company: companySlug }).toString()}`,
        { cache: "no-store" }
      ).then(async (r) => {
        if (!r.ok) return [];
        const j = (await r.json()) as { data: FilialOption[] };
        return j.data || [];
      }),
    ])
      .then(([saidasData, entradasData, transitosData, filiaisData]) => {
        if (cancelled) return;
        const byDateDesc = (a: RomaneioListItem, b: RomaneioListItem) =>
          parseRomaneioDateTime(b.dataEmissao).getTime() - parseRomaneioDateTime(a.dataEmissao).getTime();
        setSaidas([...saidasData].sort(byDateDesc));
        setEntradas([...entradasData].sort(byDateDesc));
        setTransitos([...transitosData].sort(byDateDesc));
        setFiliais(filiaisData);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [companySlug, user?.username, authLoading]);

  const basePath = `/${companySlug}`;
  // Divergências = saídas com o selo "Parcialmente confirmado" (a conferência
  // gravada na confirmação não bateu com o romaneio). A logística resolve por ajuste.
  // + divergências sinalizadas pela loja que a logística ainda não verificou.
  const divergencias = saidas.filter((r) => !!r.conferencia || divergenciaAberta(r));
  // Conferências parciais das lojas que esperam a logística aprovar a entrada.
  const aguardandoLogistica = saidas.filter((r) => !!r.revisaoPendente);
  // Furtos = romaneios FURTO já gravados no Linx (abaixo) + os pedidos da loja (cards à parte).
  const furtosLinx = saidas.filter((r) => isTipoFurto(r.tipoRomaneio));
  const furtosAbertos = furtos.filter(furtoEmAberto);
  const romaneiosBase =
    activeTab === "saida"
      ? saidas
      : activeTab === "entrada"
        ? entradas
        : activeTab === "divergencias"
          ? divergencias
          : activeTab === "revisao"
            ? aguardandoLogistica
            : activeTab === "furtos"
              ? furtosLinx
              : transitos;
  // Pedidos de furto que aparecem nesta aba: na Saída os em aberto e os recusados
  // (a loja precisa saber); na aba Furtos todos. Em aberto primeiro.
  const furtosDaAba = (() => {
    const base =
      activeTab === "saida"
        ? furtos.filter((f) => furtoEmAberto(f) || f.status === "recusada")
        : activeTab === "furtos"
          ? furtos
          : [];
    const q = searchTerm.trim().toLowerCase();
    const filtrados = q
      ? base.filter(
          (f) =>
            "furto pendente".includes(q) ||
            f.solicitante.toLowerCase().includes(q) ||
            f.responsavelLinx.toLowerCase().includes(q) ||
            getFilialSearchValues(f.filial).some((v) => v.toLowerCase().includes(q))
        )
      : base;
    return [...filtrados].sort(
      (a, b) =>
        Number(furtoEmAberto(b)) - Number(furtoEmAberto(a)) ||
        new Date(b.solicitadoEm).getTime() - new Date(a.solicitadoEm).getTime()
    );
  })();
  const romaneios = (() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return romaneiosBase;

    return romaneiosBase.filter((r) => {
      if (r.romaneio.toLowerCase().includes(q)) return true;
      if ((r.responsavel || "").toLowerCase().includes(q)) return true;
      if ((r.tipoRomaneio || "").toLowerCase().includes(q)) return true;

      return getFilialSearchValues(getDestinoFiltroValue(r)).some((value) =>
        value.toLowerCase().includes(q)
      );
    });
  })();

  return (
    <div className={styles.wrapper}>
      <div className={styles.header}>
        <h1 className={styles.title}>Romaneios</h1>
        {(user?.role === "admin" || user?.role === "logistica" || user?.username === "ed") && (
          <div className={styles.tabs}>
            <button
              type="button"
              className={`${styles.tab} ${activeTab === "saida" ? styles.tabActive : ""}`}
              onClick={() => setActiveTab("saida")}
            >
              Saida
            </button>
            <button
              type="button"
              className={`${styles.tab} ${activeTab === "entrada" ? styles.tabActive : ""}`}
              onClick={() => setActiveTab("entrada")}
            >
              Entrada
            </button>
            <button
              type="button"
              className={`${styles.tab} ${activeTab === "transito" ? styles.tabActiveTransit : ""}`}
              onClick={() => setActiveTab("transito")}
            >
              Transito
            </button>
            <button
              type="button"
              className={`${styles.tab} ${activeTab === "revisao" ? styles.tabActiveRevisao : ""}`}
              onClick={() => setActiveTab("revisao")}
              title="Conferências parciais das lojas esperando a logística aprovar"
            >
              Aguardando logística{!loading && aguardandoLogistica.length > 0 ? ` (${aguardandoLogistica.length})` : ""}
            </button>
            <button
              type="button"
              className={`${styles.tab} ${activeTab === "divergencias" ? styles.tabActiveDivergencias : ""}`}
              onClick={() => setActiveTab("divergencias")}
              title="Saídas parcialmente confirmadas ou com divergência sinalizada pela loja"
            >
              Divergências{!loading && divergencias.length > 0 ? ` (${divergencias.length})` : ""}
            </button>
            <button
              type="button"
              className={`${styles.tab} ${activeTab === "furtos" ? styles.tabActiveFurtos : ""}`}
              onClick={() => setActiveTab("furtos")}
              title="Saídas por furto: pedidos da loja aguardando a logística e romaneios de furto já gravados"
            >
              Furtos{furtosAbertos.length > 0 ? ` (${furtosAbertos.length} pendente${furtosAbertos.length > 1 ? "s" : ""})` : ""}
            </button>
            {isAdmin && (
              <button
                type="button"
                className={`${styles.tab} ${activeTab === "duplicados" ? styles.tabActiveDuplicados : ""}`}
                onClick={() => setActiveTab("duplicados")}
              >
                Duplicados
              </button>
            )}
          </div>
        )}
        {activeTab !== "duplicados" && (
          <>
            <div className={styles.searchBox}>
              <svg viewBox="0 0 24 24" fill="none" className={styles.searchIcon} aria-hidden="true">
                <circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="2" />
                <path d="M16.5 16.5 21 21" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              </svg>
              <input
                type="text"
                className={styles.searchInput}
                placeholder="Buscar por romaneio, responsavel, filial destino, tipo..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
              />
              {searchTerm && (
                <button
                  type="button"
                  className={styles.searchClear}
                  onClick={() => setSearchTerm("")}
                  aria-label="Limpar"
                >
                  x
                </button>
              )}
            </div>
            <p className={styles.subtitle}>{loading ? "Carregando..." : `${romaneios.length + furtosDaAba.length} registros`}</p>
          </>
        )}
      </div>

      {isAdmin && user?.username && activeTab !== "duplicados" && (
        <TravaInventarioPanel
          companySlug={companySlug}
          username={user.username}
          travas={travas}
          onTravasChange={setTravas}
          travadosPorFilial={[...saidas, ...transitos].reduce((acc, r) => {
            const t = getTravaInventario(r);
            if (t) acc.set(t.filial, (acc.get(t.filial) ?? 0) + 1);
            return acc;
          }, new Map<string, number>())}
          getFilialDisplayName={getFilialDisplayName}
        />
      )}

      {activeTab === "duplicados" ? (
        isAdmin ? (
          <RomaneiosDuplicadosPanel companySlug={companySlug} />
        ) : null
      ) : loading ? (
        <div className={styles.emptyState}>
          <div>Carregando romaneios...</div>
        </div>
      ) : romaneios.length === 0 && furtosDaAba.length === 0 ? (
        <div className={styles.emptyState}>
          <div>
            {activeTab === "divergencias"
              ? "Nenhum romaneio parcialmente confirmado"
              : activeTab === "revisao"
                ? "Nenhuma conferência aguardando a logística"
              : activeTab === "furtos"
                ? "Nenhuma saída por furto"
              : `Nenhum romaneio de ${activeTab === "saida" ? "saida" : activeTab === "entrada" ? "entrada" : "transito"} encontrado`}
          </div>
        </div>
      ) : (
        <div className={styles.list}>
          {furtosDaAba.map((f) => {
            const aberto = furtoEmAberto(f);
            return (
              <Link
                key={`furto-${f.id}`}
                href={`${basePath}/romaneios/furto/${encodeURIComponent(f.id)}`}
                className={`${styles.card} ${aberto ? styles.cardFurtoPendente : styles.cardFurtoEncerrado}`}
              >
                <div className={styles.cardHeader}>
                  <span className={styles.romaneioId}>Saída pendente</span>
                  <span className={`${styles.status} ${styles.statusVazio}`}>
                    {getFilialDisplayName(f.filial) || f.filial}
                  </span>
                  {aberto ? (
                    <span
                      className={styles.badgeFurtoPendente}
                      title="Pedido da loja. Nada saiu do estoque — a logística confere e aprova."
                    >
                      {f.status === "processando" ? "Gravando no Linx…" : "Aguardando logística"}
                    </span>
                  ) : f.status === "recusada" ? (
                    <span className={styles.badgeFurtoRecusado} title={f.motivo ? `Motivo: ${f.motivo}` : undefined}>
                      Recusada pela logística
                    </span>
                  ) : (
                    <span className={styles.badgeFurtoCancelado}>Cancelada</span>
                  )}
                </div>
                <div className={styles.cardDetails}>Responsavel: {f.responsavelLinx || f.solicitante}</div>
                <div className={styles.cardDetails}>Tipo de romaneio: FURTO</div>
                {f.status === "recusada" && f.motivo && (
                  <div className={styles.cardDetails}>Motivo: {f.motivo}</div>
                )}
                {aberto && f.erro && (
                  <div className={styles.furtoErro}>Última tentativa de aprovar falhou: {f.erro}</div>
                )}
                <div className={styles.cardFooter}>
                  <span className={styles.counts}>
                    <span className={styles.countIcon}>Itens</span> {f.qtdProdutos} produtos • {f.pecas} itens
                  </span>
                  <span className={styles.date}>{formatRomaneioDateTimeBrasilia(f.solicitadoEm)}</span>
                </div>
                <span className={styles.chevron}>›</span>
              </Link>
            );
          })}
          {romaneios.map((rom, index) => {
            const destinoEfetivo = getDestinoFiltroValue(rom);
            const detailUrl = `${basePath}/romaneios/${encodeURIComponent(rom.romaneio)}?tipo=${rom.tipo}&filialOrigem=${encodeURIComponent(rom.filialOrigem)}&filialDestino=${encodeURIComponent(destinoEfetivo)}&dataEmissao=${encodeURIComponent(rom.dataEmissao)}&responsavel=${encodeURIComponent(rom.responsavel || "")}&tipoRomaneio=${encodeURIComponent(rom.tipoRomaneio || "")}`;
            const confirmados = rom.qtdConfirmados ?? 0;
            const divergenciaSinalizada = rom.tipo === "saida" ? rom.divergenciaSinalizada : undefined;
            const divergenciaEmAberto = divergenciaAberta(rom);
            // Com divergência em aberto o romaneio entrou, mas não está resolvido: nada de verde.
            const todosConfirmados = rom.qtdProdutos > 0 && confirmados >= rom.qtdProdutos && !divergenciaEmAberto;
            const isTransito = rom.tipo === "transito";
            const isTransitoLiberado = rom.tipo === "entrada" && rom.status === "Transito liberado";
            const destinoBadge = destinoEfetivo ? getFilialDisplayName(destinoEfetivo) : "-";
            const filialConsideradaRaw = cleanDestinoValue(rom.filialDestino) || destinoEfetivo;
            const filialConsideradaSigla = podeVerFilialConsiderada
              ? getFilialConsideradaSigla(filialConsideradaRaw)
              : "";

            const podeExcluir = isAdmin && !isTransito;
            const travaInventario = getTravaInventario(rom);
            const conferencia = rom.tipo === "saida" ? rom.conferencia : undefined;
            const revisaoPendente = rom.tipo === "saida" ? rom.revisaoPendente : undefined;
            const contagem = divergenciaSinalizada ? contagemRomaneioInteiro(rom, divergenciaSinalizada) : null;

            return (
              <Link
                key={`${rom.tipo}-${rom.romaneio}-${rom.filialOrigem}-${rom.filialDestino}-${index}`}
                href={detailUrl}
                className={`${styles.card} ${todosConfirmados ? styles.cardConfirmado : ""} ${isTransito ? styles.cardTransit : ""}`}
              >
                {podeExcluir && (
                  <button
                    type="button"
                    className={styles.deleteBtn}
                    title="Excluir romaneio"
                    aria-label="Excluir romaneio"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setDeleteTarget(rom);
                    }}
                  >
                    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M3 6h18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                      <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                      <path d="M6 6l1 14a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                      <path d="M10 11v6M14 11v6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                    </svg>
                  </button>
                )}
                <div className={styles.cardHeader}>
                  <span className={styles.romaneioId}>#{rom.romaneio}</span>
                  <span className={`${styles.status} ${destinoEfetivo ? styles.statusConcluida : styles.statusVazio}`}>
                    {destinoBadge}
                  </span>
                  {filialConsideradaSigla && (
                    <span
                      className={styles.filialConsiderada}
                      title={`Filial considerada neste destino: ${getFilialDisplayName(filialConsideradaRaw)} · ${filialConsideradaRaw}`}
                    >
                      {filialConsideradaSigla}
                    </span>
                  )}
                  {conferencia && (
                    <span
                      className={styles.badgeConfirmadoParcial}
                      title={`Confirmado com alterações: ${conferencia.itensOk} de ${conferencia.itensTotal} itens bateram com o romaneio · ${conferencia.pecasConfirmadas} de ${conferencia.pecasRomaneio} peças confirmadas`}
                    >
                      Parcialmente confirmado {conferencia.itensOk}/{conferencia.itensTotal}
                    </span>
                  )}
                  {divergenciaSinalizada && contagem && divergenciaEmAberto && (
                    <span
                      className={styles.badgeAguardandoLogistica}
                      title={`Divergência sinalizada por ${divergenciaSinalizada.enviadoPor}: a loja contou ${contagem.conferidas} de ${contagem.total} peças do romaneio. Entrou como saiu — a logística verifica.`}
                    >
                      ⚠ Divergência sinalizada {contagem.conferidas}/{contagem.total}
                    </span>
                  )}
                  {revisaoPendente && (
                    <span
                      className={styles.badgeAguardandoLogistica}
                      title={`Conferência parcial enviada por ${revisaoPendente.enviadoPor}: ${revisaoPendente.pecasConferidas} de ${revisaoPendente.pecasEnviadas} peças. Nada entrou no estoque — a logística revisa e aprova.`}
                    >
                      Aguardando logística {revisaoPendente.pecasConferidas}/{revisaoPendente.pecasEnviadas}
                    </span>
                  )}
                  {isTransito ? (
                    <span className={`${styles.status} ${styles.statusTransito}`}>Em transito</span>
                  ) : isTransitoLiberado ? (
                    <span className={`${styles.status} ${styles.statusTransitoLiberado}`}>Transito liberado</span>
                  ) : divergenciaEmAberto && confirmados > 0 ? (
                    <span
                      className={styles.badgeEntrouDivergencia}
                      title="O romaneio entrou no estoque como saiu, mas a contagem da loja não bateu. Fica assim até a logística verificar."
                    >
                      Entrou com divergência
                    </span>
                  ) : !isTransito && todosConfirmados ? (
                    <>
                      {divergenciaSinalizada && divergenciaSinalizada.status !== "sinalizada" && contagem && (
                        <span
                          className={styles.tagDivergenciaVerificada}
                          title={`A loja contou ${contagem.conferidas} de ${contagem.total} peças; a logística verificou.`}
                        >
                          divergência {divergenciaSinalizada.status === "procede" ? "procede" : "não procede"}
                        </span>
                      )}
                      <span className={styles.badgeConfirmado}>Confirmado</span>
                    </>
                  ) : null}
                  {travaInventario && (
                    <span
                      className={styles.badgeTravaInventario}
                      title={`Filial travada para romaneios anteriores a ${fmtDia(travaInventario.dataCorte)}${travaInventario.inventarioNome ? ` (${travaInventario.inventarioNome})` : ""} — só consulta`}
                    >
                      🔒 Só consulta
                    </span>
                  )}
                </div>

                <div className={styles.cardDetails}>Responsavel: {rom.responsavel || "-"}</div>
                {isTransito && (
                  <div className={styles.cardDetails}>
                    Origem: {getFilialDisplayName(rom.filialOrigem) || "-"}
                  </div>
                )}
                <div className={styles.cardDetails}>Tipo de romaneio: {rom.tipoRomaneio?.trim() || "-"}</div>

                <div className={styles.cardFooter}>
                  <span className={styles.counts}>
                    <span className={styles.countIcon}>Itens</span> {rom.qtdProdutos} produtos • {rom.qtdItens} itens
                    {!isTransito && !todosConfirmados && confirmados > 0 && confirmados < rom.qtdProdutos && (
                      <span className={styles.confirmadosParcial}>{confirmados}/{rom.qtdProdutos} confirmados</span>
                    )}
                  </span>
                  <span className={styles.date}>{formatRomaneioDateTimeBrasilia(rom.dataEmissao)}</span>
                </div>
                <span className={styles.chevron}>›</span>
              </Link>
            );
          })}
        </div>
      )}

      {deleteTarget && (deleteTarget.tipo === "saida" || deleteTarget.tipo === "entrada") && (
        <RomaneioDeleteModal
          tipo={deleteTarget.tipo}
          romaneio={deleteTarget.romaneio}
          filial={deleteTarget.tipo === "saida" ? deleteTarget.filialOrigem : deleteTarget.filialDestino}
          onClose={() => setDeleteTarget(null)}
          onDeleted={() => handleDeleted(deleteTarget)}
        />
      )}
    </div>
  );
}
