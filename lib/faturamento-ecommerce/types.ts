import type { EmpresaFat } from "./config";

export interface Opcao {
  value: string;
  label: string;
}

export interface FatLookups {
  empresa: EmpresaFat;
  /**
   * Filiais emissoras da empresa, com a série e o último número usado. A principal
   * (a que emitiu NF de e-commerce por último) vem primeiro.
   */
  filiaisNota: FilialNotaOpcao[];
  /** Filial principal (regra do rodízio: a que emitiu NF de e-commerce por último). */
  filialNotaPadrao: string;
  naturezas: Opcao[];
  condicoesPgto: Opcao[];
  tabelasPreco: Opcao[];
  transportadoras: Opcao[];
  tiposFrete: Opcao[];
  conceitos: Opcao[];
  pontualidades: Opcao[];
  tiposCliente: Opcao[];
  filiaisCliente: Opcao[];
  representantes: Opcao[];
  regioes: Opcao[];
  infoPgto: Opcao[];
  proximoCodigoCliente: string;
  /** Naturezas que cada filial emissora já usou, com contagens e padrões (catalogo.ts). */
  catalogo: CatalogoNotas;
  /** Função do usuário pode gravar no Linx (preenchido pela rota). */
  podeGravar?: boolean;
}

export interface FilialNotaOpcao {
  filial: string;
  serie: string;
  ultimoNumero: string;
  uf: string;
  ultimaEmissao: string | null;
  /** Fora do rodízio do e-commerce (ex.: Matriz da Scarf Me) — nunca vira a principal. */
  extra: boolean;
  rotulo: string | null;
  /** Simples Nacional (pernas do e-commerce). A Matriz é regime normal (ICMS/PIS/COFINS), declarado no config. */
  simples: boolean;
  naturezaDentroUf: string;
  naturezaForaUf: string;
}

export interface EnderecoFat {
  cep: string;
  endereco: string;
  numero: string;
  complemento: string;
  bairro: string;
  cidade: string;
  uf: string;
  codMunicipioIbge: string;
}

export interface ClienteFatListItem {
  codigo: string;
  nomeClifor: string;
  razaoSocial: string;
  cpfCnpj: string;
  cidade: string;
  uf: string;
  filial: string;
  tipo: string;
  cadastramento: string | null;
  /** Última NF emitida para o cliente (qualquer filial). */
  ultimaNf: string | null;
  ultimaNfFilial: string | null;
  ultimaNfEmissao: string | null;
  /** O cadastro está em FORNECEDORES. */
  ehFornecedor?: boolean;
  /** O cadastro está em CLIENTES_ATACADO (fornecedor puro não está). */
  ehCliente?: boolean;
}

export interface ClienteFatDetalhe {
  codigo: string;
  nomeClifor: string;
  razaoSocial: string;
  cpfCnpj: string;
  pessoaJuridica: boolean;
  rgIe: string;
  indicadorFiscal: string;
  endereco: EnderecoFat;
  enderecoEntregaDiferente: boolean;
  ddd: string;
  telefone: string;
  email: string;
  emailNfe: string;
  filial: string;
  tipo: string;
  conceito: string;
  pontualidade: string;
  transportadora: string;
  condicaoPgto: string;
  codigoTabPreco: string;
  contaContabil: string;
  regiao: string;
  representante: string;
  cadastramento: string | null;
  /** O cliente é uma filial/loja do grupo (NF de abastecimento: 100.08 da Matriz). */
  ehFilial?: boolean;
  /** Marcações do cadastro em FORNECEDORES; null = o cadastro não é fornecedor no Linx. */
  fornecedor?: FornecedorFlags | null;
}

/** Caixas "Fornece …" da aba Compl. 2 do cadastro de fornecedor do Linx (tabela FORNECEDORES). */
export interface FornecedorFlags {
  materiais: boolean;
  materialConsumo: boolean;
  produtoAcabado: boolean;
  outros: boolean;
  beneficiador: boolean;
}

export interface ClienteFatInput {
  /** WEB (padrão) ou CORPORATIVO — PERFIS_CLIENTE_PF. */
  perfil?: string;
  razaoSocial: string;
  /** Opcional: nome curto (25). Vazio = 25 primeiros caracteres da razão. */
  nomeClifor?: string;
  cpfCnpj: string;
  rgIe?: string;
  endereco: EnderecoFat;
  ddd?: string;
  telefone?: string;
  email?: string;
  emailNfe?: string;
  filial?: string;
  tipo?: string;
  conceito?: string;
  pontualidade?: string;
  transportadora?: string;
  condicaoPgto?: string;
  codigoTabPreco?: string;
  contaContabil?: string;
  regiao?: string;
  representante?: string;
  /** Cadastrar mesmo existindo outro cliente com o mesmo CPF. */
  forcar?: boolean;
}

/**
 * Cadastro PJ (CNPJ) — fluxo separado do cadastro de pessoa física do site, com perfil
 * WEB ou CORPORATIVO (PERFIS_CLIENTE_PJ). Tudo editável; vazio = padrão do perfil /
 * de PADROES[e].clientePj.
 */
export interface ClientePjFatInput {
  /** WEB (padrão) ou CORPORATIVO — define indicador de venda e agrupamento de itens. */
  perfil?: string;
  cnpj: string;
  razaoSocial: string;
  /** Nome no Linx (NOME_CLIFOR, 25). Vazio = 25 primeiros caracteres da razão social. */
  nomeFantasia?: string;
  /** Vazio = ISENTO. */
  inscricaoEstadual?: string;
  indicadorFiscal?: string;
  tipoTributacao?: string;
  inscricaoMunicipal?: string;
  suframa?: string;
  endereco: EnderecoFat;
  /** null = igual ao principal. */
  cobranca?: EnderecoFat | null;
  entrega?: EnderecoFat | null;
  ddd?: string;
  telefone?: string;
  ddd2?: string;
  telefone2?: string;
  email?: string;
  emailNfe?: string;
  filial?: string;
  tipo?: string;
  conceito?: string;
  pontualidade?: string;
  transportadora?: string;
  condicaoPgto?: string;
  codigoTabPreco?: string;
  contaContabil?: string;
  regiao?: string;
  representante?: string;
  limiteCredito?: number;
  observacao?: string;
  /** Cadastrar mesmo existindo outro cliente com o mesmo CNPJ. */
  forcar?: boolean;
}

/** Dados da BrasilAPI para autopreencher o cadastro PJ. */
export interface CnpjConsulta {
  razaoSocial: string;
  nomeFantasia: string;
  cep: string;
  endereco: string;
  numero: string;
  complemento: string;
  bairro: string;
  cidade: string;
  uf: string;
  ddd: string;
  telefone: string;
  email: string;
  situacao: string;
}

export interface ClienteAtualizacaoInput {
  endereco: EnderecoFat;
  ddd?: string;
  telefone?: string;
  email?: string;
  emailNfe?: string;
  regiao?: string;
}

export interface ProdutoFatOpcao {
  produto: string;
  descricao: string;
  cor: string;
  descCor: string;
  /** Posição na grade (1..48). */
  tamanho: number;
  tamanhoLabel: string;
  codigoBarra: string | null;
  preco: number;
  estoque: number | null;
}

export interface NotaItemInput {
  produto: string;
  cor: string;
  tamanho: number;
  qtde: number;
  preco: number;
  /**
   * Linha da NF (como foi digitada no form do Linx: uma linha = um produto × cor com seus
   * tamanhos). Itens com o mesmo número formam uma linha só. Vazio = uma linha por produto × cor
   * (como saem 99% das NFs).
   */
  linha?: number;
  /** FATURAMENTO_ITEM.OBS_ITEM — observação do item (vai no XML como informação adicional do produto). */
  obs?: string;
  /**
   * NF de pedido de venda (`NotaInput.pedidoLinx`): a linha do pedido que este item fatura
   * (VENDAS_PRODUTO.ENTREGA em ISO 8601 e ITEM_PEDIDO, como o detalhe do pedido devolve). Vazio com
   * uma linha só do produto × cor no pedido = essa linha.
   */
  pedidoEntrega?: string;
  pedidoItem?: string;
  /** NF de pedido: item fora do pedido — sai na mesma NF como avulso ("NF SEM PEDIDO"). */
  avulso?: boolean;
}

export interface NotaInput {
  empresa: EmpresaFat;
  filial: string;
  natureza: string;
  clienteCodigo: string;
  condicaoPgto: string;
  tipoFrete: string;
  transportadora: string;
  transpRedespacho: string;
  frete: number;
  seguro: number;
  /** "percentual" grava PORC_DESCONTO digitado; "valor" grava o valor e calcula o %. */
  descontoModo: "percentual" | "valor";
  descontoPercentual: number;
  descontoValor: number;
  /**
   * Desconto na condição de pagamento (2º desconto do form do Linx, sobre o valor já com o 1º):
   * em % (valor = base × % truncado) ou em R$ (% gravado = valor ÷ base, arredondado).
   */
  descontoCondModo?: "percentual" | "valor";
  descontoCondPercentual?: number;
  descontoCondValor?: number;
  pesoLiquido: number;
  pesoBruto: number;
  volumes: number;
  tipoVolume: string;
  infoPgto: string;
  /** FATURAMENTO.OBS — nº do pedido do site (#1710). */
  obs: string;
  itens: NotaItemInput[];
  /** Faturar mesmo havendo NF com o mesmo nº de pedido do site na OBS. */
  confirmarDuplicidade?: boolean;
  /**
   * FATURAMENTO.INDICA_CONSUMIDOR_FINAL. Vazio = o mais comum no histórico para a natureza e o
   * indicador fiscal do cliente (catálogo). Na 100.01 é escolha de quem emite.
   */
  consumidorFinal?: boolean;
  /**
   * FATURAMENTO.AGRUPAMENTO_ITENS (opção do form do Linx): 2 = um item fiscal por produto × cor ×
   * tamanho (padrão, ~99% das NFs); 1 = por produto × cor; 0 = por produto; 3/4/5 = 0/1/2 com o nº
   * do pedido na frente do código e da descrição do item.
   */
  agrupamento?: 0 | 1 | 2 | 3 | 4 | 5;
  /** Exportação (cliente UF EX, 100.71): UF e local de embarque. Vazio = SP / Aeroporto de Guarulhos. */
  ufEmbarque?: string;
  localEmbarque?: string;
  /**
   * Devolução de compra (natureza tipo D: 117.11, 150.01): a NF sai a partir de uma NF de entrada
   * do fornecedor (o cliente da NF). Os itens vêm da entrada (`itens` é ignorado), o estoque sai por
   * romaneio "DEVOLUCAO ENTRADA" e os impostos são os da NF do fornecedor, informados por item.
   */
  devolucao?: DevolucaoInput;
  /**
   * NF de material (remessa p/ industrialização 130.01, simples remessa 199.10…): itens avulsos do
   * cadastro de materiais, sem estoque — `itens` é ignorado. Quantidade com até 3 casas.
   */
  materiais?: MaterialItemInput[];
  /**
   * Usuário do Linx que grava (RESPONSAVEL do romaneio). Preenchido SÓ pelo servidor, a partir do
   * login (resolveResponsavelLinx) — o que vier da tela é ignorado.
   */
  responsavel?: string;
  /**
   * Faturar um pedido de venda que já existe no Linx (VENDAS): a NF aponta para ele em vez de
   * criar o "NF SEM PEDIDO", e baixa o saldo dele (entregue/a entregar e a grade VE). Os itens têm
   * de estar no pedido, com o preço dele e até o saldo de cada tamanho.
   */
  pedidoLinx?: string;
}

// ── Pedido de venda (VENDAS / VENDAS_PRODUTO, form 080201SPK do Linx) ──────

export interface PedidoLinxItemInput {
  produto: string;
  cor: string;
  /** Posição na grade (1..48). */
  tamanho: number;
  /** Quantidade do pedido neste tamanho (o total pedido, faturado e cancelado incluídos). */
  qtde: number;
  preco: number;
  /** Linha que já existe no pedido (ENTREGA ISO 8601 + ITEM_PEDIDO). Vazio = linha nova. */
  entrega?: string;
  itemPedido?: string;
}

export interface PedidoLinxInput {
  empresa: EmpresaFat;
  /** Vazio = pedido novo; preenchido = editar (só enquanto nada foi faturado). */
  pedido?: string;
  filial: string;
  clienteCodigo: string;
  condicaoPgto: string;
  tabelaPreco: string;
  tipoFrete: string;
  transportadora: string;
  transpRedespacho: string;
  obs: string;
  itens: PedidoLinxItemInput[];
  /** Preenchido SÓ pelo servidor (usuário do Linx do login) — vai em APROVADO_POR/CONFERIDO_POR. */
  responsavel?: string;
}

export type PedidoLinxStatus = "aberto" | "parcial" | "faturado" | "cancelado";

export interface PedidoLinxResumo {
  pedido: string;
  filial: string;
  cliente: string;
  clienteCodigo: string;
  emissao: string | null;
  criadoPor: string;
  qtdeOriginal: number;
  qtdeEntregue: number;
  qtdeEntregar: number;
  qtdeCancelada: number;
  valorOriginal: number;
  valorEntregar: number;
  status: PedidoLinxStatus;
  nfs: number;
  obs: string;
}

export interface PedidoLinxItem {
  produto: string;
  descricao: string;
  cor: string;
  descCor: string;
  tamanho: number;
  tamanhoLabel: string;
  /** Chave da linha do pedido: ENTREGA (ISO 8601; 1990-01-01 = sem data, o padrão do form) e ITEM_PEDIDO. */
  entrega: string;
  itemPedido: string;
  preco: number;
  qtdeOriginal: number;
  qtdeEntregue: number;
  qtdeCancelada: number;
  /** A faturar (VENDAS_PRODUTO.VE do tamanho). */
  saldo: number;
  estoque: number | null;
}

export interface PedidoLinxDetalhe extends PedidoLinxResumo {
  condicaoPgto: string;
  tabelaPreco: string;
  tipoFrete: string;
  transportadora: string;
  transpRedespacho: string;
  itens: PedidoLinxItem[];
  /** NFs que já faturaram o pedido. */
  notas: { filial: string; nf: string; serie: string; emissao: string | null; qtde: number; cancelada: boolean }[];
  /** Cancelamentos de saldo (VENDAS_CANC_PROD), o mais recente primeiro. */
  cancelamentos: { numero: string; data: string | null; qtde: number; valor: number; tipo: string; obs: string }[];
  /** Pode alterar itens e cabeçalho (o que já foi faturado/cancelado fica travado). */
  editavel: boolean;
  /** Cliente e filial só mudam sem NF e sem cancelamento. */
  cabecalhoTravado: boolean;
  /** Excluir: só sem NF. */
  podeExcluir: boolean;
  /** Pedido do e-commerce corporativo (CORP WEB): editar/excluir atualizam o espelho no Corporativo. */
  corporativo: boolean;
}

/** Cancelamento de saldo: sem itens = todo o saldo do pedido. */
export interface PedidoLinxCancelamentoInput {
  empresa: EmpresaFat;
  pedido: string;
  itens?: { produto: string; cor: string; entrega: string; itemPedido: string; tamanho: number; qtde: number }[];
  /** Motivo (VENDAS_TIPO_CANC): DESISTENCIA (padrão) ou DIVERGENCIA. */
  tipo?: string;
  obs?: string;
}

/** Material encontrado na busca (cadastro MATERIAIS). */
export interface MaterialFatOpcao {
  material: string;
  descricao: string;
  unidade: string;
  ncm: string;
}

/** Material de uma NF de material (código do cadastro MATERIAIS). */
export interface MaterialItemInput {
  material: string;
  /** Descrição na NF; vazio = a do cadastro (DESC_NF). */
  descricao?: string;
  qtde: number;
  preco: number;
}

/** Item da NF de entrada a devolver. */
export interface DevolucaoItemInput {
  /** ENTRADAS_ITEM.ITEM_IMPRESSAO */
  itemImpressaoEntrada: string;
  /** ENTRADAS_ITEM.SUB_ITEM_TAMANHO */
  subItem: number;
  qtde: number;
}

/** Imposto de um item fiscal, como sai na NF (na devolução: o da NF do fornecedor). */
export interface ImpostoInformado {
  id: number;
  base: number;
  taxa: number;
  valor: number;
}

export interface DevolucaoInput {
  /** NOME_CLIFOR do fornecedor (o mesmo cliente da NF). */
  fornecedor: string;
  nfEntrada: string;
  serieEntrada: string;
  itens: DevolucaoItemInput[];
  /**
   * Alíquotas da NF do fornecedor por imposto ({"1": 4, "2": 5, ...}), aplicadas a todos os itens com as
   * bases que o Linx usa. Imposto que a exceção não traz entra se a alíquota for > 0 (ex.: IBS/CBS).
   */
  taxas?: Record<string, number>;
  /** Ajuste fino por código do item fiscal (CODIGO_ITEM): substitui a sugestão daquele item. */
  impostos?: Record<string, ImpostoInformado[]>;
}

/** NF de entrada que pode ser devolvida (busca da aba Devolução). */
export interface EntradaDevolvivel {
  fornecedor: string;
  clifor: string;
  nfEntrada: string;
  serieEntrada: string;
  emissao: string | null;
  valorTotal: number;
  itens: {
    itemImpressao: string;
    subItem: number;
    produto: string;
    cor: string;
    descricao: string;
    qtde: number;
    devolvida: number;
    preco: number;
  }[];
}

/** Padrões de cabeçalho de uma natureza (o valor mais comum nas NFs reais). */
export interface PadroesNatureza {
  condicaoPgto: string | null;
  tipoFrete: string | null;
  transportadora: string | null;
  transpRedespacho: string | null;
  infoPgto: string | null;
  tipoVolume: string | null;
  codTransacao: string | null;
  /** Cód. de transação das NFs de material (itens avulsos) da natureza. */
  codTransacaoMaterial: string | null;
  /** Tabela de preço do pedido quando o cliente não tem a dele (100.08 → 97, a de transferência). */
  tabPreco: string | null;
}

/**
 * Uma natureza que a filial já emitiu (desde 01/01/2025, sem contar NF para filial do grupo).
 * A tela oferece só estas; `validada` = o gravador já reproduziu NFs reais dela centavo a centavo.
 */
export interface NaturezaCatalogo {
  natureza: string;
  descricao: string;
  /** NATUREZAS_SAIDAS.TIPO_OPERACAO: V venda, R remessa, O outras. O padrão automático é sempre venda. */
  tipoOperacao: string;
  nfs: number;
  validada: boolean;
  /** NFs de material (itens avulsos do cadastro de materiais) desta natureza — 130.01 é só material. */
  nfsMaterial: number;
  /**
   * NF para loja/filial do próprio grupo (abastecimento, 100.08) ou para cliente. A mesma natureza
   * pode aparecer nos dois destinos, cada um com seus padrões; o padrão do cliente nunca é
   * escolhido entre as de filial, e vice-versa.
   */
  destino: "cliente" | "filial";
  /** Contagem por "indicador fiscal|dentro|fora" do cliente — escolhe o padrão para o cliente. */
  porClasse: Record<string, number>;
  /** Consumidor final mais comum por indicador fiscal ("8": true…) e no geral ("*"). */
  consumidorFinal: Record<string, boolean>;
  padroes: PadroesNatureza;
}

/** Catálogo por filial emissora (nome vivo no Linx). */
export type CatalogoNotas = Record<string, NaturezaCatalogo[]>;

export interface NotaPreviewItem {
  produto: string;
  cor: string;
  descCor: string;
  tamanho: number;
  tamanhoLabel: string;
  codigoItem: string;
  descricao: string;
  qtde: number;
  preco: number;
  valor: number;
  ncm: string;
  cfop: string;
  csosn: string;
  excecao: number | null;
  excecaoDescricao: string;
  estoque: number | null;
}

/** Item fiscal da devolução com os impostos que vão na NF (editáveis na tela). */
export interface DevolucaoPreviewItem {
  codigoItem: string;
  descricao: string;
  qtde: number;
  valor: number;
  impostos: (ImpostoInformado & { nome: string })[];
}

export interface NotaPreview {
  filial: string;
  serie: string;
  proximoNumero: string;
  natureza: string;
  naturezaDescricao: string;
  cliente: { codigo: string; nome: string; razao: string; uf: string; cidade: string };
  itens: NotaPreviewItem[];
  subtotal: number;
  descontoPercentual: number;
  desconto: number;
  /** Desconto na condição de pagamento (2º desconto) e o % gravado. */
  descontoCond: number;
  descontoCondPercentual: number;
  frete: number;
  seguro: number;
  total: number;
  qtdeTotal: number;
  /** Devolução: itens fiscais com os impostos (da NF do fornecedor) e o IPI somado ao total. */
  devolucao?: { itens: DevolucaoPreviewItem[]; impostoAgregar: number; romaneio: string | null };
  /** Impedem a gravação. */
  bloqueios: string[];
  /** Só avisam. */
  avisos: string[];
}

export interface NotaCriada {
  filial: string;
  nf: string;
  serie: string;
  chave: string;
  pedido: string;
  total: number;
  simulacao: boolean;
  /** NF de pedido de venda: como o pedido ficou (ou ficaria, na simulação) depois da baixa. */
  pedidoSaldo?: { qtdeEntregue: number; qtdeEntregar: number; valorEntregue: number; valorEntregar: number; veTotal: number };
}

export interface NotaListItem {
  filial: string;
  nf: string;
  serie: string;
  emissao: string | null;
  cliente: string;
  natureza: string;
  valor: number;
  qtde: number;
  status: number;
  logStatus: number;
  statusLabel: string;
  tom: "neutro" | "ok" | "alerta" | "erro";
  chave: string;
  protocolo: string;
  dataAutorizacao: string | null;
  obs: string;
  cancelada: boolean;
  /** Motivo da última rejeição/erro registrado no envio (quando houver). */
  mensagem: string | null;
}

export interface NotaDetalheItem {
  produto: string;
  cor: string;
  descricao: string;
  qtde: number;
  preco: number;
  valor: number;
  cfop: string;
}

export interface NotaDetalhe extends NotaListItem {
  cpfCnpj: string;
  uf: string;
  cidade: string;
  condicaoPgto: string;
  transportadora: string;
  tipoFrete: string;
  subtotal: number;
  desconto: number;
  frete: number;
  seguro: number;
  pesoLiquido: number;
  pesoBruto: number;
  volumes: number;
  tipoVolume: string;
  infoPgto: string;
  temXml: boolean;
  itens: NotaDetalheItem[];
}

// ── Importação do Shopify ───────────────────────────────────────────────────

export interface PedidoShopifyResumo {
  nome: string;
  criadoEm: string;
  cliente: string;
  cidade: string;
  uf: string;
  total: number;
  pecas: number;
  pagamento: string;
  fulfillment: string;
  /** NFs (não canceladas) com este nº de pedido na OBS; `provavel` = achada por CPF + valor. */
  notas: { filial: string; nf: string; provavel?: boolean }[];
}

export interface ClienteCandidato {
  codigo: string;
  nomeClifor: string;
  razaoSocial: string;
  cpfCnpj: string;
  cep: string;
  numero: string;
  cidade: string;
  uf: string;
  filial: string;
  /** "mesmo CPF", "nome parecido e mesmo CEP", "nome parecido". */
  motivo: string;
  forte: boolean;
  /** CEP ou número diferentes do endereço do pedido. */
  enderecoDifere: boolean;
}

export interface ItemImportado {
  produto: string;
  cor: string;
  tamanho: number;
  qtde: number;
  preco: number;
  descricao: string;
  descCor: string;
  tamanhoLabel: string;
  estoque: number | null;
  /** De onde veio o vínculo Shopify → Linx. */
  origem: string;
  /** Vínculo só sugerido no mapeamento (conferir). */
  conferir: boolean;
  tituloShopify: string;
  /** Preço da tabela 01 no Linx (para avisar quando difere do preço do site). */
  precoLinx: number | null;
  /** Item de preço zero no site (brinde): vai a R$ 0,01. */
  brinde: boolean;
}

export interface LinhaNaoMapeada {
  titulo: string;
  sku: string | null;
  qtde: number;
  preco: number;
  desconto: number;
  motivo: string;
}

export interface PedidoShopifyImport {
  nome: string;
  criadoEm: string;
  pagamento: string;
  /** Dados do cliente prontos para o cadastro (endereço já enriquecido pelo CEP). */
  cliente: ClienteFatInput & { telefoneOriginal: string; enderecoOriginal: string };
  candidatos: ClienteCandidato[];
  itens: ItemImportado[];
  naoMapeados: LinhaNaoMapeada[];
  subtotalShopify: number;
  descontoItens: number;
  frete: number;
  totalShopify: number;
  notas: { filial: string; nf: string; provavel?: boolean }[];
}
