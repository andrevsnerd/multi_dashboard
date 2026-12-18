"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSearchParams } from "next/navigation";

import DateRangeFilter, {
  type DateRangeValue,
} from "@/components/filters/DateRangeFilter";
import FilialFilter from "@/components/filters/FilialFilter";
import { useEscopoFilialVendas } from "@/lib/hooks/useEscopoFilialVendas";
import VendedoresTable from "@/components/vendedores/VendedoresTable";
import MultiSelectFilter from "@/components/filters/MultiSelectFilter";
import type { VendedorItem } from "@/lib/repositories/vendedores-v2";
import type { CompanyKey } from "@/lib/config/company";
import { exportVendedoresToExcel } from "@/lib/utils/exportVendedores";

import styles from "./VendedoresPage.module.css";

interface VendedoresPageProps {
  companyKey: CompanyKey;
  companyName: string;
}

async function searchProducts(
  company: string,
  searchTerm: string
): Promise<Array<{ productId: string; productName: string }>> {
  if (!searchTerm || searchTerm.trim().length < 2) {
    return [];
  }

  const response = await fetch(
    `/api/products/search?company=${encodeURIComponent(company)}&q=${encodeURIComponent(searchTerm)}`,
    {
      cache: "no-store",
    }
  );

  if (!response.ok) {
    return [];
  }

  const json = (await response.json()) as {
    data: Array<{ productId: string; productName: string }>;
  };

  return json.data || [];
}

async function fetchVendedores(
  company: string,
  range: DateRangeValue,
  filial: string | null,
  grupos: string[],
  linhas: string[],
  colecoes: string[],
  subgrupos: string[],
  grades: string[],
  produtoId?: string | null,
  produtoSearchTerm?: string | null,
  headers?: Record<string, string>,
): Promise<VendedorItem[]> {
  const searchParams = new URLSearchParams({
    company,
    start: range.startDate.toISOString(),
    end: range.endDate.toISOString(),
  });

  if (filial) {
    searchParams.set("filial", filial);
  }

  grupos.forEach((grupo) => {
    searchParams.append("grupo", grupo);
  });

  linhas.forEach((linha) => {
    searchParams.append("linha", linha);
  });

  colecoes.forEach((colecao) => {
    searchParams.append("colecao", colecao);
  });

  subgrupos.forEach((subgrupo) => {
    searchParams.append("subgrupo", subgrupo);
  });

  grades.forEach((grade) => {
    searchParams.append("grade", grade);
  });

  if (produtoId) {
    searchParams.set("produtoId", produtoId);
  } else if (produtoSearchTerm && produtoSearchTerm.trim().length >= 2) {
    searchParams.set("produtoSearchTerm", produtoSearchTerm.trim());
  }

  searchParams.set("light", "0");

  const response = await fetch(`/api/vendedores?${searchParams.toString()}`, {
    cache: "no-store",
    headers,
  });

  if (!response.ok) {
    throw new Error("Erro ao carregar vendedores");
  }

  const json = (await response.json()) as {
    data: VendedorItem[];
  };

  return json.data;
}

function parseDateRangeFromSearchParams(sp: {
  get(name: string): string | null;
}): DateRangeValue | null {
  const startRaw = sp.get("start");
  const endRaw = sp.get("end");
  if (!startRaw || !endRaw) return null;
  const startDate = new Date(startRaw);
  const endDate = new Date(endRaw);
  if (
    Number.isNaN(startDate.getTime()) ||
    Number.isNaN(endDate.getTime())
  ) {
    return null;
  }
  return { startDate, endDate };
}

export default function VendedoresPage({
  companyKey,
  companyName,
}: VendedoresPageProps) {
  const searchParams = useSearchParams();

  const initialRange = useMemo(() => {
    const end = new Date();
    const start = new Date();
    start.setDate(start.getDate() - 14);
    return { startDate: start, endDate: end };
  }, []);

  const [range, setRange] = useState<DateRangeValue>(initialRange);

  const [filialEscolhida, setSelectedFilial] = useState<string | null>(null);
  // Gerente com filial atribuída: só a própria loja (o servidor também força).
  const escopo = useEscopoFilialVendas(companyKey);
  const selectedFilial = escopo.restrita ? escopo.filial : filialEscolhida;

  useLayoutEffect(() => {
    const fromUrl = parseDateRangeFromSearchParams(searchParams);
    if (fromUrl) setRange(fromUrl);
    if (searchParams.has("filial")) {
      const f = searchParams.get("filial");
      setSelectedFilial(f && f.trim() !== "" ? f.trim() : null);
    }
  }, [searchParams]);
  const [selectedGrupos, setSelectedGrupos] = useState<string[]>([]);
  const [selectedLinhas, setSelectedLinhas] = useState<string[]>([]);
  const [selectedColecoes, setSelectedColecoes] = useState<string[]>([]);
  const [selectedSubgrupos, setSelectedSubgrupos] = useState<string[]>([]);
  const [selectedGrades, setSelectedGrades] = useState<string[]>([]);
  const [searchTerm, setSearchTerm] = useState("");
  const [selectedProductId, setSelectedProductId] = useState<string | null>(null);
  const [selectedProductName, setSelectedProductName] = useState<string | null>(null);
  const [searchResults, setSearchResults] = useState<
    Array<{ productId: string; productName: string }>
  >([]);
  const [showSearchResults, setShowSearchResults] = useState(false);
  const searchContainerRef = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<VendedorItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [availableGrupos, setAvailableGrupos] = useState<string[]>([]);
  const [availableLinhas, setAvailableLinhas] = useState<string[]>([]);
  const [availableColecoes, setAvailableColecoes] = useState<string[]>([]);
  const [availableSubgrupos, setAvailableSubgrupos] = useState<string[]>([]);
  const [availableGrades, setAvailableGrades] = useState<string[]>([]);
  const [loadingLinhas, setLoadingLinhas] = useState(false);
  const [loadingColecoes, setLoadingColecoes] = useState(false);
  const [loadingSubgrupos, setLoadingSubgrupos] = useState(false);
  const [loadingGrades, setLoadingGrades] = useState(false);
  const loadedFiltersRef = useRef<Set<string>>(new Set());

  const rangeKey = useMemo(
    () =>
      `${range.startDate.toISOString()}::${range.endDate.toISOString()}::${selectedFilial ?? 'all'}::${selectedGrupos.join(',')}::${selectedLinhas.join(',')}::${selectedColecoes.join(',')}::${selectedSubgrupos.join(',')}::${selectedGrades.join(',')}::${selectedProductId ?? 'all'}::${searchTerm.trim()}`,
    [range.startDate, range.endDate, selectedFilial, selectedGrupos, selectedLinhas, selectedColecoes, selectedSubgrupos, selectedGrades, selectedProductId, searchTerm]
  );

  // Fechar dropdown ao clicar fora
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (
        searchContainerRef.current &&
        !searchContainerRef.current.contains(event.target as Node)
      ) {
        setShowSearchResults(false);
      }
    }

    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, []);

  // Buscar produtos ao digitar
  useEffect(() => {
    if (!searchTerm || searchTerm.trim().length < 2) {
      setSearchResults([]);
      setShowSearchResults(false);
      return;
    }

    // Se há produto selecionado, verificar se o texto mudou
    if (selectedProductId && selectedProductName) {
      // Se o texto é igual ao nome do produto selecionado, não buscar
      if (searchTerm.trim() === selectedProductName.trim()) {
        setShowSearchResults(false);
        return;
      }
      // Se mudou, já limpamos o selectedProductId no onChange, então continuar com a busca
    }

    let active = true;

    // Sempre mostrar o dropdown quando há texto (mesmo que não tenha resultados ainda)
    setShowSearchResults(true);

    async function performSearch() {
      try {
        const results = await searchProducts(companyKey, searchTerm);
        if (active) {
          setSearchResults(results);
        }
      } catch (err) {
        // Silenciosamente falhar
        if (active) {
          setSearchResults([]);
        }
      }
    }

    const timeoutId = setTimeout(performSearch, 300);

    return () => {
      active = false;
      clearTimeout(timeoutId);
    };
  }, [searchTerm, companyKey, selectedProductId, selectedProductName]);

  const handleProductSelect = useCallback((productId: string, productName: string) => {
    const trimmedName = productName.trim();
    setSelectedProductId(productId);
    setSelectedProductName(trimmedName);
    setSearchTerm(trimmedName);
    setShowSearchResults(false);
    setSearchResults([]);
  }, []);

  // Buscar grupos disponíveis para NERD
  useEffect(() => {
    if (companyKey !== "nerd") {
      setAvailableGrupos([]);
      return;
    }

    let active = true;

    async function loadGrupos() {
      try {
        const searchParams = new URLSearchParams({
          company: companyKey,
          start: range.startDate.toISOString(),
          end: range.endDate.toISOString(),
        });

        if (selectedFilial) {
          searchParams.set("filial", selectedFilial);
        }

        const response = await fetch(`/api/products/grupos?${searchParams.toString()}`, {
          cache: "no-store",
        });

        if (!response.ok) {
          return;
        }

        const json = (await response.json()) as {
          data: string[];
        };

        if (active) {
          setAvailableGrupos(json.data || []);
        }
      } catch {
        // silencioso
      }
    }

    void loadGrupos();

    return () => {
      active = false;
    };
  }, [companyKey, range.startDate, range.endDate, selectedFilial]);

  // Limpar cache dos filtros ScarfMe quando período ou filial mudar (para refetch ao abrir)
  useEffect(() => {
    if (companyKey !== "scarfme") return;
    loadedFiltersRef.current.clear();
    setAvailableLinhas([]);
    setAvailableColecoes([]);
    setAvailableSubgrupos([]);
    setAvailableGrades([]);
  }, [companyKey, range.startDate, range.endDate, selectedFilial]);

  const loadFilterIfNeeded = useCallback(
    (endpoint: "linhas" | "colecoes" | "subgrupos" | "grades") => {
      if (companyKey !== "scarfme") return;
      if (loadedFiltersRef.current.has(endpoint)) return;

      loadedFiltersRef.current.add(endpoint);
      const setLoading =
        endpoint === "linhas"
          ? setLoadingLinhas
          : endpoint === "colecoes"
            ? setLoadingColecoes
            : endpoint === "subgrupos"
              ? setLoadingSubgrupos
              : setLoadingGrades;
      const setter =
        endpoint === "linhas"
          ? setAvailableLinhas
          : endpoint === "colecoes"
            ? setAvailableColecoes
            : endpoint === "subgrupos"
              ? setAvailableSubgrupos
              : setAvailableGrades;

      setLoading(true);
      const searchParams = new URLSearchParams({
        company: companyKey,
        start: range.startDate.toISOString(),
        end: range.endDate.toISOString(),
      });
      if (selectedFilial) searchParams.set("filial", selectedFilial);

      fetch(`/api/products/${endpoint}?${searchParams.toString()}`, { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : Promise.resolve({ data: [] })))
        .then((json: { data: string[] }) => {
          setter(json.data || []);
        })
        .catch(() => {
          loadedFiltersRef.current.delete(endpoint);
        })
        .finally(() => setLoading(false));
    },
    [companyKey, range.startDate, range.endDate, selectedFilial]
  );

  useEffect(() => {
    if (!escopo.pronto) return;
    let active = true;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const vendedoresData = await fetchVendedores(
          companyKey,
          range,
          selectedFilial,
          selectedGrupos,
          selectedLinhas,
          selectedColecoes,
          selectedSubgrupos,
          selectedGrades,
          selectedProductId,
          selectedProductId ? null : (searchTerm && searchTerm.trim().length >= 2 ? searchTerm.trim() : null),
          escopo.authHeaders
        );
        if (active) {
          setData(vendedoresData);
        }
      } catch (err) {
        if (active) {
          setError(
            err instanceof Error
              ? err.message
              : "Não foi possível carregar os dados."
          );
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
  }, [companyKey, range, rangeKey, selectedFilial, escopo.pronto, escopo.authHeaders]);

  return (
    <div className={styles.wrapper}>
      <div className={styles.header}>
        <h1 className={styles.title}>Vendedores</h1>
        <div className={styles.controls}>
          <DateRangeFilter value={range} onChange={setRange} />
          <FilialFilter
            companyKey={companyKey}
            value={selectedFilial}
            onChange={setSelectedFilial}
            lockedLabel={escopo.restrita ? (escopo.rotulo ?? "Sua loja") : null}
          />
          {companyKey === "nerd" && (
            <MultiSelectFilter
              label="Grupo"
              value={selectedGrupos}
              options={availableGrupos}
              onChange={setSelectedGrupos}
            />
          )}
          {companyKey === "scarfme" && (
            <>
              <MultiSelectFilter
                label="Linha"
                value={selectedLinhas}
                options={availableLinhas}
                onChange={setSelectedLinhas}
                onOpen={() => loadFilterIfNeeded("linhas")}
                loading={loadingLinhas}
              />
              <MultiSelectFilter
                label="Coleção"
                value={selectedColecoes}
                options={availableColecoes}
                onChange={setSelectedColecoes}
                onOpen={() => loadFilterIfNeeded("colecoes")}
                loading={loadingColecoes}
              />
              <MultiSelectFilter
                label="Subgrupo"
                value={selectedSubgrupos}
                options={availableSubgrupos}
                onChange={setSelectedSubgrupos}
                onOpen={() => loadFilterIfNeeded("subgrupos")}
                loading={loadingSubgrupos}
              />
              <MultiSelectFilter
                label="Grade"
                value={selectedGrades}
                options={availableGrades}
                onChange={setSelectedGrades}
                onOpen={() => loadFilterIfNeeded("grades")}
                loading={loadingGrades}
              />
            </>
          )}
          <div className={styles.searchContainer} ref={searchContainerRef}>
            <div className={styles.searchLabel}>Produto</div>
            <div className={styles.searchInputWrapper}>
              <input
                type="text"
                className={styles.searchInput}
                placeholder="Digite o nome ou código do produto..."
                value={searchTerm}
                onChange={(e) => {
                  const value = e.target.value;
                  setSearchTerm(value);
                  
                  // Se o usuário está editando e o texto mudou do produto selecionado, limpar seleção
                  if (selectedProductId && selectedProductName) {
                    if (value.trim() !== selectedProductName.trim()) {
                      // Usuário está editando, limpar seleção para permitir nova busca
                      setSelectedProductId(null);
                      setSelectedProductName(null);
                    }
                  }
                  
                  if (!value) {
                    setSelectedProductId(null);
                    setSelectedProductName(null);
                    setShowSearchResults(false);
                    setSearchResults([]);
                  } else {
                    // Sempre permitir mostrar resultados quando há texto
                    if (value.trim().length >= 2) {
                      setShowSearchResults(true);
                    } else {
                      setShowSearchResults(false);
                      setSearchResults([]);
                    }
                  }
                }}
                onFocus={() => {
                  if (searchTerm.trim().length >= 2 && !selectedProductId) {
                    setShowSearchResults(true);
                  }
                  if (selectedProductId && selectedProductName && searchTerm.trim().length >= 2) {
                    if (searchTerm.trim() !== selectedProductName.trim()) {
                      setShowSearchResults(true);
                    }
                  }
                }}
              />
              {searchTerm && (
                <button
                  type="button"
                  className={styles.clearButton}
                  onClick={() => {
                    setSearchTerm("");
                    setSelectedProductId(null);
                    setSelectedProductName(null);
                    setData([]);
                    setShowSearchResults(false);
                    setSearchResults([]);
                  }}
                  aria-label="Limpar busca"
                >
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 16 16"
                    fill="none"
                    xmlns="http://www.w3.org/2000/svg"
                  >
                    <path
                      d="M12 4L4 12M4 4L12 12"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              )}
            </div>
            {showSearchResults && (
              <div className={styles.searchResults}>
                {searchTerm.trim().length >= 2 && (
                  <button
                    type="button"
                    className={styles.searchResultItem}
                    onClick={() => {
                      setSelectedProductId(null);
                      setSelectedProductName(null);
                      setShowSearchResults(false);
                      setSearchResults([]);
                    }}
                  >
                    <div className={styles.searchResultName}>
                      <strong>Buscar por: "{searchTerm}"</strong>
                    </div>
                    <div className={styles.searchResultId}>Mostrar todos os produtos que contêm este texto</div>
                  </button>
                )}
                {searchResults.length > 0 && (
                  <>
                    {searchTerm.trim().length >= 2 && (
                      <div className={styles.searchResultSeparator}></div>
                    )}
                    {searchResults.map((result) => (
                      <button
                        key={result.productId}
                        type="button"
                        className={styles.searchResultItem}
                        onClick={() => handleProductSelect(result.productId, result.productName)}
                      >
                        <div className={styles.searchResultName}>{result.productName}</div>
                        <div className={styles.searchResultId}>{result.productId}</div>
                      </button>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            className={styles.exportButton}
            onClick={() => exportVendedoresToExcel(data, companyKey, range)}
            disabled={loading || data.length === 0}
            title="Exportar vendedores para Excel"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
            >
              <path
                d="M8 2V11M8 11L5 8M8 11L11 8M2 14H14"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            Exportar XLSX
          </button>
          {error ? <span className={styles.error}>{error}</span> : null}
        </div>
      </div>

      {loading && (
        <div className={styles.loadingBanner}>
          <span className={styles.loadingSpinner}></span>
          <span className={styles.loadingText}>Carregando dados…</span>
        </div>
      )}

      <div className={loading ? styles.contentLoading : undefined}>
        <VendedoresTable 
          data={data} 
          loading={loading} 
          companyKey={companyKey}
          range={range}
          selectedFilial={selectedFilial}
          selectedGrupos={selectedGrupos}
          selectedLinhas={selectedLinhas}
          selectedColecoes={selectedColecoes}
          selectedSubgrupos={selectedSubgrupos}
          selectedGrades={selectedGrades}
          selectedProductId={selectedProductId}
          produtoSearchTerm={selectedProductId ? null : (searchTerm && searchTerm.trim().length >= 2 ? searchTerm.trim() : null)}
        />
      </div>
    </div>
  );
}

