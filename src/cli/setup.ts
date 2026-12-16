#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { homeDir } from '../homeDir.js';
import readline from 'readline';
import { execFileSync } from 'child_process';
import axios from 'axios';
import { normalizeCookieHeader } from '../services/auth.js';

interface SetupOptions {
  email?: string;
  password?: string;
  apiUrl?: string;
  token?: string;
}

export function parseArgs(): SetupOptions {
  const args = process.argv.slice(2);
  const options: SetupOptions = {};

  for (const arg of args) {
    // Valores podem conter '=' (cookie de sessão, senha, query): usar apenas
    // o primeiro '=' como separador, nunca split('=')[1].
    const separator = arg.indexOf('=');
    if (separator < 0) continue;
    const value = arg.slice(separator + 1);
    if (arg.startsWith('--email=')) {
      options.email = value;
    } else if (arg.startsWith('--password=')) {
      options.password = value;
    } else if (arg.startsWith('--api-url=')) {
      options.apiUrl = value;
    } else if (arg.startsWith('--token=')) {
      options.token = value;
    }
  }

  return options;
}

/**
 * Autenticação 100% remota e automatizada via API / Web Session do Gestão de Tarefas
 */
async function performAutomatedLogin(
  rawApiUrl: string,
  email: string,
  password: string
): Promise<{ authValue: string; user?: any }> {
  const baseUrl = rawApiUrl.replace(/\/api\/?$/, '').replace(/\/+$/, '');

  // 1. Tenta login direto via JSON API caso exista endpoint de token
  const apiEndpoints = [
    `${baseUrl}/api/login`,
    `${baseUrl}/login/api`,
    `${baseUrl}/api/tokens/create`,
    `${baseUrl}/sanctum/token`,
  ];

  for (const endpoint of apiEndpoints) {
    try {
      const response = await axios.post(
        endpoint,
        { email, password, device_name: 'mcp-agent' },
        {
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          timeout: 7000,
        }
      );
      const data = response.data;
      const token = data?.token || data?.access_token || data?.plainTextToken;
      if (token && typeof token === 'string') {
        return { authValue: token, user: data?.user };
      }
    } catch {
      // continua para o próximo método
    }
  }

  // 2. Autenticação automatizada via Web Session / CSRF (Headless HTTP Session)
  const client = axios.create({
    baseURL: baseUrl,
    withCredentials: true,
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'User-Agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
  });

  // Passo A: Obter formulário de login e cookies de sessão iniciais
  const loginPage = await client.get('/login', { timeout: 10000 });
  const initialCookies = loginPage.headers['set-cookie'] || [];
  const html = String(loginPage.data);

  const csrfMatch =
    html.match(/name=["']_token["']\s+value=["']([^"']+)["']/i) ||
    html.match(/content=["']([^"']+)["']\s+name=["']csrf-token["']/i);
  const csrfToken = csrfMatch ? csrfMatch[1] : '';

  if (!csrfToken) {
    throw new Error('Não foi possível obter o token CSRF da página de login do Gestão de Tarefas.');
  }

  // Passo B: Submeter credenciais de login
  const cookieHeader = initialCookies.map((c) => c.split(';')[0]).join('; ');
  const formParams = new URLSearchParams();
  formParams.append('_token', csrfToken);
  formParams.append('email', email);
  formParams.append('password', password);

  const loginResponse = await client.post('/login', formParams.toString(), {
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: cookieHeader,
      Referer: `${baseUrl}/login`,
    },
    maxRedirects: 0,
    validateStatus: (status) => status >= 200 && status < 400,
    timeout: 10000,
  });

  const postCookies = loginResponse.headers['set-cookie'] || [];
  const combinedCookies = normalizeCookieHeader(
    [...initialCookies, ...postCookies].map((c) => c.split(';', 1)[0]).join('; ')
  );

  // Se redirecionou de volta para /login, as credenciais são inválidas
  const redirectLocation = loginResponse.headers['location'] || '';
  if (redirectLocation.includes('/login') && !redirectLocation.includes('/home')) {
    throw new Error('Credenciais inválidas: e-mail ou senha incorretos.');
  }

  // Passo C: Testa acesso autenticado
  try {
    const testRes = await client.get('/colaboradores/listar/json', {
      headers: {
        Cookie: combinedCookies,
        Accept: 'application/json',
      },
      timeout: 5000,
    });
    if (testRes.status === 200) {
      return { authValue: combinedCookies };
    }
  } catch {
    // continua
  }

  return { authValue: combinedCookies };
}

export function updateCodexTomlContent(
  content: string,
  binaryPath: string,
  projectCwd: string,
  apiUrl: string,
  token: string
): string {
  const newSectionLines = [
    '[mcp_servers.gestao-tarefas]',
    `command = ${JSON.stringify(binaryPath)}`,
    `cwd = ${JSON.stringify(projectCwd)}`,
    '',
    '[mcp_servers.gestao-tarefas.env]',
    `GESTAO_TAREFAS_API_URL = ${JSON.stringify(apiUrl)}`,
    `GESTAO_TAREFAS_API_TOKEN = ${JSON.stringify(token)}`,
    'OFFLINE_QUEUE_PATH = "~/.gestao-tarefas-mcp/queue.sqlite"',
    'IGNORE_EXTERNAL_PROJECTS = "true"',
  ];
  const newSection = newSectionLines.join('\n');

  const lines = content.split(/\r?\n/);
  let inTargetSection = false;
  const beforeLines: string[] = [];
  const afterLines: string[] = [];
  let found = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isTargetHeader = /^\s*\[mcp_servers\.gestao-tarefas(\..*)?\]\s*$/.test(line);
    const isOtherHeader = /^\s*\[(?!mcp_servers\.gestao-tarefas).+\]\s*$/.test(line);

    if (isTargetHeader) {
      inTargetSection = true;
      found = true;
      continue;
    }

    if (inTargetSection) {
      if (isOtherHeader) {
        inTargetSection = false;
        afterLines.push(line);
      }
      continue;
    }

    if (found) {
      afterLines.push(line);
    } else {
      beforeLines.push(line);
    }
  }

  if (found) {
    const beforeText = beforeLines.join('\n').trimEnd();
    const afterText = afterLines.join('\n').trimStart();
    const parts = [beforeText, newSection, afterText].filter((p) => p.length > 0);
    return parts.join('\n\n') + '\n';
  } else {
    const trimmed = content.trimEnd();
    return (trimmed ? trimmed + '\n\n' : '') + newSection + '\n';
  }
}

export function injectIntoCodex(
  configPath: string,
  binaryPath: string,
  apiUrl: string,
  token: string,
  projectCwd: string = process.cwd()
): boolean {
  try {
    const dir = path.dirname(configPath);
    if (!fs.existsSync(dir)) {
      return false;
    }

    let content = '';
    if (fs.existsSync(configPath)) {
      content = fs.readFileSync(configPath, 'utf8');
    }

    const updatedContent = updateCodexTomlContent(content, binaryPath, projectCwd, apiUrl, token);
    fs.writeFileSync(configPath, updatedContent, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function injectIntoOpenCode(
  configPath: string,
  binaryPath: string,
  apiUrl: string,
  token: string
): boolean {
  try {
    const dir = path.dirname(configPath);
    if (!fs.existsSync(dir)) {
      return false;
    }

    let configObj: any = {};
    if (fs.existsSync(configPath)) {
      try {
        configObj = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      } catch {
        configObj = {};
      }
    }

    if (!configObj || typeof configObj !== 'object') {
      configObj = {};
    }
    if (!configObj.mcp || typeof configObj.mcp !== 'object') {
      configObj.mcp = {};
    }

    configObj.mcp['gestao-tarefas'] = {
      type: 'local',
      command: [binaryPath],
      enabled: true,
      environment: {
        GESTAO_TAREFAS_API_URL: apiUrl,
        GESTAO_TAREFAS_API_TOKEN: token,
        OFFLINE_QUEUE_PATH: '~/.gestao-tarefas-mcp/queue.sqlite',
        REQUEST_TIMEOUT_MS: '5000',
        IGNORE_EXTERNAL_PROJECTS: 'true',
        IGNORED_PROJECT_PATTERNS: 'pessoal,personal,externo',
      },
    };

    fs.writeFileSync(configPath, JSON.stringify(configObj, null, 2) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function injectIntoStandardJsonMcpClients(
  configPath: string,
  binaryPath: string,
  apiUrl: string,
  token: string,
  extraFields: Record<string, unknown> = {}
): boolean {
  try {
    const dir = path.dirname(configPath);
    if (!fs.existsSync(dir)) {
      return false;
    }

    let configObj: any = { mcpServers: {} };
    if (fs.existsSync(configPath)) {
      try {
        configObj = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      } catch {
        configObj = { mcpServers: {} };
      }
    }

    if (!configObj || typeof configObj !== 'object') {
      configObj = { mcpServers: {} };
    }
    if (!configObj.mcpServers || typeof configObj.mcpServers !== 'object') {
      configObj.mcpServers = {};
    }

    configObj.mcpServers['gestao-tarefas'] = {
      ...extraFields,
      command: binaryPath,
      args: [],
      env: {
        GESTAO_TAREFAS_API_URL: apiUrl,
        GESTAO_TAREFAS_API_TOKEN: token,
        OFFLINE_QUEUE_PATH: '~/.gestao-tarefas-mcp/queue.sqlite',
        IGNORE_EXTERNAL_PROJECTS: 'true',
      },
    };

    fs.writeFileSync(configPath, JSON.stringify(configObj, null, 2) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function getPiAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(homeDir(), '.pi', 'agent');
}

/**
 * O harness Pi (https://pi.dev) não possui MCP nativo: ele depende do pacote
 * pi-mcp-adapter, que lê arquivos MCP no formato padrão `mcpServers`. O
 * override global do Pi é `<Pi agent dir>/mcp.json` (~/.pi/agent/mcp.json).
 */
export function injectIntoPi(
  binaryPath: string,
  apiUrl: string,
  token: string,
  agentDir: string = getPiAgentDir()
): boolean {
  if (!fs.existsSync(agentDir)) {
    return false;
  }

  return injectIntoStandardJsonMcpClients(
    path.join(agentDir, 'mcp.json'),
    binaryPath,
    apiUrl,
    token
  );
}

export function isPiMcpAdapterInstalled(agentDir: string = getPiAgentDir()): boolean {
  return fs.existsSync(path.join(agentDir, 'npm', 'pi-mcp-adapter'));
}

/**
 * Diretório de agente do omp (oh-my-pi): `~/<PI_CONFIG_DIR ou .omp>/agent`,
 * ou `profiles/<nome>/agent` quando um perfil nomeado está ativo
 * (`OMP_PROFILE`, com fallback legado `PI_PROFILE`).
 */
export function getOmpAgentDir(): string {
  const configDir = process.env.PI_CONFIG_DIR || '.omp';
  const root = path.isAbsolute(configDir) ? configDir : path.join(homeDir(), configDir);
  const profile = (process.env.OMP_PROFILE ?? process.env.PI_PROFILE ?? '').trim();
  if (profile && profile !== 'default') {
    return path.join(root, 'profiles', profile, 'agent');
  }
  return path.join(root, 'agent');
}

/**
 * O omp lê o MCP nativo de `<omp agent dir>/mcp.json`, que tem precedência
 * sobre as configurações importadas de outros clientes (ex.: ~/.claude.json).
 */
export function injectIntoOmp(
  binaryPath: string,
  apiUrl: string,
  token: string,
  agentDir: string = getOmpAgentDir()
): boolean {
  if (!fs.existsSync(agentDir)) {
    return false;
  }

  return injectIntoStandardJsonMcpClients(
    path.join(agentDir, 'mcp.json'),
    binaryPath,
    apiUrl,
    token,
    { type: 'stdio', enabled: true }
  );
}

/**
 * Instala o adaptador MCP oficial do Pi (`pi install npm:pi-mcp-adapter`).
 * Best-effort: se o binário `pi` não estiver disponível ou a instalação
 * falhar, o setup continua e apenas avisa o usuário.
 */
export function ensurePiMcpAdapter(
  agentDir: string = getPiAgentDir()
): { installed: boolean; attempted: boolean } {
  if (isPiMcpAdapterInstalled(agentDir)) {
    return { installed: true, attempted: false };
  }

  try {
    execFileSync('pi', ['install', 'npm:pi-mcp-adapter'], {
      stdio: 'pipe',
      timeout: 180000,
    });
    return { installed: true, attempted: true };
  } catch {
    return { installed: false, attempted: true };
  }
}

export function injectSkills(projectDir: string = process.cwd()): string[] {
  const updatedSkills: string[] = [];
  const homedir = homeDir();

  const skillSourceFile = path.join(projectDir, 'skills', 'gestao-tarefas', 'SKILL.md');
  if (!fs.existsSync(skillSourceFile)) {
    return updatedSkills;
  }

  const skillContent = fs.readFileSync(skillSourceFile, 'utf8');

  // 1. Codex Skill directory (~/.codex/skills/gestao-tarefas/SKILL.md)
  const codexDir = process.env.CODEX_HOME || path.join(homedir, '.codex');
  if (fs.existsSync(codexDir)) {
    try {
      const codexSkillDir = path.join(codexDir, 'skills', 'gestao-tarefas');
      fs.mkdirSync(codexSkillDir, { recursive: true });
      const targetFile = path.join(codexSkillDir, 'SKILL.md');
      fs.writeFileSync(targetFile, skillContent, 'utf8');
      updatedSkills.push(targetFile);
    } catch {
      // ignore
    }
  }

  // 2. Antigravity CLI / Gemini Skill directory (~/.gemini/antigravity-cli/skills/gestao-tarefas/SKILL.md)
  const antigravityBase = path.join(homedir, '.gemini', 'antigravity-cli');
  if (fs.existsSync(antigravityBase)) {
    try {
      const agySkillDir = path.join(antigravityBase, 'skills', 'gestao-tarefas');
      fs.mkdirSync(agySkillDir, { recursive: true });
      const targetFile = path.join(agySkillDir, 'SKILL.md');
      fs.writeFileSync(targetFile, skillContent, 'utf8');
      updatedSkills.push(targetFile);
    } catch {
      // ignore
    }

    try {
      const mcpDir = path.join(antigravityBase, 'mcp', 'gestao-tarefas');
      if (fs.existsSync(mcpDir)) {
        const mcpInstructionsFile = path.join(mcpDir, 'instructions.md');
        fs.writeFileSync(mcpInstructionsFile, skillContent, 'utf8');
        updatedSkills.push(mcpInstructionsFile);
      }
    } catch {
      // ignore
    }
  }

  // 3. Claude Code Skill directory (~/.claude/skills/gestao-tarefas/SKILL.md)
  const claudeDir = path.join(homedir, '.claude');
  if (fs.existsSync(claudeDir)) {
    try {
      const claudeSkillDir = path.join(claudeDir, 'skills', 'gestao-tarefas');
      fs.mkdirSync(claudeSkillDir, { recursive: true });
      const targetFile = path.join(claudeSkillDir, 'SKILL.md');
      fs.writeFileSync(targetFile, skillContent, 'utf8');
      updatedSkills.push(targetFile);
    } catch {
      // ignore
    }
  }

  // 4. Pi coding agent Skill directory (~/.pi/agent/skills/gestao-tarefas/SKILL.md)
  const piAgentDir = getPiAgentDir();
  if (fs.existsSync(piAgentDir)) {
    try {
      const piSkillDir = path.join(piAgentDir, 'skills', 'gestao-tarefas');
      fs.mkdirSync(piSkillDir, { recursive: true });
      const targetFile = path.join(piSkillDir, 'SKILL.md');
      fs.writeFileSync(targetFile, skillContent, 'utf8');
      updatedSkills.push(targetFile);
    } catch {
      // ignore
    }
  }

  return updatedSkills;
}

export function injectIntoMcpClients(
  binaryPath: string,
  apiUrl: string,
  token: string,
  projectCwd: string = process.cwd()
): string[] {
  const updatedFiles: string[] = [];
  const homedir = homeDir();

  // 1. Clientes MCP JSON padrão (Claude Code, Claude Desktop, Gemini, Antigravity CLI, Cursor)
  const standardConfigs = [
    path.join(homedir, '.claude.json'),
    path.join(homedir, '.gemini', 'config', 'mcp_config.json'),
    path.join(homedir, '.gemini', 'antigravity-cli', 'mcp_config.json'),
    path.join(homedir, '.config', 'Claude', 'claude_desktop_config.json'),
    path.join(homedir, '.cursor', 'mcp.json'),
  ];

  for (const cfgPath of standardConfigs) {
    if (injectIntoStandardJsonMcpClients(cfgPath, binaryPath, apiUrl, token)) {
      updatedFiles.push(cfgPath);
    }
  }

  // 2. OpenCode JSON
  const opencodeConfigs = [
    path.join(homedir, '.config', 'opencode', 'opencode.json'),
    path.join(homedir, '.opencode', 'opencode.json'),
  ];

  for (const cfgPath of opencodeConfigs) {
    if (injectIntoOpenCode(cfgPath, binaryPath, apiUrl, token)) {
      updatedFiles.push(cfgPath);
    }
  }

  // 3. Codex TOML (~/.codex/config.toml)
  const codexDir = process.env.CODEX_HOME || path.join(homedir, '.codex');
  const codexConfigs = [path.join(codexDir, 'config.toml')];

  for (const cfgPath of codexConfigs) {
    if (injectIntoCodex(cfgPath, binaryPath, apiUrl, token, projectCwd)) {
      updatedFiles.push(cfgPath);
    }
  }

  // 4. Pi harness (~/.pi/agent/mcp.json via pi-mcp-adapter)
  if (injectIntoPi(binaryPath, apiUrl, token)) {
    updatedFiles.push(path.join(getPiAgentDir(), 'mcp.json'));
  }

  // 5. omp (~/.omp/agent/mcp.json)
  if (injectIntoOmp(binaryPath, apiUrl, token)) {
    updatedFiles.push(path.join(getOmpAgentDir(), 'mcp.json'));
  }

  return updatedFiles;
}

async function promptInput(question: string, defaultValue?: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    const promptText = defaultValue ? `${question} (${defaultValue}): ` : `${question}: `;
    rl.question(promptText, (answer) => {
      rl.close();
      process.stdin.pause();
      resolve(answer.trim() || defaultValue || '');
    });
  });
}

async function promptHiddenPassword(question: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(`${question}: `);
    let password = '';
    const stdin = process.stdin;
    const oldRaw = stdin.isRaw;

    if (stdin.isTTY) {
      stdin.setRawMode(true);
      stdin.resume();
      stdin.setEncoding('utf8');

      const onData = (ch: string) => {
        if (ch === '\n' || ch === '\r' || ch === '\u0004') {
          try {
            stdin.setRawMode(oldRaw || false);
          } catch {}
          stdin.removeListener('data', onData);
          stdin.pause();
          process.stdout.write('\n');
          resolve(password);
        } else if (ch === '\u0003') {
          process.exit(1);
        } else if (ch === '\u007f' || ch === '\b') {
          if (password.length > 0) {
            password = password.slice(0, -1);
            process.stdout.write('\b \b');
          }
        } else {
          password += ch;
          process.stdout.write('*');
        }
      };

      stdin.on('data', onData);
    } else {
      const rl = readline.createInterface({ input: stdin, output: process.stdout });
      rl.question('', (ans) => {
        rl.close();
        stdin.pause();
        resolve(ans.trim());
      });
    }
  });
}

export async function runSetup() {
  console.log('═══════════════════════════════════════════════════════════════════');
  console.log('🚀 MCP Gestão de Tarefas - Login e Configuração Automática');
  console.log('═══════════════════════════════════════════════════════════════════\n');

  const DEFAULT_API_URL = 'https://gestaotarefas-codemar.marica.rj.gov.br';

  const options = parseArgs();
  let token = options.token;
  let apiUrl =
    options.apiUrl ||
    process.env.GESTAO_TAREFAS_API_URL ||
    '';
  let email = options.email;
  let password = options.password;

  if (!apiUrl) {
    apiUrl = await promptInput('👉 URL do Gestão de Tarefas', DEFAULT_API_URL);
  }

  if (!apiUrl) {
    console.error('\n❌ A URL do Gestão de Tarefas é obrigatória.');
    process.exit(1);
  }

  // Se não foi fornecido token ou credenciais via linha de comando, solicita
  if (!token && (!email || !password)) {
    console.log(`🌐 Servidor: ${apiUrl}\n`);
    email = await promptInput('👉 Seu E-mail de login');
    password = await promptHiddenPassword('👉 Sua Senha');
  }

  // Realiza o login automático
  if (!token && email && password) {
    console.log('\n⏳ Realizando login automático no Gestão de Tarefas...');
    try {
      const result = await performAutomatedLogin(apiUrl, email, password);
      token = result.authValue;
      console.log('✅ Login realizado com sucesso!');
    } catch (err: any) {
      console.error(`\n❌ Falha na autenticação: ${err.message}`);
      console.error('   Verifique suas credenciais ou a conexão com o servidor.');
      process.exit(1);
    }
  }

  if (!token) {
    console.error('\n❌ Nenhum token ou credencial válida foi configurada.');
    process.exit(1);
  }

  // Compatibilidade com a aplicação atual: o login web fornece cookies de
  // sessão, não um Bearer token. Salvar um único valor por nome evita manter
  // uma sessão antiga e uma nova no mesmo Header Cookie.
  if (token.includes('XSRF-TOKEN') || token.includes(';')) {
    token = normalizeCookieHeader(token);
  }

  // 1. Salvar no arquivo .env
  const envPath = path.resolve(process.cwd(), '.env');
  let envContent = '';

  if (fs.existsSync(envPath)) {
    envContent = fs.readFileSync(envPath, 'utf8');
  } else {
    const examplePath = path.resolve(process.cwd(), '.env.example');
    if (fs.existsSync(examplePath)) {
      envContent = fs.readFileSync(examplePath, 'utf8');
    }
  }

  const updateEnvKey = (content: string, key: string, value: string): string => {
    const regex = new RegExp(`^${key}=.*$`, 'm');
    if (regex.test(content)) {
      return content.replace(regex, `${key}=${value}`);
    }
    return `${content}\n${key}=${value}`.trim() + '\n';
  };

  envContent = updateEnvKey(envContent, 'GESTAO_TAREFAS_API_URL', apiUrl);
  envContent = updateEnvKey(envContent, 'GESTAO_TAREFAS_API_TOKEN', token);
  if (email) {
    envContent = updateEnvKey(envContent, 'GESTAO_TAREFAS_EMAIL', email);
  }
  if (password) {
    envContent = updateEnvKey(envContent, 'GESTAO_TAREFAS_PASSWORD', password);
  }
  envContent = updateEnvKey(envContent, 'OFFLINE_QUEUE_PATH', '~/.gestao-tarefas-mcp/queue.sqlite');
  envContent = updateEnvKey(envContent, 'IGNORE_EXTERNAL_PROJECTS', 'true');

  fs.writeFileSync(envPath, envContent, 'utf8');

  // 2. Salva também globalmente em ~/.gestao-tarefas-mcp/config.json
  const userConfigDir = path.join(homeDir(), '.gestao-tarefas-mcp');
  if (!fs.existsSync(userConfigDir)) {
    fs.mkdirSync(userConfigDir, { recursive: true });
  }
  fs.writeFileSync(
    path.join(userConfigDir, 'config.json'),
    JSON.stringify(
      {
        apiUrl,
        apiToken: token,
        email: email || undefined,
        password: password || undefined,
        updatedAt: new Date().toISOString(),
      },
      null,
      2
    ),
    'utf8'
  );

  // 3. Injeta automaticamente nos arquivos de configuração dos clientes MCP detectados
  const binaryPath = path.resolve(process.cwd(), 'dist/mcp-gestao-tarefas');
  const injectedConfigs = injectIntoMcpClients(binaryPath, apiUrl, token);

  // 4. Injeta a Skill nos clientes suportados (Codex, Antigravity CLI, Claude e Pi)
  const injectedSkills = injectSkills(process.cwd());

  // 5. Garante o pi-mcp-adapter instalado quando o harness Pi for detectado
  let piAdapter: { installed: boolean; attempted: boolean } | null = null;
  if (fs.existsSync(getPiAgentDir())) {
    piAdapter = ensurePiMcpAdapter();
    if (piAdapter.installed) {
      console.log(
        piAdapter.attempted
          ? '🧩 pi-mcp-adapter instalado via `pi install npm:pi-mcp-adapter`'
          : '🧩 pi-mcp-adapter já estava instalado no Pi'
      );
    } else {
      console.log(
        '⚠️  Não foi possível instalar o pi-mcp-adapter automaticamente.'
      );
      console.log('   Execute manualmente: pi install npm:pi-mcp-adapter');
    }
  }

  console.log('\n✅ Configuração e Token salvos com sucesso!');
  console.log(`   🌐 API URL: ${apiUrl}`);
  console.log(`   📁 Arquivo .env atualizado`);
  console.log(`   💾 Cache global atualizado (~/.gestao-tarefas-mcp/config.json)`);

  if (injectedConfigs.length > 0) {
    console.log('\n🤖 Servidor MCP configurado automaticamente em:');
    injectedConfigs.forEach((c) => console.log(`   ✓ ${c}`));
  }

  if (injectedSkills.length > 0) {
    console.log('\n🧠 Skill gestao-tarefas instalada automaticamente em:');
    injectedSkills.forEach((s) => console.log(`   ✓ ${s}`));
  }

  console.log('\n🎉 Tudo pronto! Não é necessário colar nada manualmente. O MCP já está ativo!\n');
  process.exit(0);
}

if (import.meta.main) {
  runSetup()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Erro durante o setup:', err);
      process.exit(1);
    });
}
