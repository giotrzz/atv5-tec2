/**
 * Verdadeira quando a violação dura sem interrupção pelo menos `duracaoMs` ("por mais de 5 minutos").
 * Uma avaliação sem violação — ou sem dados (undefined) — zera a contagem.
 */
export class CondicaoSustentada {
  private desde?: number;

  constructor(private readonly duracaoMs: number) {}

  atualizar(violando: boolean | undefined, agora: number): boolean {
    if (!violando) {
      this.desde = undefined;
      return false;
    }
    this.desde ??= agora;
    return agora - this.desde >= this.duracaoMs;
  }

  /** Tempo, em ms, que a violação já dura (0 se não há violação em curso). */
  duracaoAtual(agora: number): number {
    return this.desde === undefined ? 0 : agora - this.desde;
  }

  reiniciar(): void {
    this.desde = undefined;
  }
}
