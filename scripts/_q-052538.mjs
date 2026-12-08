import sql from 'mssql';
import fs from 'fs';
const env = Object.fromEntries(fs.readFileSync('c:/NERD/multi_dashboard/.env.local','utf8').split(/\r?\n/).filter(l=>/^DB_/.test(l)).map(l=>{const i=l.indexOf('=');return [l.slice(0,i),l.slice(i+1)];}));
const cfg={database:env.DB_DATABASE,user:env.DB_USERNAME,password:env.DB_PASSWORD,port:Number(env.DB_PORT||1433),options:{encrypt:false,trustServerCertificate:true},requestTimeout:60000,connectionTimeout:30000};
let pool;
for (const server of [env.DB_SERVER,'189.126.197.82'].filter(Boolean)) { try { pool = await sql.connect({...cfg,server}); break; } catch(e){ console.log('x',server,e.message);} }
const r = await pool.request().query(`
SELECT p.PRODUTO, p.DESC_PRODUTO, p.COLECAO, c.DESC_COLECAO, p.GRUPO_PRODUTO, p.SUBGRUPO_PRODUTO, p.TIPO_PRODUTO, p.GRIFFE, p.LINHA, p.FABRICANTE, p.DATA_CADASTRAMENTO, p.INATIVO
FROM PRODUTOS p LEFT JOIN COLECOES c ON c.COLECAO = p.COLECAO
WHERE p.PRODUTO = '052538'`);
console.table(r.recordset);
const cores = await pool.request().query(`SELECT COR_PRODUTO, DESC_COR_PRODUTO FROM PRODUTO_CORES WHERE PRODUTO='052538'`);
console.table(cores.recordset);
await pool.close();
