import amqp from 'amqplib';
import { loggerPadrao, EXCHANGE_GOVERNANCA, ComandoConfiguracao } from './observabilidade/nucleo.js';

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ConexaoRabbit {
  canal: amqp.ConfirmChannel;
  saudavel(): boolean;
}

export async function conectarRabbit(url: string, tentativas = 30, intervaloMs = 2000): Promise<ConexaoRabbit> {
  let ultimoErro: unknown;
  for (let i = 1; i <= tentativas; i++) {
    try {
      const conexao = await amqp.connect(url);
      let aberta = true;
      conexao.on('close', () => { aberta = false; });
      conexao.on('error', () => { aberta = false; });
      const canal = await conexao.createConfirmChannel();
      await canal.assertExchange(EXCHANGE_GOVERNANCA, 'topic', { durable: true });
      return { canal, saudavel: () => aberta };
    } catch (erro) {
      ultimoErro = erro;
      loggerPadrao().warn(`[rabbit] tentativa ${i}/${tentativas} falhou; nova tentativa em ${intervaloMs}ms`);
      await esperar(intervaloMs);
    }
  }
  throw ultimoErro;
}

/**
 * Publica o estado desejado:
 *  - config.todos            → amostragem de traces e nível de log (todos os serviços);
 *  - config.cinebridge-api   → estratégia de recomendação e parâmetros do cache (só a API).
 * Cada instância (inclusive réplicas) tem uma fila exclusiva ligada a essas chaves.
 */
export async function publicarComando(
  canal: amqp.ConfirmChannel,
  chave: string,
  comando: ComandoConfiguracao,
  headers: Record<string, string> = {},
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    canal.publish(EXCHANGE_GOVERNANCA, chave, Buffer.from(JSON.stringify(comando)),
      { contentType: 'application/json', headers }, (erro) => (erro ? reject(erro) : resolve()));
  });
}
