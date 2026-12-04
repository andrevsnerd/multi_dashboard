"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import * as XLSX from "xlsx";

import { useAuth } from "@/components/auth/AuthContext";
import { canRevisarConferencia, isReadOnlyRole } from "@/lib/auth/permissions";
import { getDefeitoFilial } from "@/lib/config/filiais-especiais";
import { formatRomaneioDateTimeBrasilia } from "@/lib/utils/romaneios-date";
import { planejarItensAgrupados } from "@/lib/utils/romaneio-agrupamento";
import RomaneioDeleteModal from "./RomaneioDeleteModal";
import RomaneioBipagemPanel, { type QuantidadesBipadas } from "./RomaneioBipagemPanel";
import styles from "./RomaneioDetalhePage.module.css";

// ---------- helpers de API ----------

async function editarQtdRomaneio(
  username: string,
  tipo: "saida" | "entrada",
  romaneio: string,
  filialOrigem: string,
  filialDestino: string,
  produto: string,
  corProduto: string | null,
  qtdeAtual: number,
  qtdeNova: number
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch("/api/romaneios/editar-qtd", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "x-auth-username": username },
    body: JSON.stringify({
      tipo, romaneio, filialOrigem, filialDestino,
      produto, corProduto: corProduto ?? "",
      qtdeAtual, qtdeNova,
    }),
  });
  if (res.ok) return { ok: true };
  const json = await res.json().catch(() => ({}));
  return { ok: false, error: (json as { error?: string }).error || "Erro ao salvar" };
}

async function fetchConfirmados(
  companyKey: string,
  romaneioId: string,
  filialDestino: string
): Promise<Map<string, number>> {
  const params = new URLSearchParams({ company: companyKey, romaneio: romaneioId, filialDestino });
  const res = await fetch(`/api/romaneio-confirmar-entrada?${params.toString()}`, { cache: "no-store" });
  if (!res.ok) return new Map();
  const json = (await res.json()) as { data: Record<string, number> };
  return new Map(Object.entries(json.data || {}));
}

/** Igual a `fetchConfirmados`, mas `null` quando a consulta falha (≠ "nada confirmado"). */
async function fetchConfirmadosOuNull(
  companyKey: string,
  romaneioId: string,
  filialDestino: string
): Promise<Map<string, number> | null> {
  try {
    const params = new URLSearchParams({ company: companyKey, romaneio: romaneioId, filialDestino });
    const res = await fetch(`/api/romaneio-confirmar-entrada?${params.toString()}`, { cache: "no-store" });
    if (!res.ok) return null;
    const json = (await res.json()) as { data: Record<string, number> };
    return new Map(Object.entries(json.data || {}));
  } catch {
    return null;
  }
}

/**
 * `filialOrigem` e `romaneioEntrada` são opcionais de propósito: só a conferência
 * de uma SAÍDA tem os dois. Quando vão, o servidor devolve à loja de origem a
 * peça que não chegou (confirmou 2 de uma saída de 3 → 1 volta) e guarda o
 * romaneio de entrada gerado, que é o que permite corrigir o destino depois.
 */
async function postConfirmacao(
  username: string,
  companyKey: string,
  romaneioId: string,
  filialDestino: string,
  produto: string,
  corProduto: string,
  qtdeConfirmada: number,
  acao: "confirmar" | "desconfirmar",
  extra?: {
    filialOrigem?: string;
    romaneioEntrada?: string;
    /** Data de emissão do romaneio — a trava de inventário compara com ela. */
    dataRomaneio?: string;
    /** Peça P/M/G: o que chegou em cada tamanho {posição: qtd}. */
    tamanhosConfirmados?: Record<number, number>;
  }
): Promise<{ ok: boolean; error?: string; origem?: { corrigido: boolean; detalhe: string } | null }> {
  const res = await fetch("/api/romaneio-confirmar-entrada", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-auth-username": username },
    body: JSON.stringify({
      companyKey,
      romaneioId,
      filialDestino,
      produto,
      corProduto: corProduto ?? "",
      qtdeConfirmada,
      acao,
      filialOrigem: extra?.filialOrigem,
      romaneioEntrada: extra?.romaneioEntrada,
      dataRomaneio: extra?.dataRomaneio,
      tamanhosConfirmados: extra?.tamanhosConfirmados,
    }),
  });
  if (!res.ok) {
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: errJson.error };
  }
  const json = (await res.json().catch(() => ({}))) as {
    origem?: { corrigido: boolean; detalhe: string } | null;
  };
  return { ok: true, origem: json.origem ?? null };
}

/**
 * Confirma TODOS os itens numa chamada só (`acao: "confirmar-lote"`). O servidor
 * acerta as saídas divergentes e grava todas as confirmações num único INSERT.
 */
async function postConfirmacaoLote(
  username: string,
  companyKey: string,
  romaneioId: string,
  filialDestino: string,
  dados: {
    itens: Array<{
      produto: string;
      corProduto: string;
      qtdeConfirmada: number;
      tamanhosConfirmados?: Record<number, number>;
      divergente?: boolean;
    }>;
    filialOrigem?: string;
    romaneioEntrada?: string;
    dataRomaneio?: string;
    /** Logística aprovando a conferência parcial da loja (item em 0 = não chegou). */
    aprovacaoRevisao?: boolean;
    /**
     * A loja contou diferente (entrou como saiu). Vai no OBS do romaneio no Linx
     * junto com a confirmação — rastro que não depende da sinalização no Neon.
     */
    contagemLoja?: { pecasConferidas: number; pecasEnviadas: number; itensDiferentes: number };
  }
): Promise<{ ok: boolean; error?: string; origens: string[] }> {
  try {
    const res = await fetch("/api/romaneio-confirmar-entrada", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-username": username },
      body: JSON.stringify({ companyKey, romaneioId, filialDestino, acao: "confirmar-lote", ...dados }),
    });
    const json = (await res.json().catch(() => ({}))) as { error?: string; origens?: string[] };
    if (!res.ok) return { ok: false, error: json.error || "Erro ao gravar as confirmações.", origens: [] };
    return { ok: true, origens: json.origens ?? [] };
  } catch {
    return { ok: false, error: "Sem resposta do servidor ao gravar as confirmações.", origens: [] };
  }
}

/**
 * Conferência da loja guardada para a logística (ver lib/utils/romaneio-revisao-store.ts).
 * `pendente` = fluxo antigo (nada entrou até aprovar). `sinalizada` = regra de
 * 04/12/2026: entrou como saiu e a divergência ficou só sinalizada; a logística
 * marca `procede` / `nao_procede`.
 */
interface RevisaoConferencia {
  status: "pendente" | "aprovada" | "cancelada" | "sinalizada" | "procede" | "nao_procede";
  itens: Array<{
    produto: string;
    corProduto: string;
    qtdeEnviada: number;
    qtdeConferida: number;
    tamanhos?: Record<number, number> | null;
  }>;
  pecasEnviadas: number;
  pecasConferidas: number;
  enviadoPor: string;
  enviadoEm: string;
  resolvidoPor?: string;
  resolvidoEm?: string | null;
  resolucaoObs?: string;
}

async function fetchRevisao(
  companyKey: string,
  romaneioId: string,
  filialDestino: string
): Promise<RevisaoConferencia | null> {
  try {
    const params = new URLSearchParams({ company: companyKey, romaneio: romaneioId, filialDestino });
    const res = await fetch(`/api/romaneios/conferencia-revisao?${params.toString()}`, { cache: "no-store" });
    if (!res.ok) return null;
    const json = (await res.json()) as { revisao?: RevisaoConferencia | null };
    return json.revisao ?? null;
  } catch {
    return null;
  }
}

async function postRevisao(
  username: string,
  body: Record<string, unknown>
): Promise<{ ok: boolean; error?: string; revisao?: RevisaoConferencia | null }> {
  try {
    const res = await fetch("/api/romaneios/conferencia-revisao", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-username": username },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as { error?: string; revisao?: RevisaoConferencia | null };
    if (!res.ok) return { ok: false, error: json.error || "Erro ao gravar a conferência." };
    return { ok: true, revisao: json.revisao ?? null };
  } catch {
    return { ok: false, error: "Sem resposta do servidor ao gravar a conferência." };
  }
}

function formatarDataHora(isoValue: string): string {
  const d = new Date(isoValue);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Registra entrada de estoque em lote (todos os itens no mesmo romaneio). */
async function executarEntradaEstoqueLote(
  username: string,
  companyKey: string,
  filialCod: string,
  itens: Array<{ produto: string; corProduto: string | null; quantidade: number; tamanho?: number | null }>,
  responsavel: string,
  romaneioReferencia: { romaneio: string; filialOrigem: string; dataRomaneio: string }
): Promise<{
  ok: boolean;
  romaneio?: string;
  error?: string;
  /** A saída já tinha dado entrada (trava de duplicata do servidor). */
  entradaExistente?: { romaneio: string; completa: boolean };
}> {
  const res = await fetch("/api/saidas-entradas-produtos/executar", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-auth-username": username },
    body: JSON.stringify({
      tipoOperacao: "entrada",
      companyKey,
      filial: filialCod,
      itens,
      tipoRomaneio: "TRANSFERENCIA ENTRE LOJAS",
      responsavel: responsavel || "LOGISTICA",
      observacao: null,
      romaneioReferencia,
      origemTela: "Romaneios (confirmacao)",
    }),
  });
  if (!res.ok) {
    const errJson = await res.json().catch(() => ({})) as {
      error?: string;
      entradaExistente?: { romaneio: string; completa: boolean };
    };
    return { ok: false, error: errJson.error, entradaExistente: errJson.entradaExistente };
  }
  const json = await res.json().catch(() => ({})) as { romaneio?: string };
  return { ok: true, romaneio: json.romaneio };
}

async function liberarTransitoLinx(
  username: string,
  romaneio: string,
  filialDestino: string,
  filialOrigem: string,
  companyKey: string,
  dataRomaneio: string
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch("/api/romaneios/liberar-transito", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-auth-username": username },
    body: JSON.stringify({
      romaneio,
      filialDestino,
      filialOrigem,
      companyKey,
      dataRomaneio,
    }),
  });
  if (res.ok) return { ok: true };
  const json = await res.json().catch(() => ({}));
  return { ok: false, error: (json as { error?: string }).error || "Erro ao liberar trânsito" };
}

interface TravaInventarioInfo {
  trava: { filial: string; dataCorte: string; inventarioNome: string | null };
  dataRomaneio: string;
  mensagem: string;
}

/** Trava de inventário do destino (lib/server/trava-inventario.ts). null = liberado. */
async function fetchTravaInventario(
  companyKey: string,
  filialDestino: string,
  dataRomaneio: string
): Promise<TravaInventarioInfo | null> {
  const params = new URLSearchParams({ company: companyKey, filialDestino, dataRomaneio });
  const res = await fetch(`/api/romaneios/trava-inventario?${params.toString()}`, { cache: "no-store" });
  if (!res.ok) return null;
  const json = (await res.json().catch(() => ({}))) as { trava?: TravaInventarioInfo | null };
  return json.trava ?? null;
}

// ---------- tipos ----------

/** Peça P/M/G: conferência tamanho a tamanho. */
function conferePorTamanho(item: RomaneioDetalheItem): boolean {
  return Boolean(item.exigeTamanho && item.tamanhos && item.tamanhos.length > 0);
}

/** "P:1 M:3 G:2" — só os tamanhos que foram no romaneio. */
function formatTamanhos(tamanhos: RomaneioDetalheItem["tamanhos"]): string {
  return (tamanhos ?? [])
    .filter((t) => t.qtde !== 0)
    .map((t) => `${t.label}:${t.qtde}`)
    .join(" ");
}

export interface RomaneioDetalheItem {
  produto: string;
  corProduto: string | null;
  descProduto: string;
  descCor: string;
  codigoBarra: string | null;
  grupo: string;
  linha: string;
  subgrupo: string;
  grade: string;
  qtde: number;
  /** Qtd do romaneio por tamanho (P/M/G...); vazio em produto de tamanho único. */
  tamanhos?: Array<{ ordinal: number; label: string; qtde: number }>;
  /** Peça P/M/G: a conferência é tamanho a tamanho (o que chegou em cada um). */
  exigeTamanho?: boolean;
  estoqueOrigem: number;
  estoqueDestino: number;
  filialOrigem?: string;
  filialDestino?: string;
  destino?: string;
}

interface FilialOption {
  codFilial: string;
  filial: string;
  displayName?: string;
  activeFilial?: string;
  aliases?: string[];
}

interface RomaneioDetalhePageProps {
  companySlug: string;
  companyName: string;
  romaneioId: string;
  tipo: "saida" | "entrada" | "transito";
  filialOrigem: string;
  filialDestino: string;
  dataEmissao?: string;
  responsavel?: string;
  tipoRomaneio?: string;
}

// ---------- fetch helpers ----------

async function fetchDetalhes(
  tipo: "saida" | "entrada" | "transito",
  romaneio: string,
  filialOrigem: string,
  filialDestino: string
): Promise<RomaneioDetalheItem[]> {
  const params = new URLSearchParams({
    tipo: tipo === "transito" ? "entrada" : tipo,
    romaneio,
    filialOrigem,
    filialDestino,
  });
  const response = await fetch(`/api/transferencia-produtos/log-detalhes?${params.toString()}`, {
    cache: "no-store",
  });
  if (!response.ok) return [];
  const json = (await response.json()) as { data: RomaneioDetalheItem[] };
  return json.data || [];
}

async function fetchFiliais(companyKey: string): Promise<FilialOption[]> {
  const params = new URLSearchParams({ company: companyKey });
  const response = await fetch(`/api/transferencia-produtos/filiais?${params.toString()}`, { cache: "no-store" });
  if (!response.ok) return [];
  const json = (await response.json()) as { data: FilialOption[] };
  return json.data || [];
}

async function fetchDestinoRomaneio(
  companyKey: string,
  romaneioId: string,
  filialOrigem: string
): Promise<string | null> {
  const res = await fetch(
    `/api/destino-romaneio?company=${encodeURIComponent(companyKey)}&romaneio=${encodeURIComponent(romaneioId)}&filialOrigem=${encodeURIComponent(filialOrigem)}`,
    { cache: "no-store" }
  );
  if (!res.ok) return null;
  const json = (await res.json()) as { filialDestino?: string | null };
  return json.filialDestino ?? null;
}

async function saveDestinoRomaneio(
  username: string,
  companyKey: string,
  romaneioId: string,
  filialOrigem: string,
  filialDestino: string
): Promise<boolean> {
  const res = await fetch("/api/destino-romaneio", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "x-auth-username": username },
    body: JSON.stringify({ companyKey, romaneioId, filialOrigem, filialDestino }),
  });
  return res.ok;
}

// ---------- componente ----------

const MATRIZ_EXCLUIDA_DESTINO: Record<string, string> = {
  nerd: 'NERD',
  scarfme: 'SCARF ME - MATRIZ',
};

/** Empresas em que qualquer saída pode ter o destino trocado para a filial de defeito. */
const DESTINO_DEFEITO_LIBERADO = new Set(['nerd']);

function cleanDestinoValue(value: string | null | undefined): string {
  const trimmed = (value || "").trim();
  if (!trimmed || trimmed === "—" || trimmed === "-" || trimmed === "\u2014") return "";
  return trimmed;
}

function getFilialOptionLabel(filial: FilialOption): string {
  const displayName = (filial.displayName || filial.filial || filial.codFilial).trim();
  const activeFilial = (filial.activeFilial || filial.codFilial || filial.filial).trim();
  if (!activeFilial || displayName.toUpperCase() === activeFilial.toUpperCase()) {
    return displayName || activeFilial;
  }
  return `${displayName} (${activeFilial})`;
}

function getFilialDisplay(filial: FilialOption | undefined, fallback: string): string {
  return filial?.displayName || filial?.filial || fallback;
}

function sanitizeFilenamePart(value: string): string {
  return (value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\w\-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
}

function normalizeSearchValue(value: string | null | undefined): string {
  return (value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

export default function RomaneioDetalhePage({
  companySlug,
  romaneioId,
  tipo,
  filialOrigem,
  filialDestino,
  dataEmissao: dataEmissaoProp = "",
  responsavel: responsavelProp = "",
  tipoRomaneio = "",
}: RomaneioDetalhePageProps) {
  const { user } = useAuth();
  const router = useRouter();
  const isSaida = tipo === "saida";
  const isEntrada = tipo === "entrada";
  const isTransito = tipo === "transito";
  const isEntradaLike = isEntrada || isTransito;
  const [itens, setItens] = useState<RomaneioDetalheItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [deleteModalAberto, setDeleteModalAberto] = useState(false);
  const [responsavelPadrao, setResponsavelPadrao] = useState<string | null>(null);
  const [filtroItem, setFiltroItem] = useState("");

  useEffect(() => {
    if (!user?.username) return;
    fetch("/api/transferencia-produtos/permissoes", {
      headers: { "x-auth-username": user.username },
    })
      .then((r) => r.ok ? r.json() : null)
      .then((json) => {
        if (json?.responsavelPadrao) setResponsavelPadrao(json.responsavelPadrao);
      })
      .catch(() => {});
  }, [user?.username]);

  const dataEmissao = dataEmissaoProp
    ? (() => {
        try { return formatRomaneioDateTimeBrasilia(dataEmissaoProp); }
        catch { return dataEmissaoProp; }
      })()
    : "";
  const responsavel = responsavelProp || "";

  // --- destino (apenas saídas) ---
  const [filiais, setFiliais] = useState<FilialOption[]>([]);
  const [destinoSelected, setDestinoSelected] = useState<string>("");
  const [loadingDestino, setLoadingDestino] = useState(false);
  const canSetDestino =
    !!user &&
    (user.role === "admin" || user.role === "logistica" || (user.permissions ?? []).includes("destino-romaneio"));

  // --- dar saída (apenas entradas) ---
  const [darSaidaDestino, setDarSaidaDestino] = useState("");
  const [darSaidaExecutando, setDarSaidaExecutando] = useState(false);
  const [darSaidaErro, setDarSaidaErro] = useState<string | null>(null);
  const [darSaidaSucesso, setDarSaidaSucesso] = useState<string | null>(null);
  const [darSaidaModalAberto, setDarSaidaModalAberto] = useState(false);
  const [confirmarTudoModalAberto, setConfirmarTudoModalAberto] = useState(false);
  /** Conferência por bipagem (RomaneioBipagemPanel) no lugar da tabela. */
  const [modoBipagem, setModoBipagem] = useState(false);

  // --- editar qtd romaneio (admin) ---
  const [editQtdModal, setEditQtdModal] = useState<{ item: RomaneioDetalheItem; novaQtd: number } | null>(null);
  const [editQtdSaving, setEditQtdSaving] = useState(false);
  const [editQtdErro, setEditQtdErro] = useState<string | null>(null);

  // --- confirmações ---
  // Map: "produto|cor" → qtde_confirmada
  const [confirmados, setConfirmados] = useState<Map<string, number>>(new Map());
  // Map: "produto|cor" → qtde editada pelo usuário (para confirmar tudo)
  const [quantidades, setQuantidades] = useState<Map<string, number>>(new Map());
  const [confirmandoTudo, setConfirmandoTudo] = useState(false);
  const [confirmandoKey, setConfirmandoKey] = useState<string | null>(null);
  const [erroConfirmacao, setErroConfirmacao] = useState<string | null>(null);

  // --- editar número do romaneio ---
  const [romaneioGerado, setRomaneioGerado] = useState<string | null>(null);
  const [editRomaneioAlvo, setEditRomaneioAlvo] = useState<string | null>(null); // romaneio sendo editado
  const [editRomaneioModal, setEditRomaneioModal] = useState(false);
  const [editRomaneioValor, setEditRomaneioValor] = useState("");
  const [editRomaneioResponsavel, setEditRomaneioResponsavel] = useState("");
  const [editRomaneioSaving, setEditRomaneioSaving] = useState(false);
  const [editRomaneioErro, setEditRomaneioErro] = useState<string | null>(null);
  const [editRomaneioSucesso, setEditRomaneioSucesso] = useState<string | null>(null);
  const [liberacaoTransitoMsg, setLiberacaoTransitoMsg] = useState<string | null>(null);
  /** O que voltou para a loja de origem por ter sido conferido a menos. */
  const [devolucoesOrigem, setDevolucoesOrigem] = useState<string[]>([]);
  /** Romaneio anterior ao último inventário do destino → só consulta. */
  const [travaInventario, setTravaInventario] = useState<TravaInventarioInfo | null>(null);
  /** Conferência parcial da loja aguardando a logística (só saídas). */
  const [revisao, setRevisao] = useState<RevisaoConferencia | null>(null);
  const [revisaoMsg, setRevisaoMsg] = useState<string | null>(null);
  const [cancelandoRevisao, setCancelandoRevisao] = useState(false);
  /** Logística/admin: aprova a conferência parcial da loja (e confirma parcial direto). */
  const podeRevisar = canRevisarConferencia(user?.role);
  /**
   * Regra do dono (04/12/2026): a loja não altera estoque pela conferência. O
   * romaneio entra como saiu e o que ela contou diferente vira SINALIZAÇÃO para a
   * logística verificar com as lojas. Vale para qualquer origem; no trânsito do
   * Linx vale para todos (a NF é liberada inteira).
   */
  const apenasSinaliza = isTransito || (isSaida && !podeRevisar);
  /** Divergência sinalizada (aberta ou já verificada pela logística). */
  const sinalizacao =
    revisao && (revisao.status === "sinalizada" || revisao.status === "procede" || revisao.status === "nao_procede")
      ? revisao
      : null;
  const [resolvendoSinalizacao, setResolvendoSinalizacao] = useState(false);
  /**
   * Sinalização que não chegou ao servidor. A ENTRADA nunca espera por ela (o
   * gerente não pode achar que confirmou e o romaneio não ter entrado): ela vai
   * depois, com novas tentativas, e se falhar fica guardada neste aparelho com um
   * aviso fixo e o botão de reenviar — e é reenviada sozinha ao abrir a tela.
   */
  const [sinalizacaoPendente, setSinalizacaoPendente] = useState<{ payload: Record<string, unknown>; erro: string } | null>(null);
  const [reenviandoSinalizacao, setReenviandoSinalizacao] = useState(false);
  const [obsSinalizacao, setObsSinalizacao] = useState("");
  // Com item confirmado a revisão já foi resolvida, mesmo que o fechamento tenha falhado.
  const revisaoPendente = isSaida && revisao?.status === "pendente" && confirmados.size === 0;
  /** Logística revisando: os números vêm da loja e a confirmação é a aprovação. */
  const emAprovacao = revisaoPendente && podeRevisar;
  /** Loja esperando a logística: não confirma de novo (só cancela o envio). */
  const aguardandoLogistica = revisaoPendente && !podeRevisar;

  // Inicializa quantidades quando itens carregam
  useEffect(() => {
    if (itens.length === 0) return;
    setQuantidades((prev) => {
      const next = new Map(prev);
      for (const item of itens) {
        const chave = `${item.produto}|${item.corProduto ?? ""}`;
        if (!next.has(chave)) {
          next.set(chave, confirmados.get(chave) ?? item.qtde);
        }
      }
      return next;
    });
  }, [itens, confirmados]);

  const updateQuantidade = useCallback((chave: string, valor: number) => {
    setQuantidades((prev) => {
      const next = new Map(prev);
      next.set(chave, Math.max(0, valor));
      return next;
    });
  }, []);

  // Peça P/M/G: o que chegou em cada tamanho. Começa com o que foi ENVIADO em
  // cada tamanho; o total de `quantidades` acompanha a soma.
  // Map: "produto|cor" → { posição: qtd }
  const [quantidadesTam, setQuantidadesTam] = useState<Map<string, Record<number, number>>>(new Map());
  useEffect(() => {
    if (itens.length === 0) return;
    setQuantidadesTam((prev) => {
      const next = new Map(prev);
      for (const item of itens) {
        if (!conferePorTamanho(item)) continue;
        const chave = `${item.produto}|${item.corProduto ?? ""}`;
        if (!next.has(chave)) {
          next.set(chave, Object.fromEntries(item.tamanhos!.map((t) => [t.ordinal, t.qtde])));
        }
      }
      return next;
    });
  }, [itens]);

  const updateQuantidadeTam = useCallback((chave: string, ordinal: number, valor: number) => {
    setQuantidadesTam((prev) => {
      const next = new Map(prev);
      const porTam = { ...(next.get(chave) ?? {}), [ordinal]: Math.max(0, valor) };
      next.set(chave, porTam);
      const total = Object.values(porTam).reduce((s, v) => s + v, 0);
      setQuantidades((q) => new Map(q).set(chave, total));
      return next;
    });
  }, []);

  // --- load destino ---
  const loadDestino = useCallback(() => {
    if (!isSaida) return;
    setLoadingDestino(true);
    fetchDestinoRomaneio(companySlug, romaneioId, filialOrigem)
      .then((val) => {
        const selected = val === null
          ? cleanDestinoValue(filialDestino)
          : cleanDestinoValue(val);
        setDestinoSelected(selected);
      })
      .finally(() => setLoadingDestino(false));
  }, [companySlug, romaneioId, filialOrigem, filialDestino, isSaida]);

  useEffect(() => {
    let cancelled = false;
    const fd = isSaida ? destinoSelected : filialDestino;
    setLoading(true);
    fetchDetalhes(tipo, romaneioId, filialOrigem, fd).then((data) => {
      if (!cancelled) { setItens(data); setLoading(false); }
    });
    return () => { cancelled = true; };
  }, [tipo, romaneioId, filialOrigem, filialDestino, destinoSelected, isSaida]);

  useEffect(() => {
    const matrizExcluida = MATRIZ_EXCLUIDA_DESTINO[companySlug];
    const defeitoFilial = getDefeitoFilial(companySlug);
    const isDefeito = (tipoRomaneio || "").toUpperCase() === 'DEFEITO';

    const applyFilter = (data: FilialOption[]): FilialOption[] => {
      if (isDefeito && defeitoFilial) {
        return [{ codFilial: defeitoFilial, filial: defeitoFilial }];
      }
      const filtered = matrizExcluida
        ? data.filter(f => f.codFilial.trim() !== matrizExcluida)
        : data;
      if (defeitoFilial) {
        return filtered.filter(f => f.codFilial.trim() !== defeitoFilial);
      }
      return filtered;
    };

    if (isSaida) {
      const liberaDefeito = !isDefeito && !!defeitoFilial && DESTINO_DEFEITO_LIBERADO.has(companySlug);
      fetchFiliais(companySlug).then(data => {
        const lista = applyFilter(data);
        setFiliais(liberaDefeito ? [...lista, { codFilial: defeitoFilial!, filial: defeitoFilial! }] : lista);
      });
      loadDestino();
    } else if (isEntrada) {
      // Entradas também precisam das filiais (para o modal "Dar Saída")
      fetchFiliais(companySlug).then(data => setFiliais(applyFilter(data)));
    }
  }, [isEntrada, isSaida, tipoRomaneio, companySlug, loadDestino]);

  useEffect(() => {
    if (isEntradaLike && filialDestino) {
      fetchConfirmados(companySlug, romaneioId, filialDestino).then(setConfirmados);
    }
  }, [isEntradaLike, companySlug, romaneioId, filialDestino]);

  useEffect(() => {
    if (isSaida && destinoSelected) {
      fetchConfirmados(companySlug, romaneioId, destinoSelected).then(setConfirmados);
    } else if (isSaida) {
      setConfirmados(new Map());
    }
  }, [isSaida, companySlug, romaneioId, destinoSelected]);

  useEffect(() => {
    const fdRevisao = isSaida ? destinoSelected : isTransito ? filialDestino : "";
    if (!fdRevisao) {
      setRevisao(null);
      return;
    }
    let cancelled = false;
    fetchRevisao(companySlug, romaneioId, fdRevisao).then((r) => {
      if (!cancelled) setRevisao(r);
    });
    return () => { cancelled = true; };
  }, [isSaida, isTransito, companySlug, romaneioId, destinoSelected, filialDestino]);

  // Logística revisando: as quantidades começam com o que a loja conferiu.
  useEffect(() => {
    if (!emAprovacao || !revisao) return;
    const qt = new Map<string, number>();
    const qtTam = new Map<string, Record<number, number>>();
    for (const it of revisao.itens) {
      const chave = `${it.produto}|${it.corProduto ?? ""}`;
      qt.set(chave, it.qtdeConferida);
      if (it.tamanhos && Object.keys(it.tamanhos).length > 0) qtTam.set(chave, { ...it.tamanhos });
    }
    setQuantidades((prev) => new Map([...prev, ...qt]));
    setQuantidadesTam((prev) => new Map([...prev, ...qtTam]));
  }, [emAprovacao, revisao]);

  useEffect(() => {
    const fd = isSaida ? destinoSelected : filialDestino;
    if (!fd) {
      setTravaInventario(null);
      return;
    }
    let cancelled = false;
    fetchTravaInventario(companySlug, fd, dataEmissaoProp)
      .then((t) => { if (!cancelled) setTravaInventario(t); })
      .catch(() => { if (!cancelled) setTravaInventario(null); });
    return () => { cancelled = true; };
  }, [companySlug, filialDestino, destinoSelected, isSaida, dataEmissaoProp]);

  const chaveSinalizacaoLocal = useCallback(
    (fd: string) => `romaneio-sinalizacao-pendente:${companySlug}:${romaneioId}:${fd}`,
    [companySlug, romaneioId]
  );

  const enviarSinalizacao = useCallback(
    async (payload: Record<string, unknown>, tentativas = 3): Promise<boolean> => {
      if (!user?.username) return false;
      const chaveLocal = chaveSinalizacaoLocal(String(payload.filialDestino ?? ""));
      let erro = "";
      for (let i = 0; i < tentativas; i++) {
        if (i > 0) await new Promise((res) => setTimeout(res, 1500 * i));
        const r = await postRevisao(user.username, payload);
        if (r.ok) {
          try { window.localStorage.removeItem(chaveLocal); } catch { /* sem storage */ }
          setSinalizacaoPendente(null);
          if (r.revisao) setRevisao(r.revisao);
          return true;
        }
        erro = r.error ?? "erro";
      }
      try { window.localStorage.setItem(chaveLocal, JSON.stringify(payload)); } catch { /* sem storage */ }
      setSinalizacaoPendente({ payload, erro });
      return false;
    },
    [user?.username, chaveSinalizacaoLocal]
  );

  // Sinalização que ficou guardada neste aparelho: mostra o aviso e tenta de novo.
  useEffect(() => {
    const fdRevisao = isSaida ? destinoSelected : isTransito ? filialDestino : "";
    if (!fdRevisao || !user?.username) return;
    let payload: Record<string, unknown> | null = null;
    try {
      const raw = window.localStorage.getItem(chaveSinalizacaoLocal(fdRevisao));
      payload = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      payload = null;
    }
    if (!payload) return;
    setSinalizacaoPendente({ payload, erro: "" });
    void enviarSinalizacao(payload, 1);
  }, [isSaida, isTransito, destinoSelected, filialDestino, user?.username, chaveSinalizacaoLocal, enviarSinalizacao]);

  const handleReenviarSinalizacao = useCallback(async () => {
    if (!sinalizacaoPendente) return;
    setReenviandoSinalizacao(true);
    await enviarSinalizacao(sinalizacaoPendente.payload, 1);
    setReenviandoSinalizacao(false);
  }, [sinalizacaoPendente, enviarSinalizacao]);

  // Confirmar tudo de uma vez. `bipadas` = conferência por bipagem: as
  // quantidades vêm do painel. Devolve true quando tudo ficou gravado.
  // Só existe UMA confirmação por romaneio: com algum item já confirmado, os
  // pendentes são resolvidos pela logística por ajuste.
  const handleConfirmarTudo = useCallback(async (bipadas?: QuantidadesBipadas): Promise<boolean> => {
    if (!user?.username) return false;

    const filialRef = isSaida ? destinoSelected : filialDestino;

    if (isSaida && !destinoSelected) {
      setErroConfirmacao("Destino não definido. Peça ao administrador para definir a filial destino.");
      return false;
    }

    if (itens.some((item) => confirmados.has(`${item.produto}|${item.corProduto ?? ""}`))) {
      setErroConfirmacao("Este romaneio já foi confirmado. Os itens pendentes são resolvidos pela logística por ajuste.");
      return false;
    }
    if (aguardandoLogistica) {
      setErroConfirmacao("A conferência deste romaneio já está com a logística. Para conferir de novo, cancele o envio.");
      return false;
    }

    const qtdes = bipadas?.quantidades ?? quantidades;
    const qtdesTam = bipadas?.quantidadesTam ?? quantidadesTam;

    const conferidos = itens
      .map((item) => {
        const chave = `${item.produto}|${item.corProduto ?? ""}`;
        // Peça P/M/G numa SAÍDA do dashboard: confere tamanho a tamanho. A entrada
        // nasce no tamanho que chegou, e a saída é acertada se o tamanho diferir.
        const porTamanho = isSaida && conferePorTamanho(item) ? qtdesTam.get(chave) ?? null : null;
        const qtde = porTamanho
          ? Object.values(porTamanho).reduce((s, v) => s + v, 0)
          : qtdes.get(chave) ?? item.qtde;
        const tamanhoDivergente = porTamanho
          ? item.tamanhos!.some((t) => (porTamanho[t.ordinal] ?? 0) !== t.qtde)
          : false;
        return {
          produto: item.produto,
          corProduto: item.corProduto,
          quantidade: qtde,
          chave,
          porTamanho,
          qtdeEnviada: item.qtde,
          /** Peça P/M/G: o que saiu em cada tamanho (a entrada da loja é sempre esta). */
          tamanhosEnviados: porTamanho
            ? (Object.fromEntries(item.tamanhos!.map((t) => [t.ordinal, t.qtde])) as Record<number, number>)
            : null,
          tamanhoDivergente,
          // Conferiu menos do que o romaneio diz (ou noutro tamanho) → a saída é
          // acertada e a diferença volta para a loja. Marcado aqui para que só
          // estes itens paguem a consulta extra no servidor: numa conferência
          // normal (tudo integral) ninguém paga nada, e um romaneio de 600 itens
          // não vira 600 idas ao banco.
          divergente: qtde < item.qtde || (tamanhoDivergente && qtde <= item.qtde),
          // Regra do dono: nunca acima do romaneio — nem no total, nem num tamanho.
          acimaDoRomaneio:
            qtde > item.qtde ||
            (porTamanho !== null &&
              Object.entries(porTamanho).some(
                ([t, q]) => q > (item.tamanhos!.find((x) => x.ordinal === Number(t))?.qtde ?? 0)
              )),
        };
      });

    // Logística aprovando a conferência da loja: item em 0 é decisão ("não chegou")
    // e vai no lote para a falta voltar à origem. Fora disso, 0 = não confirmado.
    const aprovacao = isSaida && emAprovacao;
    // O que a loja contou diferente do romaneio (vira sinalização, não movimento).
    const divergenciasContagem = conferidos.filter((i) => i.quantidade !== i.qtdeEnviada || i.tamanhoDivergente);
    // Regra 04/12/2026: na conferência da loja (e no trânsito) entra o romaneio
    // como saiu — a contagem dela só vai para a sinalização.
    const lancados = apenasSinaliza
      ? conferidos.map((i) => ({
          ...i,
          quantidade: i.qtdeEnviada,
          porTamanho: i.tamanhosEnviados,
          divergente: false,
          acimaDoRomaneio: false,
        }))
      : conferidos;
    const itensParaConfirmar = lancados.filter((i) => i.quantidade > 0 || (aprovacao && i.divergente));
    const itensEntrada = itensParaConfirmar.filter((i) => i.quantidade > 0);

    if (itensParaConfirmar.length === 0) return false;

    const acima = itensParaConfirmar.filter((i) => i.acimaDoRomaneio);
    if (acima.length > 0) {
      setErroConfirmacao(
        `Não é possível confirmar acima do romaneio (${acima.slice(0, 5).map((i) => i.produto).join(", ")}). ` +
          "Peça a mais ou de outro tamanho: avise a logística."
      );
      return false;
    }

    setConfirmandoTudo(true);
    setErroConfirmacao(null);

    // A loja contou diferente: a SINALIZAÇÃO vai DEPOIS da entrada (no finally),
    // nunca antes — a entrada não pode depender dela. Ver enviarSinalizacao.
    const sinalizacaoPayload: Record<string, unknown> | null =
      apenasSinaliza && divergenciasContagem.length > 0
        ? {
            acao: "sinalizar",
            companyKey: companySlug,
            romaneioId,
            filialDestino: filialRef,
            filialOrigem: isSaida ? filialOrigem : "",
            dataRomaneio: dataEmissaoProp,
            itens: conferidos.map((i) => ({
              produto: i.produto,
              corProduto: i.corProduto ?? "",
              qtdeEnviada: i.qtdeEnviada,
              qtdeConferida: i.quantidade,
              tamanhos: i.porTamanho,
            })),
          }
        : null;
    const contagemLoja = sinalizacaoPayload
      ? {
          pecasConferidas: conferidos.reduce((s, i) => s + i.quantidade, 0),
          pecasEnviadas: conferidos.reduce((s, i) => s + i.qtdeEnviada, 0),
          itensDiferentes: divergenciasContagem.length,
        }
      : undefined;

    setDevolucoesOrigem([]);
    let romaneioEntradaGerado = "";
    const avisos: string[] = [];

    try {
      if (isTransito) {
        // O Linx libera a NF inteira; diferença de contagem já foi sinalizada acima.
        const result = await liberarTransitoLinx(
          user.username,
          romaneioId,
          filialDestino,
          filialOrigem,
          companySlug,
          dataEmissaoProp
        );
        if (!result.ok) {
          setErroConfirmacao(result.error ?? "Erro ao liberar trânsito do Linx.");
          return false;
        }
        setLiberacaoTransitoMsg(`Trânsito liberado com sucesso para ${filialDestino}.`);
      } else if (isSaida && itensEntrada.length > 0) {
        // Registra entrada de estoque em lote (1 romaneio para todos)
        const result = await executarEntradaEstoqueLote(
          user.username,
          companySlug,
          destinoSelected,
          // Peça P/M/G entra no tamanho que chegou (uma linha por tamanho).
          itensEntrada.flatMap((i) =>
            i.porTamanho
              ? Object.entries(i.porTamanho)
                  .filter(([, q]) => q > 0)
                  .map(([t, q]) => ({ produto: i.produto, corProduto: i.corProduto, quantidade: q, tamanho: Number(t) }))
              : [{ produto: i.produto, corProduto: i.corProduto, quantidade: i.quantidade }]
          ),
          responsavelPadrao || "",
          { romaneio: romaneioId, filialOrigem, dataRomaneio: dataEmissaoProp }
        );
        if (!result.ok && result.entradaExistente?.completa) {
          // A entrada já tinha sido gravada (a resposta da 1ª tentativa se perdeu):
          // não grava de novo, só termina a confirmação apontando para ela.
          romaneioEntradaGerado = result.entradaExistente.romaneio;
          setRomaneioGerado(romaneioEntradaGerado);
          avisos.push(
            `Esta saída já tinha dado entrada (romaneio ${romaneioEntradaGerado}) — nada foi lançado de novo, só concluída a confirmação.`
          );
        } else if (!result.ok) {
          setErroConfirmacao(result.error ? `Erro ao registrar entrada de estoque: ${result.error}` : "Erro ao registrar entrada de estoque. Tente novamente.");
          return false;
        } else {
          if (result.romaneio) setRomaneioGerado(result.romaneio);
          romaneioEntradaGerado = result.romaneio ?? "";
        }
      }

      // Marca confirmação no romaneio para cada item. Numa SAÍDA vão junto a
      // filial de origem e o romaneio de entrada: é o que faz o servidor
      // devolver à loja a peça que não chegou e guardar o vínculo saída→entrada.
      // TODAS as confirmações numa chamada só (o servidor grava num único INSERT:
      // entram todas ou nenhuma). Antes era uma requisição por item sem olhar a
      // resposta — a que falhava deixava o item "sem confirmar" no meio do
      // romaneio enquanto a tela pintava tudo de verde (romaneio 033462).
      // `divergente` só no item que conferiu diferente: é ele que dispara o
      // acerto da saída no servidor.
      const devolucoes: string[] = [...avisos];
      const lote = await postConfirmacaoLote(user.username, companySlug, romaneioId, filialRef, {
        itens: itensParaConfirmar.map((item) => ({
          produto: item.produto,
          corProduto: item.corProduto ?? "",
          qtdeConfirmada: item.quantidade,
          tamanhosConfirmados: isSaida ? item.porTamanho ?? undefined : undefined,
          divergente: isSaida && item.divergente,
        })),
        filialOrigem: isSaida ? filialOrigem : undefined,
        romaneioEntrada: isSaida ? romaneioEntradaGerado : undefined,
        dataRomaneio: dataEmissaoProp,
        aprovacaoRevisao: aprovacao || undefined,
        contagemLoja,
      });
      devolucoes.push(...lote.origens);
      if (aprovacao && lote.ok) {
        setRevisao((prev) => (prev ? { ...prev, status: "aprovada" } : prev));
        setRevisaoMsg(null);
      }

      // A verdade é o que ficou gravado: relê do servidor em vez de supor. Se a
      // releitura falhar, vale o resultado do lote (tudo gravado ou nada).
      const relidos = await fetchConfirmadosOuNull(companySlug, romaneioId, filialRef);
      const gravados =
        relidos ??
        (lote.ok
          ? new Map([...confirmados, ...itensParaConfirmar.map((i) => [i.chave, i.quantidade] as const)])
          : new Map(confirmados));
      setConfirmados(gravados);
      const faltando = itensParaConfirmar.filter((item) => !gravados.has(item.chave));
      setDevolucoesOrigem(devolucoes);
      if (!lote.ok || faltando.length > 0) {
        const nomes = faltando.slice(0, 8).map((i) => i.produto).join(", ");
        setErroConfirmacao(
          `${lote.error ? `${lote.error} ` : ""}` +
            (faltando.length > 0
              ? `${faltando.length} item(ns) não foram confirmados${nomes ? ` (${nomes}${faltando.length > 8 ? "…" : ""})` : ""}. ` +
                "Clique em Confirmar de novo — a entrada já feita é reaproveitada, nada entra em dobro."
              : "")
        );
      }

      // Rebusca os itens para refletir o estoque atualizado após a entrada
      const fd = isSaida ? destinoSelected : filialDestino;
      fetchDetalhes(tipo, romaneioId, filialOrigem, fd).then((data) => {
        if (data.length > 0) setItens(data);
      });
      return lote.ok && faltando.length === 0;
    } catch {
      setErroConfirmacao("Erro inesperado. Tente novamente.");
      return false;
    } finally {
      setConfirmandoTudo(false);
      // Depois da entrada, em qualquer desfecho (a divergência é real mesmo se a
      // confirmação precisar ser repetida). Não bloqueia nada: falhando, fica o
      // aviso fixo com "Reenviar" e a cópia neste aparelho.
      if (sinalizacaoPayload) void enviarSinalizacao(sinalizacaoPayload);
    }
  }, [enviarSinalizacao, user?.username, isSaida, itens, confirmados, quantidades, quantidadesTam, isTransito, romaneioId, filialDestino, filialOrigem, companySlug, destinoSelected, responsavelPadrao, tipo, dataEmissaoProp, aguardandoLogistica, emAprovacao, apenasSinaliza]);

  // Logística verifica a divergência sinalizada pela loja (só marca — acerto de
  // estoque, quando procede, é feito nas ferramentas de sempre).
  const handleResolverSinalizacao = useCallback(async (resultado: "procede" | "nao_procede") => {
    if (!user?.username) return;
    const fdRevisao = isSaida ? destinoSelected : filialDestino;
    if (!fdRevisao) return;
    setResolvendoSinalizacao(true);
    setErroConfirmacao(null);
    const r = await postRevisao(user.username, {
      acao: "resolver",
      companyKey: companySlug,
      romaneioId,
      filialDestino: fdRevisao,
      resultado,
      obs: obsSinalizacao,
    });
    setResolvendoSinalizacao(false);
    if (!r.ok) {
      setErroConfirmacao(r.error ?? "Erro ao registrar a verificação.");
      return;
    }
    setObsSinalizacao("");
    setRevisao(r.revisao ?? (await fetchRevisao(companySlug, romaneioId, fdRevisao)));
  }, [user?.username, isSaida, destinoSelected, filialDestino, companySlug, romaneioId, obsSinalizacao]);

  // Loja (ou logística) desiste da conferência enviada: volta a poder conferir.
  const handleCancelarRevisao = useCallback(async () => {
    if (!user?.username || !destinoSelected) return;
    setCancelandoRevisao(true);
    setErroConfirmacao(null);
    const r = await postRevisao(user.username, {
      acao: "cancelar",
      companyKey: companySlug,
      romaneioId,
      filialDestino: destinoSelected,
    });
    setCancelandoRevisao(false);
    if (!r.ok) {
      setErroConfirmacao(r.error ?? "Erro ao cancelar o envio.");
      return;
    }
    setRevisao((prev) => (prev ? { ...prev, status: "cancelada" } : prev));
    setRevisaoMsg(null);
    // Volta ao ponto de partida: tudo como saiu.
    setQuantidades(new Map());
    setQuantidadesTam(new Map());
    fetchDetalhes(tipo, romaneioId, filialOrigem, destinoSelected).then((data) => {
      if (data.length > 0) setItens([...data]);
    });
  }, [user?.username, destinoSelected, companySlug, romaneioId, tipo, filialOrigem]);

  // Desconfirma item individualmente (sem reverter estoque)
  const handleDesconfirmar = useCallback(async (produto: string, corProduto: string | null) => {
    if (!user?.username) return;
    const cor = corProduto ?? "";
    const chave = `${produto}|${cor}`;
    setConfirmandoKey(chave);
    const filialRef = isSaida ? destinoSelected : filialDestino;
    const { ok, error } = await postConfirmacao(
      user.username, companySlug, romaneioId, filialRef,
      produto, cor, 0, "desconfirmar",
      { dataRomaneio: dataEmissaoProp }
    );
    if (!ok && error) setErroConfirmacao(error);
    if (ok) {
      setConfirmados((prev) => {
        const next = new Map(prev);
        next.delete(chave);
        return next;
      });
    }
    setConfirmandoKey(null);
  }, [user?.username, companySlug, romaneioId, filialDestino, destinoSelected, isSaida, dataEmissaoProp]);

  const handleEditRomaneio = useCallback(async () => {
    if (!editRomaneioAlvo || !editRomaneioValor.trim() || !user?.username) return;
    const novoRomaneio = editRomaneioValor.trim().padStart(6, "0");
    if (!/^\d{6}$/.test(novoRomaneio)) {
      setEditRomaneioErro("O número deve ter 6 dígitos numéricos.");
      return;
    }
    setEditRomaneioSaving(true);
    setEditRomaneioErro(null);
    const res = await fetch("/api/romaneios/renomear-romaneio", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-auth-username": user.username },
      body: JSON.stringify({
        oldRomaneio: editRomaneioAlvo,
        newRomaneio: novoRomaneio,
        tipo,
        newResponsavel: editRomaneioResponsavel.trim() || undefined,
      }),
    });
    if (res.ok) {
      setEditRomaneioSucesso(`Salvo com sucesso`);
      setEditRomaneioAlvo(novoRomaneio);
      if (romaneioGerado === editRomaneioAlvo) setRomaneioGerado(novoRomaneio);
    } else {
      const json = await res.json().catch(() => ({})) as { error?: string };
      setEditRomaneioErro(json.error || "Erro ao salvar.");
    }
    setEditRomaneioSaving(false);
  }, [editRomaneioAlvo, editRomaneioValor, editRomaneioResponsavel, user?.username, tipo, romaneioGerado]);

  const abrirEditRomaneio = useCallback((alvo: string) => {
    setEditRomaneioAlvo(alvo);
    setEditRomaneioValor(alvo);
    setEditRomaneioResponsavel(responsavel);
    setEditRomaneioErro(null);
    setEditRomaneioSucesso(null);
    setEditRomaneioModal(true);
  }, [responsavel]);

  const handleEditQtdSalvar = useCallback(async () => {
    if (!editQtdModal || !user?.username) return;
    const { item, novaQtd } = editQtdModal;
    if (novaQtd === item.qtde) { setEditQtdModal(null); return; }
    setEditQtdSaving(true);
    setEditQtdErro(null);
    const filialDestinoRef = isSaida ? destinoSelected : filialDestino;
    const tipoEdicao = isTransito ? "entrada" : tipo;
    const result = await editarQtdRomaneio(
      user.username, tipoEdicao, romaneioId,
      filialOrigem, filialDestinoRef,
      item.produto, item.corProduto, item.qtde, novaQtd
    );
    if (result.ok) {
      const diff = novaQtd - item.qtde;
      setItens((prev) => prev.map((i) => {
        if (i.produto !== item.produto || (i.corProduto ?? "") !== (item.corProduto ?? "")) return i;
        return {
          ...i,
          qtde: novaQtd,
          // A quebra por tamanho lida do Linx não vale mais para a qtd nova; volta ao recarregar.
          tamanhos: [],
          estoqueOrigem: isSaida ? i.estoqueOrigem - diff : i.estoqueOrigem,
          estoqueDestino: isEntradaLike ? i.estoqueDestino + diff : i.estoqueDestino,
        };
      }));
      setEditQtdModal(null);
    } else {
      setEditQtdErro(result.error ?? "Erro ao salvar");
    }
    setEditQtdSaving(false);
  }, [editQtdModal, user?.username, tipo, romaneioId, filialOrigem, filialDestino, destinoSelected, isEntradaLike, isSaida, isTransito]);

  const handleDestinoChange = useCallback(async (codFilial: string) => {
    setDestinoSelected(codFilial);
    if (!user?.username) return;
    await saveDestinoRomaneio(user.username, companySlug, romaneioId, filialOrigem, codFilial);
  }, [user?.username, companySlug, romaneioId, filialOrigem]);

  const destinoKey = destinoSelected.trim().toUpperCase();
  const destinoOption = destinoSelected
    ? filiais.find((f) =>
        f.codFilial.trim().toUpperCase() === destinoKey ||
        (f.activeFilial || "").trim().toUpperCase() === destinoKey ||
        (f.aliases ?? []).some((alias) => alias.trim().toUpperCase() === destinoKey)
      )
    : undefined;
  const destinoDisplay = destinoSelected
    ? getFilialDisplay(destinoOption, destinoSelected)
    : null;
  const destinoActiveFilial = destinoOption?.activeFilial || destinoOption?.codFilial || destinoSelected;

  const qtdProdutos = itens.length;
  const qtdItens = itens.reduce((s, i) => s + i.qtde, 0);
  const backHref = `/${companySlug}/romaneios`;

  const handleExportXlsx = useCallback(() => {
    const destinoPlanilha =
      isSaida
        ? (destinoDisplay || "").trim() || "—"
        : (filialDestino || "").trim() || "—";

    const metaRows: Array<Array<string | number>> = [
      ["Romaneio", romaneioId],
      ["Tipo", tipo],
      ["Filial origem", (filialOrigem || "").trim() || "—"],
      ["Filial destino", destinoPlanilha],
      ["Responsável", (responsavel || "").trim() || "—"],
      ["Data emissão", (dataEmissao || "").trim() || "—"],
      [],
    ];

    const headers: string[] = [
      "PRODUTO",
      "CÓD. BARRAS",
      "SUBGRUPO",
      "GRADE",
      "TAMANHOS",
      "DESCRIÇÃO",
      "COR",
      "DESTINO",
      "QTD ROMANEIO",
      "ESTOQUE ORIGEM",
      "ESTOQUE DESTINO",
      ...((isSaida || isTransito) ? ["QTD CONFIRMADA", "STATUS CONFIRMAÇÃO"] : []),
    ];

    const rows: Array<Array<string | number>> = itens.map((item) => {
      const destinoCell =
        isSaida
          ? destinoPlanilha
          : (item.destino && item.destino.trim()) || "—";

      const chave = `${item.produto}|${item.corProduto ?? ""}`;
      const qtdeConfirmada = confirmados.get(chave) ?? 0;
      const statusConfirmacao = confirmados.has(chave)
        ? qtdeConfirmada === item.qtde
          ? "CONFIRMADO"
          : "CONFIRMADO (DIVERGENTE)"
        : "NÃO CONFIRMADO";

      const base: Array<string | number> = [
        item.produto,
        item.codigoBarra ?? "—",
        item.subgrupo || "—",
        item.grade || "—",
        formatTamanhos(item.tamanhos) || "—",
        item.descProduto || "—",
        item.descCor || item.corProduto || "—",
        destinoCell,
        item.qtde,
        item.estoqueOrigem,
        item.estoqueDestino,
      ];

      if (isSaida || isTransito) {
        base.push(qtdeConfirmada, statusConfirmacao);
      }
      return base;
    });

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet(metaRows);
    XLSX.utils.sheet_add_aoa(ws, [headers, ...rows], { origin: -1 });

    // Larguras (aproximadas) para ficar legível
    (ws as XLSX.WorkSheet)["!cols"] = headers.map((h) => {
      if (h === "DESCRIÇÃO") return { wch: 38 };
      if (h === "DESTINO") return { wch: 26 };
      if (h === "CÓD. BARRAS") return { wch: 18 };
      if (h === "SUBGRUPO") return { wch: 16 };
      if (h === "STATUS CONFIRMAÇÃO") return { wch: 22 };
      return { wch: 14 };
    });

    XLSX.utils.book_append_sheet(wb, ws, "Itens");

    const today = new Date();
    const yyyymmdd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(
      today.getDate()
    ).padStart(2, "0")}`;
    const filename = [
      "romaneio",
      romaneioId,
      tipo,
      sanitizeFilenamePart(destinoPlanilha),
      yyyymmdd,
    ]
      .filter(Boolean)
      .join("_")
      .concat(".xlsx");

    XLSX.writeFile(wb, filename, { compression: true });
  }, [tipo, destinoDisplay, filialDestino, filialOrigem, responsavel, dataEmissao, romaneioId, itens, confirmados, isSaida, isTransito]);

  // Itens ainda não confirmados com qty > 0 (serão enviados no próximo "Confirmar Tudo").
  // Na aprovação da logística, o item em 0 também vai ("não chegou").
  const itensParaConfirmar = itens.filter((item) => {
    const chave = `${item.produto}|${item.corProduto ?? ""}`;
    return !confirmados.has(chave) && ((quantidades.get(chave) ?? item.qtde) > 0 || emAprovacao || apenasSinaliza);
  });

  // Resumo do que está na tela, para o modal de confirmação: bate com o romaneio?
  const resumoConferencia = (() => {
    let pecasRomaneio = 0;
    let pecasConferidas = 0;
    let itensDiferentes = 0;
    let itensZerados = 0;
    for (const item of itens) {
      const chave = `${item.produto}|${item.corProduto ?? ""}`;
      const q = quantidades.get(chave) ?? item.qtde;
      const porTam = isSaida && conferePorTamanho(item) ? quantidadesTam.get(chave) : undefined;
      const tamDiferente = porTam ? item.tamanhos!.some((t) => (porTam[t.ordinal] ?? 0) !== t.qtde) : false;
      pecasRomaneio += item.qtde;
      pecasConferidas += q;
      if (q !== item.qtde || tamDiferente) itensDiferentes += 1;
      if (q === 0) itensZerados += 1;
    }
    return { pecasRomaneio, pecasConferidas, itensDiferentes, itensZerados };
  })();
  /** Loja conferindo diferente do romaneio → entra como saiu e a diferença fica sinalizada. */
  const vaiSinalizar = apenasSinaliza && resumoConferencia.itensDiferentes > 0;

  const filtroItemNormalizado = normalizeSearchValue(filtroItem);
  const itensFiltrados = itens.filter((item) => {
    if (!filtroItemNormalizado) return true;

    const descricao = normalizeSearchValue(item.descProduto);
    const codigoBarras = normalizeSearchValue(item.codigoBarra);
    const codigoProduto = normalizeSearchValue(item.produto);

    return (
      descricao.includes(filtroItemNormalizado) ||
      codigoBarras.includes(filtroItemNormalizado) ||
      codigoProduto.includes(filtroItemNormalizado)
    );
  });

  const tableColSpan =
    8 +
    (isSaida && destinoSelected ? 1 : 0) +
    (isEntradaLike ? 1 : 0) +
    (isSaida || isTransito ? 1 : 0);

  // Regra compartilhada com a tela Defeitos (ver lib/utils/romaneio-agrupamento).
  const itensPlanejados = planejarItensAgrupados(itensFiltrados, companySlug);

  const todosConfirmados = itens.length > 0 && itens.every((item) =>
    confirmados.has(`${item.produto}|${item.corProduto ?? ""}`)
  );

  // A conferência é UMA só: depois da primeira confirmação, o que ficou pendente
  // é resolvido pela logística por ajuste — não existe segunda confirmação.
  const confirmacaoParcial =
    !todosConfirmados && itens.some((item) => confirmados.has(`${item.produto}|${item.corProduto ?? ""}`));

  const podeConfirmar =
    !!user &&
    !todosConfirmados &&
    !confirmacaoParcial &&
    !aguardandoLogistica &&
    itensParaConfirmar.length > 0 &&
    !confirmandoTudo &&
    !travaInventario &&
    (!isSaida || !!destinoSelected);

  async function handleDarSaidaTodos() {
    if (!darSaidaDestino || !user?.username) return;
    setDarSaidaExecutando(true);
    setDarSaidaErro(null);
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "x-auth-username": user.username,
      };
      const res = await fetch("/api/saidas-entradas-produtos/executar", {
        method: "POST",
        headers,
        body: JSON.stringify({
          tipoOperacao: "saida",
          companyKey: companySlug,
          filial: filialDestino,
          filialDestino: darSaidaDestino,
          // Peça P/M/G sai nos mesmos tamanhos em que entrou (tamanho obrigatório).
          itens: itens.flatMap((item) =>
            conferePorTamanho(item)
              ? item.tamanhos!
                  .filter((t) => t.qtde > 0)
                  .map((t) => ({ produto: item.produto, corProduto: item.corProduto, quantidade: t.qtde, tamanho: t.ordinal }))
              : [{ produto: item.produto, corProduto: item.corProduto, quantidade: item.qtde }]
          ),
          tipoRomaneio: "TRANSFERENCIA ENTRE LOJAS",
          responsavel: responsavelPadrao || "",
          observacao: `REENVIO DO ROMANEIO DE ENTRADA ${romaneioId} (${filialDestino})`,
          origemTela: "Romaneios (dar saida)",
        }),
      });
      const json = (await res.json()) as { success?: boolean; romaneio?: string; error?: string };
      if (!res.ok) throw new Error(json.error || "Erro ao executar saída");

      setDarSaidaSucesso(`Saída gerada! Romaneio: ${json.romaneio}`);
    } catch (err: unknown) {
      setDarSaidaErro(err instanceof Error ? err.message : "Erro ao executar saída");
    } finally {
      setDarSaidaExecutando(false);
    }
  }

  if (loading) {
    return (
      <div className={styles.wrapper}>
        <div className={styles.loading}>Carregando detalhes do romaneio...</div>
      </div>
    );
  }

  return (
    <div className={styles.wrapper}>
      <header className={styles.header}>
        <Link href={backHref} className={styles.backLink}>← Voltar</Link>

        <div className={styles.headerRow}>
          <div className={styles.headerLeft}>
            <h1 className={styles.title}>
              Romaneio #{romaneioId}
              {user?.role === "admin" && (
                <button
                  type="button"
                  className={styles.editRomaneioTitleBtn}
                  title="Editar número do romaneio"
                  onClick={() => abrirEditRomaneio(romaneioId)}
                >
                  <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                  </svg>
                </button>
              )}
            </h1>
            <p className={styles.meta}>{responsavel || "—"} • {dataEmissao || "—"}</p>
          </div>

          <div className={styles.headerActions}>
            <button
              type="button"
              className={styles.exportXlsxBtn}
              onClick={handleExportXlsx}
              disabled={itens.length === 0}
              title={itens.length === 0 ? "Sem itens para exportar" : "Exportar itens para Excel"}
            >
              Exportar XLSX
            </button>
            {user?.role === "admin" && !isTransito && (
              <button
                type="button"
                className={styles.excluirRomaneioBtn}
                onClick={() => setDeleteModalAberto(true)}
                title="Excluir romaneio"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M3 6h18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  <path d="M6 6l1 14a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M10 11v6M14 11v6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                </svg>
                Excluir
              </button>
            )}
          </div>
        </div>
      </header>

      {isSaida && canSetDestino && (
        <div className={styles.destinoSection}>
          <label htmlFor="destino-romaneio-detalhe" className={styles.destinoLabel}>
            Filial destino
          </label>
          <select
            id="destino-romaneio-detalhe"
            className={styles.destinoSelect}
            value={destinoSelected}
            onChange={(e) => handleDestinoChange(e.target.value)}
            disabled={loadingDestino || modoBipagem}
          >
            <option value="">Nenhum destino definido</option>
            {destinoSelected && !filiais.some((f) =>
              f.codFilial.trim().toUpperCase() === destinoKey ||
              (f.activeFilial || "").trim().toUpperCase() === destinoKey ||
              (f.aliases ?? []).some((alias) => alias.trim().toUpperCase() === destinoKey)
            ) && (
              <option key={destinoSelected} value={destinoSelected}>
                {destinoSelected}
              </option>
            )}
            {filiais.map((f) => (
              <option key={f.codFilial} value={f.codFilial}>
                {getFilialOptionLabel(f)}
              </option>
            ))}
          </select>
          {destinoDisplay && destinoActiveFilial && (
            <div className={styles.destinoMeta}>
              {destinoDisplay}
              {destinoDisplay.toUpperCase() !== destinoActiveFilial.toUpperCase() && (
                <span>({destinoActiveFilial})</span>
              )}
            </div>
          )}
        </div>
      )}

      {isSaida && !canSetDestino && destinoDisplay && (
        <p className={styles.destinoReadOnly}>Destino: {destinoDisplay}</p>
      )}

      {isTransito && (
        <>
          <p className={styles.destinoReadOnly}>Origem: {filialOrigem || "—"}</p>
          <p className={styles.destinoReadOnly}>Destino: {filialDestino || "—"}</p>
        </>
      )}

      {travaInventario && (
        <div className={styles.travaInventarioBanner}>
          <strong>🔒 Somente consulta</strong>
          <span>{travaInventario.mensagem}</span>
        </div>
      )}

      {(isSaida || isTransito) && confirmacaoParcial && !travaInventario && (
        <div className={styles.travaInventarioBanner}>
          <strong>Parcialmente confirmado</strong>
          <span>
            {itens.filter((i) => confirmados.has(`${i.produto}|${i.corProduto ?? ""}`)).length} de {itens.length} itens
            confirmados. Os pendentes não são mais confirmados por aqui — a logística resolve por ajuste.
          </span>
        </div>
      )}

      {revisaoPendente && !travaInventario && revisao && (
        <div className={styles.revisaoBanner}>
          <div className={styles.revisaoBannerTexto}>
            <strong>⏳ Aguardando logística</strong>
            {aguardandoLogistica ? (
              <span>
                Conferência parcial enviada por {revisao.enviadoPor}
                {revisao.enviadoEm ? ` em ${formatarDataHora(revisao.enviadoEm)}` : ""}:{" "}
                {revisao.pecasConferidas} de {revisao.pecasEnviadas} peças. Nada entrou no estoque ainda — a
                logística revisa e aprova a entrada.
              </span>
            ) : (
              <span>
                A loja conferiu {revisao.pecasConferidas} de {revisao.pecasEnviadas} peças (por {revisao.enviadoPor}
                {revisao.enviadoEm ? ` em ${formatarDataHora(revisao.enviadoEm)}` : ""}). As quantidades abaixo
                já vêm com o que a loja conferiu — corrija o que for preciso e clique em <b>Aprovar e confirmar</b>:
                sai uma entrada só. Item em 0 = não chegou e volta para a origem.
              </span>
            )}
          </div>
          {user && !isReadOnlyRole(user.role) && (
            <button
              type="button"
              className={styles.revisaoCancelarBtn}
              onClick={handleCancelarRevisao}
              disabled={cancelandoRevisao || confirmandoTudo}
              title={
                aguardandoLogistica
                  ? "Desiste do envio e libera a conferência de novo"
                  : "Devolve para a loja conferir de novo"
              }
            >
              {cancelandoRevisao
                ? "Cancelando…"
                : aguardandoLogistica
                  ? "Cancelar envio e conferir de novo"
                  : "Descartar e pedir nova conferência"}
            </button>
          )}
        </div>
      )}

      {sinalizacaoPendente && (
        <div className={styles.erroConfirmacao}>
          <strong>⚠ A divergência que você contou ainda NÃO chegou à logística.</strong>{" "}
          A confirmação do romaneio não depende disso — mas a sinalização precisa ser reenviada. Ela está guardada
          neste aparelho.{sinalizacaoPendente.erro ? ` (${sinalizacaoPendente.erro})` : ""}{" "}
          <button
            type="button"
            className={styles.revisaoCancelarBtn}
            onClick={() => void handleReenviarSinalizacao()}
            disabled={reenviandoSinalizacao}
          >
            {reenviandoSinalizacao ? "Reenviando…" : "Reenviar sinalização"}
          </button>
        </div>
      )}

      {sinalizacao && (
        <div className={styles.revisaoBanner}>
          <div className={styles.revisaoBannerTexto}>
            <strong>
              {sinalizacao.status === "sinalizada"
                ? "⚠ Divergência sinalizada pela loja"
                : sinalizacao.status === "procede"
                  ? "✓ Divergência verificada — procede"
                  : "✓ Divergência verificada — não procede"}
            </strong>
            <span>
              {sinalizacao.enviadoPor}
              {sinalizacao.enviadoEm ? ` em ${formatarDataHora(sinalizacao.enviadoEm)}` : ""} contou{" "}
              {sinalizacao.pecasConferidas} de {sinalizacao.pecasEnviadas} peças. O romaneio entrou como saiu — a
              loja não altera o estoque.
            </span>
            {sinalizacao.status !== "sinalizada" && (
              <span>
                Verificado por {sinalizacao.resolvidoPor || "—"}
                {sinalizacao.resolvidoEm ? ` em ${formatarDataHora(sinalizacao.resolvidoEm)}` : ""}
                {sinalizacao.resolucaoObs ? `: ${sinalizacao.resolucaoObs}` : ""}
              </span>
            )}
            {sinalizacao.status === "sinalizada" && podeRevisar && (
              <>
                <span>
                  Verifique com as lojas envolvidas. Se proceder, o acerto de estoque é feito pelas ferramentas de
                  sempre (ajuste / romaneio) — marcar aqui não move estoque.
                </span>
                <input
                  type="text"
                  className={styles.sinalizacaoObs}
                  placeholder="Observação (o que foi verificado)"
                  value={obsSinalizacao}
                  maxLength={1000}
                  onChange={(e) => setObsSinalizacao(e.target.value)}
                  disabled={resolvendoSinalizacao}
                />
              </>
            )}
          </div>
          {sinalizacao.status === "sinalizada" && podeRevisar && user && !isReadOnlyRole(user.role) && (
            <div className={styles.sinalizacaoAcoes}>
              <button
                type="button"
                className={styles.revisaoCancelarBtn}
                onClick={() => void handleResolverSinalizacao("procede")}
                disabled={resolvendoSinalizacao}
              >
                Procede
              </button>
              <button
                type="button"
                className={styles.revisaoCancelarBtn}
                onClick={() => void handleResolverSinalizacao("nao_procede")}
                disabled={resolvendoSinalizacao}
              >
                Não procede
              </button>
            </div>
          )}
        </div>
      )}

      {revisaoMsg && !emAprovacao && (
        <div className={styles.romaneioGeradoBanner}>
          <span>{revisaoMsg}</span>
          <button
            type="button"
            className={styles.fecharBannerBtn}
            onClick={() => setRevisaoMsg(null)}
            title="Fechar"
          >
            ✕
          </button>
        </div>
      )}

      {erroConfirmacao && (
        <div className={styles.erroConfirmacao}>{erroConfirmacao}</div>
      )}

      {liberacaoTransitoMsg && (
        <div className={styles.romaneioGeradoBanner}>
          <span>{liberacaoTransitoMsg}</span>
          <button
            type="button"
            className={styles.fecharBannerBtn}
            onClick={() => setLiberacaoTransitoMsg(null)}
            title="Fechar"
          >
            ✕
          </button>
        </div>
      )}

      <div className={styles.cards}>
        <div className={styles.summaryCard}>
          <span className={styles.summaryIcon}>📦</span>
          <div>
            <span className={styles.summaryValue}>Produtos</span>
            <span className={styles.summaryNumber}>{qtdProdutos}</span>
          </div>
        </div>
        <div className={styles.summaryCard}>
          <span className={styles.summaryIcon}>📦</span>
          <div>
            <span className={styles.summaryValue}>Itens</span>
            <span className={styles.summaryNumber}>{qtdItens}</span>
          </div>
        </div>
      </div>

      {/* Barra de ações */}
      {user && (
        <div className={styles.confirmarTudoBar}>
          {(isSaida || isTransito) && !todosConfirmados && !confirmacaoParcial && !travaInventario && !modoBipagem &&
            !revisaoPendente && !isReadOnlyRole(user.role) && (!isSaida || !!destinoSelected) && (
            <button
              type="button"
              className={styles.bipagemBtn}
              onClick={() => { setErroConfirmacao(null); setModoBipagem(true); }}
              disabled={confirmandoTudo}
              title="Bipar as peças que chegaram e confirmar no fim"
            >
              Conferir por bipagem
            </button>
          )}
          {(isSaida || isTransito) && !todosConfirmados && !confirmacaoParcial && !travaInventario && !modoBipagem &&
            !aguardandoLogistica && (
            <button
              type="button"
              className={`${styles.confirmarTudoBtn} ${isTransito ? styles.confirmarTudoBtnTransit : ""}`}
              onClick={() => setConfirmarTudoModalAberto(true)}
              disabled={!podeConfirmar}
            >
              {confirmandoTudo
                ? "Confirmando…"
                : `${emAprovacao ? "Aprovar e confirmar" : vaiSinalizar ? "Confirmar e sinalizar divergência" : "Confirmar Tudo"} (${itensParaConfirmar.length} produto${itensParaConfirmar.length !== 1 ? "s" : ""})`}
            </button>
          )}
          {isEntrada && itens.length > 0 && (
            <button
              type="button"
              className={styles.darSaidaTodosBtn}
              onClick={() => {
                setDarSaidaErro(null);
                setDarSaidaSucesso(null);
                setDarSaidaDestino("");
                setDarSaidaModalAberto(true);
              }}
            >
              Dar Saída Todos
            </button>
          )}
        </div>
      )}

      {modoBipagem && user && (
        <RomaneioBipagemPanel
          companySlug={companySlug}
          romaneioId={romaneioId}
          filialDestino={isSaida ? destinoSelected : filialDestino}
          username={user.username}
          itens={itens}
          confirmados={confirmados}
          conferePorTamanho={isSaida}
          apenasSinaliza={apenasSinaliza}
          confirmando={confirmandoTudo}
          onConfirmar={handleConfirmarTudo}
          onSair={() => setModoBipagem(false)}
        />
      )}

      {/* Banner: romaneio de entrada gerado após Confirmar Tudo */}
      {!modoBipagem && (
      <div className={styles.buscaSection}>
        <label htmlFor="busca-item-romaneio" className={styles.buscaLabel}>
          Buscar item
        </label>
        <div className={styles.buscaRow}>
          <input
            id="busca-item-romaneio"
            type="text"
            className={styles.buscaInput}
            value={filtroItem}
            onChange={(e) => setFiltroItem(e.target.value)}
            placeholder="Digite o nome, código do produto ou código de barras"
          />
          {filtroItem && (
            <button
              type="button"
              className={styles.buscaClearBtn}
              onClick={() => setFiltroItem("")}
            >
              Limpar
            </button>
          )}
        </div>
      </div>
      )}

      {romaneioGerado && (
        <div className={styles.romaneioGeradoBanner}>
          <span>
            Entrada registrada — Romaneio: <strong>{romaneioGerado}</strong>
          </span>
          {user?.role === "admin" && (
            <button
              type="button"
              className={styles.editRomaneioBtn}
              onClick={() => abrirEditRomaneio(romaneioGerado!)}
            >
              Editar nº
            </button>
          )}
          <button
            type="button"
            className={styles.fecharBannerBtn}
            onClick={() => setRomaneioGerado(null)}
            title="Fechar"
          >
            ✕
          </button>
        </div>
      )}

      {devolucoesOrigem.length > 0 && (
        <div className={styles.romaneioGeradoBanner}>
          <span>
            {devolucoesOrigem.map((texto, i) => (
              <span key={i} style={{ display: "block" }}>
                {texto}
              </span>
            ))}
          </span>
          <button
            type="button"
            className={styles.fecharBannerBtn}
            onClick={() => setDevolucoesOrigem([])}
            title="Fechar"
          >
            ✕
          </button>
        </div>
      )}

      {/* Modal — Editar número do romaneio gerado */}
      {editRomaneioModal && (
        <div
          className={styles.modalOverlay}
          onClick={() => { if (!editRomaneioSaving) setEditRomaneioModal(false); }}
        >
          <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
            <h2 className={styles.modalTitle}>Editar Romaneio</h2>
            <p className={styles.modalOrigem}>
              Romaneio atual: <strong>{editRomaneioAlvo}</strong>
            </p>
            <div className={styles.modalField}>
              <label className={styles.modalLabel}>Número (6 dígitos)</label>
              <input
                type="text"
                className={styles.modalInput}
                value={editRomaneioValor}
                maxLength={6}
                onChange={(e) => setEditRomaneioValor(e.target.value.replace(/\D/g, ""))}
                disabled={editRomaneioSaving || !!editRomaneioSucesso}
                placeholder="000000"
              />
            </div>
            <div className={styles.modalField}>
              <label className={styles.modalLabel}>Responsável</label>
              <input
                type="text"
                className={styles.modalInput}
                value={editRomaneioResponsavel}
                onChange={(e) => setEditRomaneioResponsavel(e.target.value.toUpperCase())}
                disabled={editRomaneioSaving || !!editRomaneioSucesso}
                placeholder="LOGISTICA"
              />
            </div>
            {editRomaneioErro && <p className={styles.modalErro}>{editRomaneioErro}</p>}
            {editRomaneioSucesso && <p className={styles.modalSucesso}>{editRomaneioSucesso}</p>}
            <div className={styles.modalActions}>
              {!editRomaneioSucesso ? (
                <>
                  <button
                    type="button"
                    className={styles.modalBtnCancelar}
                    onClick={() => setEditRomaneioModal(false)}
                    disabled={editRomaneioSaving}
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    className={styles.modalBtnConfirmar}
                    onClick={handleEditRomaneio}
                    disabled={editRomaneioSaving || editRomaneioValor.trim().length < 1}
                  >
                    {editRomaneioSaving ? "Salvando..." : "Salvar"}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={styles.modalBtnCancelar}
                  onClick={() => setEditRomaneioModal(false)}
                >
                  Fechar
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Modal confirmação extra — Confirmar Tudo */}
      {confirmarTudoModalAberto && (
        <div
          className={styles.modalOverlay}
          onClick={() => { if (!confirmandoTudo) setConfirmarTudoModalAberto(false); }}
        >
          <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
            <h2 className={styles.modalTitle}>
              {emAprovacao ? "Aprovar conferência" : vaiSinalizar ? "Confirmar e sinalizar divergência" : "Confirmar Tudo"}
            </h2>
            {emAprovacao ? (
              <p className={styles.modalOrigem}>
                Lançar a entrada com <strong>{resumoConferencia.pecasConferidas}</strong> de{" "}
                {resumoConferencia.pecasRomaneio} peças?
                {resumoConferencia.pecasConferidas < resumoConferencia.pecasRomaneio &&
                  " As peças a menos (incluindo os itens em 0) ficam como não recebidas e voltam para a loja de origem."}
              </p>
            ) : vaiSinalizar ? (
              <p className={styles.modalOrigem}>
                A sua contagem não bate com o romaneio: <strong>{resumoConferencia.pecasConferidas}</strong> de{" "}
                {resumoConferencia.pecasRomaneio} peças ({resumoConferencia.itensDiferentes} item(ns) diferente(s)).
                O romaneio <strong>entra como saiu</strong> ({resumoConferencia.pecasRomaneio} peças) e a divergência fica{" "}
                <strong>sinalizada para a logística</strong> verificar com as lojas. A loja não altera o estoque.
              </p>
            ) : (
              <p className={styles.modalOrigem}>
                Tem certeza que deseja confirmar todos os{" "}
                <strong>{itensParaConfirmar.length} produto{itensParaConfirmar.length !== 1 ? "s" : ""}</strong>?
              </p>
            )}
            <div className={styles.modalActions}>
              <button
                type="button"
                className={styles.modalBtnCancelar}
                onClick={() => setConfirmarTudoModalAberto(false)}
                disabled={confirmandoTudo}
              >
                Cancelar
              </button>
              <button
                type="button"
                className={styles.modalBtnConfirmar}
                disabled={confirmandoTudo}
                onClick={() => {
                  setConfirmarTudoModalAberto(false);
                  handleConfirmarTudo();
                }}
              >
                {confirmandoTudo
                  ? "Confirmando…"
                  : emAprovacao
                    ? "Aprovar e confirmar"
                    : vaiSinalizar
                      ? "Confirmar e sinalizar"
                      : "Confirmar"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Dar Saída Todos */}
      {darSaidaModalAberto && (
        <div
          className={styles.modalOverlay}
          onClick={() => { if (!darSaidaExecutando) setDarSaidaModalAberto(false); }}
        >
          <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
            <h2 className={styles.modalTitle}>Dar Saída — Romaneio #{romaneioId}</h2>
            <p className={styles.modalOrigem}>
              Origem: <strong>{filialDestino}</strong>
            </p>

            <div className={styles.modalField}>
              <label className={styles.modalLabel}>Destino</label>
              <select
                className={styles.modalSelect}
                value={darSaidaDestino}
                onChange={(e) => setDarSaidaDestino(e.target.value)}
                disabled={darSaidaExecutando || !!darSaidaSucesso}
              >
                <option value="">Selecione o destino...</option>
                {filiais
                  .filter((f) => f.codFilial !== filialDestino && f.filial !== filialDestino)
                  .map((f) => (
                    <option key={f.codFilial} value={f.codFilial}>
                      {getFilialOptionLabel(f)}
                    </option>
                  ))}
              </select>
            </div>

            <div className={styles.modalItensResumo}>
              {itens.length} produto(s) • {itens.reduce((s, i) => s + i.qtde, 0)} unidades no total
            </div>

            {darSaidaErro && <p className={styles.modalErro}>{darSaidaErro}</p>}
            {darSaidaSucesso && <p className={styles.modalSucesso}>{darSaidaSucesso}</p>}

            <div className={styles.modalActions}>
              {!darSaidaSucesso ? (
                <>
                  <button
                    type="button"
                    className={styles.modalBtnCancelar}
                    onClick={() => setDarSaidaModalAberto(false)}
                    disabled={darSaidaExecutando}
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    className={styles.modalBtnConfirmar}
                    onClick={handleDarSaidaTodos}
                    disabled={!darSaidaDestino || darSaidaExecutando}
                  >
                    {darSaidaExecutando ? "Executando..." : "Confirmar Saída"}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={styles.modalBtnCancelar}
                  onClick={() => setDarSaidaModalAberto(false)}
                >
                  Fechar
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Modal excluir romaneio (admin, saída/entrada) */}
      {deleteModalAberto && (isSaida || isEntrada) && (
        <RomaneioDeleteModal
          tipo={isSaida ? "saida" : "entrada"}
          romaneio={romaneioId}
          filial={isSaida ? filialOrigem : filialDestino}
          onClose={() => setDeleteModalAberto(false)}
          onDeleted={() => {
            setDeleteModalAberto(false);
            router.push(backHref);
          }}
        />
      )}

      {/* Modal editar quantidade do romaneio (admin) */}
      {editQtdModal && (() => {
        const { item, novaQtd } = editQtdModal;
        const diff = novaQtd - item.qtde;
        const estoqueAfetadoAtual = isSaida ? item.estoqueOrigem : item.estoqueDestino;
        const estoqueAfetadoNovo = isSaida ? estoqueAfetadoAtual - diff : estoqueAfetadoAtual + diff;
        const filialAfetada = isSaida
          ? (item.filialOrigem || filialOrigem)
          : (item.filialDestino || filialDestino);
        const labelEstoque = isSaida ? "Estoque origem" : "Estoque destino";
        const semAlteracao = novaQtd === item.qtde;
        return (
          <div
            className={styles.modalOverlay}
            onClick={() => { if (!editQtdSaving) setEditQtdModal(null); }}
          >
            <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
              <h2 className={styles.modalTitle}>Editar Quantidade — Romaneio #{romaneioId}</h2>
              <p className={styles.modalOrigem}>
                {item.descProduto} ({item.produto}){item.descCor ? ` — ${item.descCor}` : ""}
              </p>

              <div className={styles.modalField}>
                <label className={styles.modalLabel}>Nova quantidade</label>
                <div className={styles.qtdeInputRow}>
                  <button
                    type="button"
                    className={styles.qtdeSpinBtn}
                    onClick={() => setEditQtdModal((m) => m && { ...m, novaQtd: Math.max(0, m.novaQtd - 1) })}
                    disabled={editQtdSaving}
                  >−</button>
                  <input
                    type="number"
                    min={0}
                    className={styles.qtdeInput}
                    value={novaQtd}
                    onChange={(e) => setEditQtdModal((m) => m && { ...m, novaQtd: Math.max(0, parseInt(e.target.value, 10) || 0) })}
                    disabled={editQtdSaving}
                  />
                  <button
                    type="button"
                    className={styles.qtdeSpinBtn}
                    onClick={() => setEditQtdModal((m) => m && { ...m, novaQtd: m.novaQtd + 1 })}
                    disabled={editQtdSaving}
                  >+</button>
                </div>
              </div>

              {!semAlteracao && (
                <div className={styles.editQtdPreview}>
                  <p className={styles.editQtdPreviewTitle}>Impacto da alteração</p>
                  <div className={styles.editQtdPreviewRow}>
                    <span className={styles.editQtdPreviewLabel}>Romaneio</span>
                    <span className={styles.editQtdPreviewVal}>
                      {item.qtde} <span className={styles.editQtdArrow}>→</span> <strong>{novaQtd}</strong>
                    </span>
                  </div>
                  <div className={styles.editQtdPreviewRow}>
                    <span className={styles.editQtdPreviewLabel}>{labelEstoque} ({filialAfetada})</span>
                    <span className={styles.editQtdPreviewVal}>
                      {estoqueAfetadoAtual} <span className={styles.editQtdArrow}>→</span>{" "}
                      <strong className={estoqueAfetadoNovo > estoqueAfetadoAtual ? styles.estoqueUp : styles.estoqueDown}>
                        {estoqueAfetadoNovo}
                      </strong>
                    </span>
                  </div>
                </div>
              )}

              {editQtdErro && <p className={styles.modalErro}>{editQtdErro}</p>}

              <div className={styles.modalActions}>
                <button
                  type="button"
                  className={styles.modalBtnCancelar}
                  onClick={() => setEditQtdModal(null)}
                  disabled={editQtdSaving}
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  className={styles.modalBtnConfirmar}
                  onClick={handleEditQtdSalvar}
                  disabled={editQtdSaving || semAlteracao}
                >
                  {editQtdSaving ? "Salvando..." : "Confirmar Alteração"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {!modoBipagem && itensPlanejados.length > 0 && (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
          <thead>
            <tr>
              <th>PRODUTO</th>
              <th>CÓD. BARRAS</th>
              <th>SUBGRUPO</th>
              <th>GRADE</th>
              <th>DESCRIÇÃO</th>
              <th>COR</th>
              <th>DESTINO</th>
              <th>QTD ROMANEIO</th>
              {isSaida && destinoSelected && <th>ESTOQUE ({destinoDisplay})</th>}
              {isEntradaLike && <th>ESTOQUE ({itens[0]?.filialDestino || filialDestino})</th>}
              {(isSaida || isTransito) && <th>{isTransito ? "LIBERAR TRÂNSITO" : "CONFIRMAR ENTRADA"}</th>}
            </tr>
          </thead>
          <tbody>
            {itensPlanejados.map((entry, idx) => {
              if (entry.kind === "banner") {
                return (
                  <tr key={`banner-${entry.label}-${idx}`} className={styles.groupBannerRow}>
                    <td colSpan={tableColSpan} className={styles.groupBannerCell}>
                      {entry.label}
                    </td>
                  </tr>
                );
              }

              const item = entry.item;
              const destinoCell =
                isSaida
                  ? destinoDisplay || "—"
                  : (item.destino && item.destino.trim()) || "—";

              const chave = `${item.produto}|${item.corProduto ?? ""}`;
              const isConfirmado = confirmados.has(chave);
              const qtdeConfirmada = confirmados.get(chave) ?? 0;
              const isZerando = confirmandoKey === chave;
              const qtdeAtual = quantidades.get(chave) ?? item.qtde;
              const temDivergencia = isConfirmado && qtdeConfirmada !== item.qtde;
              const temDivergenciaInput = qtdeAtual !== item.qtde;
              // O que a loja conferiu (conferência parcial aguardando a logística).
              const qtdeLoja = revisaoPendente
                ? revisao?.itens.find((it) => `${it.produto}|${it.corProduto ?? ""}` === chave)?.qtdeConferida
                : undefined;
              // Divergência sinalizada pela loja neste item (a entrada foi como saiu).
              const itemSinalizado = sinalizacao?.itens.find(
                (it) => `${it.produto}|${it.corProduto ?? ""}` === chave
              );
              const lojaContouDiferente =
                !!itemSinalizado &&
                (itemSinalizado.qtdeConferida !== itemSinalizado.qtdeEnviada ||
                  (!!itemSinalizado.tamanhos &&
                    (item.tamanhos ?? []).some((t) => (itemSinalizado.tamanhos?.[t.ordinal] ?? 0) !== t.qtde)));
              const avisoZero = emAprovacao
                ? "⚠ Não chegou — volta para a origem"
                : apenasSinaliza
                  ? "⚠ Não chegou — entra assim mesmo e fica sinalizado"
                  : "⚠ Item será ignorado";

              return (
                <tr
                  key={`${item.produto}-${item.corProduto ?? ""}-${idx}`}
                  className={isConfirmado ? styles.rowConfirmada : ""}
                >
                  <td>{item.produto}</td>
                  <td>{item.codigoBarra ?? "—"}</td>
                  <td>{item.subgrupo || "—"}</td>
                  <td>
                    {item.grade || "—"}
                    {item.tamanhos && item.tamanhos.length > 0 && (
                      <div className={styles.tamanhosList} title="Quantidade enviada por tamanho">
                        {item.tamanhos.map((t) => (
                          <span
                            key={t.label}
                            className={`${styles.tamanhoChip} ${t.qtde === 0 ? styles.tamanhoChipZero : ""}`}
                          >
                            {t.label} <strong>{t.qtde}</strong>
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                  <td>{item.descProduto || "—"}</td>
                  <td>{item.descCor || item.corProduto || "—"}</td>
                  <td>
                    <span className={styles.destinoTag}>{destinoCell}</span>
                  </td>

                  {/* QTD do romaneio original */}
                  <td>
                    <div className={styles.qtdCell}>
                      <span className={styles.qtdValue}>{item.qtde}</span>
                      {!isTransito && !travaInventario && (user?.role === "admin" || user?.role === "logistica") && (
                        <button
                          type="button"
                          className={styles.editQtdBtn}
                          title="Editar quantidade do romaneio"
                          onClick={() => { setEditQtdErro(null); setEditQtdModal({ item, novaQtd: item.qtde }); }}
                        >
                          <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                          </svg>
                        </button>
                      )}
                    </div>
                  </td>

                  {/* Estoque da filial destino (saídas — só quando destino definido) */}
                  {isSaida && destinoSelected && (
                    <td>
                      <span className={item.estoqueDestino === 0 ? styles.estoqueZero : styles.estoqueValor}>
                        {item.estoqueDestino}
                      </span>
                    </td>
                  )}

                  {/* Estoque da filial de entrada (entradas) */}
                  {isEntradaLike && (
                    <td>
                      <span className={item.estoqueDestino === 0 ? styles.estoqueZero : styles.estoqueValor}>
                        {item.estoqueDestino}
                      </span>
                    </td>
                  )}

                  {/* Coluna de confirmação — apenas saídas */}
                  {(isSaida || isTransito) && (
                    <td className={styles.recebidoCell}>
                      {isZerando || confirmandoTudo ? (
                        <span className={styles.loadingDots}>...</span>
                      ) : isConfirmado ? (
                        <div className={styles.confirmadoWrap}>
                          <span className={temDivergencia ? styles.confirmadoBadgeDivergente : styles.confirmadoBadge}>
                            ✓ {qtdeConfirmada} confirmado{qtdeConfirmada !== 1 ? "s" : ""}
                          </span>
                          {temDivergencia && (
                            <span className={styles.originalBadge}>
                              {qtdeConfirmada < item.qtde
                                ? `▼ faltou ${item.qtde - qtdeConfirmada}`
                                : `▲ excesso ${qtdeConfirmada - item.qtde}`}
                            </span>
                          )}
                          {lojaContouDiferente && itemSinalizado && (
                            <span
                              className={styles.revisaoLojaHint}
                              title="Divergência sinalizada pela loja — a entrada foi como saiu"
                            >
                              ⚠ loja contou {itemSinalizado.qtdeConferida}
                              {itemSinalizado.qtdeConferida === itemSinalizado.qtdeEnviada ? " (outro tamanho)" : ""}
                            </span>
                          )}
                          {user?.role === "admin" && !travaInventario && (
                            <button
                              type="button"
                              className={styles.desfazerBtn}
                              onClick={() => handleDesconfirmar(item.produto, item.corProduto)}
                            >
                              Zerar
                            </button>
                          )}
                        </div>
                      ) : travaInventario ? (
                        <span className={styles.travaInventarioCell}>🔒 não confirmado</span>
                      ) : confirmacaoParcial ? (
                        <span className={styles.travaInventarioCell} title="Resolvido pela logística por ajuste">
                          ⏳ pendente — ajuste
                        </span>
                      ) : aguardandoLogistica ? (
                        <span className={styles.travaInventarioCell} title="A logística revisa e aprova a entrada">
                          ⏳ com a logística · loja: {qtdeLoja ?? 0}
                        </span>
                      ) : isSaida && conferePorTamanho(item) ? (
                        /* Peça P/M/G: informa o que chegou em CADA tamanho — só os
                           tamanhos que saíram, e nunca acima do enviado neles
                           (tamanho trocado / peça a mais é a logística que ajusta). */
                        <div className={styles.qtdeInputWrap}>
                          {item.tamanhos!.filter((t) => t.qtde > 0).map((t) => {
                            const porTam = quantidadesTam.get(chave) ?? {};
                            const valor = Math.min(porTam[t.ordinal] ?? t.qtde, t.qtde);
                            return (
                              <div key={t.ordinal} className={styles.qtdeTamRow}>
                                <span className={styles.qtdeTamLabel} title={`Enviado: ${t.qtde}`}>
                                  {t.label}
                                </span>
                                <button
                                  type="button"
                                  className={styles.qtdeSpinBtn}
                                  onClick={() => updateQuantidadeTam(chave, t.ordinal, valor - 1)}
                                >−</button>
                                <input
                                  type="number"
                                  min={0}
                                  max={t.qtde}
                                  className={styles.qtdeInput}
                                  value={valor}
                                  onChange={(e) =>
                                    updateQuantidadeTam(chave, t.ordinal, Math.min(t.qtde, parseInt(e.target.value, 10) || 0))
                                  }
                                />
                                <button
                                  type="button"
                                  className={styles.qtdeSpinBtn}
                                  disabled={valor >= t.qtde}
                                  title={valor >= t.qtde ? "Não dá para confirmar acima do romaneio" : undefined}
                                  onClick={() => updateQuantidadeTam(chave, t.ordinal, Math.min(t.qtde, valor + 1))}
                                >+</button>
                              </div>
                            );
                          })}
                          {temDivergenciaInput && qtdeAtual > 0 && qtdeAtual < item.qtde && (
                            <div className={styles.divergenciaAviso}>
                              ⚠ Faltam {item.qtde - qtdeAtual} un. (romaneio: {item.qtde})
                            </div>
                          )}
                          {qtdeAtual === 0 && (
                            <div className={styles.divergenciaAviso}>{avisoZero}</div>
                          )}
                          {emAprovacao && qtdeLoja !== undefined && (
                            <div className={styles.revisaoLojaHint}>loja conferiu: {qtdeLoja}</div>
                          )}
                        </div>
                      ) : (
                        <div className={styles.qtdeInputWrap}>
                          <div className={styles.qtdeInputRow}>
                            <button
                              type="button"
                              className={styles.qtdeSpinBtn}
                              onClick={() => updateQuantidade(chave, qtdeAtual - 1)}
                            >−</button>
                            <input
                              type="number"
                              min={0}
                              max={item.qtde}
                              className={styles.qtdeInput}
                              value={qtdeAtual}
                              onChange={(e) => updateQuantidade(chave, Math.min(item.qtde, parseInt(e.target.value, 10) || 0))}
                            />
                            <button
                              type="button"
                              className={styles.qtdeSpinBtn}
                              disabled={qtdeAtual >= item.qtde}
                              title={qtdeAtual >= item.qtde ? "Não dá para confirmar acima do romaneio" : undefined}
                              onClick={() => updateQuantidade(chave, Math.min(item.qtde, qtdeAtual + 1))}
                            >+</button>
                          </div>
                          {temDivergenciaInput && qtdeAtual > 0 && qtdeAtual < item.qtde && (
                            <div className={styles.divergenciaAviso}>
                              ⚠ Faltam {item.qtde - qtdeAtual} un. (romaneio: {item.qtde})
                            </div>
                          )}
                          {qtdeAtual === 0 && (
                            <div className={styles.divergenciaAviso}>{avisoZero}</div>
                          )}
                          {emAprovacao && qtdeLoja !== undefined && (
                            <div className={styles.revisaoLojaHint}>loja conferiu: {qtdeLoja}</div>
                          )}
                        </div>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
          </table>
        </div>
      )}

      {itens.length === 0 && (
        <div className={styles.emptyState}>
          Nenhum item encontrado neste romaneio.
        </div>
      )}
      {!modoBipagem && itens.length > 0 && itensPlanejados.length === 0 && (
        <div className={styles.emptyState}>
          Nenhum item encontrado para o filtro informado.
        </div>
      )}
    </div>
  );
}
