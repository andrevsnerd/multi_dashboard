'use client';

import { useEffect, useState } from 'react';

import type { ColisoesCor } from '@/lib/utils/cor-chave';

/**
 * Colisões de cor ('06' × '6' cadastradas como cores diferentes) para as telas.
 * Uma busca por sessão do navegador; enquanto não chega, vale a regra antiga
 * (consolida), que é o certo para todos os outros produtos.
 */
let cache: Set<string> | null = null;
let pendente: Promise<Set<string>> | null = null;

function buscar(): Promise<Set<string>> {
  if (cache) return Promise.resolve(cache);
  if (!pendente) {
    pendente = fetch('/api/cores/colisoes', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : { colisoes: [] }))
      .then((d: { colisoes?: string[] }) => {
        cache = new Set(d.colisoes ?? []);
        return cache;
      })
      .catch(() => new Set<string>())
      .finally(() => {
        pendente = null;
      });
  }
  return pendente;
}

export function useColisoesCor(): ColisoesCor {
  const [colisoes, setColisoes] = useState<ColisoesCor>(() => cache ?? new Set<string>());
  useEffect(() => {
    let vivo = true;
    void buscar().then((c) => {
      if (vivo) setColisoes(c);
    });
    return () => {
      vivo = false;
    };
  }, []);
  return colisoes;
}
