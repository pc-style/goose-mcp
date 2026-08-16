import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { GooseSubagentServer } from '../src/index.js';

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'goose-mcp-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('working directories cannot escape the configured root', async (t) => {
  const root = await workspace(t);
  const server = new GooseSubagentServer({ rootDirectory: root });
  assert.equal(await server.resolveWorkingDirectory('.'), root);
  await assert.rejects(server.resolveWorkingDirectory('..'), /within GOOSE_MCP_ROOT/);

  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'goose-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.symlink(outside, path.join(root, 'escape'));
  await assert.rejects(server.resolveWorkingDirectory('escape'), /within GOOSE_MCP_ROOT/);
});

test('recipe names cannot traverse paths and existing recipes are not overwritten', async (t) => {
  const root = await workspace(t);
  const server = new GooseSubagentServer({ rootDirectory: root });
  const args = { recipe_name: 'reviewer', role: 'reviewer', instructions: 'Review.' };
  await assert.rejects(server.createGooseRecipe({ ...args, recipe_name: '../outside' }), /recipe_name/);
  await server.createGooseRecipe(args);
  await assert.rejects(server.createGooseRecipe(args), error => error.code === 'EEXIST');
});

test('delegation uses argv without a shell and timeout terminates the child', async (t) => {
  const root = await workspace(t);
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 99999999; child.killed = false;
  child.kill = signal => { child.killed = true; child.signal = signal; queueMicrotask(() => child.emit('close', null)); return true; };
  let invocation;
  const server = new GooseSubagentServer({ rootDirectory: root, timeoutMs: 10, spawnProcess: (...args) => { invocation = args; return child; } });
  const response = await server.delegateToSubagents({ task: 'test; touch /tmp/nope', agents: [{ role: 'test', instructions: 'test' }] });
  const id = response.content[0].text.match(/Session ID: ([a-f0-9-]+)/)[1];
  assert.equal(invocation[0], 'goose');
  assert.equal(invocation[2].shell, undefined);
  assert.equal(invocation[2].cwd, root);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(child.killed, true);
  assert.equal(server.activeSubagents.get(id).status, 'timed_out');
});
