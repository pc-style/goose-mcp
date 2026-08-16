#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

export class GooseSubagentServer {
  constructor({ rootDirectory = process.env.GOOSE_MCP_ROOT || process.cwd(), timeoutMs = Number(process.env.GOOSE_MCP_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS, spawnProcess = spawn } = {}) {
    this.rootDirectory = path.resolve(rootDirectory);
    this.timeoutMs = Math.max(1, Math.min(timeoutMs, 60 * 60 * 1000));
    this.spawnProcess = spawnProcess;
    this.activeSubagents = new Map();
    this.server = new Server({ name: 'goose-subagents', version: '1.0.0' }, { capabilities: { tools: {} } });
    this.setupToolHandlers();
  }

  setupToolHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
      { name: 'delegate_to_subagents', description: 'Delegate tasks to Goose CLI subagents within the configured workspace root', inputSchema: { type: 'object', properties: {
        task: { type: 'string' }, agents: { type: 'array', minItems: 1, items: { type: 'object', properties: { role: { type: 'string' }, instructions: { type: 'string' }, recipe: { type: 'string' } }, required: ['role', 'instructions'], additionalProperties: false } },
        execution_mode: { type: 'string', enum: ['parallel', 'sequential'], default: 'parallel' }, working_directory: { type: 'string', description: 'Existing directory under GOOSE_MCP_ROOT (defaults to the root)' }
      }, required: ['task', 'agents'], additionalProperties: false } },
      { name: 'create_goose_recipe', description: 'Create a reusable Goose recipe in the configured workspace', inputSchema: { type: 'object', properties: {
        recipe_name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' }, role: { type: 'string' }, instructions: { type: 'string' }, extensions: { type: 'array', items: { type: 'string' } }, parameters: { type: 'object' }
      }, required: ['recipe_name', 'role', 'instructions'], additionalProperties: false } },
      { name: 'list_active_subagents', description: 'List subagent sessions and their status', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
      { name: 'get_subagent_results', description: 'Get results from a subagent session', inputSchema: { type: 'object', properties: { session_id: { type: 'string' } }, required: ['session_id'], additionalProperties: false } }
    ] }));

    this.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      try {
        if (params.name === 'delegate_to_subagents') return await this.delegateToSubagents(params.arguments);
        if (params.name === 'create_goose_recipe') return await this.createGooseRecipe(params.arguments);
        if (params.name === 'list_active_subagents') return this.listActiveSubagents();
        if (params.name === 'get_subagent_results') return this.getSubagentResults(params.arguments);
        throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${params.name}`);
      } catch (error) {
        if (error instanceof McpError) throw error;
        throw new McpError(ErrorCode.InternalError, `Error executing ${params.name}: ${error.message}`);
      }
    });
  }

  async resolveWorkingDirectory(candidate = '.') {
    const root = await fs.realpath(this.rootDirectory);
    const requested = path.resolve(root, candidate);
    const resolved = await fs.realpath(requested);
    const relative = path.relative(root, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('working_directory must be within GOOSE_MCP_ROOT');
    if (!(await fs.stat(resolved)).isDirectory()) throw new Error('working_directory must be a directory');
    return resolved;
  }

  async delegateToSubagents({ task, agents, execution_mode = 'parallel', working_directory = '.' }) {
    if (typeof task !== 'string' || !task.trim() || !Array.isArray(agents) || agents.length === 0) throw new Error('task and at least one agent are required');
    const workingDirectory = await this.resolveWorkingDirectory(working_directory);
    const sessionId = randomUUID();
    const session = { task, agents, execution_mode, workingDirectory, status: 'starting', startTime: new Date() };
    this.activeSubagents.set(sessionId, session);
    try {
      session.process = this.executeGoose(this.createDelegationPrompt(task, agents, execution_mode), workingDirectory, sessionId);
      session.status = 'running';
    } catch (error) {
      this.activeSubagents.delete(sessionId);
      throw error;
    }
    return { content: [{ type: 'text', text: `Successfully delegated task to ${agents.length} subagents in ${execution_mode} mode.\n\nSession ID: ${sessionId}\nTask: ${task}\n\nUse get_subagent_results with session_id "${sessionId}" to retrieve results.` }] };
  }

  createDelegationPrompt(task, agents, executionMode) {
    const descriptions = agents.map(a => `${a.role} with instructions: "${a.instructions}"${a.recipe ? ` using recipe "${a.recipe}"` : ''}`).join(', ');
    return `Use ${agents.length} subagents working ${executionMode === 'parallel' ? 'in parallel simultaneously' : 'sequentially one after another'} to complete this task: "${task}".\n\nCreate these specialized subagents: ${descriptions}.\n\nEach subagent should work independently on their assigned part of the task. Provide a comprehensive summary of all results when complete.`;
  }

  executeGoose(prompt, workingDirectory, sessionId) {
    const child = this.spawnProcess('goose', ['run', '--text', prompt, '--name', sessionId, '--path', workingDirectory, '--no-session'], {
      stdio: ['ignore', 'pipe', 'pipe'], cwd: workingDirectory, env: { ...process.env, ALPHA_FEATURES: 'true' }, detached: process.platform !== 'win32'
    });
    let output = '', errorOutput = '', outputBytes = 0, finished = false;
    const append = (current, data) => {
      outputBytes += data.length;
      if (outputBytes > MAX_OUTPUT_BYTES) { this.terminateProcess(child); return current; }
      return current + data.toString();
    };
    child.stdout?.on('data', data => { output = append(output, data); });
    child.stderr?.on('data', data => { errorOutput = append(errorOutput, data); });
    const timer = setTimeout(() => {
      const session = this.activeSubagents.get(sessionId);
      if (session) { session.status = 'timed_out'; session.error = `Goose exceeded ${this.timeoutMs}ms timeout`; }
      this.terminateProcess(child);
    }, this.timeoutMs);
    timer.unref?.();
    const finish = (status, error) => {
      if (finished) return;
      finished = true; clearTimeout(timer);
      const session = this.activeSubagents.get(sessionId);
      if (session) Object.assign(session, { status: session.status === 'timed_out' ? 'timed_out' : status, output, error: session.error || error || errorOutput, endTime: new Date(), process: undefined });
    };
    child.once('error', error => finish('failed', `Failed to start Goose: ${error.message}`));
    child.once('close', code => finish(code === 0 ? 'completed' : 'failed'));
    return child;
  }

  terminateProcess(child) {
    if (!child || child.killed) return;
    try { process.platform === 'win32' ? child.kill('SIGTERM') : process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
    const force = setTimeout(() => { try { process.platform === 'win32' ? child.kill('SIGKILL') : process.kill(-child.pid, 'SIGKILL'); } catch {} }, 5000);
    force.unref?.();
  }

  async createGooseRecipe({ recipe_name, role, instructions, extensions = [], parameters = {} }) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(recipe_name)) throw new Error('recipe_name may contain only letters, numbers, underscores, and hyphens (maximum 64 characters)');
    const root = await fs.realpath(this.rootDirectory);
    const requestedRecipesDir = path.join(root, 'goose-recipes');
    await fs.mkdir(requestedRecipesDir, { recursive: true });
    const recipesDir = await fs.realpath(requestedRecipesDir);
    if (path.dirname(recipesDir) !== root) throw new Error('goose-recipes must be a directory directly within GOOSE_MCP_ROOT');
    const recipeFile = path.join(recipesDir, `${recipe_name}.yaml`);
    const recipe = { id: recipe_name, version: '1.0.0', title: `${role.replace(/_/g, ' ')} Recipe`, description: `Specialized subagent for ${role}`, instructions, extensions: extensions.map(name => ({ type: 'builtin', name, timeout: 300, bundled: true })), parameters, prompt: instructions };
    await fs.writeFile(recipeFile, this.objectToYaml(recipe), { flag: 'wx', mode: 0o600 });
    return { content: [{ type: 'text', text: `Successfully created Goose recipe "${recipe_name}" at ${recipeFile}` }] };
  }

  objectToYaml(obj, indent = 0) {
    const spaces = '  '.repeat(indent); let yaml = '';
    for (const [key, value] of Object.entries(obj)) {
      if (value == null) continue;
      if (Array.isArray(value)) { yaml += `${spaces}${key}:\n`; for (const item of value) yaml += typeof item === 'object' ? `${spaces}-\n${this.objectToYaml(item, indent + 1)}` : `${spaces}- ${JSON.stringify(item)}\n`; }
      else if (typeof value === 'object') yaml += `${spaces}${key}:\n${this.objectToYaml(value, indent + 1)}`;
      else yaml += `${spaces}${key}: ${JSON.stringify(value)}\n`;
    }
    return yaml;
  }

  listActiveSubagents() {
    const sessions = [...this.activeSubagents].map(([id, s]) => `Session: ${id}\nTask: ${s.task}\nAgents: ${s.agents.length} (${s.execution_mode})\nStatus: ${s.status}`);
    return { content: [{ type: 'text', text: sessions.length ? `Subagent Sessions:\n\n${sessions.join('\n\n')}` : 'No subagent sessions.' }] };
  }

  getSubagentResults({ session_id }) {
    const s = this.activeSubagents.get(session_id);
    if (!s) throw new McpError(ErrorCode.InvalidRequest, `Session ${session_id} not found`);
    return { content: [{ type: 'text', text: `Subagent Session Results\n\nSession ID: ${session_id}\nTask: ${s.task}\nStatus: ${s.status}\n\nOutput:\n${s.output || 'No output yet'}\n\n${s.error ? `Errors:\n${s.error}` : ''}` }] };
  }

  shutdown() { for (const session of this.activeSubagents.values()) this.terminateProcess(session.process); }
  async run() { await fs.realpath(this.rootDirectory); await this.server.connect(new StdioServerTransport()); console.error('Goose Subagents MCP server running on stdio'); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = new GooseSubagentServer();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { server.shutdown(); process.exitCode = 0; });
  server.run().catch(error => { console.error(error.message); process.exitCode = 1; });
}
