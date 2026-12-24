import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const json = async (path) => JSON.parse(await read(path));

// The ways the code names a check. A new way has to be added here.
const ID_PATTERNS = [
  /\bid: '([a-z-]+)'/g,
  /(?:listed|grouped)\('(?:fail|warn|ok|skip)', '([a-z-]+)'/g,
  /\b(?:ok|fail|list|rejected|stillLoading|phase)\('([a-z-]+)'/g,
  /\['[a-z]+', '(?:fail|warn)', '([a-z-]+)', '[a-z]+', '/g,
  /\['([a-z]+)', [a-zA-Z]+\]/g,
];

test('docs: the README table lists every check in the code, and no other', async () => {
  const src = new URL('../src/', import.meta.url);
  const code = (await Promise.all((await readdir(src)).map((name) => read(`src/${name}`)))).join('\n');
  const inCode = new Set(ID_PATTERNS.flatMap((pattern) => [...code.matchAll(pattern)].map((match) => match[1])));
  const table = (await read('README.md')).split('## Checks')[1].split('\n## ')[0];
  const listed = [...table.matchAll(/^\| `([a-z-]+)` \|/gm)].map((match) => match[1]);
  assert.deepEqual(listed.toSorted(), [...inCode].sort());
});

test('docs: the README names every option of the command', async () => {
  const options = (await read('src/cli.js')).split('const OPTIONS = {')[1].split('\n};')[0];
  const names = [...options.matchAll(/^ {2}'?([a-z-]+)'?:/gm)].map((match) => match[1]);
  assert.ok(names.length >= 9);
  const readme = await read('README.md');
  for (const name of names) assert.ok(readme.includes(`--${name}`), `--${name}`);
});

test('docs: the package, registry entry and plugin agree on name and version', async () => {
  const [pack, server, plugin] = await Promise.all(
    ['package.json', 'server.json', '.claude-plugin/plugin.json'].map(json),
  );
  assert.deepEqual(
    [server.version, ...server.packages.map((entry) => entry.version), plugin.version],
    [pack.version, pack.version, pack.version],
  );
  assert.equal(server.name, pack.mcpName);
  assert.equal(server.packages[0].identifier, pack.name);
  assert.equal(plugin.name, pack.name);
  assert.ok(plugin.mcpServers.webcheck.args.includes(`${pack.name}@${pack.version}`));
  // The registry's schema allows no more.
  assert.ok(server.description.length <= 100);
});

test('docs: the package ships what the skill and plugin need', async () => {
  const { files } = await json('package.json');
  assert.deepEqual(files.toSorted(), ['.claude-plugin', 'server.json', 'skills', 'src']);
});

test('docs: publishing starts from a version tag and nothing else', async () => {
  const workflow = (await read('.github/workflows/publish.yml')).replace(/\r/g, '');
  const triggers = workflow.split('\non:\n')[1].split('\njobs:')[0];
  assert.equal(triggers.trim(), 'push:\n    tags: ["v*"]');
});

test('docs: the repository says how its plugin is installed, and can be installed that way', async () => {
  const [market, plugin, readme] = await Promise.all([
    json('.claude-plugin/marketplace.json'),
    json('.claude-plugin/plugin.json'),
    read('README.md'),
  ]);
  assert.deepEqual(market.plugins.map((entry) => [entry.name, entry.source]), [[plugin.name, './']]);
  assert.ok(market.name && market.owner.name);
  assert.ok(readme.includes('/plugin marketplace add EntropicEquanimity/blondie-webcheck'));
  assert.ok(readme.includes(`/plugin install ${plugin.name}@${market.name}`));
  // For Windows users of the plugin, whose server is started with bare npx.
  assert.match(readme, /plugin's server does not start.*\/mcp.*claude mcp add webcheck -- cmd \/c npx/s);
});
