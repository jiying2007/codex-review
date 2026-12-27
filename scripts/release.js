'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { isDeepStrictEqual } = require('util');

const ROOT = path.resolve(__dirname, '..');
const RELEASE_FILES = ['CHANGELOG.md', 'package-lock.json', 'package.json', 'product-contract.json'];
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function fail(message) { throw new Error(message); }
function parseVersion(value) {
  const match = SEMVER.exec(String(value || ''));
  if (!match) fail(`版本必须是严格 SemVer（MAJOR.MINOR.PATCH）: ${value || '<empty>'}`);
  return match.slice(1).map(Number);
}
function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}
function updateChangelog(source, version) {
  const marker = '## Unreleased';
  const start = source.indexOf(marker);
  if (start < 0) fail('CHANGELOG.md 缺少 "## Unreleased"');
  const contentStart = start + marker.length;
  const nextHeading = source.indexOf('\n## ', contentStart);
  if (nextHeading < 0) fail('CHANGELOG.md 缺少已有版本标题');
  const notes = source.slice(contentStart, nextHeading).trim();
  if (!notes) fail('CHANGELOG.md 的 Unreleased 区域为空');
  if (source.includes(`\n## ${version}\n`)) fail(`CHANGELOG.md 已存在 ${version}`);
  return `${source.slice(0, contentStart)}\n\n## ${version}\n\n${notes}\n${source.slice(nextHeading)}`;
}
function parseGitHubRemote(remote) {
  const value = String(remote || '').trim().replace(/\.git$/, '');
  const match = /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+)\/([^/]+)$/.exec(value);
  if (!match) fail(`origin 不是受支持的 GitHub URL: ${remote}`);
  return { owner: match[1], repo: match[2] };
}
function sameFiles(actual, expected = RELEASE_FILES) {
  const a = [...new Set(actual)].sort();
  const b = [...expected].sort();
  return a.length === b.length && a.every((item, index) => item === b[index]);
}
function platformCommand(command, platform = process.platform) {
  return platform === 'win32' && command === 'npm' ? 'npm.cmd' : command;
}
function run(command, args, options = {}) {
  const executable = platformCommand(command);
  const result = spawnSync(executable, args, {
    cwd: ROOT, encoding: 'utf8', stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  });
  if (result.error) fail(`${command} 启动失败: ${result.error.message}`);
  if (!options.allowCodes?.includes(result.status) && result.status !== 0) {
    const detail = options.capture ? (result.stderr || result.stdout || '').trim() : '';
    fail(`${command} ${args.join(' ')} 失败（exit ${result.status}）${detail ? `: ${detail}` : ''}`);
  }
  return options.capture ? (result.stdout || '').trim() : '';
}
function git(args, options = {}) { return run('git', args, { capture: true, ...options }); }
function readJson(name) { return JSON.parse(fs.readFileSync(path.join(ROOT, name), 'utf8')); }
function writeJson(name, value) { fs.writeFileSync(path.join(ROOT, name), `${JSON.stringify(value, null, 2)}\n`); }
function readReleaseMetadata() {
  const pkg = readJson('package.json');
  const lock = readJson('package-lock.json');
  const contract = readJson('product-contract.json');
  if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) fail('package.json 与 package-lock.json 版本不一致');
  if (contract.productVersion !== pkg.version) fail('product-contract.json 与 package.json 版本不一致');
  if (contract.productId !== pkg.name) fail('product-contract.json 与 package.json 产品身份不一致');
  return { pkg, lock, contract };
}
function changedFiles() {
  const tracked = git(['diff', '--name-only', 'HEAD', '--']).split('\n').filter(Boolean);
  const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean);
  return [...new Set([...tracked, ...untracked])];
}
function assertMainSynced() {
  if (git(['branch', '--show-current']) !== 'main') fail('发布只能从 main 分支执行');
  git(['fetch', '--quiet', 'origin', 'main']);
  const head = git(['rev-parse', 'HEAD']);
  const remote = git(['rev-parse', 'origin/main']);
  if (head !== remote) fail(`本地 main 与 origin/main 不一致（HEAD ${head.slice(0, 12)}，origin ${remote.slice(0, 12)}）`);
  return head;
}
function packageAtHead() { return JSON.parse(git(['show', 'HEAD:package.json'])); }
function assertTagAbsent(tag) {
  const result = spawnSync('git', ['ls-remote', '--exit-code', '--refs', 'origin', `refs/tags/${tag}`], { cwd: ROOT, encoding: 'utf8' });
  if (result.error) fail(`无法检查远端 Tag: ${result.error.message}`);
  if (result.status === 0) fail(`远端 Tag 已存在: ${tag}`);
  if (result.status !== 2) fail(`检查远端 Tag 失败（exit ${result.status}）: ${(result.stderr || '').trim()}`);
}
function releaseState() {
  const { pkg, contract } = readReleaseMetadata();
  const previous = packageAtHead();
  const previousContract = JSON.parse(git(['show', 'HEAD:product-contract.json']));
  parseVersion(pkg.version);
  if (compareVersions(pkg.version, previous.version) <= 0) fail(`版本必须递增: ${previous.version} -> ${pkg.version}`);
  if (previousContract.productVersion !== previous.version || previousContract.productId !== previous.name) fail('HEAD 的产品契约与 package.json 不一致');
  if (!isDeepStrictEqual({ ...contract, productVersion: previousContract.productVersion }, previousContract)) fail('发布只能更新 product-contract.json 的 productVersion，其他契约字段不得变更');
  if (!fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8').includes(`\n## ${pkg.version}\n`)) fail(`CHANGELOG.md 缺少 ${pkg.version} 标题`);
  return { pkg, previous, tag: `v${pkg.version}` };
}
function parseArgs(argv) {
  const args = [...argv];
  const command = args.shift();
  const options = { dryRun: false };
  const positional = [];
  while (args.length) {
    const value = args.shift();
    if (value === '--dry-run') options.dryRun = true;
    else if (value === '--help' || value === '-h') options.help = true;
    else if (value.startsWith('-')) fail(`未知选项: ${value}`);
    else positional.push(value);
  }
  return { command, positional, options };
}
function printHelp() {
  console.log(`Usage:
  npm run release:prepare -- X.Y.Z [--dry-run]
  npm run release:check -- [--dry-run]
  npm run release:push -- [--dry-run]

prepare  同步 package/lock/产品契约版本并把 Unreleased 迁移到版本标题，不提交
check    校验 main、变更白名单、远端 Tag，并执行 lock/check/package 门禁
push     重跑门禁，仅提交四个发布文件，推送 release/vX.Y.Z 给 PR 审查`);
}
function prepare(version, dryRun) {
  if (!version) fail('缺少目标版本，例如: npm run release:prepare -- 1.2.3');
  parseVersion(version);
  if (changedFiles().length) fail('prepare 前工作区必须干净');
  assertMainSynced();
  const { pkg, lock, contract } = readReleaseMetadata();
  if (compareVersions(version, pkg.version) <= 0) fail(`目标版本必须高于当前版本 ${pkg.version}`);
  assertTagAbsent(`v${version}`);
  const changelog = updateChangelog(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'), version);
  console.log(`[release] 准备 ${pkg.version} -> ${version}`);
  if (dryRun) return console.log(`[release] dry-run: 将只修改 ${RELEASE_FILES.join(', ')}`);
  pkg.version = version;
  lock.version = version;
  lock.packages[''].version = version;
  contract.productVersion = version;
  writeJson('package.json', pkg);
  writeJson('package-lock.json', lock);
  writeJson('product-contract.json', contract);
  fs.writeFileSync(path.join(ROOT, 'CHANGELOG.md'), changelog);
  console.log('[release] 已准备版本；请审阅 diff，然后运行 npm run release:check');
}
function check(dryRun = false) {
  assertMainSynced();
  const staged = git(['diff', '--cached', '--name-only']).split('\n').filter(Boolean);
  if (staged.length) fail(`check 前不得有已暂存文件: ${staged.join(', ')}`);
  const changes = changedFiles();
  if (!sameFiles(changes)) fail(`发布变更必须且只能包含 ${RELEASE_FILES.join(', ')}；当前: ${changes.join(', ') || '<none>'}`);
  const state = releaseState();
  assertTagAbsent(state.tag);
  console.log(`[release] 静态门禁通过: ${state.previous.version} -> ${state.pkg.version}`);
  if (dryRun) {
    console.log('[release] dry-run: 跳过 npm ci/check/package');
    return state;
  }
  run('npm', ['run', 'verify:lock']);
  run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund']);
  run('npm', ['run', 'check']);
  run('npm', ['run', 'package']);
  const vsix = path.join(ROOT, `${state.pkg.name}-${state.pkg.version}.vsix`);
  if (!fs.existsSync(vsix) || fs.statSync(vsix).size === 0) fail(`缺少预期 VSIX: ${path.basename(vsix)}`);
  console.log(`[release] 完整门禁通过: ${path.basename(vsix)}`);
  return state;
}
function push(options) {
  const state = check(options.dryRun);
  const branch = `release/${state.tag}`;
  if (options.dryRun) {
    console.log(`[release] dry-run: 将提交 ${RELEASE_FILES.join(', ')} 并推送 ${branch}，等待 PR 合并后手动发布`);
    return;
  }
  const remote = parseGitHubRemote(git(['remote', 'get-url', 'origin']));
  run('git', ['switch', '-c', branch]);
  git(['add', '--', ...RELEASE_FILES]);
  const staged = git(['diff', '--cached', '--name-only']).split('\n').filter(Boolean);
  if (!sameFiles(staged)) fail(`暂存区白名单校验失败: ${staged.join(', ')}`);
  run('git', ['diff', '--cached', '--check']);
  run('git', ['commit', '-m', `chore(release): 准备 ${state.tag}`]);
  run('git', ['push', '--set-upstream', 'origin', branch]);
  console.log(`[release] 通过 PR 合并到 main: https://github.com/${remote.owner}/${remote.repo}/compare/main...${branch}`);
}
async function main(argv = process.argv.slice(2)) {
  if (argv[0] === '--help' || argv[0] === '-h') return printHelp();
  const parsed = parseArgs(argv);
  if (!parsed.command || parsed.command === 'help' || parsed.options.help) return printHelp();
  if (parsed.command === 'prepare') {
    if (parsed.positional.length !== 1) fail('prepare 只接受一个目标版本参数');
    return prepare(parsed.positional[0], parsed.options.dryRun);
  }
  if (parsed.positional.length) fail(`命令 ${parsed.command} 不接受位置参数`);
  if (parsed.command === 'check') return check(parsed.options.dryRun);
  if (parsed.command === 'push') return push(parsed.options);
  fail(`未知命令: ${parsed.command}`);
}

if (require.main === module) main().catch(error => { console.error(`[release] ${error.message}`); process.exitCode = 1; });

module.exports = { compareVersions, parseGitHubRemote, parseVersion, platformCommand, sameFiles, updateChangelog };
