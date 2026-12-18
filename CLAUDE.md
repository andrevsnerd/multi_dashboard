## ⛔ REGRA OBRIGATÓRIA E ÚNICA — CÁLCULO DE VENDAS / FATURAMENTO

**Existe UMA só lógica válida para buscar venda/faturamento no sistema inteiro. Qualquer outra está PROIBIDA.**

Toda venda líquida DEVE vir da lógica validada "com trocas", que é:

- **Físico (POS):** base `LOJA_VENDA_PRODUTO` (join `LOJA_VENDA`), com
  `ISNULL(vp.QTDE_CANCELADA,0) = 0`, desconto = `QTDE × PRECO_LIQUIDO × ISNULL(FATOR_DESCONTO_VENDA,0)`,
  **abatendo as trocas** via `LOJA_VENDA_TROCA` (trocas de item **e** trocas puras/devoluções).
  Fórmula: `VALOR_LIQUIDO = (PRECO_LIQUIDO × QTDE) − DESCONTO_VENDA − VALOR_TROCA`.
- **E-commerce:** `FATURAMENTO` + `W_FATURAMENTO_PROD_02`, com `NOTA_CANCELADA = 0`
  e `NATUREZA_SAIDA IN ('100.02','100.022')`, valor = `SUM(VALOR_LIQUIDO)`.

**Nunca escreva SQL nova de vendas.** Sempre reuse uma destas funções canônicas:

- `fetchProductsWithDetails` — [lib/repositories/products.ts](lib/repositories/products.ts) (produto × cor)
- `fetchProdutoQtdePorFilial` / `fetchFilialProdutoSales` — [lib/repositories/performance.ts](lib/repositories/performance.ts) (por filial)
- `fetchSalesTotals` — [lib/services/salesTotals.ts](lib/services/salesTotals.ts) (totais/tickets)
- `fetchVendasFaturamento` — [lib/repositories/reportVendas.ts](lib/repositories/reportVendas.ts) (relatório, usa `fetchProductsWithDetails`)

**PROIBIDO:** calcular faturamento a partir de `W_CTB_LOJA_VENDA_PEDIDO_PRODUTO`, ou qualquer
soma crua tipo `PRECO_LIQUIDO × QTDE − DESCONTO_VENDA` (desconto absoluto) que **ignore trocas**.
Foi exatamente isso que fez o Gerador de Apresentações divergir do Gerador de Relatórios.

Já migrados para a regra: [colecaoPresentation.ts](lib/repositories/colecaoPresentation.ts) e
[collectionReport.ts](lib/repositories/collectionReport.ts) (Relatório Claude + comparativos + Painel de Coleções).

> ⚠️ Pendência — ainda calculam faturamento fora da regra (migrar para a lógica validada):
> - [clientes.ts](lib/repositories/clientes.ts) — desconto absoluto, W_CTB, sem trocas
> - [productDetail.ts](lib/repositories/productDetail.ts) — desconto absoluto, W_CTB, sem trocas
> - [reportClientesFilial.ts](lib/repositories/reportClientesFilial.ts) — desconto absoluto, W_CTB, sem trocas
> - [vendedores-v2.ts](lib/repositories/vendedores-v2.ts) — W_CTB, sem trocas (parte usa FATOR, parte absoluto)
> - [controleMovimento.ts](lib/repositories/controleMovimento.ts) — W_CTB + desconto absoluto, trata troca de item mas não trocas puras
> - [lojaRaioX.ts](lib/repositories/lojaRaioX.ts) e [claudeReport.ts](lib/repositories/claudeReport.ts) — usam FATOR (desconto certo) mas de W_CTB e sem trocas

## ⛔ REGRA OBRIGATÓRIA — RECONSTRUIR ESTOQUE POR MOVIMENTO

**Assunto diferente da regra acima.** Aqui é *quantidade de peça em estoque*, não dinheiro.
A regra de venda/faturamento continua exatamente como está — nada abaixo a altera.
Em especial: no estoque a peça devolvida **volta como unidade**; no faturamento a troca
**abate valor**. São contas separadas e as duas já estão certas.

**Estoque atual nunca se calcula.** Ele é lido de `ESTOQUE_PRODUTOS.ESTOQUE`, que é o número
do Linx. Só remonte saldo por movimento para *auditar* esse número (é o que o Extrato de
Produto faz) — nunca para substituí-lo.

Quando precisar remontar, o saldo só fecha com estas **8 fontes**:

```
  ESTOQUE_PROD_ENT/ESTOQUE_PROD1_ENT        (+ QTDE)
− ESTOQUE_PROD_SAI/ESTOQUE_PROD1_SAI        (− QTDE)
+ ESTOQUE_PROD_CTG_AJUSTE                   (+ QTDE_AJUSTE, com ESTOQUE_AJUSTADO = 1)
+ LOJA_ENTRADAS/LOJA_ENTRADAS_PRODUTO       (+ QTDE_ENTRADA)
− LOJA_SAIDAS/LOJA_SAIDAS_PRODUTO           (− QTDE_SAIDA)
− LOJA_VENDA_PRODUTO                        (− QTDE)
+ LOJA_VENDA_TROCA                          (+ QTDE, devolução volta ao estoque)
− FATURAMENTO/FATURAMENTO_PROD              (− QTDE, com NOTA_CANCELADA = 0)
```

Referência da implementação: [app/api/extrato-produto/route.ts](app/api/extrato-produto/route.ts).
Não escreva essa conta de novo — copie de lá.

**PROIBIDO 1 — nunca subtrair `QTDE_CANCELADA` da venda.** Linha cancelada no Linx grava
`QTDE = 0` e `QTDE_CANCELADA = 1`: a venda não aconteceu, o estoque nunca desceu, então
subtrair **inventa uma devolução**. O campo também tem lixo (há linha com 319.135.272, de
90.911 linhas canceladas no banco), o que estoura qualquer soma. O movimento da venda é
`QTDE`, e só — mesma postura das funções canônicas de venda, que filtram a linha cancelada
em vez de compensá-la.

**PROIBIDO 2 — nunca somar `ENTRADAS`/`ENTRADAS_PRODUTO` (NF de compra).** Ela já vem
refletida no romaneio de entrada; somar conta a mesma peça duas vezes.

**Não filtre `NATUREZA_SAIDA` na NF de saída.** Qualquer NF de saída baixa estoque. O filtro
`NATUREZA_SAIDA IN ('100.02','100.022')` pertence à regra de faturamento (dinheiro), não aqui.

`LOJA_VENDA_TROCA` e `FATURAMENTO`/`FATURAMENTO_PROD` têm triggers próprios em
`ESTOQUE_PRODUTOS` — é por isso que precisam entrar. Confira com
`node scripts/conferir-movimento-estoque.mjs`. Medido em 09/09/2026: NERD matriz
11.374/11.378 SKUs (99,96%), NERD MORUMBI RDRRRJ 5.872/5.872 (100%). Se a taxa cair, a
fórmula foi quebrada.

## ⛔ REGRA OBRIGATÓRIA — ESTOQUE SE MOVE PELO TRIGGER, NUNCA NA MÃO

**Nunca `UPDATE ESTOQUE_PRODUTOS SET ESTOQUE = …`** e **nunca `SET QTDE = …` sozinho** em
`ESTOQUE_PROD1_SAI`/`ESTOQUE_PROD1_ENT`. O trigger do Linx só move estoque pela coluna de grade
(`SA_n`/`EN_n`) e move `ESTOQUE` e `ES1..ES48` juntos. Mexer só no total deixa `ESTOQUE ≠ soma(ES)`;
mexer só em `QTDE` deixa o romaneio mentindo e a exclusão dele reverte errado.

- Item novo: `INSERT` com `QTDE` **e** `SA_n`/`EN_n` (tamanho base) — ver `executeSaidaLote`/`executeEntradaLote`.
- Corrigir quantidade: `executeItemQtdeSet` (QTDE + grade no mesmo UPDATE, por delta).
- Ajustar saldo: contagem (`executarAjusteContagem`), que o trigger aplica por tamanho.
- **Zerar (filial ou item) = total E tamanhos em zero — padrão do dono (19/11/2026).** A contagem
  zera o total, mas linha antiga com `ESTOQUE ≠ soma(ES)` fica com sobra no tamanho. Depois da
  contagem, `acertarGradeZerada` ([lib/ajuste-estoque-executor.ts](lib/ajuste-estoque-executor.ts))
  zera só `ES1..ES48` das linhas com `ESTOQUE = 0`, numa transação, com registro
  `ACERTO DE GRADE` em `NERD_AJUSTE_HISTORICO`. É a **única** exceção a esta regra — já ligada
  no Zerar filial e no Zerar item (quantidade 0) do Ajuste de Estoque. Não tem aviso nem pergunta:
  zerar é sempre completo.

Foi o que fizeram o antigo `romaneios/editar-qtd` e o `transfer-executor` (rota desativada em
14/10/2026): 977 linhas com total ≠ grade em 15 filiais. Desde 14/10/2026 a NERD matriz tem
`FILIAIS.PERMITE_EST_NEGATIVO = 0` — o Linx recusa qualquer tamanho negativo, então grade
desalinhada agora **trava operação**. Saídas conferem saldo antes de gravar:
[lib/server/trava-estoque-negativo.ts](lib/server/trava-estoque-negativo.ts).

## ⛔ REGRA OBRIGATÓRIA — TODA PÁGINA NOVA TEM PERMISSÃO PRÓPRIA NO ADMIN

Toda página nova (rota em `app/(companies)/[company]/<segmento>`) precisa poder ser marcada
para um usuário no `/admin`. **Nunca** pendure a rota nova no `routeSegments` de outra chave
("herda a permissão de X") — isso some com o checkbox e só admin/diretor enxergam a página.
Foi o que aconteceu com o Programar Preços (rota dentro de `alterar-precos`, corrigido em 03/11/2026).

Ao criar a página, no mesmo commit:

1. [lib/config/page-permissions.ts](lib/config/page-permissions.ts) — entrada própria
   `{ key: "<segmento>", label: "…", routeSegments: ["<segmento>"] }`. É ela que gera o checkbox do admin.
2. [components/layout/Sidebar.tsx](components/layout/Sidebar.tsx) — item com `permission: "<segmento>"`.
3. Se mexe em custo/preço/cadastro ou é restrita por função, adicione a chave em
   `ROLE_RESTRICTED_PERMISSIONS` ([lib/auth/permissions.ts](lib/auth/permissions.ts)) — sem isso,
   gerente/supervisor também poderiam receber a página.
4. Rotas de API da página continuam checando função/escrita no servidor (ex.: `autorizarPrecos`).

Sub-rota de detalhe (`romaneios/[romaneio]`, `vendedores/detalhe`) herda a página-mãe; isso é
permitido. Só pode compartilhar chave entre páginas irmãs se o dono pedir.

## ⛔ REGRA OBRIGATÓRIA — PRODUTO NOVO NASCE SEMPRE LIBERADO

Todo produto cadastrado pelo sistema nasce com `STATUS_PRODUTO = '01'` (LIBERADO,
`TIPO_STATUS_PRODUTO = 3`). **Nunca** herda status do produto modelo, do padrão do grupo
ou da tela. O Linx só envia ao PDV das lojas produto com `TIPO_STATUS_PRODUTO = 3`
(gatilhos `LXI/LXU_ETL_PRODUTOS`); com "EM DESENVOLVIMENTO" (02) a loja bipa e dá
"produto não encontrado". Foi o que aconteceu em 30/10/2026 (N4.7H.0132 e outros herdaram o 02
do modelo N4.7P.0087 e ficaram 6 semanas fora do caixa da Center Norte).

Implementado em [lib/repositories/produtoNovo.ts](lib/repositories/produtoNovo.ts)
(`STATUS_PRODUTO_NOVO`, forçado em `validarEntrada` e no modelo, e o SQL recusa com o
erro 52031). O campo Status na tela fica travado. Não afrouxe nenhuma dessas travas.

## ⛔ REGRA OBRIGATÓRIA — GERENTE COM FILIAL ATRIBUÍDA VÊ VENDA SÓ DA LOJA DELE

Gerente (`ESCOPO_FILIAL_VENDAS_ROLES`, [lib/auth/permissions.ts](lib/auth/permissions.ts)) com
filial atribuída em `transferencia_permissoes` vê **Dashboard, Produtos por Venda e Vendedores só da
própria loja** (pedido do dono, 18/12/2026 — primeiro caso `scarfme.oscar`). Sem filial atribuída
(ou "TODAS") continua vendo tudo. Aplicar a outro gerente = atribuir a filial + marcar as páginas no `/admin`.

- **O servidor decide**: a rota chama `escopoDaRequest` e usa `filialDoEscopo(escopo, pedida)` (lista)
  ou `escopoPermiteFilial` (detalhe de uma filial) — [lib/auth/escopo-filial-vendas.ts](lib/auth/escopo-filial-vendas.ts).
  A loja de grupo sai inteira (Oscar = 000062 + 000110). Falha fechada: filial que não resolve → 403.
- **A tela** usa `useEscopoFilialVendas` ([lib/hooks/useEscopoFilialVendas.ts](lib/hooks/useEscopoFilialVendas.ts)):
  espera `pronto`, manda `authHeaders` em toda chamada de dados e trava o `FilialFilter` com `lockedLabel`.
- Rota de venda nova usada por essas telas (ou tela de venda nova liberada a gerente) **precisa** aplicar
  o escopo — senão vaza a venda das outras lojas.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
