"use client";

import { useMemo, useState } from "react";

import { useAuth } from "@/components/auth/AuthContext";
import { canAccessCompany, hasFullPageAccess } from "@/lib/auth/permissions";

import ProjecaoFinanceiraPage from "./ProjecaoFinanceiraPage";
import styles from "./ProjecaoFinanceira.module.css";

export interface EmpresaProjecao {
  key: string;
  nome: string;
  anos: number[];
}

interface Props {
  /** Empresa da rota: é a aba que abre. */
  inicial: string;
  empresas: EmpresaProjecao[];
}

/**
 * Uma aba por empresa no topo da Projeção Financeira.
 *
 * A aba só MONTA no primeiro clique — a carga da projeção (venda mês a mês, estoque,
 * trânsito) leva até 2 minutos na primeira abertura do dia, e não faz sentido pagar isso pela
 * empresa que ninguém abriu. Depois de aberta ela fica montada (escondida) para voltar a ela
 * sem recarregar nem perder premissa não salva.
 */
export default function ProjecaoFinanceiraEmpresas({ inicial, empresas }: Props) {
  const { user } = useAuth();

  // Só as empresas que o usuário vê (a API também confere).
  const visiveis = useMemo(
    () =>
      user
        ? empresas.filter((e) => hasFullPageAccess(user.role) || canAccessCompany(user, e.key))
        : empresas.filter((e) => e.key === inicial),
    [empresas, user, inicial]
  );

  const [ativa, setAtiva] = useState(inicial);
  const [montadas, setMontadas] = useState<string[]>([inicial]);

  const abrir = (key: string) => {
    setAtiva(key);
    setMontadas((m) => (m.includes(key) ? m : [...m, key]));
  };

  const atual = visiveis.some((e) => e.key === ativa) ? ativa : visiveis[0]?.key;

  return (
    <div>
      {visiveis.length > 1 && (
        <div className={styles.empresas} role="tablist" aria-label="Empresa">
          {visiveis.map((e) => (
            <button
              key={e.key}
              type="button"
              role="tab"
              aria-selected={atual === e.key}
              className={`${styles.empresa} ${atual === e.key ? styles.empresaAtiva : ""}`}
              onClick={() => abrir(e.key)}
            >
              {e.nome}
            </button>
          ))}
        </div>
      )}
      {visiveis
        .filter((e) => montadas.includes(e.key) || e.key === atual)
        .map((e) => (
          <div key={e.key} hidden={e.key !== atual} role="tabpanel">
            <ProjecaoFinanceiraPage companyKey={e.key} anos={e.anos} />
          </div>
        ))}
    </div>
  );
}
