/**
 * Executor de saída/entrada isolada de produtos
 * Baseado no transfer-executor.js, mas adaptado para apenas um fluxo (saída OU entrada)
 */

const sql = require('mssql');

/**
 * Retorna a posição base do tamanho na grade do produto (1..48).
 * Usado para preencher a coluna correta (EN_N / SA_N) nas tabelas de itens.
 * Padrão: 1 (seguro para produtos de tamanho único como 90X90, 65X190, etc.)
 */
async function getTamanhoBase(pool, produto) {
  try {
    const req = pool.request();
    req.input('produto', produto.trim());
    const result = await req.query(`
      SELECT TOP 1 ISNULL(TAMANHO_BASE, 1) AS TAMANHO_BASE
      FROM PRODUTOS WITH (NOLOCK)
      WHERE PRODUTO = @produto
    `);
    const n = parseInt(result.recordset[0]?.TAMANHO_BASE, 10);
    return (n >= 1 && n <= 48) ? n : 1;
  } catch {
    return 1;
  }
}

/**
 * Junta os itens do lote por produto×cor e soma a quantidade POR TAMANHO.
 *
 * Cada produto×cor vira UMA linha do romaneio (a linha é a chave do item no
 * Linx) com a quantidade de cada tamanho na sua coluna de grade (SA_n / EN_n) —
 * é assim que o Linx grava uma peça P/M/G: P:1 M:2 na mesma linha.
 *
 * `item.tamanho` (posição 1..48) vem da rota, já validado contra a grade (peça
 * P/M/G exige tamanho — ver lib/server/grade-produto.ts). Sem ele, a peça vai no
 * TAMANHO_BASE, como sempre foi para tamanho único.
 *
 * @returns {Promise<Array<{produto:string, corProduto:string|null, quantidade:number, porTamanho:Map<number,number>}>>}
 */
async function agruparItensPorTamanho(pool, itens) {
  const grupos = new Map();
  const baseCache = new Map();
  for (const it of itens) {
    const produto = (it.produto || '').toString();
    const cor = it.corProduto && String(it.corProduto).trim() ? String(it.corProduto).trim() : null;
    const qtd = Math.floor(Number(it.quantidade) || 0);
    if (!produto.trim() || qtd <= 0) continue;
    let tam = Number(it.tamanho);
    if (!Number.isInteger(tam) || tam < 1 || tam > 48) {
      if (!baseCache.has(produto)) baseCache.set(produto, await getTamanhoBase(pool, produto));
      tam = baseCache.get(produto);
    }
    const chave = `${produto.trim()}|${cor ?? ''}`;
    const grupo = grupos.get(chave) ?? { produto, corProduto: cor, quantidade: 0, porTamanho: new Map() };
    grupo.quantidade += qtd;
    grupo.porTamanho.set(tam, (grupo.porTamanho.get(tam) ?? 0) + qtd);
    grupos.set(chave, grupo);
  }
  return [...grupos.values()];
}

/**
 * Desfaz um romaneio que não terminou de ser gravado (algum item recusado pelo
 * Linx). Apaga os itens já gravados — o trigger LXD devolve o estoque deles,
 * exatamente o inverso do que o INSERT fez — e depois os cabeçalhos.
 *
 * Via proxy não há transação: cada statement já está gravado quando o próximo
 * falha, e é isto que impede o romaneio pela metade/vazio. Com conexão direta
 * a transação já é desfeita pelo rollback; aqui as queries podem falhar (a
 * transação foi encerrada pelo trigger) e isso é ignorado.
 */
async function desfazerRomaneioIncompleto(pool, tipo, romaneio, filialGrav) {
  const tabelaItens = tipo === 'saida' ? 'ESTOQUE_PROD1_SAI' : 'ESTOQUE_PROD1_ENT';
  const tabelaCab = tipo === 'saida' ? 'ESTOQUE_PROD_SAI' : 'ESTOQUE_PROD_ENT';
  const tabelaLoja = tipo === 'saida' ? 'LOJA_SAIDAS' : 'LOJA_ENTRADAS';
  for (const tabela of [tabelaItens, tabelaLoja, tabelaCab]) {
    try {
      const req = pool.request();
      req.input('romaneio', romaneio);
      req.input('filial', filialGrav);
      await req.query(`DELETE FROM ${tabela} WHERE ROMANEIO_PRODUTO = @romaneio AND FILIAL = @filial`);
    } catch (e) {
      console.error(`[executor] não deu para desfazer ${tabela} do romaneio ${romaneio}:`, e && e.message);
    }
  }
}

/** Tamanho do item (posição 1..48) ou, sem ele, o TAMANHO_BASE do produto. */
function tamanhoDoItem(item, tamanhoBase) {
  const t = Number(item && item.tamanho);
  return Number.isInteger(t) && t >= 1 && t <= 48 ? t : tamanhoBase;
}

/** Colunas e valores literais da grade para o INSERT (`SA_` ou `EN_`). Valores são inteiros calculados aqui. */
function colunasGrade(prefixo, porTamanho) {
  const pares = [...porTamanho.entries()].sort((a, b) => a[0] - b[0]);
  return {
    colunas: pares.map(([t]) => `${prefixo}${t}`).join(', '),
    valores: pares.map(([, q]) => String(Math.floor(q))).join(', '),
  };
}

/**
 * Largura fixa de `FILIAIS.FILIAL` (varchar(25)).
 *
 * O Linx grava o nome da filial PREENCHIDO com espaços até os 25 caracteres —
 * é assim que ele está no cadastro: `[NERD                     ]`. As telas do
 * ERP (ex.: 120003SPK, Saída de Produto Acabado do Estoque) montam o filtro da
 * listagem com LIKE em cima desse valor do cadastro, e LIKE — ao contrário de
 * `=` — NÃO ignora espaço à direita:
 *
 *   'NERD' =    'NERD' + 21 espaços  → iguais
 *   'NERD' LIKE 'NERD' + 21 espaços  → NÃO casa
 *
 * Gravar a filial aparada deixa o romaneio correto em ESTOQUE_PROD_SAI mas
 * INVISÍVEL na tela do Linx. Por isso todo INSERT daqui grava o nome com o
 * mesmo padding do cadastro. Só o espaço à DIREITA é normalizado: há filial com
 * espaço duplo no meio do nome (LLL -  GALEAO RJ) que precisa ser preservado.
 */
const FILIAL_LARGURA_LINX = 25;
function filialComoNoLinx(nome) {
  const base = (nome ?? '').toString().replace(/\s+$/, '');
  return base.length >= FILIAL_LARGURA_LINX ? base : base.padEnd(FILIAL_LARGURA_LINX, ' ');
}

function determinarTipoEntrada(tipoRomaneio) {
  const tipoEntradaMap = {
    'TRANSFERENCIA ENTRE LOJAS': '1',
    'TRANSFERENCIA': '1',
    'ENTRADA AVULSA': '1',
    'ENTRADA POR MOV. INTERNA': '1',
    'DEFEITO': '1',
  };
  return tipoEntradaMap[(tipoRomaneio || '').toUpperCase()] || '1';
}

/**
 * Datas no relógio do SQL Server (horário de Brasília).
 *
 * O Linx grava EMISSAO como data contábil, sempre à meia-noite. Gravar hora
 * nesse campo deixa o romaneio fora das consultas que filtram `EMISSAO = data`.
 * DATA_PARA_TRANSFERENCIA continua recebendo o instante real da operação.
 */
async function getDbDateStrings(pool) {
  try {
    const r = await pool.request().query(`
      SELECT
        CONVERT(VARCHAR(10), GETDATE(), 23) + ' 00:00:00' AS DOCUMENT_DATE,
        CONVERT(VARCHAR(19), GETDATE(), 120) AS NOW
    `);
    const documentDate = r.recordset[0]?.DOCUMENT_DATE;
    const now = r.recordset[0]?.NOW;
    if (documentDate && now) {
      return {
        documentDate: String(documentDate).replace('T', ' '),
        now: String(now).replace('T', ' '),
      };
    }
  } catch {
    // cai no fallback abaixo
  }

  const now = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  return {
    documentDate: `${now.slice(0, 10)} 00:00:00`,
    now,
  };
}

/**
 * Mantém cabeçalho, itens, estoque e sequencial no mesmo commit quando há uma
 * conexão SQL direta, evitando romaneios parciais em caso de falha no lote.
 */
async function executeInTransaction(pool, handler) {
  if (!(pool instanceof sql.ConnectionPool)) {
    return handler(pool);
  }

  const transaction = new sql.Transaction(pool);
  await transaction.begin(sql.ISOLATION_LEVEL.READ_COMMITTED);
  try {
    const result = await handler(transaction);
    await transaction.commit();
    return result;
  } catch (error) {
    try {
      await transaction.rollback();
    } catch {
      // Triggers do Linx podem encerrar a transacao antes deste rollback.
    }
    throw error;
  }
}

/**
 * UPDATE que marca uma entrada DIRETA recém-criada como já conferida
 * (STATUS_TRANSITO=4, ENTRADA_CONFERIDA=1), para que ela não apareça no
 * trânsito do Linx. Deve ser anexado ao mesmo batch do INSERT em LOJA_ENTRADAS
 * (usa @romaneioEntrada e @filial já vinculados na request).
 *
 * Não seta DATA_ENTRADA_CONFERIDA de propósito: o trigger LXU_LOJA_ENTRADAS
 * preenche essa data quando ENTRADA_CONFERIDA passa a 1 (fluxo natural do Linx).
 * Não toca ENTRADA_ENCERRADA (já é 1) para não acionar a lógica de estoque do
 * trigger via UPDATE(ENTRADA_ENCERRADA).
 *
 * Guardas: só age em entrada direta (sem FILIAL_ORIGEM e sem LOJA_ENTRADAS_PRODUTO),
 * preservando transferências faturadas pela matriz, que devem seguir trânsito.
 */
function montarUpdateEntradaConferida() {
  return `
    UPDATE LOJA_ENTRADAS
       SET ENTRADA_CONFERIDA = 1,
           STATUS_TRANSITO = 4
     WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneioEntrada
       AND LTRIM(RTRIM(FILIAL)) = @filial
       AND ISNULL(LTRIM(RTRIM(FILIAL_ORIGEM)), '') = ''
       AND ISNULL(ENTRADA_ENCERRADA, 0) = 1
       AND NOT EXISTS (
         SELECT 1 FROM LOJA_ENTRADAS_PRODUTO lep
          WHERE lep.ROMANEIO_PRODUTO = LOJA_ENTRADAS.ROMANEIO_PRODUTO
            AND lep.FILIAL = LOJA_ENTRADAS.FILIAL
       );`;
}

/**
 * CUSTO do item de entrada — o MESMO default que a tela do Linx (120103SPK)
 * usa quando o item é digitado lá: o custo de reposição do cadastro, na cor.
 *
 * Sem isso, `ESTOQUE_PROD1_ENT.CUSTO1`/`VALOR` ficam 0 e o campo "Valor Total"
 * do romaneio no Linx aparece 0,00 (a tela soma `VALOR` dos itens — o cabeçalho
 * ESTOQUE_PROD_ENT não tem coluna de valor). Foi o que acontecia com toda
 * entrada criada por esta tela.
 *
 * A fonte é PRODUTO_CORES.CUSTO_REPOSICAO1 (custo por cor) com fallback em
 * PRODUTOS.CUSTO_REPOSICAO1: conferido contra as entradas digitadas no Linx,
 * onde as duas divergem o Linx sempre gravou o valor da COR.
 *
 * A cor vem ora '06' ora '6' conforme a fonte, então o match tolera o
 * equivalente numérico — mesma convenção do resto deste arquivo.
 */
function montarCustoEntradaSql({ produto = '@produto', cor = '@corProduto' } = {}) {
  return `ISNULL(NULLIF((
      SELECT TOP 1 pc.CUSTO_REPOSICAO1
        FROM PRODUTO_CORES pc WITH (NOLOCK)
       WHERE LTRIM(RTRIM(pc.PRODUTO)) = LTRIM(RTRIM(${produto}))
         AND (
           LTRIM(RTRIM(pc.COR_PRODUTO)) = LTRIM(RTRIM(ISNULL(${cor}, '')))
           OR (
             LTRIM(RTRIM(ISNULL(${cor}, ''))) <> ''
             AND TRY_CONVERT(INT, pc.COR_PRODUTO) = TRY_CONVERT(INT, ${cor})
           )
         )
       -- Cor exata primeiro: o 28.14.15 tem '01' BRANCO e '1' CANELA.
       ORDER BY CASE WHEN LTRIM(RTRIM(pc.COR_PRODUTO)) = LTRIM(RTRIM(ISNULL(${cor}, ''))) THEN 0 ELSE 1 END
    ), 0), ISNULL((
      SELECT TOP 1 p.CUSTO_REPOSICAO1
        FROM PRODUTOS p WITH (NOLOCK)
       WHERE LTRIM(RTRIM(p.PRODUTO)) = LTRIM(RTRIM(${produto}))
    ), 0))`;
}

/**
 * Soma de `VALOR` dos itens do romaneio, para o VALOR_TOTAL do cabeçalho de
 * LOJA_ENTRADAS acompanhar o QTDE_TOTAL que já gravamos.
 */
function montarValorTotalEntradaSql({ romaneio = '@romaneioEntrada', filial = '@filial' } = {}) {
  return `(
      SELECT ISNULL(SUM(ISNULL(VALOR, 0)), 0)
        FROM ESTOQUE_PROD1_ENT WITH (NOLOCK)
       WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = LTRIM(RTRIM(${romaneio}))
         AND LTRIM(RTRIM(FILIAL)) = LTRIM(RTRIM(${filial}))
    )`;
}

/**
 * Executa uma saída isolada (sem entrada correspondente)
 */
async function executeSaidaCore(pool, params) {
  const {
    produto,
    corProduto,
    filial,
    quantidade,
    tipoRomaneio = 'TRANSFERENCIA',
    responsavel = 'LOGISTICA',
    observacao = null,
  } = params;

  const produtoEscaped = produto.replace(/'/g, "''");
  const corEscaped = corProduto ? corProduto.replace(/'/g, "''") : null;
  const observacaoEscaped = observacao ? observacao.replace(/'/g, "''") : null;
  const { documentDate: emissaoStr, now: dataStr } = await getDbDateStrings(pool);

  // Buscar nome da filial
  const req0 = pool.request();
  req0.input('filial', filial);
  const resultNomesFiliais = await req0.query(`
    SELECT COD_FILIAL, FILIAL
    FROM FILIAIS WITH (NOLOCK)
    WHERE COD_FILIAL = @filial
  `);

  let filialNome = filial;
  let filialCod = filial.trim();
  if (resultNomesFiliais.recordset.length > 0) {
    const row = resultNomesFiliais.recordset[0];
    filialNome = row.FILIAL?.toString().trim() || filial;
    filialCod = row.COD_FILIAL?.toString().trim() || filial.trim();
  } else {
    // Tentar por nome
    const req0b = pool.request();
    req0b.input('filial', filial);
    const resultByNome = await req0b.query(`
      SELECT COD_FILIAL, FILIAL
      FROM FILIAIS WITH (NOLOCK)
      WHERE FILIAL = @filial
    `);
    if (resultByNome.recordset.length > 0) {
      const row = resultByNome.recordset[0];
      filialNome = row.FILIAL?.toString().trim() || filial;
      filialCod = row.COD_FILIAL?.toString().trim() || filial.trim();
    }
  }

  const filialEscaped = filialComoNoLinx(filialNome);

  // Gerar próximo romaneio de saída
  const req1 = pool.request();
  const queryRomaneioSaida = `
    SELECT TOP 1 ROMANEIO_PRODUTO
    FROM ESTOQUE_PROD_SAI WITH (NOLOCK)
    WHERE ISNUMERIC(ROMANEIO_PRODUTO) = 1
      AND LEN(LTRIM(RTRIM(ROMANEIO_PRODUTO))) = 6
    ORDER BY CAST(ROMANEIO_PRODUTO AS INT) DESC
  `;
  const resultRomaneio = await req1.query(queryRomaneioSaida);
  let romaneioSaida = '016042';

  if (resultRomaneio.recordset.length > 0) {
    const romaneioAtual = resultRomaneio.recordset[0].ROMANEIO_PRODUTO?.toString().trim() || '';
    if (romaneioAtual) {
      try {
        const numAtual = parseInt(romaneioAtual);
        romaneioSaida = `${numAtual + 1}`.padStart(6, '0');
      } catch {
        // Usar padrão
      }
    }
  }

  // Verificar se romaneio já existe
  let tentativas = 0;
  while (tentativas < 10) {
    const reqVerificar = pool.request();
    reqVerificar.input('romaneioSaida', romaneioSaida);
    reqVerificar.input('filialNome', filialNome);
    const resultVerificar = await reqVerificar.query(`
      SELECT COUNT(*) as TOTAL
      FROM ESTOQUE_PROD_SAI WITH (NOLOCK)
      WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneioSaida 
        AND LTRIM(RTRIM(FILIAL)) = @filialNome
    `);

    if (resultVerificar.recordset[0]?.TOTAL === 0) break;

    const numAtual = parseInt(romaneioSaida);
    romaneioSaida = `${numAtual + 1}`.padStart(6, '0');
    tentativas++;
  }

  // Determinar CM_OPERACAO (usar '011' para saída sem destino)
  const cmOperacao = '011';
  const filialDestinoValor = null;
  const romaneioDestinoValor = null;
  const tipoEntrada = determinarTipoEntrada(tipoRomaneio);

  // Inserir ESTOQUE_PROD_SAI
  const req3 = pool.request();
  req3.input('romaneioSaida', romaneioSaida);
  req3.input('filial', filialEscaped);
  req3.input('emissaoStr', emissaoStr);
  req3.input('dataStr', dataStr);
  req3.input('responsavel', responsavel || ' ');
  req3.input('filialDestinoValor', filialDestinoValor);
  req3.input('romaneioDestinoValor', romaneioDestinoValor);
  req3.input('tipoRomaneio', tipoRomaneio);
  req3.input('cmOperacao', cmOperacao);
  if (observacaoEscaped) {
    req3.input('observacao', observacaoEscaped);
    await req3.query(`
      INSERT INTO ESTOQUE_PROD_SAI (
        ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL,
        FILIAL_DESTINO, ROMANEIO_DESTINO, DATA_PARA_TRANSFERENCIA,
        DATA_DIGITACAO, SEGUNDA_QUALIDADE, NAO_VALIDAR_ENTRADA, MOV_INTERNA,
        TIPO_ROMANEIO, CM_OPERACAO, OBS
      ) VALUES (
        @romaneioSaida, @filial, @emissaoStr, @responsavel,
        @filialDestinoValor, @romaneioDestinoValor, @dataStr,
        GETDATE(), 0, 0, 0, @tipoRomaneio, @cmOperacao, @observacao
      )
    `);
  } else {
    await req3.query(`
      INSERT INTO ESTOQUE_PROD_SAI (
        ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL,
        FILIAL_DESTINO, ROMANEIO_DESTINO, DATA_PARA_TRANSFERENCIA,
        DATA_DIGITACAO, SEGUNDA_QUALIDADE, NAO_VALIDAR_ENTRADA, MOV_INTERNA,
        TIPO_ROMANEIO, CM_OPERACAO
      ) VALUES (
        @romaneioSaida, @filial, @emissaoStr, @responsavel,
        @filialDestinoValor, @romaneioDestinoValor, @dataStr,
        GETDATE(), 0, 0, 0, @tipoRomaneio, @cmOperacao
      )
    `);
  }

  // Inserir ESTOQUE_PROD1_SAI
  // SA_N populado para que o trigger LXI_ESTOQUE_PROD1_SAI atualize ESTOQUE_PRODUTOS automaticamente
  const tamBaseSaida = await getTamanhoBase(pool, produto);
  const saCol = 'SA_' + tamBaseSaida;
  const req4 = pool.request();
  req4.input('filial', filialEscaped);
  req4.input('romaneioSaida', romaneioSaida);
  req4.input('produto', produtoEscaped);
  req4.input('corProduto', corEscaped && corEscaped.trim() ? corEscaped : null);
  req4.input('quantidade', quantidade);
  await req4.query(`
    INSERT INTO ESTOQUE_PROD1_SAI (
      FILIAL, ROMANEIO_PRODUTO, PRODUTO, COR_PRODUTO, QTDE, DESCONTO_ITEM, ${saCol}
    ) VALUES (@filial, @romaneioSaida, @produto, @corProduto, @quantidade, 0, @quantidade)
  `);

  // Inserir LOJA_SAIDAS
  // IMPORTANTE: Usar NULL para FILIAL_DESTINO (consistente com ESTOQUE_PROD_SAI)
  // Se a coluna não aceitar NULL, isso causará um erro diferente que podemos tratar
  const req5 = pool.request();
  req5.input('romaneioSaida', romaneioSaida);
  req5.input('filial', filialEscaped);
  req5.input('emissaoStr', emissaoStr);
  req5.input('dataStr', dataStr);
  req5.input('responsavel', responsavel || ' ');
  req5.input('quantidade', quantidade);
  req5.input('filialDestinoValor', filialDestinoValor); // NULL
  if (observacaoEscaped) {
    req5.input('observacao', observacaoEscaped);
    await req5.query(`
      INSERT INTO LOJA_SAIDAS (
        ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL, TIPO_ENTRADA_SAIDA,
        FILIAL_DESTINO, NUMERO_NF_TRANSFERENCIA,
        INDICA_DEVOLUCAO, QTDE_TOTAL, VALOR_TOTAL, FATOR_PRECO,
        DATA_PARA_TRANSFERENCIA, SAIDA_ENCERRADA, SAIDA_CANCELADA, OBS
      ) VALUES (
        @romaneioSaida, @filial, @emissaoStr, @responsavel, 'S ',
        @filialDestinoValor, '', 0, @quantidade, 0, 0, @dataStr, 1, 0, @observacao
      )
    `);
  } else {
    await req5.query(`
      INSERT INTO LOJA_SAIDAS (
        ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL, TIPO_ENTRADA_SAIDA,
        FILIAL_DESTINO, NUMERO_NF_TRANSFERENCIA,
        INDICA_DEVOLUCAO, QTDE_TOTAL, VALOR_TOTAL, FATOR_PRECO,
        DATA_PARA_TRANSFERENCIA, SAIDA_ENCERRADA, SAIDA_CANCELADA
      ) VALUES (
        @romaneioSaida, @filial, @emissaoStr, @responsavel, 'S ',
        @filialDestinoValor, '', 0, @quantidade, 0, 0, @dataStr, 1, 0
      )
    `);
  }

  // NOTA: Não inserimos em LOJA_SAIDAS_PRODUTO para saídas isoladas
  // porque a trigger LXI_LOJA_SAIDAS_PRODUTO espera um contexto de transferência completa
  // (com stored procedure LX_GERA_TRANSFERENCIA_AUTOMATICA) que não temos aqui.
  // 
  // A saída está registrada em:
  // - ESTOQUE_PROD_SAI (cabeçalho)
  // - ESTOQUE_PROD1_SAI (itens)
  // - LOJA_SAIDAS (cabeçalho)
  //
  // O log de saídas foi ajustado para buscar produtos de ESTOQUE_PROD1_SAI quando
  // LOJA_SAIDAS_PRODUTO não existir, então o log funcionará corretamente.

  // ESTOQUE_PRODUTOS atualizado automaticamente pelo trigger LXI_ESTOQUE_PROD1_SAI via SA_N

  // Atualizar SEQUENCIAIS
  const req9 = pool.request();
  req9.input('romaneioSaida', romaneioSaida);
  await req9.query(`UPDATE SEQUENCIAIS SET SEQUENCIA = @romaneioSaida WHERE TABELA_COLUNA = 'ESTOQUE_PROD_SAI.ROMANEIO_PRODUTO'`);

  return {
    success: true,
    romaneio: romaneioSaida,
    message: `Saída executada com sucesso! Romaneio: ${romaneioSaida}`,
  };
}

/**
 * Executa uma entrada isolada (sem saída correspondente)
 */
async function executeEntradaCore(pool, params) {
  const {
    produto,
    corProduto,
    filial,
    quantidade,
    tipoRomaneio = 'ENTRADA AVULSA',
    responsavel = 'LOGISTICA',
    observacao = null,
  } = params;

  const produtoEscaped = produto.replace(/'/g, "''");
  const corEscaped = corProduto ? corProduto.replace(/'/g, "''") : null;
  const observacaoEscaped = observacao ? observacao.replace(/'/g, "''") : null;
  const { documentDate: emissaoStr, now: dataStr } = await getDbDateStrings(pool);

  // Buscar nome da filial
  const req0 = pool.request();
  req0.input('filial', filial);
  const resultNomesFiliais = await req0.query(`
    SELECT COD_FILIAL, FILIAL
    FROM FILIAIS WITH (NOLOCK)
    WHERE COD_FILIAL = @filial
  `);

  let filialNome = filial;
  let filialCod = filial.trim();
  if (resultNomesFiliais.recordset.length > 0) {
    const row = resultNomesFiliais.recordset[0];
    filialNome = row.FILIAL?.toString().trim() || filial;
    filialCod = row.COD_FILIAL?.toString().trim() || filial.trim();
  } else {
    // Tentar por nome
    const req0b = pool.request();
    req0b.input('filial', filial);
    const resultByNome = await req0b.query(`
      SELECT COD_FILIAL, FILIAL
      FROM FILIAIS WITH (NOLOCK)
      WHERE FILIAL = @filial
    `);
    if (resultByNome.recordset.length > 0) {
      const row = resultByNome.recordset[0];
      filialNome = row.FILIAL?.toString().trim() || filial;
      filialCod = row.COD_FILIAL?.toString().trim() || filial.trim();
    }
  }

  const filialEscaped = filialComoNoLinx(filialNome);

  // Gerar próximo romaneio de entrada
  const req1 = pool.request();
  const queryRomaneioEntrada = `
    SELECT TOP 1 ROMANEIO_PRODUTO
    FROM ESTOQUE_PROD_ENT WITH (NOLOCK)
    WHERE ISNUMERIC(ROMANEIO_PRODUTO) = 1
      AND LEN(LTRIM(RTRIM(ROMANEIO_PRODUTO))) = 6
    ORDER BY CAST(ROMANEIO_PRODUTO AS INT) DESC
  `;
  const resultRomaneio = await req1.query(queryRomaneioEntrada);
  let romaneioEntrada = '016042';

  if (resultRomaneio.recordset.length > 0) {
    const romaneioAtual = resultRomaneio.recordset[0].ROMANEIO_PRODUTO?.toString().trim() || '';
    if (romaneioAtual) {
      try {
        const numAtual = parseInt(romaneioAtual);
        romaneioEntrada = `${numAtual + 1}`.padStart(6, '0');
      } catch {
        // Usar padrão
      }
    }
  }

  // Verificar se romaneio já existe
  let tentativas = 0;
  while (tentativas < 10) {
    const reqVerificar = pool.request();
    reqVerificar.input('romaneioEntrada', romaneioEntrada);
    reqVerificar.input('filialNome', filialNome);
    const resultVerificar = await reqVerificar.query(`
      SELECT COUNT(*) as TOTAL
      FROM ESTOQUE_PROD_ENT WITH (NOLOCK)
      WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneioEntrada 
        AND LTRIM(RTRIM(FILIAL)) = @filialNome
    `);

    if (resultVerificar.recordset[0]?.TOTAL === 0) break;

    const numAtual = parseInt(romaneioEntrada);
    romaneioEntrada = `${numAtual + 1}`.padStart(6, '0');
    tentativas++;
  }

  const tipoEntrada = determinarTipoEntrada(tipoRomaneio);
  const cmOperacaoEntrada = '003';

  // Inserir ESTOQUE_PROD_ENT
  // NOTA: TIPO_ROMANEIO omitido — o trigger LXI_ESTOQUE_PROD_ENT verifica ESTOQUE_ROMANEIO_TIPO
  // e 'ENTRADA AVULSA' não existe nessa tabela. Omitir faz UPDATE(TIPO_ROMANEIO)=FALSE no trigger.
  const req3 = pool.request();
  req3.input('romaneioEntrada', romaneioEntrada);
  req3.input('filial', filialEscaped);
  req3.input('emissaoStr', emissaoStr);
  req3.input('dataStr', dataStr);
  req3.input('responsavel', responsavel || ' ');
  req3.input('tipoEntrada', tipoEntrada);
  req3.input('cmOperacaoEntrada', cmOperacaoEntrada);
  if (observacaoEscaped) {
    req3.input('observacao', observacaoEscaped);
    await req3.query(`
      INSERT INTO ESTOQUE_PROD_ENT (
        ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL,
        FILIAL_ORIGEM, ROMANEIO_ORIGEM, DATA_PARA_TRANSFERENCIA,
        DATA_DIGITACAO, SEGUNDA_QUALIDADE, ACERTO_ENTRADA,
        NAO_VALIDAR_ENTRADA, NF_ENTRADA_PROPRIA,
        TIPO_ENTRADA, CM_OPERACAO, OBS
      ) VALUES (
        @romaneioEntrada, @filial, @emissaoStr, @responsavel,
        NULL, NULL, @dataStr,
        GETDATE(), 0, 0, 0, 0, @tipoEntrada, @cmOperacaoEntrada, @observacao
      )
    `);
  } else {
    await req3.query(`
      INSERT INTO ESTOQUE_PROD_ENT (
        ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL,
        FILIAL_ORIGEM, ROMANEIO_ORIGEM, DATA_PARA_TRANSFERENCIA,
        DATA_DIGITACAO, SEGUNDA_QUALIDADE, ACERTO_ENTRADA,
        NAO_VALIDAR_ENTRADA, NF_ENTRADA_PROPRIA,
        TIPO_ENTRADA, CM_OPERACAO
      ) VALUES (
        @romaneioEntrada, @filial, @emissaoStr, @responsavel,
        NULL, NULL, @dataStr,
        GETDATE(), 0, 0, 0, 0, @tipoEntrada, @cmOperacaoEntrada
      )
    `);
  }

  // Inserir ESTOQUE_PROD1_ENT
  // EN_N populado para que o trigger LXI_ESTOQUE_PROD1_ENT atualize ESTOQUE_PRODUTOS automaticamente
  const tamBaseEntrada = await getTamanhoBase(pool, produto);
  const enCol = 'EN_' + tamBaseEntrada;
  const req4 = pool.request();
  req4.input('romaneioEntrada', romaneioEntrada);
  req4.input('produto', produtoEscaped);
  req4.input('filial', filialEscaped);
  req4.input('corProduto', corEscaped && corEscaped.trim() ? corEscaped : '');
  req4.input('quantidade', quantidade);
  await req4.query(`
    INSERT INTO ESTOQUE_PROD1_ENT (
      ROMANEIO_PRODUTO, PRODUTO, FILIAL, COR_PRODUTO, QTDE, ${enCol}, CUSTO1, VALOR
    )
    SELECT
      @romaneioEntrada, @produto, @filial, @corProduto, @quantidade, @quantidade,
      c.CUSTO1, CAST(ROUND(@quantidade * c.CUSTO1, 2) AS NUMERIC(14, 2))
    FROM (SELECT ${montarCustoEntradaSql()} AS CUSTO1) c
  `);

  // Inserir LOJA_ENTRADAS
  // NOTA: LOJA_ENTRADAS não tem a coluna INDICA_DEVOLUCAO (diferente de LOJA_SAIDAS)
  // NUMERO_NF_TRANSFERENCIA não pode ser NULL, usar string vazia ''
  const req5 = pool.request();
  req5.input('romaneioEntrada', romaneioEntrada);
  req5.input('filial', filialEscaped);
  req5.input('emissaoStr', emissaoStr);
  req5.input('dataStr', dataStr);
  req5.input('responsavel', responsavel || ' ');
  req5.input('quantidade', quantidade);
  // Marca como conferida no mesmo batch — ver montarUpdateEntradaConferida().
  const marcarConferida = montarUpdateEntradaConferida();
  if (observacaoEscaped) {
    req5.input('observacao', observacaoEscaped);
    await req5.query(`
      INSERT INTO LOJA_ENTRADAS (
        ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL,
        FILIAL_ORIGEM, ROMANEIO_NF_SAIDA, NUMERO_NF_TRANSFERENCIA,
        QTDE_TOTAL, VALOR_TOTAL, FATOR_PRECO,
        DATA_PARA_TRANSFERENCIA, ENTRADA_ENCERRADA, ENTRADA_CANCELADA, OBS
      ) VALUES (
        @romaneioEntrada, @filial, @emissaoStr, @responsavel,
        NULL, NULL, '', @quantidade, ${montarValorTotalEntradaSql()}, 0, @dataStr, 1, 0, @observacao
      )
      ${marcarConferida}
    `);
  } else {
    await req5.query(`
      INSERT INTO LOJA_ENTRADAS (
        ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL,
        FILIAL_ORIGEM, ROMANEIO_NF_SAIDA, NUMERO_NF_TRANSFERENCIA,
        QTDE_TOTAL, VALOR_TOTAL, FATOR_PRECO,
        DATA_PARA_TRANSFERENCIA, ENTRADA_ENCERRADA, ENTRADA_CANCELADA
      ) VALUES (
        @romaneioEntrada, @filial, @emissaoStr, @responsavel,
        NULL, NULL, '', @quantidade, ${montarValorTotalEntradaSql()}, 0, @dataStr, 1, 0
      )
      ${marcarConferida}
    `);
  }

  // ESTOQUE_PRODUTOS atualizado automaticamente pelo trigger LXI_ESTOQUE_PROD1_ENT via EN_N

  // Atualizar SEQUENCIAIS para entrada (igual ao que fazemos para saída)
  try {
    const reqSeq = pool.request();
    reqSeq.input('romaneioEntrada', romaneioEntrada);
    await reqSeq.query(`UPDATE SEQUENCIAIS SET SEQUENCIA = @romaneioEntrada WHERE TABELA_COLUNA = 'ESTOQUE_PROD_ENT.ROMANEIO_PRODUTO'`);
  } catch (seqError) {
    // Se não existir a coluna ou tabela, não é crítico
    console.warn('Aviso: Não foi possível atualizar SEQUENCIAIS para entrada:', seqError.message);
  }

  return {
    success: true,
    romaneio: romaneioEntrada,
    message: `Entrada executada com sucesso! Romaneio: ${romaneioEntrada}`,
  };
}

/**
 * Executa uma saída em lote — vários itens em um único romaneio
 * @param {object} pool
 * @param {{ itens: Array<{produto:string,corProduto:string|null,quantidade:number}>, filial:string, tipoRomaneio?:string, responsavel?:string, observacao?:string|null }} params
 */
async function executeSaidaLoteCore(pool, params) {
  const {
    itens,
    filial,
    tipoRomaneio = 'TRANSFERENCIA',
    responsavel = 'LOGISTICA',
    observacao = null,
  } = params;

  if (!itens || itens.length === 0) throw new Error('Nenhum item para saída em lote');

  const observacaoEscaped = observacao ? observacao.replace(/'/g, "''") : null;
  const { documentDate: emissaoStr, now: dataStr } = await getDbDateStrings(pool);

  // Buscar nome da filial (uma vez)
  const req0 = pool.request();
  req0.input('filial', filial);
  const resultNomesFiliais = await req0.query(`
    SELECT COD_FILIAL, FILIAL
    FROM FILIAIS WITH (NOLOCK)
    WHERE COD_FILIAL = @filial
  `);

  let filialNome = filial;
  if (resultNomesFiliais.recordset.length > 0) {
    filialNome = resultNomesFiliais.recordset[0].FILIAL?.toString().trim() || filial;
  } else {
    const req0b = pool.request();
    req0b.input('filial', filial);
    const resultByNome = await req0b.query(`
      SELECT COD_FILIAL, FILIAL FROM FILIAIS WITH (NOLOCK) WHERE FILIAL = @filial
    `);
    if (resultByNome.recordset.length > 0) {
      filialNome = resultByNome.recordset[0].FILIAL?.toString().trim() || filial;
    }
  }

  const filialEscaped = filialComoNoLinx(filialNome);

  /**
   * O DESTINO DESTA TELA E ROTULO DA DASHBOARD - NAO E TRANSITO DO ERP.
   *
   * A saida daqui e avulsa: nasce com CM_OPERACAO '011' e sem ROMANEIO_DESTINO,
   * ou seja, sem o par saida/entrada que o Linx exige numa transferencia real.
   * Gravar FILIAL_DESTINO nesse cenario faz o ERP tratar o romaneio como
   * transferencia, e ele SOME da tela 120003SPK (Saida de Produto Acabado do
   * Estoque) - foi o que tirou da listagem os romaneios de setembro/2026.
   *
   * Por isso a coluna vai NULL, igual ja fazem a saida de item unico (acima) e
   * `lib/transfer-executor.js` quando CM_OPERACAO e '011'. O destino nao se
   * perde: a rota grava em `destino-romaneio-store` (Neon), que e de onde as
   * telas de Romaneios e Controle de Transferencias leem.
   */
  const filialDestinoValor = null;

  // Gerar próximo romaneio de saída — atômico via SEQUENCIAIS (evita duplicatas em requisições concorrentes)
  // OUTPUT INTO @var contorna a restrição de triggers habilitados na tabela SEQUENCIAIS
  const reqSeqSaida = pool.request();
  const resultSeqSaida = await reqSeqSaida.query(`
    DECLARE @outSaida TABLE (ROMANEIO_NOVO VARCHAR(10))
    IF NOT EXISTS (SELECT 1 FROM SEQUENCIAIS WHERE TABELA_COLUNA = 'ESTOQUE_PROD_SAI.ROMANEIO_PRODUTO')
    BEGIN
      DECLARE @baseSaida VARCHAR(10) = '016042'
      SELECT TOP 1 @baseSaida = LTRIM(RTRIM(ROMANEIO_PRODUTO))
      FROM ESTOQUE_PROD_SAI WITH (NOLOCK)
      WHERE ISNUMERIC(ROMANEIO_PRODUTO) = 1 AND LEN(LTRIM(RTRIM(ROMANEIO_PRODUTO))) = 6
      ORDER BY CAST(ROMANEIO_PRODUTO AS INT) DESC
      INSERT INTO SEQUENCIAIS (TABELA_COLUNA, SEQUENCIA)
      VALUES ('ESTOQUE_PROD_SAI.ROMANEIO_PRODUTO', ISNULL(@baseSaida, '016042'))
    END
    UPDATE SEQUENCIAIS
    SET SEQUENCIA = RIGHT('000000' + CAST(CAST(SEQUENCIA AS INT) + 1 AS VARCHAR(10)), 6)
    OUTPUT INSERTED.SEQUENCIA INTO @outSaida(ROMANEIO_NOVO)
    WHERE TABELA_COLUNA = 'ESTOQUE_PROD_SAI.ROMANEIO_PRODUTO'
    SELECT ROMANEIO_NOVO FROM @outSaida
  `);
  const romaneioSaida = resultSeqSaida.recordset[0]?.ROMANEIO_NOVO?.toString().trim();
  if (!romaneioSaida) throw new Error('Falha ao gerar número de romaneio de saída. Verifique a tabela SEQUENCIAIS.');

  // Calcular totais
  const qtdeTotal = itens.reduce((s, it) => s + it.quantidade, 0);

  // Inserir cabeçalho ESTOQUE_PROD_SAI (uma vez)
  const req3 = pool.request();
  req3.input('romaneioSaida', romaneioSaida);
  req3.input('filial', filialEscaped);
  req3.input('emissaoStr', emissaoStr);
  req3.input('dataStr', dataStr);
  req3.input('responsavel', responsavel || ' ');
  req3.input('tipoRomaneio', tipoRomaneio);
  req3.input('cmOperacao', '011');
  req3.input('filialDestinoValor', filialDestinoValor);
  if (observacaoEscaped) {
    req3.input('observacao', observacaoEscaped);
    await req3.query(`
      INSERT INTO ESTOQUE_PROD_SAI (
        ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL,
        FILIAL_DESTINO, ROMANEIO_DESTINO, DATA_PARA_TRANSFERENCIA,
        DATA_DIGITACAO, SEGUNDA_QUALIDADE, NAO_VALIDAR_ENTRADA, MOV_INTERNA,
        TIPO_ROMANEIO, CM_OPERACAO, OBS
      ) VALUES (
        @romaneioSaida, @filial, @emissaoStr, @responsavel,
        @filialDestinoValor, NULL, @dataStr,
        GETDATE(), 0, 0, 0, @tipoRomaneio, @cmOperacao, @observacao
      )
    `);
  } else {
    await req3.query(`
      INSERT INTO ESTOQUE_PROD_SAI (
        ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL,
        FILIAL_DESTINO, ROMANEIO_DESTINO, DATA_PARA_TRANSFERENCIA,
        DATA_DIGITACAO, SEGUNDA_QUALIDADE, NAO_VALIDAR_ENTRADA, MOV_INTERNA,
        TIPO_ROMANEIO, CM_OPERACAO
      ) VALUES (
        @romaneioSaida, @filial, @emissaoStr, @responsavel,
        @filialDestinoValor, NULL, @dataStr,
        GETDATE(), 0, 0, 0, @tipoRomaneio, @cmOperacao
      )
    `);
  }

  // TUDO OU NADA também via proxy (sem transação): se um item for recusado
  // (trigger do Linx: saldo, trava de ajuste…), desfaz os itens já gravados e o
  // cabeçalho. Antes ficava romaneio pela metade (033717: 27 de 51 itens) ou
  // vazio (033718/033719/033726) — 15/10/2026.
  try {
    // Inserir itens em ESTOQUE_PROD1_SAI (uma linha por produto×cor, cada tamanho na
    // sua coluna SA_n). O trigger LXI_ESTOQUE_PROD1_SAI baixa ESTOQUE e ESn pela grade.
    for (const item of await agruparItensPorTamanho(pool, itens)) {
      const produtoEscaped = item.produto.replace(/'/g, "''");
      const corEscaped = item.corProduto ? item.corProduto.replace(/'/g, "''") : null;
      const grade = colunasGrade('SA_', item.porTamanho);
      const req4 = pool.request();
      req4.input('filial', filialEscaped);
      req4.input('romaneioSaida', romaneioSaida);
      req4.input('produto', produtoEscaped);
      req4.input('corProduto', corEscaped && corEscaped.trim() ? corEscaped : null);
      req4.input('quantidade', item.quantidade);
      await req4.query(`
        INSERT INTO ESTOQUE_PROD1_SAI (
          FILIAL, ROMANEIO_PRODUTO, PRODUTO, COR_PRODUTO, QTDE, DESCONTO_ITEM, ${grade.colunas}
        ) VALUES (@filial, @romaneioSaida, @produto, @corProduto, @quantidade, 0, ${grade.valores})
      `);
    }

    // Inserir cabeçalho LOJA_SAIDAS (uma vez, com qtde total)
    const req5 = pool.request();
    req5.input('romaneioSaida', romaneioSaida);
    req5.input('filial', filialEscaped);
    req5.input('emissaoStr', emissaoStr);
    req5.input('dataStr', dataStr);
    req5.input('responsavel', responsavel || ' ');
    req5.input('qtdeTotal', qtdeTotal);
    req5.input('filialDestinoValor', filialDestinoValor);
    if (observacaoEscaped) {
      req5.input('observacao', observacaoEscaped);
      await req5.query(`
        INSERT INTO LOJA_SAIDAS (
          ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL, TIPO_ENTRADA_SAIDA,
          FILIAL_DESTINO, NUMERO_NF_TRANSFERENCIA,
          INDICA_DEVOLUCAO, QTDE_TOTAL, VALOR_TOTAL, FATOR_PRECO,
          DATA_PARA_TRANSFERENCIA, SAIDA_ENCERRADA, SAIDA_CANCELADA, OBS
        ) VALUES (
          @romaneioSaida, @filial, @emissaoStr, @responsavel, 'S ',
          @filialDestinoValor, '', 0, @qtdeTotal, 0, 0, @dataStr, 1, 0, @observacao
        )
      `);
    } else {
      await req5.query(`
        INSERT INTO LOJA_SAIDAS (
          ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL, TIPO_ENTRADA_SAIDA,
          FILIAL_DESTINO, NUMERO_NF_TRANSFERENCIA,
          INDICA_DEVOLUCAO, QTDE_TOTAL, VALOR_TOTAL, FATOR_PRECO,
          DATA_PARA_TRANSFERENCIA, SAIDA_ENCERRADA, SAIDA_CANCELADA
        ) VALUES (
          @romaneioSaida, @filial, @emissaoStr, @responsavel, 'S ',
          @filialDestinoValor, '', 0, @qtdeTotal, 0, 0, @dataStr, 1, 0
        )
      `);
    }

  } catch (error) {
    await desfazerRomaneioIncompleto(pool, 'saida', romaneioSaida, filialEscaped);
    throw traduzirErroLinx(error, 'Nada foi gravado — a saída foi recusada pelo Linx');
  }

  return {
    success: true,
    romaneio: romaneioSaida,
    message: `Saída em lote executada com sucesso! Romaneio: ${romaneioSaida}`,
  };
}

/**
 * Executa uma entrada em lote — vários itens em um único romaneio
 * @param {object} pool
 * @param {{ itens: Array<{produto:string,corProduto:string|null,quantidade:number}>, filial:string, tipoRomaneio?:string, responsavel?:string, observacao?:string|null, gravarTipoRomaneio?:boolean }} params
 */
async function executeEntradaLoteCore(pool, params) {
  const {
    itens,
    filial,
    tipoRomaneio = 'ENTRADA AVULSA',
    responsavel = 'LOGISTICA',
    observacao = null,
    gravarTipoRomaneio = false,
  } = params;

  if (!itens || itens.length === 0) throw new Error('Nenhum item para entrada em lote');

  const observacaoEscaped = observacao ? observacao.replace(/'/g, "''") : null;
  const { documentDate: emissaoStr, now: dataStr } = await getDbDateStrings(pool);

  // Buscar nome da filial (uma vez)
  const req0 = pool.request();
  req0.input('filial', filial);
  const resultNomesFiliais = await req0.query(`
    SELECT COD_FILIAL, FILIAL FROM FILIAIS WITH (NOLOCK) WHERE COD_FILIAL = @filial
  `);

  let filialNome = filial;
  if (resultNomesFiliais.recordset.length > 0) {
    filialNome = resultNomesFiliais.recordset[0].FILIAL?.toString().trim() || filial;
  } else {
    const req0b = pool.request();
    req0b.input('filial', filial);
    const resultByNome = await req0b.query(`
      SELECT COD_FILIAL, FILIAL FROM FILIAIS WITH (NOLOCK) WHERE FILIAL = @filial
    `);
    if (resultByNome.recordset.length > 0) {
      filialNome = resultByNome.recordset[0].FILIAL?.toString().trim() || filial;
    }
  }

  const filialEscaped = filialComoNoLinx(filialNome);

  // Gerar próximo romaneio de entrada — atômico via SEQUENCIAIS (evita duplicatas em requisições concorrentes)
  // OUTPUT INTO @var contorna a restrição de triggers habilitados na tabela SEQUENCIAIS
  const reqSeqEnt = pool.request();
  const resultSeqEnt = await reqSeqEnt.query(`
    DECLARE @outEnt TABLE (ROMANEIO_NOVO VARCHAR(10))
    IF NOT EXISTS (SELECT 1 FROM SEQUENCIAIS WHERE TABELA_COLUNA = 'ESTOQUE_PROD_ENT.ROMANEIO_PRODUTO')
    BEGIN
      DECLARE @baseEnt VARCHAR(10) = '016042'
      SELECT TOP 1 @baseEnt = LTRIM(RTRIM(ROMANEIO_PRODUTO))
      FROM ESTOQUE_PROD_ENT WITH (NOLOCK)
      WHERE ISNUMERIC(ROMANEIO_PRODUTO) = 1 AND LEN(LTRIM(RTRIM(ROMANEIO_PRODUTO))) = 6
      ORDER BY CAST(ROMANEIO_PRODUTO AS INT) DESC
      INSERT INTO SEQUENCIAIS (TABELA_COLUNA, SEQUENCIA)
      VALUES ('ESTOQUE_PROD_ENT.ROMANEIO_PRODUTO', ISNULL(@baseEnt, '016042'))
    END
    UPDATE SEQUENCIAIS
    SET SEQUENCIA = RIGHT('000000' + CAST(CAST(SEQUENCIA AS INT) + 1 AS VARCHAR(10)), 6)
    OUTPUT INSERTED.SEQUENCIA INTO @outEnt(ROMANEIO_NOVO)
    WHERE TABELA_COLUNA = 'ESTOQUE_PROD_ENT.ROMANEIO_PRODUTO'
    SELECT ROMANEIO_NOVO FROM @outEnt
  `);
  const romaneioEntrada = resultSeqEnt.recordset[0]?.ROMANEIO_NOVO?.toString().trim();
  if (!romaneioEntrada) throw new Error('Falha ao gerar número de romaneio de entrada. Verifique a tabela SEQUENCIAIS.');

  // Calcular totais
  const qtdeTotal = itens.reduce((s, it) => s + it.quantidade, 0);
  const tipoEntrada = determinarTipoEntrada(tipoRomaneio);
  const cmOperacaoEntrada = '003';

  // Inserir cabeçalho ESTOQUE_PROD_ENT (uma vez)
  // NOTA: por padrão TIPO_ROMANEIO é omitido do INSERT propositalmente.
  // O trigger LXI_ESTOQUE_PROD_ENT é um RESTRICT tipo FK: quando TIPO_ROMANEIO é gravado
  // e não-nulo, exige linha correspondente em ESTOQUE_ROMANEIO_TIPO. 'ENTRADA AVULSA' não
  // existe nessa tabela, então omitir a coluna faz UPDATE(TIPO_ROMANEIO)=FALSE e a
  // verificação nem roda. O campo fica NULL (2581+ registros existentes já são NULL).
  //
  // `gravarTipoRomaneio: true` grava o tipo — use SOMENTE com um tipo que EXISTE no
  // cadastro (ex.: 'VM'), senão o trigger aborta a operação. É o que permite a entrada
  // nascer identificada pelo tipo, em vez de anônima.
  const colTipoRomaneio = gravarTipoRomaneio ? 'TIPO_ROMANEIO, ' : '';
  const valTipoRomaneio = gravarTipoRomaneio ? '@tipoRomaneio, ' : '';
  const req3 = pool.request();
  req3.input('romaneioEntrada', romaneioEntrada);
  req3.input('filial', filialEscaped);
  req3.input('emissaoStr', emissaoStr);
  req3.input('dataStr', dataStr);
  req3.input('responsavel', responsavel || ' ');
  req3.input('tipoEntrada', tipoEntrada);
  req3.input('cmOperacaoEntrada', cmOperacaoEntrada);
  if (gravarTipoRomaneio) req3.input('tipoRomaneio', tipoRomaneio);
  if (observacaoEscaped) {
    req3.input('observacao', observacaoEscaped);
    await req3.query(`
      INSERT INTO ESTOQUE_PROD_ENT (
        ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL,
        FILIAL_ORIGEM, ROMANEIO_ORIGEM, DATA_PARA_TRANSFERENCIA,
        DATA_DIGITACAO, SEGUNDA_QUALIDADE, ACERTO_ENTRADA,
        NAO_VALIDAR_ENTRADA, NF_ENTRADA_PROPRIA,
        ${colTipoRomaneio}TIPO_ENTRADA, CM_OPERACAO, OBS
      ) VALUES (
        @romaneioEntrada, @filial, @emissaoStr, @responsavel,
        NULL, NULL, @dataStr,
        GETDATE(), 0, 0, 0, 0, ${valTipoRomaneio}@tipoEntrada, @cmOperacaoEntrada, @observacao
      )
    `);
  } else {
    await req3.query(`
      INSERT INTO ESTOQUE_PROD_ENT (
        ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL,
        FILIAL_ORIGEM, ROMANEIO_ORIGEM, DATA_PARA_TRANSFERENCIA,
        DATA_DIGITACAO, SEGUNDA_QUALIDADE, ACERTO_ENTRADA,
        NAO_VALIDAR_ENTRADA, NF_ENTRADA_PROPRIA,
        ${colTipoRomaneio}TIPO_ENTRADA, CM_OPERACAO
      ) VALUES (
        @romaneioEntrada, @filial, @emissaoStr, @responsavel,
        NULL, NULL, @dataStr,
        GETDATE(), 0, 0, 0, 0, ${valTipoRomaneio}@tipoEntrada, @cmOperacaoEntrada
      )
    `);
  }

  // TUDO OU NADA também via proxy (sem transação): se um item for recusado
  // (trigger do Linx: saldo, trava de ajuste…), desfaz os itens já gravados e o
  // cabeçalho. Antes ficava romaneio pela metade (033717: 27 de 51 itens) ou
  // vazio (033718/033719/033726) — 15/10/2026.
  try {
    // Inserir itens em ESTOQUE_PROD1_ENT (uma linha por produto×cor, cada tamanho na
    // sua coluna EN_n). O trigger LXI_ESTOQUE_PROD1_ENT soma ESTOQUE e ESn pela grade.
    for (const item of await agruparItensPorTamanho(pool, itens)) {
      const produtoEscaped = item.produto.replace(/'/g, "''");
      const corEscaped = item.corProduto ? item.corProduto.replace(/'/g, "''") : null;
      const grade = colunasGrade('EN_', item.porTamanho);
      const req4 = pool.request();
      req4.input('romaneioEntrada', romaneioEntrada);
      req4.input('produto', produtoEscaped);
      req4.input('filial', filialEscaped);
      req4.input('corProduto', corEscaped && corEscaped.trim() ? corEscaped : '');
      req4.input('quantidade', item.quantidade);
      await req4.query(`
        INSERT INTO ESTOQUE_PROD1_ENT (
          ROMANEIO_PRODUTO, PRODUTO, FILIAL, COR_PRODUTO, QTDE, ${grade.colunas}, CUSTO1, VALOR
        )
        SELECT
          @romaneioEntrada, @produto, @filial, @corProduto, @quantidade, ${grade.valores},
          c.CUSTO1, CAST(ROUND(@quantidade * c.CUSTO1, 2) AS NUMERIC(14, 2))
        FROM (SELECT ${montarCustoEntradaSql()} AS CUSTO1) c
      `);
    }

    // Inserir cabeçalho LOJA_ENTRADAS (uma vez, com qtde total)
    // No mesmo batch, já marca a entrada como CONFERIDA (entrada direta da filial,
    // sem origem). Isso evita o "trânsito fake" do Linx: uma entrada direta nasce
    // já conferida (STATUS_TRANSITO=4, ENTRADA_CONFERIDA=1) — exatamente o estado
    // natural das demais entradas diretas do Linx. O UPDATE dispara o trigger
    // LXU_LOJA_ENTRADAS, que preenche DATA_ENTRADA_CONFERIDA sozinho.
    // A guarda (FILIAL_ORIGEM vazio / sem LOJA_ENTRADAS_PRODUTO) garante que
    // transferências faturadas pela matriz (que devem seguir trânsito) nunca são tocadas.
    const req5 = pool.request();
    req5.input('romaneioEntrada', romaneioEntrada);
    req5.input('filial', filialEscaped);
    req5.input('emissaoStr', emissaoStr);
    req5.input('dataStr', dataStr);
    req5.input('responsavel', responsavel || ' ');
    req5.input('qtdeTotal', qtdeTotal);
    const marcarConferida = montarUpdateEntradaConferida();
    if (observacaoEscaped) {
      req5.input('observacao', observacaoEscaped);
      await req5.query(`
        INSERT INTO LOJA_ENTRADAS (
          ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL,
          FILIAL_ORIGEM, ROMANEIO_NF_SAIDA, NUMERO_NF_TRANSFERENCIA,
          QTDE_TOTAL, VALOR_TOTAL, FATOR_PRECO,
          DATA_PARA_TRANSFERENCIA, ENTRADA_ENCERRADA, ENTRADA_CANCELADA, OBS
        ) VALUES (
          @romaneioEntrada, @filial, @emissaoStr, @responsavel,
          NULL, NULL, '', @qtdeTotal, ${montarValorTotalEntradaSql()}, 0, @dataStr, 1, 0, @observacao
        )
        ${marcarConferida}
      `);
    } else {
      await req5.query(`
        INSERT INTO LOJA_ENTRADAS (
          ROMANEIO_PRODUTO, FILIAL, EMISSAO, RESPONSAVEL,
          FILIAL_ORIGEM, ROMANEIO_NF_SAIDA, NUMERO_NF_TRANSFERENCIA,
          QTDE_TOTAL, VALOR_TOTAL, FATOR_PRECO,
          DATA_PARA_TRANSFERENCIA, ENTRADA_ENCERRADA, ENTRADA_CANCELADA
        ) VALUES (
          @romaneioEntrada, @filial, @emissaoStr, @responsavel,
          NULL, NULL, '', @qtdeTotal, ${montarValorTotalEntradaSql()}, 0, @dataStr, 1, 0
        )
        ${marcarConferida}
      `);
    }

  } catch (error) {
    await desfazerRomaneioIncompleto(pool, 'entrada', romaneioEntrada, filialEscaped);
    throw traduzirErroLinx(error, 'Nada foi gravado — a entrada foi recusada pelo Linx');
  }

  return {
    success: true,
    romaneio: romaneioEntrada,
    message: `Entrada em lote executada com sucesso! Romaneio: ${romaneioEntrada}`,
  };
}

/**
 * Resolve o nome da filial como está gravado em FILIAIS (aceita COD_FILIAL ou o
 * próprio nome). As tabelas de romaneio guardam o NOME, não o código.
 */
async function resolverNomeFilial(pool, filial) {
  const bruto = (filial || '').trim();
  if (!bruto) return bruto;

  const req = pool.request();
  req.input('filial', bruto);
  const result = await req.query(`
    SELECT TOP 1 LTRIM(RTRIM(FILIAL)) AS FILIAL
    FROM FILIAIS WITH (NOLOCK)
    WHERE LTRIM(RTRIM(COD_FILIAL)) = @filial OR LTRIM(RTRIM(FILIAL)) = @filial
  `);
  return result.recordset[0]?.FILIAL?.toString().trim() || bruto;
}

/**
 * TRAVA DO LINX — não se mexe em movimento de estoque anterior ao ajuste ou ao
 * fechamento.
 *
 * Os triggers LXI/LXU/LXD de ESTOQUE_PROD1_ENT e ESTOQUE_PROD1_SAI recusam
 * qualquer inclusão/alteração de item quando:
 *
 *  1. a EMISSAO do romaneio é <= CM_DATA_FECHAMENTO.DATA_SALDO_PA da filial
 *     (estoque fechado até aquela data), ou
 *  2. a EMISSAO do romaneio é < ESTOQUE_PRODUTOS.DATA_AJUSTE do item
 *     (aquele produto × cor × filial foi inventariado depois do romaneio).
 *
 * Quando isso acontece o trigger dá `raiserror` + `rollback transaction`, e o
 * que chega no driver é "The transaction ended in the trigger. The batch has
 * been aborted." — mensagem que não diz nada a quem está bipando peça. Pior:
 * via proxy o erro ainda passava pelo tradutor de rede e virava "o servidor
 * proxy não respondeu", mandando investigar o proxy no lugar do romaneio.
 *
 * Por isso a checagem é feita ANTES de escrever, com exatamente a mesma
 * condição do trigger, e o motivo volta em português. Foi o caso do romaneio
 * 028674 (NERD, emissão 05/01/2026): o inventário de 03/09/2026 fechou a porta
 * para 532 dos 617 itens dele.
 *
 * @param tipo  'entrada' → ESTOQUE_PROD_ENT/ESTOQUE_PROD1_ENT
 *              'saida'   → ESTOQUE_PROD_SAI/ESTOQUE_PROD1_SAI
 * @param itens lista `{ produto, corProduto }` a acrescentar. `null` verifica os
 *              itens que JÁ estão no romaneio (usado pela tela, antes de bipar).
 */
async function verificarTravaMovimento(pool, { tipo, romaneio, filial, itens = null }) {
  const romaneioTrim = (romaneio || '').trim();
  const filialTrim = (filial || '').trim();
  if (!romaneioTrim || !filialTrim) {
    return { emissao: null, fechamento: null, travados: [], itensVerificados: 0 };
  }

  const tabelaCab = tipo === 'saida' ? 'ESTOQUE_PROD_SAI' : 'ESTOQUE_PROD_ENT';
  const tabelaItens = tipo === 'saida' ? 'ESTOQUE_PROD1_SAI' : 'ESTOQUE_PROD1_ENT';

  // Origem dos pares produto × cor a checar: a lista que veio da tela ou os
  // itens do próprio romaneio.
  let fonteItens;
  if (itens === null) {
    fonteItens = `
        SELECT LTRIM(RTRIM(i.PRODUTO)) AS PRODUTO,
               ISNULL(LTRIM(RTRIM(CAST(i.COR_PRODUTO AS VARCHAR(20)))), '') AS COR
          FROM ${tabelaItens} i WITH (NOLOCK)
         WHERE LTRIM(RTRIM(i.ROMANEIO_PRODUTO)) = @romaneio
           AND LTRIM(RTRIM(i.FILIAL)) = @filial`;
  } else {
    const pares = itens
      .map((item) => {
        const produto = (item.produto || '').toString().trim().replace(/'/g, "''");
        const cor = (item.corProduto ?? item.cor ?? '').toString().trim().replace(/'/g, "''");
        return produto ? `('${produto}','${cor}')` : null;
      })
      .filter(Boolean);
    if (pares.length === 0) {
      return { emissao: null, fechamento: null, travados: [], itensVerificados: 0 };
    }
    // Literais (não parâmetros) porque é uma lista de tamanho variável; os
    // valores vêm do cadastro/da lista da tela e as aspas são escapadas.
    fonteItens = `SELECT PRODUTO, COR FROM (VALUES ${pares.join(',')}) v(PRODUTO, COR)`;
  }

  const req = pool.request();
  req.input('romaneio', romaneioTrim);
  req.input('filial', filialTrim);
  // Uma consulta só: o proxy devolve apenas o primeiro recordset, então
  // fechamento e itens travados voltam na mesma lista, separados por TIPO.
  const result = await req.query(`
    ;WITH cab AS (
      SELECT TOP 1 c.EMISSAO, c.FILIAL
        FROM ${tabelaCab} c WITH (NOLOCK)
       WHERE LTRIM(RTRIM(c.ROMANEIO_PRODUTO)) = @romaneio
         AND LTRIM(RTRIM(c.FILIAL)) = @filial
    ), itens AS (${fonteItens})
    SELECT
      'EMISSAO' AS TIPO, '' AS PRODUTO, '' AS COR,
      (SELECT CONVERT(VARCHAR(10), MIN(cab.EMISSAO), 103) FROM cab) AS DATA
    UNION ALL
    SELECT
      'FECHAMENTO', '', '',
      (SELECT CONVERT(VARCHAR(10), MAX(f.DATA_SALDO_PA), 103)
         FROM cab
         JOIN CM_DATA_FECHAMENTO f WITH (NOLOCK)
           ON LTRIM(RTRIM(f.FILIAL)) = LTRIM(RTRIM(cab.FILIAL))
        WHERE cab.EMISSAO <= f.DATA_SALDO_PA)
    UNION ALL
    SELECT
      'AJUSTE', itens.PRODUTO, itens.COR,
      CONVERT(VARCHAR(10), MAX(es.DATA_AJUSTE), 103)
      FROM itens
      CROSS JOIN cab
      JOIN ESTOQUE_PRODUTOS es WITH (NOLOCK)
        ON LTRIM(RTRIM(es.FILIAL)) = LTRIM(RTRIM(cab.FILIAL))
       AND LTRIM(RTRIM(es.PRODUTO)) = itens.PRODUTO
       AND (
         ISNULL(LTRIM(RTRIM(CAST(es.COR_PRODUTO AS VARCHAR(20)))), '') = itens.COR
         OR (TRY_CONVERT(INT, es.COR_PRODUTO) = TRY_CONVERT(INT, itens.COR) AND NOT EXISTS (SELECT 1 FROM PRODUTO_CORES cz1 WITH (NOLOCK) JOIN PRODUTO_CORES cz2 WITH (NOLOCK) ON cz2.PRODUTO = cz1.PRODUTO WHERE cz1.PRODUTO = es.PRODUTO AND cz1.COR_PRODUTO = es.COR_PRODUTO AND cz2.COR_PRODUTO = itens.COR))
       )
     WHERE cab.EMISSAO < es.DATA_AJUSTE
     GROUP BY itens.PRODUTO, itens.COR
  `);

  const linhas = result.recordset || [];
  const valor = (t) => linhas.find((l) => l.TIPO === t)?.DATA?.toString().trim() || null;
  const travados = linhas
    .filter((l) => l.TIPO === 'AJUSTE' && l.DATA)
    .map((l) => ({
      produto: (l.PRODUTO ?? '').toString().trim(),
      cor: (l.COR ?? '').toString().trim(),
      data: (l.DATA ?? '').toString().trim(),
    }));

  return {
    emissao: valor('EMISSAO'),
    fechamento: valor('FECHAMENTO'),
    travados,
    itensVerificados: itens === null ? linhas.filter((l) => l.TIPO === 'AJUSTE').length : itens.length,
  };
}

/**
 * Mensagem pronta para a tela quando a trava acima barra a operação — ou `null`
 * quando o romaneio aceita os itens.
 */
function motivoTravaMovimento(trava, romaneio) {
  if (!trava) return null;
  if (trava.fechamento) {
    return `Romaneio ${romaneio} é de ${trava.emissao || 'data anterior'} e o estoque desta filial está fechado até ${trava.fechamento} — o Linx não aceita mais lançar itens nele.`;
  }
  if (trava.travados.length > 0) {
    const amostra = trava.travados
      .slice(0, 3)
      .map((t) => `${t.produto}${t.cor ? ` cor ${t.cor}` : ''} (ajuste em ${t.data})`)
      .join(', ');
    const resto = trava.travados.length > 3 ? ` e outros ${trava.travados.length - 3}` : '';
    return `O estoque foi ajustado/inventariado depois da emissão deste romaneio (${trava.emissao || 's/ data'}): ${amostra}${resto}. O Linx bloqueia movimento anterior ao ajuste — lance esses itens em um romaneio novo.`;
  }
  return null;
}

/**
 * Aviso para a tela ANTES de bipar: os itens que já estão no romaneio caíram
 * atrás de um ajuste de inventário.
 *
 * Não bloqueia porque a trava do Linx é por produto × cor — um item que não
 * entrou no inventário ainda passa. Mas quando quase todo o romaneio está
 * travado (foi o caso do 028674: 532 de 617), o operador precisa saber disso
 * antes de bipar 600 peças para depois a gravação ser recusada.
 */
function avisoTravaMovimento(trava) {
  if (!trava || trava.travados.length === 0) return null;
  const ultimo = trava.travados
    .map((t) => t.data)
    .sort()
    .pop();
  return `${trava.travados.length} de ${trava.itensVerificados} produto(s) deste romaneio (emissão ${trava.emissao || 's/ data'}) foram ajustados/inventariados depois — o último em ${ultimo}. O Linx recusa acrescentar item anterior ao ajuste: só passam produtos que não entraram no inventário.`;
}

/**
 * Tipos das colunas de chave dos itens de romaneio, para o UPDATE cair em
 * SEEK na PK em vez de varrer a tabela.
 *
 * Por que isso importa: o proxy manda todo parâmetro string como NVARCHAR e o
 * banco é SQL_Latin1_General_CP1_CI_AS — comparar coluna CHAR com parâmetro
 * NVARCHAR nessa collation impede o seek. Somado ao `LTRIM(RTRIM(col)) = @p`
 * que estava no WHERE, o UPDATE varria as ~356 mil linhas de
 * ESTOQUE_PROD1_ENT pegando lock em cada uma — bastava o Linx estar com
 * qualquer linha da tabela travada para a gravação esperar sem limite (e o
 * pedido morrer no timeout de 5 min do proxy). Copiando o parâmetro para uma
 * variável local do tipo exato da coluna, o plano volta a ser um seek de 1 linha.
 */
function montarChaveItemTipada() {
  return `DECLARE @kRomaneio CHAR(8) = @keyRomaneio,
            @kFilial VARCHAR(25) = @keyFilial,
            @kProduto CHAR(12) = @keyProduto,
            @kCor CHAR(10) = @keyCor;`;
}

const MATCH_CHAVE_ITEM = `
      ROMANEIO_PRODUTO = @kRomaneio
      AND FILIAL = @kFilial
      AND PRODUTO = @kProduto
      AND COR_PRODUTO = @kCor`;

/**
 * Acha a linha do item no romaneio (se já existir) e o TAMANHO_BASE do produto
 * em uma única ida ao banco.
 *
 * A busca continua tolerante como no resto do arquivo (cor '06' vs '6', filial
 * com padding), mas o que volta são os valores EXATOS gravados na chave — é com
 * eles que o UPDATE endereça a linha, sem `LTRIM` no WHERE.
 */
async function localizarItemDoRomaneio(pool, { tabela, romaneio, filialGrav, produto, cor }) {
  const req = pool.request();
  req.input('romaneio', romaneio);
  req.input('filial', filialGrav);
  req.input('produto', produto);
  req.input('cor', cor);
  const result = await req.query(`
    SELECT TOP 1
      ISNULL((SELECT TOP 1 ISNULL(p.TAMANHO_BASE, 1)
                FROM PRODUTOS p WITH (NOLOCK)
               WHERE p.PRODUTO = @produto), 1) AS TAMANHO_BASE,
      i.ROMANEIO_PRODUTO AS K_ROMANEIO,
      i.FILIAL           AS K_FILIAL,
      i.PRODUTO          AS K_PRODUTO,
      i.COR_PRODUTO      AS K_COR
    FROM (SELECT 1 AS X) d
    LEFT JOIN ${tabela} i WITH (NOLOCK)
      ON LTRIM(RTRIM(i.ROMANEIO_PRODUTO)) = @romaneio
     AND LTRIM(RTRIM(i.FILIAL)) = LTRIM(RTRIM(@filial))
     AND LTRIM(RTRIM(i.PRODUTO)) = @produto
     AND (
       ISNULL(LTRIM(RTRIM(CAST(i.COR_PRODUTO AS VARCHAR(20)))), '') = @cor
       OR (TRY_CONVERT(INT, i.COR_PRODUTO) = TRY_CONVERT(INT, @cor) AND NOT EXISTS (SELECT 1 FROM PRODUTO_CORES cz1 WITH (NOLOCK) JOIN PRODUTO_CORES cz2 WITH (NOLOCK) ON cz2.PRODUTO = cz1.PRODUTO WHERE cz1.PRODUTO = i.PRODUTO AND cz1.COR_PRODUTO = i.COR_PRODUTO AND cz2.COR_PRODUTO = @cor))
     )
  `);

  const row = result.recordset[0] || {};
  const base = parseInt(row.TAMANHO_BASE, 10);
  const chave = row.K_ROMANEIO
    ? {
        romaneio: row.K_ROMANEIO,
        filial: row.K_FILIAL,
        produto: row.K_PRODUTO,
        cor: row.K_COR,
      }
    : null;

  return { tamanhoBase: base >= 1 && base <= 48 ? base : 1, chave };
}

/**
 * Erro do banco → mensagem que serve para quem está na tela.
 *
 * Os triggers do Linx respondem com `raiserror` + `rollback`, e o driver
 * entrega só o efeito ("The transaction ended in the trigger...") — o motivo
 * real vem em `precedingErrors`. Aqui os dois são juntados.
 */
function traduzirErroLinx(error, contexto) {
  const partes = [];
  const principal = (error && error.message ? String(error.message) : '').trim();
  const precedentes = Array.isArray(error?.precedingErrors)
    ? error.precedingErrors.map((e) => String(e?.message || '').trim()).filter(Boolean)
    : [];

  for (const msg of precedentes) if (!partes.includes(msg)) partes.push(msg);

  // Via proxy os erros chegam concatenados em uma string ("efeito | motivo"),
  // e o efeito ("batch has been aborted") não interessa a quem está na tela.
  if (partes.length === 0 && principal.includes('|')) {
    for (const pedaco of principal.split('|').map((p) => p.trim())) {
      if (/não é possível|nao e possivel|impossível|impossivel|operação cancelada/i.test(pedaco)) {
        partes.push(pedaco);
      }
    }
  }

  const texto = [principal, ...precedentes].join(' ').toLowerCase();
  if (texto.includes('estoque nao pode ser negativo')) {
    // LXU_ESTOQUE_PRODUTOS: filial com FILIAIS.PERMITE_EST_NEGATIVO = 0 (ex.: NERD
    // matriz). A lista vem como "(#Prod#:X,#Cor#:Y,#Filial#:Z)". Ver trava-estoque-negativo.ts.
    const itens = [];
    let filialRecusa = '';
    for (const m of [principal, ...precedentes].join(' ').matchAll(/#Prod#:([^,]*),#Cor#:([^,]*),#Filial#:([^)]*)\)/g)) {
      const item = `${m[1].trim()}${m[2].trim() ? ` cor ${m[2].trim()}` : ''}`;
      if (!itens.includes(item)) itens.push(item);
      filialRecusa = filialRecusa || m[3].trim();
    }
    return new Error(
      `${contexto}: saldo insuficiente${filialRecusa ? ` em ${filialRecusa}` : ''} — esta filial não pode ficar com estoque negativo.` +
        (itens.length > 0 ? ` Sem saldo para: ${itens.join(', ')}.` : '')
    );
  }
  if (texto.includes('lock request time out')) {
    return new Error(
      `${contexto}: o romaneio está em uso (provavelmente aberto no Linx) e o banco não liberou o registro. Feche o romaneio no Linx e tente de novo.`
    );
  }
  if (texto.includes('anterior ao ajuste') || texto.includes('anterior a #')) {
    // Conexão direta: o motivo está em precedingErrors. Via proxy: vem
    // concatenado na própria mensagem (ver /query no proxy-server).
    const motivo = partes.length > 0 ? partes.join(' | ') : principal;
    return new Error(`${contexto}: ${motivo}`);
  }
  if (texto.includes('transaction ended in the trigger')) {
    // Só o EFEITO chegou — o motivo ficou em `precedingErrors`, que o proxy
    // antigo (antes de mandar esse campo) descartava. Em vez de mostrar
    // "batch aborted" e mais nada, aponta a causa quase certa: é sempre um
    // trigger LX* recusando, e nesta tela a recusa é a trava de movimento
    // anterior ao ajuste/fechamento de estoque.
    const motivo = partes.length > 0 ? partes.join(' | ') : null;
    return new Error(
      `${contexto}: o Linx recusou o movimento (trigger). ${
        motivo ||
        'Causas prováveis: item sem saldo numa filial que não aceita estoque negativo (ex.: NERD matriz), ' +
          'ou movimento anterior ao ajuste de inventário/fechamento de estoque da filial.'
      }`
    );
  }
  if (partes.length > 0) return new Error(`${contexto}: ${partes.join(' | ')}`);
  return error instanceof Error ? error : new Error(`${contexto}: ${principal || 'erro desconhecido'}`);
}

/**
 * REABRIR ENTRADA — acrescenta itens a um romaneio de entrada que já existe,
 * do mesmo jeito que o Linx permite abrir a entrada e continuar digitando.
 *
 * Só age em ENTRADA DIRETA (sem FILIAL_ORIGEM e sem linhas em
 * LOJA_ENTRADAS_PRODUTO). Transferência faturada pela matriz segue o trânsito e
 * tem nota amarrada: acrescentar peça lá quebraria a conferência, então é
 * recusada aqui mesmo.
 *
 * O estoque não é mexido na mão: quem move é o trigger do Linx.
 *  - produto novo no romaneio → INSERT com EN_n  → LXI_ESTOQUE_PROD1_ENT soma.
 *  - produto que já está lá   → UPDATE QTDE + EN_n → LXU_ESTOQUE_PROD1_ENT soma
 *    o DELTA (inserted.EN_n − deleted.EN_n). Por isso QTDE e EN_n andam juntos:
 *    mexer só em QTDE deixaria o estoque parado.
 *
 * A coluna de grade usada é a do TAMANHO_BASE do produto — a mesma que a criação
 * do romaneio usa nesta tela.
 */
async function executeEntradaAppendCore(pool, params) {
  const { romaneio, filial, itens } = params;

  const romaneioTrim = (romaneio || '').trim();
  if (!romaneioTrim) throw new Error('Romaneio é obrigatório para editar a entrada');
  if (!itens || itens.length === 0) throw new Error('Nenhum item para adicionar ao romaneio');

  const filialNome = await resolverNomeFilial(pool, filial);
  if (!filialNome) throw new Error('Filial é obrigatória para editar a entrada');
  // Gravado com o padding do cadastro (ver filialComoNoLinx); nas comparações
  // `=` o espaço à direita é ignorado, então serve para WHERE e INSERT.
  const filialGrav = filialComoNoLinx(filialNome);

  // Cabeçalho precisa existir E ser entrada direta.
  const reqCab = pool.request();
  reqCab.input('romaneio', romaneioTrim);
  reqCab.input('filial', filialGrav);
  const cab = await reqCab.query(`
    SELECT
      (SELECT COUNT(*) FROM ESTOQUE_PROD_ENT WITH (NOLOCK)
        WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
          AND LTRIM(RTRIM(FILIAL)) = @filial) AS CABECALHO,
      (SELECT COUNT(*) FROM ESTOQUE_PROD_ENT WITH (NOLOCK)
        WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
          AND LTRIM(RTRIM(FILIAL)) = @filial
          AND ISNULL(LTRIM(RTRIM(FILIAL_ORIGEM)), '') <> '') AS COM_ORIGEM,
      (SELECT COUNT(*) FROM LOJA_ENTRADAS_PRODUTO WITH (NOLOCK)
        WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
          AND LTRIM(RTRIM(FILIAL)) = @filial) AS ITENS_LOJA,
      (SELECT COUNT(*) FROM LOJA_ENTRADAS WITH (NOLOCK)
        WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
          AND LTRIM(RTRIM(FILIAL)) = @filial
          AND ISNULL(ENTRADA_CANCELADA, 0) = 1) AS CANCELADA
  `);

  const info = cab.recordset[0] || {};
  if (!Number(info.CABECALHO)) {
    throw new Error(`Romaneio de entrada ${romaneioTrim} não encontrado em ${filialNome}.`);
  }
  if (Number(info.CANCELADA)) {
    throw new Error(`Romaneio ${romaneioTrim} está cancelado e não pode receber itens.`);
  }
  if (Number(info.COM_ORIGEM) || Number(info.ITENS_LOJA)) {
    throw new Error(
      `Romaneio ${romaneioTrim} veio de transferência/nota e segue o fluxo de trânsito — só entradas diretas podem receber itens novos.`
    );
  }

  // Trava do Linx (fechamento/ajuste) ANTES de escrever: o trigger recusaria
  // com `rollback` e a tela receberia um erro que não diz nada.
  const trava = await verificarTravaMovimento(pool, {
    tipo: 'entrada',
    romaneio: romaneioTrim,
    filial: filialNome,
    itens,
  });
  const motivoTrava = motivoTravaMovimento(trava, romaneioTrim);
  if (motivoTrava) throw new Error(motivoTrava);

  let qtdeAdicionada = 0;

  for (const item of itens) {
    const produto = (item.produto || '').trim();
    const quantidade = Math.floor(Number(item.quantidade) || 0);
    if (!produto || quantidade <= 0) {
      throw new Error('Cada item precisa de produto e quantidade > 0');
    }

    const cor = item.corProduto && String(item.corProduto).trim() ? String(item.corProduto).trim() : '';
    // A cor vem ora '06' ora '6' conforme a fonte. Casar só por string criaria
    // uma SEGUNDA linha da mesma cor no romaneio (a PK é char e as duas formas
    // são valores distintos), então a busca também tolera o equivalente
    // numérico — e devolve a chave exata da linha achada.
    const { tamanhoBase, chave } = await localizarItemDoRomaneio(pool, {
      tabela: 'ESTOQUE_PROD1_ENT',
      romaneio: romaneioTrim,
      filialGrav,
      produto,
      cor,
    });
    // Peça P/M/G vem com o tamanho (validado na rota); tamanho único vai no base.
    const enCol = 'EN_' + tamanhoDoItem(item, tamanhoBase);

    const req = pool.request();
    req.input('produto', produto);
    req.input('cor', cor);
    req.input('quantidade', quantidade);

    // CUSTO1/VALOR seguem a mesma regra da criação do romaneio (ver
    // montarCustoEntradaSql): na linha que já existe, um custo já gravado é
    // preservado — só o VALOR é recalculado pela quantidade nova.
    const custoSql = montarCustoEntradaSql({ produto: '@produto', cor: '@cor' });
    const custoEfetivo = `ISNULL(NULLIF(CUSTO1, 0), ${custoSql})`;

    try {
      if (chave) {
        req.input('keyRomaneio', chave.romaneio);
        req.input('keyFilial', chave.filial);
        req.input('keyProduto', chave.produto);
        req.input('keyCor', chave.cor);
        await req.query(`
          ${montarChaveItemTipada()}
          UPDATE ESTOQUE_PROD1_ENT
             SET QTDE = ISNULL(QTDE, 0) + @quantidade,
                 ${enCol} = ISNULL(${enCol}, 0) + @quantidade,
                 CUSTO1 = ${custoEfetivo},
                 VALOR = CAST(ROUND((ISNULL(QTDE, 0) + @quantidade) * ${custoEfetivo}, 2) AS NUMERIC(14, 2))
           WHERE ${MATCH_CHAVE_ITEM}
        `);
      } else {
        req.input('romaneio', romaneioTrim);
        req.input('filial', filialGrav);
        await req.query(`
          INSERT INTO ESTOQUE_PROD1_ENT (
            ROMANEIO_PRODUTO, PRODUTO, FILIAL, COR_PRODUTO, QTDE, ${enCol}, CUSTO1, VALOR
          )
          SELECT
            @romaneio, @produto, @filial, @cor, @quantidade, @quantidade,
            c.CUSTO1, CAST(ROUND(@quantidade * c.CUSTO1, 2) AS NUMERIC(14, 2))
          FROM (SELECT ${custoSql} AS CUSTO1) c
        `);
      }
    } catch (error) {
      throw traduzirErroLinx(error, `Não foi possível acrescentar ${produto}${cor ? ` cor ${cor}` : ''} ao romaneio ${romaneioTrim}`);
    }

    qtdeAdicionada += quantidade;
  }

  // Total do cabeçalho de LOJA_ENTRADAS acompanha o que entrou. Mexer só em
  // QTDE_TOTAL não aciona a lógica de estoque do LXU_LOJA_ENTRADAS (ela exige
  // UPDATE de ENTRADA_CONFERIDA/ENTRADA_ENCERRADA).
  const reqTotal = pool.request();
  reqTotal.input('romaneio', romaneioTrim);
  reqTotal.input('filial', filialGrav);
  reqTotal.input('qtdeAdicionada', qtdeAdicionada);
  try {
    await reqTotal.query(`
      UPDATE LOJA_ENTRADAS
         SET QTDE_TOTAL = ISNULL(QTDE_TOTAL, 0) + @qtdeAdicionada,
             VALOR_TOTAL = ${montarValorTotalEntradaSql({ romaneio: '@romaneio', filial: '@filial' })}
       WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
         AND LTRIM(RTRIM(FILIAL)) = @filial
    `);
  } catch (error) {
    // Os itens já entraram (e o estoque já subiu pelo trigger); o que falhou é
    // só o total do cabeçalho. A mensagem tem que dizer isso, senão o operador
    // acha que nada foi gravado e bipa tudo de novo.
    throw traduzirErroLinx(
      error,
      `Os ${qtdeAdicionada} item(ns) entraram no romaneio ${romaneioTrim}, mas o total do cabeçalho não foi atualizado`
    );
  }

  return {
    success: true,
    romaneio: romaneioTrim,
    filial: filialNome,
    qtdeAdicionada,
    message: `Romaneio ${romaneioTrim} atualizado: +${qtdeAdicionada} item(ns).`,
  };
}

/**
 * REABRIR SAÍDA — acrescenta itens a um romaneio de saída que já existe, do
 * mesmo jeito que `executeEntradaAppendCore` faz do lado da entrada.
 *
 * Só age em saída AVULSA (a que esta tela cria): sem ROMANEIO_DESTINO, sem
 * linhas em LOJA_SAIDAS_PRODUTO e sem nota de transferência. Saída pareada com
 * uma entrada (transferência gerada pelo Linx ou pelo transfer-executor) tem o
 * outro lado amarrado — acrescentar peça aqui deixaria origem e destino
 * divergentes, então é recusada.
 *
 * O estoque não é mexido na mão: quem move é o trigger do Linx.
 *  - produto novo no romaneio → INSERT com SA_n  → LXI_ESTOQUE_PROD1_SAI baixa.
 *  - produto que já está lá   → UPDATE QTDE + SA_n → LXU_ESTOQUE_PROD1_SAI baixa
 *    o DELTA. Por isso QTDE e SA_n andam juntos: mexer só em QTDE deixaria o
 *    estoque parado (o bloco "ATUALIZA ESTOQUE PA" do trigger é disparado por
 *    UPDATE(SA_n), não por UPDATE(QTDE)).
 *
 * A coluna de grade usada é a do TAMANHO_BASE do produto — a mesma que a criação
 * do romaneio usa nesta tela.
 */
async function executeSaidaAppendCore(pool, params) {
  const { romaneio, filial, itens } = params;

  const romaneioTrim = (romaneio || '').trim();
  if (!romaneioTrim) throw new Error('Romaneio é obrigatório para editar a saída');
  if (!itens || itens.length === 0) throw new Error('Nenhum item para adicionar ao romaneio');

  const filialNome = await resolverNomeFilial(pool, filial);
  if (!filialNome) throw new Error('Filial é obrigatória para editar a saída');
  // Gravado com o padding do cadastro (ver filialComoNoLinx); nas comparações
  // `=` o espaço à direita é ignorado, então serve para WHERE e INSERT.
  const filialGrav = filialComoNoLinx(filialNome);

  // Cabeçalho precisa existir E ser saída avulsa.
  const reqCab = pool.request();
  reqCab.input('romaneio', romaneioTrim);
  reqCab.input('filial', filialGrav);
  const cab = await reqCab.query(`
    SELECT
      (SELECT COUNT(*) FROM ESTOQUE_PROD_SAI WITH (NOLOCK)
        WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
          AND LTRIM(RTRIM(FILIAL)) = @filial) AS CABECALHO,
      (SELECT COUNT(*) FROM ESTOQUE_PROD_SAI WITH (NOLOCK)
        WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
          AND LTRIM(RTRIM(FILIAL)) = @filial
          AND ISNULL(LTRIM(RTRIM(ROMANEIO_DESTINO)), '') <> '') AS COM_DESTINO,
      (SELECT COUNT(*) FROM LOJA_SAIDAS_PRODUTO WITH (NOLOCK)
        WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
          AND LTRIM(RTRIM(FILIAL)) = @filial) AS ITENS_LOJA,
      (SELECT COUNT(*) FROM LOJA_SAIDAS WITH (NOLOCK)
        WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
          AND LTRIM(RTRIM(FILIAL)) = @filial
          AND ISNULL(SAIDA_CANCELADA, 0) = 1) AS CANCELADA,
      (SELECT COUNT(*) FROM LOJA_SAIDAS WITH (NOLOCK)
        WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
          AND LTRIM(RTRIM(FILIAL)) = @filial
          AND ISNULL(LTRIM(RTRIM(NUMERO_NF_TRANSFERENCIA)), '') <> '') AS COM_NOTA
  `);

  const info = cab.recordset[0] || {};
  if (!Number(info.CABECALHO)) {
    throw new Error(`Romaneio de saída ${romaneioTrim} não encontrado em ${filialNome}.`);
  }
  if (Number(info.CANCELADA)) {
    throw new Error(`Romaneio ${romaneioTrim} está cancelado e não pode receber itens.`);
  }
  if (Number(info.COM_DESTINO) || Number(info.ITENS_LOJA) || Number(info.COM_NOTA)) {
    throw new Error(
      `Romaneio ${romaneioTrim} está pareado com uma entrada/nota de transferência — só saídas avulsas podem receber itens novos.`
    );
  }

  // Mesma trava do lado da entrada: os triggers LXI/LXU de ESTOQUE_PROD1_SAI
  // também recusam movimento anterior ao fechamento/ajuste.
  const trava = await verificarTravaMovimento(pool, {
    tipo: 'saida',
    romaneio: romaneioTrim,
    filial: filialNome,
    itens,
  });
  const motivoTrava = motivoTravaMovimento(trava, romaneioTrim);
  if (motivoTrava) throw new Error(motivoTrava);

  let qtdeAdicionada = 0;

  for (const item of itens) {
    const produto = (item.produto || '').trim();
    const quantidade = Math.floor(Number(item.quantidade) || 0);
    if (!produto || quantidade <= 0) {
      throw new Error('Cada item precisa de produto e quantidade > 0');
    }

    const cor = item.corProduto && String(item.corProduto).trim() ? String(item.corProduto).trim() : '';
    // Busca tolerante (cor '06' vs '6') que devolve a chave exata da linha — o
    // UPDATE endereça por ela, em seek, sem varrer a tabela pegando lock.
    const { tamanhoBase, chave } = await localizarItemDoRomaneio(pool, {
      tabela: 'ESTOQUE_PROD1_SAI',
      romaneio: romaneioTrim,
      filialGrav,
      produto,
      cor,
    });
    // Peça P/M/G vem com o tamanho (validado na rota); tamanho único vai no base.
    const saCol = 'SA_' + tamanhoDoItem(item, tamanhoBase);

    const req = pool.request();
    req.input('quantidade', quantidade);

    // CUSTO1/VALOR ficam de fora de propósito: a criação da saída nesta tela
    // (executeSaidaLoteCore) também não os grava, e LOJA_SAIDAS.VALOR_TOTAL
    // nasce 0. Preencher só aqui deixaria o romaneio meio valorado.
    try {
      if (chave) {
        req.input('keyRomaneio', chave.romaneio);
        req.input('keyFilial', chave.filial);
        req.input('keyProduto', chave.produto);
        req.input('keyCor', chave.cor);
        await req.query(`
          ${montarChaveItemTipada()}
          UPDATE ESTOQUE_PROD1_SAI
             SET QTDE = ISNULL(QTDE, 0) + @quantidade,
                 ${saCol} = ISNULL(${saCol}, 0) + @quantidade
           WHERE ${MATCH_CHAVE_ITEM}
        `);
      } else {
        req.input('romaneio', romaneioTrim);
        req.input('filial', filialGrav);
        req.input('produto', produto);
        req.input('cor', cor);
        await req.query(`
          INSERT INTO ESTOQUE_PROD1_SAI (
            FILIAL, ROMANEIO_PRODUTO, PRODUTO, COR_PRODUTO, QTDE, DESCONTO_ITEM, ${saCol}
          ) VALUES (@filial, @romaneio, @produto, @cor, @quantidade, 0, @quantidade)
        `);
      }
    } catch (error) {
      throw traduzirErroLinx(error, `Não foi possível acrescentar ${produto}${cor ? ` cor ${cor}` : ''} ao romaneio ${romaneioTrim}`);
    }

    qtdeAdicionada += quantidade;
  }

  // Total do cabeçalho de LOJA_SAIDAS acompanha o que saiu. Mexer só em
  // QTDE_TOTAL não aciona a lógica de estoque do LXU_LOJA_SAIDAS (quem move o
  // estoque desta saída é o trigger de ESTOQUE_PROD1_SAI, via SA_n).
  const reqTotal = pool.request();
  reqTotal.input('romaneio', romaneioTrim);
  reqTotal.input('filial', filialGrav);
  reqTotal.input('qtdeAdicionada', qtdeAdicionada);
  try {
    await reqTotal.query(`
      UPDATE LOJA_SAIDAS
         SET QTDE_TOTAL = ISNULL(QTDE_TOTAL, 0) + @qtdeAdicionada
       WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
         AND LTRIM(RTRIM(FILIAL)) = @filial
    `);
  } catch (error) {
    // Os itens já saíram (o trigger já baixou o estoque); só o total do
    // cabeçalho ficou para trás — dizer isso evita bipar tudo de novo.
    throw traduzirErroLinx(
      error,
      `Os ${qtdeAdicionada} item(ns) foram lançados no romaneio ${romaneioTrim}, mas o total do cabeçalho não foi atualizado`
    );
  }

  return {
    success: true,
    romaneio: romaneioTrim,
    filial: filialNome,
    qtdeAdicionada,
    message: `Romaneio ${romaneioTrim} atualizado: +${qtdeAdicionada} item(ns).`,
  };
}

async function executeSaida(pool, params) {
  return executeInTransaction(pool, (transaction) => executeSaidaCore(transaction, params));
}

async function executeEntrada(pool, params) {
  return executeInTransaction(pool, (transaction) => executeEntradaCore(transaction, params));
}

async function executeSaidaLote(pool, params) {
  return executeInTransaction(pool, (transaction) => executeSaidaLoteCore(transaction, params));
}

async function executeEntradaLote(pool, params) {
  return executeInTransaction(pool, (transaction) => executeEntradaLoteCore(transaction, params));
}

async function executeEntradaAppend(pool, params) {
  return executeInTransaction(pool, (transaction) => executeEntradaAppendCore(transaction, params));
}

/**
 * Colunas de grade (SA_n / EN_n) preenchidas na linha do item.
 *
 * A quantidade de um item vive em DUAS colunas ao mesmo tempo: `QTDE` (o total)
 * e a coluna do tamanho. Para corrigir a quantidade sem quebrar o estoque é
 * preciso saber QUAL coluna de tamanho carrega a peça — e o `TAMANHO_BASE` do
 * cadastro não responde isso sozinho, porque um romaneio digitado no Linx pode
 * ter usado outra posição da grade (ver `grade-tamanhos-posicional-linx`).
 * Então a coluna vem da própria linha: a que está preenchida.
 *
 * Devolve `colunas` com todas as preenchidas. Mais de uma = item de grade aberta
 * (P/M/G na mesma linha): aí não há como saber de qual tamanho é a divergência,
 * e quem chama recusa a edição em vez de chutar.
 */
async function lerGradeDoItem(pool, { tabela, prefixo, chave, tamanhoBase }) {
  const cols = [];
  for (let i = 1; i <= 48; i += 1) cols.push(`${prefixo}${i}`);

  const req = pool.request();
  req.input('keyRomaneio', chave.romaneio);
  req.input('keyFilial', chave.filial);
  req.input('keyProduto', chave.produto);
  req.input('keyCor', chave.cor);
  const result = await req.query(`
    ${montarChaveItemTipada()}
    SELECT TOP 1 ISNULL(QTDE, 0) AS QTDE, ${cols.map((c) => `ISNULL(${c}, 0) AS ${c}`).join(', ')}
      FROM ${tabela} WITH (NOLOCK)
     WHERE ${MATCH_CHAVE_ITEM}
  `);

  const row = result.recordset[0];
  if (!row) return null;

  const preenchidas = cols.filter((c) => Number(row[c]) !== 0);
  return {
    qtde: Number(row.QTDE) || 0,
    /** Valor de cada coluna da grade, índice 0..47 = tamanho 1..48. */
    valores: cols.map((c) => Number(row[c]) || 0),
    colunas: preenchidas,
    // Linha sem grade preenchida (item que já foi zerado antes): volta a usar a
    // posição do cadastro, a mesma que a criação do romaneio usa.
    coluna: preenchidas.length === 1 ? preenchidas[0] : `${prefixo}${tamanhoBase}`,
  };
}

/**
 * CORRIGIR A QUANTIDADE DE UM ITEM que já está no romaneio — o caso da
 * conferência que achou menos (ou mais) peça do que o romaneio diz.
 *
 * Quantidade ABSOLUTA, não delta: quem chama diz "este item são 2", e daqui sai
 * o movimento de estoque da diferença. Zero é válido e significa "esta peça não
 * existiu": a linha FICA no romaneio com QTDE 0 em vez de ser apagada, porque
 * DELETE dispara o trigger LXD, que reverte o estoque por conta própria e
 * duplicaria a devolução (ver `exclusao-romaneio-retorno-estoque-dobro`).
 *
 * O estoque não é mexido na mão: quem move é o trigger do Linx. `QTDE` e a
 * coluna de grade andam juntas porque o bloco "ATUALIZA ESTOQUE PA" do
 * LXU_ESTOQUE_PROD1_SAI / _ENT é disparado por UPDATE(SA_n) / UPDATE(EN_n),
 * nunca por UPDATE(QTDE) — mexer só em QTDE deixaria o estoque parado e a grade
 * ES1..ES48 mentindo.
 *
 *  - saida   → ESTOQUE_PROD1_SAI: reduzir devolve peça à ORIGEM, aumentar tira mais.
 *  - entrada → ESTOQUE_PROD1_ENT: reduzir tira peça do DESTINO, aumentar acrescenta.
 */
async function executeItemQtdeSetCore(pool, params) {
  // `tamanhos` (opcional): alvo por tamanho {posição: qtd} — quando vem, manda no
  // lugar de `qtdeNova` (que pode vir como a soma, só para mensagem).
  const { tipo, romaneio, filial, produto, corProduto, qtdeNova, tamanhos = null } = params;

  if (tipo !== 'saida' && tipo !== 'entrada') {
    throw new Error("Tipo inválido: use 'saida' ou 'entrada'");
  }

  const romaneioTrim = (romaneio || '').trim();
  const produtoTrim = (produto || '').trim();
  if (!romaneioTrim) throw new Error('Romaneio é obrigatório para corrigir a quantidade');
  if (!produtoTrim) throw new Error('Produto é obrigatório para corrigir a quantidade');

  const alvo = tamanhos
    ? Object.values(tamanhos).reduce((s, v) => s + Math.floor(Number(v) || 0), 0)
    : Math.floor(Number(qtdeNova));
  if (!Number.isFinite(alvo) || alvo < 0) {
    throw new Error('Quantidade inválida: use um número inteiro maior ou igual a zero');
  }

  const filialNome = await resolverNomeFilial(pool, filial);
  if (!filialNome) throw new Error('Filial é obrigatória para corrigir a quantidade');
  const filialGrav = filialComoNoLinx(filialNome);

  const tabela = tipo === 'saida' ? 'ESTOQUE_PROD1_SAI' : 'ESTOQUE_PROD1_ENT';
  const prefixo = tipo === 'saida' ? 'SA_' : 'EN_';
  const cor = corProduto && String(corProduto).trim() ? String(corProduto).trim() : '';

  // Chave exata da linha (tolera cor '06' vs '6') para o UPDATE ir em seek.
  const { tamanhoBase, chave } = await localizarItemDoRomaneio(pool, {
    tabela,
    romaneio: romaneioTrim,
    filialGrav,
    produto: produtoTrim,
    cor,
  });
  if (!chave) {
    throw new Error(
      `${produtoTrim}${cor ? ` cor ${cor}` : ''} não está no romaneio ${romaneioTrim} de ${filialNome}.`
    );
  }

  // Mesma trava do append: só saída AVULSA é corrigível aqui. Uma saída pareada
  // com entrada/nota de transferência tem o outro lado amarrado pelo Linx —
  // mexer na quantidade daqui deixaria origem e destino divergentes, e a
  // divergência de uma transferência faturada é assunto de conferência, não de
  // correção silenciosa. Os romaneios de defeito passam: nascem avulsos.
  if (tipo === 'saida') {
    const reqPar = pool.request();
    reqPar.input('romaneio', romaneioTrim);
    reqPar.input('filial', filialGrav);
    const par = await reqPar.query(`
      SELECT
        (SELECT COUNT(*) FROM ESTOQUE_PROD_SAI WITH (NOLOCK)
          WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
            AND LTRIM(RTRIM(FILIAL)) = @filial
            AND ISNULL(LTRIM(RTRIM(ROMANEIO_DESTINO)), '') <> '') AS COM_DESTINO,
        (SELECT COUNT(*) FROM LOJA_SAIDAS_PRODUTO WITH (NOLOCK)
          WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
            AND LTRIM(RTRIM(FILIAL)) = @filial) AS ITENS_LOJA,
        (SELECT COUNT(*) FROM LOJA_SAIDAS WITH (NOLOCK)
          WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
            AND LTRIM(RTRIM(FILIAL)) = @filial
            AND ISNULL(LTRIM(RTRIM(NUMERO_NF_TRANSFERENCIA)), '') <> '') AS COM_NOTA,
        (SELECT COUNT(*) FROM LOJA_SAIDAS WITH (NOLOCK)
          WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
            AND LTRIM(RTRIM(FILIAL)) = @filial
            AND ISNULL(SAIDA_CANCELADA, 0) = 1) AS CANCELADA
    `);
    const info = par.recordset[0] || {};
    if (Number(info.CANCELADA)) {
      throw new Error(`Romaneio ${romaneioTrim} está cancelado e não pode ser corrigido.`);
    }
    if (Number(info.COM_DESTINO) || Number(info.ITENS_LOJA) || Number(info.COM_NOTA)) {
      throw new Error(
        `Romaneio ${romaneioTrim} está pareado com uma entrada/nota de transferência — só saídas avulsas podem ser corrigidas por aqui.`
      );
    }
  }

  const grade = await lerGradeDoItem(pool, { tabela, prefixo, chave, tamanhoBase });
  if (!grade) {
    throw new Error(`Item não encontrado no romaneio ${romaneioTrim} de ${filialNome}.`);
  }

  // Delta de cada coluna da grade (índice 0..47 = tamanho 1..48).
  //  - `tamanhos` (alvo por tamanho, ex.: {1:1, 2:2}) — peça P/M/G conferida
  //    tamanho a tamanho; coluna não listada vai a 0.
  //  - zerar (alvo 0): todas as colunas a 0, sem ambiguidade.
  //  - linha de um tamanho só: a diferença vai na coluna que está preenchida.
  //  - linha com vários tamanhos e só o total: não dá para saber de qual tamanho
  //    é a diferença — recusa em vez de chutar.
  let deltasGrade = Array(48).fill(0);
  let qtdeAlvo = alvo;
  if (tamanhos && typeof tamanhos === 'object') {
    const alvoPorTamanho = Array(48).fill(0);
    for (const [k, v] of Object.entries(tamanhos)) {
      const t = Number(k);
      const q = Math.floor(Number(v));
      if (!Number.isInteger(t) || t < 1 || t > 48 || !Number.isFinite(q) || q < 0) {
        throw new Error(`Tamanho inválido para ${produtoTrim}: ${k} = ${v}`);
      }
      alvoPorTamanho[t - 1] += q;
    }
    qtdeAlvo = alvoPorTamanho.reduce((s, x) => s + x, 0);
    deltasGrade = alvoPorTamanho.map((q, i) => q - grade.valores[i]);
  } else if (grade.colunas.length > 1 && alvo === 0) {
    deltasGrade = grade.valores.map((q) => -q);
  } else if (grade.colunas.length > 1) {
    throw new Error(
      `${produtoTrim} está lançado em mais de um tamanho na mesma linha do romaneio ${romaneioTrim} ` +
        `(${grade.colunas.join(', ')}). Informe a quantidade de cada tamanho: só o total não diz de qual tamanho é a diferença.`
    );
  } else {
    const idx = Number(grade.coluna.slice(prefixo.length)) - 1;
    deltasGrade[idx] = alvo - grade.qtde;
  }

  const delta = qtdeAlvo - grade.qtde;
  const colunasMexidas = deltasGrade
    .map((d, i) => (d !== 0 ? `${prefixo}${i + 1} = ISNULL(${prefixo}${i + 1}, 0) + (${Math.trunc(d)})` : null))
    .filter(Boolean);
  if (delta === 0 && colunasMexidas.length === 0) {
    return {
      success: true,
      romaneio: romaneioTrim,
      filial: filialNome,
      qtdeAnterior: grade.qtde,
      qtdeNova: qtdeAlvo,
      delta: 0,
      coluna: grade.coluna,
      message: 'Quantidade já era essa — nada foi alterado.',
    };
  }

  // Trava do Linx ANTES de escrever: sem isso o trigger responde com `rollback`
  // e a tela recebe "the transaction ended in the trigger", que não diz nada.
  const trava = await verificarTravaMovimento(pool, {
    tipo,
    romaneio: romaneioTrim,
    filial: filialNome,
    itens: [{ produto: produtoTrim, corProduto: cor }],
  });
  const motivoTrava = motivoTravaMovimento(trava, romaneioTrim);
  if (motivoTrava) throw new Error(motivoTrava);

  const req = pool.request();
  req.input('keyRomaneio', chave.romaneio);
  req.input('keyFilial', chave.filial);
  req.input('keyProduto', chave.produto);
  req.input('keyCor', chave.cor);
  req.input('delta', delta);

  // Grade por delta (e não valor absoluto) para o trigger enxergar exatamente a
  // diferença a movimentar em cada tamanho. Na entrada, VALOR acompanha a
  // quantidade nova pelo custo já gravado, como no append (ver montarCustoEntradaSql).
  const setValor =
    tipo === 'entrada'
      ? `,
             VALOR = CAST(ROUND((ISNULL(QTDE, 0) + @delta) * ISNULL(CUSTO1, 0), 2) AS NUMERIC(14, 2))`
      : '';

  try {
    await req.query(`
      ${montarChaveItemTipada()}
      UPDATE ${tabela}
         SET QTDE = ISNULL(QTDE, 0) + @delta${colunasMexidas.length ? `,
             ${colunasMexidas.join(',\n             ')}` : ''}${setValor}
       WHERE ${MATCH_CHAVE_ITEM}
    `);
  } catch (error) {
    throw traduzirErroLinx(
      error,
      `Não foi possível corrigir ${produtoTrim}${cor ? ` cor ${cor}` : ''} no romaneio ${romaneioTrim}`
    );
  }

  // Total do cabeçalho acompanha o item. Igual ao append: mexer em QTDE_TOTAL
  // não aciona a lógica de estoque de LOJA_SAIDAS / LOJA_ENTRADAS — quem move o
  // estoque é o trigger da tabela de itens, via coluna de grade.
  const reqTotal = pool.request();
  reqTotal.input('romaneio', romaneioTrim);
  reqTotal.input('filial', filialGrav);
  reqTotal.input('delta', delta);
  const tabelaCab = tipo === 'saida' ? 'LOJA_SAIDAS' : 'LOJA_ENTRADAS';
  const setValorTotal =
    tipo === 'entrada'
      ? `,
             VALOR_TOTAL = ${montarValorTotalEntradaSql({ romaneio: '@romaneio', filial: '@filial' })}`
      : '';
  try {
    await reqTotal.query(`
      UPDATE ${tabelaCab}
         SET QTDE_TOTAL = ISNULL(QTDE_TOTAL, 0) + @delta${setValorTotal}
       WHERE LTRIM(RTRIM(ROMANEIO_PRODUTO)) = @romaneio
         AND LTRIM(RTRIM(FILIAL)) = @filial
    `);
  } catch (error) {
    // O item já foi corrigido e o trigger já movimentou o estoque; o que ficou
    // para trás é só o total do cabeçalho. Dizer isso evita refazer a correção.
    throw traduzirErroLinx(
      error,
      `${produtoTrim} foi corrigido para ${qtdeAlvo} no romaneio ${romaneioTrim}, mas o total do cabeçalho não foi atualizado`
    );
  }

  return {
    success: true,
    romaneio: romaneioTrim,
    filial: filialNome,
    qtdeAnterior: grade.qtde,
    qtdeNova: qtdeAlvo,
    delta,
    coluna: grade.coluna,
    message: `${produtoTrim}: ${grade.qtde} → ${qtdeAlvo} no romaneio ${romaneioTrim}.`,
  };
}

async function executeSaidaAppend(pool, params) {
  return executeInTransaction(pool, (transaction) => executeSaidaAppendCore(transaction, params));
}

async function executeItemQtdeSet(pool, params) {
  return executeInTransaction(pool, (transaction) => executeItemQtdeSetCore(transaction, params));
}

module.exports = {
  executeSaida,
  executeEntrada,
  executeSaidaLote,
  executeEntradaLote,
  executeEntradaAppend,
  executeSaidaAppend,
  // Correção de quantidade de item que JÁ está no romaneio (tela Defeitos).
  executeItemQtdeSet,
  // A tela consulta a trava do Linx antes de deixar bipar (ver GET das rotas
  // entrada-editar / saida-editar).
  verificarTravaMovimento,
  motivoTravaMovimento,
  avisoTravaMovimento,
};
