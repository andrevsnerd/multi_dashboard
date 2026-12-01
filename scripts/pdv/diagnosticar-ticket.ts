/**
 * PASSO 2 — Descobre POR QUE uma venda da loja não está na retaguarda. Só leitura.
 * Ver docs/RUNBOOK_CONFERENCIA_PDV.md.
 *
 *   npx tsx --conditions=react-server scripts/pdv/diagnosticar-ticket.ts --filial=000079 --inicio=2026-11-01 --fim=2026-11-30
 *
 * Varre os três cenários possíveis:
 *  (A) O pacote CHEGOU e o central RECUSOU  → LJ_ETL_ARQUIVO com PROCESSADO = 3 (erro).
 *      Mostra a crítica do Linx, abre o pacote, lista tickets/linhas e aponta código de barra
 *      que não existe no central. Correção na retaguarda + reprocessar (passos 3–6).
 *  (B) A LOJA SEGURA a venda               → LJ_ETL_LOG "Validação de Venda … não será enviada".
 *      O caixa nem manda. Correção é NA LOJA (pagamento/parcelas inconsistentes) ou suporte Linx.
 *  (C) O pacote NÃO CHEGOU                  → erros de upload (rede) no LJ_ETL_LOG. Normalmente
 *      a loja reenvia sozinha quando a conexão volta; se não, suporte Linx.
 * Também lista os buracos na numeração e o que o monitor de movimento do Linx diz deles.
 */
import { arg, brl, codFilial, dataSql, diaSeguinteSql, fechar, q } from './_comum';
import { barrasInexistentes, lerPacote } from './_pacote';

const linha = (t: string) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 70 - t.length))}`);

async function main() {
  const fil = codFilial(arg('filial') ?? '');
  const inicio = arg('inicio'), fim = arg('fim');
  if (!inicio || !fim) throw new Error('Informe --filial=000079 --inicio=AAAA-MM-DD --fim=AAAA-MM-DD');
  const ini = dataSql(inicio), fimEx = diaSeguinteSql(fim);
  const nome = (await q<{ f: string }>(`SELECT RTRIM(FILIAL) f FROM FILIAIS WITH (NOLOCK) WHERE COD_FILIAL='${fil}'`))[0]?.f;
  console.log(`Filial ${fil} ${nome ?? '(não achada em FILIAIS)'} — ${inicio} a ${fim}`);

  // ── buracos ───────────────────────────────────────────────────────────────
  linha('Buracos na numeração de ticket');
  const nums = (await q<{ t: number }>(`SELECT CAST(TICKET AS BIGINT) t FROM LOJA_VENDA WITH (NOLOCK)
    WHERE CODIGO_FILIAL='${fil}' AND DATA_VENDA >= '${ini}' AND DATA_VENDA < '${fimEx}' AND ISNUMERIC(TICKET)=1`))
    .map((r) => Number(r.t)).sort((a, b) => a - b);
  const tem = new Set(nums);
  const sequencial = nums.length > 0 && nums[nums.length - 1] - nums[0] + 1 <= nums.length * 3;
  const buracos: string[] = [];
  if (sequencial) for (let n = nums[0]; n <= nums[nums.length - 1]; n++) if (!tem.has(n)) buracos.push(String(n).padStart(8, '0'));
  if (!sequencial) console.log('Numeração não sequencial nesta loja (ex.: dia+hora) — buraco não se aplica.');
  else if (!buracos.length) console.log('Nenhum buraco. ✅');
  for (const b of buracos.slice(0, 20)) {
    const viz = await q<{ TICKET: string; DATA_DIGITACAO: Date; VENDEDOR: string }>(`
      SELECT TICKET, DATA_DIGITACAO, VENDEDOR FROM LOJA_VENDA WITH (NOLOCK)
      WHERE CODIGO_FILIAL='${fil}' AND TICKET IN ('${String(+b - 1).padStart(8, '0')}','${String(+b + 1).padStart(8, '0')}')`);
    const mon = await q<{ MENSAGEM: string; STATUS_MOVIMENTO: number }>(`SELECT TOP 1 STATUS_MOVIMENTO, MENSAGEM FROM LJ_ETL_MONITOR_DETALHES WITH (NOLOCK)
      WHERE CODIGO_FILIAL='${fil}' AND TICKET='${b}' ORDER BY ID DESC`);
    console.log(`  ${b}  entre: ${viz.map((v) => `${v.TICKET} ${v.DATA_DIGITACAO?.toISOString().slice(0, 16).replace('T', ' ')} vend ${v.VENDEDOR}`).join('  |  ')}`);
    if (mon[0]) console.log(`           monitor Linx: status ${mon[0].STATUS_MOVIMENTO} — ${mon[0].MENSAGEM}`);
  }

  // ── (A) pacotes recusados ─────────────────────────────────────────────────
  linha('(A) Pacotes da loja que chegaram e ficaram em ERRO (PROCESSADO = 3)');
  const presos = await q<{ ID_ETL_ARQUIVO: number; ID_ETL_TIPO: number; DESC_ETL_TIPO: string; DATA_HORA_CRIACAO: Date; b: Buffer }>(`
    SELECT a.ID_ETL_ARQUIVO, a.ID_ETL_TIPO, t.DESC_ETL_TIPO, a.DATA_HORA_CRIACAO,
           CAST(CAST(a.XML_ARQUIVO AS VARCHAR(MAX)) AS VARBINARY(MAX)) b
    FROM LJ_ETL_ARQUIVO a WITH (NOLOCK) JOIN LJ_LX_ETL_TIPO t WITH (NOLOCK) ON t.ID_ETL_TIPO = a.ID_ETL_TIPO
    WHERE a.CODIGO_FILIAL='${fil}' AND a.PROCESSADO = 3 AND t.ORIGEM = 1
    ORDER BY a.DATA_HORA_CRIACAO`);
  if (!presos.length) console.log('Nenhum. ✅');
  for (const p of presos) {
    const crit = await q<{ DATA_HORA_PROCESSO: Date; c: string }>(`SELECT TOP 1 DATA_HORA_PROCESSO, CAST(CRITICA_PROCESSO AS VARCHAR(MAX)) c
      FROM LJ_ETL_PROCESSO WITH (NOLOCK) WHERE ID_ETL_ARQUIVO = ${p.ID_ETL_ARQUIVO} ORDER BY ID_ETL_PROCESSO DESC`);
    console.log(`\n  📦 arquivo ${p.ID_ETL_ARQUIVO} — tipo ${p.ID_ETL_TIPO} ${p.DESC_ETL_TIPO} — criado ${p.DATA_HORA_CRIACAO.toISOString().slice(0, 16).replace('T', ' ')}`);
    console.log(`     crítica: ${(crit[0]?.c ?? '(sem crítica)').replace(/\s+/g, ' ').slice(0, 600)}`);
    if (p.ID_ETL_TIPO !== 6 || !p.b) continue;
    try {
      const pk = lerPacote(p.b, fil);
      console.log(`     lançamentos: ${pk.lancamentos.join(', ')}  |  tickets: ${pk.tickets.join(', ')}`);
      for (const t of pk.tickets) {
        const c = await q<{ VALOR_PAGO: number; DATA_HORA_CANCELAMENTO: Date | null; DATA_PARA_TRANSFERENCIA: Date }>(`
          SELECT VALOR_PAGO, DATA_HORA_CANCELAMENTO, DATA_PARA_TRANSFERENCIA FROM LOJA_VENDA WITH (NOLOCK) WHERE CODIGO_FILIAL='${fil}' AND TICKET='${t}'`);
        const st = !c[0] ? '❌ NÃO está no central'
          : `já está no central (R$ ${brl(c[0].VALOR_PAGO)}${c[0].DATA_HORA_CANCELAMENTO ? ', CANCELADO' : ''})` +
            (c[0].DATA_PARA_TRANSFERENCIA > p.DATA_HORA_CRIACAO ? ' ⚠️ MUDOU DEPOIS do pacote — reprocessar volta ao estado antigo' : '');
        console.log(`       ticket ${t}: ${st}`);
      }
      for (const l of await barrasInexistentes(pk.linhas)) {
        console.log(`     🔎 código de barra INEXISTENTE no central: ${l.codigoBarra} → ${l.produto} cor ${l.cor} (ticket ${l.ticket} item ${l.item}, valor ${l.valor}${l.valor === '0.00' ? ' = linha cancelada' : ''})`);
      }
    } catch (e) {
      console.log(`     (não consegui abrir o pacote: ${(e as Error).message})`);
    }
  }

  // ── (B) loja segura a venda ───────────────────────────────────────────────
  linha('(B) Vendas que o próprio caixa se recusa a enviar');
  const seg = await q<{ lanc: string; n: number; pri: Date; ult: Date; msg: string }>(`
    SELECT SUBSTRING(CAST(ERRO AS VARCHAR(MAX)), CHARINDEX('LANCAMENTO_CAIXA: [', CAST(ERRO AS VARCHAR(MAX))) + 19, 7) lanc,
           COUNT(*) n, MIN(DATA_HORA_LOG) pri, MAX(DATA_HORA_LOG) ult, MAX(LEFT(CAST(ERRO AS VARCHAR(MAX)), 400)) msg
    FROM LJ_ETL_LOG WITH (NOLOCK)
    WHERE CODIGO_FILIAL='${fil}' AND METODO LIKE '%Validação de Venda%' AND DATA_HORA_LOG >= DATEADD(DAY, -120, GETDATE())
    GROUP BY SUBSTRING(CAST(ERRO AS VARCHAR(MAX)), CHARINDEX('LANCAMENTO_CAIXA: [', CAST(ERRO AS VARCHAR(MAX))) + 19, 7)`);
  if (!seg.length) console.log('Nenhuma. ✅');
  for (const v of seg) console.log(`  lanç. ${v.lanc}: ${v.n} tentativas de ${v.pri.toISOString().slice(0, 10)} a ${v.ult.toISOString().slice(0, 16).replace('T', ' ')}\n     ${v.msg.replace(/\s+/g, ' ')}`);

  // ── (C) pacotes que não chegam ────────────────────────────────────────────
  linha('(C) Erros de envio/rede da loja (últimos 7 dias)');
  const up = await q<{ d: string; n: number }>(`SELECT CONVERT(CHAR(10), DATA_HORA_LOG, 120) d, COUNT(*) n FROM LJ_ETL_LOG WITH (NOLOCK)
    WHERE CODIGO_FILIAL='${fil}' AND METODO LIKE '%Upload%' AND DATA_HORA_LOG >= DATEADD(DAY, -7, GETDATE())
    GROUP BY CONVERT(CHAR(10), DATA_HORA_LOG, 120) ORDER BY 1`);
  console.log(up.length ? up.map((u) => `${u.d}: ${u.n}`).join('  ') + '\n  (falha de rede costuma se resolver sozinha — o caixa reenvia; só preocupa se houver buraco que não fecha)' : 'Nenhum. ✅');

  // ── erros de processamento por dia ───────────────────────────────────────
  linha('Erros de processamento de VENDA (tipo 6) e CAIXA (tipo 9) por dia');
  const est = await q<{ d: string; tipo: number; processados: number; erro: number }>(`
    SELECT CONVERT(CHAR(10), DATA_ESTATISTICA, 120) d, ID_ETL_TIPO tipo, SUM(QTDE_PROCESSADA) processados, SUM(QTDE_ERRO) erro
    FROM LJ_ETL_ESTATISTICA WITH (NOLOCK)
    WHERE CODIGO_FILIAL='${fil}' AND ID_ETL_TIPO IN (6, 9) AND DATA_ESTATISTICA >= '${ini}' AND DATA_ESTATISTICA < '${fimEx}' AND QTDE_ERRO > 0
    GROUP BY CONVERT(CHAR(10), DATA_ESTATISTICA, 120), ID_ETL_TIPO ORDER BY 1`);
  console.log(est.length ? est.map((e) => `${e.d} tipo ${e.tipo}: ${e.erro} erro(s)/${e.processados}`).join('\n') +
    '\n  (erro isolado que não deixou buraco nem pacote preso já foi resolvido em reenvio)' : 'Nenhum. ✅');
}

main()
  .catch((e) => { console.error('ERRO:', e.message); process.exitCode = 1; })
  .finally(fechar);
