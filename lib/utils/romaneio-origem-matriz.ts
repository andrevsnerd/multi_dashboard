/**
 * Conferência parcial de romaneio de SAÍDA — quem precisa da logística.
 *
 * Regra do dono (04/12/2026):
 *  - Romaneio que saiu da MATRIZ (NERD / SCARF ME - MATRIZ): a loja só lança
 *    direto se conferir tudo. Qualquer diferença vai para a revisão da logística
 *    (lib/utils/romaneio-revisao-store.ts) — nada entra até ela aprovar.
 *  - Romaneio ENTRE LOJAS: a loja tem autonomia. Confirma mesmo divergente, as
 *    peças conferidas entram, a diferença volta para a loja de origem e a
 *    listagem mostra o selo "Parcialmente confirmado".
 *
 * Usado na tela (RomaneioDetalhePage / RomaneioBipagemPanel) e na trava do
 * servidor (app/api/saidas-entradas-produtos/executar). Não depende da empresa
 * da URL: no corporativo a origem continua sendo o nome da filial no Linx.
 */
const FILIAIS_MATRIZ = new Set(["NERD", "SCARF ME - MATRIZ"]);

export function origemEhMatriz(filialOrigem: string | null | undefined): boolean {
  return FILIAIS_MATRIZ.has((filialOrigem || "").trim().toUpperCase());
}
