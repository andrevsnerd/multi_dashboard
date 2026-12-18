"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/components/auth/AuthContext";
import { useEscopoFilialVendas } from "@/lib/hooks/useEscopoFilialVendas";
import { hidesEcommerceDashboard } from "@/lib/auth/permissions";
import {
  getEcommerceSalesFilials,
  getGoalMembers,
  getVarejoGoalFilials,
  normalizeFilialLookupKey,
  resolveCompany,
  SHOPIFY_LABEL,
  SHOPIFY_VALUE,
  VAREJO_VALUE,
} from "@/lib/config/company";

import DateRangeFilter, {
  type DateRangeValue,
} from "@/components/filters/DateRangeFilter";
import FilialFilter from "@/components/filters/FilialFilter";
import SummaryCards from "@/components/dashboard/SummaryCards";
import DailyRevenueChart from "@/components/dashboard/DailyRevenueChart";
import GoalCard from "@/components/dashboard/GoalCard";
import GoalsModal from "@/components/dashboard/GoalsModal";
import CompanyRevenueLists from "@/components/dashboard/CompanyRevenueLists";
import ShopifyConciliacao from "@/components/dashboard/ShopifyConciliacao";
import type {
  MetricSummary,
  SalesSummary,
  FilialPerformance,
  CategoryRevenue,
  ProductRevenue,
} from "@/types/dashboard";
import { getCurrentMonthRange } from "@/lib/utils/date";

import styles from "./CompanyDashboard.module.css";

interface CompanyDashboardProps {
  companyKey: "nerd" | "scarfme";
  companyName: string;
}

const EMPTY_METRIC: MetricSummary = {
  currentValue: 0,
  previousValue: 0,
  changePercentage: 0,
};

const DEFAULT_SUMMARY: SalesSummary = {
  totalRevenue: { ...EMPTY_METRIC },
  totalQuantity: { ...EMPTY_METRIC },
  totalTickets: { ...EMPTY_METRIC },
  averageTicket: { ...EMPTY_METRIC },
  totalStockQuantity: { ...EMPTY_METRIC, changePercentage: null },
  totalStockValue: { ...EMPTY_METRIC, changePercentage: null },
};

interface DailyRevenueData {
  date: string;
  revenue: number;
}

interface DashboardData {
  filialPerformance: FilialPerformance[];
  topProducts: ProductRevenue[];
  topCategories: CategoryRevenue[];
  dailyRevenue: DailyRevenueData[];
  summary: SalesSummary;
  lastAvailableDate: string | null;
  availableRange: { start: string | null; end: string | null };
  goals: Record<string, number>;
  /** Loja Shopify (substitui o E-COMMERCE do Linx nesta tela). */
  shopify?: { loja: string; incluiFrete: boolean; frete: { atual: number; anterior: number } | null };
}

async function fetchDashboardData(
  company: string,
  range: DateRangeValue,
  filial: string | null,
  month: number,
  year: number,
  linhas: string[] | null,
  comFrete = true,
  username: string | null = null,
): Promise<DashboardData> {
  const isSameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();

  const effectiveEndDate = isSameDay(range.endDate, new Date()) ? new Date() : range.endDate;

  const params = new URLSearchParams({
    company,
    start: range.startDate.toISOString(),
    end: effectiveEndDate.toISOString(),
    month: String(month),
    year: String(year),
  });

  if (filial) {
    params.set("filial", filial);
  }

  (linhas ?? []).forEach((linha) => {
    params.append("linha", linha);
  });

  // Frete do Shopify: entra somado por padrão (checkbox "Incluir frete").
  if (!comFrete) params.set("frete", "0");

  // O servidor usa o usuário para esconder o e-commerce de supervisor/gerente.
  const response = await fetch(`/api/dashboard-data?${params.toString()}`, {
    cache: "no-store",
    headers: username ? { "x-auth-username": username } : undefined,
  });

  if (!response.ok) {
    let message = "Erro ao carregar dados do dashboard";
    try {
      const errJson = (await response.json()) as { error?: string; code?: string };
      if (errJson.error) message = errJson.error;
    } catch {
      // ignore
    }
    throw new Error(message);
  }

  return response.json() as Promise<DashboardData>;
}

export default function CompanyDashboard({
  companyKey,
  companyName,
}: CompanyDashboardProps) {
  const { user, isLoading: isLoadingAuth } = useAuth();
  const defaultFilialApplied = useRef(false);

  const initialRange = useMemo(() => {
    const range = getCurrentMonthRange();
    return { startDate: range.start, endDate: range.end };
  }, []);

  const [range, setRange] = useState<DateRangeValue>(initialRange);
  const [selectedFilial, setSelectedFilial] = useState<string | null>(null);

  const isSomenteVarejo = !isLoadingAuth && user?.somenteVarejo === true && companyKey === "scarfme";
  // Supervisor/gerente (e somenteVarejo): sem e-commerce/Shopify nesta tela — nem filial,
  // nem venda somada em "Todas", nem meta. O servidor aplica a mesma regra.
  const semEcommerce = !isLoadingAuth && hidesEcommerceDashboard(user, companyKey);
  const username = user?.username ?? null;
  // Gerente com filial atribuída: tela presa à loja dele (o servidor também força).
  const escopo = useEscopoFilialVendas(companyKey);

  // Aplica o padrão Varejo uma vez quando o usuário é carregado
  useEffect(() => {
    if (isLoadingAuth || defaultFilialApplied.current) return;
    defaultFilialApplied.current = true;
    if (user?.somenteVarejo && companyKey === "scarfme") {
      setSelectedFilial(VAREJO_VALUE);
    }
  }, [isLoadingAuth, user, companyKey]);
  const [filtrarEletronicos, setFiltrarEletronicos] = useState(companyKey === "nerd");
  // Shopify no lugar do E-COMMERCE do Linx (Scarf Me) / filial nova (NERD) — só nesta tela.
  const [comFrete, setComFrete] = useState(true);
  const shopifyOption = useMemo(
    () =>
      companyKey === "scarfme" || companyKey === "nerd"
        ? { value: SHOPIFY_VALUE, label: SHOPIFY_LABEL[companyKey] }
        : null,
    [companyKey],
  );
  const [dashboardData, setDashboardData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const [isGoalsModalOpen, setIsGoalsModalOpen] = useState(false);

  const monthYear = useMemo(() => {
    const date = range.startDate;
    return { month: date.getMonth(), year: date.getFullYear() };
  }, [range.startDate]);

  // Para NERD, o toggle "Eletrônicos" filtra somente a linha ELETRONICOS
  // (mesma lógica da Curva ABC e da página de Produtos).
  const linhas = useMemo<string[] | null>(
    () => (companyKey === "nerd" && filtrarEletronicos ? ["ELETRONICOS"] : null),
    [companyKey, filtrarEletronicos],
  );

  // Scarf Me sem e-commerce: "Todas" = VAREJO (lojas físicas).
  const effectiveFilial = escopo.restrita
    ? escopo.filial
    : isSomenteVarejo || (semEcommerce && companyKey === "scarfme" && selectedFilial === null)
      ? VAREJO_VALUE
      : selectedFilial;

  const rangeKey = useMemo(
    () =>
      `${range.startDate.toISOString()}::${range.endDate.toISOString()}::${effectiveFilial ?? "all"}::${(linhas ?? []).join(",")}::${comFrete ? "frete" : "sem-frete"}`,
    [range.startDate, range.endDate, effectiveFilial, linhas, comFrete],
  );

  useEffect(() => {
    // Espera saber quem é o usuário: senão a 1ª carga vem com e-commerce para quem não pode.
    if (isLoadingAuth || !escopo.pronto) return;
    let active = true;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const data = await fetchDashboardData(
          companyKey,
          range,
          effectiveFilial,
          monthYear.month,
          monthYear.year,
          linhas,
          comFrete,
          username,
        );
        if (active) {
          setDashboardData(data);
        }
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : "Não foi possível carregar o dashboard.");
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    }

    void load();

    return () => {
      active = false;
    };
  }, [companyKey, rangeKey, retryKey, range, effectiveFilial, monthYear.month, monthYear.year, linhas, comFrete, isLoadingAuth, username, escopo.pronto]);

  // Depois de salvar no modal, o card de meta já reflete o valor novo (sem recarregar
  // o dashboard) — só se o mês salvo for o mês que o dashboard está mostrando.
  const handleGoalsSaved = useCallback(
    (saved: { month: number; year: number }, goals: Record<string, number>) => {
      if (saved.month !== monthYear.month || saved.year !== monthYear.year) return;
      setDashboardData((prev) => (prev ? { ...prev, goals } : prev));
    },
    [monthYear.month, monthYear.year],
  );

  const summary: SalesSummary = useMemo(() => {
    if (!dashboardData) return DEFAULT_SUMMARY;
    return dashboardData.summary;
  }, [dashboardData]);

  const companyConfig = useMemo(() => resolveCompany(companyKey), [companyKey]);

  const currentGoal = useMemo(() => {
    if (!dashboardData || !companyConfig) return 0;
    const goals = dashboardData.goals;
    // Soma as metas gravadas para um conjunto de filiais. Casa por nome normalizado
    // (espaço duplo do Galeão etc.) e ignora chave que não é loja de vendas hoje
    // (ex.: IBIRAPUERA desativada) — a mesma lista que a consulta de faturamento usa.
    const sumGoals = (filiais: string[]) => {
      const wanted = new Set(filiais.map(normalizeFilialLookupKey));
      return Object.entries(goals).reduce(
        (sum, [filial, value]) =>
          wanted.has(normalizeFilialLookupKey(filial)) ? sum + (Number(value) || 0) : sum,
        0,
      );
    };
    if (effectiveFilial === SHOPIFY_VALUE) {
      // Loja Shopify: na Scarf Me herda a meta do e-commerce (soma dos CNPJs); NERD não tem.
      return sumGoals(getEcommerceSalesFilials(companyConfig));
    }
    if (effectiveFilial && effectiveFilial !== VAREJO_VALUE) {
      // Meta de um grupo = soma das metas de TODOS os membros, independente de qual
      // é a canônica/ativa. Vale para grupos lógicos (ex.: PAULISTA, meta toda na
      // canônica) E para e-commerce (meta dividida entre os membros) — somar cobre
      // os dois esquemas de gravação. getFilialGroupMembers devolve [filial] quando
      // não é grupo, e qualquer grupo futuro entra aqui sem mudança.
      // getGoalMembers ainda respeita o papel por período: meta gravada sob perna
      // histórica do e-commerce (MSC) soma no E-COMMERCE, não na Higienópolis.
      return sumGoals(getGoalMembers(companyConfig, effectiveFilial));
    }
    const salesFiliais = companyConfig.filialFilters.sales;
    if (effectiveFilial === VAREJO_VALUE || semEcommerce) {
      // VAREJO = só lojas físicas: a meta do e-commerce fica fora, igual ao faturamento.
      // Quem não vê e-commerce (supervisor/gerente) também nunca soma a meta dele.
      return sumGoals(getVarejoGoalFilials(companyConfig));
    }
    return sumGoals([...salesFiliais, ...getEcommerceSalesFilials(companyConfig)]);
  }, [dashboardData, effectiveFilial, companyConfig, semEcommerce]);

  const goalLabel =
    effectiveFilial === VAREJO_VALUE
      ? "Meta Varejo"
      : effectiveFilial
        ? "Meta da Filial"
        : "Meta Geral";

  const monthProjection = useMemo(() => {
    if (!dashboardData) return 0;
    const rawRevenue = dashboardData.summary.totalRevenue.currentValue;
    if (rawRevenue === 0) return 0;

    const referenceDate = range.endDate;
    const monthStart = new Date(referenceDate.getFullYear(), referenceDate.getMonth(), 1);
    const daysPassed =
      Math.floor((referenceDate.getTime() - monthStart.getTime()) / (1000 * 60 * 60 * 24)) + 1;
    if (daysPassed <= 0) return 0;

    const lastDayOfMonth = new Date(
      referenceDate.getFullYear(),
      referenceDate.getMonth() + 1,
      0,
    );
    const totalDaysInMonth = lastDayOfMonth.getDate();
    return (rawRevenue / daysPassed) * totalDaysInMonth;
  }, [dashboardData, range.endDate]);

  const availableSalesRange = useMemo(() => {
    if (!dashboardData) return { start: null, end: initialRange.endDate };
    return {
      start: dashboardData.availableRange.start
        ? new Date(dashboardData.availableRange.start)
        : null,
      end: dashboardData.availableRange.end
        ? new Date(dashboardData.availableRange.end)
        : initialRange.endDate,
    };
  }, [dashboardData, initialRange.endDate]);

  const handleRetry = () => {
    setError(null);
    setRetryKey((k) => k + 1);
  };

  const currentRevenue = summary.totalRevenue.currentValue;

  return (
    <>
      <div className={styles.wrapper}>
        <div className={styles.headerRow}>
          <div className={styles.controls}>
            <DateRangeFilter
              value={range}
              onChange={setRange}
              availableRange={
                availableSalesRange.start
                  ? {
                      startDate: availableSalesRange.start,
                      endDate: availableSalesRange.end ?? new Date(),
                    }
                  : undefined
              }
            />
            {!isSomenteVarejo && (
              <FilialFilter
                companyKey={companyKey}
                lockedLabel={escopo.restrita ? (escopo.rotulo ?? "Sua loja") : null}
                value={semEcommerce ? effectiveFilial : selectedFilial}
                onChange={setSelectedFilial}
                compact
                shopifyOption={semEcommerce ? null : shopifyOption}
                hideEcommerce={semEcommerce}
              />
            )}
            {shopifyOption && !isSomenteVarejo && !semEcommerce && (
              <label
                className={styles.checkboxLabel}
                title={`Soma o frete cobrado no ${shopifyOption.label} na venda${
                  dashboardData?.shopify?.frete ? ` (R$ ${Math.round(dashboardData.shopify.frete.atual).toLocaleString("pt-BR")} no período)` : ""
                }`}
              >
                <input type="checkbox" checked={comFrete} onChange={(e) => setComFrete(e.target.checked)} />
                Incluir frete
              </label>
            )}
            {/* Conferência com o site do Shopify: fica vermelho quando não bate (30/11/2026). */}
            {shopifyOption && !isSomenteVarejo && !semEcommerce && (effectiveFilial === null || effectiveFilial === SHOPIFY_VALUE) && (
              <ShopifyConciliacao
                companyKey={companyKey}
                lojaLabel={shopifyOption.label}
                startDate={range.startDate}
                endDate={range.endDate}
                username={username}
                reloadKey={retryKey}
              />
            )}
            {companyKey === "nerd" && (
              <label className={styles.checkboxLabel} title="Filtra apenas produtos da linha Eletrônicos">
                <input
                  type="checkbox"
                  checked={filtrarEletronicos}
                  onChange={(e) => setFiltrarEletronicos(e.target.checked)}
                />
                Eletrônicos
              </label>
            )}
            {error ? (
              <span className={styles.error}>
                {error}
                <button
                  type="button"
                  className={styles.retryButton}
                  onClick={handleRetry}
                >
                  Tentar novamente
                </button>
              </span>
            ) : null}
          </div>
          {/* Editor de metas: escondido de supervisor/gerente (mesma regra do e-commerce). */}
          {!isLoadingAuth && !semEcommerce && (
            <button
              type="button"
              className={styles.goalsButton}
              onClick={() => setIsGoalsModalOpen(true)}
            >
              Metas
            </button>
          )}
        </div>

        {loading && (
          <div className={styles.loadingBanner}>
            <span className={styles.loadingSpinner}></span>
            <span className={styles.loadingText}>Atualizando métricas…</span>
          </div>
        )}

        <div className={loading ? styles.contentLoading : undefined}>
          <SummaryCards
            summary={loading ? DEFAULT_SUMMARY : summary}
            companyName={companyName}
            dateRange={range}
          />
        </div>

        <div className={loading ? styles.contentLoading : undefined}>
          <div className={styles.overviewSection}>
            <div className={styles.chartsRow}>
              <GoalCard
                currentValue={loading ? 0 : currentRevenue}
                goal={currentGoal}
                projection={loading ? 0 : monthProjection}
                label={goalLabel}
              />
              <DailyRevenueChart
                companyKey={companyKey}
                startDate={range.startDate}
                endDate={range.endDate}
                filial={effectiveFilial}
                linhas={linhas}
                initialData={dashboardData?.dailyRevenue}
                username={username}
              />
            </div>
          </div>

          <CompanyRevenueLists
            companyKey={companyKey}
            startDate={range.startDate}
            endDate={range.endDate}
            filial={effectiveFilial}
            linhas={linhas}
            username={username}
            filialPerformance={dashboardData?.filialPerformance ?? []}
            summaryRevenue={summary.totalRevenue}
            initialProducts={dashboardData?.topProducts}
            initialCategories={dashboardData?.topCategories}
          />
        </div>
      </div>

      <GoalsModal
        companyKey={companyKey}
        isOpen={isGoalsModalOpen && !semEcommerce}
        onClose={() => setIsGoalsModalOpen(false)}
        monthYear={monthYear}
        onSaved={handleGoalsSaved}
        hideEcommerce={semEcommerce}
      />
    </>
  );
}
