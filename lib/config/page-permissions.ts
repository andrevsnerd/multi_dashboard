type PagePermissionDefinition = {
  key: string;
  label: string;
  routeSegments?: readonly string[];
  showInAdmin?: boolean;
};

export const PAGE_PERMISSION_DEFINITIONS = [
  { key: "dashboard", label: "Dashboard", routeSegments: ["dashboard"] },
  { key: "planejamento-receita", label: "Planejamento de Receita", routeSegments: ["planejamento-receita"] },
  { key: "controle-financeiro", label: "Controle Financeiro", routeSegments: ["controle-financeiro"] },
  { key: "projecao-financeira", label: "Projeção Financeira", routeSegments: ["projecao-financeira"] },
  { key: "produtos", label: "Produtos por Venda", routeSegments: ["produtos"] },
  { key: "produto-agrupado", label: "Produto Agrupado", routeSegments: ["produto-agrupado"] },
  { key: "produto-descontinuado", label: "Produto Descontinuado", routeSegments: ["produto-descontinuado"] },
  { key: "produto-aposta", label: "Produto Aposta", routeSegments: ["produto-aposta"] },
  { key: "vm", label: "VM (Visual Merchandising)", routeSegments: ["vm"] },
  { key: "produto-detalhado", label: "Produto Detalhado", routeSegments: ["produto-detalhado"] },
  { key: "produto-performance", label: "Produto Performance", routeSegments: ["produto-performance"] },
  { key: "produtos-recentes", label: "Produtos Recentes", routeSegments: ["produtos-recentes"] },
  { key: "produtos-novos", label: "Produtos Novos", routeSegments: ["produtos-novos"] },
  { key: "painel-colecoes", label: "Painel de Colecoes", routeSegments: ["painel-colecoes"] },
  { key: "relatorio-claude", label: "Relatorio Claude", routeSegments: ["relatorio-claude"] },
  { key: "vendedores", label: "Vendedores", routeSegments: ["vendedores"] },
  { key: "clientes", label: "Clientes", routeSegments: ["clientes"] },
  { key: "faturamento", label: "Faturamento / NFs", routeSegments: ["faturamento"] },
  { key: "faturamento-ecommerce", label: "Faturamento E-com / Matriz", routeSegments: ["faturamento-ecommerce"] },
  { key: "shopify", label: "Shopify (tempo real)", routeSegments: ["shopify"] },
  { key: "mercado-livre", label: "Mercado Livre", routeSegments: ["mercado-livre"] },
  { key: "controle-estoque", label: "Controle de Estoque", routeSegments: ["controle-estoque"] },
  { key: "estoque-consulta", label: "Estoque Consulta", routeSegments: ["estoque-consulta"] },
  { key: "controle-giro", label: "Controle de Giro", routeSegments: ["controle-giro"] },
  { key: "produto-giro", label: "Produto Giro", routeSegments: ["produto-giro"] },
  // Rota renomeada de "produto-projecao-compra" -> "projecao-compra"; o segmento antigo
  // fica mapeado para nao derrubar link salvo (ver LEGACY_PERMISSION_ALIASES no normalizer).
  {
    key: "projecao-compra",
    label: "Projecao Compra",
    routeSegments: ["projecao-compra", "produto-projecao-compra"],
  },
  { key: "produtos-parados", label: "Produtos Parados", routeSegments: ["produtos-parados"] },
  { key: "controle-performance", label: "Controle de Performance", routeSegments: ["controle-performance"] },
  { key: "loja-raio-x", label: "Loja Raio X", routeSegments: ["loja-raio-x"] },
  { key: "controle-movimento", label: "Controle de Movimento", routeSegments: ["controle-movimento"] },
  { key: "curva-abc", label: "Curva A, B, C", routeSegments: ["curva-abc"] },
  { key: "curva-por-produto", label: "Curva por Produto", routeSegments: ["curva-por-produto"] },
  { key: "nova-filial", label: "Nova Filial", routeSegments: ["nova-filial"] },
  { key: "estoque-por-filial", label: "Estoque por Filial", routeSegments: ["estoque-por-filial"] },
  { key: "controle-transferencias", label: "Controle de Transferencias", routeSegments: ["controle-transferencias"] },
  { key: "transferencia-produtos", label: "Transferencia de Produtos", routeSegments: ["transferencia-produtos"] },
  { key: "distribuicao-matriz", label: "Distribuicao Matriz", routeSegments: ["distribuicao-matriz"] },
  { key: "romaneios", label: "Romaneios", routeSegments: ["romaneios"] },
  { key: "defeitos", label: "Defeitos", routeSegments: ["defeitos"] },
  { key: "retiradas-ecommerce", label: "Retiradas E-commerce", routeSegments: ["retiradas-ecommerce"] },
  { key: "saidas-entradas-produtos", label: "Saidas e Entradas de Produtos", routeSegments: ["saidas-entradas-produtos"] },
  { key: "extrato-produto", label: "Extrato de Produto", routeSegments: ["extrato-produto"] },
  { key: "ajuste-estoque", label: "Ajuste de Estoque", routeSegments: ["ajuste-estoque"] },
  { key: "inventario", label: "Inventario (bipagem)", routeSegments: ["inventario"] },
  { key: "destino-romaneio", label: "Destino Romaneio" },
  { key: "lista-loja", label: "Lista Loja", routeSegments: ["lista-loja"] },
  { key: "compras-transito", label: "Compras em Transito", routeSegments: ["compras-transito"] },
  { key: "compras-salvas", label: "Compras Salvas", routeSegments: ["compras-salvas"] },
  { key: "gastos-compra", label: "Gastos de Compra", routeSegments: ["gastos-compra"] },
  { key: "compra-ciclo", label: "Ciclo de Compra", routeSegments: ["compra-ciclo"] },
  { key: "embalagens-aviamentos", label: "Embalagens e Aviamentos", routeSegments: ["embalagens-aviamentos"] },
  { key: "aproveitamentos-matriz", label: "Aproveitamentos Matriz", routeSegments: ["aproveitamentos-matriz"] },
  { key: "mapa-clientes", label: "Mapa de Clientes", routeSegments: ["mapa-clientes"] },
  { key: "filial", label: "Filiais", routeSegments: ["filial"] },
  { key: "exportar-relatorios", label: "Exportar Relatorios", routeSegments: ["exportar-relatorios"] },
  { key: "gerador-relatorios", label: "Gerador de Relatorios", routeSegments: ["gerador-relatorios"] },
  { key: "aumentos-descontos", label: "Aumentos e Descontos", routeSegments: ["aumentos-descontos"] },
  { key: "alterar-precos", label: "Alterar Custo / Preco", routeSegments: ["alterar-precos"] },
  { key: "programar-precos", label: "Programar Precos", routeSegments: ["programar-precos"] },
  { key: "cadastrar-produto", label: "Cadastrar Produto", routeSegments: ["cadastrar-produto"] },
  // Editar Produto é a mesma edição de ficha da aba "Alterar Produto": herda a permissão.
  {
    key: "alterar-cadastro",
    label: "Alterar Cadastro / Editar Produto",
    routeSegments: ["alterar-cadastro", "editar-produto"],
  },
  {
    key: "alterar-produtos-massa",
    label: "Alterar Multiplos Produtos",
    routeSegments: ["alterar-produtos-massa"],
  },
  { key: "imprimir-etiquetas", label: "Imprimir Etiquetas", routeSegments: ["imprimir-etiquetas"] },
  { key: "gerador-apresentacoes", label: "Gerador de Apresentacoes", routeSegments: ["gerador-apresentacoes"] },
  { key: "fornecedores", label: "Grupos de Fornecedores", routeSegments: ["fornecedores"] },
  { key: "sincronizacao", label: "Sincronizacao", routeSegments: ["sincronizacao"] },
  { key: "blackfriday", label: "Black Friday", routeSegments: ["blackfriday"] },
  // Área CORPORATIVO (cadastro de clientes atacado). Rota-raiz "corporativo".
  { key: "clientes-corporativos", label: "Clientes Corporativos", routeSegments: ["corporativo"] },
] as const satisfies readonly PagePermissionDefinition[];

export type PermissionKey = (typeof PAGE_PERMISSION_DEFINITIONS)[number]["key"];

export const ALL_PERMISSION_KEYS = PAGE_PERMISSION_DEFINITIONS
  .filter((definition) => !("showInAdmin" in definition) || definition.showInAdmin !== false)
  .map(({ key, label }) => ({ key, label })) as { key: PermissionKey; label: string }[];

export const PAGE_ROUTE_PERMISSION_MAP = Object.fromEntries(
  PAGE_PERMISSION_DEFINITIONS.flatMap((definition) => {
    const routeSegments = "routeSegments" in definition ? definition.routeSegments : undefined;
    return (routeSegments ?? []).map((segment: string) => [segment, definition.key]);
  })
) as Record<string, PermissionKey>;

/**
 * Fallbacks legados: uma chave herdava o acesso de outra página "guarda-chuva"
 * (ex.: quem tinha "Produtos" ganhava todas as sub-páginas; "Produto Detalhado"
 * arrastava "Produto Performance"). Isso fazia as atribuições NÃO serem respeitadas
 * página a página. Removido de propósito: agora cada página só é liberada se sua
 * própria permissão estiver marcada. Mantido como objeto vazio para não quebrar imports.
 * Todas as chaves-fonte eram páginas ainda atribuíveis, então ninguém fica sem acesso
 * a uma página que já tinha — apenas deixa de ganhar páginas extras não marcadas.
 */
export const LEGACY_PERMISSION_FALLBACKS: Partial<Record<PermissionKey, PermissionKey[]>> = {};
