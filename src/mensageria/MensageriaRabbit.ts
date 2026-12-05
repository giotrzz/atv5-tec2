import { Mensageria, RecomendacaoGeradaMensagem, ErroMensageria } from '../http/rotas.js';
import { ProfissionalDTO } from '../http/DTOs.js';
import { ConexaoRabbit, chamarRpc, publicar, FILA_CONSULTA_PROFISSIONAIS, FILA_REGISTRO_PROJETOS } from './rabbit.js';
import { Observabilidade } from '../observabilidade/nucleo.js';

type RespostaProfissionais = { profissionais: ProfissionalDTO[] };

export class MensageriaRabbit implements Mensageria {
  // `obs` é opcional: com ele, cada chamada gera um span PRODUCER e propaga traceparent + x-correlation-id.
  constructor(private readonly conexao: ConexaoRabbit, private readonly obs?: Observabilidade) {}

  async consultarProfissionais(criterios: Record<string, unknown>): Promise<ProfissionalDTO[]> {
    try {
      const chamar = (headers?: Record<string, string>) =>
        chamarRpc<RespostaProfissionais>(this.conexao.canal, FILA_CONSULTA_PROFISSIONAIS, { criterios }, 5000, headers);
      const resposta = this.obs
        ? await this.obs.comSpanProdutor(FILA_CONSULTA_PROFISSIONAIS, (headers) => chamar(headers))
        : await chamar();
      return resposta.profissionais;
    } catch (erro) {
      throw new ErroMensageria(`Falha ao consultar profissionais via RabbitMQ: ${erro instanceof Error ? erro.message : erro}`);
    }
  }

  async publicarRecomendacao(mensagem: RecomendacaoGeradaMensagem): Promise<void> {
    const enviar = (headers?: Record<string, string>) =>
      publicar(this.conexao.canal, FILA_REGISTRO_PROJETOS, mensagem, headers ? { headers } : {});
    if (this.obs) await this.obs.comSpanProdutor(FILA_REGISTRO_PROJETOS, (headers) => enviar(headers));
    else await enviar();
  }

  saudavel(): boolean {
    return this.conexao.saudavel();
  }
}
