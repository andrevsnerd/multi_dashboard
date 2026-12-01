/**
 * PASSOS 4 e 6 — "Foto" das vendas e do estoque antes de reprocessar, e comparação depois.
 * Só leitura. Ver docs/RUNBOOK_CONFERENCIA_PDV.md.
 *
 *   # antes: escopo tirado do próprio pacote (tickets, lançamentos e peças)
 *   npx tsx scripts/pdv/foto-vendas.ts --filial=000079 --pacote=42749827 --salvar=foto-antes.json
 *   # (opcional) mais escopo: --tickets=00021224,00021225 --lancamentos=19BQ00C --skus=13.71.0715:05
 *
 *   # depois: relê o MESMO escopo e mostra só o que mudou
 *   npx tsx scripts/pdv/foto-vendas.ts --comparar=foto-antes.json
 *
 * O que DEVE aparecer na comparação: linhas NOVAS do ticket que entrou e o estoque das peças
 * dele baixando 1 a 1 (total e ES juntos). Qualquer outra diferença em ticket que já existia
 * = o reprocessamento SOBRESCREVEU algo (o import do Linx é upsert) → restaurar (passo 6).
 * Colunas técnicas (TIMESTAMP, DATA_PARA_TRANSFERENCIA, LX_HASH) são ignoradas.
 */
import fs from 'node:fs';
import { arg, codFilial, fechar, lista, q } from './_comum';
import { buscarPacote, lerPacote } from './_pacote';

interface Escopo { filial: string; nomeFilial: string; tickets: string[]; lancamentos: string[]; skus: string[] }

const IGNORAR = new Set(['TIMESTAMP', 'DATA_PARA_TRANSFERENCIA', 'LX_HASH']);
const CHAVES: Record<string, (r: any) => string> = {
  LOJA_VENDA: (r) => r.TICKET,
  LOJA_VENDA_PRODUTO: (r) => `${r.TICKET}|${r.ITEM}`,
  LOJA_VENDA_TROCA: (r) => `${r.TICKET}|${r.ITEM}`,
  LOJA_VENDA_VENDEDORES: (r) => `${r.TICKET}|${r.VENDEDOR}`,
  LOJA_VENDA_PROMOCAO: (r) => JSON.stringify(r),
  LOJA_VENDA_PGTO: (r) => `${r.LANCAMENTO_CAIXA}|${String(r.TERMINAL).trim()}`,
  LOJA_VENDA_PARCELAS: (r) => `${r.LANCAMENTO_CAIXA}|${String(r.TERMINAL).trim()}|${r.PARCELA}`,
  ESTOQUE_PRODUTOS: (r) => `${String(r.PRODUTO).trim()}:${String(r.COR_PRODUTO).trim()}`,
};

const inList = (xs: string[]) => (xs.length ? xs.map((x) => `'${x.replace(/'/g, "''")}'`).join(',') : "''");

async function ler(e: Escopo) {
  const wT = `CODIGO_FILIAL='${e.filial}' AND TICKET IN (${inList(e.tickets)})`;
  const wL = `CODIGO_FILIAL='${e.filial}' AND LANCAMENTO_CAIXA IN (${inList(e.lancamentos)})`;
  const dados: Record<string, any[]> = {};
  for (const t of ['LOJA_VENDA', 'LOJA_VENDA_PRODUTO', 'LOJA_VENDA_TROCA', 'LOJA_VENDA_VENDEDORES', 'LOJA_VENDA_PROMOCAO'])
    dados[t] = await q(`SELECT * FROM ${t} WITH (NOLOCK) WHERE ${wT}`);
  for (const t of ['LOJA_VENDA_PGTO', 'LOJA_VENDA_PARCELAS'])
    dados[t] = await q(`SELECT * FROM ${t} WITH (NOLOCK) WHERE ${wL}`);
  // Peças: as pedidas + as que já aparecem nas linhas dos tickets no central.
  const skus = new Set(e.skus);
  for (const r of [...dados.LOJA_VENDA_PRODUTO, ...dados.LOJA_VENDA_TROCA]) skus.add(`${String(r.PRODUTO).trim()}:${String(r.COR_PRODUTO).trim()}`);
  e.skus = [...skus];
  const cond = e.skus.map((k) => { const [p, c] = k.split(':'); return `(PRODUTO='${p}' AND COR_PRODUTO='${c}')`; }).join(' OR ') || '1=0';
  dados.ESTOQUE_PRODUTOS = await q(`SELECT * FROM ESTOQUE_PRODUTOS WITH (NOLOCK) WHERE FILIAL='${e.nomeFilial.replace(/'/g, "''")}' AND (${cond})`);
  return JSON.parse(JSON.stringify(dados, (_k, v) => (v && v.type === 'Buffer' ? Buffer.from(v.data).toString('hex') : v)));
}

async function main() {
  const arqComparar = arg('comparar');
  if (arqComparar) {
    const antes = JSON.parse(fs.readFileSync(arqComparar, 'utf8'));
    const agora = await ler({ ...antes.escopo });
    let n = 0;
    for (const t of Object.keys(CHAVES)) {
      const a = new Map<string, any>((antes.dados[t] ?? []).map((r: any) => [CHAVES[t](r), r]));
      const d = new Map<string, any>((agora[t] ?? []).map((r: any) => [CHAVES[t](r), r]));
      for (const k of new Set([...a.keys(), ...d.keys()])) {
        const ra = a.get(k), rd = d.get(k);
        if (!ra) { console.log(`➕ ${t} NOVO ${k}`); n++; continue; }
        if (!rd) { console.log(`➖ ${t} SUMIU ${k}`); n++; continue; }
        const cols = Object.keys({ ...ra, ...rd }).filter((c) => !IGNORAR.has(c) && JSON.stringify(ra[c]) !== JSON.stringify(rd[c]));
        if (cols.length) { n++; console.log(`✏️  ${t} ${k}: ${cols.map((c) => `${c} ${JSON.stringify(ra[c])} → ${JSON.stringify(rd[c])}`).join(' ; ')}`); }
      }
    }
    console.log(n ? `\n${n} diferença(s). Confira: só pode haver o ticket NOVO e o estoque das peças dele.` : 'Nenhuma diferença.');
    return;
  }

  const filial = codFilial(arg('filial') ?? '');
  const salvar = arg('salvar');
  if (!salvar) throw new Error('Use --salvar=arquivo.json (ou --comparar=arquivo.json)');
  const nomeFilial = (await q<{ f: string }>(`SELECT RTRIM(FILIAL) f FROM FILIAIS WITH (NOLOCK) WHERE COD_FILIAL='${filial}'`))[0]?.f;
  if (!nomeFilial) throw new Error(`Filial ${filial} não encontrada.`);
  const e: Escopo = { filial, nomeFilial, tickets: lista('tickets'), lancamentos: lista('lancamentos'), skus: lista('skus') };
  if (arg('pacote')) {
    const p = await buscarPacote(Number(arg('pacote')));
    if (!p?.b) throw new Error(`Pacote ${arg('pacote')} não encontrado em LJ_ETL_ARQUIVO.`);
    const pk = lerPacote(p.b, filial);
    e.tickets = [...new Set([...e.tickets, ...pk.tickets])];
    e.lancamentos = [...new Set([...e.lancamentos, ...pk.lancamentos])];
    e.skus = [...new Set([...e.skus, ...pk.linhas.map((l) => `${l.produto}:${l.cor}`)])];
  }
  const dados = await ler(e);
  fs.writeFileSync(salvar, JSON.stringify({ tiradaEm: new Date().toISOString(), escopo: e, dados }, null, 1));
  console.log(`Foto salva em ${salvar}`);
  console.log(`  tickets ${e.tickets.join(', ')} | lançamentos ${e.lancamentos.join(', ')} | ${e.skus.length} peça(s)`);
  for (const [t, rows] of Object.entries(dados)) console.log(`  ${t}: ${(rows as unknown[]).length}`);
}

main()
  .catch((e) => { console.error('ERRO:', e.message); process.exitCode = 1; })
  .finally(fechar);
