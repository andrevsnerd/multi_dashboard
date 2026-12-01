# Conferência PDV × Retaguarda e recuperação de venda que não subiu

Runbook para conferir o fechamento do mês dos PDVs das lojas contra o Linx central e, quando
não bater, achar a venda faltante, descobrir por que não subiu e colocá-la no central **sem
deixar nada divergente**.

Escrito a partir do caso real de **novembro/2026** (Guarulhos, ticket 00021224; detalhes na
seção 9). Scripts em [scripts/pdv/](../scripts/pdv/).

> **Regra de ouro.** Os passos 1–2 só leem. Do passo 3 em diante **grava no Linx de produção**:
> só com autorização do dono e sempre com a **foto antes** (passo 4).

---

## 0. Como a venda chega da loja ao central

```
 Caixa (Linx POS)                      ETL do Linx                         Central (LINX_PRODUCAO)
 banco local da loja  ──pacote ZIP──►  LJ_ETL_ARQUIVO (PROCESSADO=1)  ──►  LOJA_VENDA, _PRODUTO, _PGTO,
                                       serviço processa em ~1–3 min        _PARCELAS, _VENDEDORES...
                                       ├─ ok   → arquivo some da tabela   (triggers baixam estoque)
                                       └─ erro → fica com PROCESSADO=3 + crítica em LJ_ETL_PROCESSO
```

| Conceito | O que saber |
|---|---|
| Relatório "Vendedor" do PDV | É a soma dos **cabeçalhos** `LOJA_VENDA` não cancelados: `VALOR_PAGO` = venda líquida, `QTDE_TOTAL` = qtde vendida, tickets = cabeçalhos com `QTDE_TOTAL > 0` (devolução pura soma no valor, mas não conta como ticket). |
| Venda do dashboard | `fetchSalesTotals` (regra "com trocas" do CLAUDE.md). Bate com o PDV no valor; pode ter 1–3 tickets a menos (ticket só de troca). |
| Pacote de venda | `LJ_ETL_ARQUIVO` **tipo 6** (`LOJA_VENDA_PGTO`): ZIP com objeto .NET serializado. Um pacote pode levar **vários** lançamentos de caixa / tickets. Tipo **9** = fechamento de caixa. |
| `PROCESSADO` | `1`/`2` = na fila · `3` = processado com **erro**. Pacote que entra com sucesso **some** da tabela e ganha `LJ_ETL_ESTATISTICA_ARQUIVO.SUCESSO = 1`. |
| Import é **upsert** | Reenviar um lançamento que já existe **sobrescreve** o que está no central. Pacote velho reverte mudanças posteriores (ex.: cancelamento). |
| Código de barra | `PRODUTOS_BARRA` só tem trigger de ETL de INSERT/UPDATE. **Apagar no central não apaga na loja.** O caixa continua vendendo o código, e o central recusa o ticket inteiro, até por linha cancelada. |
| Numeração | Ticket é sequencial por loja (cancelados ocupam número). **Buraco = venda que não subiu.** Exceção: NERD VILLA LOBOS numera por dia+hora. |

---

## 1. Conferir (só leitura)

1. Transcreva o "Total do relatório" de cada print para um JSON (`valor` = venda líquida,
   `qtde` = qtde vendida, `tickets`). **Confira o período impresso na print** (em nov/26 a pasta
   chamava "outubro", mas as prints eram de novembro).

   ```json
   { "000079": { "valor": 338620.34, "qtde": 738, "tickets": 489 } }
   ```

2. Rode:

   ```bash
   npx tsx --conditions=react-server scripts/pdv/conferir-pdv.ts --inicio=2026-11-01 --fim=2026-11-30 --pdv=pdv.json
   ```

   Saída por loja: espelho do PDV, dashboard (`fetchSalesTotals`), ✅/❌ contra a print e os
   **tickets faltando na sequência**.

> ⚠️ **Armadilha de data.** Em script próprio, nunca passe `new Date('2026-11-01T00:00:00')` ao
> `mssql`: ele converte para UTC (03h) e **corta o dia 1 inteiro** (todas as lojas parecem
> abaixo do PDV). Os scripts usam data literal `'YYYYMMDD'`.

**Se o ❌ só diferir em ticket e o valor bater:** é critério de contagem, não venda faltando.

---

## 2. Diagnosticar por que não subiu (só leitura)

```bash
npx tsx scripts/pdv/diagnosticar-ticket.ts --filial=000079 --inicio=2026-11-01 --fim=2026-11-30
```

Mostra os buracos (com os tickets vizinhos e o vendedor) e os três cenários:

| Cenário | Sinal | O que fazer |
|---|---|---|
| **(A) Chegou e o central recusou** | pacote em `PROCESSADO = 3` com crítica | Corrigir a causa na retaguarda (passo 3) e reprocessar (passos 4–8). O script já abre o pacote, lista os tickets (e se cada um já existe ou mudou depois) e aponta **código de barra inexistente**. |
| **(B) O caixa segura a venda** | `LJ_ETL_LOG` "Validação de Venda … não será enviada à retaguarda", repetindo a cada ~6 min | Correção **na loja** (pagamento/parcelas inconsistentes) ou suporte Linx. Não há o que reprocessar no central. |
| **(C) Não chegou** | só erros de *Upload* (rede, DNS, `189.126.197.82:91`) e nenhum pacote preso | O caixa reenvia quando a conexão volta. Se o buraco persistir, suporte Linx. |

Críticas comuns do cenário A:
- *"Não foi possível inserir a venda pois o produto X não contém o código de barra Y e cor Z …
  Solicite o recadastramento e reprocesse este movimento!"* → código de barra apagado no
  central, mas vivo nos caixas (passo 3).
- *"O fechamento de caixa … não será importado porque existem divergências. Loja A, retaguarda B"*
  (tipo 9) → consequência da venda faltante; a diferença `A − B` é exatamente o valor dela.
  Reprocessa-se **depois** da venda (passo 8).

---

## 3. Corrigir a causa: código de barra apagado (grava)

Recriar o código **temporariamente**, igual à linha vigente da mesma cor e tamanho (mesmo
`TIPO_COD_BAR` e `GRADE`), e registrar no histórico de cadastro do dashboard:

```sql
SET XACT_ABORT ON; BEGIN TRANSACTION;
  IF EXISTS (SELECT 1 FROM PRODUTOS_BARRA WHERE CODIGO_BARRA = '054133') THROW 51100, 'já existe', 1;
  INSERT INTO PRODUTOS_BARRA (CODIGO_BARRA, PRODUTO, COR_PRODUTO, TAMANHO, GRADE,
                              CODIGO_BARRA_PADRAO, INATIVO, TIPO_COD_BAR, LX_STATUS_REGISTRO)
  VALUES ('054133', '13.67.0127', 'S3', 1, '130X130', 0, 0, 3, 0);
  INSERT INTO NERD_CADASTRO_HISTORICO (LOTE, DATA_ALTERACAO, EMPRESA, USUARIO, ESCOPO, ACAO, ALVO,
         CHAVE, CAMPO, VALOR_NOVO, PRODUTOS, OBS)
  VALUES ('CAD<aaaammddhhmmss>PDV<filial>', GETDATE(), 'scarfme', '<usuario>', 'PRODUTO', 'CRIAR',
          '13.67.0127', '13.67.0127|S3|054133', 'Código de barra', '054133 (...)', 1,
          'TEMPORÁRIO: destravar ticket ... — inativar depois');
COMMIT;
```

Como confirmar que o código **existiu** e foi apagado (e que não foi erro de digitação):
- o pacote mostra o código ligado ao **mesmo produto/cor** da linha vigente (erro de digitação
  cairia em outro produto, ou o caixa diria "código não encontrado");
- **buraco simultâneo** nas duas sequências (interno `0541xx` e EAN `78985864544xx`) no momento
  do cadastro = par gerado e apagado.

Quem apagou e quando não fica registrado: o Linx não audita `PRODUTOS_BARRA` (`DBAAuditLog` só
grava tabelas `PARAMETROS*`), e o change tracking guarda só 30 dias. Exclusões feitas pelo
dashboard ficam em `NERD_CADASTRO_HISTORICO` (`ACAO = 'EXCLUIR'`).

---

## 4. Foto antes de reprocessar (só leitura, obrigatório)

```bash
npx tsx scripts/pdv/reprocessar-pacote.ts --arquivo=42749827          # simula e analisa
npx tsx scripts/pdv/foto-vendas.ts --filial=000079 --pacote=42749827 --salvar=foto-antes.json
```

A simulação diz quais tickets vão **entrar** e quais serão **sobrescritos**. Ela marca ⚠️ quando
um ticket **mudou depois do pacote**, porque esse vai voltar ao estado antigo.

Cheque também:
- **Trava de ajuste:** o Linx recusa alterar venda anterior ao último ajuste da peça na filial
  (`ESTOQUE_PRODUTOS.DATA_AJUSTE`). A simulação avisa.
- **Extrato das peças:** se o estoque das peças do ticket fecha com os movimentos (lógica do
  [extrato](../app/api/extrato-produto/route.ts)), importar a venda **não baixa em dobro**. Peça
  que já estava em 0 vai a −1: é divergência **anterior** (falta entrada), não erro do reprocesso.

---

## 5. Reprocessar (grava)

```bash
npx tsx scripts/pdv/reprocessar-pacote.ts --arquivo=42749827 --confirmar --foto=foto-antes.json
```

O script recusa se: o pacote não está em erro (3), falta código de barra no central, ou não há
foto. Ele faz `PROCESSADO 3 → 1` e acompanha até o serviço processar (~1–3 min).

---

## 6. Comparar e restaurar o que foi sobrescrito (grava, se precisar)

```bash
npx tsx scripts/pdv/foto-vendas.ts --comparar=foto-antes.json
```

**Esperado:** ➕ linhas novas do ticket que entrou e ✏️ estoque das peças dele baixando 1 a 1
(`ESTOQUE` e `ES*` juntos). **Qualquer ✏️ em ticket que já existia = sobrescrito → restaurar.**

Restauração: `UPDATE` (nunca DELETE/INSERT) com **guarda de estado**, tudo numa transação.
Modelo usado no ticket 21226 (cancelado na loja, voltou a vendido):

```sql
SET NOCOUNT ON; SET XACT_ABORT ON; BEGIN TRANSACTION;
BEGIN TRY
  -- linha do produto primeiro: a trigger LXU_LOJA_VENDA_PRODUTO devolve a peça ao estoque (delta, total + grade)
  UPDATE LOJA_VENDA_PRODUTO SET QTDE = 0, QTDE_CANCELADA = 1
   WHERE CODIGO_FILIAL='000079' AND TICKET='00021226' AND ITEM='0001' AND QTDE = 1 AND QTDE_CANCELADA = 0;
  IF @@ROWCOUNT <> 1 THROW 51201, 'estado inesperado', 1;
  UPDATE LOJA_VENDA SET DESCONTO=0, QTDE_TOTAL=0, VALOR_TIKET=0, VALOR_PAGO=0, VALOR_VENDA_BRUTA=0,
         VALOR_CANCELADO=1103.3, TOTAL_QTDE_CANCELADA=1, DATA_HORA_CANCELAMENTO='2026-11-19T19:57:39', MOTIVO_CANCELAMENTO=3
   WHERE CODIGO_FILIAL='000079' AND TICKET='00021226' AND VALOR_PAGO = 1103.3 AND DATA_HORA_CANCELAMENTO IS NULL;
  IF @@ROWCOUNT <> 1 THROW 51202, 'estado inesperado', 1;
  -- idem LOJA_VENDA_PGTO (TOTAL_VENDA, VALOR_CANCELADO) e LOJA_VENDA_PARCELAS (VALOR, VALOR_CANCELADO)
  -- ULTIMA_SAIDA: a trigger grava DATA_VENDA e REGRIDE a data; volte cada peça ao valor da foto
  UPDATE ESTOQUE_PRODUTOS SET ULTIMA_SAIDA = '2026-11-20' WHERE FILIAL='GUARULHOS - RSR' AND PRODUTO='13.71.0715' AND COR_PRODUTO='05';
  -- trava final: estoque de volta ao esperado
  IF NOT EXISTS (SELECT 1 FROM ESTOQUE_PRODUTOS WHERE FILIAL='GUARULHOS - RSR' AND PRODUTO='13.71.0715'
                 AND COR_PRODUTO='05' AND ESTOQUE = -1 AND ES1 = -1) THROW 51205, 'estoque não voltou', 1;
  COMMIT;
END TRY BEGIN CATCH IF @@TRANCOUNT > 0 ROLLBACK; THROW; END CATCH
```

Os valores saem da **foto** (campo a campo). As triggers dessas tabelas só propagam em cascata
quando a **chave** muda (filial/ticket/lançamento); fora isso gravam `DATA_PARA_TRANSFERENCIA`,
`LOG_CAIXA_LOJA` e o aviso de dia alterado da integração financeira (FFC), que é o comportamento
normal. Rode a comparação de novo: só pode sobrar o ticket novo e o estoque dele.

---

## 7. Conferir de novo com o PDV

```bash
npx tsx --conditions=react-server scripts/pdv/conferir-pdv.ts --inicio=... --fim=... --filiais=000079 --pdv=pdv.json
```

Bate também por vendedor (`LOJA_VENDA.VENDEDOR` × `LOJA_VENDEDORES.NOME_VENDEDOR`).

## 8. Fechamento de caixa e limpeza

1. **Caixa (tipo 9):** se o diagnóstico mostrou fechamento barrado, reprocesse **depois** da
   venda, com o mesmo script (`--arquivo=<id do tipo 9>`; a foto pode ser a mesma).
2. **Inativar o código temporário** (não apagar: a alteração chega aos caixas pela ETL):
   `UPDATE PRODUTOS_BARRA SET INATIVO = 1 WHERE CODIGO_BARRA = '054133' AND INATIVO = 0`
   + linha `ACAO = 'INATIVAR'` em `NERD_CADASTRO_HISTORICO` com `REVERTE_LOTE` = lote da criação.
   Antes, confira que não há pacote tipo 6/9 na fila.
3. Rode o diagnóstico de novo: sem buraco e sem pacote preso.

---

## 9. Caso real — Guarulhos, novembro/2026

| | |
|---|---|
| Sintoma | PDV R$ 338.620,34 / 738 pç / 489 tk × central R$ 335.454,34 / 731 / 488. Toda a diferença na vendedora AGATHA. |
| Buraco | ticket **00021224** (19/11, entre 18h50 e 19h32) |
| Pacote | **42749827**, tipo 6, `PROCESSADO = 3`, com 3 lançamentos (19BQ00C/D/E = tickets 21224/25/26) |
| Crítica | produto **13.67.0127** sem o código de barra **054133** cor S3 |
| Causa | Na criação (08/10) o produto ganhou dois pares de código; o par 054133 + EAN 7898586454477 foi apagado depois, mas continuava nos caixas. O item com 054133 foi **cancelado** no ticket, e mesmo assim travou o ticket inteiro. |
| Efeito colateral | fechamento de caixa de 19/11 (arquivo **42750658**, tipo 9) barrado: loja 19.360,50 × retaguarda 16.194,50 (= 3.166,00) |
| Correção | recriar 054133 → foto → reprocessar → **21226 voltou a vendido** (tinha sido cancelado na loja às 19h57, depois do pacote) → restaurado pela foto → reprocessar caixa → inativar 054133 |
| Resultado | Guarulhos = PDV **ao centavo**, também por vendedor. Restaram 4 peças em −1 em Guarulhos (divergências **anteriores**, a acertar por contagem). |

---

## 10. Riscos conhecidos e pendências

- **"Tirar código duplicado sem uso"** ([produtoCores.ts](../lib/repositories/produtoCores.ts))
  faz `DELETE` em `PRODUTOS_BARRA`. "Sem uso" só olha o central, e o código pode estar nos caixas e
  nas etiquetas. Em 11/11/2026 apagou 7 códigos (Y1.02.0112/0160/0371/0443). Se uma loja bipar
  um deles, acontece o mesmo que no caso acima. **Preferir inativar.**
- **Iguatemi (000059):** lançamento **02AQ008** (R$ 238, ticket **00028045**, 02/10/2026) preso no
  próprio caixa (cenário B: parcelas 0 × pago 238). Precisa de correção na loja.
- O PDV de Guarulhos falha muito no upload (DNS `escritoriocajamar.ddns.net`, conexão recusada
  em `189.126.197.82:91`). A rede da loja merece atenção.

## Tabelas de referência

| Tabela | Para quê |
|---|---|
| `LJ_ETL_ARQUIVO` | pacotes na fila (1/2) ou em erro (3); `XML_ARQUIVO` = ZIP |
| `LJ_ETL_PROCESSO` | crítica de cada processamento (`CRITICA_PROCESSO`, `COD_RETORNO` −1/−2) |
| `LJ_ETL_ESTATISTICA` / `_ARQUIVO` | processados e erros por dia/tipo; `SUCESSO` por arquivo |
| `LJ_ETL_LOG` | erros de upload da loja e "Validação de Venda" (venda segurada no caixa) |
| `LJ_ETL_MONITOR_DETALHES` | validação de movimento do Linx (ex.: "Ticket não encontrado no banco de dados") |
| `LJ_LX_ETL_TIPO` | tipos de pacote (`ORIGEM = 1` = loja → central) |
| `LJ_ETL_REQUISICAO_LOJA` | pedidos central → loja; só usados para estoque/produto (171/151), **não** reenviam venda |
