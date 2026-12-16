// Carregado pelo bun test (bunfig.toml) antes de qualquer arquivo de teste.
// ApiClient.persistSessionToken grava em ~/.gestao-tarefas-mcp/config.json e
// no .env do diretório atual, e config.ts lê ambos ao ser importado: sem este
// isolamento a suíte sobrescreve as credenciais reais do usuário.
import { mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';

const sandbox = mkdtempSync(path.join(os.tmpdir(), 'mcp-gestao-tarefas-test-'));
process.env.HOME = sandbox;
process.chdir(sandbox);
