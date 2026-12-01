/**
 * PASSO 5 — Devolve para a fila um pacote da loja que ficou em ERRO no central e acompanha o
 * processamento. Ver docs/RUNBOOK_CONFERENCIA_PDV.md — LEIA ANTES.
 *
 *   npx tsx scripts/pdv/reprocessar-pacote.ts --arquivo=42749827              # só simula/analisa
 *   npx tsx scripts/pdv/reprocessar-pacote.ts --arquivo=42749827 --confirmar  # grava
 *
 * Como o Linx funciona (descoberto em 01/12/2026):
 *  - LJ_ETL_ARQUIVO.PROCESSADO: 1/2 = na fila; 3 = processado COM ERRO. Pacote de loja que entra
 *    com sucesso SOME da tabela (e LJ_ETL_ESTATISTICA_ARQUIVO.SUCESSO = 1).
 *  - Reprocessar = PROCESSADO 3 → 1. O serviço do central pega em ~1–3 min. É o que o
 *    "reprocessar este movimento" da mensagem do Linx pede.
 *  - ⚠️ O import é UPSERT: lançamento que já existe é SOBRESCRITO com a versão do pacote. Se um
 *    ticket do pacote mudou depois (ex.: foi cancelado na loja), ele VOLTA ao estado antigo.
 *    Por isso: foto antes (foto-vendas.ts), reprocessar, comparar e restaurar o que voltou.
 *
 * Travas do --confirmar: pacote tem de estar em PROCESSADO = 3; nenhum código de barra do
 * pacote pode faltar no central (senão falha de novo); e é obrigatório informar --foto=arquivo
 * de uma foto tirada com foto-vendas.ts (só confere que o arquivo existe).
 */
import fs from 'node:fs';
import { arg, brl, fechar, q } from './_comum';
import { barrasInexistentes, buscarPacote, lerPacote } from './_pacote';

const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const id = Number(arg('arquivo'));
  if (!id) throw new Error('Informe --arquivo=ID_ETL_ARQUIVO');
  const p = await buscarPacote(id);
  if (!p) throw new Error(`Arquivo ${id} não está em LJ_ETL_ARQUIVO (já processado com sucesso, ou ID errado).`);
  const fil = p.CODIGO_FILIAL.trim();
  const crit = await q<{ c: string }>(`SELECT TOP 1 CAST(CRITICA_PROCESSO AS VARCHAR(MAX)) c FROM LJ_ETL_PROCESSO WITH (NOLOCK)
    WHERE ID_ETL_ARQUIVO = ${id} ORDER BY ID_ETL_PROCESSO DESC`);
  console.log(`Arquivo ${id} — tipo ${p.ID_ETL_TIPO} — filial ${fil} — PROCESSADO ${p.PROCESSADO} — criado ${p.DATA_HORA_CRIACAO.toISOString().slice(0, 16).replace('T', ' ')}`);
  console.log(`Crítica: ${(crit[0]?.c ?? '(nenhuma)').replace(/\s+/g, ' ').slice(0, 500)}\n`);

  let faltando = 0;
  if (p.ID_ETL_TIPO === 6 && p.b) {
    const pk = lerPacote(p.b, fil);
    console.log(`Lançamentos ${pk.lancamentos.join(', ')} | tickets ${pk.tickets.join(', ')}`);
    for (const t of pk.tickets) {
      const c = await q<{ VALOR_PAGO: number; DATA_HORA_CANCELAMENTO: Date | null; DATA_PARA_TRANSFERENCIA: Date }>(`
        SELECT VALOR_PAGO, DATA_HORA_CANCELAMENTO, DATA_PARA_TRANSFERENCIA FROM LOJA_VENDA WITH (NOLOCK) WHERE CODIGO_FILIAL='${fil}' AND TICKET='${t}'`);
      if (!c[0]) { console.log(`  ${t}: não está no central → vai ENTRAR`); continue; }
      const mudou = c[0].DATA_PARA_TRANSFERENCIA > p.DATA_HORA_CRIACAO;
      console.log(`  ${t}: já existe (R$ ${brl(c[0].VALOR_PAGO)}${c[0].DATA_HORA_CANCELAMENTO ? ', CANCELADO' : ''}) → será SOBRESCRITO` +
        (mudou ? '  ⚠️ mudou DEPOIS do pacote: vai voltar ao estado antigo — restaurar pela foto (passo 6)' : ' (sem mudança posterior: deve ficar igual)'));
    }
    const miss = await barrasInexistentes(pk.linhas);
    faltando = miss.length;
    for (const l of miss) console.log(`  ❌ código de barra ${l.codigoBarra} (${l.produto} cor ${l.cor}) não existe no central — corrija ANTES (passo 3)`);
    // Trava do Linx: não altera venda anterior ao último ajuste da peça na filial.
    const nome = (await q<{ f: string }>(`SELECT RTRIM(FILIAL) f FROM FILIAIS WITH (NOLOCK) WHERE COD_FILIAL='${fil}'`))[0]?.f ?? '';
    const cond = [...new Set(pk.linhas.map((l) => `(PRODUTO='${l.produto}' AND COR_PRODUTO='${l.cor}')`))].join(' OR ') || '1=0';
    const trav = await q<{ p: string; c: string; d: Date }>(`SELECT RTRIM(PRODUTO) p, RTRIM(COR_PRODUTO) c, DATA_AJUSTE d FROM ESTOQUE_PRODUTOS WITH (NOLOCK)
      WHERE FILIAL='${nome.replace(/'/g, "''")}' AND (${cond}) AND DATA_AJUSTE >= '${p.DATA_HORA_CRIACAO.toISOString().slice(0, 10).replace(/-/g, '')}'`);
    for (const t of trav) console.log(`  ⚠️ ${t.p}/${t.c} teve ajuste de estoque em ${t.d.toISOString().slice(0, 10)}, depois da venda — o Linx vai recusar ("anterior ao Ajuste")`);
  }

  if (arg('confirmar') !== 'true') {
    console.log('\nSimulação. Para gravar: --confirmar --foto=<arquivo da foto-vendas.ts>');
    return;
  }
  if (p.PROCESSADO !== 3) throw new Error(`PROCESSADO = ${p.PROCESSADO}; só reprocesso pacote em erro (3).`);
  if (faltando) throw new Error('Há código de barra faltando no central — o pacote falharia de novo. Corrija antes.');
  const foto = arg('foto');
  if (!foto || !fs.existsSync(foto)) throw new Error('Tire a foto antes (foto-vendas.ts) e informe --foto=arquivo.json');

  const up = await q<{ n: number }>(`UPDATE LJ_ETL_ARQUIVO SET PROCESSADO = 1 WHERE ID_ETL_ARQUIVO = ${id} AND PROCESSADO = 3; SELECT @@ROWCOUNT n`);
  if (up[0]?.n !== 1) throw new Error('Não alterou o arquivo (mudou de estado no meio?).');
  console.log('\nArquivo devolvido para a fila. Aguardando o serviço do Linx (até 10 min)...');
  const t0 = Date.now();
  while (Date.now() - t0 < 600000) {
    await espera(15000);
    const a = await q<{ PROCESSADO: number }>(`SELECT PROCESSADO FROM LJ_ETL_ARQUIVO WITH (NOLOCK) WHERE ID_ETL_ARQUIVO = ${id}`);
    const seg = Math.round((Date.now() - t0) / 1000);
    if (!a.length) {
      const e = await q<{ SUCESSO: boolean }>(`SELECT TOP 1 SUCESSO FROM LJ_ETL_ESTATISTICA_ARQUIVO WITH (NOLOCK) WHERE ID_ETL_ARQUIVO = ${id} ORDER BY ID_ETL_ESTATISTICA_ARQUIVO DESC`);
      console.log(`${seg}s: processado — SUCESSO = ${e[0]?.SUCESSO}. Agora: foto-vendas.ts --comparar=${foto}`);
      return;
    }
    if (a[0].PROCESSADO === 3) {
      const c = await q<{ c: string }>(`SELECT TOP 1 CAST(CRITICA_PROCESSO AS VARCHAR(MAX)) c FROM LJ_ETL_PROCESSO WITH (NOLOCK) WHERE ID_ETL_ARQUIVO = ${id} ORDER BY ID_ETL_PROCESSO DESC`);
      console.log(`${seg}s: voltou a ERRO — ${(c[0]?.c ?? '').replace(/\s+/g, ' ').slice(0, 500)}`);
      return;
    }
    console.log(`${seg}s: PROCESSADO = ${a[0].PROCESSADO} (na fila)`);
  }
  console.log('Tempo esgotado — o serviço da ETL do central pode estar parado. Confira depois.');
}

main()
  .catch((e) => { console.error('ERRO:', e.message); process.exitCode = 1; })
  .finally(fechar);
