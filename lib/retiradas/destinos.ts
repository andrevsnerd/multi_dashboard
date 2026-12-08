import type { CompanyKey } from "@/lib/config/company";
import { getFilialById, getFilialGroupById } from "@/lib/config/filial-registry";

/**
 * Retiradas do e-commerce: pedido do Shopify em que o cliente escolheu RETIRAR numa loja.
 *
 * A Scarf Me não usa a "retirada local" nativa do Shopify (nenhum local tem
 * localPickupSettings). A retirada é uma OPÇÃO DE FRETE — da Frenet ("Retire na loja Oscar
 * Freire| Rua Oscar Freire, 1053 - Jardim Paulista| ...", "Retire no Shopping Morumbi | ...")
 * ou criada à mão no pedido ("RETIRADA OSCAR FREIRE", "Retirada Shopping Morumbi"). Então o
 * pedido é reconhecido pelo TÍTULO do frete, e a loja pelo nome dentro desse título.
 *
 * Levantado em 08/12/2026 (pedidos desde 06/2026): Oscar Freire, Morumbi, Pátio Paulista,
 * Higienópolis, Villa Lobos e Iguatemi. A NERD não tem retirada (o "Local Delivery" de lá é
 * entrega), por isso só a Scarf Me entra.
 *
 * Arquivo puro (sem servidor): a tela usa os rótulos.
 */

export interface RetiradaDestino {
  /** Chave estável gravada no pedido. Nunca renomear: os pedidos já gravados apontam pra ela. */
  key: string;
  company: CompanyKey;
  label: string;
  /** Testados no título JÁ NORMALIZADO (minúsculo, sem acento). */
  padroes: RegExp[];
  /** Filial do registry (COD_FILIAL) ou grupo do registry (todas as pernas da loja). */
  filialRef: { filialId: string } | { groupId: string };
}

export const RETIRADA_DESTINOS: readonly RetiradaDestino[] = [
  { key: "oscar-freire", company: "scarfme", label: "Oscar Freire", padroes: [/oscar\s*freire/], filialRef: { groupId: "oscar-freire" } },
  { key: "morumbi", company: "scarfme", label: "Morumbi", padroes: [/morumbi/], filialRef: { filialId: "000055" } },
  { key: "paulista", company: "scarfme", label: "Pátio Paulista", padroes: [/paulista/], filialRef: { groupId: "paulista" } },
  { key: "higienopolis", company: "scarfme", label: "Higienópolis", padroes: [/higienopolis/], filialRef: { groupId: "higienopolis-scarfme" } },
  { key: "villa-lobos", company: "scarfme", label: "Villa Lobos", padroes: [/vill?a\s*lobos/], filialRef: { filialId: "000085" } },
  { key: "iguatemi", company: "scarfme", label: "Iguatemi", padroes: [/iguatemi/], filialRef: { filialId: "000059" } },
];

/** Empresas com retirada na loja. */
export const RETIRADAS_COMPANIES: readonly CompanyKey[] = ["scarfme"];

export function isRetiradasCompany(company: string | null | undefined): company is CompanyKey {
  return RETIRADAS_COMPANIES.includes(company as CompanyKey);
}

export function destinosDaEmpresa(company: CompanyKey): RetiradaDestino[] {
  return RETIRADA_DESTINOS.filter((d) => d.company === company);
}

export function getDestino(company: CompanyKey, key: string | null | undefined): RetiradaDestino | undefined {
  if (!key) return undefined;
  return RETIRADA_DESTINOS.find((d) => d.company === company && d.key === key);
}

/** COD_FILIAL de todas as pernas da loja (grupo) ou a filial única. */
export function filialIdsDoDestino(destino: RetiradaDestino): string[] {
  if ("groupId" in destino.filialRef) {
    return [...(getFilialGroupById(destino.filialRef.groupId)?.memberIds ?? [])];
  }
  return getFilialById(destino.filialRef.filialId) ? [destino.filialRef.filialId] : [];
}

function normalizar(texto: string | null | undefined): string {
  return (texto ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

const RETIRADA_RE = /\bretir(e|ada|ar|o)\b/;

/** O título do frete é de retirada na loja? */
export function ehRetirada(tituloFrete: string | null | undefined): boolean {
  return RETIRADA_RE.test(normalizar(tituloFrete));
}

/**
 * Loja de retirada pelo título do frete. Olha primeiro só o NOME da opção (antes do 1º
 * "|"): o endereço que vem depois pode citar outra loja — a Oscar Freire fica no "Jardim
 * Paulista". Se o nome não decidir, vale o título inteiro, mas só com uma loja casando.
 * Ambíguo ou sem loja → null (o e-commerce escolhe na tela).
 */
export function detectarDestino(company: CompanyKey, tituloFrete: string | null | undefined): string | null {
  const titulo = normalizar(tituloFrete);
  if (!titulo) return null;
  const destinos = destinosDaEmpresa(company);
  const casam = (texto: string) => destinos.filter((d) => d.padroes.some((p) => p.test(texto)));

  const noNome = casam(titulo.split("|")[0]);
  if (noNome.length === 1) return noNome[0].key;
  if (noNome.length > 1) return null;

  const noTitulo = casam(titulo);
  return noTitulo.length === 1 ? noTitulo[0].key : null;
}

// ── Estado do pedido na tela ────────────────────────────────────────────────

export type RetiradaStatus = "aguardando_envio" | "em_transito" | "recebido" | "cancelado";

export const RETIRADA_STATUS_LABEL: Record<RetiradaStatus, string> = {
  aguardando_envio: "Aguardando envio",
  em_transito: "Enviado à loja",
  recebido: "Recebido · pronto p/ retirada",
  cancelado: "Cancelado",
};

/** Cancelado no Shopify ANTES de sair do e-commerce não vai pra loja. Depois de enviado, segue o fluxo. */
export function statusDaRetirada(r: {
  cancelado: boolean;
  enviadoEm: string | null;
  recebidoEm: string | null;
}): RetiradaStatus {
  if (r.recebidoEm) return "recebido";
  if (r.enviadoEm) return "em_transito";
  if (r.cancelado) return "cancelado";
  return "aguardando_envio";
}
