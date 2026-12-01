/**
 * Lê um pacote da ETL do Linx (LJ_ETL_ARQUIVO.XML_ARQUIVO) sem depender do Linx.
 *
 * O "XML" é na verdade um ZIP (deflate) com UM arquivo dentro (ex.: LOJAVENDAPGTO.XML), cujo
 * conteúdo é um objeto .NET serializado em BinaryFormatter — binário, não XML. Não dá para
 * desserializar fora do .NET, mas os VALORES aparecem como texto legível, na ordem dos campos.
 * Daqui tiramos o que importa para diagnosticar: lançamentos de caixa, tickets e as linhas de
 * produto (código de barra, cor, item, preço, produto, ticket, valor).
 *
 * A coluna é VARCHAR; o SQL tem de devolver os bytes crus:
 *   CAST(CAST(XML_ARQUIVO AS VARCHAR(MAX)) AS VARBINARY(MAX))
 */
import zlib from 'node:zlib';
import { q } from './_comum';

export interface LinhaPacote {
  ticket: string;
  item: string;
  produto: string;
  cor: string;
  codigoBarra: string;
  preco: string;
  valor: string;
}

export interface Pacote {
  nomeInterno: string;
  lancamentos: string[];
  tickets: string[];
  linhas: LinhaPacote[];
  textos: string[];
}

/** Descompacta o 1º arquivo de um ZIP (cabeçalho local) — é o formato da ETL. */
export function unzipPrimeiro(buf: Buffer): { nome: string; dados: Buffer } {
  if (buf.readUInt32LE(0) !== 0x04034b50) throw new Error('Pacote não é ZIP (assinatura PK ausente).');
  const metodo = buf.readUInt16LE(8);
  const tamComp = buf.readUInt32LE(18);
  const nLen = buf.readUInt16LE(26);
  const eLen = buf.readUInt16LE(28);
  const nome = buf.subarray(30, 30 + nLen).toString('latin1');
  const ini = 30 + nLen + eLen;
  const bruto = buf.subarray(ini, tamComp > 0 ? ini + tamComp : undefined);
  const dados = metodo === 0 ? bruto : zlib.inflateRawSync(bruto);
  return { nome, dados };
}

export function lerPacote(buf: Buffer, codigoFilial: string): Pacote {
  const { nome, dados } = unzipPrimeiro(buf);
  const texto = dados.toString('latin1');
  const textos = (texto.match(/[\x20-\x7e\xc0-\xff]{2,}/g) ?? []).map((t) => t.trim()).filter(Boolean);

  const lancamentos = [...new Set([...texto.matchAll(/LANCAMENTO_CAIXA=([0-9A-Z]+)/g)].map((m) => m[1]))];

  // Linha de produto/troca: ... <barra> <filial> <cor> ... <item> <preço> <PRODUTO> <TICKET> <valor>
  const ehProduto = (t: string) => /^[0-9A-Z]{2}\.[0-9A-Z]{2}\.[0-9A-Z]{3,4}$/.test(t);
  const ehTicket = (t: string) => /^\d{8}$/.test(t);
  const linhas: LinhaPacote[] = [];
  for (let i = 0; i < textos.length - 1; i++) {
    if (!ehProduto(textos[i]) || !ehTicket(textos[i + 1])) continue;
    let barra = '', cor = '';
    for (let j = i - 1; j >= Math.max(1, i - 16); j--) {
      if (textos[j] === codigoFilial && /^\d{6,14}$/.test(textos[j - 1])) {
        barra = textos[j - 1];
        cor = textos[j + 1] ?? '';
        break;
      }
    }
    linhas.push({
      ticket: textos[i + 1],
      item: /^\d{4}$/.test(textos[i - 2]) ? textos[i - 2] : '',
      produto: textos[i],
      cor,
      codigoBarra: barra,
      preco: textos[i - 1],
      valor: textos[i + 2] ?? '',
    });
  }
  // Ticket do cabeçalho aparece sozinho (sem produto antes); junta com os das linhas.
  const tickets = [...new Set([...linhas.map((l) => l.ticket)])].sort();
  return { nomeInterno: nome, lancamentos, tickets, linhas, textos };
}

export async function buscarPacote(idArquivo: number) {
  const r = await q<{ ID_ETL_TIPO: number; CODIGO_FILIAL: string; PROCESSADO: number; DATA_HORA_CRIACAO: Date; b: Buffer | null }>(`
    SELECT ID_ETL_TIPO, CODIGO_FILIAL, PROCESSADO, DATA_HORA_CRIACAO,
           CAST(CAST(XML_ARQUIVO AS VARCHAR(MAX)) AS VARBINARY(MAX)) b
    FROM LJ_ETL_ARQUIVO WITH (NOLOCK) WHERE ID_ETL_ARQUIVO = ${Number(idArquivo)}`);
  return r[0] ?? null;
}

/** Códigos de barra do pacote que NÃO existem em PRODUTOS_BARRA (a causa do caso Guarulhos). */
export async function barrasInexistentes(linhas: LinhaPacote[]) {
  const cods = [...new Set(linhas.map((l) => l.codigoBarra).filter(Boolean))];
  if (!cods.length) return [];
  const existe = new Set(
    (await q<{ cb: string }>(`SELECT RTRIM(CODIGO_BARRA) cb FROM PRODUTOS_BARRA WITH (NOLOCK)
      WHERE CODIGO_BARRA IN (${cods.map((c) => `'${c}'`).join(',')})`)).map((r) => r.cb),
  );
  return linhas.filter((l) => l.codigoBarra && !existe.has(l.codigoBarra));
}
