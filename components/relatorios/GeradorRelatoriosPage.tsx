"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import DateRangeFilter, { type DateRangeValue } from "@/components/filters/DateRangeFilter";
import FilialFilter from "@/components/filters/FilialFilter";
import MultiSelectFilter, { type MultiSelectOption } from "@/components/filters/MultiSelectFilter";
import { useAuth } from "@/components/auth/AuthContext";
import {
  resolveCompany,
  getOperationalFilials,
  getFilialLabelForDisplay,
  compareFilialDisplayOrder,
  type CompanyKey,
} from "@/lib/config/company";
import { getCurrentMonthRange, formatDateForQuery } from "@/lib/utils/date";
import { exportRelatorioXlsx } from "@/lib/utils/exportRelatorioXlsx";
import { exportCompraSugeridaAbcXlsx, buildCompraSugeridaFileHint } from "@/lib/utils/exportCompraSugeridaAbcXlsx";
import { exportClientesFilialXlsx } from "@/lib/utils/exportClientesFilialXlsx";
import { exportEstoqueRedeXlsx } from "@/lib/utils/exportEstoqueRedeXlsx";
import { exportRelatorioAbasXlsx } from "@/lib/utils/exportRelatorioAbasXlsx";
import { ABA_DIMENSOES, getAbaDimensao, type AbaDimensaoId } from "@/lib/reports/abas";
import { ESTOQUE_REDE_ID } from "@/lib/reports/estoque-rede";
import {
  COMPRA_FILIAL_COL_PREFIX,
  COMPRA_LENS_PRESET_COLUMNS,
  COMPRA_SUGERIDA_ABC_ID,
  COMPRA_TRANSFER_LENS_COLUMNS,
  GIRO_LABEL_RE,
  buildGiroLabel,
} from "@/lib/reports/compra-sugerida-abc";
import { CLIENTES_FILIAL_ID, FILIAL_COMPRAS_COL_PREFIX } from "@/lib/reports/clientes-filial";
import {
  PROJECAO_JANELAS_MESES,
  PROJECAO_JANELA_DEFAULT,
  PROJECAO_MES_COL_PREFIX,
  PROJECAO_VENDAS_ID,
} from "@/lib/reports/projecao-vendas";
import { CUSTOS_DEFEITOS_ID } from "@/lib/reports/custos-defeitos";
import { ESTOQUE_INVENTARIO_ID } from "@/lib/reports/estoque-inventario";
import EstoqueInventarioPanel from "@/components/relatorios/EstoqueInventarioPanel";
import { exportProjecaoVendasXlsx } from "@/lib/utils/exportProjecaoVendasXlsx";
import { exportCustosDefeitosXlsx } from "@/lib/utils/exportCustosDefeitosXlsx";
import { exportTicketsXlsx } from "@/lib/utils/exportTicketsXlsx";
import { TICKETS_ID } from "@/lib/reports/tickets";
import { VENDAS_POR_PRECO_ID } from "@/lib/reports/vendas-por-preco";
import { exportVendasPorPrecoXlsx } from "@/lib/utils/exportVendasPorPrecoXlsx";
import {
  RANKING_CANAL_FIELD,
  RANKING_VENDEDORES_ID,
  SIDE_LOJAS,
  SIDE_PRODUTOS,
  SIDE_VENDEDOR_PRODUTO,
  VENDEDOR_OUTROS_COL,
  VENDEDOR_PRODUTO_COL_PREFIX,
} from "@/lib/reports/ranking-vendedores";
import { exportRankingVendedoresXlsx } from "@/lib/utils/exportRankingVendedoresXlsx";
import { exportRankingSimplesXlsx } from "@/lib/utils/exportRankingSimplesXlsx";
import { CMV_ID, CMV_SIDE_INFO, CMV_SIDE_ITENS } from "@/lib/reports/cmv";
import { exportCmvXlsx } from "@/lib/utils/exportCmvXlsx";
import {
  CONTAS_RECEBER_ID,
  CR_SIDE_CONFERENCIA,
  CR_SIDE_INFO,
  CR_SIDE_OUTROS,
  CR_SIDE_VENDAS,
} from "@/lib/reports/contas-receber";
import { exportContasReceberXlsx } from "@/lib/utils/exportContasReceberXlsx";
import { formatData, formatDataVenda, formatDiasAcabar, formatDiasParado } from "@/lib/reports/format";
import { getDefaultPresets, getReportMeta, REPORT_TYPES, VENDAS_FATURAMENTO_ID } from "@/lib/reports/registry";
import { computeExtraSources, getEditorExtraColumns } from "@/lib/reports/column-sources";
import type {
  ColumnType,
  ReportColumnDef,
  ReportPresetDef,
  ReportRow,
  ReportSummaryMetric,
} from "@/lib/reports/types";
import type { ReportPreset } from "@/lib/types/report-preset";

import styles from "./GeradorRelatoriosPage.module.css";

interface GeradorRelatoriosPageProps {
  companyKey: CompanyKey;
  companyName: string;
}

/** Coluna no editor de estrutura: ordem do array = ordem exibida. */
interface WorkingColumn {
  key: string;
  label: string;
  enabled: boolean;
}

type SortDir = "asc" | "desc";

const SYNTHETIC_NEW = "__new__";
/** Prefixo das chaves das colunas dinâmicas de estoque por filial (espelha o backend). */
const FILIAL_COL_PREFIX = "ESTOQUE_FILIAL::";
/** Prefixos das chaves das colunas dinâmicas de venda/qtde por filial (espelha o backend). */
const VENDA_FILIAL_COL_PREFIX = "VENDA_FILIAL::";
const QTD_FILIAL_COL_PREFIX = "QTD_FILIAL::";

// ---------- helpers ----------

function buildWorkingColumns(
  catalog: ReportColumnDef[],
  presetColumns: { key: string; label: string }[]
): WorkingColumn[] {
  const presetKeys = presetColumns.map((c) => c.key);
  const inPreset = presetColumns
    .filter((c) => catalog.some((cat) => cat.key === c.key))
    .map((c) => ({ key: c.key, label: c.label, enabled: true }));
  const rest = catalog
    .filter((c) => !presetKeys.includes(c.key))
    .map((c) => ({ key: c.key, label: c.defaultLabel, enabled: false }));
  return [...inPreset, ...rest];
}

/**
 * Liga/desliga as colunas da lente de transferência (Transferência + Compra líquida) na
 * estrutura de colunas. Desligada por padrão: o relatório sai só com a compra bruta por loja.
 * Quando ligada, as colunas entram logo após "Custo total" (antes das colunas por loja).
 */
function withTransferLensColumns(cols: WorkingColumn[], on: boolean): WorkingColumn[] {
  const lensPresetKeys = new Set(COMPRA_LENS_PRESET_COLUMNS.map((c) => c.key));
  const without = cols.filter((c) => !lensPresetKeys.has(c.key));
  if (!on) {
    // Voltam para o fim da lista, desligadas (como qualquer coluna fora do preset).
    return [
      ...without,
      ...COMPRA_LENS_PRESET_COLUMNS.map((c) => ({ key: c.key, label: c.label, enabled: false })),
    ];
  }
  const lens: WorkingColumn[] = COMPRA_LENS_PRESET_COLUMNS.map((c) => ({
    key: c.key,
    label: c.label,
    enabled: true,
  }));
  const anchor = without.findIndex((c) => c.key === "CUSTO_TOTAL");
  const at = anchor >= 0 ? anchor + 1 : without.length;
  return [...without.slice(0, at), ...lens, ...without.slice(at)];
}

function colTypeOf(catalog: ReportColumnDef[], key: string): ColumnType {
  return catalog.find((c) => c.key === key)?.type ?? "text";
}

function formatCell(value: ReportRow[string], type: ColumnType): string {
  if (type === "dataVenda") return formatDataVenda(value);
  if (type === "date") return formatData(value);
  if (type === "diasParado") return formatDiasParado(value);
  if (type === "diasAcabar") return formatDiasAcabar(value);
  if (value === null || value === undefined || value === "") return "";
  if (type === "text") return String(value);
  const num = Number(value);
  if (!Number.isFinite(num)) return String(value);
  if (type === "currency") {
    return num.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  }
  if (type === "percent") {
    return `${num.toLocaleString("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 2 })}%`;
  }
  if (type === "int") {
    return num.toLocaleString("pt-BR", { maximumFractionDigits: 0 });
  }
  return num.toLocaleString("pt-BR", { maximumFractionDigits: 2 });
}

/**
 * Valor em reais digitado no formato brasileiro: "1.000" → 1000, "1.500,50" → 1500.5,
 * "1500.5" → 1500.5. Vazio, zero ou inválido → null (sem corte).
 */
function parseValorReais(raw: string): number | null {
  let t = raw.trim().replace(/^R\$\s*/i, "").replace(/\s/g, "");
  if (!t) return null;
  if (t.includes(",")) t = t.replace(/\./g, "").replace(",", ".");
  else if (/^\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, "");
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function isNumericType(type: ColumnType): boolean {
  // datas alinham/ordenam como texto (ISO ordena cronologicamente); diasParado é numérico.
  return type !== "text" && type !== "dataVenda" && type !== "date";
}

function formatKpi(value: number, format: ReportSummaryMetric["format"]): string {
  if (!Number.isFinite(value)) return "—";
  if (format === "currency") {
    return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  }
  if (format === "int") {
    return value.toLocaleString("pt-BR", { maximumFractionDigits: 0 });
  }
  return value.toLocaleString("pt-BR", { maximumFractionDigits: 2 });
}

// ---------- component ----------

export default function GeradorRelatoriosPage({
  companyKey,
  companyName,
}: GeradorRelatoriosPageProps) {
  const { user } = useAuth();

  const initialRange = useMemo<DateRangeValue>(() => {
    const r = getCurrentMonthRange();
    return { startDate: r.start, endDate: r.end };
  }, []);

  // Tipo de análise (por ora só vendas por faturamento).
  const [reportTypeId, setReportTypeId] = useState<string>(VENDAS_FATURAMENTO_ID);
  const meta = useMemo(() => getReportMeta(reportTypeId), [reportTypeId]);
  const catalog = useMemo<ReportColumnDef[]>(() => meta?.columns ?? [], [meta]);
  // Catálogo do editor = colunas da base + colunas "cross" de outras análises (misturar).
  const editorCatalog = useMemo<ReportColumnDef[]>(() => {
    const baseKeys = new Set(catalog.map((c) => c.key));
    return [...catalog, ...getEditorExtraColumns(reportTypeId, baseKeys)];
  }, [catalog, reportTypeId]);
  const supports = (f: string) => meta?.supportedFilters.includes(f as never) ?? false;
  /** Análise que recebe uma LISTA de produtos (chips) em vez de um produto só. */
  const supportsProdutosMulti = supports("produtos");
  /**
   * Custos de defeitos: a entrada não são filtros, é a LISTA COLADA de peças (uma por
   * linha, repetição = quantidade). A tela troca o painel de filtros pelo campo da lista.
   */
  const isCustosDefeitos = reportTypeId === CUSTOS_DEFEITOS_ID;
  /** Estoque inventário: só escolhe lojas e baixa o arquivo — sem filtros, colunas nem tabela. */
  const isInventario = reportTypeId === ESTOQUE_INVENTARIO_ID;

  // Filtros
  const [range, setRange] = useState<DateRangeValue>(initialRange);
  const [filial, setFilial] = useState<string | null>(null);
  // Estoque por filial: uma ou mais filiais (rótulo = cabeçalho da coluna). Vazio = todas.
  const [estoqueFiliais, setEstoqueFiliais] = useState<string[]>([]);
  // Mesmas filiais/rótulos que viram coluna em fetchEstoqueRede (Ibirapuera fica fora).
  const estoqueFilialOptions = useMemo(() => {
    const cfg = resolveCompany(companyKey);
    const labels = new Set<string>();
    for (const f of getOperationalFilials(cfg, "inventory")) {
      const label = getFilialLabelForDisplay(cfg, f);
      if (label.trim().toUpperCase() !== "IBIRAPUERA") labels.add(label);
    }
    return Array.from(labels).sort((a, b) => compareFilialDisplayOrder(a, b, cfg));
  }, [companyKey]);
  const [grupos, setGrupos] = useState<string[]>([]);
  const [linhas, setLinhas] = useState<string[]>([]);
  const [subgrupos, setSubgrupos] = useState<string[]>([]);
  const [grades, setGrades] = useState<string[]>([]);
  const [colecoes, setColecoes] = useState<string[]>([]);
  const [cores, setCores] = useState<string[]>([]);
  const [tipos, setTipos] = useState<string[]>([]);
  // Filtro opcional de dias parado (análise Produtos Parados): valor + modo.
  const [diasParadoValor, setDiasParadoValor] = useState<string>("");
  const [diasParadoModo, setDiasParadoModo] = useState<"lte" | "gte">("gte");
  // Valor mínimo do ticket (análise Vendas por preço), digitado em R$ ("1.000", "1500,50").
  const [valorMinimoTicket, setValorMinimoTicket] = useState<string>("");
  // CMV: fonte do e-commerce da Scarf Me (uma só). Padrão Linx = notas já faturadas.
  const [cmvEcomFonte, setCmvEcomFonte] = useState<"linx" | "shopify">("linx");
  const [incluirZerados, setIncluirZerados] = useState(false);
  const [incluirNegativos, setIncluirNegativos] = useState(false);
  // Lente de transferência da Compra sugerida por Curva ABC (opt-in, sempre inicia desligada):
  // adiciona as colunas "Transferência" e "Compra líquida" ao preset.
  const [considerarTransferencias, setConsiderarTransferencias] = useState(false);
  // Produtos agrupados da Compra sugerida por Curva ABC: LIGADO por padrão. Com os membros
  // soltos, cada código do grupo pede reposição ignorando o estoque dos irmãos e a lista
  // infla — igual à Curva ABC, o grupo vira uma linha só com o nome cadastrado.
  const [agruparProdutos, setAgruparProdutos] = useState(true);
  // Preset "Faturamento em abas": dimensão que quebra o XLSX em abas ("" = automático,
  // escolhe o filtro com mais valores marcados).
  const [abaDimensao, setAbaDimensao] = useState<"" | AbaDimensaoId>("");
  // Filtro por grupo de fornecedor (só NERD).
  const [fornecedor, setFornecedor] = useState<string>("");
  const [fornecedoresOpts, setFornecedoresOpts] = useState<Array<{ id: string; nome: string }>>([]);

  // Opções dinâmicas
  const [optGrupos, setOptGrupos] = useState<string[]>([]);
  const [optLinhas, setOptLinhas] = useState<string[]>([]);
  const [optSubgrupos, setOptSubgrupos] = useState<string[]>([]);
  const [optGrades, setOptGrades] = useState<string[]>([]);
  // Coleção usa {value: código, label: "descrição (código)"} — busca casa os dois.
  const [optColecoes, setOptColecoes] = useState<MultiSelectOption[]>([]);
  const [optCores, setOptCores] = useState<string[]>([]);
  const [optTipos, setOptTipos] = useState<string[]>([]);
  const [loadingOpt, setLoadingOpt] = useState<Record<string, boolean>>({});

  // Busca por nome / produto
  const [produtoQuery, setProdutoQuery] = useState("");
  const [produtoSelected, setProdutoSelected] = useState<{ id: string; name: string } | null>(null);
  const [produtoResults, setProdutoResults] = useState<Array<{ productId: string; productName: string }>>([]);
  const [produtoDropdownOpen, setProdutoDropdownOpen] = useState(false);
  const searchDebounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  // Seleção de VÁRIOS produtos (filtro "produtos", usado pela Projeção de vendas): chips.
  // `cor` só vem preenchida quando o item entrou por CÓDIGO DE BARRA — a barra identifica a
  // variação, então a análise fica naquela cor. Chip sem cor abre todas as cores do produto.
  const [produtosSelecionados, setProdutosSelecionados] = useState<
    Array<{ id: string; name: string; cor?: string | null; corDescricao?: string }>
  >([]);
  // Campo "colar lista de códigos" (mesmo hábito da Lista Loja): textarea + resolução em lote.
  const [codigosColados, setCodigosColados] = useState("");
  const [resolvendoCodigos, setResolvendoCodigos] = useState(false);
  const [avisoCodigos, setAvisoCodigos] = useState<string | null>(null);
  // Custos de defeitos: a lista colada de peças defeituosas (uma por linha; a mesma peça
  // repetida N vezes = quantidade N) e o aviso dos códigos que não foram reconhecidos.
  const [defeitosTexto, setDefeitosTexto] = useState("");
  const [defeitosNaoEncontrados, setDefeitosNaoEncontrados] = useState<string[]>([]);
  // Opções da Projeção de vendas: janela do ritmo (meses) + índice sazonal (opt-in) +
  // limitar a projeção ao estoque atual (ligado por padrão).
  const [projecaoJanela, setProjecaoJanela] = useState<number>(PROJECAO_JANELA_DEFAULT);
  const [projecaoSazonalidade, setProjecaoSazonalidade] = useState(false);
  const [projecaoConsiderarEstoque, setProjecaoConsiderarEstoque] = useState(true);

  // Presets + estrutura de colunas
  const [backendPresets, setBackendPresets] = useState<ReportPreset[]>([]);
  const [activePresetId, setActivePresetId] = useState<string>("");
  const [workingColumns, setWorkingColumns] = useState<WorkingColumn[]>([]);
  const [sortBy, setSortBy] = useState<string>("FATURAMENTO");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [columnsOpen, setColumnsOpen] = useState(false);

  // Resultado
  const [rows, setRows] = useState<ReportRow[]>([]);
  const [summary, setSummary] = useState<ReportSummaryMetric[]>([]);
  const [total, setTotal] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [generatedOnce, setGeneratedOnce] = useState(false);
  // Colunas dinâmicas (ex.: estoque por filial) devolvidas pelo backend.
  const [dynamicColumns, setDynamicColumns] = useState<ReportColumnDef[]>([]);
  // Tabelas auxiliares da análise (ex.: Ranking de vendedores → produtos filtrados).
  const [sideTables, setSideTables] = useState<Record<string, ReportRow[]>>({});
  // Filtros (em texto) do último relatório gerado — vão para o cabeçalho do XLSX.
  const [filtrosDoResultado, setFiltrosDoResultado] = useState<string[]>([]);
  // Ranking de vendedores: lista de produtos do topo aberta por inteiro.
  const [produtosRankingAbertos, setProdutosRankingAbertos] = useState(false);
  // Progresso de análises demoradas via streaming (ex.: compra sugerida por loja).
  const [genProgress, setGenProgress] = useState<{ done: number; total: number; phase?: string } | null>(null);

  // Catálogo efetivo = base + colunas cross + colunas dinâmicas (para tipo/formatação).
  const effectiveCatalog = useMemo<ReportColumnDef[]>(() => {
    const m = new Map(editorCatalog.map((c) => [c.key, c] as const));
    for (const d of dynamicColumns) m.set(d.key, d);
    return Array.from(m.values());
  }, [editorCatalog, dynamicColumns]);

  // Presets padrão da empresa (alguns variam por empresa — ex.: colunas líderes).
  const builtinPresets = useMemo<ReportPresetDef[]>(
    () => getDefaultPresets(reportTypeId, companyKey),
    [reportTypeId, companyKey]
  );

  // Lista combinada de presets (builtin + backend).
  const allPresets = useMemo(() => {
    return { builtin: builtinPresets, backend: backendPresets };
  }, [builtinPresets, backendPresets]);

  // Preset ativo pede estoque por filial? (só presets builtin carregam a flag)
  const wantsFilialStock = useMemo(
    () => !!allPresets.builtin.find((p) => p.id === activePresetId)?.dynamicFilialStock,
    [allPresets, activePresetId]
  );

  // Preset ativo pede venda por filial? (intercala "{filial} Venda" com o estoque)
  const wantsFilialSales = useMemo(
    () => !!allPresets.builtin.find((p) => p.id === activePresetId)?.dynamicFilialSales,
    [allPresets, activePresetId]
  );

  // Preset ativo pede a análise de Rupturas agregada (Compra sugerida + Rupturas)?
  const wantsRupturas = useMemo(
    () => !!allPresets.builtin.find((p) => p.id === activePresetId)?.incluirRupturas,
    [allPresets, activePresetId]
  );

  // Preset ativo pede o XLSX quebrado em abas por filtro?
  const wantsAbasPorFiltro = useMemo(
    () => !!allPresets.builtin.find((p) => p.id === activePresetId)?.abasPorFiltro,
    [allPresets, activePresetId]
  );

  // Preset ativo pede o XLSX "simples" do Ranking de vendedores (Ranking · Por loja · Por produto)?
  const wantsRankingSimples = useMemo(
    () => !!allPresets.builtin.find((p) => p.id === activePresetId)?.exportRankingSimples,
    [allPresets, activePresetId]
  );

  // Quantos valores estão marcados em cada filtro que pode virar aba.
  const abaSelecionados = useMemo<Record<AbaDimensaoId, string[]>>(
    () => ({ grupo: grupos, subgrupo: subgrupos, linha: linhas, grade: grades, colecao: colecoes, cor: cores, tipo: tipos }),
    [grupos, subgrupos, linhas, grades, colecoes, cores, tipos]
  );

  // Dimensões oferecidas: só as que a análise suporta como filtro.
  const abaDimensoesDisponiveis = useMemo(
    () => ABA_DIMENSOES.filter((d) => meta?.supportedFilters.includes(d.filterKey) ?? false),
    [meta]
  );

  // Dimensão efetiva das abas: a escolhida ou, no automático, o filtro com mais valores
  // marcados (empate → ordem de ABA_DIMENSOES). Sem nenhum filtro marcado, fica nula e o
  // export avisa (o usuário pode escolher a dimensão na mão para quebrar por tudo).
  const abaDimensaoEfetiva = useMemo(() => {
    if (abaDimensao) return getAbaDimensao(abaDimensao) ?? null;
    let best: (typeof abaDimensoesDisponiveis)[number] | null = null;
    let bestCount = 0;
    for (const d of abaDimensoesDisponiveis) {
      const count = abaSelecionados[d.id]?.length ?? 0;
      if (count > bestCount) {
        best = d;
        bestCount = count;
      }
    }
    return best;
  }, [abaDimensao, abaDimensoesDisponiveis, abaSelecionados]);

  // Aplica um preset (builtin ou backend) à estrutura de colunas.
  const applyPreset = useCallback(
    (preset: { id: string; columns: { key: string; label: string }[]; sortBy?: string | null; sortDir?: SortDir | null }) => {
      const built = buildWorkingColumns(editorCatalog, preset.columns);
      setWorkingColumns(
        reportTypeId === COMPRA_SUGERIDA_ABC_ID
          ? withTransferLensColumns(built, considerarTransferencias)
          : built
      );
      if (preset.sortBy) setSortBy(preset.sortBy);
      if (preset.sortDir) setSortDir(preset.sortDir);
      setActivePresetId(preset.id);
      // Limpa colunas dinâmicas de filial; serão repovoadas ao gerar, se a view pedir.
      setDynamicColumns([]);
    },
    [editorCatalog, reportTypeId, considerarTransferencias]
  );

  // Liga/desliga as colunas de transferência sem perder o resto da estrutura.
  const toggleConsiderarTransferencias = useCallback((on: boolean) => {
    setConsiderarTransferencias(on);
    setWorkingColumns((cols) => withTransferLensColumns(cols, on));
  }, []);

  // Inicializa estrutura com o primeiro preset builtin quando muda de análise.
  useEffect(() => {
    const first = builtinPresets[0];
    if (first) applyPreset(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reportTypeId]);

  // Troca de análise limpa a seleção de produtos em chips: cada análise tem seu escopo, e
  // carregar chips de uma para outra (onde talvez nem exista o filtro) só confunde.
  useEffect(() => {
    setProdutosSelecionados([]);
    setCodigosColados("");
    setAvisoCodigos(null);
    // O aviso de códigos não reconhecidos é do resultado anterior — some junto. A lista
    // colada de defeitos NÃO é apagada: pode ter centenas de linhas e uma troca sem
    // querer no seletor de análise não pode custar o trabalho de colar tudo de novo.
    setDefeitosNaoEncontrados([]);
  }, [reportTypeId]);

  // Carrega presets do backend.
  const loadPresets = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/relatorios/presets?reportType=${encodeURIComponent(reportTypeId)}&company=${encodeURIComponent(companyKey)}`,
        { cache: "no-store" }
      );
      if (!res.ok) return;
      const json = (await res.json()) as { data: ReportPreset[] };
      setBackendPresets(json.data ?? []);
    } catch {
      // silencioso — presets builtin continuam disponíveis
    }
  }, [reportTypeId, companyKey]);

  useEffect(() => {
    void loadPresets();
  }, [loadPresets]);

  // Carrega grupos de fornecedores (só NERD) para o filtro.
  useEffect(() => {
    if (companyKey !== "nerd") {
      setFornecedoresOpts([]);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/fornecedores?company=nerd`, { cache: "no-store" });
        if (!res.ok) return;
        const json = (await res.json()) as { data: Array<{ id: string; nome: string }> };
        if (!cancelled) setFornecedoresOpts(json.data ?? []);
      } catch {
        // silencioso
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [companyKey]);

  // ---------- opções de filtro (lazy) ----------
  const startStr = formatDateForQuery(range.startDate);
  const endStr = formatDateForQuery(range.endDate);

  // Análise de ESTOQUE = sem filtro de período (o estoque é o saldo atual). Nessas, as
  // opções dos selects TÊM que sair do estoque: as rotas /api/products/* listam só o que
  // teve VENDA numa janela invisível (o mês corrente), então no começo do mês o select de
  // Coleção mostrava um punhado das ~200 coleções em estoque (as 4 ADRIANE GALISTEU
  // viravam 2). Cor já vem do estoque em /api/products/cores.
  const optionsFromStock = !!meta && !meta.supportedFilters.includes("periodo" as never);

  const loadStockOptions = useCallback(async () => {
    const kinds = ["grupo", "linha", "subgrupo", "grade", "colecao", "tipo"] as const;
    setLoadingOpt((s) => {
      const next = { ...s };
      kinds.forEach((k) => (next[k] = true));
      return next;
    });
    try {
      const params = new URLSearchParams({ company: companyKey });
      if (filial) params.set("filial", filial);
      if (incluirZerados) params.set("incluirZerados", "1");
      if (incluirNegativos) params.set("incluirNegativos", "1");
      const res = await fetch(`/api/relatorios/filtro-opcoes?${params}`, { cache: "no-store" });
      const json = (await res.json()) as {
        data?: {
          grupos?: string[];
          linhas?: string[];
          subgrupos?: string[];
          grades?: string[];
          tipos?: string[];
          colecoes?: MultiSelectOption[];
        };
      };
      const d = json.data ?? {};
      setOptGrupos(d.grupos ?? []);
      setOptLinhas(d.linhas ?? []);
      setOptSubgrupos(d.subgrupos ?? []);
      setOptGrades(d.grades ?? []);
      setOptTipos(d.tipos ?? []);
      setOptColecoes(d.colecoes ?? []);
    } catch {
      // ignora — multiselects ficam vazios
    } finally {
      setLoadingOpt((s) => {
        const next = { ...s };
        kinds.forEach((k) => (next[k] = false));
        return next;
      });
    }
  }, [companyKey, filial, incluirZerados, incluirNegativos]);

  const loadOptions = useCallback(
    async (kind: "grupo" | "linha" | "subgrupo" | "grade" | "colecao" | "cor" | "tipo") => {
      // Nas análises de estoque tudo (menos cor) sai de /api/relatorios/filtro-opcoes.
      if (optionsFromStock && kind !== "cor") {
        await loadStockOptions();
        return;
      }
      setLoadingOpt((s) => ({ ...s, [kind]: true }));
      try {
        const params = new URLSearchParams({ company: companyKey });
        if (filial) params.set("filial", filial);
        if (kind !== "cor") {
          params.set("start", startStr);
          params.set("end", endStr);
        }
        const endpoint: Record<typeof kind, string> = {
          grupo: "grupos",
          linha: "linhas",
          subgrupo: "subgrupos",
          grade: "grades",
          colecao: "colecoes",
          cor: "cores",
          tipo: "tipos",
        };
        // Coleção: pede descrição junto (label "descrição (código)", value = código).
        if (kind === "colecao") params.set("includeDescriptions", "1");
        const url = `/api/products/${endpoint[kind]}?${params}`;

        const res = await fetch(url, { cache: "no-store" });
        const json = (await res.json()) as { data?: (string | MultiSelectOption)[] };
        const data = json.data ?? [];
        if (kind === "grupo") setOptGrupos(data as string[]);
        else if (kind === "linha") setOptLinhas(data as string[]);
        else if (kind === "subgrupo") setOptSubgrupos(data as string[]);
        else if (kind === "grade") setOptGrades(data as string[]);
        else if (kind === "colecao") setOptColecoes(data as MultiSelectOption[]);
        else if (kind === "tipo") setOptTipos(data as string[]);
        else setOptCores(data as string[]);
      } catch {
        // ignora — multiselect fica vazio
      } finally {
        setLoadingOpt((s) => ({ ...s, [kind]: false }));
      }
    },
    [companyKey, filial, startStr, endStr, optionsFromStock, loadStockOptions]
  );

  // Carrega as opções de TODOS os filtros suportados de forma antecipada (ao
  // montar e quando empresa/filial/período mudam). Assim só exibimos os filtros
  // que realmente têm opções para a empresa (ex.: NERD não mostra Subgrupo/Grade).
  useEffect(() => {
    if (!meta) return;
    if (optionsFromStock) {
      // Uma chamada só cobre grupo/linha/subgrupo/grade/coleção/tipo.
      void loadStockOptions();
      if (meta.supportedFilters.includes("cor" as never)) void loadOptions("cor");
      return;
    }
    (["grupo", "linha", "subgrupo", "grade", "colecao", "cor", "tipo"] as const).forEach((k) => {
      if (meta.supportedFilters.includes(k as never)) void loadOptions(k);
    });
  }, [meta, loadOptions, optionsFromStock, loadStockOptions]);

  // ---------- busca de produto ----------
  const runSearch = useCallback(
    async (term: string) => {
      if (!term || term.trim().length < 2) {
        setProdutoResults([]);
        return;
      }
      try {
        const res = await fetch(
          `/api/products/search?company=${encodeURIComponent(companyKey)}&q=${encodeURIComponent(term)}`,
          { cache: "no-store" }
        );
        if (!res.ok) {
          setProdutoResults([]);
          return;
        }
        const json = (await res.json()) as {
          data: Array<{ productId: string; productName: string }>;
        };
        setProdutoResults(json.data ?? []);
      } catch {
        setProdutoResults([]);
      }
    },
    [companyKey]
  );

  const onProdutoQueryChange = (value: string) => {
    setProdutoQuery(value);
    setProdutoSelected(null);
    setProdutoDropdownOpen(true);
    if (searchDebounce.current) clearTimeout(searchDebounce.current);
    searchDebounce.current = setTimeout(() => void runSearch(value), 300);
  };

  const pickProduto = (p: { productId: string; productName: string }) => {
    // Análise com filtro "produtos" (Projeção de vendas): cada escolha ACUMULA como chip e
    // a busca fica livre para o próximo item; nas outras, seleção única como sempre.
    if (supportsProdutosMulti) {
      // Escolhido na busca por nome → nível PRODUTO (sem cor): abre todas as cores.
      setProdutosSelecionados((prev) =>
        prev.some((x) => x.id === p.productId && !x.cor)
          ? prev
          : [...prev, { id: p.productId, name: p.productName, cor: null }]
      );
      setProdutoQuery("");
      setProdutoResults([]);
      setProdutoDropdownOpen(false);
      return;
    }
    setProdutoSelected({ id: p.productId, name: p.productName });
    setProdutoQuery(`${p.productName} (${p.productId})`);
    setProdutoDropdownOpen(false);
  };

  /** Chave do chip = produto + cor (o mesmo produto pode estar em duas cores na lista). */
  const chipKey = (c: { id: string; cor?: string | null }) => `${c.id}|${c.cor ?? ""}`;

  const removeProdutoChip = (key: string) =>
    setProdutosSelecionados((prev) => prev.filter((x) => chipKey(x) !== key));

  /**
   * Resolve em LOTE os códigos colados (código de barra interno OU código do produto) e
   * adiciona como chips. Uma requisição para a lista inteira; código que não casou é
   * mostrado na tela — colar 11 códigos e receber 9 itens sem aviso seria pior que o erro.
   */
  const adicionarCodigosColados = useCallback(async () => {
    const codigos = codigosColados
      // Aceita linha, vírgula, ponto e vírgula, tab ou espaço como separador.
      .split(/[\s,;]+/g)
      .map((c) => c.trim())
      .filter(Boolean);
    if (codigos.length === 0) {
      setAvisoCodigos("Cole pelo menos um código.");
      return;
    }
    setResolvendoCodigos(true);
    setAvisoCodigos(null);
    try {
      const res = await fetch("/api/relatorios/resolver-produtos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ codigos }),
      });
      const json = (await res.json()) as {
        itens?: Array<{
          codigo: string;
          produto: string;
          cor: string | null;
          corDescricao: string;
          descricao: string;
        }>;
        naoEncontrados?: string[];
        error?: string;
      };
      if (!res.ok) throw new Error(json?.error || "Erro ao resolver os códigos");

      const itens = json.itens ?? [];
      setProdutosSelecionados((prev) => {
        const existentes = new Set(prev.map((c) => chipKey(c)));
        const novos: typeof prev = [];
        for (const it of itens) {
          const chip = {
            id: it.produto,
            name: it.descricao || it.produto,
            cor: it.cor,
            corDescricao: it.corDescricao,
          };
          const k = chipKey(chip);
          if (existentes.has(k)) continue;
          existentes.add(k);
          novos.push(chip);
        }
        return [...prev, ...novos];
      });

      const naoEncontrados = json.naoEncontrados ?? [];
      const partes: string[] = [];
      if (itens.length > 0) partes.push(`${itens.length} item(ns) adicionado(s)`);
      if (naoEncontrados.length > 0) {
        const lista = naoEncontrados.slice(0, 10).join(", ");
        partes.push(
          `${naoEncontrados.length} não reconhecido(s): ${lista}${naoEncontrados.length > 10 ? "…" : ""}`
        );
      }
      setAvisoCodigos(partes.join(" · ") || "Nenhum código reconhecido.");
      if (naoEncontrados.length === 0) setCodigosColados("");
    } catch (e) {
      setAvisoCodigos(e instanceof Error ? e.message : "Erro ao resolver os códigos");
    } finally {
      setResolvendoCodigos(false);
    }
  }, [codigosColados]);

  const clearProduto = () => {
    setProdutoSelected(null);
    setProdutoQuery("");
    setProdutoResults([]);
  };

  // Fecha o dropdown de sugestões ao clicar fora ou apertar Esc — mantém o texto
  // digitado (vira `produtoSearchTerm` ao gerar, sem precisar clicar numa sugestão).
  useEffect(() => {
    if (!produtoDropdownOpen) return;
    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      if (searchWrapRef.current && !searchWrapRef.current.contains(e.target as Node)) {
        setProdutoDropdownOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setProdutoDropdownOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [produtoDropdownOpen]);

  // ---------- gerar ----------
  const buildQuery = useCallback(() => {
    const params = new URLSearchParams();
    params.set("company", companyKey);
    if (filial) params.set("filial", filial);
    params.set("start", startStr);
    params.set("end", endStr);
    grupos.forEach((g) => params.append("grupo", g));
    linhas.forEach((l) => params.append("linha", l));
    subgrupos.forEach((s) => params.append("subgrupo", s));
    grades.forEach((g) => params.append("grade", g));
    colecoes.forEach((c) => params.append("colecao", c));
    cores.forEach((c) => params.append("cor", c));
    tipos.forEach((t) => params.append("tipo", t));
    if (meta?.supportedFilters.includes("estoqueFiliais" as never)) {
      estoqueFiliais.forEach((f) => params.append("estoqueFilial", f));
    }
    if (produtoSelected) {
      params.set("produtoId", produtoSelected.id);
    } else if (produtoQuery.trim().length >= 2) {
      params.set("produtoSearchTerm", produtoQuery.trim());
    }
    // Vários produtos (chips). Chip COM cor (veio de código de barra) vai em `prodcor`
    // como "PRODUTO|COR" e restringe a análise àquela cor; chip sem cor vai em `prod` e
    // abre todas as cores do produto.
    produtosSelecionados.forEach((p) => {
      if (p.cor) params.append("prodcor", `${p.id}|${p.cor}`);
      else params.append("prod", p.id);
    });
    if (meta?.supportedFilters.includes("projecao" as never)) {
      params.set("projecaoJanelaMeses", String(projecaoJanela));
      if (projecaoSazonalidade) params.set("projecaoSazonalidade", "1");
      if (!projecaoConsiderarEstoque) params.set("projecaoConsiderarEstoque", "0");
    }
    const diasNum = Number(diasParadoValor.trim());
    const suportaDiasParado = meta?.supportedFilters.includes("diasParado" as never) ?? false;
    if (suportaDiasParado && diasParadoValor.trim() !== "" && Number.isFinite(diasNum) && diasNum >= 0) {
      params.set("diasParadoValor", String(Math.round(diasNum)));
      params.set("diasParadoModo", diasParadoModo);
    }
    const valorMinNum = parseValorReais(valorMinimoTicket);
    if (meta?.supportedFilters.includes("valorTicket" as never) && valorMinNum != null) {
      params.set("valorMinimoTicket", String(valorMinNum));
    }
    if (meta?.supportedFilters.includes("cmvEcom" as never) && companyKey === "scarfme" && cmvEcomFonte === "shopify") {
      params.set("cmvEcom", "shopify");
    }
    const suportaSaldo = meta?.supportedFilters.includes("saldoEstoque" as never) ?? false;
    if (suportaSaldo && incluirZerados) params.set("incluirZerados", "1");
    if (suportaSaldo && incluirNegativos) params.set("incluirNegativos", "1");
    if (companyKey === "nerd" && fornecedor) params.set("fornecedor", fornecedor);
    return params.toString();
  }, [
    companyKey, filial, estoqueFiliais, startStr, endStr, grupos, linhas, subgrupos, grades,
    colecoes, cores, tipos, produtoSelected, produtoQuery, produtosSelecionados,
    projecaoJanela, projecaoSazonalidade, projecaoConsiderarEstoque,
    diasParadoValor, diasParadoModo, valorMinimoTicket, incluirZerados, incluirNegativos,
    fornecedor, meta, cmvEcomFonte,
  ]);

  // Filtros de produto em texto legível ('Busca: "alça"', "Grupo: CAPAS"…), para o cabeçalho
  // do XLSX dizer de onde o relatório saiu. Só os filtros que a análise atual aceita.
  const filtrosResumo = useMemo(() => {
    const out: string[] = [];
    const lista = (label: string, values: string[]) => {
      if (values.length === 0) return;
      const shown = values.slice(0, 6).join(", ");
      out.push(`${label}: ${shown}${values.length > 6 ? ` +${values.length - 6}` : ""}`);
    };
    if (supports("nome")) {
      if (produtoSelected) out.push(`Produto: ${produtoSelected.name}`);
      else if (produtoQuery.trim().length >= 2) out.push(`Busca: "${produtoQuery.trim()}"`);
    }
    if (supportsProdutosMulti) {
      lista(
        "Produtos",
        produtosSelecionados.map((p) => (p.corDescricao ? `${p.name} ${p.corDescricao}` : p.name))
      );
    }
    if (supports("grupo")) lista("Grupo", grupos);
    if (supports("linha")) lista("Linha", linhas);
    if (supports("subgrupo")) lista("Subgrupo", subgrupos);
    if (supports("grade")) lista("Grade", grades);
    if (supports("colecao")) {
      lista("Coleção", colecoes.map((c) => optColecoes.find((o) => o.value === c)?.label ?? c));
    }
    if (supports("cor")) lista("Cor", cores);
    if (supports("tipo")) lista("Tipo", tipos);
    if (companyKey === "nerd" && fornecedor) {
      out.push(`Fornecedor: ${fornecedoresOpts.find((f) => f.id === fornecedor)?.nome ?? fornecedor}`);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    meta, produtoSelected, produtoQuery, produtosSelecionados, grupos, linhas, subgrupos, grades,
    colecoes, optColecoes, cores, tipos, companyKey, fornecedor, fornecedoresOpts,
  ]);

  // Aplica o ReportResult recebido (fetch único OU stream) ao estado da página.
  const applyResult = useCallback((json: {
    rows?: ReportRow[];
    summary?: ReportSummaryMetric[];
    total?: number;
    truncated?: boolean;
    dynamicColumns?: ReportColumnDef[];
    sideTables?: Record<string, ReportRow[]>;
  }) => {
    setRows(json.rows ?? []);
    setSideTables(json.sideTables && typeof json.sideTables === "object" ? json.sideTables : {});
    setProdutosRankingAbertos(false);
    setSummary(Array.isArray(json.summary) ? json.summary : []);
    setTotal(json.total ?? 0);
    setTruncated(Boolean(json.truncated));
    setGeneratedOnce(true);

    // Colunas dinâmicas (estoque/compra por filial + "Código de barra"): mescla no catálogo
    // e (re)anexa ao FIM das colunas habilitadas, na ordem que o backend mandou. Removemos
    // antes as dinâmicas já anexadas (por regra estável de chave) p/ não duplicar nem
    // desordenar entre gerações.
    const dyn: ReportColumnDef[] = Array.isArray(json.dynamicColumns) ? json.dynamicColumns : [];
    setDynamicColumns(dyn);
    setWorkingColumns((cols) => {
      const stripped = cols.filter(
        (c) =>
          c.key !== "CODIGO_BARRA" &&
          !c.key.startsWith(FILIAL_COL_PREFIX) &&
          !c.key.startsWith(VENDA_FILIAL_COL_PREFIX) &&
          !c.key.startsWith(QTD_FILIAL_COL_PREFIX) &&
          !c.key.startsWith(COMPRA_FILIAL_COL_PREFIX) &&
          !c.key.startsWith(FILIAL_COMPRAS_COL_PREFIX) &&
          !c.key.startsWith(PROJECAO_MES_COL_PREFIX) &&
          !c.key.startsWith(VENDEDOR_PRODUTO_COL_PREFIX) &&
          c.key !== VENDEDOR_OUTROS_COL
      );
      const existing = new Set(stripped.map((c) => c.key));
      const appended = dyn
        .filter((d) => !existing.has(d.key))
        .map((d) => ({ key: d.key, label: d.defaultLabel, enabled: true }));
      return [...stripped, ...appended];
    });
  }, []);

  const clearResultOnError = useCallback((message: string) => {
    setError(message);
    setRows([]);
    setSideTables({});
    setSummary([]);
    setTotal(0);
    setTruncated(false);
  }, []);

  // Caminho de streaming para análises demoradas: lê NDJSON via fetch (NÃO EventSource — ele
  // reconecta sozinho ao fim do stream e dispararia o cálculo de novo). Mostra "Calculando
  // compra por loja… X/N" enquanto o servidor calcula e aplica o resultado ao final.
  const generateViaStream = useCallback(
    async (url: string) => {
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok || !res.body) {
        clearResultOnError("Erro ao gerar relatório");
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let gotResult = false;

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: { type?: string; done?: number; total?: number; phase?: string; result?: unknown; error?: string; details?: string };
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return; // linha parcial/ruído — ignora
        }
        if (msg.type === "progress") {
          setGenProgress({ done: msg.done ?? 0, total: msg.total ?? 0, phase: msg.phase });
        } else if (msg.type === "result") {
          gotResult = true;
          applyResult((msg.result ?? {}) as Parameters<typeof applyResult>[0]);
        } else if (msg.type === "failed") {
          gotResult = true;
          clearResultOnError(msg.error || msg.details || "Erro ao gerar relatório");
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          handleLine(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
        }
      }
      handleLine(buf); // resto sem \n final
      if (!gotResult) clearResultOnError("Conexão interrompida ao gerar o relatório");
    },
    [applyResult, clearResultOnError]
  );

  const handleGenerate = useCallback(async () => {
    setLoading(true);
    setError(null);
    setGenProgress(null);
    setFiltrosDoResultado(filtrosResumo);
    try {
      // Custos de defeitos: não tem filtro nenhum — manda a LISTA COLADA por POST (com as
      // repetições, que são a quantidade). Uma lista de peças passa fácil de mil linhas e
      // não caberia na query string das demais análises.
      if (isCustosDefeitos) {
        const codigos = defeitosTexto
          .split(/[\s,;]+/g)
          .map((c) => c.trim())
          .filter(Boolean);
        if (codigos.length === 0) {
          clearResultOnError("Cole a lista de produtos defeituosos (um código por linha).");
          return;
        }
        const res = await fetch("/api/relatorios/custos-defeitos", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ codigos }),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error || json?.details || "Erro ao gerar relatório");
        setDefeitosNaoEncontrados(Array.isArray(json?.naoEncontrados) ? json.naoEncontrados : []);
        applyResult(json);
        return;
      }

      const qs = buildQuery();

      // Análise demorada → streaming com progresso por loja.
      if (reportTypeId === COMPRA_SUGERIDA_ABC_ID) {
        // Liga a lente de transferência no backend só quando uma coluna de transferência
        // está selecionada (opt-in — export idêntico ao de hoje até você adicionar a coluna).
        // Coluna Giro: o título carrega os dias do período gerado ("Giro 45d"). Só o rótulo
        // automático é reescrito — nome editado à mão pelo usuário fica como está.
        const giroLabel = buildGiroLabel(startStr, endStr);
        setWorkingColumns((cols) =>
          cols.map((c) =>
            c.key === "GIRO" && GIRO_LABEL_RE.test(c.label.trim()) ? { ...c, label: giroLabel } : c
          )
        );
        const transferOn = workingColumns.some(
          (c) => c.enabled && COMPRA_TRANSFER_LENS_COLUMNS.includes(c.key as (typeof COMPRA_TRANSFER_LENS_COLUMNS)[number])
        );
        await generateViaStream(
          `/api/relatorios/compra-sugerida-abc/stream?reportType=${encodeURIComponent(reportTypeId)}&${qs}${transferOn ? "&considerarTransferencias=1" : ""}${wantsRupturas ? "&incluirRupturas=1" : ""}${agruparProdutos ? "" : "&agruparProdutos=0"}`
        );
        return;
      }

      // Projeção de vendas: uma consulta de vendas por mês (24 meses) → stream genérico
      // com progresso ("Lendo vendas mês a mês… X/24").
      if (reportTypeId === PROJECAO_VENDAS_ID) {
        await generateViaStream(
          `/api/relatorios/stream?reportType=${encodeURIComponent(reportTypeId)}&${qs}`
        );
        return;
      }

      // Fontes extras (colunas de outras análises misturadas neste preset).
      const enabledKeys = workingColumns.filter((c) => c.enabled).map((c) => c.key);
      const baseKeys = new Set(catalog.map((c) => c.key));
      const extraSources = computeExtraSources(reportTypeId, enabledKeys, baseKeys);
      const srcQs = extraSources.map((s) => `&src=${encodeURIComponent(s)}`).join("");
      const compraIdealQs = enabledKeys.includes("COMPRA_IDEAL") ? "&compraIdeal=1" : "";
      const url = `/api/relatorios/dados?reportType=${encodeURIComponent(reportTypeId)}&${qs}${wantsFilialStock ? "&estoquePorFilial=1" : ""}${wantsFilialSales ? "&vendasPorFilial=1" : ""}${srcQs}${compraIdealQs}`;
      const res = await fetch(url, { cache: "no-store" });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json?.error || json?.details || "Erro ao gerar relatório");
      }
      applyResult(json);
    } catch (e) {
      clearResultOnError(e instanceof Error ? e.message : "Erro ao gerar relatório");
    } finally {
      setLoading(false);
      setGenProgress(null);
    }
  }, [
    buildQuery,
    isCustosDefeitos,
    defeitosTexto,
    wantsFilialStock,
    wantsFilialSales,
    wantsRupturas,
    agruparProdutos,
    reportTypeId,
    workingColumns,
    catalog,
    applyResult,
    clearResultOnError,
    generateViaStream,
    filtrosResumo,
    startStr,
    endStr,
  ]);

  // ---------- ordenação client-side ----------
  const enabledColumns = useMemo(
    () => workingColumns.filter((c) => c.enabled),
    [workingColumns]
  );

  const sortedRows = useMemo(() => {
    if (!sortBy) return rows;
    const type = colTypeOf(effectiveCatalog,sortBy);
    const numeric = isNumericType(type);
    const dir = sortDir === "asc" ? 1 : -1;
    // Ranking de vendedores: o e-commerce não é vendedor — fica sempre no fim, qualquer que
    // seja a coluna ordenada.
    const ultimo = (r: ReportRow) =>
      reportTypeId === RANKING_VENDEDORES_ID && r[RANKING_CANAL_FIELD] === "ECOMMERCE" ? 1 : 0;
    return [...rows].sort((a, b) => {
      const fim = ultimo(a) - ultimo(b);
      if (fim !== 0) return fim;
      const av = a[sortBy];
      const bv = b[sortBy];
      if (numeric) {
        return (Number(av ?? 0) - Number(bv ?? 0)) * dir;
      }
      return String(av ?? "").localeCompare(String(bv ?? "")) * dir;
    });
  }, [rows, sortBy, sortDir, effectiveCatalog, reportTypeId]);

  const toggleSort = (key: string) => {
    if (sortBy === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(key);
      setSortDir(isNumericType(colTypeOf(effectiveCatalog,key)) ? "desc" : "asc");
    }
  };

  // ---------- editor de colunas ----------
  const moveColumn = (index: number, dir: -1 | 1) => {
    setWorkingColumns((cols) => {
      const next = [...cols];
      const target = index + dir;
      if (target < 0 || target >= next.length) return cols;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const toggleColumn = (key: string) => {
    setWorkingColumns((cols) =>
      cols.map((c) => (c.key === key ? { ...c, enabled: !c.enabled } : c))
    );
  };

  const renameColumn = (key: string, label: string) => {
    setWorkingColumns((cols) => cols.map((c) => (c.key === key ? { ...c, label } : c)));
  };

  const onSelectPreset = (id: string) => {
    if (id === SYNTHETIC_NEW) return;
    const builtin = allPresets.builtin.find((p) => p.id === id);
    if (builtin) {
      applyPreset(builtin);
      return;
    }
    const backend = allPresets.backend.find((p) => p.id === id);
    if (backend) {
      applyPreset({
        id: backend.id,
        columns: backend.columns,
        sortBy: backend.sortBy ?? undefined,
        sortDir: (backend.sortDir as SortDir) ?? undefined,
      });
    }
  };

  const activeBackendPreset = backendPresets.find((p) => p.id === activePresetId) ?? null;

  const presetPayload = () => ({
    reportType: reportTypeId,
    companyKey,
    columns: enabledColumns.map((c) => ({ key: c.key, label: c.label })),
    sortBy,
    sortDir,
  });

  const authHeaders = (): HeadersInit => {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (user?.username) h["x-auth-username"] = user.username;
    return h;
  };

  const handleSaveAsNew = async () => {
    if (enabledColumns.length === 0) {
      alert("Selecione ao menos uma coluna");
      return;
    }
    const name = window.prompt("Nome do novo preset:");
    if (!name || !name.trim()) return;
    try {
      const res = await fetch("/api/relatorios/presets", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ ...presetPayload(), name: name.trim() }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || "Erro ao salvar preset");
      await loadPresets();
      setActivePresetId(json.data.id);
    } catch (e) {
      alert(e instanceof Error ? e.message : "Erro ao salvar preset");
    }
  };

  const handleUpdatePreset = async () => {
    if (!activeBackendPreset) return;
    try {
      const res = await fetch(`/api/relatorios/presets/${activeBackendPreset.id}`, {
        method: "PATCH",
        headers: authHeaders(),
        body: JSON.stringify(presetPayload()),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || "Erro ao atualizar preset");
      await loadPresets();
    } catch (e) {
      alert(e instanceof Error ? e.message : "Erro ao atualizar preset");
    }
  };

  const handleRenamePreset = async () => {
    if (!activeBackendPreset) return;
    const name = window.prompt("Novo nome do preset:", activeBackendPreset.name);
    if (!name || !name.trim()) return;
    try {
      const res = await fetch(`/api/relatorios/presets/${activeBackendPreset.id}`, {
        method: "PATCH",
        headers: authHeaders(),
        body: JSON.stringify({ name: name.trim() }),
      });
      if (!res.ok) {
        const json = await res.json();
        throw new Error(json?.error || "Erro ao renomear preset");
      }
      await loadPresets();
    } catch (e) {
      alert(e instanceof Error ? e.message : "Erro ao renomear preset");
    }
  };

  const handleDeletePreset = async () => {
    if (!activeBackendPreset) return;
    if (!window.confirm(`Excluir o preset "${activeBackendPreset.name}"?`)) return;
    try {
      const res = await fetch(`/api/relatorios/presets/${activeBackendPreset.id}`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      if (!res.ok) {
        const json = await res.json();
        throw new Error(json?.error || "Erro ao excluir preset");
      }
      await loadPresets();
      const firstBuiltin = builtinPresets[0];
      if (firstBuiltin) applyPreset(firstBuiltin);
    } catch (e) {
      alert(e instanceof Error ? e.message : "Erro ao excluir preset");
    }
  };

  // ---------- exportar ----------
  const filialLabel = useMemo(() => {
    if (reportTypeId === ESTOQUE_REDE_ID && estoqueFiliais.length > 0) {
      return estoqueFiliais.length === 1 ? estoqueFiliais[0] : `${estoqueFiliais.length}-filiais`;
    }
    if (!filial) return "todas-filiais";
    const cfg = resolveCompany(companyKey);
    return cfg?.filialDisplayNames?.[filial] ?? filial;
  }, [filial, companyKey, reportTypeId, estoqueFiliais]);

  const handleExport = () => {
    // Nome do arquivo: base CURTA da análise (`fileSlug` do registry, ex.: "vendas",
    // "parados") — o `label` inteiro deixava nomes gigantes. Ver [lib/utils/reportFilename.ts].
    const fileBase = meta?.fileSlug ?? meta?.label ?? "relatorio";
    const columnTypes: Record<string, ColumnType> = {};
    for (const c of enabledColumns) columnTypes[c.key] = colTypeOf(effectiveCatalog, c.key);
    // Compra sugerida por Curva ABC: export dedicado com fórmulas (Compra total / Custo
    // total dinâmicos no Excel). Os demais relatórios usam o export genérico (valores).
    if (reportTypeId === COMPRA_SUGERIDA_ABC_ID) {
      // Nome do arquivo: genérico ("compra-sugerida[-rupturas]") a menos que um filtro
      // ESPECÍFICO esteja ativo (1 só valor) — aí ele aparece (ex.: "compra-sugerida-volt",
      // "compra-sugerida-capas"). Data/empresa entram uma única vez, via o export core.
      const fornecedorNome =
        companyKey === "nerd" && fornecedor
          ? (fornecedoresOpts.find((f) => f.id === fornecedor)?.nome ?? null)
          : null;
      const colecaoLabel =
        colecoes.length === 1
          ? (optColecoes.find((o) => o.value === colecoes[0])?.label ?? colecoes[0])
          : null;
      const hint = buildCompraSugeridaFileHint([
        fornecedorNome,
        produtoSelected?.name ?? null,
        grupos.length === 1 ? grupos[0] : null,
        linhas.length === 1 ? linhas[0] : null,
        subgrupos.length === 1 ? subgrupos[0] : null,
        grades.length === 1 ? grades[0] : null,
        colecaoLabel,
        cores.length === 1 ? cores[0] : null,
        tipos.length === 1 ? tipos[0] : null,
      ]);
      const baseLabel = wantsRupturas ? `${fileBase}-rupturas` : fileBase;
      void exportCompraSugeridaAbcXlsx(
        sortedRows,
        enabledColumns.map((c) => ({ key: c.key, label: c.label })),
        {
          reportLabel: hint ? `${baseLabel}-${hint}` : baseLabel,
          companyKey,
          range: { startDate: range.startDate, endDate: range.endDate },
          sheetName: meta?.label,
          columnTypes,
        }
      );
      return;
    }
    // Projeção de vendas: export dedicado (faixa dos meses, heat-map da projeção,
    // semáforo de urgência em "Dias p/ acabar" e legenda da regra do ritmo).
    if (reportTypeId === PROJECAO_VENDAS_ID) {
      const hint =
        produtosSelecionados.length === 1
          ? produtosSelecionados[0]!.name
          : produtosSelecionados.length > 1
            ? `${produtosSelecionados.length}-itens`
            : grupos.length === 1
              ? grupos[0]!
              : subgrupos.length === 1
                ? subgrupos[0]!
                : linhas.length === 1
                  ? linhas[0]!
                  : null;
      void exportProjecaoVendasXlsx(
        sortedRows,
        enabledColumns.map((c) => ({ key: c.key, label: c.label })),
        {
          companyKey,
          dataBase: new Date(),
          filialLabel,
          sheetName: meta?.label,
          columnTypes,
          janelaMeses: projecaoJanela,
          sazonalidade: projecaoSazonalidade,
          considerarEstoque: projecaoConsiderarEstoque,
          fileHint: hint,
        }
      );
      return;
    }
    // Custos de defeitos: mesmo layout do XLSX de compra (faixa de título, cabeçalho
    // azul-escuro, Custo total por fórmula e linha TOTAL somando peças e custo).
    if (reportTypeId === CUSTOS_DEFEITOS_ID) {
      void exportCustosDefeitosXlsx(
        sortedRows,
        enabledColumns.map((c) => ({ key: c.key, label: c.label })),
        { companyKey, companyName, columnTypes, sheetName: meta?.label }
      );
      return;
    }
    // Tickets detalhados: export dedicado em 3 abas (faixa por ticket com os itens
    // recolhíveis, tabela plana com autofiltro e resumo por ticket).
    if (reportTypeId === TICKETS_ID) {
      void exportTicketsXlsx(
        sortedRows,
        enabledColumns.map((c) => ({ key: c.key, label: c.label })),
        {
          companyKey,
          range: { startDate: range.startDate, endDate: range.endDate },
          filialLabel,
          columnTypes,
        }
      );
      return;
    }
    // Ranking de vendedores: produtos filtrados no topo, cartões de totais, pódio e mapa de
    // calor por produto + abas "Produtos" e "Vendedor × Produto".
    if (reportTypeId === RANKING_VENDEDORES_ID) {
      const hint = produtoSelected
        ? produtoSelected.name
        : produtoQuery.trim().length >= 2
          ? produtoQuery.trim()
          : produtosSelecionados.length === 1
            ? produtosSelecionados[0]!.name
            : produtosSelecionados.length > 1
              ? `${produtosSelecionados.length}-itens`
              : grupos.length === 1
                ? grupos[0]!
                : subgrupos.length === 1
                  ? subgrupos[0]!
                  : linhas.length === 1
                    ? linhas[0]!
                    : null;
      if (wantsRankingSimples) {
        void exportRankingSimplesXlsx(sortedRows, {
          companyKey,
          companyName,
          range: { startDate: range.startDate, endDate: range.endDate },
          filialLabel,
          summary,
          produtos: sideTables[SIDE_PRODUTOS] ?? [],
          lojas: sideTables[SIDE_LOJAS] ?? [],
          filtros: filtrosDoResultado,
          fileHint: hint,
        });
        return;
      }
      void exportRankingVendedoresXlsx(
        sortedRows,
        enabledColumns.map((c) => ({ key: c.key, label: c.label })),
        {
          companyKey,
          companyName,
          range: { startDate: range.startDate, endDate: range.endDate },
          filialLabel,
          columnTypes,
          summary,
          produtos: sideTables[SIDE_PRODUTOS] ?? [],
          vendedorProduto: sideTables[SIDE_VENDEDOR_PRODUTO] ?? [],
          filtros: filtrosDoResultado,
          fileHint: hint,
        }
      );
      return;
    }
    // CMV: mesmo layout do relatório de CMV (Lojas → E-commerce → Total, fórmulas vivas,
    // notas) + aba do Shopify item a item. Colunas fixas, independem do preset.
    if (reportTypeId === CMV_ID) {
      void exportCmvXlsx(sortedRows, {
        companyKey,
        companyName,
        range: { startDate: range.startDate, endDate: range.endDate },
        filialLabel,
        filtros: filtrosDoResultado,
        itens: sideTables[CMV_SIDE_ITENS] ?? [],
        info: sideTables[CMV_SIDE_INFO]?.[0] ?? null,
      });
      return;
    }
    // Contas a receber: o mesmo arquivo da planilha de contas a receber (Leia primeiro,
    // Visão geral, uma aba por ano, venda e % por forma de pagamento, Premissas com as
    // taxas editáveis e gráficos nativos). Colunas fixas, independem do preset.
    if (reportTypeId === CONTAS_RECEBER_ID) {
      void exportContasReceberXlsx(sortedRows, {
        companyKey,
        companyName,
        range: { startDate: range.startDate, endDate: range.endDate },
        filialLabel,
        vendas: sideTables[CR_SIDE_VENDAS] ?? [],
        info: sideTables[CR_SIDE_INFO]?.[0] ?? null,
        conferencia: sideTables[CR_SIDE_CONFERENCIA] ?? [],
        outros: sideTables[CR_SIDE_OUTROS] ?? [],
      });
      return;
    }
    // Vendas por preço: uma linha por ticket, com TOTAL e MÉDIA POR TICKET no rodapé.
    if (reportTypeId === VENDAS_POR_PRECO_ID) {
      void exportVendasPorPrecoXlsx(
        sortedRows,
        enabledColumns.map((c) => ({ key: c.key, label: c.label })),
        {
          companyKey,
          range: { startDate: range.startDate, endDate: range.endDate },
          filialLabel,
          valorMinimo: parseValorReais(valorMinimoTicket),
          sheetName: meta?.label,
          columnTypes,
        }
      );
      return;
    }
    // Clientes por filial: export dedicado com estilo (cabeçalho, zebra, linha TOTAL).
    if (reportTypeId === CLIENTES_FILIAL_ID) {
      void exportClientesFilialXlsx(
        sortedRows,
        enabledColumns.map((c) => ({ key: c.key, label: c.label })),
        {
          companyKey,
          range: { startDate: range.startDate, endDate: range.endDate },
          filialLabel,
          sheetName: meta?.label,
          columnTypes,
        }
      );
      return;
    }
    // Estoque por filial: export dedicado com heat-map de cores (zerados/negativos/positivos),
    // cabeçalho estilizado, zebra e linha TOTAL por filial.
    if (reportTypeId === ESTOQUE_REDE_ID) {
      void exportEstoqueRedeXlsx(
        sortedRows,
        enabledColumns.map((c) => ({ key: c.key, label: c.label })),
        {
          companyKey,
          range: { startDate: range.startDate, endDate: range.endDate },
          filialLabel,
          sheetName: meta?.label,
          columnTypes,
        }
      );
      return;
    }
    // Preset "Faturamento em abas": um XLSX com uma aba por valor do filtro escolhido
    // (+ aba "Resumo"). Mesmas linhas da tela — o agrupamento é só na hora de escrever.
    if (wantsAbasPorFiltro) {
      if (!abaDimensaoEfetiva) {
        alert(
          "Escolha em \"Quebrar abas por\" a dimensão das abas, ou marque valores em um filtro (ex.: 5 subgrupos)."
        );
        return;
      }
      const dim = abaDimensaoEfetiva;
      void exportRelatorioAbasXlsx(
        sortedRows,
        enabledColumns.map((c) => ({ key: c.key, label: c.label })),
        {
          reportLabel: meta?.label ?? "relatorio",
          fileBase,
          companyKey,
          range: { startDate: range.startDate, endDate: range.endDate },
          filialLabel,
          columnTypes,
          dimensao: {
            id: dim.id,
            label: dim.label,
            rowField: dim.rowField,
            hideColumns: dim.hideColumns,
          },
          // Coleção: a linha guarda o código; o rótulo bonito ("descrição (código)") vem
          // das opções do filtro.
          labelOf:
            dim.id === "colecao"
              ? (value: string) =>
                  optColecoes.find((o) => o.value === value)?.label ?? value
              : undefined,
        }
      );
      return;
    }
    void exportRelatorioXlsx(
      sortedRows,
      enabledColumns.map((c) => ({ key: c.key, label: c.label })),
      {
        reportLabel: meta?.label ?? "relatorio",
        fileBase,
        companyKey,
        range: { startDate: range.startDate, endDate: range.endDate },
        filialLabel,
        sheetName: meta?.label,
        columnTypes,
        // Estoque/cadastro/parados não têm período: o nome carimba a data de geração.
        semPeriodo: optionsFromStock,
      }
    );
  };

  // ---------- render ----------
  return (
    <div className={styles.wrapper}>
      <header className={styles.header}>
        <h1 className={styles.title}>Gerador de Relatórios</h1>
        <p className={styles.subtitle}>
          Monte a análise que você quiser: escolha o período, aplique filtros, ajuste as
          colunas e exporte. {companyName}.
        </p>
      </header>

      {/* Tipo de análise */}
      <section className={styles.panel}>
        <div className={styles.fieldRow}>
          <label className={styles.fieldLabel}>Tipo de análise</label>
          <select
            className={styles.select}
            value={reportTypeId}
            onChange={(e) => setReportTypeId(e.target.value)}
          >
            {REPORT_TYPES.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </div>
        {meta?.description && <p className={styles.hint}>{meta.description}</p>}
      </section>

      {/* Estoque inventário: painel próprio (escolhe lojas e baixa o arquivo pronto). */}
      {isInventario && <EstoqueInventarioPanel companyKey={companyKey} />}

      {!isInventario && (
      <>
      {/* Custos de defeitos: a lista colada é a entrada da análise (substitui os filtros).
          Uma peça por linha — o mesmo código repetido N vezes vira quantidade N. */}
      {isCustosDefeitos && (
        <section className={styles.panel}>
          <h2 className={styles.panelTitle}>Lista de produtos defeituosos</h2>
          <div className={styles.pasteBox}>
            <textarea
              className={styles.pasteArea}
              value={defeitosTexto}
              placeholder={
                "Cole a lista (um por linha — código de barra ou código do produto)\n050341\n050341\n050340"
              }
              onChange={(e) => setDefeitosTexto(e.target.value)}
              rows={12}
            />
            <div className={styles.pasteActions}>
              <span className={styles.pasteHint}>
                {(() => {
                  const linhasColadas = defeitosTexto
                    .split(/[\s,;]+/g)
                    .map((c) => c.trim())
                    .filter(Boolean);
                  return linhasColadas.length > 0
                    ? `${linhasColadas.length} peça(s) na lista`
                    : "Cada linha conta 1 peça. Repita o código para contar mais de uma.";
                })()}
              </span>
              {defeitosTexto.trim() !== "" && (
                <button
                  type="button"
                  className={styles.chipClearAll}
                  onClick={() => {
                    setDefeitosTexto("");
                    setDefeitosNaoEncontrados([]);
                  }}
                >
                  Limpar
                </button>
              )}
            </div>
            {defeitosNaoEncontrados.length > 0 && (
              <div className={styles.pasteHint}>
                {defeitosNaoEncontrados.length} código(s) não reconhecido(s):{" "}
                {defeitosNaoEncontrados.slice(0, 20).join(", ")}
                {defeitosNaoEncontrados.length > 20 ? "…" : ""}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Filtros */}
      {!isCustosDefeitos && (
      <section className={styles.panel}>
        <h2 className={styles.panelTitle}>Filtros</h2>
        <div className={styles.filtersGrid}>
          {supports("periodo") && (
            <DateRangeFilter value={range} onChange={setRange} label="Período" />
          )}
          {supports("filial") && (
            <FilialFilter
              companyKey={companyKey}
              value={filial}
              onChange={setFilial}
              module="sales"
              // Mesma opção da Estoque Consulta: permite rodar as análises de estoque
              // (Produtos parados, Produtos cadastro) escopadas na filial de defeito.
              includeFilialDefeito
            />
          )}
          {supports("estoqueFiliais") && (
            <MultiSelectFilter
              label="Filiais"
              value={estoqueFiliais}
              options={estoqueFilialOptions}
              onChange={setEstoqueFiliais}
            />
          )}
          {supports("valorTicket") && (
            <div className={styles.searchField}>
              <label className={styles.fieldLabel}>Valor do ticket igual ou maior que (R$)</label>
              <div className={styles.diasParadoRow}>
                <input
                  className={styles.input}
                  type="text"
                  inputMode="decimal"
                  value={valorMinimoTicket}
                  placeholder="ex.: 1.000"
                  onChange={(e) => setValorMinimoTicket(e.target.value)}
                />
                {valorMinimoTicket.trim() !== "" && (
                  <button
                    type="button"
                    className={styles.diasParadoClear}
                    onClick={() => setValorMinimoTicket("")}
                    aria-label="Limpar valor mínimo"
                  >
                    ×
                  </button>
                )}
              </div>
            </div>
          )}
          {supports("cmvEcom") && companyKey === "scarfme" && (
            <div className={styles.searchField}>
              <label className={styles.fieldLabel}>E-commerce considerado</label>
              <div className={styles.saldoRow}>
                <label
                  className={styles.checkLabel}
                  title="Notas já faturadas no Linx (filial E-COMMERCE). CMV exato pelo custo da nota; pedido do site ainda não faturado não entra."
                >
                  <input
                    type="radio"
                    name="cmvEcomFonte"
                    checked={cmvEcomFonte === "linx"}
                    onChange={() => setCmvEcomFonte("linx")}
                  />
                  Linx (faturado)
                </label>
                <label
                  className={styles.checkLabel}
                  title="Venda do Shopify (inclui o que ainda não foi faturado) com o custo do Linx pelo vínculo Shopify → Linx. CMV aproximado; o frete entra na receita com custo zero."
                >
                  <input
                    type="radio"
                    name="cmvEcomFonte"
                    checked={cmvEcomFonte === "shopify"}
                    onChange={() => setCmvEcomFonte("shopify")}
                  />
                  Shopify
                </label>
              </div>
            </div>
          )}
          {companyKey === "nerd" && fornecedoresOpts.length > 0 && (
            <div className={styles.searchField}>
              <label className={styles.fieldLabel}>Fornecedor</label>
              <select
                className={styles.select}
                value={fornecedor}
                onChange={(e) => setFornecedor(e.target.value)}
              >
                <option value="">Todos</option>
                {fornecedoresOpts.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.nome}
                  </option>
                ))}
              </select>
            </div>
          )}
          {supports("grupo") && (optGrupos.length > 0 || grupos.length > 0) && (
            <MultiSelectFilter
              label="Grupo"
              value={grupos}
              options={optGrupos}
              onChange={setGrupos}
              onOpen={() => void loadOptions("grupo")}
              loading={!!loadingOpt.grupo}
            />
          )}
          {supports("linha") && (optLinhas.length > 0 || linhas.length > 0) && (
            <MultiSelectFilter
              label="Linha"
              value={linhas}
              options={optLinhas}
              onChange={setLinhas}
              onOpen={() => void loadOptions("linha")}
              loading={!!loadingOpt.linha}
            />
          )}
          {supports("subgrupo") && (optSubgrupos.length > 0 || subgrupos.length > 0) && (
            <MultiSelectFilter
              label="Subgrupo"
              value={subgrupos}
              options={optSubgrupos}
              onChange={setSubgrupos}
              onOpen={() => void loadOptions("subgrupo")}
              loading={!!loadingOpt.subgrupo}
            />
          )}
          {supports("grade") && (optGrades.length > 0 || grades.length > 0) && (
            <MultiSelectFilter
              label="Grade"
              value={grades}
              options={optGrades}
              onChange={setGrades}
              onOpen={() => void loadOptions("grade")}
              loading={!!loadingOpt.grade}
            />
          )}
          {supports("colecao") && (optColecoes.length > 0 || colecoes.length > 0) && (
            <MultiSelectFilter
              label="Coleção"
              value={colecoes}
              options={optColecoes}
              onChange={setColecoes}
              onOpen={() => void loadOptions("colecao")}
              loading={!!loadingOpt.colecao}
            />
          )}
          {supports("cor") && (optCores.length > 0 || cores.length > 0) && (
            <MultiSelectFilter
              label="Cor"
              value={cores}
              options={optCores}
              onChange={setCores}
              onOpen={() => void loadOptions("cor")}
              loading={!!loadingOpt.cor}
            />
          )}
          {supports("tipo") && (optTipos.length > 0 || tipos.length > 0) && (
            <MultiSelectFilter
              label="Tipo"
              value={tipos}
              options={optTipos}
              onChange={setTipos}
              onOpen={() => void loadOptions("tipo")}
              loading={!!loadingOpt.tipo}
            />
          )}
          {supports("nome") && (
            <div className={styles.searchField}>
              <label className={styles.fieldLabel}>
                {supportsProdutosMulti
                  ? `Produtos (${produtosSelecionados.length} selecionado${produtosSelecionados.length === 1 ? "" : "s"})`
                  : "Nome / código / cód. barra"}
              </label>
              <div className={styles.searchWrap} ref={searchWrapRef}>
                <input
                  className={styles.input}
                  value={produtoQuery}
                  placeholder="Buscar produto..."
                  onChange={(e) => onProdutoQueryChange(e.target.value)}
                  onFocus={() => produtoResults.length > 0 && setProdutoDropdownOpen(true)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") setProdutoDropdownOpen(false);
                  }}
                />
                {(produtoQuery || produtoSelected) && (
                  <button type="button" className={styles.clearBtn} onClick={clearProduto}>
                    ×
                  </button>
                )}
                {produtoDropdownOpen && produtoResults.length > 0 && !produtoSelected && (
                  <div className={styles.searchDropdown}>
                    {produtoResults.slice(0, 30).map((p) => (
                      <button
                        type="button"
                        key={`${p.productId}`}
                        className={styles.searchItem}
                        onClick={() => pickProduto(p)}
                      >
                        <span className={styles.searchItemName}>{p.productName}</span>
                        <span className={styles.searchItemId}>{p.productId}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {/* Chips dos produtos escolhidos (só nas análises com filtro "produtos"):
                  a busca continua livre para ir somando item por item. */}
              {supportsProdutosMulti && produtosSelecionados.length > 0 && (
                <div className={styles.chips}>
                  {produtosSelecionados.map((p) => {
                    const corTxt = p.cor ? p.corDescricao || p.cor : "";
                    return (
                      <span
                        key={chipKey(p)}
                        className={styles.chip}
                        title={`${p.name} (${p.id})${p.cor ? ` · cor ${corTxt}` : " · todas as cores"}`}
                      >
                        <span className={styles.chipText}>
                          {p.name}
                          {corTxt ? ` · ${corTxt}` : ""}
                        </span>
                        <button
                          type="button"
                          className={styles.chipRemove}
                          onClick={() => removeProdutoChip(chipKey(p))}
                          aria-label={`Remover ${p.name}`}
                        >
                          ×
                        </button>
                      </span>
                    );
                  })}
                  <button
                    type="button"
                    className={styles.chipClearAll}
                    onClick={() => setProdutosSelecionados([])}
                  >
                    Limpar todos
                  </button>
                </div>
              )}
              {/* Colar lista de códigos (mesmo hábito da Lista Loja): resolve em lote e vira
                  chips. Código de barra fixa a cor; código do produto abre todas as cores. */}
              {supportsProdutosMulti && (
                <div className={styles.pasteBox}>
                  <textarea
                    className={styles.pasteArea}
                    value={codigosColados}
                    placeholder={"Colar lista de códigos (um por linha)\n050341\n050340\n050338"}
                    onChange={(e) => setCodigosColados(e.target.value)}
                    rows={3}
                  />
                  <div className={styles.pasteActions}>
                    <button
                      type="button"
                      className={styles.pasteBtn}
                      onClick={() => void adicionarCodigosColados()}
                      disabled={resolvendoCodigos || codigosColados.trim() === ""}
                    >
                      {resolvendoCodigos ? "Buscando…" : "Adicionar códigos"}
                    </button>
                    {codigosColados.trim() !== "" && (
                      <button
                        type="button"
                        className={styles.chipClearAll}
                        onClick={() => {
                          setCodigosColados("");
                          setAvisoCodigos(null);
                        }}
                      >
                        Limpar
                      </button>
                    )}
                  </div>
                  {avisoCodigos && <div className={styles.pasteHint}>{avisoCodigos}</div>}
                </div>
              )}
            </div>
          )}
          {supports("projecao") && (
            <div className={styles.searchField}>
              <label className={styles.fieldLabel}>Ritmo da projeção</label>
              <div className={styles.saldoRow}>
                <select
                  className={styles.select}
                  value={projecaoJanela}
                  onChange={(e) => setProjecaoJanela(Number(e.target.value))}
                  title="Quantos meses entram na média do ritmo. A janela sempre TERMINA no último mês com venda do item."
                >
                  {PROJECAO_JANELAS_MESES.map((n) => (
                    <option key={n} value={n}>{`Janela de ${n} meses`}</option>
                  ))}
                </select>
                <label
                  className={styles.checkLabel}
                  title="LIGADO: a projeção de cada mês é limitada pelo estoque atual e zera quando ele acaba (responde 'até quando o que tenho vai durar'). DESLIGADO: mostra a DEMANDA que o histórico sustenta, sem teto de estoque — é o modo para analisar antes de comprar, em que item já zerado continua mostrando quanto venderia. Dias p/ acabar e Demanda/Falta valem nos dois modos."
                >
                  <input
                    type="checkbox"
                    checked={projecaoConsiderarEstoque}
                    onChange={(e) => setProjecaoConsiderarEstoque(e.target.checked)}
                  />
                  Considerar estoque
                </label>
                <label
                  className={styles.checkLabel}
                  title="Distribui a projeção pelo peso de cada mês do ano (dez pesa mais, fev menos). O índice vem do histórico da PRÓPRIA seleção nos últimos 24 meses — em seleção pequena ele é ruidoso; use com um grupo/coleção inteiro. Sem 12 meses fechados de histórico, a projeção continua plana."
                >
                  <input
                    type="checkbox"
                    checked={projecaoSazonalidade}
                    onChange={(e) => setProjecaoSazonalidade(e.target.checked)}
                  />
                  Aplicar sazonalidade
                </label>
              </div>
            </div>
          )}
          {supports("diasParado") && (
            <div className={styles.searchField}>
              <label className={styles.fieldLabel}>Dias parado (opcional)</label>
              <div className={styles.diasParadoRow}>
                <select
                  className={styles.select}
                  value={diasParadoModo}
                  onChange={(e) => setDiasParadoModo(e.target.value as "lte" | "gte")}
                >
                  <option value="gte">Igual ou mais de</option>
                  <option value="lte">Até</option>
                </select>
                <input
                  className={styles.input}
                  type="number"
                  min={0}
                  step={1}
                  value={diasParadoValor}
                  placeholder="dias"
                  onChange={(e) => setDiasParadoValor(e.target.value)}
                />
                {diasParadoValor.trim() !== "" && (
                  <button
                    type="button"
                    className={styles.diasParadoClear}
                    onClick={() => setDiasParadoValor("")}
                    aria-label="Limpar dias parado"
                  >
                    ×
                  </button>
                )}
              </div>
            </div>
          )}
          {supports("saldoEstoque") && (
            <div className={styles.searchField}>
              <label className={styles.fieldLabel}>Saldo (opcional)</label>
              <div className={styles.saldoRow}>
                <label className={styles.checkLabel}>
                  <input
                    type="checkbox"
                    checked={incluirZerados}
                    onChange={(e) => setIncluirZerados(e.target.checked)}
                  />
                  Incluir zerados
                </label>
                <label className={styles.checkLabel}>
                  <input
                    type="checkbox"
                    checked={incluirNegativos}
                    onChange={(e) => setIncluirNegativos(e.target.checked)}
                  />
                  Incluir negativos
                </label>
              </div>
            </div>
          )}
          {wantsAbasPorFiltro && abaDimensoesDisponiveis.length > 0 && (
            <div className={styles.searchField}>
              <label className={styles.fieldLabel}>Quebrar abas por</label>
              <select
                className={styles.select}
                value={abaDimensao}
                onChange={(e) => setAbaDimensao(e.target.value as "" | AbaDimensaoId)}
              >
                <option value="">
                  {abaDimensaoEfetiva
                    ? `Automático (${abaDimensaoEfetiva.label})`
                    : "Automático (marque um filtro)"}
                </option>
                {abaDimensoesDisponiveis.map((d) => {
                  const n = abaSelecionados[d.id]?.length ?? 0;
                  return (
                    <option key={d.id} value={d.id}>
                      {n > 0 ? `${d.label} (${n} selecionado${n > 1 ? "s" : ""})` : d.label}
                    </option>
                  );
                })}
              </select>
              <p className={styles.hint}>
                O XLSX sai com uma aba por valor desta dimensão (só os itens e os totais
                daquela aba) + uma aba &quot;Resumo&quot; comparando todas. Sem valores
                marcados no filtro, gera uma aba por valor encontrado (máx. 40, o resto vai
                para &quot;Outros&quot;).
              </p>
            </div>
          )}
          {reportTypeId === COMPRA_SUGERIDA_ABC_ID && (
            <div className={styles.searchField}>
              <label className={styles.fieldLabel}>Produtos agrupados</label>
              <div className={styles.saldoRow}>
                <label className={styles.checkLabel}>
                  <input
                    type="checkbox"
                    checked={agruparProdutos}
                    onChange={(e) => setAgruparProdutos(e.target.checked)}
                  />
                  Reconhecer produtos agrupados (uma linha por grupo)
                </label>
              </div>
              <p className={styles.hint}>
                Usa o cadastro de <strong>Produto agrupado</strong>: os códigos do grupo viram
                uma linha só, com o nome do grupo, e a necessidade é calculada somando venda e
                estoque dos membros — igual à Curva ABC. Desligado, cada código pede reposição
                por conta própria, ignorando o estoque dos irmãos.
              </p>
            </div>
          )}
          {reportTypeId === COMPRA_SUGERIDA_ABC_ID && (
            <div className={styles.searchField}>
              <label className={styles.fieldLabel}>Transferências (opcional)</label>
              <div className={styles.saldoRow}>
                <label className={styles.checkLabel}>
                  <input
                    type="checkbox"
                    checked={considerarTransferencias}
                    onChange={(e) => toggleConsiderarTransferencias(e.target.checked)}
                  />
                  Incluir Transferência e Compra líquida
                </label>
              </div>
            </div>
          )}
        </div>
      </section>
      )}

      {/* Estrutura de colunas */}
      <section className={styles.panel}>
        <div className={styles.panelHeaderRow}>
          <h2 className={styles.panelTitle}>Estrutura de colunas</h2>
          <button
            type="button"
            className={styles.linkBtn}
            onClick={() => setColumnsOpen((o) => !o)}
          >
            {columnsOpen ? "Ocultar" : "Editar colunas"}
          </button>
        </div>

        <div className={styles.presetRow}>
          <label className={styles.fieldLabel}>Preset</label>
          <select
            className={styles.select}
            value={activePresetId}
            onChange={(e) => onSelectPreset(e.target.value)}
          >
            <optgroup label="Padrão">
              {allPresets.builtin.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </optgroup>
            {allPresets.backend.length > 0 && (
              <optgroup label="Salvos">
                {allPresets.backend.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            )}
          </select>

          <div className={styles.presetActions}>
            <button type="button" className={styles.btnSecondary} onClick={handleSaveAsNew}>
              Salvar como novo
            </button>
            {activeBackendPreset && (
              <>
                <button type="button" className={styles.btnSecondary} onClick={handleUpdatePreset}>
                  Atualizar
                </button>
                <button type="button" className={styles.btnSecondary} onClick={handleRenamePreset}>
                  Renomear
                </button>
                <button type="button" className={styles.btnDanger} onClick={handleDeletePreset}>
                  Excluir
                </button>
              </>
            )}
          </div>
        </div>

        {columnsOpen && (
          <div className={styles.columnEditor}>
            {workingColumns.map((col, idx) => (
              <div key={col.key} className={styles.columnRow}>
                <input
                  type="checkbox"
                  checked={col.enabled}
                  onChange={() => toggleColumn(col.key)}
                />
                <input
                  className={styles.colLabelInput}
                  value={col.label}
                  onChange={(e) => renameColumn(col.key, e.target.value)}
                  disabled={!col.enabled}
                />
                <span className={styles.colKey}>{col.key}</span>
                <div className={styles.colMoveBtns}>
                  <button
                    type="button"
                    className={styles.iconBtn}
                    onClick={() => moveColumn(idx, -1)}
                    disabled={idx === 0}
                    aria-label="Subir"
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className={styles.iconBtn}
                    onClick={() => moveColumn(idx, 1)}
                    disabled={idx === workingColumns.length - 1}
                    aria-label="Descer"
                  >
                    ↓
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Ações */}
      <section className={styles.actionsBar}>
        <button
          type="button"
          className={styles.btnPrimary}
          onClick={() => void handleGenerate()}
          disabled={loading}
        >
          {loading ? "Gerando..." : "Gerar relatório"}
        </button>
        <button
          type="button"
          className={styles.btnSecondary}
          onClick={handleExport}
          disabled={rows.length === 0}
        >
          {wantsAbasPorFiltro ? "Exportar XLSX (abas)" : "Exportar XLSX"}
        </button>
        {generatedOnce && !loading && (
          <span className={styles.resultMeta}>
            {total.toLocaleString("pt-BR")} linha(s)
            {truncated && " (exibindo as primeiras 5.000 — refine os filtros)"}
          </span>
        )}
      </section>

      {loading && (reportTypeId === COMPRA_SUGERIDA_ABC_ID || reportTypeId === PROJECAO_VENDAS_ID) && (
        <section className={styles.progressWrap}>
          <div className={styles.progressHeader}>
            <span className={styles.progressSpinner} aria-hidden="true" />
            <span className={styles.progressText}>
              {genProgress && genProgress.phase === "rupturas" && genProgress.total > 0
                ? `Verificando rupturas por loja… ${genProgress.done}/${genProgress.total} lojas`
                : genProgress && genProgress.phase === "lojas" && genProgress.total > 0
                ? `Calculando compra por loja… ${genProgress.done}/${genProgress.total} lojas`
                : genProgress && genProgress.phase === "meses" && genProgress.total > 0
                ? `Lendo vendas mês a mês… ${genProgress.done}/${genProgress.total} meses`
                : "Buscando vendas da rede…"}
            </span>
          </div>
          <div className={styles.progressBar}>
            {genProgress && genProgress.total > 0 ? (
              <div
                className={styles.progressFill}
                style={{ width: `${Math.round((genProgress.done / genProgress.total) * 100)}%` }}
              />
            ) : (
              <div className={`${styles.progressFill} ${styles.progressFillIndeterminate}`} />
            )}
          </div>
          <p className={styles.progressHint}>
            Lê o histórico de cada loja para calcular a compra sugerida — pode levar alguns
            instantes.
          </p>
        </section>
      )}

      {error && <div className={styles.error}>{error}</div>}

      {/* Ranking de vendedores: quais produtos entraram, do mais vendido ao menos vendido. */}
      {reportTypeId === RANKING_VENDEDORES_ID && !loading && (sideTables[SIDE_PRODUTOS]?.length ?? 0) > 0 && (() => {
        const produtosRk = sideTables[SIDE_PRODUTOS] ?? [];
        const visiveis = produtosRankingAbertos ? produtosRk : produtosRk.slice(0, 10);
        const comFiltro = filtrosDoResultado.length > 0;
        return (
          <section className={styles.panel}>
            <div className={styles.panelHeaderRow}>
              <h2 className={styles.panelTitle}>
                {comFiltro
                  ? produtosRk.length === 1
                    ? "Produto filtrado"
                    : `Produtos filtrados (${produtosRk.length.toLocaleString("pt-BR")})`
                  : `Todos os produtos (${produtosRk.length.toLocaleString("pt-BR")} vendidos no período)`}
              </h2>
              {produtosRk.length > 10 && (
                <button
                  type="button"
                  className={styles.btnSecondary}
                  onClick={() => setProdutosRankingAbertos((v) => !v)}
                >
                  {produtosRankingAbertos ? "Mostrar só os 10 primeiros" : `Ver todos (${produtosRk.length})`}
                </button>
              )}
            </div>
            {comFiltro && <p className={styles.hint}>{filtrosDoResultado.join("  ·  ")}</p>}
            <div className={styles.rankProdWrap}>
              <table className={styles.rankProdTable}>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Produto</th>
                    <th className={styles.rankProdNum}>Peças</th>
                    <th className={styles.rankProdNum}>% peças</th>
                    <th className={styles.rankProdNum}>Faturamento</th>
                    <th>Vendedor destaque</th>
                  </tr>
                </thead>
                <tbody>
                  {visiveis.map((p) => (
                    <tr key={String(p.PRODUTO)}>
                      <td className={styles.rankProdPos}>{formatCell(p.POSICAO, "int")}º</td>
                      <td>
                        {String(p.DESCRICAO ?? "")}{" "}
                        <span className={styles.rankProdCode}>{String(p.PRODUTO ?? "")}</span>
                      </td>
                      <td className={`${styles.rankProdNum} ${styles.rankProdStrong}`}>{formatCell(p.QTDE, "int")}</td>
                      <td className={styles.rankProdNum}>{formatCell(p.PARTICIPACAO, "percent")}</td>
                      <td className={styles.rankProdNum}>{formatCell(p.FATURAMENTO, "currency")}</td>
                      <td>
                        {p.DESTAQUE ? (
                          <>
                            {String(p.DESTAQUE)}{" "}
                            <span className={styles.rankProdCode}>{formatCell(p.DESTAQUE_QTDE, "int")} pç</span>
                          </>
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        );
      })()}

      {/* KPIs */}
      {summary.length > 0 && (
        <section className={styles.kpiGrid}>
          {summary.map((kpi) => (
            <div key={kpi.label} className={styles.kpiCard}>
              <span className={styles.kpiLabel}>{kpi.label}</span>
              <span className={styles.kpiValue}>{formatKpi(kpi.value, kpi.format)}</span>
            </div>
          ))}
        </section>
      )}

      {/* Tabela */}
      {enabledColumns.length === 0 ? (
        <div className={styles.empty}>Selecione ao menos uma coluna na estrutura.</div>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                {enabledColumns.map((col) => (
                  <th
                    key={col.key}
                    className={`${styles.th} ${isNumericType(colTypeOf(effectiveCatalog,col.key)) ? styles.thNumeric : ""}`}
                    onClick={() => toggleSort(col.key)}
                  >
                    {col.label}
                    {sortBy === col.key ? (sortDir === "asc" ? " ▲" : " ▼") : ""}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sortedRows.map((row, i) => (
                <tr key={i}>
                  {enabledColumns.map((col) => {
                    const type = colTypeOf(effectiveCatalog,col.key);
                    return (
                      <td
                        key={col.key}
                        className={`${styles.td} ${isNumericType(type) ? styles.tdNumeric : ""}`}
                      >
                        {formatCell(row[col.key], type)}
                      </td>
                    );
                  })}
                </tr>
              ))}
              {generatedOnce && sortedRows.length === 0 && !loading && (
                <tr>
                  <td className={styles.td} colSpan={enabledColumns.length}>
                    Nenhum resultado para os filtros selecionados.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      </>
      )}
    </div>
  );
}
