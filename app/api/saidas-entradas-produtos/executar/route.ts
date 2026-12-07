import { NextResponse } from 'next/server';
import { getConnectionPool } from '@/lib/db/connection';
import { shouldUseProxy, ProxyPool } from '@/lib/db/proxy';
import { findUserByUsername } from '@/lib/auth/users-store';
import { readOnlyBlock } from '@/lib/auth/route-guards';
import { getPermissaoByUsername } from '@/lib/utils/transferencia-permissoes-store';
import { resolveResponsavelLinx } from '@/lib/server/responsavel-linx';
import { setDestinoRomaneio } from '@/lib/utils/destino-romaneio-store';
import {
  insertTransferenciasPendentes,
  type TransferenciaPendenteInsert,
} from '@/lib/utils/transferencia-pendente-store';
import { executeSaidaLote, executeEntradaLote } from '@/lib/saida-entrada-executor';
import {
  buscarDefeitoDoDia,
  isSaidaDeDefeito,
  mensagemTravaDefeito,
  podeIgnorarTravaDefeito,
} from '@/lib/server/trava-defeito';
import { mensagemTravaInventario, verificarTravaInventario } from '@/lib/server/trava-inventario';
import { mensagemTravaEstoqueNegativo, verificarSaldoSaida } from '@/lib/server/trava-estoque-negativo';
import { montarObsOperacao } from '@/lib/server/obs-operacao';
import { verificarConfirmacaoDentroDoRomaneio } from '@/lib/server/trava-confirmacao-acima-romaneio';
import { verificarConferenciaIntegral } from '@/lib/server/trava-conferencia-integral';
import { canRevisarConferencia } from '@/lib/auth/permissions';
import {
  carregarGrades,
  preencherTamanhosPelaSaida,
  tamanhoEfetivo,
  validarTamanhos,
} from '@/lib/server/grade-produto';
import {
  buscarEntradaJaFeita,
  mensagemEntradaDuplicada,
  observacaoComReferencia,
} from '@/lib/server/trava-entrada-duplicada';
import {
  buscarEntradaDiretaRepetida,
  mensagemEntradaDiretaRepetida,
} from '@/lib/server/trava-entrada-direta-repetida';
import { furtoPrecisaAprovacao, isTipoFurto } from '@/lib/server/furto-pendente';
import { criarSolicitacaoFurto } from '@/lib/utils/furto-pendente-store';
import { getActiveFilial } from '@/lib/config/company';
import { resolveCompanyDynamic } from '@/lib/config/company-server';
import type { CompanyConfig } from '@/lib/config/company';

interface ItemOperacao {
  produto: string;
  corProduto: string | null;
  quantidade: number;
  /** Posição da grade (1..48). Obrigatório em peça P/M/G (ver lib/server/grade-produto.ts). */
  tamanho?: number | null;
}

/**
 * Metadados opcionais para registrar a saída no histórico de transferências
 * (tela Controle de Transferências). Quando presente em uma operação `saida` do
 * tipo TRANSFERENCIA ENTRE LOJAS, gravamos uma linha em `transferencia_pendente`
 * por item, ligada ao romaneio gerado. O JOIN com `romaneio_item_confirmado`
 * deriva o status (pendente/confirmada) na leitura.
 */
interface ControleTransferenciaItemMeta {
  produto: string;
  corCodigo: string | null;
  corDescricao: string | null;
  descricao: string | null;
  codigoBarra: string | null;
  origemLabel: string | null;
  destinoLabel: string | null;
  itemKey: string;
  quantidade: number;
}

interface SaidaEntradaRequest {
  tipoOperacao: 'saida' | 'entrada';
  filial: string;
  filialDestino?: string | null;
  itens: ItemOperacao[];
  tipoRomaneio?: string;
  responsavel?: string;
  observacao?: string | null;
  companyKey?: string;
  registrarTransferenciaPendente?: {
    items: ControleTransferenciaItemMeta[];
  };
  /**
   * Entrada que CONFIRMA um romaneio de saída (tela Romaneios / Defeitos). Quando
   * vem, a trava de inventário do destino é conferida antes de gerar a entrada.
   */
  romaneioReferencia?: { romaneio: string; filialOrigem: string; dataRomaneio?: string } | null;
  /** Tela que fez a operação — vai no OBS do romaneio (ver lib/server/obs-operacao.ts). */
  origemTela?: string | null;
  /**
   * Romaneio que a trava de entrada direta repetida apontou e o operador disse
   * que é OUTRA nota. Pula a trava e fica registrado no OBS.
   */
  repeticaoConfirmada?: string | null;
}

/**
 * Entradas de saída em andamento neste processo (filial|saída|origem). Segura o
 * duplo clique / duas abas enquanto a 1ª ainda grava — a trava do banco só vê a
 * entrada depois que ela existe.
 */
const entradasEmAndamento = new Set<string>();

function isTransferenciaEntreLojas(tipoRomaneio: string): boolean {
  const normalized = (tipoRomaneio || '')
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  return normalized.includes('TRANSFERENCIA ENTRE LOJAS');
}

function normalizeFilialKey(value: string): string {
  return (value || '')
    .trim()
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');
}

function isDisplayOnlyFilialInput(
  company: CompanyConfig | null,
  filial: string
): boolean {
  if (!company) return false;

  const raw = normalizeFilialKey(filial);
  if (!raw) return false;

  const operationalNames = new Set<string>();
  const addOperational = (value?: string | null) => {
    const normalized = normalizeFilialKey(value || '');
    if (normalized) operationalNames.add(normalized);
  };

  for (const filialName of company.filialFilters.inventory ?? []) {
    addOperational(filialName);
  }

  for (const [canonical, members] of Object.entries(company.filialGroups ?? {})) {
    addOperational(canonical);
    for (const member of members) addOperational(member);
  }

  for (const [from, to] of Object.entries(company.activeFilials ?? {})) {
    addOperational(from);
    addOperational(to);
  }

  if (operationalNames.has(raw)) return false;

  return Object.entries(company.filialDisplayNames ?? {}).some(([erpName, displayLabel]) => {
    return normalizeFilialKey(displayLabel) === raw && normalizeFilialKey(erpName) !== raw;
  });
}

async function getActiveFilialForRequest(companyKey: string | undefined, filial: string): Promise<string> {
  const preferredCompany = await resolveCompanyDynamic(companyKey);
  if (preferredCompany) {
    return getActiveFilial(preferredCompany, filial);
  }

  for (const key of ['nerd', 'scarfme']) {
    const company = await resolveCompanyDynamic(key);
    const active = getActiveFilial(company, filial);
    if (active !== filial.trim()) return active;
  }

  return filial.trim();
}

export async function POST(request: Request) {
  try {
    const username = request.headers.get('x-auth-username')?.trim();
    const readOnly = await readOnlyBlock(username);
    if (readOnly) return readOnly;
    const body = (await request.json()) as SaidaEntradaRequest;
    const {
      tipoOperacao,
      filial,
      filialDestino = null,
      itens,
      tipoRomaneio = tipoOperacao === 'saida' ? 'TRANSFERENCIA' : 'ENTRADA AVULSA',
      observacao = null,
      companyKey,
      registrarTransferenciaPendente = null,
    } = body;

    // Validar dados
    if (!filial || !tipoOperacao || !itens || itens.length === 0) {
      return NextResponse.json(
        { error: 'Dados inválidos para operação' },
        { status: 400 }
      );
    }

    for (const item of itens) {
      if (!item.produto || item.quantidade <= 0) {
        return NextResponse.json(
          { error: 'Dados inválidos: cada item precisa de produto e quantidade > 0' },
          { status: 400 }
        );
      }
    }

    if (tipoOperacao !== 'saida' && tipoOperacao !== 'entrada') {
      return NextResponse.json(
        { error: 'tipoOperacao deve ser "saida" ou "entrada"' },
        { status: 400 }
      );
    }

    const preferredCompany = await resolveCompanyDynamic(companyKey);

    if (isDisplayOnlyFilialInput(preferredCompany, filial.trim())) {
      return NextResponse.json(
        { error: 'A filial enviada é um rótulo visual do grupo. A operação exige a filial operacional real.' },
        { status: 400 }
      );
    }

    if (filialDestino && isDisplayOnlyFilialInput(preferredCompany, filialDestino.trim())) {
      return NextResponse.json(
        { error: 'A filial destino enviada é um rótulo visual do grupo. A operação exige a filial operacional real.' },
        { status: 400 }
      );
    }

    const filialTrim = await getActiveFilialForRequest(companyKey, filial.trim());
    const filialDestinoTrim = filialDestino
      ? await getActiveFilialForRequest(companyKey, filialDestino.trim())
      : filialDestino;

    if (tipoOperacao === 'saida' && isTransferenciaEntreLojas(tipoRomaneio) && !filialDestinoTrim) {
      return NextResponse.json(
        { error: 'Filial destino é obrigatória para romaneio do tipo TRANSFERENCIA ENTRE LOJAS.' },
        { status: 400 }
      );
    }

    if (!username) {
      return NextResponse.json(
        { error: 'Usuário não identificado. Faça login novamente.' },
        { status: 401 }
      );
    }

    const user = await findUserByUsername(username);
    if (!user) {
      return NextResponse.json(
        { error: 'Usuário não encontrado' },
        { status: 403 }
      );
    }

    // DEVOLUÇÃO DE PEDIDO, por enquanto (regra do dono, 07/12/2026): só entrada
    // na NERD MATRIZ e só logística/admin. A tela esconde o tipo fora disso.
    if (normalizeFilialKey(tipoRomaneio) === 'DEVOLUCAO DE PEDIDO') {
      const liberado =
        tipoOperacao === 'entrada' &&
        companyKey?.trim().toLowerCase() === 'nerd' &&
        normalizeFilialKey(filialTrim) === 'NERD' &&
        (user.role === 'logistica' || user.role === 'admin');
      if (!liberado) {
        return NextResponse.json(
          { error: 'DEVOLUÇÃO DE PEDIDO só pode ser usada na entrada da NERD MATRIZ, pela logística.' },
          { status: 403 }
        );
      }
    }

    const permissao = await getPermissaoByUsername(user.username);

    if (user.role !== 'admin') {
      if (!permissao) {
        return NextResponse.json(
          { error: 'Sem permissão para realizar esta operação. Configure o perfil em Admin.' },
          { status: 403 }
        );
      }
      const listaDaOperacao = tipoOperacao === 'saida'
        ? permissao.filiaisOrigem
        : permissao.filiaisDestino;
      // Filiais adicionais valem para saída E entrada: são filiais onde o usuário opera
      // (ex.: logística da NERD que também dá entrada/saída em NERD DEFEITOS).
      const adicionaisAtivas = await Promise.all(
        (permissao.filiaisAdicionais ?? []).map((p) =>
          getActiveFilialForRequest(companyKey, (p || '').trim())
        )
      );
      const filialOk =
        listaDaOperacao.length === 0 ||
        (await Promise.all(
          listaDaOperacao.map((p) => getActiveFilialForRequest(companyKey, (p || '').trim()))
        )).some((a) => a === filialTrim) ||
        adicionaisAtivas.some((a) => a === filialTrim);
      if (!filialOk) {
        return NextResponse.json(
          { error: 'Sem permissão para esta filial.' },
          { status: 403 }
        );
      }
    }

    /**
     * TRAVA DE DEFEITO — UM romaneio de saída de defeito por filial por dia.
     * Ver `lib/server/trava-defeito.ts`. Fica DEPOIS da checagem de permissão e
     * ANTES de gerar o romaneio; a tela só espelha o aviso, o bloqueio é aqui.
     * Se a consulta falhar, deixamos passar (fail-open): trava não pode derrubar
     * a operação de defeito por indisponibilidade do banco.
     */
    if (
      tipoOperacao === 'saida' &&
      !podeIgnorarTravaDefeito(user.role) &&
      isSaidaDeDefeito({ companyKey, tipoRomaneio, filialDestino: filialDestinoTrim })
    ) {
      let defeitoDoDia = null;
      try {
        defeitoDoDia = await buscarDefeitoDoDia(companyKey, filialTrim);
      } catch (travaError) {
        console.error('Erro ao verificar trava de romaneio de defeito do dia', travaError);
      }
      if (defeitoDoDia) {
        return NextResponse.json(
          {
            error: mensagemTravaDefeito(defeitoDoDia),
            travaDefeito: true,
            romaneioExistente: defeitoDoDia,
          },
          { status: 409 }
        );
      }
    }

    // TRAVA DE INVENTÁRIO — confirmar saída anterior ao último inventário do
    // destino somaria peça já contada. Ver lib/server/trava-inventario.ts.
    if (tipoOperacao === 'entrada' && body.romaneioReferencia?.romaneio) {
      const trava = await verificarTravaInventario({
        companyKey,
        filialDestino: filialTrim,
        dataRomaneio: body.romaneioReferencia.dataRomaneio,
      }).catch((e) => {
        console.error('Erro ao verificar trava de inventário', e);
        return null;
      });
      if (trava) {
        return NextResponse.json(
          { error: mensagemTravaInventario(trava), travaInventario: trava },
          { status: 409 }
        );
      }
    }

    // Responsável: sempre o usuário do LINX atrelado ao login (resolveResponsavelLinx).
    // O valor enviado pelo cliente é completamente ignorado.
    const responsavelFinal = await resolveResponsavelLinx(username);
    // A entrada normalmente nasce sem TIPO_ROMANEIO (ver executeEntradaLote). Só gravamos
    // tipos que EXISTEM em ESTOQUE_ROMANEIO_TIPO, senão o trigger do Linx aborta.
    // DEVOLUÇÃO DE PEDIDO (cadastrado em 07/12/2026) precisa ficar gravado para a
    // devolução do cliente ser identificável no romaneio.
    const gravarTipoNerdProducao =
      tipoOperacao === 'entrada' &&
      ((companyKey?.trim().toLowerCase() === 'nerd' &&
        normalizeFilialKey(tipoRomaneio) === 'NERD PRODUCAO') ||
        normalizeFilialKey(tipoRomaneio) === 'DEVOLUCAO DE PEDIDO');

    // TRAVA DE ENTRADA DUPLICADA — a mesma saída não entra duas vezes no destino.
    // Ver lib/server/trava-entrada-duplicada.ts.
    const ref = tipoOperacao === 'entrada' ? body.romaneioReferencia ?? null : null;
    const chaveAndamento = ref?.romaneio
      ? `${normalizeFilialKey(filialTrim)}|${ref.romaneio.trim()}|${normalizeFilialKey(ref.filialOrigem)}`
      : null;
    if (chaveAndamento) {
      if (entradasEmAndamento.has(chaveAndamento)) {
        return NextResponse.json(
          {
            error: `A entrada da saída ${ref!.romaneio.trim()} já está sendo gravada. Aguarde e atualize a tela antes de tentar de novo.`,
            code: 'ENTRADA_EM_ANDAMENTO',
          },
          { status: 409 }
        );
      }
      let jaFeita = null;
      try {
        jaFeita = await buscarEntradaJaFeita({
          companyKey: companyKey ?? '',
          filialDestino: filialTrim,
          romaneioSaida: ref!.romaneio,
          filialOrigem: ref!.filialOrigem,
          dataRomaneio: ref!.dataRomaneio,
          itens,
        });
      } catch (travaError) {
        // Fail-open, como as outras travas: indisponibilidade não pode impedir a entrada.
        console.error('Erro ao verificar entrada duplicada', travaError);
      }
      if (jaFeita) {
        return NextResponse.json(
          {
            error: mensagemEntradaDuplicada(jaFeita, ref!.romaneio.trim()),
            code: 'ENTRADA_DUPLICADA',
            entradaExistente: jaFeita,
          },
          { status: 409 }
        );
      }
    }

    // TAMANHO — peça P/M/G exige o tamanho; ele vai para a coluna certa da grade
    // (SA_n / EN_n) em vez de tudo cair no tamanho base (P). Entrada que confirma
    // uma saída e veio sem tamanho copia o da própria saída quando não há dúvida.
    // Ver lib/server/grade-produto.ts.
    const grades = await carregarGrades(itens.map((it) => it.produto));
    let itensComTamanho: ItemOperacao[] = itens;
    if (tipoOperacao === 'entrada' && ref?.romaneio && ref.filialOrigem) {
      itensComTamanho = await preencherTamanhosPelaSaida(itens, grades, ref.romaneio, ref.filialOrigem);
    }
    const erroTamanho = validarTamanhos(itensComTamanho, grades);
    if (erroTamanho) {
      return NextResponse.json({ error: erroTamanho, code: 'TAMANHO_OBRIGATORIO' }, { status: 400 });
    }
    const itensGravar = itensComTamanho.map((it) => ({ ...it, tamanho: tamanhoEfetivo(it, grades) }));

    // TRAVA DE ENTRADA DIRETA REPETIDA — a mesma lista não vira dois romaneios
    // (836272 × 836273). Ver lib/server/trava-entrada-direta-repetida.ts.
    const repeticaoConfirmada = (body.repeticaoConfirmada || '').trim() || null;
    if (tipoOperacao === 'entrada' && !ref?.romaneio && !repeticaoConfirmada) {
      let repetida = null;
      try {
        repetida = await buscarEntradaDiretaRepetida({ filial: filialTrim, itens: itensGravar });
      } catch (travaError) {
        // Fail-open, como as outras travas: indisponibilidade não pode impedir a entrada.
        console.error('Erro ao verificar entrada direta repetida', travaError);
      }
      if (repetida) {
        return NextResponse.json(
          {
            error: mensagemEntradaDiretaRepetida(repetida),
            code: 'ENTRADA_DIRETA_REPETIDA',
            repeticao: repetida,
          },
          { status: 409 }
        );
      }
    }

    // TRAVA — confirmação de saída nunca passa do romaneio (item, quantidade e
    // tamanho). Ver lib/server/trava-confirmacao-acima-romaneio.ts.
    if (tipoOperacao === 'entrada' && ref?.romaneio && ref.filialOrigem) {
      let acima: string | null = null;
      try {
        acima = await verificarConfirmacaoDentroDoRomaneio({
          romaneioSaida: ref.romaneio,
          filialOrigem: ref.filialOrigem,
          itens: itensComTamanho,
          grades,
        });
      } catch (travaError) {
        // Fail-open, como as outras travas: a tela já não deixa passar do romaneio.
        console.error('Erro ao verificar confirmação acima do romaneio', travaError);
      }
      if (acima) {
        return NextResponse.json({ error: acima, code: 'ACIMA_DO_ROMANEIO' }, { status: 409 });
      }
    }

    // TRAVA — a loja não altera estoque pela conferência: a entrada de uma saída
    // é sempre completa, como saiu (regra 04/12/2026, qualquer origem). Diferença
    // de contagem vira sinalização para a logística (romaneio-revisao-store).
    // Logística/admin passam. Ver lib/server/trava-conferencia-integral.ts.
    if (tipoOperacao === 'entrada' && ref?.romaneio && ref.filialOrigem && !canRevisarConferencia(user.role)) {
      let parcial: string | null = null;
      try {
        parcial = await verificarConferenciaIntegral({
          romaneioSaida: ref.romaneio,
          filialOrigem: ref.filialOrigem,
          itens: itensComTamanho,
          grades,
        });
      } catch (travaError) {
        // Fail-open, como as outras travas: a tela já manda a parcial para a revisão.
        console.error('Erro ao verificar conferência integral', travaError);
      }
      if (parcial) {
        return NextResponse.json({ error: parcial, code: 'CONFERENCIA_PARCIAL' }, { status: 409 });
      }
    }

    // TRAVA DE ESTOQUE NEGATIVO — filial com PERMITE_EST_NEGATIVO = 0 no Linx
    // (ex.: NERD matriz) não sai além do saldo. Ver lib/server/trava-estoque-negativo.ts.
    if (tipoOperacao === 'saida') {
      const travaSaldo = await verificarSaldoSaida(filialTrim, itensGravar);
      if (travaSaldo) {
        return NextResponse.json(
          { error: mensagemTravaEstoqueNegativo(travaSaldo), travaEstoqueNegativo: travaSaldo },
          { status: 409 }
        );
      }
    }

    // FURTO DA LOJA — não sai na hora: vira solicitação para a logística aprovar
    // (regra 07/12/2026). Na aprovação a saída é gravada no nome do responsável
    // desta filial. Ver lib/server/furto-pendente.ts.
    if (tipoOperacao === 'saida' && isTipoFurto(tipoRomaneio) && furtoPrecisaAprovacao(user.role)) {
      if (!companyKey) {
        return NextResponse.json({ error: 'Empresa não informada.' }, { status: 400 });
      }
      const solicitacao = await criarSolicitacaoFurto({
        companyKey,
        filial: filialTrim,
        itens: itensGravar.map((it) => ({
          produto: it.produto,
          corProduto: it.corProduto,
          quantidade: it.quantidade,
          tamanho: it.tamanho ?? null,
        })),
        observacao,
        solicitante: user.username,
        responsavelLinx: responsavelFinal,
      });
      return NextResponse.json({
        success: true,
        pendente: true,
        solicitacaoId: solicitacao.id,
        message: 'Saída por furto enviada para a logística aprovar. O estoque só sai quando ela aprovar.',
      });
    }

    // OBS documentado (lib/server/obs-operacao.ts): de onde, para onde, quanto,
    // tela, quem e quando — é o que aparece no Extrato de Produto. O texto do
    // operador vem primeiro.
    const tela =
      (body.origemTela || '').trim() ||
      (ref?.romaneio
        ? 'Romaneios (confirmacao)'
        : registrarTransferenciaPendente
          ? 'Controle de Transferencias'
          : 'Saidas e Entradas');
    const obsDocumentada = montarObsOperacao({
      operacao: tipoOperacao,
      tipoRomaneio,
      filial: filialTrim,
      filialDestino: filialDestinoTrim,
      origem: ref?.filialOrigem ?? null,
      romaneioSaida: ref?.romaneio ?? null,
      itens: itensGravar,
      tela,
      usuario: username,
      responsavelLinx: responsavelFinal,
      obsUsuario: repeticaoConfirmada
        ? [
            (observacao || '').trim(),
            `REGISTRADA COMO ENTRADA NOVA APESAR DE REPETIR O ROMANEIO ${repeticaoConfirmada} (CONFIRMADO POR ${username})`,
          ].filter(Boolean).join('\n')
        : observacao,
    });

    const pool = shouldUseProxy() ? new ProxyPool() : await getConnectionPool();
    if (chaveAndamento) entradasEmAndamento.add(chaveAndamento);
    let result;
    try {
      result = tipoOperacao === 'saida'
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ? await executeSaidaLote(pool, { itens: itensGravar, filial: filialTrim, filialDestino: filialDestinoTrim, tipoRomaneio, responsavel: responsavelFinal, observacao: obsDocumentada } as any)
        : await executeEntradaLote(pool, {
            itens: itensGravar,
            filial: filialTrim,
            tipoRomaneio,
            responsavel: responsavelFinal,
            // Entrada de uma saída leva o vínculo no OBS: é a prova que a trava
            // de duplicata procura (o Linx não liga a entrada avulsa à saída).
            observacao: ref?.romaneio
              ? observacaoComReferencia(obsDocumentada, ref.romaneio, ref.filialOrigem)
              : obsDocumentada,
            gravarTipoRomaneio: gravarTipoNerdProducao,
          });
    } finally {
      if (chaveAndamento) entradasEmAndamento.delete(chaveAndamento);
    }

    if (tipoOperacao === 'saida' && companyKey && filialDestinoTrim && result.romaneio) {
      try {
        await setDestinoRomaneio(companyKey, result.romaneio, filialTrim, filialDestinoTrim);
      } catch (destinoError) {
        console.error('Erro ao salvar destino auxiliar do romaneio', destinoError);
      }

      // Histórico para a tela "Controle de Transferências". Falha aqui é logada
      // mas não desfaz a saída — o romaneio já foi gerado no ERP.
      if (registrarTransferenciaPendente?.items?.length) {
        try {
          const itemsToInsert: TransferenciaPendenteInsert[] =
            registrarTransferenciaPendente.items.map((meta) => ({
              itemKey: meta.itemKey,
              produto: meta.produto,
              corDescricao: meta.corDescricao,
              corCodigo: meta.corCodigo,
              descricao: meta.descricao,
              codigoBarra: meta.codigoBarra,
              origemCanonico: filialTrim,
              destinoCanonico: filialDestinoTrim,
              origemLabel: meta.origemLabel,
              destinoLabel: meta.destinoLabel,
              romaneioSaida: result.romaneio,
              quantidade: Math.max(1, Math.floor(meta.quantidade)),
            }));
          await insertTransferenciasPendentes(
            companyKey,
            result.romaneio,
            username,
            itemsToInsert
          );
        } catch (registerError) {
          console.error('Erro ao registrar transferência pendente', registerError);
        }
      }
    }

    return NextResponse.json({
      success: true,
      romaneio: result.romaneio,
      message: result.message,
    });
  } catch (error: unknown) {
    console.error('Erro ao executar operação', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Erro ao executar operação' },
      { status: 500 }
    );
  }
}
