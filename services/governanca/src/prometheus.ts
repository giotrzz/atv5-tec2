import http from 'node:http';
import { ConsultaPrometheus } from './contexto.js';

/** Cliente mínimo da API HTTP do Prometheus (consulta instantânea). Sem dependências externas. */
export class ClientePrometheus implements ConsultaPrometheus {
  constructor(private readonly baseUrl: string, private readonly timeoutMs = 5000) {}

  valor(promql: string): Promise<number | undefined> {
    const url = new URL('/api/v1/query', this.baseUrl);
    url.searchParams.set('query', promql);
    return new Promise((resolve, reject) => {
      const req = http.get(url, { timeout: this.timeoutMs }, (res) => {
        const partes: Buffer[] = [];
        res.on('data', (c: Buffer) => partes.push(c));
        res.on('end', () => {
          try {
            if ((res.statusCode ?? 0) >= 400) throw new Error(`Prometheus respondeu HTTP ${res.statusCode}`);
            const corpo = JSON.parse(Buffer.concat(partes).toString('utf-8')) as {
              status: string; error?: string; data?: { result: { value: [number, string] }[] };
            };
            if (corpo.status !== 'success') throw new Error(`Consulta falhou: ${corpo.error ?? 'erro desconhecido'}`);
            const primeira = corpo.data?.result[0];
            if (!primeira) return resolve(undefined);
            const n = Number(primeira.value[1]);
            resolve(Number.isFinite(n) ? n : undefined); // "NaN" (0/0) = sem dados
          } catch (erro) {
            reject(erro);
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('Timeout consultando o Prometheus')));
      req.on('error', reject);
    });
  }
}
