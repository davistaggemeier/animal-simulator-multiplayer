# animal-simulator-multiplayer
WebSocket multiplayer server for Animal Simulator.io


## Limite atual de sala

Após a aprovação do teste de 50 jogadores, o servidor foi avançado para **100 jogadores simultâneos por sala**. Esse limite é por sala, não global; salas com IDs diferentes usam instâncias independentes de Durable Object.

O endpoint `/health` anuncia `maxPlayers` para que o cliente e os testes possam conferir a configuração publicada.

## Teste de capacidade

O teste automatizado cria uma sala temporária com ID exclusivo, conecta a quantidade solicitada, envia atualizações de estado em intervalos de 100 ms durante 15 segundos e verifica se:
- todos os jogadores esperados permanecem conectados;
- cada jogador recebe atualizações do mundo;
- a conexão acima do limite é recusada.

O teste é executado ao alterar `src/index.js` na branch `main` ou manualmente pelo GitHub Actions. As etapas disponíveis são 50, 100 e 200 jogadores. As etapas de 100 e 200 só devem ser executadas depois que o limite do servidor for aumentado para o mesmo valor e a etapa anterior passar.

Comando local (Node.js 22 ou superior):

```bash
PLAYERS=100 node tests/load-test.mjs
```
