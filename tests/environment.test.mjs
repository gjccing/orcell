import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { AdapterRegistry } from '../dist/adapters/registry.js';
import { EnvironmentManager } from '../dist/resources/manager.js';
import { resolveResources } from '../dist/resources/resolver.js';
import { requirementsIdentity, sha256 } from '../dist/resources/identity.js';

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

class FakeAdapter {
  id = 'fake';
  installs = 0;
  failOnce = false;
  delayMs = 0;
  rewriteLock = false;
  marker;

  constructor(marker) {
    this.marker = marker;
  }

  supports(language) {
    return language === 'javascript' || language === 'typescript';
  }

  resolveRuntimeVersion(requested) {
    return requested || '1.0.0';
  }

  normalizeDependencies(raw) {
    return raw ? JSON.parse(raw) : {};
  }

  toolchain(language) {
    return language === 'typescript' ? { compiler: 'fake-ts' } : {};
  }

  installSettings() {
    return { packageManager: 'fake' };
  }

  lockFileName() {
    return 'deps.lock';
  }

  async provisionRuntime(requirements) {
    return {
      name: 'fake',
      version: requirements.resolvedRuntime.slice(requirements.runtime.length + 1),
      executable: process.execPath,
    };
  }

  async installDependencies(requirements, environmentDir, _runtime, existingLock) {
    this.installs += 1;
    if (this.marker) {
      await writeFile(this.marker, `${await readFile(this.marker, 'utf8').catch(() => '')}install\n`);
    }
    if (this.failOnce) {
      this.failOnce = false;
      throw new Error('install failed');
    }
    if (this.delayMs) await sleep(this.delayMs);
    await writeFile(join(environmentDir, 'package.json'), '{}\n');
    let content = '';
    if (Object.keys(requirements.dependencies).length > 0) {
      content = existingLock ?? `${JSON.stringify({ lockfileVersion: 1, name: requirements.identity })}\n`;
      if (this.rewriteLock && existingLock) content = `${existingLock}changed\n`;
      await writeFile(join(environmentDir, this.lockFileName()), content);
      await mkdir(join(environmentDir, 'node_modules'), { recursive: true });
    }
    return { content, hash: sha256(content) };
  }

  async readLock(environmentDir, requirements) {
    if (Object.keys(requirements.dependencies).length === 0) return { content: '', hash: sha256('') };
    const content = await readFile(join(environmentDir, this.lockFileName()), 'utf8');
    return { content, hash: sha256(content) };
  }

  async validateEnvironment(environmentDir, requirements) {
    try {
      await access(join(environmentDir, 'package.json'));
      if (Object.keys(requirements.dependencies).length > 0) {
        await access(join(environmentDir, this.lockFileName()));
        await access(join(environmentDir, 'node_modules'));
      }
      return true;
    } catch {
      return false;
    }
  }
}

function fakeRequirements(overrides = {}) {
  const dependencies = overrides.dependencies ?? {};
  const resolvedRuntime = overrides.resolvedRuntime ?? 'fake@1.0.0';
  const identity = requirementsIdentity({
    adapter: 'fake',
    resolvedRuntime,
    platform: process.platform,
    architecture: process.arch,
    dependencies,
  });
  return {
    language: 'javascript',
    adapter: 'fake',
    runtime: 'fake',
    version: null,
    resolvedRuntime,
    platform: process.platform,
    architecture: process.arch,
    dependencies,
    toolchain: {},
    identity,
    ...overrides,
    identity,
    dependencies,
    resolvedRuntime,
  };
}

function managerFor(adapter, root) {
  const adapters = new AdapterRegistry();
  adapters.register(adapter);
  return new EnvironmentManager(adapters, root);
}

test('resource resolver does not install or download resources', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-resolve-'));
  const source = await readFile(resolve('src/resources/resolver.ts'), 'utf8');
  assert.doesNotMatch(source, /npm |installDependencies|provisionRuntime|mkdir|fetch\(/);
  const requirements = resolveResources({
    lang: 'javascript',
    version: '20.11.1',
    dependencies: '{"left-pad":"1.3.0"}',
  });
  assert.equal(requirements.adapter, 'node');
  assert.equal(requirements.resolvedRuntime, 'node@20.11.1');
  assert.deepEqual(requirements.dependencies, { 'left-pad': '1.3.0' });
  assert.equal(typeof requirements.identity, 'string');
  assert.deepEqual(await readdir(dir), []);
  await assert.rejects(() => access(join(dir, '.workflow')));
});

test('environment manager prepares and reuses an environment with a fake adapter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-fake-env-'));
  const root = join(dir, '.workflow');
  const adapter = new FakeAdapter();
  const manager = managerFor(adapter, root);
  const requirements = fakeRequirements({ dependencies: { 'left-pad': '1.3.0' } });
  const first = await manager.prepare(requirements);
  const second = await manager.prepare(requirements);
  assert.equal(first.path, second.path);
  assert.equal(first.requirementsIdentity, requirements.identity);
  assert.equal(adapter.installs, 1);
  assert.equal(await readFile(join(first.path, '.ready.json'), 'utf8').then((text) => JSON.parse(text).requirementsIdentity), requirements.identity);
});

test('JavaScript and TypeScript share one Node.js environment identity', async () => {
  const javascript = resolveResources({ lang: 'javascript' });
  const typescript = resolveResources({ lang: 'typescript' });
  assert.equal(javascript.identity, typescript.identity);
  assert.equal(javascript.resolvedRuntime, typescript.resolvedRuntime);
  assert.notEqual(javascript.language, typescript.language);

  const dir = await mkdtemp(join(tmpdir(), 'orcell-share-'));
  const root = join(dir, '.workflow');
  const adapter = new FakeAdapter();
  const manager = managerFor(adapter, root);
  const js = await manager.prepare(fakeRequirements({ language: 'javascript' }));
  const ts = await manager.prepare(fakeRequirements({ language: 'typescript', toolchain: { compiler: 'fake-ts' } }));
  assert.equal(js.path, ts.path);
  assert.equal(js.language, 'javascript');
  assert.equal(ts.language, 'typescript');
  assert.equal(ts.compiler, 'fake-ts');
  assert.equal(adapter.installs, 1);
});

test('different runtime versions and dependency declarations use different environments', async () => {
  const current = resolveResources({ lang: 'javascript' });
  const other = resolveResources({ lang: 'javascript', version: '20.11.1' });
  const withDeps = resolveResources({ lang: 'javascript', dependencies: '{"left-pad":"1.3.0"}' });
  assert.notEqual(current.identity, other.identity);
  assert.notEqual(current.identity, withDeps.identity);

  const dir = await mkdtemp(join(tmpdir(), 'orcell-split-'));
  const root = join(dir, '.workflow');
  const adapter = new FakeAdapter();
  const manager = managerFor(adapter, root);
  const first = await manager.prepare(fakeRequirements());
  const second = await manager.prepare(fakeRequirements({ resolvedRuntime: 'fake@2.0.0' }));
  const third = await manager.prepare(fakeRequirements({ dependencies: { 'left-pad': '1.3.0' } }));
  assert.notEqual(first.path, second.path);
  assert.notEqual(first.path, third.path);
  assert.equal((await readdir(join(root, 'environments'))).length, 3);
});

test('the same resource requirements reuse the existing dependency lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-lock-'));
  const root = join(dir, '.workflow');
  const adapter = new FakeAdapter();
  const manager = managerFor(adapter, root);
  const requirements = fakeRequirements({ dependencies: { 'left-pad': '1.3.0' } });
  const first = await manager.prepare(requirements);
  const lockPath = join(root, 'dependency-locks', requirements.identity, adapter.lockFileName());
  const original = await readFile(lockPath, 'utf8');
  await rm(join(first.path, 'node_modules'), { recursive: true, force: true });
  const rebuilt = await manager.prepare(requirements);
  assert.equal(await readFile(lockPath, 'utf8'), original);
  assert.equal(await readFile(join(rebuilt.path, adapter.lockFileName()), 'utf8'), original);
  assert.equal(adapter.installs, 2);

  adapter.rewriteLock = true;
  await rm(join(rebuilt.path, 'node_modules'), { recursive: true, force: true });
  await assert.rejects(() => manager.prepare(requirements), /Dependency lock/);
  assert.equal(await readFile(lockPath, 'utf8'), original);
});

test('damaged or incomplete cache entries are not reused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-damaged-'));
  const root = join(dir, '.workflow');
  const adapter = new FakeAdapter();
  const manager = managerFor(adapter, root);
  const requirements = fakeRequirements({ dependencies: { 'left-pad': '1.3.0' } });
  const prepared = await manager.prepare(requirements);
  await rm(join(prepared.path, '.ready.json'));
  await writeFile(join(prepared.path, 'package.json'), 'broken');
  const rebuilt = await manager.prepare(requirements);
  assert.equal(JSON.parse(await readFile(join(rebuilt.path, '.ready.json'), 'utf8')).requirementsIdentity, requirements.identity);
  assert.equal(adapter.installs, 2);

  const incomplete = fakeRequirements({ resolvedRuntime: 'fake@3.0.0' });
  await mkdir(join(root, 'environments', incomplete.identity), { recursive: true });
  await writeFile(join(root, 'environments', incomplete.identity, 'package.json'), '{}\n');
  const recovered = await manager.prepare(incomplete);
  assert.equal(JSON.parse(await readFile(join(recovered.path, '.ready.json'), 'utf8')).requirementsIdentity, incomplete.identity);
});

test('concurrent processes preparing the same resource do not corrupt it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-concurrent-'));
  const root = join(dir, '.workflow');
  const marker = join(dir, 'installs.log');
  await writeFile(marker, '');
  const requirements = fakeRequirements({ dependencies: { 'left-pad': '1.3.0' } });
  const script = `
    import { writeFile, readFile, mkdir, access } from 'node:fs/promises';
    import { join } from 'node:path';
    import { AdapterRegistry } from ${JSON.stringify(resolve('dist/adapters/registry.js'))};
    import { EnvironmentManager } from ${JSON.stringify(resolve('dist/resources/manager.js'))};
    import { sha256 } from ${JSON.stringify(resolve('dist/resources/identity.js'))};
    const root = ${JSON.stringify(root)};
    const marker = ${JSON.stringify(marker)};
    const requirements = ${JSON.stringify(requirements)};
    class FakeAdapter {
      id = 'fake';
      supports() { return true; }
      resolveRuntimeVersion(requested) { return requested || '1.0.0'; }
      normalizeDependencies() { return {}; }
      toolchain() { return {}; }
      installSettings() { return { packageManager: 'fake' }; }
      lockFileName() { return 'deps.lock'; }
      async provisionRuntime(req) {
        return { name: 'fake', version: req.resolvedRuntime.slice(5), executable: process.execPath };
      }
      async installDependencies(req, environmentDir, _runtime, existingLock) {
        await writeFile(marker, (await readFile(marker, 'utf8')) + process.pid + '\\n');
        await new Promise((resolve) => setTimeout(resolve, 250));
        await writeFile(join(environmentDir, 'package.json'), '{}\\n');
        const content = existingLock ?? JSON.stringify({ lockfileVersion: 1, name: req.identity }) + '\\n';
        await writeFile(join(environmentDir, 'deps.lock'), content);
        await mkdir(join(environmentDir, 'node_modules'), { recursive: true });
        return { content, hash: sha256(content) };
      }
      async readLock(environmentDir) {
        const content = await readFile(join(environmentDir, 'deps.lock'), 'utf8');
        return { content, hash: sha256(content) };
      }
      async validateEnvironment(environmentDir) {
        try {
          await access(join(environmentDir, 'package.json'));
          await access(join(environmentDir, 'deps.lock'));
          await access(join(environmentDir, 'node_modules'));
          return true;
        } catch { return false; }
      }
    }
    const adapters = new AdapterRegistry();
    adapters.register(new FakeAdapter());
    const prepared = await new EnvironmentManager(adapters, root).prepare(requirements);
    console.log(prepared.path);
  `;
  const run = () => new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => {
      if (code === 0) resolvePromise(stdout.trim());
      else reject(new Error(stderr || stdout));
    });
  });
  const [left, right] = await Promise.all([run(), run()]);
  assert.equal(left, right);
  const installs = (await readFile(marker, 'utf8')).trim().split('\n').filter(Boolean);
  assert.equal(installs.length, 1);
  assert.equal((await readdir(join(root, 'environments'))).filter((name) => !name.includes('.replacing-')).length, 1);
  JSON.parse(await readFile(join(left, '.ready.json'), 'utf8'));
});

test('a failed resource preparation can be retried safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-retry-'));
  const root = join(dir, '.workflow');
  const adapter = new FakeAdapter();
  adapter.failOnce = true;
  const manager = managerFor(adapter, root);
  const requirements = fakeRequirements({ dependencies: { 'left-pad': '1.3.0' } });
  await assert.rejects(() => manager.prepare(requirements), /install failed/);
  await assert.rejects(() => access(join(root, 'environments', requirements.identity, '.ready.json')));
  const prepared = await manager.prepare(requirements);
  assert.equal(JSON.parse(await readFile(join(prepared.path, '.ready.json'), 'utf8')).requirementsIdentity, requirements.identity);
  assert.equal(adapter.installs, 2);
});

test('concurrent processes recovering a stale lock do not steal a new lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-stale-lock-'));
  const root = join(dir, '.workflow');
  const lockDir = join(root, 'locks', 'stale-resource');
  const counter = join(dir, 'counter');
  const busy = join(dir, 'busy');
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: 999999, token: 'dead', at: 1 }));
  await writeFile(counter, '0');
  const script = `
    import { readFile, writeFile, access, rm } from 'node:fs/promises';
    import { withResourceLock } from ${JSON.stringify(resolve('dist/resources/lock.js'))};
    const lockDir = ${JSON.stringify(lockDir)};
    const counter = ${JSON.stringify(counter)};
    const busy = ${JSON.stringify(busy)};
    await withResourceLock(lockDir, async () => {
      try {
        await access(busy);
        throw new Error('overlapping lock holders');
      } catch (error) {
        if (error.message === 'overlapping lock holders') throw error;
      }
      await writeFile(busy, String(process.pid));
      await new Promise((resolve) => setTimeout(resolve, 150));
      const current = Number(await readFile(counter, 'utf8'));
      await writeFile(counter, String(current + 1));
      await rm(busy, { force: true });
    });
  `;
  const run = () => new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(stderr));
    });
  });
  await Promise.all([run(), run(), run()]);
  assert.equal(await readFile(counter, 'utf8'), '3');
});

test('runtime library does not depend on a concrete environment loader', async () => {
  const files = [
    'src/runtime/expressions.ts',
    'src/runtime/session.ts',
    'src/runtime/invoke.ts',
    'src/runtime/executor.ts',
    'src/runtime/index.ts',
    'src/runtime/context.ts',
  ];
  for (const file of files) {
    const source = await readFile(resolve(file), 'utf8');
    assert.doesNotMatch(source, /loaders\/environment|adapters\/node|node-runtime|PreparedEnvironment|EnvironmentLoader|EnvironmentManager/);
  }
  const expressions = await readFile(resolve('src/runtime/expressions.ts'), 'utf8');
  assert.match(expressions, /ExpressionEvaluator/);
});
