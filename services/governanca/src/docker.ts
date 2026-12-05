import http from 'node:http';
import { ClienteDocker, ReplicaInfo } from './contexto.js';

const ROTULO_REPLICA = 'cinebridge.governanca.replica-de';

interface Resposta { status: number; json: any }

/**
 * Cliente mínimo da Docker Engine API pelo socket Unix (/var/run/docker.sock).
 * No Windows (Docker Desktop) o mesmo caminho funciona porque o container Linux enxerga o socket da VM.
 * ATENÇÃO: quem acessa o socket tem controle total do Docker do host; ver README (segurança).
 */
export class ClienteDockerHttp implements ClienteDocker {
  constructor(private readonly socket = '/var/run/docker.sock') {}

  private requisitar(metodo: string, caminho: string, corpo?: unknown): Promise<Resposta> {
    return new Promise((resolve, reject) => {
      const dados = corpo === undefined ? undefined : JSON.stringify(corpo);
      const req = http.request({
        socketPath: this.socket, path: caminho, method: metodo, timeout: 60_000,
        headers: dados ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(dados) } : {},
      }, (res) => {
        const partes: Buffer[] = [];
        res.on('data', (c: Buffer) => partes.push(c));
        res.on('end', () => {
          const texto = Buffer.concat(partes).toString('utf-8');
          let json: any = texto;
          try { json = texto ? JSON.parse(texto) : undefined; } catch { /* resposta não-JSON */ }
          resolve({ status: res.statusCode ?? 0, json });
        });
      });
      req.on('timeout', () => req.destroy(new Error('Timeout na API do Docker')));
      req.on('error', reject);
      if (dados) req.write(dados);
      req.end();
    });
  }

  private exigir(r: Resposta, aceitos: number[], acao: string): void {
    if (!aceitos.includes(r.status)) {
      const detalhe = typeof r.json === 'object' && r.json?.message ? r.json.message : String(r.json ?? '');
      throw new Error(`Docker API: ${acao} falhou (HTTP ${r.status}) ${detalhe}`.trim());
    }
  }

  async listarReplicas(servico: string): Promise<ReplicaInfo[]> {
    const filtros = encodeURIComponent(JSON.stringify({ label: [`${ROTULO_REPLICA}=${servico}`] }));
    const r = await this.requisitar('GET', `/containers/json?all=true&filters=${filtros}`);
    this.exigir(r, [200], 'listar réplicas');
    return (r.json as any[]).map((c) => ({
      id: String(c.Id),
      nome: String(c.Names?.[0] ?? c.Id).replace(/^\//, ''),
      criadoEm: Number(c.Created ?? 0),
    }));
  }

  async criarReplica(servico: string): Promise<ReplicaInfo> {
    // O container do compose tem container_name == nome do serviço; ele serve de modelo para a réplica.
    const base = await this.requisitar('GET', `/containers/${encodeURIComponent(servico)}/json`);
    this.exigir(base, [200], `inspecionar ${servico}`);
    const { Config: cfg, HostConfig: host, NetworkSettings: rede } = base.json;

    const redes = Object.keys(rede?.Networks ?? {});
    const nomeRede = redes.find((n) => n.endsWith('cinebridge-net')) ?? redes[0];
    if (!nomeRede) throw new Error(`${servico} não está conectado a nenhuma rede`);

    const existentes = await this.listarReplicas(servico);
    const indice = existentes.reduce((m, r) => Math.max(m, Number(/-r(\d+)$/.exec(r.nome)?.[1] ?? 0)), 0) + 1;
    const nome = `${servico}-r${indice}`;

    // Mantém os rótulos do compose (projeto/serviço) para que `docker compose down` também remova a réplica.
    const rotulos: Record<string, string> = {};
    for (const [k, v] of Object.entries<string>(cfg.Labels ?? {})) {
      if (k.startsWith('com.docker.compose.') && !['com.docker.compose.config-hash', 'com.docker.compose.replace', 'com.docker.compose.container-number'].includes(k)) rotulos[k] = v;
    }
    rotulos['com.docker.compose.container-number'] = String(indice + 1);
    rotulos[ROTULO_REPLICA] = servico;
    rotulos['cinebridge.governanca.criado-em'] = new Date().toISOString();

    const criar = await this.requisitar('POST', `/containers/create?name=${encodeURIComponent(nome)}`, {
      Image: cfg.Image,
      Env: cfg.Env,
      Labels: rotulos,
      ExposedPorts: cfg.ExposedPorts, // portas expostas na rede interna; sem publicação no host (evita conflito)
      Healthcheck: cfg.Healthcheck,
      HostConfig: { NetworkMode: nomeRede, RestartPolicy: { Name: 'unless-stopped' }, LogConfig: host?.LogConfig },
      // O alias = nome do serviço faz o DNS interno devolver todas as instâncias (usado pelo Prometheus e pelo balanceamento).
      NetworkingConfig: { EndpointsConfig: { [nomeRede]: { Aliases: [servico] } } },
    });
    this.exigir(criar, [201], `criar ${nome}`);
    const id = String(criar.json.Id);

    const iniciar = await this.requisitar('POST', `/containers/${id}/start`);
    if (![204, 304].includes(iniciar.status)) {
      await this.requisitar('DELETE', `/containers/${id}?force=true`).catch(() => undefined);
      this.exigir(iniciar, [204], `iniciar ${nome}`);
    }
    return { id, nome, criadoEm: Math.floor(Date.now() / 1000) };
  }

  async removerReplica(id: string): Promise<void> {
    const parar = await this.requisitar('POST', `/containers/${id}/stop?t=10`);
    this.exigir(parar, [204, 304, 404], 'parar réplica');
    const remover = await this.requisitar('DELETE', `/containers/${id}?force=true`);
    this.exigir(remover, [204, 404], 'remover réplica');
  }
}
