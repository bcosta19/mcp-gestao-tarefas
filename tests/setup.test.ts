import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  updateCodexTomlContent,
  injectIntoCodex,
  injectIntoOpenCode,
  injectIntoStandardJsonMcpClients,
  injectIntoPi,
  isPiMcpAdapterInstalled,
  getPiAgentDir,
  injectIntoOmp,
  getOmpAgentDir,
  parseArgs,
  injectSkills,
} from '../src/cli/setup.js';

describe('setup CLI - MCP configuration automation', () => {
  describe('updateCodexTomlContent', () => {
    const binaryPath = '/path/to/dist/mcp-gestao-tarefas';
    const projectCwd = '/path/to/project';
    const apiUrl = 'https://gestao.exemplo.gov.br';
    const token = 'session_cookie_123';

    it('should format a fresh config when content is empty', () => {
      const result = updateCodexTomlContent('', binaryPath, projectCwd, apiUrl, token);

      expect(result).toContain('[mcp_servers.gestao-tarefas]');
      expect(result).toContain(`command = "${binaryPath}"`);
      expect(result).not.toContain('args =');
      expect(result).toContain(`cwd = "${projectCwd}"`);
      expect(result).toContain('[mcp_servers.gestao-tarefas.env]');
      expect(result).toContain(`GESTAO_TAREFAS_API_URL = "${apiUrl}"`);
      expect(result).toContain(`GESTAO_TAREFAS_API_TOKEN = "${token}"`);
      expect(result).toContain('OFFLINE_QUEUE_PATH = "~/.gestao-tarefas-mcp/queue.sqlite"');
      expect(result).toContain('IGNORE_EXTERNAL_PROJECTS = "true"');
    });

    it('should append to existing config without corrupting other sections', () => {
      const initialToml = [
        'model = "gpt-5.4-mini"',
        '',
        '[projects."/home/user/project"]',
        'trust_level = "trusted"',
        '',
        '[mcp_servers.ai-memory]',
        'url = "http://10.0.0.1:49374/mcp"',
      ].join('\n');

      const result = updateCodexTomlContent(initialToml, binaryPath, projectCwd, apiUrl, token);

      expect(result).toContain('model = "gpt-5.4-mini"');
      expect(result).toContain('[projects."/home/user/project"]');
      expect(result).toContain('[mcp_servers.ai-memory]');
      expect(result).toContain('[mcp_servers.gestao-tarefas]');
      expect(result).toContain('[mcp_servers.gestao-tarefas.env]');
    });

    it('should replace existing [mcp_servers.gestao-tarefas] and preserve subsequent sections', () => {
      const initialToml = [
        'model = "gpt-5.4-mini"',
        '',
        '[mcp_servers.gestao-tarefas]',
        'command = "node"',
        'args = ["/old/path.js"]',
        'cwd = "/old/cwd"',
        '',
        '[mcp_servers.gestao-tarefas.env]',
        'GESTAO_TAREFAS_API_URL = "https://old.url"',
        '',
        '[tui]',
        'status_line_use_colors = true',
      ].join('\n');

      const result = updateCodexTomlContent(initialToml, binaryPath, projectCwd, apiUrl, token);

      expect(result).toContain('model = "gpt-5.4-mini"');
      expect(result).not.toContain('/old/path.js');
      expect(result).not.toContain('https://old.url');
      expect(result).not.toContain('command = "node"');
      expect(result).toContain(`command = "${binaryPath}"`);
      expect(result).toContain(`GESTAO_TAREFAS_API_URL = "${apiUrl}"`);
      expect(result).toContain('[tui]');
      expect(result).toContain('status_line_use_colors = true');
    });
  });

  describe('file injection helpers', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-setup-test-'));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('should inject into Codex config.toml', () => {
      const codexFile = path.join(tmpDir, 'config.toml');
      fs.writeFileSync(codexFile, 'model = "test"\n', 'utf8');

      const success = injectIntoCodex(
        codexFile,
        '/test/dist/mcp-gestao-tarefas',
        'https://test.gov.br',
        'tok123',
        '/test/cwd'
      );

      expect(success).toBe(true);
      const content = fs.readFileSync(codexFile, 'utf8');
      expect(content).toContain('[mcp_servers.gestao-tarefas]');
      expect(content).toContain('GESTAO_TAREFAS_API_URL = "https://test.gov.br"');
    });

    it('should inject into OpenCode config JSON', () => {
      const opencodeFile = path.join(tmpDir, 'opencode.json');
      fs.writeFileSync(opencodeFile, JSON.stringify({ autoupdate: false }), 'utf8');

      const success = injectIntoOpenCode(
        opencodeFile,
        '/test/dist/mcp-gestao-tarefas',
        'https://test.gov.br',
        'tok123'
      );

      expect(success).toBe(true);
      const content = JSON.parse(fs.readFileSync(opencodeFile, 'utf8'));
      expect(content.mcp['gestao-tarefas']).toBeDefined();
      expect(content.mcp['gestao-tarefas'].command).toEqual(['/test/dist/mcp-gestao-tarefas']);
      expect(content.mcp['gestao-tarefas'].environment.GESTAO_TAREFAS_API_URL).toBe(
        'https://test.gov.br'
      );
    });

    it('should inject into standard JSON MCP client', () => {
      const mcpFile = path.join(tmpDir, 'mcp_config.json');
      fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: {} }), 'utf8');

      const success = injectIntoStandardJsonMcpClients(
        mcpFile,
        '/test/dist/mcp-gestao-tarefas',
        'https://test.gov.br',
        'tok123'
      );

      expect(success).toBe(true);
      const content = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
      expect(content.mcpServers['gestao-tarefas']).toBeDefined();
      expect(content.mcpServers['gestao-tarefas'].command).toBe('/test/dist/mcp-gestao-tarefas');
      expect(content.mcpServers['gestao-tarefas'].args).toEqual([]);
    });

    describe('Pi harness (pi-mcp-adapter)', () => {
      it('should resolve the Pi agent dir from PI_CODING_AGENT_DIR', () => {
        const original = process.env.PI_CODING_AGENT_DIR;
        try {
          process.env.PI_CODING_AGENT_DIR = '/custom/pi/agent';
          expect(getPiAgentDir()).toBe('/custom/pi/agent');
        } finally {
          if (original === undefined) {
            delete process.env.PI_CODING_AGENT_DIR;
          } else {
            process.env.PI_CODING_AGENT_DIR = original;
          }
        }
      });

      it('should not inject when the Pi agent dir does not exist', () => {
        const success = injectIntoPi(
          '/test/dist/mcp-gestao-tarefas',
          'https://test.gov.br',
          'tok123',
          path.join(tmpDir, 'missing-pi')
        );

        expect(success).toBe(false);
      });

      it('should inject into ~/.pi/agent/mcp.json preserving other keys', () => {
        const piAgentDir = path.join(tmpDir, 'pi-agent');
        fs.mkdirSync(piAgentDir, { recursive: true });
        fs.writeFileSync(
          path.join(piAgentDir, 'mcp.json'),
          JSON.stringify({
            settings: { toolPrefix: 'short' },
            mcpServers: {},
          }),
          'utf8'
        );

        const success = injectIntoPi(
          '/test/dist/mcp-gestao-tarefas',
          'https://test.gov.br',
          'tok123',
          piAgentDir
        );

        expect(success).toBe(true);
        const content = JSON.parse(
          fs.readFileSync(path.join(piAgentDir, 'mcp.json'), 'utf8')
        );
        expect(content.settings.toolPrefix).toBe('short');
        expect(content.mcpServers['gestao-tarefas']).toBeDefined();
        expect(content.mcpServers['gestao-tarefas'].command).toBe('/test/dist/mcp-gestao-tarefas');
        expect(content.mcpServers['gestao-tarefas'].args).toEqual([]);
        expect(content.mcpServers['gestao-tarefas'].env.GESTAO_TAREFAS_API_URL).toBe(
          'https://test.gov.br'
        );
      });

      it('should detect an installed pi-mcp-adapter package', () => {
        const piAgentDir = path.join(tmpDir, 'pi-agent-adapter');
        fs.mkdirSync(path.join(piAgentDir, 'npm', 'pi-mcp-adapter'), { recursive: true });

        expect(isPiMcpAdapterInstalled(piAgentDir)).toBe(true);
        expect(isPiMcpAdapterInstalled(path.join(tmpDir, 'no-adapter'))).toBe(false);
      });
    });

    describe('omp harness', () => {
      it('should resolve the omp agent dir from PI_CONFIG_DIR and OMP_PROFILE', () => {
        const keys = ['HOME', 'PI_CONFIG_DIR', 'OMP_PROFILE', 'PI_PROFILE'] as const;
        const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
        try {
          process.env.HOME = '/home/u';
          for (const k of keys.slice(1)) delete process.env[k];
          expect(getOmpAgentDir()).toBe('/home/u/.omp/agent');

          process.env.OMP_PROFILE = 'default';
          expect(getOmpAgentDir()).toBe('/home/u/.omp/agent');

          process.env.OMP_PROFILE = 'work';
          expect(getOmpAgentDir()).toBe('/home/u/.omp/profiles/work/agent');

          // OMP_PROFILE definido (mesmo vazio) tem precedência sobre PI_PROFILE.
          process.env.OMP_PROFILE = '';
          process.env.PI_PROFILE = 'legacy';
          expect(getOmpAgentDir()).toBe('/home/u/.omp/agent');

          delete process.env.OMP_PROFILE;
          process.env.PI_CONFIG_DIR = '.omp-alt';
          expect(getOmpAgentDir()).toBe('/home/u/.omp-alt/profiles/legacy/agent');

          // PI_CONFIG_DIR absoluto é usado como está, sem prefixar o HOME.
          process.env.PI_CONFIG_DIR = '/abs/.omp-x';
          expect(getOmpAgentDir()).toBe('/abs/.omp-x/profiles/legacy/agent');
        } finally {
          for (const [k, v] of Object.entries(previous)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
          }
        }
      });

      it('should not inject when the omp agent dir does not exist', () => {
        expect(
          injectIntoOmp('/test/bin', 'https://test.gov.br', 'tok123', path.join(tmpDir, 'missing-omp'))
        ).toBe(false);
      });

      it('should replace a stale node entry and preserve other servers', () => {
        const ompAgentDir = path.join(tmpDir, 'omp-agent');
        fs.mkdirSync(ompAgentDir, { recursive: true });
        const mcpFile = path.join(ompAgentDir, 'mcp.json');
        fs.writeFileSync(
          mcpFile,
          JSON.stringify({
            mcpServers: {
              'ai-memory': { type: 'http', url: 'http://memory/mcp' },
              'gestao-tarefas': {
                type: 'stdio',
                command: 'node',
                args: ['/old/dist/index.js'],
                enabled: false,
              },
            },
          }),
          'utf8'
        );

        expect(
          injectIntoOmp('/test/dist/mcp-gestao-tarefas', 'https://test.gov.br', 'tok123', ompAgentDir)
        ).toBe(true);

        const content = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
        expect(content.mcpServers['ai-memory']).toEqual({ type: 'http', url: 'http://memory/mcp' });
        const server = content.mcpServers['gestao-tarefas'];
        expect(server.type).toBe('stdio');
        expect(server.enabled).toBe(true);
        expect(server.command).toBe('/test/dist/mcp-gestao-tarefas');
        expect(server.args).toEqual([]);
        expect(server.env.GESTAO_TAREFAS_API_URL).toBe('https://test.gov.br');
        expect(server.env.GESTAO_TAREFAS_API_TOKEN).toBe('tok123');
      });
    });

    it('should parse option values containing "=" intact', () => {
      const previousArgv = process.argv;
      process.argv = [
        'bun',
        'src/cli/setup.ts',
        '--token=XSRF-TOKEN=abc%3D; laravel_session=xyz=',
        '--password=p=a=s=s',
        '--api-url=https://x/?a=b',
      ];
      try {
        const options = parseArgs();
        expect(options.token).toBe('XSRF-TOKEN=abc%3D; laravel_session=xyz=');
        expect(options.password).toBe('p=a=s=s');
        expect(options.apiUrl).toBe('https://x/?a=b');
      } finally {
        process.argv = previousArgv;
      }
    });

    it('should inject skills into every agent directory using an isolated HOME', () => {
      const fakeHome = path.join(tmpDir, 'home');
      const fakeProjectDir = path.join(tmpDir, 'project');
      const fakeSkillDir = path.join(fakeProjectDir, 'skills', 'gestao-tarefas');
      fs.mkdirSync(fakeSkillDir, { recursive: true });
      fs.writeFileSync(path.join(fakeSkillDir, 'SKILL.md'), '# Skill content\n', 'utf8');

      // Diretórios-base de agentes que o injectSkills detecta: sem isolar a
      // HOME, o teste sobrescreveria as skills reais instaladas do usuário.
      const agentDirs = {
        codex: path.join(fakeHome, '.codex'),
        claude: path.join(fakeHome, '.claude'),
        antigravity: path.join(fakeHome, '.gemini', 'antigravity-cli'),
        pi: path.join(fakeHome, 'pi-agent'),
      };
      Object.values(agentDirs).forEach((dir) => fs.mkdirSync(dir, { recursive: true }));

      const previousEnv = {
        HOME: process.env.HOME,
        CODEX_HOME: process.env.CODEX_HOME,
        PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
      };
      process.env.HOME = fakeHome;
      process.env.CODEX_HOME = agentDirs.codex;
      process.env.PI_CODING_AGENT_DIR = agentDirs.pi;

      try {
        const updated = injectSkills(fakeProjectDir);

        const expectedTargets = [
          path.join(agentDirs.codex, 'skills', 'gestao-tarefas', 'SKILL.md'),
          path.join(agentDirs.claude, 'skills', 'gestao-tarefas', 'SKILL.md'),
          path.join(agentDirs.antigravity, 'skills', 'gestao-tarefas', 'SKILL.md'),
          path.join(agentDirs.pi, 'skills', 'gestao-tarefas', 'SKILL.md'),
        ];

        for (const target of expectedTargets) {
          expect(updated).toContain(target);
          expect(fs.readFileSync(target, 'utf8')).toBe('# Skill content\n');
        }
      } finally {
        for (const [key, value] of Object.entries(previousEnv)) {
          if (value === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = value;
          }
        }
      }
    });
  });
});
