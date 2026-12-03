"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import * as XLSX from "xlsx";

import {
  aggregateVendasPorFilialByDisplayLabel,
  compareFilialDisplayOrder,
  getFilialLabelForDisplay,
  resolveCompany,
  type CompanyKey,
} from "@/lib/config/company";
import type { CompraSalva, CompraSalvaItemRow } from "@/lib/types/compra-salva";
import {
  comParteAtacado,
  DESTINO_ATACADO_LABEL,
  partesDestinoCompraFinal,
  reservaAtacado,
  textoPartesDestino,
  type DestinoCompraFinalParte,
} from "@/lib/utils/compra-final-destino";
import {
  distribuicaoManualPorTamanho,
  distribuirPorTamanho,
  LOJAS_FASHION,
  type DistribuicaoPorTamanho,
} from "@/lib/utils/compra-destino-tamanho";
import type { TamanhoGrade } from "@/lib/utils/grade-tamanhos";
import { filialLabelCurta } from "@/lib/utils/filial-label-curta";
import {
  calcNecessidadeMinimaQty,
  calcTotalPerFilialQty,
  combineBaseSuggestionWithNecessidadeMinima,
} from "@/lib/utils/necessidade-minima";
import {
  calcQtdSugestaoPOInfo,
  getLimiteDiasReposicao as getSharedLimiteDiasReposicao,
  getReposicaoBaseType as getSharedReposicaoBaseType,
  getReposicaoCompraView as getSharedReposicaoCompraView,
  getSuggestedQtyValue as getSharedSuggestedQtyValue,
  type SuggestionPOData,
  type SuggestionRuleInput,
} from "@/lib/utils/suggestion-rules";
import { getMappedColorDescription } from "@/lib/utils/colorMapping";
import { fetchControleEstoqueItemMetricasClient } from "@/lib/client/controle-estoque-metricas";
import { buildControleEstoqueItemKey } from "@/lib/utils/controle-estoque-metricas";
import {
  buildCompraTransitoIndex,
  fetchComprasTransitoClient,
  getCompraTransitoEntries,
  type CompraTransitoIndex,
} from "@/lib/client/compras-transito";
import { applyTransitToSuggestion } from "@/lib/utils/compra-transito-analytics";
import { calcCompraIdealFromResumo, type CompraIdealResult } from "@/lib/utils/compra-ideal";
import CompraIdealCell from "@/components/shared/CompraIdealCell";
import { useCatracaDataCompra, type CatracaFreeze } from "@/lib/client/use-catraca-data-compra";
import { useAuth } from "@/components/auth/AuthContext";
import { canSeeCusto } from "@/lib/auth/permissions";
import {
  avaliarMinimoFabrica,
  MINIMO_FABRICA_CHINA_METROS,
  temRegrasMetragem,
  type MetragemProduto,
  type MinimoFabricaStatus,
  type OrigemProducao,
} from "@/lib/config/metragem-produto";

import styles from "./ListaCompraSugeridaPage.module.css";

interface ProdutoSugestao {
  produto: string;
  codigoBarra?: string;
  cor?: string;
  corDescricao?: string;
  descricao: string;
  linha?: string;
  subgrupo?: string;
  grade?: string;
  colecao?: string;
  vendas3meses?: number;
  vendasMesAtual?: number;
  custoUnitario?: number;
  estoqueAtual?: number;
  qtdSugerida?: number;
}

interface ProdutoBuscaManual {
  produto: string;
  descProduto: string;
  codigoBarra: string | null;
  corProduto: string | null;
  descCor: string;
  grade?: string | null;
  linha?: string | null;
  subgrupo?: string | null;
  colecao?: string | null;
}

type BarcodeLookupRow = {
  produto: string;
  corProduto: string | null;
};

function fmt(n: number) {
  return n.toLocaleString("pt-BR", { maximumFractionDigits: 0 });
}

function fmtBRL(n: number) {
  return n.toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });
}

function fmtMetros(n: number) {
  return `${n.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 3 })} m`;
}

/** Texto curto do mínimo da fábrica (China) — mesmo na tela, XLSX e PDF. "" = fora da regra. */
function textoMinimoFabrica(status: MinimoFabricaStatus | "semMetragem" | null): string {
  if (status === null) return "";
  if (status === "semMetragem") return "sem metragem";
  if (status.atingiu) return `mín. ${MINIMO_FABRICA_CHINA_METROS} m ok`;
  return `faltam ${fmtMetros(status.faltamMetros)} (+${fmt(status.faltamPecas)} pç)`;
}

function fmtBRL2(n: number) {
  return n.toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

const MESES_PT = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];

function getPeriodoRef(diasSemEstoque: number, diasComEstoquePositivo: number): string {
  const d = new Date();
  d.setDate(d.getDate() - Math.round(diasSemEstoque + diasComEstoquePositivo / 2));
  return `${MESES_PT[d.getMonth()]}/${String(d.getFullYear()).slice(2)}`;
}

function getTooltipViewportPosition(x: number, y: number): { left: number; top: number } {
  const offset = 12;
  const tooltipWidth = 360;
  const tooltipHeight = 280;
  const margin = 12;
  if (typeof window === "undefined") {
    return { left: x + offset, top: y - tooltipHeight - offset };
  }
  const maxLeft = Math.max(margin, window.innerWidth - tooltipWidth - margin);
  const maxTop = Math.max(margin, window.innerHeight - tooltipHeight - margin);
  const left = Math.min(Math.max(margin, x + offset), maxLeft);
  const topAbove = y - tooltipHeight - offset;
  const topBelow = y + offset;
  const top = topAbove >= margin
    ? topAbove
    : Math.min(Math.max(margin, topBelow), maxTop);
  return { left, top };
}

function sumDistribuicaoManual(distribuicao?: Record<string, number>): number {
  return Object.values(distribuicao ?? {}).reduce((total, value) => total + Math.max(0, Number(value) || 0), 0);
}

function resumirAjusteEntreDestinos(
  atual: DestinoCompraFinalParte[] | null,
  sugerido: DestinoCompraFinalParte[] | null
): string {
  if (!atual || !sugerido) return "Sem distribuição por filial para comparar.";
  const mapaAtual = new Map(atual.map((p) => [p.label, p.qtd]));
  const mapaSug = new Map(sugerido.map((p) => [p.label, p.qtd]));
  const labels = new Set([...mapaAtual.keys(), ...mapaSug.keys()]);
  const sobe: string[] = [];
  const desce: string[] = [];

  labels.forEach((label) => {
    const diff = (mapaSug.get(label) ?? 0) - (mapaAtual.get(label) ?? 0);
    if (diff > 0) sobe.push(`${label} +${diff}`);
    if (diff < 0) desce.push(`${label} ${diff}`);
  });

  if (sobe.length === 0 && desce.length === 0) {
    return "Distribuição por filial sem mudança.";
  }
  const partes: string[] = [];
  if (sobe.length > 0) partes.push(`Colocar: ${sobe.join(", ")}`);
  if (desce.length > 0) partes.push(`Tirar: ${desce.join(", ")}`);
  return partes.join(" | ");
}

function normalizeVendasPorFilialParaExibicao(
  companyKey: CompanyKey,
  rows: Array<{ filial: string; qtde12m: number; qtde60d: number }>
): Array<{ filial: string; qtde12m: number; qtde60d: number }> {
  const cfg = resolveCompany(companyKey);
  const merged = aggregateVendasPorFilialByDisplayLabel(rows, cfg);
  return [...merged].sort((a, b) => compareFilialDisplayOrder(a.filial, b.filial, cfg));
}

function normalizeKey(s?: string | null) {
  return (s ?? "")
    .toString()
    .trim()
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "");
}

// Extrai o codFilial do sourceContextKey no formato "lista-loja:{company}:{filial}:{id}"
function parseListaLojaFilial(sourceContextKey: string): string | null {
  if (!sourceContextKey.startsWith("lista-loja:")) return null;
  const parts = sourceContextKey.split(":");
  const filialCtx = parts[2] ?? "";
  if (!filialCtx || filialCtx === "__TODAS__" || filialCtx === "sem-filial") return null;
  return filialCtx;
}

function buildItemKey(produto?: string | null, corProduto?: string | null) {
  return buildControleEstoqueItemKey(produto, corProduto);
}

function resolveStrictColorDescription(
  corProduto?: string | null,
  descCor?: string | null
) {
  // A descrição de cor é escopada POR PRODUTO no Linx (o mesmo código descreve
  // cores diferentes em produtos distintos). Por isso a descrição do cadastro do
  // item (descCor / PRODUTO_CORES.DESC_COR_PRODUTO) tem prioridade; o mapa global
  // getMappedColorDescription entra só como fallback quando o item não traz descrição.
  const doProduto = (descCor ?? "").trim();
  if (doProduto) {
    return doProduto;
  }

  const codigoCor = (corProduto ?? "").trim();
  if (codigoCor) {
    return getMappedColorDescription(codigoCor);
  }

  return "";
}

async function buscarPorCodigoBarras(codigoBarras: string, companyKey?: string) {
  const params = new URLSearchParams({ codigoBarras: codigoBarras.trim() });
  if (companyKey) params.set("company", companyKey);
  const res = await fetch(
    `/api/transferencia-produtos/produto-por-codigo-barras?${params}`,
    { cache: "no-store" }
  );
  if (!res.ok) return null;
  const json = (await res.json()) as { data: BarcodeLookupRow | null };
  return json.data || null;
}

function isSomenteDigitosCodigoBarras(term: string): boolean {
  const t = term.trim();
  return t.length >= 4 && /^\d+$/.test(t);
}

async function searchProdutos(
  term: string,
  companyKey?: string,
  corProduto?: string | null
): Promise<ProdutoBuscaManual[]> {
  if (!term || term.trim().length < 2) return [];
  const params = new URLSearchParams({ q: term.trim(), entrada: "true" });
  if (companyKey) params.set("company", companyKey);
  if (corProduto !== undefined && corProduto !== null) {
    params.set("corProduto", String(corProduto).trim());
  }
  const res = await fetch(`/api/transferencia-produtos/produtos?${params}`, { cache: "no-store" });
  if (!res.ok) return [];
  const json = (await res.json()) as { data?: ProdutoBuscaManual[] };
  return json.data || [];
}

async function produtoFromBarcodeLookup(
  porBarra: BarcodeLookupRow,
  companyKey?: string
): Promise<ProdutoBuscaManual | null> {
  const list = await searchProdutos(
    porBarra.produto,
    companyKey,
    porBarra.corProduto != null ? porBarra.corProduto : undefined
  );
  const want = (porBarra.corProduto ?? "").trim();
  if (want !== "") {
    return list.find((p) => (p.corProduto ?? "").trim() === want) ?? null;
  }
  if (list.length === 1) return list[0] ?? null;
  return null;
}

function resolveCompraSalvaFilialOrigem(
  items: CompraSalvaItemRow[],
  sourceContextKey: string
): string | null | undefined {
  const primeiroComOrigem = items.find((item) => item.filialOrigem !== undefined);
  if (primeiroComOrigem) {
    return primeiroComOrigem.filialOrigem;
  }
  return parseListaLojaFilial(sourceContextKey);
}

function mergeLocalCompraSalvaItems(
  currentItems: CompraSalvaItemRow[],
  item: CompraSalvaItemRow
): CompraSalvaItemRow[] {
  const idx = currentItems.findIndex((current) => current.itemKey === item.itemKey);
  if (idx < 0) {
    return [...currentItems, item];
  }

  const current = currentItems[idx];
  const next = [...currentItems];
  next[idx] = {
    ...current,
    ...item,
    qtdManual: Math.max(0, Math.round(current.qtdManual ?? 0)) + Math.max(0, Math.round(item.qtdManual ?? 0)),
  };
  return next;
}


function buildSuggestionRuleInput(
  match: ProdutoSugestao,
  liveData: {
    qtde12m: number | null;
    vendasMesAtual: number | null;
    estoqueAtual: number | null;
    diasDesdeUltimaVenda: number | null;
    mesesHistoricoFilial: number | null;
    diasComEstoquePositivo: number | null;
    diasSemEstoque: number | null;
    mesesDisponiveis: number | null;
    velocidadeAjustada: number | null;
  }
): SuggestionRuleInput {
  return {
    qtde12m: liveData.qtde12m,
    vendasMesAtual: liveData.vendasMesAtual,
    estoqueAtual: liveData.estoqueAtual,
    diasDesdeUltimaVenda: liveData.diasDesdeUltimaVenda,
    mesesHistoricoFilial: liveData.mesesHistoricoFilial,
    diasComEstoquePositivo: liveData.diasComEstoquePositivo,
    diasSemEstoque: liveData.diasSemEstoque,
    mesesDisponiveis: liveData.mesesDisponiveis,
    velocidadeAjustada: liveData.velocidadeAjustada,
    linha: match?.linha,
    subgrupo: match?.subgrupo,
  };
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
// Replica a lógica completa de getReposicaoCompraView da Lista Loja (regras Compra, S e E).
// Só calcula quando liveData estiver carregado — nunca usa match para vendas/estoque
// pois lista-compra-sugerida usa query diferente (sem e-commerce para isProdutoLookup).
function calcularSugestaoCompleto(
  match: ProdutoSugestao | null | undefined,
  liveData: {
    qtde12m: number | null;
    vendasMesAtual: number | null;
    estoqueAtual: number | null;
    diasDesdeUltimaVenda: number | null;
    mesesHistoricoFilial: number | null;
    diasComEstoquePositivo: number | null;
    diasSemEstoque: number | null;
    mesesDisponiveis: number | null;
    velocidadeAjustada: number | null;
  } | undefined
): number | null {
  if (!match) return null;
  if (liveData === undefined) return null;
  const sugestao = getSharedReposicaoCompraView(buildSuggestionRuleInput(match, liveData), new Date().getDate());
  const qty = getSharedSuggestedQtyValue(sugestao);
  return qty > 0 ? qty : null;
}

function calcularSugestaoCompletoComTransito(
  match: ProdutoSugestao | null | undefined,
  liveData: {
    qtde12m: number | null;
    vendasMesAtual: number | null;
    estoqueAtual: number | null;
    diasDesdeUltimaVenda: number | null;
    mesesHistoricoFilial: number | null;
    diasComEstoquePositivo: number | null;
    diasSemEstoque: number | null;
    mesesDisponiveis: number | null;
    velocidadeAjustada: number | null;
    qtde60d?: number | null;
    ritmoDiasComEstoque?: number | null;
    ritmoVendasPeriodo?: number | null;
    ritmoInicioIso?: string | null;
    ritmoFimIso?: string | null;
    ritmoDiasComVenda?: number | null;
    ritmoPrimeiraVendaIso?: string | null;
    ritmoUltimaVendaIso?: string | null;
    ritmoRecenteDias?: number | null;
    ritmoRecenteVendas?: number | null;
    ritmoRecenteInicioIso?: string | null;
    ritmoRecenteFimIso?: string | null;
    ritmoRecenteUltimaVendaIso?: string | null;
    ritmoGapDias?: number | null;
    totalNmQty: number | null;
  } | undefined,
  comprasTransitoIndex: CompraTransitoIndex,
  company?: string | null
): {
  qty: number | null;
  ideal: CompraIdealResult | null;
  transitTotal: number;
  transitDates: string[];
} {
  if (!match || liveData === undefined) {
    return { qty: null, ideal: null, transitTotal: 0, transitDates: [] };
  }

  // Regra global: a quantidade de referência é a Compra Ideal (lead time + cobertura).
  const transitEntries = getCompraTransitoEntries(comprasTransitoIndex, match?.produto ?? "", match?.cor ?? null);
  const ideal = calcCompraIdealFromResumo(
    {
      estoqueTotal: liveData.estoqueAtual ?? 0,
      qtde60d: liveData.qtde60d ?? null,
      ritmoDiasComEstoque: liveData.ritmoDiasComEstoque ?? null,
      ritmoVendasPeriodo: liveData.ritmoVendasPeriodo ?? null,
      ritmoInicioIso: liveData.ritmoInicioIso ?? null,
      ritmoFimIso: liveData.ritmoFimIso ?? null,
      ritmoDiasComVenda: liveData.ritmoDiasComVenda ?? null,
      ritmoPrimeiraVendaIso: liveData.ritmoPrimeiraVendaIso ?? null,
      ritmoUltimaVendaIso: liveData.ritmoUltimaVendaIso ?? null,
      // Sem os campos do trecho RECENTE o calculo nunca aplica a janela antiga (gap) nem o
      // resgate de janela zerada, e a sugestao divergia do "comprar agora" da Curva ABC.
      ritmoRecenteDias: liveData.ritmoRecenteDias ?? null,
      ritmoRecenteVendas: liveData.ritmoRecenteVendas ?? null,
      ritmoRecenteInicioIso: liveData.ritmoRecenteInicioIso ?? null,
      ritmoRecenteFimIso: liveData.ritmoRecenteFimIso ?? null,
      ritmoRecenteUltimaVendaIso: liveData.ritmoRecenteUltimaVendaIso ?? null,
      ritmoGapDias: liveData.ritmoGapDias ?? null,
    },
    transitEntries,
    { linha: match.linha, subgrupo: match.subgrupo, company }
  );

  return {
    qty: ideal.compraIdeal > 0 ? ideal.compraIdeal : null,
    ideal,
    transitTotal: ideal.emTransito,
    transitDates: transitEntries.map(
      (entry) => `${new Date(`${entry.dataRecebimento}T00:00:00`).toLocaleDateString("pt-BR")} (+${fmt(entry.quantidade)})`
    ),
  };
}

const DESTINO_FILIAL_BADGE_THEMES = [
  { bg: "#c8d4ea", fg: "#1e3a5f", border: "#7d9dc4" },
  { bg: "#c5e0d0", fg: "#134332", border: "#5fa889" },
  { bg: "#e8d5c4", fg: "#4a3020", border: "#b88a6a" },
  { bg: "#d2cae6", fg: "#3a2d55", border: "#8f7eb5" },
  { bg: "#c2e2e8", fg: "#13404a", border: "#5aa3b5" },
  { bg: "#e2d0ee", fg: "#4a2565", border: "#9f7cbd" },
  { bg: "#ebd9b8", fg: "#5c3d12", border: "#c49a4e" },
  { bg: "#bee3dc", fg: "#12403a", border: "#4da894" },
  { bg: "#e8c9c9", fg: "#5c2222", border: "#c97a7a" },
  { bg: "#c2daf0", fg: "#153a5c", border: "#6c9ec9" },
  { bg: "#d8cef0", fg: "#40296b", border: "#8f7dc8" },
  { bg: "#d6e4c4", fg: "#354418", border: "#8baa5e" },
] as const;

/** ATACADO nao entra no sorteio de cores: quadradinho manual tem cor propria (ambar). */
const DESTINO_ATACADO_BADGE_THEME = { bg: "#fde68a", fg: "#78350f", border: "#d97706" } as const;

function destinoBadgeThemeForFilial(label: string) {
  if (normalizeKey(label) === DESTINO_ATACADO_LABEL) return DESTINO_ATACADO_BADGE_THEME;
  let h = 2166136261;
  for (let i = 0; i < label.length; i++) {
    h ^= label.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const idx = Math.abs(h) % DESTINO_FILIAL_BADGE_THEMES.length;
  return DESTINO_FILIAL_BADGE_THEMES[idx];
}

function getFilialOptions(companyKey: CompanyKey): string[] {
  const cfg = resolveCompany(companyKey);
  if (!cfg) return [];

  const labels = new Map<string, string>();
  const addLabel = (raw: string) => {
    const label = getFilialLabelForDisplay(cfg, raw);
    const key = normalizeKey(label);
    if (!key || labels.has(key)) return;
    labels.set(key, label);
  };

  (cfg.estoqueFilialOrder ?? []).forEach(addLabel);
  (cfg.filialFilters.inventory ?? []).forEach(addLabel);
  (cfg.filialFilters.sales ?? []).forEach(addLabel);

  // ATACADO fecha a lista: nao e filial do registry, mas o editor manual precisa poder
  // recolocar o quadradinho quando o comprador assume a distribuicao a mao.
  return [
    ...[...labels.values()].sort((a, b) => compareFilialDisplayOrder(a, b, cfg)),
    DESTINO_ATACADO_LABEL,
  ];
}

function ManualDestinoEditor({
  distribuicao,
  allFiliais,
  onDelta,
  onSet,
  onAddFilial,
}: {
  distribuicao: Record<string, number>;
  allFiliais: string[];
  onDelta: (filial: string, delta: number) => void;
  onSet: (filial: string, value: number) => void;
  onAddFilial: (filial: string) => void;
}) {
  const [novaFilial, setNovaFilial] = useState("");
  const datalistId = useId();
  const filiaisPresentes = Object.keys(distribuicao);
  const filiaisPresentesNormalizadas = new Set(filiaisPresentes.map((f) => normalizeKey(f)));
  const filiaisParaAdicionar = allFiliais.filter((f) => !filiaisPresentesNormalizadas.has(normalizeKey(f)));

  const handleAddFilial = () => {
    const filialDigitada = novaFilial.trim();
    if (!filialDigitada) return;
    const filialExistente = filiaisPresentes.find((f) => normalizeKey(f) === normalizeKey(filialDigitada));
    onAddFilial(filialExistente ?? filialDigitada);
    setNovaFilial("");
  };

  return (
    <div className={styles.manualDestinoEditor}>
      {filiaisPresentes.map((filial) => {
        const qty = distribuicao[filial] ?? 0;
        const t = destinoBadgeThemeForFilial(filial);
        return (
          <div key={filial} className={styles.manualFilialRow}>
            <span
              className={styles.manualFilialBadge}
              style={{ background: t.bg, color: t.fg, borderColor: t.border }}
            >
              {filial}
            </span>
            <button type="button" className={styles.manualQtyBtn} onClick={() => onDelta(filial, -1)}>−</button>
            <input
              type="number"
              min={0}
              inputMode="numeric"
              className={styles.manualQtyVal}
              value={qty}
              onChange={(e) => {
                const v = parseInt(e.target.value, 10);
                onSet(filial, Number.isNaN(v) ? 0 : v);
              }}
              onFocus={(e) => e.currentTarget.select()}
            />
            <button type="button" className={styles.manualQtyBtn} onClick={() => onDelta(filial, +1)}>+</button>
          </div>
        );
      })}
      <div className={styles.manualAddFilialRow}>
        <input
          className={styles.manualAddFilialInput}
          type="text"
          list={datalistId}
          value={novaFilial}
          placeholder="+ Adicionar filial"
          onChange={(e) => setNovaFilial(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              handleAddFilial();
            }
          }}
        />
        <datalist id={datalistId}>
          {filiaisParaAdicionar.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
        <button
          type="button"
          className={styles.manualAddFilialBtn}
          onClick={handleAddFilial}
          disabled={!novaFilial.trim()}
        >
          Adicionar
        </button>
      </div>
    </div>
  );
}

/**
 * Quadradinho do ATACADO na coluna Destino. E o unico destino digitado a mao dentro do modo
 * automatico: o que entra aqui sai do total antes da regra por filial, entao as lojas
 * continuam dividindo pela mesma logica de sempre — so sobre o que sobrou.
 */
function AtacadoQtdControl({ qtd, onSet }: { qtd: number; onSet: (valor: number) => void }) {
  const t = DESTINO_ATACADO_BADGE_THEME;

  if (qtd <= 0) {
    return (
      <button
        type="button"
        className={styles.atacadoAddBtn}
        onClick={() => onSet(1)}
        title="Separar pecas para o ATACADO. A quantidade reservada sai da distribuicao por filial e as lojas dividem o que sobra."
      >
        + ATACADO
      </button>
    );
  }

  return (
    <span
      className={styles.atacadoControl}
      style={{ background: t.bg, color: t.fg, borderColor: t.border }}
      title="Pecas separadas para o ATACADO. Sai da distribuicao por filial; as lojas dividem o que sobra."
    >
      <span className={styles.destinoFilialBadgeName}>{DESTINO_ATACADO_LABEL}</span>
      <button type="button" className={styles.manualQtyBtn} onClick={() => onSet(qtd - 1)}>−</button>
      <input
        type="number"
        min={0}
        inputMode="numeric"
        className={`${styles.manualQtyVal} ${styles.atacadoQtyVal}`}
        value={qtd}
        onChange={(e) => {
          const v = parseInt(e.target.value, 10);
          onSet(Number.isNaN(v) ? 0 : v);
        }}
        onFocus={(e) => e.currentTarget.select()}
      />
      <button type="button" className={styles.manualQtyBtn} onClick={() => onSet(qtd + 1)}>+</button>
    </span>
  );
}

function DestinoCompraFinalBadges({ partes }: { partes: DestinoCompraFinalParte[] }) {
  return (
    <div className={styles.destinoBadges}>
      {partes.map((p) => {
        const t = destinoBadgeThemeForFilial(p.label);
        return (
          <span
            key={p.label}
            className={styles.destinoFilialBadge}
            style={{ background: t.bg, color: t.fg, borderColor: t.border }}
          >
            <span className={styles.destinoFilialBadgeName}>{p.label}</span>
            <span className={styles.destinoFilialBadgeNum}>{fmt(p.qtd)}</span>
          </span>
        );
      })}
    </div>
  );
}

async function fetchListaCompra(params: URLSearchParams): Promise<ProdutoSugestao[]> {
  const res = await fetch(`/api/controle-estoque/lista-compra-sugerida?${params}`, { cache: "no-store" });
  const json = await res.json() as { data?: ProdutoSugestao[]; error?: string };
  if (!res.ok) throw new Error(json.error ?? "Erro ao carregar");
  return json.data ?? [];
}

async function fetchItemMetricas(params: URLSearchParams) {
  return fetchControleEstoqueItemMetricasClient({
    company: params.get("company") ?? undefined,
    filial: params.get("filial") || null,
    includeHistorico: params.get("includeHistorico") === "true",
    item: {
      produto: params.get("produto") || "",
      corProduto: params.get("corProduto"),
    },
  });
}

async function fetchEstoquePorFilial(params: URLSearchParams): Promise<Array<{ filial: string; estoque: number }>> {
  const metricas = await fetchItemMetricas(params);
  return metricas?.estoquePorFilial ?? [];
}

/**
 * Estoque por filial × tamanho — só volta preenchido em grade fashion (com P, M ou G).
 * Qualquer falha vira "sem tamanhos", e o item cai no destino agregado de sempre.
 */
async function fetchEstoquePorTamanho(params: URLSearchParams): Promise<{
  tamanhos: TamanhoGrade[];
  porFilial: Array<{ filial: string; porTamanho: number[] }>;
}> {
  const vazio = { tamanhos: [] as TamanhoGrade[], porFilial: [] };
  try {
    const res = await fetch(`/api/controle-estoque/estoque-por-tamanho-item?${params}`, { cache: "no-store" });
    if (!res.ok) return vazio;
    const json = (await res.json()) as {
      data?: { tamanhos?: TamanhoGrade[]; porFilial?: Array<{ filial: string; porTamanho: number[] }> };
    };
    return {
      tamanhos: json.data?.tamanhos ?? [],
      porFilial: json.data?.porFilial ?? [],
    };
  } catch {
    return vazio;
  }
}

async function fetchVendasPorFilialItem(
  params: URLSearchParams
): Promise<Array<{ filial: string; qtde12m: number; qtde60d: number }>> {
  const metricas = await fetchItemMetricas(params);
  return (metricas?.vendasPorFilial ?? []).map((row) => ({
    filial: row.filial,
    qtde12m: Number(row.qtde12m ?? 0),
    qtde60d: Number(row.qtde60d ?? 0),
  }));
}

async function fetchVendasItemMetricas(params: URLSearchParams): Promise<{
  qtde12m: number;
  qtde60d: number;
  vendasMesAtual: number;
  diasDesdeUltimaVenda: number | null;
  mesesHistoricoFilial: number | null;
  diasComEstoquePositivo: number | null;
  diasSemEstoque: number | null;
  mesesDisponiveis: number | null;
  velocidadeAjustada: number | null;
  ritmoDiasComEstoque: number | null;
  ritmoVendasPeriodo: number | null;
  ritmoInicioIso: string | null;
  ritmoFimIso: string | null;
  ritmoDiasComVenda: number | null;
  ritmoPrimeiraVendaIso: string | null;
  ritmoUltimaVendaIso: string | null;
  ritmoRecenteDias: number | null;
  ritmoRecenteVendas: number | null;
  ritmoRecenteInicioIso: string | null;
  ritmoRecenteFimIso: string | null;
  ritmoRecenteUltimaVendaIso: string | null;
  ritmoGapDias: number | null;
  totalNmQty: number;
} | null> {
  const metricas = await fetchItemMetricas(params);
  if (!metricas) return null;
  return {
    qtde12m: metricas.resumo.qtde12m,
    qtde60d: metricas.resumo.qtde60d,
    vendasMesAtual: metricas.resumo.vendasMesAtual,
    diasDesdeUltimaVenda: metricas.resumo.diasDesdeUltimaVenda,
    mesesHistoricoFilial: metricas.resumo.mesesHistoricoFilial,
    diasComEstoquePositivo: metricas.resumo.diasComEstoquePositivo,
    diasSemEstoque: metricas.resumo.diasSemEstoque,
    mesesDisponiveis: metricas.resumo.mesesDisponiveis,
    velocidadeAjustada: metricas.resumo.velocidadeAjustada,
    ritmoDiasComEstoque: metricas.resumo.ritmoDiasComEstoque,
    ritmoVendasPeriodo: metricas.resumo.ritmoVendasPeriodo,
    ritmoInicioIso: metricas.resumo.ritmoInicioIso,
    ritmoFimIso: metricas.resumo.ritmoFimIso,
    ritmoDiasComVenda: metricas.resumo.ritmoDiasComVenda,
    ritmoPrimeiraVendaIso: metricas.resumo.ritmoPrimeiraVendaIso,
    ritmoUltimaVendaIso: metricas.resumo.ritmoUltimaVendaIso,
    ritmoRecenteDias: metricas.resumo.ritmoRecenteDias,
    ritmoRecenteVendas: metricas.resumo.ritmoRecenteVendas,
    ritmoRecenteInicioIso: metricas.resumo.ritmoRecenteInicioIso,
    ritmoRecenteFimIso: metricas.resumo.ritmoRecenteFimIso,
    ritmoRecenteUltimaVendaIso: metricas.resumo.ritmoRecenteUltimaVendaIso,
    ritmoGapDias: metricas.resumo.ritmoGapDias,
    totalNmQty: calcTotalPerFilialQty({
      company: resolveCompany(params.get("company") ?? undefined),
      vendasPorFilial: metricas.vendasPorFilial,
      estoquePorFilial: metricas.estoquePorFilial,
      limiteDias: getSharedLimiteDiasReposicao({
        linha: params.get("linha") ?? undefined,
        subgrupo: params.get("subgrupo") ?? undefined,
      }),
    }),
  };
}

async function fetchEstoqueFilialSum(params: URLSearchParams): Promise<number | null> {
  const metricas = await fetchItemMetricas(params);
  return metricas?.resumo.estoqueTotal ?? null;
  const legacyRes = await fetch(`/api/controle-estoque/estoque-por-filial-item?${params}`, { cache: "no-store" });
  const legacyJson = await legacyRes.json() as { data?: Array<{ estoque: number }>; error?: string };
  if (!legacyRes.ok) return null;
  const rows = legacyJson.data ?? [];
  return Math.round(rows.reduce((s, r) => s + Math.max(0, Number(r.estoque ?? 0)), 0));
}

export default function CompraSalvaDetalhePage({
  companyKey,
  companySlug,
  compraId,
}: {
  companyKey: CompanyKey;
  companySlug: string;
  compraId: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { user } = useAuth();
  const podeVerCusto = canSeeCusto(user);
  const fromListaLoja = searchParams.get("from") === "lista-loja";
  const fromOperacoes =
    searchParams.get("from") === "operacoes" ||
    (!!pathname && pathname.includes(`/${companySlug}/compras-salvas/`));
  const listBack = fromListaLoja
    ? `/${companySlug}/lista-loja?view=compras-salvas`
    : fromOperacoes
      ? `/${companySlug}/compras-salvas`
    : `/${companySlug}/controle-estoque/projecao/lista-compra?tab=compras-salvas`;
  const [doc, setDoc] = useState<CompraSalva | null>(null);
  const [items, setItems] = useState<CompraSalvaItemRow[]>([]);
  // Metragem de tecido por peça, por produto (regra em lib/config/metragem-produto.ts).
  const mostraMetragem = temRegrasMetragem(companyKey);
  const [metragemByProduto, setMetragemByProduto] = useState<Record<string, MetragemProduto>>({});
  // Origem (nacional / china / seda) — só "china" tem o mínimo da fábrica por estampa.
  const [origemByProduto, setOrigemByProduto] = useState<Record<string, OrigemProducao>>({});
  const metragemProdutosKey = useMemo(
    () => [...new Set(items.map((i) => (i.produto ?? "").trim()).filter(Boolean))].sort().join("|"),
    [items]
  );
  useEffect(() => {
    if (!mostraMetragem || !metragemProdutosKey) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/controle-estoque/metragem-produtos", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ company: companyKey, produtos: metragemProdutosKey.split("|") }),
        });
        const json = (await res.json()) as {
          data?: Record<string, MetragemProduto>;
          origem?: Record<string, OrigemProducao>;
        };
        if (!cancelled && res.ok) {
          setMetragemByProduto(json.data ?? {});
          setOrigemByProduto(json.origem ?? {});
        }
      } catch {
        // sem metragem: a coluna mostra "—"
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [companyKey, mostraMetragem, metragemProdutosKey]);
  // Subgrupo do cadastro por produto (Scarf Me) — não depende da lista sugerida,
  // então todo item mostra o seu.
  const mostraSubgrupo = companyKey === "scarfme";
  const [subgrupoByProduto, setSubgrupoByProduto] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!mostraSubgrupo || !metragemProdutosKey) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/controle-estoque/classificacao-produtos", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ produtos: metragemProdutosKey.split("|") }),
        });
        const json = (await res.json()) as { data?: Record<string, { subgrupo: string }> };
        if (cancelled || !res.ok) return;
        const map: Record<string, string> = {};
        for (const [produto, c] of Object.entries(json.data ?? {})) {
          if (c?.subgrupo) map[produto] = c.subgrupo;
        }
        setSubgrupoByProduto(map);
      } catch {
        // sem resposta: cai no subgrupo da lista sugerida, quando houver
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mostraSubgrupo, metragemProdutosKey]);
  const [titleEdit, setTitleEdit] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [listaRows, setListaRows] = useState<ProdutoSugestao[]>([]);
  const [liveMetrics, setLiveMetrics] = useState<Record<string, {
    qtde12m: number | null;
    vendasMesAtual: number | null;
    estoqueAtual: number | null;
    diasDesdeUltimaVenda: number | null;
    mesesHistoricoFilial: number | null;
    diasComEstoquePositivo: number | null;
    diasSemEstoque: number | null;
    mesesDisponiveis: number | null;
    velocidadeAjustada: number | null;
    ritmoDiasComEstoque: number | null;
    ritmoVendasPeriodo: number | null;
    ritmoInicioIso: string | null;
    ritmoFimIso: string | null;
    ritmoDiasComVenda: number | null;
    ritmoPrimeiraVendaIso: string | null;
    ritmoUltimaVendaIso: string | null;
    ritmoRecenteDias: number | null;
    ritmoRecenteVendas: number | null;
    ritmoRecenteInicioIso: string | null;
    ritmoRecenteFimIso: string | null;
    ritmoRecenteUltimaVendaIso: string | null;
    ritmoGapDias: number | null;
    totalNmQty: number | null;
  }>>({});
  const [comprasTransitoIndex, setComprasTransitoIndex] = useState<CompraTransitoIndex>(new Map());
  // Catraca da data de compra (modo ciclo) — filial do contexto da compra salva.
  const catracaFilial = doc?.sourceContextKey ? (parseListaLojaFilial(doc.sourceContextKey) ?? "") : "";
  const catraca = useCatracaDataCompra(companyKey, catracaFilial);
  const [estoquePorFilialCache, setEstoquePorFilialCache] = useState<
    Record<string, Array<{ filial: string; estoque: number }>>
  >({});
  /**
   * Estoque por filial × tamanho dos itens de grade fashion (P/M/G e companhia). Item que
   * não é fashion entra aqui com `tamanhos: []` e segue no fluxo agregado de sempre.
   */
  const [tamanhosCache, setTamanhosCache] = useState<
    Record<string, { tamanhos: TamanhoGrade[]; porFilial: Array<{ filial: string; porTamanho: number[] }> }>
  >({});
  const [vendasPorFilialCache, setVendasPorFilialCache] = useState<
    Record<string, Array<{ filial: string; qtde12m: number; qtde60d: number }>>
  >({});
  const vendasPorFilialCacheRef = useRef(vendasPorFilialCache);
  vendasPorFilialCacheRef.current = vendasPorFilialCache;
  const destinoVendasFetchRef = useRef(new Set<string>());
  const [listaRowsRefreshKey, setListaRowsRefreshKey] = useState(0);
  const [vendasRefreshKey, setVendasRefreshKey] = useState(0);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [exportingTransitDraft, setExportingTransitDraft] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [manualSearchTerm, setManualSearchTerm] = useState("");
  const [manualSearchResults, setManualSearchResults] = useState<ProdutoBuscaManual[]>([]);
  const [manualSearchLoading, setManualSearchLoading] = useState(false);
  const [manualSearchError, setManualSearchError] = useState<string | null>(null);
  const [addingItemKey, setAddingItemKey] = useState<string | null>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const [manualState, setManualState] = useState<Record<string, "editing" | "confirmed">>({});
  const [manualDistribuicao, setManualDistribuicao] = useState<Record<string, Record<string, number>>>({});
  const manualDistribuicaoRef = useRef(manualDistribuicao);
  manualDistribuicaoRef.current = manualDistribuicao;
  /**
   * Quantidade travada à mão por tamanho: `itemKey` → ordinal da grade → quantidade.
   * Tamanho que está aqui vale exatamente o que o comprador digitou; os outros dividem o
   * que sobra da Qtd do item em grade fechada. A soma das linhas continua sendo a Qtd.
   */
  const [manualTamanhoQtd, setManualTamanhoQtd] = useState<Record<string, Record<number, number>>>({});
  const manualTamanhoQtdRef = useRef(manualTamanhoQtd);
  manualTamanhoQtdRef.current = manualTamanhoQtd;
  /**
   * Modo manual de peça fashion: `itemKey` → ordinal do tamanho → loja → quantidade.
   * É o mesmo modo manual do resto da tela, só uma dimensão mais fundo — em vez de
   * "Guarulhos: 3" o comprador diz "Guarulhos: 1 no P, 2 no M". Item que está aqui não passa
   * mais pela regra: a mão dele é a distribuição, e a Qtd do item é a soma de tudo.
   */
  const [manualDistTamanho, setManualDistTamanho] = useState<
    Record<string, Record<number, Record<string, number>>>
  >({});
  const manualDistTamanhoRef = useRef(manualDistTamanho);
  manualDistTamanhoRef.current = manualDistTamanho;
  /**
   * Reserva de ATACADO por item: `itemKey` → quantidade separada à mão. É o único destino
   * digitado dentro do modo automático — sai do total antes da regra e as lojas dividem o
   * que sobra (10 com 1 no atacado = a mesma distribuição de sempre, sobre 9).
   */
  const [atacadoQtd, setAtacadoQtd] = useState<Record<string, number>>({});
  const atacadoQtdRef = useRef(atacadoQtd);
  atacadoQtdRef.current = atacadoQtd;
  const filialOptions = useMemo(() => getFilialOptions(companyKey), [companyKey]);
  const manualStorageKey = `compra-manual:${compraId}`;
  const manualTamanhoStorageKey = `compra-manual-tamanho:${compraId}`;
  const manualDistTamanhoStorageKey = `compra-manual-destino-tamanho:${compraId}`;
  const atacadoStorageKey = `compra-atacado:${compraId}`;

  useEffect(() => {
    let cancelled = false;
    fetchComprasTransitoClient(companyKey)
      .then((docs) => {
        if (!cancelled) setComprasTransitoIndex(buildCompraTransitoIndex(docs));
      })
      .catch(() => {
        if (!cancelled) setComprasTransitoIndex(new Map());
      });
    return () => {
      cancelled = true;
    };
  }, [companyKey]);

  // Restaura itens confirmados manualmente do localStorage ao carregar
  useEffect(() => {
    try {
      const raw = localStorage.getItem(manualStorageKey);
      if (!raw) return;
      const saved = JSON.parse(raw) as Record<string, Record<string, number>>;
      if (typeof saved !== "object" || saved === null) return;
      const stateInit: Record<string, "editing" | "confirmed"> = {};
      Object.keys(saved).forEach((key) => { stateInit[key] = "confirmed"; });
      setManualState(stateInit);
      setManualDistribuicao(saved);
    } catch { /* ignora dados corrompidos */ }
  }, [manualStorageKey]);

  // Persiste itens confirmados no localStorage sempre que o estado mudar
  useEffect(() => {
    try {
      const toPersist: Record<string, Record<string, number>> = {};
      Object.entries(manualState).forEach(([key, state]) => {
        if (state === "confirmed" && manualDistribuicao[key]) {
          toPersist[key] = manualDistribuicao[key];
        }
      });
      if (Object.keys(toPersist).length > 0) {
        localStorage.setItem(manualStorageKey, JSON.stringify(toPersist));
      } else {
        localStorage.removeItem(manualStorageKey);
      }
    } catch { /* ignora erros de storage */ }
  }, [manualState, manualDistribuicao, manualStorageKey]);

  // Restaura as quantidades travadas por tamanho (P/M/G editados à mão)
  useEffect(() => {
    try {
      const raw = localStorage.getItem(manualTamanhoStorageKey);
      if (!raw) return;
      const saved = JSON.parse(raw) as Record<string, Record<string, number>>;
      if (typeof saved !== "object" || saved === null) return;
      const normalizado: Record<string, Record<number, number>> = {};
      for (const [itemKey, porOrdinal] of Object.entries(saved)) {
        if (typeof porOrdinal !== "object" || porOrdinal === null) continue;
        const limpo: Record<number, number> = {};
        for (const [ordinal, qtd] of Object.entries(porOrdinal)) {
          const ord = Number(ordinal);
          const valor = Number(qtd);
          if (!Number.isFinite(ord) || !Number.isFinite(valor)) continue;
          limpo[ord] = Math.max(0, Math.round(valor));
        }
        if (Object.keys(limpo).length > 0) normalizado[itemKey] = limpo;
      }
      manualTamanhoQtdRef.current = normalizado;
      setManualTamanhoQtd(normalizado);
    } catch { /* ignora dados corrompidos */ }
  }, [manualTamanhoStorageKey]);

  // Persiste as travas por tamanho
  useEffect(() => {
    try {
      const comTrava = Object.fromEntries(
        Object.entries(manualTamanhoQtd).filter(([, porOrdinal]) => Object.keys(porOrdinal ?? {}).length > 0)
      );
      if (Object.keys(comTrava).length > 0) {
        localStorage.setItem(manualTamanhoStorageKey, JSON.stringify(comTrava));
      } else {
        localStorage.removeItem(manualTamanhoStorageKey);
      }
    } catch { /* ignora erros de storage */ }
  }, [manualTamanhoQtd, manualTamanhoStorageKey]);

  // Restaura a distribuição manual por tamanho (loja × P/M/G editado à mão)
  useEffect(() => {
    try {
      const raw = localStorage.getItem(manualDistTamanhoStorageKey);
      if (!raw) return;
      const saved = JSON.parse(raw) as Record<string, Record<string, Record<string, number>>>;
      if (typeof saved !== "object" || saved === null) return;
      const normalizado: Record<string, Record<number, Record<string, number>>> = {};
      for (const [itemKey, porOrdinal] of Object.entries(saved)) {
        if (typeof porOrdinal !== "object" || porOrdinal === null) continue;
        const doItem: Record<number, Record<string, number>> = {};
        for (const [ordinal, porLoja] of Object.entries(porOrdinal)) {
          const ord = Number(ordinal);
          if (!Number.isFinite(ord) || typeof porLoja !== "object" || porLoja === null) continue;
          const limpo: Record<string, number> = {};
          for (const [loja, qtd] of Object.entries(porLoja)) {
            const valor = Number(qtd);
            if (!Number.isFinite(valor)) continue;
            limpo[loja] = Math.max(0, Math.round(valor));
          }
          doItem[ord] = limpo;
        }
        if (Object.keys(doItem).length > 0) normalizado[itemKey] = doItem;
      }
      if (Object.keys(normalizado).length === 0) return;
      manualDistTamanhoRef.current = normalizado;
      setManualDistTamanho(normalizado);
      // Mesmo contrato do manual por filial: o que está salvo volta como confirmado.
      setManualState((prev) => {
        const next = { ...prev };
        Object.keys(normalizado).forEach((key) => { next[key] = "confirmed"; });
        return next;
      });
    } catch { /* ignora dados corrompidos */ }
  }, [manualDistTamanhoStorageKey]);

  // Persiste a distribuição manual por tamanho dos itens confirmados
  useEffect(() => {
    try {
      const toPersist: Record<string, Record<number, Record<string, number>>> = {};
      Object.entries(manualState).forEach(([key, state]) => {
        if (state === "confirmed" && manualDistTamanho[key]) {
          toPersist[key] = manualDistTamanho[key];
        }
      });
      if (Object.keys(toPersist).length > 0) {
        localStorage.setItem(manualDistTamanhoStorageKey, JSON.stringify(toPersist));
      } else {
        localStorage.removeItem(manualDistTamanhoStorageKey);
      }
    } catch { /* ignora erros de storage */ }
  }, [manualState, manualDistTamanho, manualDistTamanhoStorageKey]);

  // Restaura a reserva de ATACADO de cada item
  useEffect(() => {
    try {
      const raw = localStorage.getItem(atacadoStorageKey);
      if (!raw) return;
      const saved = JSON.parse(raw) as Record<string, number>;
      if (typeof saved !== "object" || saved === null) return;
      const limpo: Record<string, number> = {};
      for (const [itemKey, qtd] of Object.entries(saved)) {
        const valor = Math.max(0, Math.round(Number(qtd)));
        if (Number.isFinite(valor) && valor > 0) limpo[itemKey] = valor;
      }
      if (Object.keys(limpo).length === 0) return;
      atacadoQtdRef.current = limpo;
      setAtacadoQtd(limpo);
    } catch { /* ignora dados corrompidos */ }
  }, [atacadoStorageKey]);

  // Persiste a reserva de ATACADO
  useEffect(() => {
    try {
      const comReserva = Object.fromEntries(Object.entries(atacadoQtd).filter(([, qtd]) => qtd > 0));
      if (Object.keys(comReserva).length > 0) {
        localStorage.setItem(atacadoStorageKey, JSON.stringify(comReserva));
      } else {
        localStorage.removeItem(atacadoStorageKey);
      }
    } catch { /* ignora erros de storage */ }
  }, [atacadoQtd, atacadoStorageKey]);

  const expandirPorCor = doc?.expandirPorCor ?? true;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const params = new URLSearchParams();
    params.set("company", companyKey);
    void (async () => {
      try {
        const res = await fetch(`/api/controle-estoque/compras-salvas/${compraId}?${params}`, { cache: "no-store" });
        const json = await res.json() as { data?: CompraSalva; error?: string };
        if (!res.ok) throw new Error(json.error ?? "Erro ao carregar");
        const d = json.data;
        if (!d) throw new Error("Resposta vazia");
        if (cancelled) return;
        setDoc(d);
        setItems(d.items);
        setTitleEdit(d.title);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : "Erro");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [companyKey, compraId]);

  // Polling: refresh suggested quantities and store distribution every 5 minutes
  useEffect(() => {
    const POLL_MS = 5 * 60 * 1000;
    const id = setInterval(() => {
      setListaRowsRefreshKey((k) => k + 1);
      // Clear vendas cache synchronously so next effect run re-fetches fresh data
      destinoVendasFetchRef.current.clear();
      vendasPorFilialCacheRef.current = {};
      setVendasPorFilialCache({});
      setVendasRefreshKey((k) => k + 1);
    }, POLL_MS);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!doc || items.length === 0) return;
    destinoVendasFetchRef.current.clear();
    setVendasPorFilialCache({});
  }, [doc?.id, expandirPorCor]);

  useEffect(() => {
    if (!exportMenuOpen) return undefined;

    const handlePointerDown = (event: MouseEvent) => {
      if (!exportMenuRef.current?.contains(event.target as Node)) {
        setExportMenuOpen(false);
      }
    };

    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [exportMenuOpen]);

  useEffect(() => {
    const term = manualSearchTerm.trim();
    if (!doc) return;
    if (term.length < 2) {
      setManualSearchResults([]);
      setManualSearchError(null);
      setManualSearchLoading(false);
      return;
    }

    let active = true;
    setManualSearchLoading(true);
    setManualSearchError(null);

    const timeoutId = window.setTimeout(async () => {
      try {
        let results: ProdutoBuscaManual[] = [];

        if (term.length >= 3) {
          const porBarra = await buscarPorCodigoBarras(term, companyKey);
          if (porBarra) {
            const matchBarra = await produtoFromBarcodeLookup(porBarra, companyKey);
            if (matchBarra) results = [matchBarra];
          } else if (isSomenteDigitosCodigoBarras(term)) {
            results = [];
          }
        }

        if (results.length === 0 && !isSomenteDigitosCodigoBarras(term)) {
          results = await searchProdutos(term, companyKey);
        }

        if (active) {
          setManualSearchResults(results);
        }
      } catch {
        if (active) {
          setManualSearchResults([]);
          setManualSearchError("Erro ao buscar produtos.");
        }
      } finally {
        if (active) {
          setManualSearchLoading(false);
        }
      }
    }, 250);

    return () => {
      active = false;
      window.clearTimeout(timeoutId);
    };
  }, [manualSearchTerm, companyKey, doc]);

  useEffect(() => {
    if (!doc || items.length === 0) return;
    const produtos = [...new Set(items.map((i) => i.produto.trim()).filter(Boolean))];
    if (produtos.length === 0) return;
    const totalQtd = items.reduce((s, i) => s + Math.max(0, i.qtdManual ?? 0), 0);
    const params = new URLSearchParams();
    params.set("company", companyKey);
    params.set("limit", "8000");
    params.set("qtdCompra", String(totalQtd > 0 ? totalQtd : 1));
    if (expandirPorCor) params.set("porCor", "1");
    produtos.forEach((p) => params.append("produtos", p));

    let cancelled = false;
    fetchListaCompra(params)
      .then((data) => {
        if (!cancelled) setListaRows(data);
      })
      .catch(() => {
        if (!cancelled) setListaRows([]);
      });
    return () => {
      cancelled = true;
    };
  }, [doc, items, companyKey, expandirPorCor, listaRowsRefreshKey]);

  useEffect(() => {
    if (!doc || items.length === 0) return;
    let cancelled = false;
    // Usa filialOrigem do primeiro item que a tenha (campo salvo a partir desta versão).
    // Fallback para sourceContextKey apenas em compras antigas sem filialOrigem.
    const primeiroComOrigem = items.find((it) => it.filialOrigem !== undefined);
    const filialFiltro = primeiroComOrigem !== undefined
      ? primeiroComOrigem.filialOrigem  // pode ser null (todas) ou codFilial específico
      : parseListaLojaFilial(doc.sourceContextKey);
    const unique = new Map<string, { produto: string; corProduto: string | null }>();
    items.forEach((it) => {
      const produto = it.produto.trim();
      const corProduto = expandirPorCor ? ((it.corProduto ?? "").trim() || null) : null;
      const key = `${produto}||${corProduto ?? ""}`;
      unique.set(key, { produto, corProduto });
    });
    void Promise.all(
      Array.from(unique.entries()).map(async ([key, val]) => {
        const params = new URLSearchParams();
        params.set("company", companyKey);
        params.set("produto", val.produto);
        if (val.corProduto) params.set("corProduto", val.corProduto);
        if (filialFiltro) params.set("filial", filialFiltro);
        const estoqueParams = new URLSearchParams(params);
        // includeHistorico só vai para vendas; estoque usa endpoint diferente
        params.set("includeHistorico", "true");
        const [vendas, estoque] = await Promise.all([
          fetchVendasItemMetricas(params),
          fetchEstoqueFilialSum(estoqueParams),
        ]);
        return {
          key,
          values: {
            qtde12m: vendas?.qtde12m ?? null,
            vendasMesAtual: vendas?.vendasMesAtual ?? null,
            estoqueAtual: estoque,
            diasDesdeUltimaVenda: vendas?.diasDesdeUltimaVenda ?? null,
            mesesHistoricoFilial: vendas?.mesesHistoricoFilial ?? null,
            diasComEstoquePositivo: vendas?.diasComEstoquePositivo ?? null,
            diasSemEstoque: vendas?.diasSemEstoque ?? null,
            mesesDisponiveis: vendas?.mesesDisponiveis ?? null,
            velocidadeAjustada: vendas?.velocidadeAjustada ?? null,
            ritmoDiasComEstoque: vendas?.ritmoDiasComEstoque ?? null,
            ritmoVendasPeriodo: vendas?.ritmoVendasPeriodo ?? null,
            ritmoInicioIso: vendas?.ritmoInicioIso ?? null,
            ritmoFimIso: vendas?.ritmoFimIso ?? null,
            ritmoDiasComVenda: vendas?.ritmoDiasComVenda ?? null,
            ritmoPrimeiraVendaIso: vendas?.ritmoPrimeiraVendaIso ?? null,
            ritmoUltimaVendaIso: vendas?.ritmoUltimaVendaIso ?? null,
            ritmoRecenteDias: vendas?.ritmoRecenteDias ?? null,
            ritmoRecenteVendas: vendas?.ritmoRecenteVendas ?? null,
            ritmoRecenteInicioIso: vendas?.ritmoRecenteInicioIso ?? null,
            ritmoRecenteFimIso: vendas?.ritmoRecenteFimIso ?? null,
            ritmoRecenteUltimaVendaIso: vendas?.ritmoRecenteUltimaVendaIso ?? null,
            ritmoGapDias: vendas?.ritmoGapDias ?? null,
            totalNmQty: vendas?.totalNmQty ?? null,
          },
        };
      })
    ).then((rows) => {
      if (cancelled) return;
      setLiveMetrics((prev) => {
        const next = { ...prev };
        rows.forEach((r) => { next[r.key] = r.values; });
        return next;
      });
    }).catch(() => {
      // fallback silencioso: usa dados de listaRows
    });
    return () => {
      cancelled = true;
    };
  }, [doc, items, companyKey, expandirPorCor]);

  useEffect(() => {
    if (!doc || items.length === 0) return;
    const unique = new Map<string, { produto: string; cor?: string }>();
    items.forEach((it) => {
      const produto = it.produto.trim();
      const corProduto = expandirPorCor ? ((it.corProduto ?? "").trim() || undefined) : undefined;
      const cacheKey = `${produto}||${corProduto ?? ""}`;
      unique.set(cacheKey, { produto, cor: corProduto });
    });
    unique.forEach(({ produto, cor }, cacheKey) => {
      if (vendasPorFilialCacheRef.current[cacheKey] !== undefined) return;
      if (destinoVendasFetchRef.current.has(cacheKey)) return;
      destinoVendasFetchRef.current.add(cacheKey);
      const params = new URLSearchParams();
      params.set("company", companyKey);
      params.set("produto", produto);
      if (cor) params.set("corProduto", cor);
      void Promise.all([
        fetchVendasPorFilialItem(params),
        fetchEstoquePorFilial(params),
        fetchEstoquePorTamanho(params),
      ])
        .then(([vendasData, estoqueData, tamanhoData]) => {
          const norm = normalizeVendasPorFilialParaExibicao(companyKey, vendasData);
          setVendasPorFilialCache((p) => ({ ...p, [cacheKey]: norm }));
          setEstoquePorFilialCache((p) => ({ ...p, [cacheKey]: estoqueData }));
          setTamanhosCache((p) => ({ ...p, [cacheKey]: tamanhoData }));
        })
        .catch(() => {
          setVendasPorFilialCache((p) => ({ ...p, [cacheKey]: [] }));
        });
    });
  }, [doc, items, expandirPorCor, companyKey, vendasRefreshKey]);

  const manualTotalByItemKey = useMemo(() => {
    return Object.fromEntries(
      Object.entries(manualDistribuicao).map(([itemKey, distribuicao]) => [itemKey, sumDistribuicaoManual(distribuicao)])
    ) as Record<string, number>;
  }, [manualDistribuicao]);

  /** Qtd do item no manual por tamanho: soma de todas as lojas de todos os tamanhos. */
  const manualDistTamanhoTotalByItemKey = useMemo(() => {
    return Object.fromEntries(
      Object.entries(manualDistTamanho).map(([itemKey, porOrdinal]) => [
        itemKey,
        Object.values(porOrdinal ?? {}).reduce((soma, porLoja) => soma + sumDistribuicaoManual(porLoja), 0),
      ])
    ) as Record<string, number>;
  }, [manualDistTamanho]);

  const rowsComputed = useMemo(() => {
    return items.map((it) => {
      const produto = it.produto.trim();
      const corProduto = (it.corProduto ?? "").trim();
      const itemManualState = manualState[it.itemKey];
      const emManual = itemManualState === "editing" || itemManualState === "confirmed";
      const hasManualTamanho = emManual && manualDistTamanho[it.itemKey] !== undefined;
      const hasManualOverride = emManual && manualDistribuicao[it.itemKey] !== undefined;
      // No manual por filial o ATACADO vira uma linha do editor (o quadradinho entra na
      // semente), entao a reserva fica inerte para nao contar a mesma peca duas vezes.
      const atacadoBruto = hasManualOverride ? 0 : Math.max(0, Math.round(Number(atacadoQtd[it.itemKey] ?? 0)));
      const effectiveQtdManual = hasManualTamanho
        // Manual por tamanho: as lojas ja estao fixas na mao do comprador, entao a reserva
        // soma por cima e a Qtd do item continua sendo tudo que foi comprado.
        ? (manualDistTamanhoTotalByItemKey[it.itemKey] ?? 0) + atacadoBruto
        : hasManualOverride
          ? (manualTotalByItemKey[it.itemKey] ?? 0)
          : Math.max(0, Number(it.qtdManual ?? 0));
      const { atacado, qtdParaLojas } = reservaAtacado(effectiveQtdManual, atacadoBruto);
      const match = listaRows.find((p) => {
        const pProd = (p.produto ?? "").trim();
        const pCor = (p.cor ?? "").trim();
        return pProd === produto && (expandirPorCor ? pCor === corProduto : true);
      });
      const cacheKey = `${produto}||${expandirPorCor ? corProduto : ""}`;
      const live = liveMetrics[cacheKey];
      const estoque = live?.estoqueAtual ?? match?.estoqueAtual ?? null;
      const custoUnit = it.custoUnitario || match?.custoUnitario || 0;
      const custoTotal = custoUnit > 0 ? Math.round(effectiveQtdManual * custoUnit) : 0;
      const sugestaoBase = calcularSugestaoCompletoComTransito(match, live, comprasTransitoIndex, companyKey);
      // Catraca: mantém a data registrada (mais cedo) quando é pra manter (sem mutar o objeto).
      const sugestaoAtual = sugestaoBase.ideal
        ? {
            ...sugestaoBase,
            ideal: catraca.reconcile(
              sugestaoBase.ideal,
              buildControleEstoqueItemKey(produto, expandirPorCor ? corProduto : null),
              getCompraTransitoEntries(comprasTransitoIndex, produto, expandirPorCor ? corProduto : null)
            ).ideal,
          }
        : sugestaoBase;
      const qtdSugerida = sugestaoAtual.qty;
      const metragem = metragemByProduto[produto] ?? null;
      // Metragem necessária = peças da compra × metros por peça (ATACADO incluso: é pano do mesmo jeito).
      const metragemTotal = metragem ? effectiveQtdManual * metragem.metrosPorPeca : null;
      // Mínimo da fábrica (China): 20 m por estampa = por item. Seda e nacional ficam fora.
      // "semMetragem" = é China mas não há metros por peça cadastrados, então não dá para conferir.
      const sujeitoMinimo = origemByProduto[produto] === "china";
      const passoGrade = Math.max(1, tamanhosCache[cacheKey]?.tamanhos.length ?? 1);
      const minimoFabrica: MinimoFabricaStatus | "semMetragem" | null = !sujeitoMinimo
        ? null
        : metragem
          ? avaliarMinimoFabrica(effectiveQtdManual, metragem.metrosPorPeca, passoGrade)
          : "semMetragem";
      return { it, match, live, estoque, custoUnit, custoTotal, qtdSugerida, sugestaoAtual, effectiveQtdManual, atacado, qtdParaLojas, metragem, metragemTotal, minimoFabrica };
    });
  }, [items, listaRows, expandirPorCor, liveMetrics, manualDistribuicao, manualDistTamanho, manualState, manualTotalByItemKey, manualDistTamanhoTotalByItemKey, atacadoQtd, comprasTransitoIndex, companyKey, catraca.reconcile, metragemByProduto, origemByProduto, tamanhosCache]);

  // Catraca: junta gravações pendentes e persiste.
  const catracaFreezes = useMemo<CatracaFreeze[]>(() => {
    if (!catraca.enabled) return [];
    const out: CatracaFreeze[] = [];
    for (const r of rowsComputed) {
      const ideal = r.sugestaoAtual?.ideal;
      if (!ideal) continue;
      const produto = r.it.produto.trim();
      const corCat = expandirPorCor ? (r.it.corProduto ?? "").trim() : null;
      const { freeze } = catraca.reconcile(
        ideal,
        buildControleEstoqueItemKey(produto, corCat),
        getCompraTransitoEntries(comprasTransitoIndex, produto, corCat)
      );
      if (freeze) out.push(freeze);
    }
    return out;
  }, [rowsComputed, expandirPorCor, comprasTransitoIndex, catraca.enabled, catraca.reconcile]);

  useEffect(() => catraca.persist(catracaFreezes), [catracaFreezes, catraca.persist]);

  const totals = useMemo(() => {
    const totalItens = rowsComputed.length;
    // Usa qtdSugerida quando disponível, incorporando a diferença no total
    const totalQtdManual = rowsComputed.reduce((s, r) => s + r.effectiveQtdManual, 0);
    const totalCusto = rowsComputed.reduce((s, r) => s + (r.custoTotal ?? 0), 0);
    const totalMetragem = rowsComputed.reduce((s, r) => s + (r.metragemTotal ?? 0), 0);
    const itensComMetragem = rowsComputed.filter((r) => r.metragem).length;
    const minimoChina = { ok: 0, abaixo: 0, semMetragem: 0 };
    for (const r of rowsComputed) {
      if (r.minimoFabrica === null) continue;
      if (r.minimoFabrica === "semMetragem") minimoChina.semMetragem++;
      else if (r.minimoFabrica.atingiu) minimoChina.ok++;
      else minimoChina.abaixo++;
    }
    return { totalItens, totalQtdManual, totalCusto, totalMetragem, itensComMetragem, minimoChina };
  }, [rowsComputed]);

  const existingItemKeys = useMemo(() => new Set(items.map((item) => item.itemKey)), [items]);
  const manualSearchDisplayResults = useMemo(() => {
    if (!doc) return manualSearchResults;
    const seen = new Set<string>();
    return manualSearchResults.filter((produto) => {
      const key = buildItemKey(produto.produto, doc.expandirPorCor ? produto.corProduto : null);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [doc, manualSearchResults]);

  const [estoqueTooltip, setEstoqueTooltip] = useState<null | {
    x: number;
    y: number;
    produto: string;
    corDescricao?: string;
    filiais: Array<{ filial: string; estoque: number }>;
    total: number;
  }>(null);
  const [sugestaoDiffTooltip, setSugestaoDiffTooltip] = useState<null | {
    x: number;
    y: number;
    diffFmt: string;
    explicacao: string;
    qtdSugerida: number;
    qtdManual: number;
    mediaMensal12m: number;
    ritmoMensal60d: number;
    tendenciaTexto: string;
    ajusteDestinoTexto: string;
    transitTotal?: number;
    transitDates?: string[];
  }>(null);
  const [sugestaoSTooltip, setSugestaoSTooltip] = useState<null | {
    x: number;
    y: number;
    qtde12m: number;
    diasComEstoquePositivo: number;
    mesesDisponiveis: number;
    velocidadeAjustada: number;
    estoqueAtual: number;
    limiteDias: number;
    qtdS: number;
    distribuicao?: DestinoCompraFinalParte[];
    transitTotal?: number;
    transitDates?: string[];
  }>(null);
  const [sugestaoETooltip, setSugestaoETooltip] = useState<null | {
    x: number;
    y: number;
    qtde12m: number;
    diasComEstoquePositivo: number;
    diasSemEstoque: number;
    mesesDisponiveis: number;
    velocidadeAjustada: number;
    limiteDias: number;
    qtdE: number;
    distribuicao?: DestinoCompraFinalParte[];
    transitTotal?: number;
    transitDates?: string[];
  }>(null);
  const [sugestaoPOTooltip, setSugestaoPOTooltip] = useState<null | {
    x: number;
    y: number;
    qtde12m: number;
    periodoRef?: string;
    diasComEstoquePositivo: number;
    diasSemEstoque: number;
    velocidadeAjustada: number;
    potencialMensalBruto: number;
    limiteSeguro: number;
    qtdPO: number;
    transitTotal?: number;
    transitDates?: string[];
  }>(null);

  const handleUpdateQtd = async (itemKey: string, qtdManual: number) => {
    const params = new URLSearchParams();
    params.set("company", companyKey);
    await fetch(`/api/controle-estoque/compras-salvas/${compraId}?${params}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemKey, qtdManual }),
    });
    setItems((prev) => prev.map((i) => (i.itemKey === itemKey ? { ...i, qtdManual } : i)));
  };

  const handleRemove = async (itemKey: string) => {
    try {
      const params = new URLSearchParams();
      params.set("company", companyKey);
      const res = await fetch(`/api/controle-estoque/compras-salvas/${compraId}?${params}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ removeItemKey: itemKey }),
      });
      const json = await res.json() as { data?: CompraSalva; error?: string };
      if (!res.ok) {
        throw new Error(json.error ?? "Erro ao remover item");
      }
      if (json.data) {
        setDoc(json.data);
        setItems(json.data.items);
        return;
      }
      setItems((prev) => prev.filter((i) => i.itemKey !== itemKey));
      handleManualTamanhoReset(itemKey);
    } catch (e) {
      window.alert(e instanceof Error ? e.message : "Erro ao remover item");
    }
  };

  const handleAddManualItem = async (produto: ProdutoBuscaManual) => {
    if (!doc) return;

    const corProduto = doc.expandirPorCor ? ((produto.corProduto ?? "").trim() || undefined) : undefined;
    const corDescricao = doc.expandirPorCor
      ? (resolveStrictColorDescription(produto.corProduto, produto.descCor) || undefined)
      : undefined;
    const addItem: CompraSalvaItemRow = {
      itemKey: buildItemKey(produto.produto, corProduto),
      produto: produto.produto,
      corProduto,
      corDescricao,
      descricao: produto.descProduto,
      grade: produto.grade ? String(produto.grade).trim() || undefined : undefined,
      colecao: produto.colecao ? String(produto.colecao).trim() || undefined : undefined,
      qtdManual: 1,
      filialOrigem: resolveCompraSalvaFilialOrigem(items, doc.sourceContextKey),
    };

    const params = new URLSearchParams();
    params.set("company", companyKey);
    setAddingItemKey(addItem.itemKey);

    try {
      const res = await fetch(`/api/controle-estoque/compras-salvas/${compraId}?${params}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ addItem }),
      });
      const json = await res.json() as { error?: string };
      if (!res.ok) {
        throw new Error(json.error ?? "Erro ao adicionar item");
      }

      setItems((prev) => mergeLocalCompraSalvaItems(prev, addItem));
      setDoc((prev) => prev
        ? {
            ...prev,
            items: mergeLocalCompraSalvaItems(prev.items, addItem),
            updatedAt: new Date().toISOString(),
          }
        : prev);
      setManualSearchTerm("");
      setManualSearchResults([]);
      setManualSearchError(null);
    } catch (e) {
      window.alert(e instanceof Error ? e.message : "Erro ao adicionar item");
    } finally {
      setAddingItemKey(null);
    }
  };

  const handleTitleBlur = async () => {
    if (!doc) return;
    const next = titleEdit.trim();
    if (!next) {
      setTitleEdit(doc.title);
      return;
    }
    if (next === doc.title) return;
    const params = new URLSearchParams();
    params.set("company", companyKey);
    await fetch(`/api/controle-estoque/compras-salvas/${compraId}?${params}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: next }),
    });
    setDoc((d) => (d ? { ...d, title: next } : d));
  };

  const handleDeleteCompra = async () => {
    if (!window.confirm("Excluir esta compra salva? Esta ação não pode ser desfeita.")) return;
    const params = new URLSearchParams();
    params.set("company", companyKey);
    const res = await fetch(`/api/controle-estoque/compras-salvas/${compraId}?${params}`, { method: "DELETE" });
    if (res.ok) {
      router.push(listBack);
    }
  };

  const handleExportToTransitDraft = async () => {
    if (!doc || exportingTransitDraft) return;

    const transitItems = rowsComputed
      .map(({ it, estoque, custoUnit, effectiveQtdManual }) => ({
        itemKey: String(it.itemKey ?? ""),
        produto: String(it.produto ?? ""),
        descricao: String(it.descricao ?? it.produto ?? ""),
        corProduto: it.corProduto ? String(it.corProduto) : undefined,
        corDescricao: it.corDescricao ? String(it.corDescricao) : undefined,
        grade: it.grade ? String(it.grade) : undefined,
        dataRecebimento: "",
        quantidade: Math.max(0, Math.round(effectiveQtdManual)),
        custoUnitario: custoUnit > 0 ? Number(custoUnit) : undefined,
        estoqueAtual: estoque != null ? Number(estoque) : undefined,
        status: "rascunho" as const,
      }))
      .filter((item) => item.quantidade > 0);

    if (transitItems.length === 0) {
      window.alert("Essa compra salva nao tem itens com quantidade para exportar.");
      return;
    }

    setExportingTransitDraft(true);
    try {
      const res = await fetch("/api/compras-transito", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          companyKey,
          title: titleEdit.trim() || doc.title,
          items: transitItems,
          draft: true,
          compraSalvaId: compraId,
        }),
      });
      const json = (await res.json()) as { data?: { id?: string }; error?: string };
      if (!res.ok || !json.data?.id) {
        throw new Error(json.error ?? "Erro ao exportar compra para transito");
      }
      router.push(`/${companySlug}/compras-transito?draft=${encodeURIComponent(json.data.id)}`);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "Erro ao exportar compra para transito");
    } finally {
      setExportingTransitDraft(false);
    }
  };

  /**
   * Distribuição por tamanho de cada item de grade fashion — calculada uma vez e usada
   * pela tabela e pelo export, para os dois nunca contarem histórias diferentes.
   * Item fora da grade fashion, ou em modo manual, fica `null` e segue o fluxo agregado.
   */
  const distTamanhoByItemKey = useMemo(() => {
    const mapa: Record<string, DistribuicaoPorTamanho | null> = {};
    for (const { it, qtdParaLojas } of rowsComputed) {
      const produtoK = it.produto.trim();
      const corK = expandirPorCor ? ((it.corProduto ?? "").trim() || undefined) : undefined;
      const vendasKey = `${produtoK}||${corK ?? ""}`;
      const itemState = manualState[it.itemKey];
      const emManual = itemState === "editing" || itemState === "confirmed";
      // Mesma noção de "manual" da tabela: só conta quando o usuário de fato assumiu a
      // distribuição. Aí a escolha dele vence e a regra por tamanho não se mete.
      const isManualFilial = emManual && manualDistribuicao[it.itemKey] !== undefined;
      const manualPorTamanho = emManual ? manualDistTamanho[it.itemKey] : undefined;
      const tamanhoInfo = tamanhosCache[vendasKey];
      const vendasRows = vendasPorFilialCache[vendasKey];
      const temGradeFashion = tamanhoInfo !== undefined && tamanhoInfo.tamanhos.length > 0;

      if (manualPorTamanho && temGradeFashion) {
        // Manual por tamanho: as linhas saem da mão do comprador, sem passar pela regra.
        mapa[it.itemKey] = distribuicaoManualPorTamanho({
          tamanhos: tamanhoInfo.tamanhos,
          porOrdinal: manualPorTamanho,
          companyKey,
        });
      } else if (!isManualFilial && temGradeFashion && vendasRows !== undefined) {
        mapa[it.itemKey] = distribuirPorTamanho({
          // O que foi para o ATACADO nao entra na grade: os tamanhos dividem o resto.
          qtdTotal: qtdParaLojas,
          tamanhos: tamanhoInfo.tamanhos,
          estoquePorFilial: tamanhoInfo.porFilial,
          vendasPorFilial: vendasRows,
          companyKey,
          qtdPorOrdinal: manualTamanhoQtd[it.itemKey],
        });
      } else {
        mapa[it.itemKey] = null;
      }
    }
    return mapa;
  }, [
    rowsComputed,
    expandirPorCor,
    manualState,
    manualDistribuicao,
    manualDistTamanho,
    manualTamanhoQtd,
    tamanhosCache,
    vendasPorFilialCache,
    companyKey,
  ]);

  /**
   * Linhas da compra no mesmo recorte da tela: uma por item e, em peça fashion, mais uma
   * por tamanho. XLSX e PDF partem daqui — fonte única, então os dois arquivos nunca
   * divergem entre si nem da tabela.
   */
  type CompraSalvaExportRow = {
    tipo: "item" | "tamanho";
    produto: string;
    codigoBarra: string;
    descProduto: string;
    corProduto: string;
    descCor: string;
    grade: string;
    colecao: string;
    tamanho: string;
    qtd: number;
    destino: string;
    estoque: number | null;
    metrosPorPeca: number | null;
    metragemTotal: number | null;
    /** Mínimo da fábrica (China, 20 m por estampa): "" para nacional, seda e linha de tamanho. */
    minimoChina: string;
    custoUnit: number | null;
    custoTotal: number | null;
  };

  const buildExportRows = (): CompraSalvaExportRow[] => {
    const fmt2 = (n: number) => n.toLocaleString("pt-BR", { maximumFractionDigits: 0 });

    return rowsComputed.flatMap(({ it, match, estoque, custoUnit, custoTotal, effectiveQtdManual, atacado, qtdParaLojas, metragem, metragemTotal, minimoFabrica }) => {
      const produtoK = it.produto.trim();
      const corK = expandirPorCor ? ((it.corProduto ?? "").trim() || undefined) : undefined;
      const vendasKey = `${produtoK}||${corK ?? ""}`;
      const vendasRows = vendasPorFilialCache[vendasKey];
      const itemState = manualState[it.itemKey] ?? "auto";
      const distTamanho = distTamanhoByItemKey[it.itemKey] ?? null;
      const tamanhoInfo = tamanhosCache[vendasKey];

      // O quadradinho do ATACADO abre o destino: a reserva vem antes da regra, então o
      // arquivo mostra a mesma conta da tela (as linhas de tamanho somam o que sobrou).
      const prefixoAtacado = atacado > 0 ? `${DESTINO_ATACADO_LABEL}: ${fmt2(atacado)} · ` : "";

      let destino: string;
      if (distTamanho) {
        // Peça fashion: o destino real está nas linhas de tamanho logo abaixo — vale tanto
        // para a distribuição da regra quanto para a que o comprador fez à mão.
        destino = prefixoAtacado + (distTamanho.modo === "manual"
          ? "por tamanho, à mão (ver linhas TAMANHO)"
          : "por tamanho (ver linhas TAMANHO)");
      } else if (itemState === "confirmed") {
        const dist = manualDistribuicao[it.itemKey] ?? {};
        const cfg = resolveCompany(companyKey);
        destino = Object.entries(dist)
          .filter(([, qty]) => qty > 0)
          .sort(([a], [b]) => compareFilialDisplayOrder(a, b, cfg))
          .map(([label, qty]) => `${label}: ${fmt2(qty)}`)
          .join(" · ");
      } else {
        destino = vendasRows !== undefined
          ? textoPartesDestino(
              comParteAtacado(
                partesDestinoCompraFinal(qtdParaLojas, vendasRows, companyKey, estoquePorFilialCache[vendasKey], getSharedLimiteDiasReposicao({ linha: match?.linha, subgrupo: match?.subgrupo })),
                atacado
              )
            )
          : "";
      }

      const base = {
        produto: it.produto,
        codigoBarra: match?.codigoBarra ?? "",
        descProduto: it.descricao,
        corProduto: it.corProduto ?? "",
        descCor: it.corDescricao ?? "",
        grade: it.grade ?? "",
        colecao: it.colecao ?? "",
      };

      const linhaItem: CompraSalvaExportRow = {
        ...base,
        tipo: "item",
        tamanho: "",
        qtd: effectiveQtdManual,
        destino,
        estoque: estoque ?? 0,
        metrosPorPeca: metragem?.metrosPorPeca ?? null,
        metragemTotal,
        minimoChina: textoMinimoFabrica(minimoFabrica),
        custoUnit: custoUnit ?? 0,
        custoTotal: custoTotal ?? 0,
      };

      if (!distTamanho) return [linhaItem];

      // Uma linha por tamanho, igual à tela. A coluna TAMANHO separa as quebras da linha
      // do item — somar a quantidade sem filtrar por ela conta a mesma peça duas vezes.
      return [
        linhaItem,
        ...distTamanho.linhas.map((linha): CompraSalvaExportRow => {
          // Estoque do tamanho somando as lojas que recebem fashion — mesmo número da tela.
          const idx = (tamanhoInfo?.tamanhos ?? []).findIndex((t) => t.ordinal === linha.ordinal);
          const estoqueFashion = (tamanhoInfo?.porFilial ?? []).reduce((soma, f) => {
            const label = getFilialLabelForDisplay(resolveCompany(companyKey), f.filial);
            if (!(LOJAS_FASHION as readonly string[]).includes(label)) return soma;
            return soma + Math.max(0, Number(f.porTamanho[idx] ?? 0));
          }, 0);

          return {
            ...base,
            tipo: "tamanho",
            tamanho: linha.label,
            qtd: linha.qtd,
            destino: linha.partes.map((p) => `${p.label}: ${fmt2(p.qtd)}`).join(" · "),
            estoque: estoqueFashion,
            // Metragem fica só na linha do item, igual ao custo: somar a coluna não conta o pano duas vezes.
            metrosPorPeca: null,
            metragemTotal: null,
            minimoChina: "",
            custoUnit: null,
            custoTotal: null,
          };
        }),
      ];
    });
  };

  const exportFileName = () => (doc?.title ?? "compra-salva").replace(/[^\w\-]+/g, "_").slice(0, 80);

  const handleExportXlsx = () => {
    const rowExcel = buildExportRows().map((r) => ({
      PRODUTO: r.produto,
      CODIGO_BARRA: r.codigoBarra,
      DESC_PRODUTO: r.descProduto,
      COR_PRODUTO: r.corProduto,
      DESC_COR_PRODUTO: r.descCor,
      GRADE: r.grade,
      COLECAO: r.colecao,
      TAMANHO: r.tamanho,
      QTD_MANUAL: r.qtd,
      DESTINO: r.destino,
      ESTOQUE_ATUAL: r.tipo === "tamanho" ? "" : (r.estoque ?? 0),
      ...(mostraMetragem
        ? {
            METRAGEM_POR_PECA_M: r.metrosPorPeca ?? "",
            METRAGEM_TOTAL_M: r.metragemTotal != null ? Math.round(r.metragemTotal * 1000) / 1000 : "",
            [`MINIMO_CHINA_${MINIMO_FABRICA_CHINA_METROS}M`]: r.minimoChina.toUpperCase(),
          }
        : {}),
      ...(podeVerCusto
        ? {
            CUSTO_UNIT: r.tipo === "tamanho" ? "" : (r.custoUnit ?? 0),
            CUSTO_TOTAL: r.tipo === "tamanho" ? "" : (r.custoTotal ?? 0),
          }
        : {}),
    }));

    const kpis = [
      { METRICA: "Título", VALOR: doc?.title ?? "" },
      { METRICA: "Empresa", VALOR: companyKey },
      { METRICA: "Itens", VALOR: totals.totalItens },
      { METRICA: "Total Qtd Manual", VALOR: totals.totalQtdManual },
      ...(mostraMetragem
        ? [
            { METRICA: "Metragem necessária (m)", VALOR: Math.round(totals.totalMetragem * 1000) / 1000 },
            { METRICA: `Estampas China com mínimo de ${MINIMO_FABRICA_CHINA_METROS} m`, VALOR: totals.minimoChina.ok },
            { METRICA: `Estampas China abaixo de ${MINIMO_FABRICA_CHINA_METROS} m`, VALOR: totals.minimoChina.abaixo },
            { METRICA: "Estampas China sem metragem cadastrada", VALOR: totals.minimoChina.semMetragem },
          ]
        : []),
      ...(podeVerCusto ? [{ METRICA: "Custo Total", VALOR: totals.totalCusto }] : []),
    ];

    const wsCompra = XLSX.utils.json_to_sheet(rowExcel);
    if (rowExcel.length > 0) {
      // Linha TOTAL no fim, com fórmula (o valor já vai calculado para abrir certo em
      // qualquer leitor). Qtd soma só as linhas de item — as de TAMANHO são quebra delas;
      // metragem e custo ficam vazios nas linhas de tamanho, então SUM direto basta.
      const headers = Object.keys(rowExcel[0]);
      const primeira = 2;
      const ultima = rowExcel.length + 1;
      const linhaTotal = ultima + 1;
      const colDe = (k: string) => XLSX.utils.encode_col(headers.indexOf(k));
      const faixa = (k: string) => `${colDe(k)}${primeira}:${colDe(k)}${ultima}`;
      const put = (k: string, cell: XLSX.CellObject) => {
        if (headers.indexOf(k) >= 0) wsCompra[`${colDe(k)}${linhaTotal}`] = cell;
      };
      put("PRODUTO", { t: "s", v: "TOTAL" });
      put("QTD_MANUAL", { t: "n", v: totals.totalQtdManual, f: `SUMIF(${faixa("TAMANHO")},"",${faixa("QTD_MANUAL")})` });
      put("METRAGEM_TOTAL_M", { t: "n", v: Math.round(totals.totalMetragem * 1000) / 1000, f: `SUM(${faixa("METRAGEM_TOTAL_M")})`, z: "0.00#" });
      put("CUSTO_TOTAL", { t: "n", v: totals.totalCusto, f: `SUM(${faixa("CUSTO_TOTAL")})` });
      const ref = XLSX.utils.decode_range(wsCompra["!ref"] ?? "A1");
      ref.e.r = linhaTotal - 1;
      wsCompra["!ref"] = XLSX.utils.encode_range(ref);
    }

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(kpis), "KPIs");
    XLSX.utils.book_append_sheet(wb, wsCompra, "Compra salva");

    XLSX.writeFile(wb, `${exportFileName()}.xlsx`);
  };

  /**
   * PDF da compra inteira, em texto de verdade (jsPDF + autoTable), A4 paisagem.
   *
   * Antes isto era um print da tela com html2canvas, fatiado à mão em pedaços de bitmap.
   * Compra grande estourava o limite de dimensão de canvas do navegador (~16k-32k px, que
   * ele devolve cortado/em branco sem erro) e a largura saía do elemento na tela — em
   * janela estreita a tabela vinha sem as colunas da direita. Daí o "vez ou outra corta".
   * Aqui o PDF é vetorial: a paginação é do autoTable (cabeçalho repetido em toda página,
   * linha nunca partida no meio), a largura é a da página e não a do navegador, e não
   * existe imagem nenhuma para cortar.
   */
  const handleExportPdf = async () => {
    if (!doc || items.length === 0) return;

    setExportingPdf(true);
    try {
      const [{ jsPDF }, autoTableMod] = await Promise.all([
        import("jspdf"),
        import("jspdf-autotable"),
      ]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const autoTable = (autoTableMod as any).default ?? autoTableMod;

      const rows = buildExportRows();
      const titulo = (doc.title ?? "").trim() || "Compra salva";
      const subtitulo = [
        resolveCompany(companyKey)?.name ?? companyKey,
        `Salva em ${new Date(doc.savedAt).toLocaleString("pt-BR")}`,
        expandirPorCor ? "Por cor" : "Por produto",
        `${totals.totalItens} item(ns)`,
        `${fmt(totals.totalQtdManual)} peça(s)`,
        ...(mostraMetragem ? [`Metragem ${fmtMetros(totals.totalMetragem)}`] : []),
        ...(mostraMetragem && totals.minimoChina.abaixo > 0
          ? [`${totals.minimoChina.abaixo} estampa(s) China abaixo de ${MINIMO_FABRICA_CHINA_METROS} m`]
          : []),
        ...(podeVerCusto ? [`Custo total ${fmtBRL(totals.totalCusto)}`] : []),
      ].join("  ·  ");

      const pdf = new jsPDF({ orientation: "landscape", unit: "mm", format: "a4" });
      const pageWidth = pdf.internal.pageSize.getWidth();
      const pageHeight = pdf.internal.pageSize.getHeight();
      const margin = 8;
      const headerBottom = 21;

      const head = [[
        "Produto",
        "Cor",
        "Grade",
        "Tam.",
        "Qtd",
        "Destino (loja: qtd)",
        "Estoque",
        ...(mostraMetragem ? ["Metragem"] : []),
        ...(podeVerCusto ? ["Custo un.", "Custo total"] : []),
      ]];

      const body = rows.map((r) => {
        const isTamanho = r.tipo === "tamanho";
        // Linha de tamanho leva o código do produto para o leitor amarrá-la ao item mesmo
        // quando a quebra de página separa os dois.
        const produtoCell = isTamanho
          ? `↳ ${r.produto}`
          : [
              r.descProduto || r.produto,
              [r.produto, r.codigoBarra ? `CB ${r.codigoBarra}` : "", r.colecao]
                .filter(Boolean)
                .join(" · "),
            ]
              .filter(Boolean)
              .join("\n");

        return [
          produtoCell,
          isTamanho ? "" : (r.descCor || r.corProduto),
          isTamanho ? "" : r.grade,
          r.tamanho,
          fmt(r.qtd),
          r.destino || "—",
          r.estoque != null ? fmt(r.estoque) : "—",
          ...(mostraMetragem
            ? [isTamanho ? "" : [
                r.metragemTotal != null && r.metrosPorPeca != null
                  ? `${fmtMetros(r.metragemTotal)}
${fmtMetros(r.metrosPorPeca)}/peça`
                  : "—",
                r.minimoChina,
              ].filter(Boolean).join("\n")]
            : []),
          ...(podeVerCusto
            ? [
                isTamanho ? "" : (r.custoUnit && r.custoUnit > 0 ? fmtBRL2(r.custoUnit) : "—"),
                isTamanho ? "" : (r.custoTotal && r.custoTotal > 0 ? fmtBRL(r.custoTotal) : "—"),
              ]
            : []),
        ];
      });

      const foot = [[
        "TOTAL",
        "",
        "",
        "",
        fmt(totals.totalQtdManual),
        `${totals.totalItens} item(ns)`,
        "",
        ...(mostraMetragem ? [fmtMetros(totals.totalMetragem)] : []),
        ...(podeVerCusto ? ["", fmtBRL(totals.totalCusto)] : []),
      ]];

      const columnStyles: Record<number, Record<string, unknown>> = {
        0: { cellWidth: 62, halign: "left" },
        1: { cellWidth: 24, halign: "left" },
        2: { cellWidth: 13, halign: "left" },
        3: { cellWidth: 11, halign: "center", fontStyle: "bold" },
        4: { cellWidth: 12, halign: "right", fontStyle: "bold" },
        5: { halign: "left" }, // Destino: leva toda a largura que sobra da página
        6: { cellWidth: 15, halign: "right" },
      };
      let nextCol = 7;
      if (mostraMetragem) columnStyles[nextCol++] = { cellWidth: 24, halign: "right" };
      if (podeVerCusto) {
        columnStyles[nextCol++] = { cellWidth: 17, halign: "right" };
        columnStyles[nextCol++] = { cellWidth: 20, halign: "right" };
      }

      autoTable(pdf, {
        head,
        body,
        foot,
        startY: headerBottom,
        margin: { top: headerBottom, left: margin, right: margin, bottom: 10 },
        tableWidth: pageWidth - margin * 2,
        rowPageBreak: "avoid",
        showHead: "everyPage",
        showFoot: "lastPage",
        styles: {
          font: "helvetica",
          fontSize: 7,
          cellPadding: 1.6,
          overflow: "linebreak",
          valign: "middle",
          textColor: [31, 41, 55],
          lineColor: [226, 232, 240],
          lineWidth: 0.1,
        },
        headStyles: {
          fillColor: [30, 41, 59],
          textColor: [226, 232, 240],
          fontStyle: "bold",
          fontSize: 6.5,
        },
        footStyles: {
          fillColor: [226, 232, 240],
          textColor: [15, 23, 42],
          fontStyle: "bold",
          fontSize: 7.5,
        },
        alternateRowStyles: { fillColor: [248, 250, 252] },
        columnStyles,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        didParseCell: (data: any) => {
          if (data.section !== "body") return;
          const r = rows[data.row.index];
          if (!r) return;
          if (r.tipo === "tamanho") {
            // Sub-linha de tamanho: mesmo peso visual da tela (recuada, em cinza).
            data.cell.styles.fillColor = [241, 245, 249];
            data.cell.styles.textColor = [71, 85, 105];
            data.cell.styles.fontSize = 6.5;
          } else if (data.column.index === 0) {
            data.cell.styles.fontStyle = "bold";
          }
        },
        didDrawPage: () => {
          pdf.setFont("helvetica", "bold");
          pdf.setFontSize(13);
          pdf.setTextColor(15, 23, 42);
          pdf.text(titulo, margin, 11, { maxWidth: pageWidth - margin * 2 });
          pdf.setFont("helvetica", "normal");
          pdf.setFontSize(8);
          pdf.setTextColor(100, 116, 139);
          pdf.text(subtitulo, margin, 16.5, { maxWidth: pageWidth - margin * 2 });
        },
      });

      // Numeração só no fim: o total de páginas só existe depois da tabela inteira.
      const totalPaginas = pdf.getNumberOfPages();
      const geradoEm = `Gerado em ${new Date().toLocaleString("pt-BR")}`;
      for (let p = 1; p <= totalPaginas; p += 1) {
        pdf.setPage(p);
        pdf.setFont("helvetica", "normal");
        pdf.setFontSize(7.5);
        pdf.setTextColor(148, 163, 184);
        pdf.text(geradoEm, margin, pageHeight - 4);
        pdf.text(`Página ${p} de ${totalPaginas}`, pageWidth - margin, pageHeight - 4, { align: "right" });
      }

      pdf.save(`${exportFileName()}.pdf`);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "Erro ao exportar PDF");
    } finally {
      setExportingPdf(false);
    }
  };

  /**
   * Entra no modo manual. Peça fashion entra JÁ quebrada por tamanho — cada linha de P/M/G
   * ganha seu próprio editor de lojas, partindo do que a regra tinha proposto. Item sem
   * grade fashion (ou sem os dados de tamanho ainda) cai no manual por filial de sempre.
   */
  const startManualEdit = (
    itemKey: string,
    partesDestino: DestinoCompraFinalParte[] | null | undefined,
    distTamanho?: DistribuicaoPorTamanho | null
  ) => {
    const jaEmManual = !!manualState[itemKey];
    const jaTemPorTamanho = manualDistTamanhoRef.current[itemKey] !== undefined;

    if (distTamanho && !jaTemPorTamanho) {
      const porOrdinal: Record<number, Record<string, number>> = {};
      distTamanho.linhas.forEach((linha) => {
        const porLoja: Record<string, number> = {};
        linha.partes.forEach((p) => { porLoja[p.label] = p.qtd; });
        porOrdinal[linha.ordinal] = porLoja;
      });
      manualDistTamanhoRef.current = { ...manualDistTamanhoRef.current, [itemKey]: porOrdinal };
      setManualDistTamanho((prev) => ({ ...prev, [itemKey]: porOrdinal }));
      // Manual por tamanho e manual por filial são excludentes: o de filial não sabe de P/M/G.
      if (manualDistribuicaoRef.current[itemKey] !== undefined) {
        const semFilial = { ...manualDistribuicaoRef.current };
        delete semFilial[itemKey];
        manualDistribuicaoRef.current = semFilial;
        setManualDistribuicao(semFilial);
      }
    } else if (!jaEmManual && !jaTemPorTamanho) {
      const dist: Record<string, number> = {};
      (partesDestino ?? []).forEach((p) => { dist[p.label] = p.qtd; });
      manualDistribuicaoRef.current = { ...manualDistribuicaoRef.current, [itemKey]: dist };
      setManualDistribuicao((prev) => ({ ...prev, [itemKey]: dist }));
    }
    setManualState((prev) => ({ ...prev, [itemKey]: "editing" }));
  };

  const confirmManual = (itemKey: string) => {
    setManualState((prev) => ({ ...prev, [itemKey]: "confirmed" }));
  };

  const cancelManual = (itemKey: string) => {
    setManualState((prev) => { const next = { ...prev }; delete next[itemKey]; return next; });
    setManualDistribuicao((prev) => {
      const next = { ...prev };
      delete next[itemKey];
      manualDistribuicaoRef.current = next;
      return next;
    });
    setManualDistTamanho((prev) => {
      const next = { ...prev };
      delete next[itemKey];
      manualDistTamanhoRef.current = next;
      return next;
    });
  };

  const handleManualFilialDelta = (itemKey: string, filial: string, delta: number) => {
    const itemDist = { ...(manualDistribuicaoRef.current[itemKey] ?? {}) };
    itemDist[filial] = Math.max(0, (itemDist[filial] ?? 0) + delta);
    const total = sumDistribuicaoManual(itemDist);
    manualDistribuicaoRef.current = { ...manualDistribuicaoRef.current, [itemKey]: itemDist };
    setManualDistribuicao((prev) => ({ ...prev, [itemKey]: itemDist }));
    setItems((prev) => prev.map((i) => (i.itemKey === itemKey ? { ...i, qtdManual: total } : i)));
    void handleUpdateQtd(itemKey, total);
  };

  const handleManualFilialSet = (itemKey: string, filial: string, value: number) => {
    const itemDist = { ...(manualDistribuicaoRef.current[itemKey] ?? {}) };
    itemDist[filial] = Math.max(0, Math.round(value));
    const total = sumDistribuicaoManual(itemDist);
    manualDistribuicaoRef.current = { ...manualDistribuicaoRef.current, [itemKey]: itemDist };
    setManualDistribuicao((prev) => ({ ...prev, [itemKey]: itemDist }));
    setItems((prev) => prev.map((i) => (i.itemKey === itemKey ? { ...i, qtdManual: total } : i)));
    void handleUpdateQtd(itemKey, total);
  };

  /**
   * Grava a distribuição manual de UM tamanho e mantém a Qtd do item igual à soma de tudo —
   * a mesma conta do manual por filial, só uma dimensão mais fundo. A reserva de ATACADO
   * entra por cima: ela não está em nenhum tamanho, mas foi comprada.
   */
  const aplicarManualDistTamanho = (
    itemKey: string,
    ordinal: number,
    porLoja: Record<string, number>
  ) => {
    const doItem = { ...(manualDistTamanhoRef.current[itemKey] ?? {}), [ordinal]: porLoja };
    const next = { ...manualDistTamanhoRef.current, [itemKey]: doItem };
    manualDistTamanhoRef.current = next;
    setManualDistTamanho(next);
    const somaTamanhos = Object.values(doItem).reduce((soma, loja) => soma + sumDistribuicaoManual(loja), 0);
    const total = somaTamanhos + Math.max(0, Math.round(Number(atacadoQtdRef.current[itemKey] ?? 0)));
    setItems((prev) => prev.map((i) => (i.itemKey === itemKey ? { ...i, qtdManual: total } : i)));
    void handleUpdateQtd(itemKey, total);
  };

  const handleManualDistTamanhoDelta = (
    itemKey: string,
    ordinal: number,
    filial: string,
    delta: number
  ) => {
    const porLoja = { ...(manualDistTamanhoRef.current[itemKey]?.[ordinal] ?? {}) };
    porLoja[filial] = Math.max(0, (porLoja[filial] ?? 0) + delta);
    aplicarManualDistTamanho(itemKey, ordinal, porLoja);
  };

  const handleManualDistTamanhoSet = (
    itemKey: string,
    ordinal: number,
    filial: string,
    value: number
  ) => {
    const porLoja = { ...(manualDistTamanhoRef.current[itemKey]?.[ordinal] ?? {}) };
    const bruto = Number(value);
    porLoja[filial] = Math.max(0, Math.round(Number.isFinite(bruto) ? bruto : 0));
    aplicarManualDistTamanho(itemKey, ordinal, porLoja);
  };

  const handleManualDistTamanhoAddFilial = (itemKey: string, ordinal: number, filial: string) => {
    const porLoja = { ...(manualDistTamanhoRef.current[itemKey]?.[ordinal] ?? {}) };
    if (filial in porLoja) return;
    porLoja[filial] = 0;
    // Filial nova entra com 0: não muda a Qtd, só abre a linha para o comprador digitar.
    const doItem = { ...(manualDistTamanhoRef.current[itemKey] ?? {}), [ordinal]: porLoja };
    const next = { ...manualDistTamanhoRef.current, [itemKey]: doItem };
    manualDistTamanhoRef.current = next;
    setManualDistTamanho(next);
  };

  /**
   * Trava a quantidade de um tamanho (o comprador digitou 3 no P). Os tamanhos livres
   * redividem o que sobra da Qtd do item — a soma das linhas nunca deixa de bater com ela.
   * Se as travas passarem da Qtd, é a Qtd que sobe: quem digitou 4 no P quer 4 no P.
   */
  const handleManualTamanhoSet = (
    itemKey: string,
    ordinal: number,
    value: number,
    /** Qtd que está na grade — já sem o que foi separado para o ATACADO. */
    qtdAtualItem: number,
    tamanhosNaGrade: number
  ) => {
    const bruto = Number(value);
    const qtd = Math.max(0, Math.round(Number.isFinite(bruto) ? bruto : 0));
    const doItem = { ...(manualTamanhoQtdRef.current[itemKey] ?? {}), [ordinal]: qtd };
    const next = { ...manualTamanhoQtdRef.current, [itemKey]: doItem };
    manualTamanhoQtdRef.current = next;
    setManualTamanhoQtd(next);

    // A Qtd do item segue as travas em dois casos: quando elas passam dela, e quando a
    // grade toda está travada (aí não sobra tamanho livre para absorver a diferença).
    const somaTravada = Object.values(doItem).reduce((soma, v) => soma + v, 0);
    const gradeTodaTravada = tamanhosNaGrade > 0 && Object.keys(doItem).length >= tamanhosNaGrade;
    if (somaTravada > qtdAtualItem || (gradeTodaTravada && somaTravada !== qtdAtualItem)) {
      // A reserva de ATACADO continua fora da grade: a Qtd do item é a grade mais ela.
      const total = somaTravada + Math.max(0, Math.round(Number(atacadoQtdRef.current[itemKey] ?? 0)));
      setItems((prev) => prev.map((i) => (i.itemKey === itemKey ? { ...i, qtdManual: total } : i)));
      void handleUpdateQtd(itemKey, total);
    }
  };

  /** Solta a trava de um tamanho: ele volta a entrar na divisão da grade fechada. */
  const handleManualTamanhoLimpar = (itemKey: string, ordinal: number) => {
    const doItem = { ...(manualTamanhoQtdRef.current[itemKey] ?? {}) };
    delete doItem[ordinal];
    const next = { ...manualTamanhoQtdRef.current };
    if (Object.keys(doItem).length > 0) next[itemKey] = doItem;
    else delete next[itemKey];
    manualTamanhoQtdRef.current = next;
    setManualTamanhoQtd(next);
  };

  /** Solta todas as travas do item — a grade volta 100% automática (fechada). */
  const handleManualTamanhoReset = (itemKey: string) => {
    const next = { ...manualTamanhoQtdRef.current };
    delete next[itemKey];
    manualTamanhoQtdRef.current = next;
    setManualTamanhoQtd(next);
  };

  /**
   * Grava a reserva de ATACADO do item.
   *
   * No automático a peça só troca de destino: `teto` é a Qtd do item, a reserva sai do total
   * antes da regra e a Qtd não muda — 10 peças com 1 no atacado viram a mesma distribuição
   * de sempre sobre 9. No manual por tamanho as lojas já estão fixas na mão do comprador,
   * então a reserva entra por cima (`somaTamanhos`) e a Qtd do item sobe junto.
   */
  const handleAtacadoSet = (
    itemKey: string,
    valor: number,
    { teto, somaTamanhos }: { teto: number | null; somaTamanhos: number | null }
  ) => {
    const bruto = Number(valor);
    let qtd = Math.max(0, Math.round(Number.isFinite(bruto) ? bruto : 0));
    if (teto !== null) qtd = Math.min(qtd, Math.max(0, Math.round(teto)));

    const next = { ...atacadoQtdRef.current };
    if (qtd > 0) next[itemKey] = qtd;
    else delete next[itemKey];
    atacadoQtdRef.current = next;
    setAtacadoQtd(next);

    if (somaTamanhos !== null) {
      const total = Math.max(0, Math.round(somaTamanhos)) + qtd;
      setItems((prev) => prev.map((i) => (i.itemKey === itemKey ? { ...i, qtdManual: total } : i)));
      void handleUpdateQtd(itemKey, total);
      return;
    }

    // Grade com tamanho travado à mão: se a reserva não cabe junto com as travas, quem sobe
    // é a Qtd — mesma regra de sempre (quem digitou 4 no P quer 4 no P).
    if (teto !== null) {
      const travas = manualTamanhoQtdRef.current[itemKey];
      const somaTravada = Object.values(travas ?? {}).reduce(
        (soma, v) => soma + Math.max(0, Math.round(Number(v) || 0)),
        0
      );
      if (somaTravada > 0 && somaTravada + qtd > Math.max(0, Math.round(teto))) {
        const total = somaTravada + qtd;
        setItems((prev) => prev.map((i) => (i.itemKey === itemKey ? { ...i, qtdManual: total } : i)));
        void handleUpdateQtd(itemKey, total);
      }
    }
  };

  const handleManualAddFilial = (itemKey: string, filial: string) => {
    setManualDistribuicao((prev) => {
      const current = prev[itemKey] ?? {};
      if (filial in current) return prev;
      const next = { ...prev, [itemKey]: { ...current, [filial]: 0 } };
      manualDistribuicaoRef.current = next;
      return next;
    });
  };

  return (
    <div className={styles.wrapper}>
      <div className={styles.pageToolbar}>
        <Link href={listBack} className={styles.backButton}>
          ← Compras salvas
        </Link>
      </div>

      <div className={styles.headerCard}>
        <div className={styles.header}>
          <div className={styles.headerLeft}>
            <div className={styles.iconWrapper}>
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M19 21l-7-5-7 5V5a2 2 0 012-2h10a2 2 0 012 2z" />
              </svg>
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              {!doc && loading && <h1 className={styles.title}>Carregando compra…</h1>}
              {doc && (
                <>
                  <label className={styles.subtitle} htmlFor="compra-salva-titulo" style={{ display: "block", marginBottom: 6 }}>
                    Título
                  </label>
                  <input
                    id="compra-salva-titulo"
                    type="text"
                    style={{
                      display: "block",
                      width: "100%",
                      maxWidth: 520,
                      fontSize: 20,
                      fontWeight: 700,
                      color: "#0f172a",
                      border: "1px solid #e2e8f0",
                      borderRadius: 8,
                      padding: "10px 14px",
                      marginBottom: 8,
                    }}
                    value={titleEdit}
                    onChange={(e) => setTitleEdit(e.target.value)}
                    onBlur={() => { void handleTitleBlur(); }}
                  />
                  <p className={styles.subtitle}>
                    Salva em {new Date(doc.savedAt).toLocaleString("pt-BR")} · {expandirPorCor ? "Por cor" : "Por produto"}
                  </p>
                </>
              )}
            </div>
          </div>
          <div className={styles.headerActions}>
            <button type="button" className={styles.dangerButton} onClick={() => { void handleDeleteCompra(); }}>
              Excluir compra
            </button>
          </div>
        </div>
      </div>

      {loading && <div className={styles.loading}>Carregando...</div>}
      {error && <div className={styles.error}>{error}</div>}

      {!loading && !error && doc && (
        <div>
          <div className={styles.summaryCard} style={{ justifyContent: "space-between" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 32, flexWrap: "wrap" }}>
              <div className={styles.summaryItem}>
                <span className={styles.summaryLabel}>Itens</span>
                <span className={styles.summaryValueNeutral}>{totals.totalItens}</span>
              </div>
              <div className={styles.summaryDivider} />
              <div className={styles.summaryItem}>
                <span className={styles.summaryLabel}>Total Qtd</span>
                <span className={styles.summaryValue}>{fmt(totals.totalQtdManual)}</span>
              </div>
              {mostraMetragem && (
                <>
                  <div className={styles.summaryDivider} />
                  <div
                    className={styles.summaryItem}
                    title={`Soma de Qtd × metros por peça dos ${totals.itensComMetragem} item(ns) com metragem cadastrada. Itens sem metragem não entram.`}
                  >
                    <span className={styles.summaryLabel}>Metragem necessária</span>
                    <span className={styles.summaryValue}>{fmtMetros(totals.totalMetragem)}</span>
                  </div>
                  {totals.minimoChina.ok + totals.minimoChina.abaixo + totals.minimoChina.semMetragem > 0 && (
                    <>
                      <div className={styles.summaryDivider} />
                      <div
                        className={styles.summaryItem}
                        title={`Fábrica da China exige ${MINIMO_FABRICA_CHINA_METROS} m por estampa (cada item = produto × cor). Entra quem não tem o "C" no nome; seda fica fora da regra.`}
                      >
                        <span className={styles.summaryLabel}>Mínimo China ({MINIMO_FABRICA_CHINA_METROS} m/estampa)</span>
                        <span style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 2 }}>
                          {totals.minimoChina.ok > 0 && (
                            <span className={styles.minimoChinaOk}>✓ {totals.minimoChina.ok} ok</span>
                          )}
                          {totals.minimoChina.abaixo > 0 && (
                            <span className={styles.minimoChinaFalta}>⚠ {totals.minimoChina.abaixo} abaixo</span>
                          )}
                          {totals.minimoChina.semMetragem > 0 && (
                            <span className={styles.minimoChinaSemMetragem}>{totals.minimoChina.semMetragem} sem metragem</span>
                          )}
                        </span>
                      </div>
                    </>
                  )}
                </>
              )}
              {podeVerCusto && (
                <>
                  <div className={styles.summaryDivider} />
                  <div className={styles.summaryItem}>
                    <span className={styles.summaryLabel}>Custo total (referência)</span>
                    <span className={styles.summaryValue}>{fmtBRL(totals.totalCusto)}</span>
                  </div>
                </>
              )}
            </div>
            <div className={styles.exportActions} ref={exportMenuRef}>
              <button
                type="button"
                className={styles.exportBtn}
                onClick={() => { void handleExportToTransitDraft(); }}
                disabled={exportingTransitDraft || items.length === 0}
              >
                {exportingTransitDraft ? "Exportando..." : "Exportar para transito"}
              </button>
              <button
                type="button"
                className={`${styles.exportBtn} ${styles.exportMenuToggle}`}
                disabled={items.length === 0}
                onClick={() => setExportMenuOpen((prev) => !prev)}
                aria-expanded={exportMenuOpen}
                aria-haspopup="menu"
                aria-label="Abrir menu de exportacao"
              >
                <span className={styles.exportMenuLabel}>Exportar</span>
                <span className={`${styles.exportCaret}${exportMenuOpen ? ` ${styles.exportCaretOpen}` : ""}`}>v</span>
                {/* Só o aviso de progresso — o rótulo do botão é o "Exportar" acima. */}
                {exportingPdf ? <span className={styles.exportMenuLabel}>Exportando PDF…</span> : null}
              </button>
              {exportMenuOpen && (
                <div className={styles.exportDropdown} role="menu">
                  <button
                    type="button"
                    className={styles.exportMenuItem}
                    onClick={() => {
                      setExportMenuOpen(false);
                      handleExportXlsx();
                    }}
                  >
                    Exportar XLSX
                  </button>
                  <button
                    type="button"
                    className={styles.exportMenuItem}
                    disabled={exportingPdf}
                    onClick={() => {
                      setExportMenuOpen(false);
                      void handleExportPdf();
                    }}
                  >
                    {exportingPdf ? "Exportando PDF..." : "Exportar PDF"}
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className={styles.manualProductPanel}>
            <div className={styles.manualProductPanelHeader}>
              <div>
                <div className={styles.manualProductPanelTitle}>Adicionar produto manualmente</div>
                <div className={styles.manualProductPanelHint}>
                  Busque por codigo, nome ou codigo de barras.
                </div>
              </div>
            </div>
            <input
              type="text"
              className={styles.manualProductSearchInput}
              placeholder="Buscar por codigo, nome ou codigo de barras..."
              value={manualSearchTerm}
              onChange={(e) => setManualSearchTerm(e.target.value)}
            />
            {manualSearchLoading && (
              <div className={styles.manualProductStatus}>Buscando produtos...</div>
            )}
            {manualSearchError && (
              <div className={styles.manualProductError}>{manualSearchError}</div>
            )}
            {!manualSearchLoading && !manualSearchError && manualSearchTerm.trim().length >= 2 && manualSearchDisplayResults.length === 0 && (
              <div className={styles.manualProductStatus}>Nenhum produto encontrado.</div>
            )}
            {manualSearchDisplayResults.length > 0 && (
              <div className={styles.manualProductResults}>
                {manualSearchDisplayResults.map((produto) => {
                  const resultItemKey = buildItemKey(
                    produto.produto,
                    doc.expandirPorCor ? produto.corProduto : null
                  );
                  const jaExiste = existingItemKeys.has(resultItemKey);
                  const corDescricao = resolveStrictColorDescription(produto.corProduto, produto.descCor);
                  return (
                    <div key={resultItemKey} className={styles.manualProductResultRow}>
                      <div className={styles.manualProductResultMain}>
                        <div className={styles.productName}>{produto.descProduto || produto.produto}</div>
                        <div className={styles.productCode}>{produto.produto}</div>
                        {doc.expandirPorCor && corDescricao && (
                          <div className={styles.productCode}>{corDescricao}</div>
                        )}
                        {produto.codigoBarra && (
                          <div className={styles.productCode}>CB: {produto.codigoBarra}</div>
                        )}
                      </div>
                      <button
                        type="button"
                        className={styles.manualProductAddBtn}
                        onClick={() => { void handleAddManualItem(produto); }}
                        disabled={addingItemKey === resultItemKey}
                      >
                        {addingItemKey === resultItemKey ? "Adicionando..." : jaExiste ? "+1" : "Adicionar"}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {items.length === 0 ? (
            <div className={styles.empty}>Nenhum item nesta compra.</div>
          ) : (
            <div className={styles.tableCard}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Produto</th>
                    <th className={styles.right}>Qtd</th>
                    <th>Destino</th>
                    <th className={styles.right}>Estoque</th>
                    {mostraMetragem && <th className={styles.right}>Metragem</th>}
                    {podeVerCusto && <th className={styles.right}>Custo Unit.</th>}
                    {podeVerCusto && <th className={styles.right}>Custo Total</th>}
                    <th style={{ width: 60 }} />
                  </tr>
                </thead>
                <tbody>
                  {rowsComputed.map(({ it, match, live, estoque, custoUnit, custoTotal, qtdSugerida, sugestaoAtual, effectiveQtdManual, atacado, qtdParaLojas, metragem, metragemTotal, minimoFabrica }) => {
                    const itemManualState = manualState[it.itemKey] ?? "auto";
                    const isEditing = itemManualState === "editing";
                    const isConfirmed = itemManualState === "confirmed";
                    const isManual = isEditing || isConfirmed;
                    const produtoK = it.produto.trim();
                    const corK = expandirPorCor ? ((it.corProduto ?? "").trim() || undefined) : undefined;
                    const vendasKey = `${produtoK}||${corK ?? ""}`;
                    const vendasRowsK = vendasPorFilialCache[vendasKey];
                    const estoqueRowsK = estoquePorFilialCache[vendasKey];
                    // A regra roda sobre o que sobrou depois da reserva de ATACADO; o
                    // quadradinho do atacado entra nas partes so na hora de comparar,
                    // exportar e semear o modo manual (na tela ele tem seu proprio controle).
                    const partesLojas =
                      vendasRowsK === undefined
                        ? undefined
                        : partesDestinoCompraFinal(qtdParaLojas, vendasRowsK, companyKey, estoqueRowsK, getSharedLimiteDiasReposicao({ linha: match?.linha, subgrupo: match?.subgrupo }));
                    const partesDestino = partesLojas === undefined ? undefined : comParteAtacado(partesLojas, atacado);
                    const partesDestinoSugerido =
                      vendasRowsK === undefined || qtdSugerida === null
                        ? undefined
                        : comParteAtacado(
                            partesDestinoCompraFinal(Math.max(0, qtdSugerida - atacado), vendasRowsK, companyKey, estoqueRowsK, getSharedLimiteDiasReposicao({ linha: match?.linha, subgrupo: match?.subgrupo })),
                            atacado
                          );

                    // ── Peça fashion (grade com P, M ou G): quebra em uma linha por tamanho ──
                    // A quantidade salva continua mandando; a regra só reparte entre as 4 lojas
                    // que recebem fashion, cobrindo o mínimo por tamanho antes da performance.
                    // Em modo manual a distribuição do usuário vence, como sempre.
                    const tamanhoInfo = tamanhosCache[vendasKey];
                    const distTamanho = distTamanhoByItemKey[it.itemKey] ?? null;
                    // Manual de peça fashion: a mão do comprador desce até o tamanho, então as
                    // linhas de P/M/G continuam na tela — cada uma com seu editor de lojas.
                    const manualPorTamanho = isManual && distTamanho?.modo === "manual";
                    // Quadradinho do ATACADO: no automatico ele carrega peca da regra para a
                    // reserva (a Qtd nao muda); no manual por tamanho a mao ja fixou as lojas,
                    // entao a reserva soma por cima e a Qtd do item sobe junto.
                    const atacadoControl = (
                      <AtacadoQtdControl
                        qtd={atacado}
                        onSet={(valor) =>
                          handleAtacadoSet(
                            it.itemKey,
                            valor,
                            manualPorTamanho
                              ? { teto: null, somaTamanhos: manualDistTamanhoTotalByItemKey[it.itemKey] ?? 0 }
                              : { teto: effectiveQtdManual, somaTamanhos: null }
                          )
                        }
                      />
                    );

                    return (
                    <React.Fragment key={it.itemKey}>
                      <tr>
                        <td>
                          <div className={styles.productName}>{it.descricao || it.produto}</div>
                          <div className={styles.productCode}>{it.produto}</div>
                          {it.corDescricao && <div className={styles.productCode}>{it.corDescricao}</div>}
                          {(it.grade || match?.grade) && (
                            <div className={styles.productCode}>Grade: {it.grade || match?.grade}</div>
                          )}
                          {it.colecao && <div className={styles.productCode}>Coleção: {it.colecao}</div>}
                          {mostraSubgrupo && (subgrupoByProduto[produtoK] || match?.subgrupo) && (
                            <div className={styles.productCode}>
                              Subgrupo: {subgrupoByProduto[produtoK] || match?.subgrupo}
                            </div>
                          )}
                        </td>
                        <td className={styles.right}>
                          {isManual ? (
                            <span className={styles.qtyManualTotal}>{fmt(effectiveQtdManual)}</span>
                          ) : (
                            <input
                              className={styles.qtyInput}
                              type="number"
                              value={effectiveQtdManual}
                              min={0}
                              /* Peça fashion anda de grade em grade: 6 → 9 → 12 numa P/M/G. */
                              step={distTamanho ? distTamanho.tamanhosNaGrade : 1}
                              onChange={(e) => {
                                const v = Math.max(0, Math.round(Number(e.target.value ?? 0)));
                                setItems((prev) => prev.map((x) => (x.itemKey === it.itemKey ? { ...x, qtdManual: v } : x)));
                              }}
                              onBlur={() => { void handleUpdateQtd(it.itemKey, effectiveQtdManual); }}
                            />
                          )}
                          {distTamanho && distTamanho.modo === "grade" && (
                            <div className={styles.gradeNota}>
                              {/* A soma dos tamanhos é a Qtd do item. Só desencontra com trava
                                  manual em toda a grade e Qtd mexida depois — aí avisa. */}
                              {distTamanho.qtdDistribuida !== effectiveQtdManual && (
                                <span
                                  className={styles.gradeAbertaAviso}
                                  title={`As linhas de tamanho somam ${fmt(distTamanho.qtdDistribuida)} e a Qtd deste item é ${fmt(effectiveQtdManual)}. Solte uma trava (↺) ou ajuste a Qtd para os dois voltarem a bater.`}
                                >
                                  tamanhos somam {fmt(distTamanho.qtdDistribuida)}
                                </span>
                              )}
                              {distTamanho.temTravaManual ? (
                                <>
                                  <span
                                    className={styles.gradeTravaBadge}
                                    title="Algum tamanho está com a quantidade travada à mão. Os tamanhos livres dividem o que sobra da Qtd."
                                  >
                                    tamanho à mão
                                  </span>
                                  <button
                                    type="button"
                                    className={styles.manualToggleBtn}
                                   
                                    onClick={() => handleManualTamanhoReset(it.itemKey)}
                                    title="Soltar todas as travas e voltar à grade fechada automática"
                                  >
                                    ↺ grade
                                  </button>
                                </>
                              ) : !distTamanho.fechaGrade ? (
                                <span
                                  className={styles.gradeAbertaAviso}
                                  title={`Peça fashion é comprada em grade fechada: a quantidade tem que ser múltiplo de ${distTamanho.tamanhosNaGrade} para dar a mesma quantidade em cada tamanho. Com ${fmt(effectiveQtdManual)} peças a grade não fecha e o resto vai para os tamanhos mais descobertos.`}
                                >
                                  não fecha grade de {distTamanho.tamanhosNaGrade}
                                </span>
                              ) : null}
                            </div>
                          )}
                        </td>
                        <td className={styles.destinoCell}>
                          {isEditing ? (
                            /* ── Estado: editando ── */
                            <div>
                              {manualPorTamanho ? (
                                /* Peça fashion: o editor de lojas está em cada linha de tamanho. */
                                <div className={styles.destinoCellInner}>
                                  <span className={styles.destinoPorTamanhoNota}>
                                    editando por tamanho ↓
                                  </span>
                                  {atacadoControl}
                                </div>
                              ) : (
                                <ManualDestinoEditor
                                  distribuicao={manualDistribuicao[it.itemKey] ?? {}}
                                  allFiliais={filialOptions}
                                  onDelta={(filial, delta) => handleManualFilialDelta(it.itemKey, filial, delta)}
                                  onSet={(filial, value) => handleManualFilialSet(it.itemKey, filial, value)}
                                  onAddFilial={(filial) => handleManualAddFilial(it.itemKey, filial)}
                                />
                              )}
                              <div className={styles.manualEditActions}>
                                <button
                                  type="button"
                                  className={styles.manualConfirmBtn}
                                  onClick={() => confirmManual(it.itemKey)}
                                >
                                  Confirmar ✓
                                </button>
                                <button
                                  type="button"
                                  className={styles.manualCancelBtn}
                                  onClick={() => cancelManual(it.itemKey)}
                                >
                                  Cancelar
                                </button>
                              </div>
                            </div>
                          ) : isConfirmed ? (
                            /* ── Estado: manual confirmado — visual igual ao auto ── */
                            <div>
                              <div className={styles.destinoCellInner}>
                                {manualPorTamanho ? (
                                  <>
                                    <span className={styles.destinoPorTamanhoNota}>
                                      por tamanho ↓
                                      <span className={styles.gradeTravaBadge} title="Distribuição feita à mão, tamanho por tamanho.">
                                        à mão
                                      </span>
                                    </span>
                                    {atacadoControl}
                                  </>
                                ) : (() => {
                                  const cfg = resolveCompany(companyKey);
                                  const manualPartes: DestinoCompraFinalParte[] = Object.entries(manualDistribuicao[it.itemKey] ?? {})
                                    .filter(([, qty]) => qty > 0)
                                    .map(([label, qtd]) => ({ label, qtd }))
                                    .sort((a, b) => compareFilialDisplayOrder(a.label, b.label, cfg));
                                  return manualPartes.length > 0
                                    ? <DestinoCompraFinalBadges partes={manualPartes} />
                                    : <span style={{ color: "#94a3b8", fontSize: 12 }}>Sem distribuição</span>;
                                })()}
                              </div>
                              <div className={styles.manualConfirmedActions}>
                                <button
                                  type="button"
                                  className={styles.manualToggleBtn}
                                  onClick={() => startManualEdit(it.itemKey, partesDestino, distTamanho)}
                                >
                                  Editar
                                </button>
                                <button
                                  type="button"
                                  className={styles.manualToggleBtn}
                                  onClick={() => cancelManual(it.itemKey)}
                                  title="Voltar ao modo automático"
                                >
                                  → Auto
                                </button>
                              </div>
                            </div>
                          ) : (
                            /* ── Estado: automático (padrão) ── */
                            <div>
                              <div className={styles.destinoCellInner}>
                                {distTamanho !== null ? (
                                  <span className={styles.destinoPorTamanhoNota}>
                                    por tamanho ↓
                                    {distTamanho.faltaTotalMinimos > distTamanho.qtdDistribuida && (
                                      <span
                                        className={styles.destinoFaltaMinimo}
                                        title={`As 4 lojas fashion precisam de ${distTamanho.faltaTotalMinimos} peças só para ter o mínimo por tamanho (3 em Oscar, 1 nas outras). A quantidade desta compra cobre ${distTamanho.qtdDistribuida}.`}
                                      >
                                        faltam {distTamanho.faltaTotalMinimos - distTamanho.qtdDistribuida} p/ o mínimo
                                      </span>
                                    )}
                                  </span>
                                ) : partesLojas === undefined
                                  ? "…"
                                  : partesLojas === null
                                    ? (atacado > 0 ? null : "—")
                                    : <DestinoCompraFinalBadges partes={partesLojas} />}
                                {atacadoControl}
                                {(live === undefined || sugestaoAtual.ideal) ? (
                                  <span style={{ marginLeft: 6 }}>
                                    <CompraIdealCell
                                      ideal={sugestaoAtual.ideal}
                                      loading={live === undefined}
                                      cor={it.corProduto}
                                    />
                                  </span>
                                ) : null}
                                {qtdSugerida !== null && qtdSugerida !== effectiveQtdManual && (() => {
                                  const diff = qtdSugerida - effectiveQtdManual;
                                  const diffFmt = `${diff > 0 ? "+" : ""}${diff}`;
                                  const explicacao =
                                    diff > 0
                                      ? "Sugestão atual maior que a quantidade salva"
                                      : "Sugestão atual menor que a quantidade salva";
                                  const total12m = (vendasRowsK ?? []).reduce((s, r) => s + (r.qtde12m ?? 0), 0);
                                  const total60d = (vendasRowsK ?? []).reduce((s, r) => s + (r.qtde60d ?? 0), 0);
                                  const mediaMensal12m = total12m / 12;
                                  const ritmoMensal60d = total60d / 2;
                                  const tendenciaTexto =
                                    mediaMensal12m <= 0
                                      ? "Sem base de vendas para tendência."
                                      : ritmoMensal60d >= mediaMensal12m
                                        ? `Ritmo recente acima/igual da média (${ritmoMensal60d.toFixed(1)} vs ${mediaMensal12m.toFixed(1)} un/mês).`
                                        : `Ritmo recente abaixo da média (${ritmoMensal60d.toFixed(1)} vs ${mediaMensal12m.toFixed(1)} un/mês).`;
                                  const ajusteDestinoTexto =
                                    partesDestinoSugerido === undefined
                                      ? "Destino: aguardando dados de vendas por filial."
                                      : resumirAjusteEntreDestinos(partesDestino ?? null, partesDestinoSugerido);
                                  return (
                                    <span
                                      className={`${styles.badgeS} ${diff > 0 ? styles.badgeSDiffUp : styles.badgeSDiffDown}`}
                                      style={{ width: "auto", padding: "0 6px" }}
                                      aria-label={`Delta sugestão ${diffFmt}`}
                                      onMouseEnter={(e) => {
                                        setSugestaoDiffTooltip({
                                          x: e.clientX,
                                          y: e.clientY,
                                          diffFmt,
                                          explicacao,
                                          qtdSugerida,
                                          qtdManual: effectiveQtdManual,
                                          mediaMensal12m,
                                          ritmoMensal60d,
                                          tendenciaTexto,
                                          ajusteDestinoTexto,
                                          transitTotal: sugestaoAtual.transitTotal || undefined,
                                          transitDates: sugestaoAtual.transitDates,
                                        });
                                      }}
                                      onMouseLeave={() => setSugestaoDiffTooltip(null)}
                                    >
                                      Sug {diffFmt}
                                    </span>
                                  );
                                })()}
                              </div>
                              <div className={styles.manualConfirmedActions}>
                                <button
                                  type="button"
                                  className={styles.manualToggleBtn}
                                  onClick={() => startManualEdit(it.itemKey, partesDestino, distTamanho)}
                                  title={
                                    distTamanho
                                      ? "Editar à mão a distribuição de cada tamanho (P, M, G) por filial"
                                      : "Editar distribuição por filial manualmente"
                                  }
                                >
                                  Manual
                                </button>
                              </div>
                            </div>
                          )}
                        </td>
                        <td
                          className={styles.right}
                          onMouseEnter={(e) => {
                            if (estoque == null) return;
                            const produto = (it.produto ?? "").trim();
                            const corProduto = expandirPorCor ? ((it.corProduto ?? "").trim() || null) : null;
                            const cacheKey = `${produto}||${corProduto ?? ""}`;
                            const cached = estoquePorFilialCache[cacheKey];
                            const show = (filiais: Array<{ filial: string; estoque: number }>) => {
                              const total = filiais.reduce((s, f) => s + Math.max(0, f.estoque ?? 0), 0);
                              setEstoqueTooltip({
                                x: e.clientX,
                                y: e.clientY,
                                produto,
                                corDescricao: expandirPorCor ? it.corDescricao : undefined,
                                filiais,
                                total,
                              });
                            };
                            if (cached) {
                              show(cached);
                              return;
                            }
                            const params = new URLSearchParams();
                            params.set("company", companyKey);
                            params.set("produto", produto);
                            if (corProduto) params.set("corProduto", corProduto);
                            fetchEstoquePorFilial(params)
                              .then((data) => {
                                setEstoquePorFilialCache((prev) => ({ ...prev, [cacheKey]: data }));
                                show(data);
                              })
                              .catch(() => show([]));
                          }}
                          onMouseLeave={() => setEstoqueTooltip(null)}
                        >
                          {estoque != null ? fmt(estoque) : "—"}
                        </td>
                        {mostraMetragem && (
                          <td
                            className={`${styles.right} ${metragem ? styles.qtdSugerida : styles.qtdSugeridaZero}`}
                            title={metragem ? `${metragem.regraLabel}: ${fmtMetros(metragem.metrosPorPeca)} por peça` : "Sem metragem cadastrada para este produto"}
                          >
                            {metragem && metragemTotal != null ? (
                              <>
                                {fmtMetros(metragemTotal)}
                                <div style={{ fontSize: 11, fontWeight: 400, opacity: 0.7 }}>
                                  {fmtMetros(metragem.metrosPorPeca)}/peça
                                </div>
                              </>
                            ) : "—"}
                            {minimoFabrica !== null && (
                              <div style={{ marginTop: 3 }}>
                                <span
                                  className={
                                    minimoFabrica === "semMetragem"
                                      ? styles.minimoChinaSemMetragem
                                      : minimoFabrica.atingiu
                                        ? styles.minimoChinaOk
                                        : styles.minimoChinaFalta
                                  }
                                  title={
                                    minimoFabrica === "semMetragem"
                                      ? `Estampa China: a fábrica exige ${MINIMO_FABRICA_CHINA_METROS} m por estampa, mas este produto não tem metros por peça cadastrados — não dá para conferir.`
                                      : minimoFabrica.atingiu
                                        ? `Estampa China: atingiu o mínimo de ${MINIMO_FABRICA_CHINA_METROS} m da fábrica.`
                                        : `Estampa China: a fábrica exige ${MINIMO_FABRICA_CHINA_METROS} m por estampa. Faltam ${fmtMetros(minimoFabrica.faltamMetros)} — ${fmt(minimoFabrica.faltamPecas)} peça(s) a mais.`
                                  }
                                >
                                  {minimoFabrica !== "semMetragem" && !minimoFabrica.atingiu ? "⚠ " : minimoFabrica !== "semMetragem" ? "✓ " : ""}
                                  {textoMinimoFabrica(minimoFabrica)}
                                </span>
                              </div>
                            )}
                          </td>
                        )}
                        {podeVerCusto && (
                          <td className={`${styles.right} ${custoUnit > 0 ? styles.qtdSugerida : styles.qtdSugeridaZero}`}>
                            {custoUnit > 0 ? fmtBRL2(custoUnit) : "—"}
                          </td>
                        )}
                        {podeVerCusto && (
                          <td className={`${styles.right} ${custoTotal > 0 ? styles.qtdSugerida : styles.qtdSugeridaZero}`}>
                            {custoTotal > 0 ? fmtBRL(custoTotal) : "—"}
                          </td>
                        )}
                        <td className={styles.right}>
                          <button
                            type="button"
                            className={styles.removeBtn}
                            onClick={() => { void handleRemove(it.itemKey); }}
                            title="Remover"
                            aria-label="Remover"
                          >
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M3 6h18" />
                              <path d="M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2" />
                              <path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6" />
                              <path d="M10 11v6" />
                              <path d="M14 11v6" />
                            </svg>
                          </button>
                        </td>
                      </tr>

                      {/* ── Uma linha por tamanho (peça fashion) ──
                          A soma das Qtd destas linhas é exatamente a Qtd do item acima. */}
                      {distTamanho?.linhas.map((linha) => {
                        const estoqueFashion = (tamanhoInfo?.porFilial ?? []).reduce((soma, f) => {
                          const label = getFilialLabelForDisplay(resolveCompany(companyKey), f.filial);
                          if (!(LOJAS_FASHION as readonly string[]).includes(label)) return soma;
                          const idx = (tamanhoInfo?.tamanhos ?? []).findIndex((t) => t.ordinal === linha.ordinal);
                          return soma + Math.max(0, Number(f.porTamanho[idx] ?? 0));
                        }, 0);

                        return (
                          <tr key={`${it.itemKey}-${linha.ordinal}`} className={styles.tamanhoRow}>
                            <td>
                              <span className={styles.tamanhoLabel}>{linha.label}</span>
                            </td>
                            <td className={styles.right}>
                              {/* Quantidade do tamanho — editar aqui trava o P (ou M, ou G) e
                                  redivide os tamanhos livres dentro da mesma Qtd do item.
                                  No manual por tamanho a quantidade é a soma das lojas ao lado,
                                  então aqui ela só é exibida (mexer é no editor de lojas). */}
                              {manualPorTamanho ? (
                                <span
                                  className={styles.tamanhoQtd}
                                  title={`Soma das lojas do tamanho ${linha.label}.`}
                                >
                                  {fmt(linha.qtd)}
                                </span>
                              ) : (
                                <div className={styles.tamanhoQtdWrap}>
                                  <input
                                    className={`${styles.tamanhoQtdInput} ${linha.origemQtd === "manual" ? styles.tamanhoQtdInputTravado : ""}`}
                                    type="number"
                                    min={0}
                                    value={linha.qtd}
                                    aria-label={`Quantidade do tamanho ${linha.label}`}
                                    title={
                                      linha.origemQtd === "manual"
                                        ? `Tamanho ${linha.label} travado à mão em ${fmt(linha.qtd)}.`
                                        : `Cota da grade fechada. Digite para travar o tamanho ${linha.label} — os outros redividem o que sobra.`
                                    }
                                    onChange={(e) =>
                                      handleManualTamanhoSet(
                                        it.itemKey,
                                        linha.ordinal,
                                        Number(e.target.value ?? 0),
                                        qtdParaLojas,
                                        distTamanho.tamanhosNaGrade
                                      )
                                    }
                                    onFocus={(e) => e.currentTarget.select()}
                                  />
                                  {linha.origemQtd === "manual" && (
                                    <button
                                      type="button"
                                      className={styles.tamanhoTravaBtn}
                                     
                                      onClick={() => handleManualTamanhoLimpar(it.itemKey, linha.ordinal)}
                                      title={`Soltar a trava do ${linha.label} e voltar à grade fechada`}
                                      aria-label={`Soltar a trava do tamanho ${linha.label}`}
                                    >
                                      ↺
                                    </button>
                                  )}
                                </div>
                              )}
                            </td>
                            <td className={styles.destinoCell}>
                              {manualPorTamanho && isEditing ? (
                                /* Mesmo editor do manual por filial, só que dentro deste tamanho. */
                                <ManualDestinoEditor
                                  distribuicao={manualDistTamanho[it.itemKey]?.[linha.ordinal] ?? {}}
                                  allFiliais={filialOptions}
                                  onDelta={(filial, delta) => handleManualDistTamanhoDelta(it.itemKey, linha.ordinal, filial, delta)}
                                  onSet={(filial, value) => handleManualDistTamanhoSet(it.itemKey, linha.ordinal, filial, value)}
                                  onAddFilial={(filial) => handleManualDistTamanhoAddFilial(it.itemKey, linha.ordinal, filial)}
                                />
                              ) : linha.partes.length > 0 ? (
                                <DestinoCompraFinalBadges partes={linha.partes} />
                              ) : (
                                <span className={styles.tamanhoSemDestino}>
                                  {manualPorTamanho
                                    ? "sem distribuição"
                                    : distTamanho.qtdDistribuida >= distTamanho.faltaTotalMinimos
                                      ? "lojas já têm o mínimo"
                                      : "sem quantidade sobrando"}
                                </span>
                              )}
                            </td>
                            <td
                              className={styles.right}
                              title="Estoque deste tamanho somando as 4 lojas que recebem fashion"
                            >
                              <span className={styles.tamanhoQtd}>{fmt(estoqueFashion)}</span>
                            </td>
                            {mostraMetragem && <td className={styles.right} />}
                            {podeVerCusto && <td className={styles.right} />}
                            {podeVerCusto && <td className={styles.right} />}
                            <td />
                          </tr>
                        );
                      })}
                    </React.Fragment>
                    );
                  })}
                </tbody>
                {/* Total da compra — fica grudado no rodapé enquanto a tabela rola. Qtd e
                    metragem somam só as linhas de item (as de tamanho já estão dentro delas). */}
                <tfoot>
                  <tr className={styles.compraTotalRow}>
                    <td>TOTAL · {totals.totalItens} item(ns)</td>
                    <td className={styles.right}>{fmt(totals.totalQtdManual)}</td>
                    <td />
                    <td />
                    {mostraMetragem && (
                      <td
                        className={styles.right}
                        title={`Soma da metragem dos ${totals.itensComMetragem} item(ns) com metragem cadastrada`}
                      >
                        {fmtMetros(totals.totalMetragem)}
                      </td>
                    )}
                    {podeVerCusto && <td />}
                    {podeVerCusto && <td className={styles.right}>{fmtBRL(totals.totalCusto)}</td>}
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </div>
      )}

      {estoqueTooltip && doc && (() => {
        const flipUp =
          typeof window !== "undefined" && estoqueTooltip.y > window.innerHeight * 0.55;
        const style: React.CSSProperties = flipUp
          ? { left: estoqueTooltip.x + 12, top: estoqueTooltip.y - 12, transform: "translateY(-100%)" }
          : { left: estoqueTooltip.x + 12, top: estoqueTooltip.y + 12 };
        return (
        <div
          className={styles.tooltipEstoque}
          style={style}
        >
          <div className={styles.tooltipEstoqueHeader}>Estoque por filial</div>
          <div className={styles.tooltipEstoqueMeta}><strong>Produto:</strong> {estoqueTooltip.produto}</div>
          {estoqueTooltip.corDescricao && (
            <div className={styles.tooltipEstoqueMeta}><strong>Cor:</strong> {estoqueTooltip.corDescricao}</div>
          )}
          <div className={styles.tooltipDivider} />
          {estoqueTooltip.filiais.length === 0 ? (
            <div className={styles.tooltipLine}>Sem dados de estoque por filial.</div>
          ) : (
            <>
              <div className={styles.tooltipEstoqueFiliais}>
                {estoqueTooltip.filiais.map((f) => (
                  <React.Fragment key={f.filial}>
                    <span className={styles.tooltipEstoqueFilialNome} title={f.filial.trim()}>
                      {filialLabelCurta(f.filial)}
                    </span>
                    <span className={`${styles.tooltipEstoqueFilialQtd}${f.estoque < 0 ? ` ${styles.negative}` : ""}`}>
                      {fmt(f.estoque)}
                    </span>
                  </React.Fragment>
                ))}
              </div>
              <div className={styles.tooltipEstoqueTotal}>
                <span>Total</span>
                <span>{fmt(estoqueTooltip.total)}</span>
              </div>
            </>
          )}
        </div>
        );
      })()}
      {sugestaoDiffTooltip && (
        <div
          className={styles.tooltipEstoque}
          style={{ left: sugestaoDiffTooltip.x + 12, top: sugestaoDiffTooltip.y + 12 }}
        >
          <div className={styles.tooltipEstoqueHeader}>Delta da sugestão</div>
          <div className={styles.tooltipLine}>
            <strong>Resultado:</strong> {sugestaoDiffTooltip.diffFmt}
          </div>
          <div className={styles.tooltipLine}>{sugestaoDiffTooltip.explicacao}</div>
          <div className={styles.tooltipDivider} />
          <div className={styles.tooltipLine}>
            <strong>Sugerido atual:</strong> {fmt(sugestaoDiffTooltip.qtdSugerida)}
          </div>
          <div className={styles.tooltipLine}>
            <strong>Salvo manual:</strong> {fmt(sugestaoDiffTooltip.qtdManual)}
          </div>
          <div className={styles.tooltipDivider} />
          <div className={styles.tooltipLine}>
            <strong>Media 12m:</strong> {sugestaoDiffTooltip.mediaMensal12m.toFixed(1)} un/mes
          </div>
          <div className={styles.tooltipLine}>
            <strong>Ritmo 60d:</strong> {sugestaoDiffTooltip.ritmoMensal60d.toFixed(1)} un/mes
          </div>
          <div className={styles.tooltipLine}>{sugestaoDiffTooltip.tendenciaTexto}</div>
          <div className={styles.tooltipDivider} />
          <div className={styles.tooltipLine}>
            <strong>Como ajustar por filial:</strong>
          </div>
          <div className={styles.tooltipLine}>{sugestaoDiffTooltip.ajusteDestinoTexto}</div>
          {sugestaoDiffTooltip.transitTotal ? (
            <>
              <div className={styles.tooltipDivider} />
              <div className={styles.tooltipLine}>
                <strong style={{ color: "#0f766e" }}>+{fmt(sugestaoDiffTooltip.transitTotal)} em trânsito</strong>
              </div>
              {sugestaoDiffTooltip.transitDates?.map((label) => (
                <div key={label} className={styles.tooltipLine} style={{ color: "#0f766e", fontSize: 11 }}>
                  {label}
                </div>
              ))}
            </>
          ) : null}
        </div>
      )}
      {sugestaoSTooltip && (
        <div
          className={styles.metricTooltip}
          style={getTooltipViewportPosition(sugestaoSTooltip.x, sugestaoSTooltip.y)}
        >
          <div className={styles.metricTooltipTitle}>S → {fmt(sugestaoSTooltip.qtdS)} un</div>
          <div className={styles.metricTooltipLine} style={{ fontSize: 11, color: "#64748b", marginBottom: 4 }}>
            Produto sem estoque. Velocidade calculada nos dias com venda disponível.
          </div>
          <div className={styles.metricTooltipDivider} />
          <div className={styles.metricTooltipLine} style={{ display: "flex", justifyContent: "space-between", gap: 16 }}>
            <span>Velocidade</span><span><strong>{sugestaoSTooltip.velocidadeAjustada.toFixed(1)} un/mês</strong></span>
          </div>
          <div className={styles.metricTooltipLine} style={{ display: "flex", justifyContent: "space-between", gap: 16 }}>
            <span>Estoque</span><span><strong>{fmt(sugestaoSTooltip.estoqueAtual)} un</strong></span>
          </div>
          <div className={styles.metricTooltipLine} style={{ display: "flex", justifyContent: "space-between", gap: 16 }}>
            <span>Alvo</span><span>{sugestaoSTooltip.limiteDias} dias</span>
          </div>
          {sugestaoSTooltip.distribuicao && sugestaoSTooltip.distribuicao.length > 0 ? (
            <>
              <div className={styles.metricTooltipDivider} />
              <div className={styles.metricTooltipLine} style={{ fontSize: 11, color: "#64748b", marginBottom: 4 }}>Por loja (proporcional)</div>
              {sugestaoSTooltip.distribuicao.map((filial) => (
                <div key={filial.label} className={styles.metricTooltipLine} style={{ display: "flex", justifyContent: "space-between", gap: 16 }}>
                  <span>{filial.label}</span><strong>{fmt(filial.qtd)} un</strong>
                </div>
              ))}
            </>
          ) : null}
          {sugestaoSTooltip.transitTotal ? (
            <>
              <div className={styles.metricTooltipDivider} />
              <div className={styles.metricTooltipLine} style={{ color: "#0f766e" }}>
                <strong>+{fmt(sugestaoSTooltip.transitTotal)} em trânsito</strong>
              </div>
              {sugestaoSTooltip.transitDates?.map((label) => (
                <div key={label} className={styles.metricTooltipLine} style={{ color: "#0d9488", fontSize: 11 }}>
                  {label}
                </div>
              ))}
            </>
          ) : null}
        </div>
      )}
      {sugestaoETooltip && (
        <div
          className={styles.metricTooltip}
          style={getTooltipViewportPosition(sugestaoETooltip.x, sugestaoETooltip.y)}
        >
          <div className={styles.metricTooltipTitle}>E → {fmt(sugestaoETooltip.qtdE)} un</div>
          <div className={styles.metricTooltipLine} style={{ fontSize: 11, color: "#64748b", marginBottom: 4 }}>
            Produto zerado. Velocidade estimada do período com estoque disponível.
          </div>
          <div className={styles.metricTooltipDivider} />
          <div className={styles.metricTooltipLine} style={{ display: "flex", justifyContent: "space-between", gap: 16 }}>
            <span>Velocidade</span><span><strong>{sugestaoETooltip.velocidadeAjustada.toFixed(1)} un/mês</strong></span>
          </div>
          <div className={styles.metricTooltipLine} style={{ display: "flex", justifyContent: "space-between", gap: 16 }}>
            <span>Alvo</span><span>{sugestaoETooltip.limiteDias} dias</span>
          </div>
          {sugestaoETooltip.distribuicao && sugestaoETooltip.distribuicao.length > 0 ? (
            <>
              <div className={styles.metricTooltipDivider} />
              <div className={styles.metricTooltipLine} style={{ fontSize: 11, color: "#64748b", marginBottom: 4 }}>Por loja (proporcional)</div>
              {sugestaoETooltip.distribuicao.map((filial) => (
                <div key={filial.label} className={styles.metricTooltipLine} style={{ display: "flex", justifyContent: "space-between", gap: 16 }}>
                  <span>{filial.label}</span><strong>{fmt(filial.qtd)} un</strong>
                </div>
              ))}
            </>
          ) : null}
          {sugestaoETooltip.transitTotal ? (
            <>
              <div className={styles.metricTooltipDivider} />
              <div className={styles.metricTooltipLine} style={{ color: "#0f766e" }}>
                <strong>+{fmt(sugestaoETooltip.transitTotal)} em trânsito</strong>
              </div>
              {sugestaoETooltip.transitDates?.map((label) => (
                <div key={label} className={styles.metricTooltipLine} style={{ color: "#0d9488", fontSize: 11 }}>
                  {label}
                </div>
              ))}
            </>
          ) : null}
        </div>
      )}
      {sugestaoPOTooltip && (
        <div
          className={styles.metricTooltip}
          style={getTooltipViewportPosition(sugestaoPOTooltip.x, sugestaoPOTooltip.y)}
        >
          <div className={styles.metricTooltipTitle} style={{ color: "#059669" }}>
            {(sugestaoPOTooltip.limiteSeguro ?? 0) > 0 ? "Potencial Oculto (PO)" : "Histórico Curto (PO)"}
          </div>
          {(sugestaoPOTooltip.limiteSeguro ?? 0) > 0 && (
            <div className={styles.metricTooltipLine} style={{ fontSize: 11, color: "#64748b", marginBottom: 4 }}>
              Vendeu bem em período curto e ficou sem estoque.
            </div>
          )}
          {sugestaoPOTooltip.qtde12m != null && sugestaoPOTooltip.diasComEstoquePositivo != null && (
            <div className={styles.metricTooltipLine} style={{ fontSize: 11 }}>
              Vendas: {sugestaoPOTooltip.qtde12m} un em {Math.round(sugestaoPOTooltip.diasComEstoquePositivo)} dias c/ estoque
              {sugestaoPOTooltip.velocidadeAjustada != null && (
                <>
                  <span style={{ color: "#94a3b8" }}> | </span>
                  <strong>{sugestaoPOTooltip.velocidadeAjustada.toFixed(0)} un/mês</strong>
                </>
              )}
            </div>
          )}
          {(sugestaoPOTooltip.diasSemEstoque ?? 0) > 0 && (
            <div className={styles.metricTooltipLine} style={{ fontSize: 11, color: "#64748b" }}>
              {Math.round(sugestaoPOTooltip.diasSemEstoque ?? 0)} dias sem estoque
              {sugestaoPOTooltip.periodoRef ? ` (${sugestaoPOTooltip.periodoRef})` : ""}
            </div>
          )}
          {sugestaoPOTooltip.transitTotal ? (
            <>
              <div className={styles.metricTooltipDivider} />
              <div className={styles.metricTooltipLine} style={{ color: "#0f766e" }}>
                <strong>+{fmt(sugestaoPOTooltip.transitTotal)} em trânsito</strong>
              </div>
              {sugestaoPOTooltip.transitDates?.map((label) => (
                <div key={label} className={styles.metricTooltipLine} style={{ color: "#0d9488", fontSize: 11 }}>
                  {label}
                </div>
              ))}
            </>
          ) : null}
        </div>
      )}

    </div>
  );
}
