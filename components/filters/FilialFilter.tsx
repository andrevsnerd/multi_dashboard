"use client";

import { useState } from "react";

import {
  resolveCompany,
  type CompanyConfig,
  type CompanyKey,
  type CompanyModule,
  VAREJO_VALUE,
} from "@/lib/config/company";

import { getDefeitoFilial } from "@/lib/config/filiais-especiais";

import styles from "./FilialFilter.module.css";

interface FilialFilterProps {
  companyKey: CompanyKey;
  value: string | null;
  onChange: (value: string | null) => void;
  label?: string;
  module?: CompanyModule; // Permite escolher entre 'sales' ou 'inventory'
  /** Se informado, mostra apenas essas filiais no select (nomes canônicos). Admin vê todas. */
  allowedFiliais?: string[] | null;
  /** Esconde a opção VAREJO (ex.: controle de transferências em scarfme). */
  hideVarejo?: boolean;
  /**
   * Mostra a filial de DEFEITO da empresa (NERD DEFEITOS / BAZAR SCARF ME) como opção
   * extra, fora da lista de lojas. Ela vive fora do registry de propósito (não é loja,
   * não entra em vendas nem em "Todas as filiais"), mas CARREGA estoque de verdade —
   * então telas de consulta de estoque precisam poder selecioná-la. Opt-in: só as telas
   * que passam esta prop ganham a opção. Ver lib/config/filiais-especiais.ts.
   */
  includeFilialDefeito?: boolean;
  showActiveGroupHint?: boolean;
  /** Botão no mesmo tamanho do DateRangeFilter (cabeçalho do dashboard). */
  compact?: boolean;
  /**
   * Opção da loja Shopify (ex.: "SHOPIFY SCARFME"). Opt-in: só a tela principal passa.
   * Quando informada, ela SUBSTITUI a opção E-COMMERCE do Linx no menu.
   */
  shopifyOption?: { value: string; label: string } | null;
  /** Esconde a opção E-COMMERCE do Linx (ex.: supervisor/gerente na tela inicial). */
  hideEcommerce?: boolean;
  /**
   * Filial TRAVADA (gerente presa à própria loja — ver useEscopoFilialVendas): mostra só
   * o nome, sem menu. O servidor também força a filial; isto é só a tela.
   */
  lockedLabel?: string | null;
  companyConfigOverride?: Pick<
    CompanyConfig,
    "filialFilters" | "filialDisplayNames" | "filialGroups" | "activeFilials" | "ecommerceFilials"
  > | null;
}

export default function FilialFilter({
  companyKey,
  value,
  onChange,
  label = "Filial",
  module = "sales",
  allowedFiliais,
  hideVarejo = false,
  includeFilialDefeito = false,
  showActiveGroupHint = false,
  compact = false,
  shopifyOption = null,
  hideEcommerce = false,
  lockedLabel = null,
  companyConfigOverride = null,
}: FilialFilterProps) {
  const [isOpen, setIsOpen] = useState(false);

  if (lockedLabel) {
    return (
      <div className={styles.container}>
        {label ? <span className={styles.label}>{label}</span> : null}
        <button
          type="button"
          className={`${styles.button} ${compact ? styles.buttonCompact : ""}`}
          disabled
          title="Seu usuário vê apenas a sua loja"
          style={{ cursor: "default" }}
        >
          <span className={styles.buttonValue}>
            <span className={styles.valuePrimary}>{lockedLabel}</span>
          </span>
        </button>
      </div>
    );
  }

  const company = companyConfigOverride ?? resolveCompany(companyKey);
  const filiais = company?.filialFilters[module] ?? [];
  const displayNames = company?.filialDisplayNames ?? {};
  const isScarfme = companyKey === 'scarfme';
  const ecommerceFilials = company?.ecommerceFilials ?? [];
  const isEcommerceOption = (filial: string | null | undefined) =>
    Boolean(filial && ecommerceFilials.includes(filial));

  // Membros não-canônicos de grupos (ex: 'SCARF ME - PAULISTA RSR') → não mostrar no dropdown;
  // apenas a filial canônica do grupo aparece (ex: 'SCARFME ME - PAULISTA FFF' → "PAULISTA")
  const nonCanonicalGroupMembers = new Set<string>();
  if (company?.filialGroups) {
    const canonicals = new Set(Object.keys(company.filialGroups));
    for (const members of Object.values(company.filialGroups)) {
      for (const m of members) {
        if (!canonicals.has(m)) nonCanonicalGroupMembers.add(m);
      }
    }
  }

  // Filtrar filiais normais (sem ecommerce, sem membros não-canônicos de grupos)
  let normalFiliais = filiais.filter(f => !ecommerceFilials.includes(f) && !nonCanonicalGroupMembers.has(f));
  if (allowedFiliais && allowedFiliais.length > 0) {
    // Expandir allowedFiliais: se um membro de grupo está permitido, a filial canônica também fica visível
    const expandedAllowed = new Set<string>();
    allowedFiliais.forEach((a) => {
      expandedAllowed.add(a.trim().toUpperCase());
      // Se é membro de grupo, adicionar a filial canônica à lista expandida
      if (company) {
        const canonical = Object.entries(company.filialGroups ?? {}).find(([, members]) =>
          members.map(m => m.trim().toUpperCase()).includes(a.trim().toUpperCase())
        )?.[0];
        if (canonical) expandedAllowed.add(canonical.trim().toUpperCase());
      }
    });
    normalFiliais = normalFiliais.filter((f) =>
      expandedAllowed.has((f || "").trim().toUpperCase())
    );
  }

  // Obter a primeira filial de ecommerce (se houver e se permitida)
  let ecommerceFilial = ecommerceFilials.length > 0 && !hideEcommerce ? ecommerceFilials[0] : null;
  if (allowedFiliais && allowedFiliais.length > 0 && ecommerceFilial) {
    const allowedSet = new Set(allowedFiliais.map((a) => a.trim().toUpperCase()));
    if (!allowedSet.has((ecommerceFilial || "").trim().toUpperCase())) {
      ecommerceFilial = null;
    }
  }
  const ecommerceDisplayName = ecommerceFilial ? (displayNames[ecommerceFilial] ?? ecommerceFilial) : null;

  // Filial de defeito: opção extra, fora da lista de lojas. Respeita allowedFiliais —
  // quem não tem essa filial atribuída não a vê (mesma régua das lojas).
  const filialDefeito = ((): string | null => {
    if (!includeFilialDefeito) return null;
    const nome = getDefeitoFilial(companyKey) ?? null;
    if (!nome) return null;
    if (allowedFiliais && allowedFiliais.length > 0) {
      const allowedSet = new Set(allowedFiliais.map((a) => (a || "").trim().toUpperCase()));
      if (!allowedSet.has(nome.trim().toUpperCase())) return null;
    }
    return nome;
  })();

  const getGroupActiveHint = (filial: string | null): string | null => {
    if (!showActiveGroupHint || !company || !filial || filial === VAREJO_VALUE) return null;
    const members = company.filialGroups?.[filial] ?? null;
    if (!members || members.length <= 1) return null;
    return (
      company.activeFilials?.[filial] ??
      members.map((member) => company.activeFilials?.[member]).find(Boolean) ??
      null
    );
  };

  const displayValue = value === VAREJO_VALUE
    ? "VAREJO"
    : shopifyOption && (value === shopifyOption.value || isEcommerceOption(value))
    ? shopifyOption.label
    : isEcommerceOption(value)
    ? ecommerceDisplayName ?? "E-COMMERCE"
    : value
    ? displayNames[value] ?? value
    : "Todas as filiais";
  const displayActiveHint = getGroupActiveHint(value);

  return (
    <div className={styles.container}>
      {label ? <span className={styles.label}>{label}</span> : null}
      <button
        type="button"
        className={`${styles.button} ${compact ? styles.buttonCompact : ""} ${isOpen ? styles.buttonActive : ""}`}
        onClick={() => setIsOpen((prev) => !prev)}
      >
        <span className={styles.buttonValue}>
          <span className={styles.valuePrimary}>
            {displayValue}
            {displayActiveHint ? <span className={styles.valueSecondary}> ({displayActiveHint})</span> : null}
          </span>
        </span>
        <span>▼</span>
      </button>

      {isOpen ? (
        <>
          <div className={styles.backdrop} onClick={() => setIsOpen(false)} />
          <div className={styles.dropdown}>
            {/* Quando permissão é apenas uma filial, não mostrar "Todas as filiais" */}
            {(!allowedFiliais || allowedFiliais.length !== 1) && (
              <button
                type="button"
                className={`${styles.option} ${value === null ? styles.optionActive : ""}`}
                onClick={() => {
                  onChange(null);
                  setIsOpen(false);
                }}
              >
                Todas as filiais
              </button>
            )}
            {isScarfme && !hideVarejo && (
              <button
                type="button"
                className={`${styles.option} ${value === VAREJO_VALUE ? styles.optionActive : ""}`}
                onClick={() => {
                  onChange(VAREJO_VALUE);
                  setIsOpen(false);
                }}
              >
                VAREJO
              </button>
            )}
            {shopifyOption && (
              <button
                type="button"
                className={`${styles.option} ${value === shopifyOption.value ? styles.optionActive : ""}`}
                onClick={() => {
                  onChange(shopifyOption.value);
                  setIsOpen(false);
                }}
              >
                {shopifyOption.label}
              </button>
            )}
            {isScarfme && ecommerceFilial && !shopifyOption && (
              <button
                type="button"
                className={`${styles.option} ${value === ecommerceFilial ? styles.optionActive : ""}`}
                onClick={() => {
                  onChange(ecommerceFilial);
                  setIsOpen(false);
                }}
              >
                {ecommerceDisplayName}
              </button>
            )}
            {normalFiliais.map((filial) => {
              const displayName = displayNames[filial] ?? filial;
              const activeHint = getGroupActiveHint(filial);
              return (
                <button
                  key={filial}
                  type="button"
                  className={`${styles.option} ${value === filial ? styles.optionActive : ""}`}
                  onClick={() => {
                    onChange(filial);
                    setIsOpen(false);
                  }}
                >
                  <span className={styles.optionLabel}>
                    {displayName}
                    {activeHint ? <span className={styles.optionSecondary}> ({activeHint})</span> : null}
                  </span>
                </button>
              );
            })}
            {filialDefeito ? (
              <>
                <span className={styles.groupHeading}>Defeito</span>
                <button
                  type="button"
                  className={`${styles.option} ${value === filialDefeito ? styles.optionActive : ""}`}
                  onClick={() => {
                    onChange(filialDefeito);
                    setIsOpen(false);
                  }}
                >
                  {filialDefeito}
                </button>
              </>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}

