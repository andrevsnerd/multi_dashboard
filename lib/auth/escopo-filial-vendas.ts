import "server-only";

import { NextResponse } from "next/server";

import { findUserByUsername } from "@/lib/auth/users-store";
import { usaEscopoFilialVendas } from "@/lib/auth/permissions";
import {
  getFilialGroupMembers,
  normalizeFilialLookupKey,
  resolveCompany,
  type CompanyConfig,
} from "@/lib/config/company";
import { FILIAIS, getFilialById } from "@/lib/config/filial-registry";
import { idForFilialRef } from "@/lib/server/company-live";
import { getPermissaoByUsername } from "@/lib/utils/transferencia-permissoes-store";

/**
 * ════════════════════════════════════════════════════════════════════════════
 *  ESCOPO DE FILIAL NAS TELAS DE VENDA — fonte única
 * ════════════════════════════════════════════════════════════════════════════
 *
 * Gerente de loja (ESCOPO_FILIAL_VENDAS_ROLES) com filial atribuída vê venda SÓ da
 * própria loja: Dashboard, Produtos por Venda e Vendedores. Quem decide é o SERVIDOR —
 * a rota ignora a filial que veio na URL e usa a do usuário (`filialDoEscopo`); o
 * filtro travado na tela é só conforto.
 *
 * A filial atribuída mora em `transferencia_permissoes` (mesma fonte do VM, Retiradas e
 * Romaneios). Ela é resolvida pelo COD_FILIAL do registry, então a loja de GRUPO
 * (ex.: OSCAR FREIRE = 000062 + 000110) sai inteira, com o histórico das duas pernas.
 *
 * Falha FECHADA: gerente com filial atribuída que não se resolve nesta empresa recebe
 * `restrita: true, filial: null` e as rotas respondem 403 (`respostaSemFilial`).
 */
export interface EscopoFilialVendas {
  /** true = só vê a própria loja. */
  restrita: boolean;
  /** Valor do filtro de filial (nome canônico estático, o mesmo que o FilialFilter manda). */
  filial: string | null;
  /** Nome de exibição (ex.: "OSCAR FREIRE"). */
  rotulo: string | null;
  /** COD_FILIAL de todas as pernas da loja (grupo inteiro). */
  ids: string[];
}

export const ESCOPO_LIVRE: EscopoFilialVendas = { restrita: false, filial: null, rotulo: null, ids: [] };

const SEM_FILIAL: EscopoFilialVendas = { restrita: true, filial: null, rotulo: null, ids: [] };

/** Cache curto: o dashboard dispara várias rotas em paralelo para o mesmo usuário. */
const CACHE_TTL_MS = 60_000;
const cache = new Map<string, { at: number; escopo: Promise<EscopoFilialVendas> }>();

const norm = (v: string | null | undefined) => normalizeFilialLookupKey(v ?? "");

/** Nome estático → valor que o FilialFilter usa para a loja (canônica do grupo / 1º e-commerce). */
function canonicaDoFiltro(config: CompanyConfig, nome: string): string {
  const alvo = norm(nome);
  for (const [canonica, membros] of Object.entries(config.filialGroups ?? {})) {
    if (membros.some((m) => norm(m) === alvo)) return canonica;
  }
  const ecommerce = config.ecommerceFilials ?? [];
  if (ecommerce.some((e) => norm(e) === alvo)) return ecommerce[0];
  return nome;
}

async function calcularEscopo(username: string, company: string): Promise<EscopoFilialVendas> {
  const user = await findUserByUsername(username).catch(() => null);
  if (!user || !usaEscopoFilialVendas(user.role)) return ESCOPO_LIVRE;

  const permissao = await getPermissaoByUsername(user.username).catch(() => null);
  const ref = (permissao?.filialAtribuida ?? "").trim();
  if (!ref || ref.toUpperCase() === "TODAS") return ESCOPO_LIVRE;

  const config = resolveCompany(company);
  const id = await idForFilialRef(ref).catch(() => null);
  const def = id ? getFilialById(id) : undefined;
  if (!config || !def || def.company !== config.key) return SEM_FILIAL;

  const ids = def.group
    ? FILIAIS.filter((f) => f.group === def.group).map((f) => f.id)
    : def.ecommerce
      ? FILIAIS.filter((f) => f.company === def.company && f.ecommerce).map((f) => f.id)
      : [def.id];
  const filial = canonicaDoFiltro(config, def.dbNameFallback);
  return {
    restrita: true,
    filial,
    rotulo: config.filialDisplayNames?.[filial] ?? def.display,
    ids,
  };
}

/** Escopo do usuário nesta empresa. Sem usuário = livre (mesmo contrato das demais rotas). */
export async function resolverEscopoFilialVendas(
  username: string | null | undefined,
  company: string | null | undefined,
): Promise<EscopoFilialVendas> {
  const u = (username ?? "").trim().toLowerCase();
  const c = (company ?? "").trim().toLowerCase();
  if (!u || !c) return ESCOPO_LIVRE;

  const key = `${u}::${c}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.escopo;

  const escopo = calcularEscopo(u, c).catch(() => SEM_FILIAL);
  cache.set(key, { at: Date.now(), escopo });
  return escopo;
}

/** Atalho para rotas: lê o header `x-auth-username`. */
export function escopoDaRequest(request: Request, company: string | null | undefined) {
  return resolverEscopoFilialVendas(request.headers.get("x-auth-username"), company);
}

/** Filial que a rota deve consultar: a do escopo, se restrita; senão a pedida. */
export function filialDoEscopo(escopo: EscopoFilialVendas, pedida: string | null): string | null {
  return escopo.restrita ? escopo.filial : pedida;
}

/**
 * True se uma filial específica (nome vivo de uma perna, COD ou canônica — como chega
 * nas rotas de detalhe) pertence à loja do escopo. Escopo livre: sempre true.
 */
export async function escopoPermiteFilial(
  escopo: EscopoFilialVendas,
  filial: string | null | undefined,
): Promise<boolean> {
  if (!escopo.restrita) return true;
  const raw = (filial ?? "").trim();
  if (!raw || !escopo.filial) return false;
  const id = await idForFilialRef(raw).catch(() => null);
  if (id && escopo.ids.includes(id)) return true;
  const config = resolveCompany(FILIAIS.find((f) => f.id === escopo.ids[0])?.company);
  const membros = config ? getFilialGroupMembers(config, escopo.filial) : [escopo.filial];
  return membros.some((m) => norm(m) === norm(raw));
}

/**
 * True se uma linha de resultado (ex.: ranking de filiais do dashboard) é da loja do
 * escopo — casa pelo nome de qualquer perna ou pelo nome de exibição.
 */
export function linhaDoEscopo(
  escopo: EscopoFilialVendas,
  config: CompanyConfig | null,
  filial: string | null | undefined,
  filialDisplayName?: string | null,
): boolean {
  if (!escopo.restrita) return true;
  if (!escopo.filial) return false;
  const membros = config ? getFilialGroupMembers(config, escopo.filial) : [escopo.filial];
  if (membros.some((m) => norm(m) === norm(filial))) return true;
  return !!escopo.rotulo && !!filialDisplayName && norm(filialDisplayName) === norm(escopo.rotulo);
}

export function respostaSemFilial() {
  return NextResponse.json(
    { error: "Seu usuário vê apenas a própria loja, mas não há filial desta empresa atribuída a ele." },
    { status: 403 },
  );
}

export function respostaForaDoEscopo() {
  return NextResponse.json({ error: "Você só pode consultar a sua loja." }, { status: 403 });
}
