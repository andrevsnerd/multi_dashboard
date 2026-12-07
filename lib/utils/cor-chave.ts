/**
 * Chave de cor de produto — regra ÚNICA do sistema para '06' × '6'.
 *
 * A mesma cor chega com e sem zero à esquerda conforme a fonte ('06' no varejo,
 * '6' no e-commerce etc.), então por padrão as duas formas viram uma chave só.
 * MAS há produto com as duas formas cadastradas como cores DIFERENTES no Linx
 * (28.14.15: '01' BRANCO e '1' CANELA). Nesse caso juntar troca a cor, duplica
 * código de barra ("código em mais de um produto") e mistura saldo.
 *
 * Regra (a mesma das consultas SQL, que checam PRODUTO_CORES):
 *  • o produto tem SÓ uma forma cadastrada  → consolida ('06' = '6');
 *  • o produto tem as DUAS como cores distintas → cada uma é reconhecida pela
 *    forma exata.
 *
 * As colisões vêm do cadastro (`/api/cores/colisoes` no cliente,
 * `carregarColisoesCor` no servidor). Arquivo isomórfico: sem acesso a banco.
 */

/** Conjunto `PRODUTO|formaCurta` dos produtos com as duas formas cadastradas. */
export type ColisoesCor = ReadonlySet<string>;

/** '06' → '6'; código não numérico vira maiúsculo. */
export function formaCurtaCor(cor: string | null | undefined): string {
  const c = (cor ?? '').toString().trim();
  return /^\d+$/.test(c) ? String(Number.parseInt(c, 10)) : c.toUpperCase();
}

export function chaveColisao(produto: string | null | undefined, cor: string | null | undefined): string {
  return `${(produto ?? '').toString().trim().toUpperCase()}|${formaCurtaCor(cor)}`;
}

/**
 * Forma da cor para usar em chave/comparação: a curta, a não ser que o produto
 * tenha as duas formas cadastradas — aí a exata.
 */
export function corChave(
  produto: string | null | undefined,
  cor: string | null | undefined,
  colisoes?: ColisoesCor | null
): string {
  if (colisoes && colisoes.size > 0 && colisoes.has(chaveColisao(produto, cor))) {
    return (cor ?? '').toString().trim().toUpperCase();
  }
  return formaCurtaCor(cor);
}

/** Chave `PRODUTO|cor` pela regra acima. */
export function skuChave(
  produto: string | null | undefined,
  cor: string | null | undefined,
  colisoes?: ColisoesCor | null
): string {
  return `${(produto ?? '').toString().trim().toUpperCase()}|${corChave(produto, cor, colisoes)}`;
}

/** Mesma cor do mesmo produto? */
export function mesmaCorProduto(
  produto: string | null | undefined,
  a: string | null | undefined,
  b: string | null | undefined,
  colisoes?: ColisoesCor | null
): boolean {
  return corChave(produto, a, colisoes) === corChave(produto, b, colisoes);
}
