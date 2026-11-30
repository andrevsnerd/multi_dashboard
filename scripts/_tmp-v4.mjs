import sql from 'mssql';
const cfg = { server:'177.92.78.250', database:'LINX_PRODUCAO', user:'andre.sabetta', password:'asabetta', port:1433, options:{encrypt:false,trustServerCertificate:true}, requestTimeout:300000 };
const pool = await sql.connect(cfg);
const q = async (s) => (await pool.request().query(s)).recordset;
console.table(await q(`SELECT RTRIM(NATUREZA_SAIDA) N, RTRIM(DESC_NATUREZA_SAIDA) D FROM NATUREZAS_SAIDAS WHERE NATUREZA_SAIDA IN ('100.08','100.022','100.02','100.01','100.71','128.01')`).catch(e=>[{erro:e.message}]));
console.log('venda nov: CUSTO gravado x custo medio x reposicao (amostra):');
console.table(await q(`SELECT TOP 15 CONVERT(char(10),vp.DATA_VENDA,103) DT, RTRIM(lv.FILIAL) FIL, RTRIM(vp.PRODUTO) P, vp.CUSTO CUSTO_VENDA, e.CUSTO_MEDIO1 MEDIO, CONVERT(char(10),e.DATA_CUSTO_MEDIO,103) DT_MEDIO, pc.CUSTO_REPOSICAO1 REPOS_HOJE
 FROM LOJA_VENDA_PRODUTO vp JOIN LOJAS_VAREJO lv ON lv.CODIGO_FILIAL=vp.CODIGO_FILIAL JOIN PRODUTOS p ON p.PRODUTO=vp.PRODUTO
 LEFT JOIN ESTOQUE_PRODUTOS e ON e.PRODUTO=vp.PRODUTO AND e.COR_PRODUTO=vp.COR_PRODUTO AND e.FILIAL=lv.FILIAL
 JOIN PRODUTO_CORES pc ON pc.PRODUTO=vp.PRODUTO AND pc.COR_PRODUTO=vp.COR_PRODUTO
 WHERE vp.DATA_VENDA>='20261101' AND p.GRADE='50X50' AND p.LINHA<>'PRIVATE LABEL' ORDER BY vp.DATA_VENDA DESC`));
console.log('vendas de hoje 26/11 (depois da alteracao):');
console.table(await q(`SELECT RTRIM(vp.PRODUTO) P, vp.CUSTO, RTRIM(p.GRADE) G FROM LOJA_VENDA_PRODUTO vp JOIN PRODUTOS p ON p.PRODUTO=vp.PRODUTO WHERE vp.DATA_VENDA='20261126' AND ((p.GRADE='50X50' AND p.LINHA<>'PRIVATE LABEL') OR (p.GRADE='8X130' AND p.SUBGRUPO_PRODUTO='CETIM DE POLIESTER'))`));
await pool.close();
