"use client";

import { useEffect, useMemo, useState } from "react";

import { useAuth } from "@/components/auth/AuthContext";
import { usaEscopoFilialVendas } from "@/lib/auth/permissions";

/**
 * Escopo de filial nas telas de venda (ver lib/auth/escopo-filial-vendas.ts).
 *
 * `pronto` = já se sabe se o usuário é restrito; as telas esperam por ele antes da 1ª
 * carga (senão a tela piscaria "Todas as filiais"). `authHeaders` vai em TODA chamada
 * de dados destas telas — é por ele que o servidor aplica o escopo.
 */
export interface EscopoFilialVendasCliente {
  pronto: boolean;
  restrita: boolean;
  /** Valor do filtro de filial travado (null = livre). */
  filial: string | null;
  rotulo: string | null;
  username: string | null;
  authHeaders: Record<string, string> | undefined;
}

export function useEscopoFilialVendas(companyKey: string): EscopoFilialVendasCliente {
  const { user, isLoading } = useAuth();
  const username = user?.username ?? null;
  const precisaConsultar = !isLoading && !!username && usaEscopoFilialVendas(user?.role);

  const [resultado, setResultado] = useState<{
    key: string;
    restrita: boolean;
    filial: string | null;
    rotulo: string | null;
  } | null>(null);

  const key = `${username ?? ""}::${companyKey}`;

  useEffect(() => {
    if (!precisaConsultar || !username) return;
    let ativo = true;
    fetch(`/api/auth/escopo-filial?company=${encodeURIComponent(companyKey)}`, {
      cache: "no-store",
      headers: { "x-auth-username": username },
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j: { restrita?: boolean; filial?: string | null; rotulo?: string | null }) => {
        if (!ativo) return;
        setResultado({ key, restrita: j.restrita === true, filial: j.filial ?? null, rotulo: j.rotulo ?? null });
      })
      .catch(() => {
        // Sem resposta: trava sem filial (o servidor decide e responde 403 se for o caso).
        if (ativo) setResultado({ key, restrita: true, filial: null, rotulo: null });
      });
    return () => {
      ativo = false;
    };
  }, [precisaConsultar, username, companyKey, key]);

  return useMemo(() => {
    const authHeaders = username ? { "x-auth-username": username } : undefined;
    if (isLoading) {
      return { pronto: false, restrita: false, filial: null, rotulo: null, username, authHeaders };
    }
    if (!precisaConsultar) {
      return { pronto: true, restrita: false, filial: null, rotulo: null, username, authHeaders };
    }
    if (!resultado || resultado.key !== key) {
      return { pronto: false, restrita: false, filial: null, rotulo: null, username, authHeaders };
    }
    return {
      pronto: true,
      restrita: resultado.restrita,
      filial: resultado.filial,
      rotulo: resultado.rotulo,
      username,
      authHeaders,
    };
  }, [isLoading, precisaConsultar, resultado, key, username]);
}
