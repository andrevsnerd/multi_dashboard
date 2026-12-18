import { LEGACY_PERMISSION_FALLBACKS } from "@/lib/config/page-permissions";
import { NAV_ROUTE_MAP } from "@/lib/config/nav-route-map";
import { isFilialDefeito } from "@/lib/config/filiais-especiais";
import type { CompanyKey, PermissionKey, RoleKey, UserSession } from "@/types/auth";

const ALL_COMPANIES: CompanyKey[] = ["nerd", "scarfme", "corporativo"];

/**
 * Normaliza roles legados para o conjunto atual. O antigo "gestor" virou "gerente".
 * Usado na leitura de registros (banco/arquivo) para compatibilidade.
 */
export function normalizeRole(role: string | null | undefined): RoleKey {
  if (role === "gestor") return "gerente";
  return (role ?? "gerente") as RoleKey;
}

/**
 * Funcoes que enxergam TODAS as paginas, como o admin (sem depender da lista de
 * permissoes). O diretor entra aqui: ve literalmente tudo, so nao acessa /admin.
 */
export const FULL_ACCESS_ROLES: RoleKey[] = ["admin", "diretor"];

/** True se a funcao ve todas as paginas (nao depende da lista de permissoes). */
export function hasFullPageAccess(role: RoleKey | undefined | null): boolean {
  return !!role && FULL_ACCESS_ROLES.includes(role);
}

/**
 * Funcoes somente-leitura: veem tudo o que lhes cabe, mas nunca executam acoes
 * operacionais (transferencias, ajustes, edicao de romaneios, cadastro corporativo).
 */
export const READ_ONLY_ROLES: RoleKey[] = ["diretor", "supervisor", "financeiro"];

/**
 * FINANCEIRO: funcao de consulta da area financeira (Controle Financeiro, orcado,
 * faturamento, vendas). Somente-leitura (READ_ONLY_ROLES) e ve custo
 * (CUSTO_VISIBLE_ROLES). Nao e acesso total: cada pagina continua dependendo da
 * lista de permissoes do usuario — o admin parte de FINANCEIRO_PERMISSOES_PADRAO.
 * Passa pela trava do Controle Financeiro (junto com admin, diretor e logistica).
 */
export const FINANCEIRO_PERMISSOES_PADRAO: PermissionKey[] = [
  "controle-financeiro",
  "planejamento-receita",
  "gastos-compra",
  "compras-transito",
  "faturamento",
  "dashboard",
  "vendedores",
  "clientes",
  "produtos",
  "gerador-relatorios",
];

/** True se a funcao e somente-leitura (nao pode executar acoes que gravam dados). */
export function isReadOnlyRole(role: RoleKey | undefined | null): boolean {
  return !!role && READ_ONLY_ROLES.includes(role);
}

/** True se o usuario pode executar acoes de mutacao de dados de empresa. */
export function canMutate(user: UserSession | null): boolean {
  if (!user) return false;
  return !isReadOnlyRole(user.role);
}

/**
 * Funcoes que NAO veem o e-commerce (Shopify / E-COMMERCE do Linx) na tela inicial do
 * dashboard: nem a filial, nem a venda somada em "Todas", nem a meta. Regra do dono,
 * 11/11/2026. Usuario com a flag `somenteVarejo` (Scarf Me) tambem fica de fora.
 */
export const SEM_ECOMMERCE_DASHBOARD_ROLES: RoleKey[] = ["supervisor", "gerente"];

/** True se o usuario nao pode ver o e-commerce na tela inicial desta empresa. */
export function hidesEcommerceDashboard(
  user: Pick<UserSession, "role" | "somenteVarejo"> | null | undefined,
  companyKey: string | null | undefined,
): boolean {
  if (!user) return false;
  if (SEM_ECOMMERCE_DASHBOARD_ROLES.includes(user.role)) return true;
  return user.somenteVarejo === true && companyKey === "scarfme";
}

/**
 * Quem grava a meta da Black e a meta do Shopify (metas_paineis). Diretor entra mesmo
 * sendo somente-leitura no resto — regra do dono, 11/11/2026.
 */
export const META_PAINEL_ROLES: RoleKey[] = ["admin", "diretor", "logistica"];

export function canEditarMetaPainel(role: RoleKey | undefined | null): boolean {
  return !!role && META_PAINEL_ROLES.includes(role);
}

/**
 * MARKETING: funcao dedicada a area CORPORATIVO e a nada mais. Ve e opera TODA
 * a area /corporativo (gestao de clientes, catalogo da loja, pedidos, aprovacoes,
 * imagens de produto), e NAO enxerga NERD/ScarfMe — nem pelas permissoes de
 * pagina, nem pela selecao de empresa (ver getVisibleCompanies).
 *
 * Diferente do cliente_corporativo, que so ve a loja; e diferente do supervisor,
 * que so tem as excecoes pontuais de catalogo/aprovacoes.
 */
export const CORPORATIVO_ONLY_ROLES: RoleKey[] = ["marketing"];

/** True se a funcao existe SOMENTE dentro da area corporativo. */
export function isCorporativoOnlyRole(role: RoleKey | undefined | null): boolean {
  return !!role && CORPORATIVO_ONLY_ROLES.includes(role);
}

/**
 * Equipe de gestao do corporativo: enxerga a area inteira (todos os clientes,
 * todo o catalogo, TODOS os pedidos), ao contrario do cliente_corporativo, que
 * so ve a loja e os proprios pedidos.
 */
export const CORPORATIVO_STAFF_ROLES: RoleKey[] = ["admin", "diretor", "marketing"];

/** True se a funcao faz parte da equipe de gestao do corporativo. */
export function isCorporativoStaff(role: RoleKey | undefined | null): boolean {
  return !!role && CORPORATIVO_STAFF_ROLES.includes(role);
}

/**
 * Excecao ao read-only geral: admin, diretor e supervisor podem administrar
 * o catalogo da loja corporativa (adicionar/editar/remover produtos), mesmo
 * que diretor/supervisor sejam somente-leitura no restante do sistema.
 */
export const CATALOGO_MANAGER_ROLES: RoleKey[] = ["admin", "diretor", "supervisor", "marketing"];

/** True se a funcao pode administrar o catalogo da loja corporativa. */
export function canManageCatalogo(role: RoleKey | undefined | null): boolean {
  return !!role && CATALOGO_MANAGER_ROLES.includes(role);
}

/**
 * Excecao ao read-only geral: admin, diretor e supervisor podem APROVAR
 * autocadastros corporativos (efetivar o cliente no Linx), mesmo sendo
 * diretor/supervisor somente-leitura no restante do sistema.
 */
export const APPROVE_CADASTRO_ROLES: RoleKey[] = ["admin", "diretor", "supervisor", "marketing"];

/** True se a funcao pode aprovar/rejeitar autocadastros corporativos. */
export function canApproveCadastro(role: RoleKey | undefined | null): boolean {
  return !!role && APPROVE_CADASTRO_ROLES.includes(role);
}

/**
 * Imagens de produto sao GLOBAIS (produto x cor x posicao) e alimentam a vitrine
 * da loja corporativa: quem monta o item na loja precisa subir a foto, entao o
 * marketing entra junto com o admin. Diretor/supervisor continuam de fora.
 */
export const IMAGEM_MANAGER_ROLES: RoleKey[] = ["admin", "marketing"];

/** True se a funcao pode subir/remover imagem de produto. */
export function canManageProdutoImagem(role: RoleKey | undefined | null): boolean {
  return !!role && IMAGEM_MANAGER_ROLES.includes(role);
}

/**
 * Excecao ao read-only geral: renomear o PRODUTO (PRODUTOS.DESC_PRODUTO) direto
 * na tela Produto Detalhado. O nome e cadastro: ele cascateia para toda tela,
 * export e relatorio da rede, entao e ato de logistica pra cima — admin, diretor
 * e logistica, o mesmo conjunto das telas de cadastro (CADASTRO_VIEW_ROLES).
 * O gerente NUNCA renomeia. Diretor entra aqui por decisao da diretoria, apesar
 * de ser somente-leitura no restante do sistema.
 */
export const RENOMEAR_PRODUTO_ROLES: RoleKey[] = ["admin", "diretor", "logistica"];

/** True se a funcao pode renomear o produto no cadastro do Linx. */
export function canRenomearProduto(role: RoleKey | undefined | null): boolean {
  return !!role && RENOMEAR_PRODUTO_ROLES.includes(role);
}

/**
 * Funcoes que enxergam TODAS as filiais em transferencias/romaneios.
 * So o gerente fica restrito a sua filial atribuida (filialAtribuida).
 */
export const ALL_FILIAIS_ROLES: RoleKey[] = ["admin", "diretor", "supervisor", "logistica"];

/** True se a funcao ve todas as filiais em transferencias/romaneios. */
export function seesAllFiliais(role: RoleKey | undefined | null): boolean {
  return !!role && ALL_FILIAIS_ROLES.includes(role);
}

/**
 * ESCOPO DE FILIAL NAS TELAS DE VENDA (pedido do dono, 18/12/2026 — primeiro caso: scarfme.oscar).
 *
 * Usuario destas funcoes COM filial atribuida (admin > Permissoes de transferencia >
 * "Filial atribuida") ve venda SO da propria loja nas paginas de VENDAS_ESCOPO_FILIAL_PAGINAS:
 * o filtro de filial fica travado na loja e o SERVIDOR ignora a filial pedida e usa a dele
 * (lib/auth/escopo-filial-vendas.ts). Sem filial atribuida (ou "TODAS") = ve tudo, como antes.
 *
 * Para aplicar a outro gerente: atribua a filial dele e marque as paginas no /admin. Nada mais.
 */
export const ESCOPO_FILIAL_VENDAS_ROLES: RoleKey[] = ["gerente"];

/** Paginas de venda que respeitam o escopo de filial (documentacao + aviso no admin). */
export const VENDAS_ESCOPO_FILIAL_PAGINAS: PermissionKey[] = ["dashboard", "produtos", "vendedores"];

/** True se a funcao fica presa a filial atribuida nas telas de venda. */
export function usaEscopoFilialVendas(role: RoleKey | undefined | null): boolean {
  return !!role && ESCOPO_FILIAL_VENDAS_ROLES.includes(role);
}

/**
 * Romaneio de AJUSTE DE ESTOQUE e movimento interno (logistica/controladoria):
 * so aparece de logistica pra cima. O gerente nunca enxerga esse tipo em Romaneios.
 */
export const ROMANEIO_AJUSTE_ROLES: RoleKey[] = ["admin", "diretor", "supervisor", "logistica"];

/** True se a funcao pode ver romaneios do tipo ajuste de estoque. */
export function canSeeRomaneioAjuste(role: RoleKey | undefined | null): boolean {
  return !!role && ROMANEIO_AJUSTE_ROLES.includes(role);
}

/**
 * Ajuste de Estoque: a logistica acompanha os "Ajustes recentes" de TODOS os
 * responsaveis (quem ajusta costuma ser outro usuario), mas so desfaz os que ela
 * mesma fez. As demais funcoes veem so os proprios ajustes.
 */
export const AJUSTE_RECENTES_TODOS_ROLES: RoleKey[] = ["logistica"];

/** True se a funcao ve os ajustes recentes de todos os responsaveis. */
export function seesTodosAjustesRecentes(role: RoleKey | undefined | null): boolean {
  return !!role && AJUSTE_RECENTES_TODOS_ROLES.includes(role);
}

/**
 * True se a funcao pode desfazer (estornar) o ajuste na tela de Ajuste. `proprio` =
 * o ajuste foi feito pelo proprio usuario; a logistica so desfaz esses.
 */
export function canDesfazerAjusteEstoque(
  role: RoleKey | undefined | null,
  proprio: boolean
): boolean {
  if (!role || isReadOnlyRole(role)) return false;
  return proprio || !AJUSTE_RECENTES_TODOS_ROLES.includes(role);
}

/**
 * Reabrir um romaneio de ENTRADA para acrescentar itens (igual ao Linx) e de
 * logistica pra cima. O gerente registra a entrada da loja dele, mas NUNCA
 * reabre um romaneio ja gravado — corrigir movimento de estoque e da logistica.
 * Diretor/supervisor ficam de fora por serem somente-leitura (READ_ONLY_ROLES),
 * entao o conjunto efetivo e admin + logistica.
 */
export const EDITAR_ENTRADA_ROLES: RoleKey[] = ["admin", "logistica"];

/** True se a funcao pode acrescentar itens a um romaneio de entrada existente. */
export function canEditarRomaneioEntrada(role: RoleKey | undefined | null): boolean {
  return !!role && EDITAR_ENTRADA_ROLES.includes(role);
}

/**
 * Reabrir um romaneio de SAIDA para acrescentar itens — mesma regra da entrada
 * (ver EDITAR_ENTRADA_ROLES): de logistica pra cima. Aqui pesa ainda mais, porque
 * acrescentar item na saida TIRA estoque da loja de origem na hora; a loja
 * registra a saida dela, mas quem corrige movimento ja gravado e a logistica.
 */
export const EDITAR_SAIDA_ROLES: RoleKey[] = ["admin", "logistica"];

/** True se a funcao pode acrescentar itens a um romaneio de saida existente. */
export function canEditarRomaneioSaida(role: RoleKey | undefined | null): boolean {
  return !!role && EDITAR_SAIDA_ROLES.includes(role);
}

/**
 * Excecao pontual a filialAtribuida: quem aprova os romaneios de DEFEITO e a
 * MATRIZ (logistica), nao a loja que enviou. Entao a logistica confirma entrada
 * na filial de defeito da empresa (NERD DEFEITOS / BAZAR SCARF ME) ALEM da sua
 * filial atribuida. Nao libera nenhuma outra filial.
 */
export const DEFEITO_ENTRADA_ROLES: RoleKey[] = ["admin", "logistica"];

/** True se o usuario pode confirmar entrada nesta filial por ela ser a de defeito da empresa. */
export function canConfirmarEntradaDefeito(
  user: UserSession | null,
  companyKey: string,
  filialDestino: string | null | undefined
): boolean {
  if (!user || !DEFEITO_ENTRADA_ROLES.includes(user.role)) return false;
  if (!canAccessCompany(user, companyKey)) return false;
  return isFilialDefeito(companyKey, filialDestino);
}

/**
 * Conferencia PARCIAL de romaneio de saida (regra do dono, 11/11/2026): quando a
 * loja confirma menos do que saiu, nada entra no estoque — a conferencia fica
 * aguardando a logistica, que revisa os numeros e aprova a entrada (uma so).
 * Estas funcoes confirmam parcial direto e aprovam a revisao das outras.
 */
export const REVISAR_CONFERENCIA_ROLES: RoleKey[] = ["admin", "logistica"];

/** True se a funcao aprova conferencia parcial (e confirma parcial sem revisao). */
export function canRevisarConferencia(role: RoleKey | undefined | null): boolean {
  return !!role && REVISAR_CONFERENCIA_ROLES.includes(role);
}

/**
 * Tela DEFEITOS — conferencia dos romaneios que vao para a filial de defeito e
 * o custo do que entrou la. Mesmo conjunto restrito das telas de custo
 * (CUSTO_VISIBLE_ROLES): o painel de entradas e custo de ponta a ponta, entao
 * gerente e supervisor nunca entram. Diretor entra somente-leitura (isReadOnlyRole
 * barra a correcao); quem corrige e admin e logistica, os mesmos de
 * EDITAR_SAIDA_ROLES e DEFEITO_ENTRADA_ROLES.
 */
export const DEFEITOS_ROLES: RoleKey[] = ["admin", "diretor", "logistica"];

/** True se a funcao pode corrigir a quantidade de um item de romaneio de defeito. */
export function canCorrigirDefeito(role: RoleKey | undefined | null): boolean {
  return !!role && EDITAR_SAIDA_ROLES.includes(role);
}

/**
 * CANCELAR ROMANEIO DE SAIDA (botao "Cancelar romaneio", que substituiu o "Excluir").
 * Liberado por LOGIN, nao por funcao — pedido do dono (09/12/2026): so estas
 * pessoas por enquanto. O servidor aceita tambem admin (operacao do dono pela API);
 * o botao aparece so para a lista.
 */
export const CANCELAR_ROMANEIO_USERS: string[] = ["bruna", "fatima", "alecio"];

/** True se o login ve o botao "Cancelar romaneio". */
export function canCancelarRomaneio(username: string | null | undefined): boolean {
  const u = (username || "").trim().toLowerCase();
  return !!u && CANCELAR_ROMANEIO_USERS.includes(u);
}

/**
 * EXCLUSOES DE SUGESTAO do Controle de Transferencias (painel no topo da tela).
 * Admin sempre; alem dele, so estes logins — pedido do dono (09/12/2026).
 * Vale para ver o painel E para gravar (a rota /api/transferencias-exclusoes usa o mesmo teste).
 */
export const EXCLUSOES_TRANSFERENCIA_USERS: string[] = ["bruna"];

/** True se o usuario ve e altera o painel de exclusoes de transferencia. */
export function canGerenciarExclusoesTransferencia(
  role: RoleKey | string | undefined | null,
  username: string | null | undefined
): boolean {
  if (role === "admin") return true;
  const u = (username || "").trim().toLowerCase();
  return !!u && EXCLUSOES_TRANSFERENCIA_USERS.includes(u);
}

/**
 * Funcoes que podem ver o CUSTO (KPIs, colunas, valores, exports).
 * supervisor e gerente NUNCA veem custo.
 */
export const CUSTO_VISIBLE_ROLES: RoleKey[] = ["admin", "diretor", "logistica", "financeiro"];

/** True se o usuario pode ver informacao de custo. */
export function canSeeCusto(user: UserSession | null): boolean {
  if (!user) return false;
  return CUSTO_VISIBLE_ROLES.includes(user.role);
}

/**
 * Permissoes restritas por funcao: mesmo que concedidas a um usuario, so
 * funcionam para as funcoes listadas. Ex: o Extrato de Produto so e acessivel
 * para admin, diretor ou logistica (gerente/supervisor nunca ve, mesmo com a pagina marcada).
 */
export const ROLE_RESTRICTED_PERMISSIONS: Partial<Record<PermissionKey, RoleKey[]>> = {
  "extrato-produto": ["admin", "diretor", "logistica"],
  // Tela Defeitos: o painel de entradas mostra custo por item e por filial, entao
  // vale a mesma regra de CUSTO_VISIBLE_ROLES (ver DEFEITOS_ROLES).
  defeitos: ["admin", "diretor", "logistica"],
  // Alterar Custo / Preco mexe em custo: mesma regra de CUSTO_VISIBLE_ROLES
  // (gerente e supervisor nunca veem custo). Diretor abre, mas e somente-leitura.
  "alterar-precos": ["admin", "diretor", "logistica"],
  // Programar Preços grava o mesmo cadastro de preço (e o histórico mostra custo):
  // mesma regra do Alterar Custo / Preço, com checkbox próprio no admin.
  "programar-precos": ["admin", "diretor", "logistica"],
  // Black Friday mostra custo (piso) e baixa preço pelo mesmo executor do Programar
  // Preços: mesma regra, diretor somente-leitura.
  blackfriday: ["admin", "diretor", "logistica"],
  // Alterar Cadastro renomeia dimensao (grupo/subgrupo/linha), o que cascateia para
  // milhares de produtos e desalinha regras que casam por nome. Ato estrutural:
  // mesmo conjunto restrito, com diretor entrando somente-leitura.
  "alterar-cadastro": ["admin", "diretor", "logistica"],
  // Cadastrar Produto grava produto novo no Linx (ficha, cores, códigos de barra e
  // preço, com custo): mesmo conjunto restrito do Alterar Cadastro.
  "cadastrar-produto": ["admin", "diretor", "logistica"],
  "alterar-produtos-massa": ["admin", "diretor", "logistica"],
  // Gastos de Compra e planejamento de desembolso: tela 100% custo, entao vale
  // a mesma regra de CUSTO_VISIBLE_ROLES das outras (gerente e supervisor nunca
  // veem custo). Restringir a admin+diretor tornava a permissao inutil: as duas
  // ja tem acesso total, e o checkbox sumia para a unica funcao que precisa dele.
  "gastos-compra": ["admin", "diretor", "logistica", "financeiro"],
  // Projeção Financeira: custo de compra projetado, parcelas e caixa — mesma régua de
  // CUSTO_VISIBLE_ROLES (gerente e supervisor nunca veem custo). Diretor lê; editar premissa e
  // enviar a planilha de fornecedores fica com admin/logística/financeiro (guarda da API).
  "projecao-financeira": ["admin", "diretor", "logistica", "financeiro"],
  // Controle Financeiro: folha, fornecedores, impostos e resultado da empresa inteira.
  // SO o admin (pedido do dono, 18/12/2026) — ver PAGE_LOGIN_LOCK, que barra ate o diretor.
  "controle-financeiro": ["admin"],
  // Planejamento de Receita: admin e a giovana (funcao financeiro) — ver PAGE_LOGIN_LOCK.
  // A funcao aqui so serve para o checkbox do admin aparecer apenas no cadastro financeiro.
  "planejamento-receita": ["admin", "financeiro"],
  // Ciclo de Compra define cobertura e lead time da rede: mexer ali muda a quantidade
  // sugerida e a data de compra de TODA loja. Politica de reposicao, nao operacao de loja —
  // mesmo conjunto restrito, com diretor entrando somente-leitura.
  "compra-ciclo": ["admin", "diretor", "logistica"],
  // Aproveitamentos Matriz mostra custo por item e o custo total do estoque offline:
  // mesma regra de CUSTO_VISIBLE_ROLES (diretor e financeiro entram somente-leitura).
  "aproveitamentos-matriz": ["admin", "diretor", "logistica", "financeiro"],
  // Área corporativo é exclusiva do admin, diretor e do cliente_corporativo. Supervisor/gerente/logística
  // nunca acessam, pois roleAllowsPermission barra.
  "clientes-corporativos": ["admin", "diretor", "marketing", "cliente_corporativo"],
  // Faturamento E-commerce cadastra cliente e grava NF de saída no Linx (fiscal + baixa
  // de estoque). Quem fatura é a logística; diretor entra somente-leitura.
  "faturamento-ecommerce": ["admin", "diretor", "logistica"],
  // Mercado Livre conecta a conta da Scarf Me (token com escrita em anúncios, preços,
  // pedidos e NF do ML): mesmo conjunto restrito de preço/cadastro, diretor somente-leitura.
  "mercado-livre": ["admin", "diretor", "logistica"],
};

/**
 * Paginas travadas por LOGIN (pedido do dono, 18/12/2026). O admin sempre entra; alem dele,
 * so os logins listados. A trava vale ANTES do acesso total (o diretor tambem fica de fora)
 * e antes do checkbox do admin (pagina marcada para outro login nao abre).
 *  - Controle Financeiro: so admin.
 *  - Planejamento de Receita: admin e giovana.
 */
export const PAGE_LOGIN_LOCK: Partial<Record<PermissionKey, string[]>> = {
  "controle-financeiro": [],
  "planejamento-receita": ["giovana"],
};

/** True se o usuario passa pela trava por login da pagina (pagina sem trava: sempre true). */
export function passesPageLoginLock(
  user: Pick<UserSession, "role" | "username"> | null | undefined,
  key: PermissionKey
): boolean {
  const logins = PAGE_LOGIN_LOCK[key];
  if (!logins) return true;
  if (!user) return false;
  if (user.role === "admin") return true;
  const u = (user.username || "").trim().toLowerCase();
  return !!u && logins.includes(u);
}

/** True se a funcao do usuario pode, em tese, receber/usar essa permissao. */
export function roleAllowsPermission(role: RoleKey, key: PermissionKey): boolean {
  // admin e diretor veem tudo (inclusive paginas restritas por funcao).
  if (hasFullPageAccess(role)) return true;
  const allowedRoles = ROLE_RESTRICTED_PERMISSIONS[key];
  return !allowedRoles || allowedRoles.includes(role);
}

/** Empresas que o usuario pode ver. Se allowedCompanies nao definido ou vazio = as duas. */
export function getVisibleCompanies(user: UserSession | null): CompanyKey[] {
  if (!user) return [];
  // Funcoes exclusivas do corporativo nunca veem NERD/ScarfMe, mesmo que o
  // cadastro tenha ficado com allowedCompanies vazio (= "ve as duas").
  if (isCorporativoOnlyRole(user.role)) return ["corporativo"];
  const list = user.allowedCompanies;
  if (!list || list.length === 0) return ALL_COMPANIES;
  return list;
}

/** True se o usuario pode acessar essa empresa. */
export function canAccessCompany(user: UserSession | null, companyKey: string): boolean {
  if (!user) return false;
  const visible = getVisibleCompanies(user);
  return visible.includes(companyKey as CompanyKey);
}

/**
 * Segmento de rota (ex: "romaneios") -> permissao necessaria.
 * Usa NAV_ROUTE_MAP como fonte unica de verdade.
 */
export function pathnameToPermission(pathname: string | null): PermissionKey | "admin" | null {
  if (!pathname || pathname === "/" || pathname === "/login") return null;
  if (pathname === "/alterar-senha") return null;
  if (pathname === "/admin") return "admin";

  const parts = pathname.split("/").filter(Boolean);
  // Área CORPORATIVO: toda rota /corporativo/* exige a permissão clientes-corporativos.
  if (parts[0] === "corporativo") return "clientes-corporativos";
  if (parts.length === 1) return "dashboard"; // /nerd -> dashboard
  if (parts.length < 2) return null;

  for (let index = parts.length - 1; index >= 1; index -= 1) {
    const permission = NAV_ROUTE_MAP[parts[index]];
    if (permission) return permission;
  }

  return null;
}

/**
 * Verifica se o usuario tem permissao explicita para uma pagina.
 * Mantem compatibilidade com permissoes antigas que cobriam mais de uma rota.
 */
export function userHasPagePermission(user: UserSession | null, key: PermissionKey): boolean {
  if (!user) return false;
  // Trava por login vem antes de tudo (barra ate o diretor).
  if (!passesPageLoginLock(user, key)) return false;
  // admin e diretor veem todas as paginas (nao dependem da lista de permissoes).
  if (hasFullPageAccess(user.role)) return true;
  // Permissoes restritas por funcao: supervisor/gerente nunca acessam, mesmo se marcada.
  if (!roleAllowsPermission(user.role, key)) return false;

  const perms = user.permissions ?? [];
  if (perms.includes(key)) return true;

  const fallbackKeys = LEGACY_PERMISSION_FALLBACKS[key] ?? [];
  if (fallbackKeys.some((fallbackKey) => perms.includes(fallbackKey))) return true;

  return false;
}

export function canAccessPath(user: UserSession | null, pathname: string | null): boolean {
  if (!user) return false;
  const perm = pathnameToPermission(pathname);
  if (perm === null) return true; // home, login, rotas sem mapeamento
  if (perm === "admin") return user.role === "admin";

  const parts = pathname?.split("/").filter(Boolean) ?? [];
  const companySegment = parts[0];
  if (
    companySegment &&
    (companySegment === "nerd" || companySegment === "scarfme" || companySegment === "corporativo")
  ) {
    // Admin/diretor podem ver qualquer empresa; demais respeitam allowedCompanies.
    if (!hasFullPageAccess(user.role) && !canAccessCompany(user, companySegment)) return false;
  }

  // Área CORPORATIVO tem dois mundos:
  //  - /corporativo/loja/**  → a LOJA (vitrine/carrinho/checkout): admin + cliente_corporativo.
  //  - resto (/corporativo, /novo, /[codigo], /catalogo, /pedidos) → gestão: admin + diretor (leitura).
  //  - supervisor: exceção pontual, só acessa /corporativo/catalogo (gerenciar catálogo).
  if (companySegment === "corporativo") {
    if (hasFullPageAccess(user.role)) return true; // admin (gestão) e diretor (leitura)
    if (user.role === "marketing") return true; // equipe do corporativo: area inteira
    if (user.role === "cliente_corporativo") return parts[1] === "loja";
    // Supervisor: exceções pontuais — gerenciar catálogo e aprovar autocadastros.
    if (user.role === "supervisor") return parts[1] === "catalogo" || parts[1] === "aprovacoes";
    return false;
  }

  if (!passesPageLoginLock(user, perm as PermissionKey)) return false;
  if (hasFullPageAccess(user.role)) return true;
  return userHasPagePermission(user, perm as PermissionKey);
}

/** Primeira rota permitida para o usuario em uma empresa (ex: /nerd/controle-transferencias). */
export function getFirstAllowedPath(user: UserSession | null, company: string): string {
  if (!user) return `/${company}`;
  // Cliente corporativo entra direto na LOJA; admin cai na gestão do corporativo.
  if (user.role === "cliente_corporativo") return "/corporativo/loja";
  // Marketing so existe dentro do corporativo: cai na gestao, venha de onde vier.
  if (user.role === "marketing") return "/corporativo";
  // Supervisor só tem acesso ao catálogo dentro de /corporativo (evita loop de redirect).
  if (user.role === "supervisor" && company === "corporativo") return "/corporativo/catalogo";
  if (company === "corporativo") return "/corporativo";
  // admin e diretor veem tudo → caem no dashboard da empresa.
  if (hasFullPageAccess(user.role)) return `/${company}`;
  if (user.role === "financeiro" && company === "scarfme") {
    if (userHasPagePermission(user, "controle-financeiro")) return `/${company}/controle-financeiro`;
    if (userHasPagePermission(user, "planejamento-receita")) return `/${company}/planejamento-receita`;
  }
  if (user.permissions.includes("controle-transferencias")) return `/${company}/controle-transferencias`;
  if (user.permissions.includes("saidas-entradas-produtos")) return `/${company}/saidas-entradas-produtos`;
  if (user.permissions.includes("transferencia-produtos")) return `/${company}/transferencia-produtos`;
  if (user.permissions.includes("destino-romaneio")) return `/${company}/romaneios`;
  if (user.permissions.includes("dashboard")) return `/${company}`;

  // Primeira pagina marcada que o usuario realmente abre (trava por login evita loop de redirect).
  const first = user.permissions.find((p) => userHasPagePermission(user, p));
  if (first) return `/${company}/${first}`;
  return `/${company}`;
}
