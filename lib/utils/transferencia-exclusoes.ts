// Exclusões de sugestão do Controle de Transferências — módulo puro (client + server).
//
// Uma regra tira uma ou mais filiais da conta de transferência para os itens que casam
// com os critérios. Ex.: PAULISTA × subgrupo CETIM DE POLIESTER, papel "ambos" → a
// Paulista não recebe sugestão desses itens E não é chamada a enviar nenhum deles.
//
// Casamento: critérios de dimensões diferentes se somam (E); valores dentro da mesma
// dimensão são alternativas (OU). Regra sem nenhum critério de produto vale para TODOS
// os itens daquela filial. Filial é gravada pelo nome de exibição ("PAULISTA"), que é
// estável na troca de CNPJ do grupo — o nome canônico do banco muda com a perna ativa.

import type { ProdutoTransferencia } from "@/lib/repositories/controleTransferencias";

export type ExclusaoPapel = "ambos" | "origem" | "destino";

export const EXCLUSAO_DIMENSOES = [
  { key: "grupo", label: "Grupo" },
  { key: "subgrupo", label: "Subgrupo" },
  { key: "colecao", label: "Coleção" },
  { key: "linha", label: "Linha" },
  { key: "griffe", label: "Griffe" },
  { key: "tipo", label: "Tipo" },
  { key: "produto", label: "Produto" },
  { key: "cor", label: "Cor" },
] as const;

export type ExclusaoDimensao = (typeof EXCLUSAO_DIMENSOES)[number]["key"];

export type ExclusaoCriterios = Partial<Record<ExclusaoDimensao, string[]>>;

export interface TransferenciaExclusao {
  id: number;
  companyKey: string;
  /** Nomes de exibição das filiais (ex.: "PAULISTA"). */
  filiais: string[];
  papel: ExclusaoPapel;
  criterios: ExclusaoCriterios;
  ativo: boolean;
  observacao: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedBy: string | null;
  updatedAt: string;
}

export const PAPEL_LABEL: Record<ExclusaoPapel, string> = {
  ambos: "Não envia nem recebe",
  origem: "Não envia (não é origem)",
  destino: "Não recebe (não é destino)",
};

export function normExclusao(v: string | null | undefined): string {
  return (v || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

/** Valor de cada dimensão para um item da régua. */
export function valorDimensao(item: ProdutoTransferencia, dim: ExclusaoDimensao): string {
  const a = item.atributos;
  switch (dim) {
    case "grupo":
      return a?.grupo ?? "";
    case "subgrupo":
      return a?.subgrupo ?? item.subgrupo ?? "";
    case "colecao":
      return a?.colecao ?? "";
    case "linha":
      return a?.linha ?? "";
    case "griffe":
      return a?.griffe ?? "";
    case "tipo":
      return a?.tipo ?? "";
    case "produto":
      return item.produto ?? "";
    case "cor":
      return item.cor ?? "";
  }
}

export function criteriosVazios(c: ExclusaoCriterios | null | undefined): boolean {
  if (!c) return true;
  return EXCLUSAO_DIMENSOES.every((d) => !(c[d.key]?.length));
}

/** Índice pré-normalizado para checagem rápida dentro de calculateTransfers. */
export interface ExclusaoIndex {
  regras: Array<{
    filiais: Set<string>;
    origem: boolean;
    destino: boolean;
    criterios: Array<{ dim: ExclusaoDimensao; valores: Set<string> }>;
  }>;
}

export function buildExclusaoIndex(
  regras: TransferenciaExclusao[] | null | undefined
): ExclusaoIndex | null {
  const ativas = (regras ?? []).filter((r) => r.ativo && r.filiais.length > 0);
  if (ativas.length === 0) return null;
  return {
    regras: ativas.map((r) => ({
      filiais: new Set(r.filiais.map(normExclusao)),
      origem: r.papel === "ambos" || r.papel === "origem",
      destino: r.papel === "ambos" || r.papel === "destino",
      criterios: EXCLUSAO_DIMENSOES.flatMap((d) => {
        const vals = (r.criterios[d.key] ?? []).map(normExclusao).filter(Boolean);
        return vals.length ? [{ dim: d.key, valores: new Set(vals) }] : [];
      }),
    })),
  };
}

/**
 * Esta filial (nome de exibição) está excluída deste item no papel pedido?
 */
export function isExcluida(
  index: ExclusaoIndex | null | undefined,
  item: ProdutoTransferencia,
  filialDisplay: string,
  papel: "origem" | "destino"
): boolean {
  if (!index) return false;
  const f = normExclusao(filialDisplay);
  for (const r of index.regras) {
    if (papel === "origem" ? !r.origem : !r.destino) continue;
    if (!r.filiais.has(f)) continue;
    const casa = r.criterios.every((c) => c.valores.has(normExclusao(valorDimensao(item, c.dim))));
    if (casa) return true;
  }
  return false;
}
