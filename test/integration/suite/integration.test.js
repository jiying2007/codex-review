'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const vscode = require('vscode');
const pkg = require(path.join(__dirname, '..', '..', '..', 'package.json'));

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function exec(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', shell: false });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}
async function diags(file) { return vscode.languages.getDiagnostics(vscode.Uri.file(file)); }
async function show(file) { return vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file)); }
function getExtension() {
  const extension = vscode.extensions.getExtension('jiying2007.codex-review-safe');
  assert.ok(extension, 'Codex Review Safe extension not loaded');
  return extension;
}
async function reportFor(repo) {
  const api = await getExtension().activate();
  return JSON.stringify(api?.getLatestReviewReceipt?.(repo) || {});
}
function fakeTrace() {
  const file = process.env.CODEX_REVIEW_IT_FAKE_LOG;
  try { return file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''; }
  catch (error) { return `trace-read-error:${error.message}`; }
}
function fakeInvocationCount() {
  return fakeTrace().split(/\r?\n/).filter(line => line.startsWith('NODE ') && line.includes('review-hypothesis-schema.json')).length;
}
function smokeWindowsPreparedCommand(fake) {
  if (process.platform !== 'win32') return;
  const extension = getExtension();
  const { prepareCommand } = require(path.join(extension.extensionPath, 'src', 'process.js'));
  const prepared = prepareCommand(fake, ['--version']);
  const result = spawnSync(prepared.command, prepared.args, {
    encoding: 'utf8', shell: prepared.shell === true, windowsHide: true,
    windowsVerbatimArguments: prepared.windowsVerbatimArguments === true
  });
  assert.strictEqual(result.status, 0, `prepared .cmd smoke failed; prepared=${JSON.stringify(prepared)}; error=${result.error?.message || ''}; stdout=${result.stdout || ''}; stderr=${result.stderr || ''}; fakeTrace=${fakeTrace()}`);
}
function smokeZhLocalization() {
  const extension = getExtension();
  const zhPath = path.join(extension.extensionPath, 'l10n', 'bundle.l10n.zh-cn.json');
  assert.ok(fs.existsSync(zhPath), 'Simplified-Chinese runtime bundle is missing from extension');
  const zh = JSON.parse(fs.readFileSync(zhPath, 'utf8'));
  assert.strictEqual(zh['Verdict: {0}'], '结论：{0}');
  assert.strictEqual(zh['Summary: {0}'], '摘要：{0}');
  assert.strictEqual(zh['Problems: published at {0}:{1}'], 'Problems：已定位到 {0}:{1}');
  assert.match(zh['The installed Codex CLI rejected one or more arguments required by Codex Review Safe. Check Codex CLI compatibility or update Codex Review Safe. Original error: {0}'], /Codex CLI/);
}

async function run() {
  const repo1 = process.env.CODEX_REVIEW_IT_REPO1;
  const repo2 = process.env.CODEX_REVIEW_IT_REPO2;
  const fake = process.env.CODEX_REVIEW_IT_FAKE;
  await vscode.workspace.getConfiguration('safeCodexReview').update('codexPath', fake, vscode.ConfigurationTarget.Global);
  await wait(1000);
  const inspected = vscode.workspace.getConfiguration('safeCodexReview').inspect('codexPath');
  assert.strictEqual(inspected?.globalValue, fake, `global codexPath mismatch: ${JSON.stringify(inspected)}`);
  smokeWindowsPreparedCommand(fake);
  if (process.env.CODEX_REVIEW_IT_ZH_SMOKE) smokeZhLocalization();

  await getExtension().activate();
  const commands = await vscode.commands.getCommands(true);
  assert.ok(commands.includes('safeCodexReview.reviewStaged'), 'Review command must be registered after extension activation');
  assert.ok(!commands.includes('safeCodexReview.independentReviewStaged'), 'retired Independent Review command must not be registered');
  assert.ok(!commands.includes('safeCodexReview.forceReviewStaged'), 'retired Force Review command must not be registered');

  await show(path.join(repo1, 'a.c'));
  await vscode.commands.executeCommand('safeCodexReview.reviewStaged');
  let d1 = await diags(path.join(repo1, 'a.c'));
  assert.ok(d1.some(d => d.source === 'Codex Review Safe'), `first review produced no diagnostic; evidence=${await reportFor(repo1)}; fakeTrace=${fakeTrace()}`);
  const afterFirst = fakeInvocationCount();
  const receiptAfterFirst = await reportFor(repo1);

  await vscode.commands.executeCommand('safeCodexReview.reviewStaged');
  assert.strictEqual(fakeInvocationCount(), afterFirst, 'second identical Review must replay the recent validated judgment');
  assert.strictEqual(await reportFor(repo1), receiptAfterFirst, 'result replay must not create a new Review Receipt');

  await vscode.commands.executeCommand('safeCodexReview.reviewStaged');
  assert.strictEqual(fakeInvocationCount(), afterFirst, 'third identical Review must use the second and final allowed replay');
  assert.strictEqual(await reportFor(repo1), receiptAfterFirst, 'second result replay must not create a new Review Receipt');

  await show(path.join(repo2, 'a.c'));
  await vscode.commands.executeCommand('safeCodexReview.reviewStaged');
  d1 = await diags(path.join(repo1, 'a.c'));
  let d2 = await diags(path.join(repo2, 'a.c'));
  assert.ok(d1.some(d => d.source === 'Codex Review Safe'));
  assert.ok(d2.some(d => d.source === 'Codex Review Safe'), `repo2 review produced no diagnostic; evidence=${await reportFor(repo2)}; fakeTrace=${fakeTrace()}`);

  exec('git', ['checkout', '--', 'a.c'], repo2);
  fs.writeFileSync(path.join(repo2, 'a.c'), 'int value = 2;\n');
  exec('git', ['add', 'a.c'], repo2);
  process.env.CODEX_REVIEW_IT_DELAY_MS = '600';
  const pending = vscode.commands.executeCommand('safeCodexReview.reviewStaged');
  await wait(120);
  fs.appendFileSync(path.join(repo2, 'a.c'), 'int late_unstaged = 1;\n');
  await pending;
  delete process.env.CODEX_REVIEW_IT_DELAY_MS;
  d2 = await diags(path.join(repo2, 'a.c'));
  assert.strictEqual(d2.filter(d => d.source === 'Codex Review Safe').length, 0);

  // The fourth identical Review must be fresh because two consecutive replays were already consumed.
  process.env.CODEX_REVIEW_IT_MODE = 'malformed';
  await show(path.join(repo1, 'a.c'));
  const beforeForcedFresh = fakeInvocationCount();
  await vscode.commands.executeCommand('safeCodexReview.reviewStaged');
  delete process.env.CODEX_REVIEW_IT_MODE;
  assert.strictEqual(fakeInvocationCount(), beforeForcedFresh + 1, `fourth identical Review must execute one fresh hypothesis model process; trace=${fakeTrace()}`);
  const receiptAfterForcedFresh = await reportFor(repo1);
  assert.notStrictEqual(receiptAfterForcedFresh, receiptAfterFirst, 'forced fresh cycle must create a new Review Receipt');
  d1 = await diags(path.join(repo1, 'a.c'));
  assert.ok(d1.some(d => d.source === 'Codex Review Safe'), `fresh malformed-mode valid hypothesis was lost; evidence=${await reportFor(repo1)}; fakeTrace=${fakeTrace()}`);

  // Consume two more replays, then verify the next Review is fresh again and still enforces causal anchors.
  const beforeSecondReplayCycle = fakeInvocationCount();
  await vscode.commands.executeCommand('safeCodexReview.reviewStaged');
  await vscode.commands.executeCommand('safeCodexReview.reviewStaged');
  assert.strictEqual(fakeInvocationCount(), beforeSecondReplayCycle, 'two repeated Reviews after a fresh run must remain bounded replays');
  assert.strictEqual(await reportFor(repo1), receiptAfterForcedFresh, 'bounded replays must not mutate durable receipt history');

  process.env.CODEX_REVIEW_IT_MODE = 'farline';
  const beforeFarlineFresh = fakeInvocationCount();
  await vscode.commands.executeCommand('safeCodexReview.reviewStaged');
  delete process.env.CODEX_REVIEW_IT_MODE;
  assert.strictEqual(fakeInvocationCount(), beforeFarlineFresh + 1, `next Review after two replays must execute a fresh hypothesis model process; trace=${fakeTrace()}`);
  d1 = await diags(path.join(repo1, 'a.c'));
  assert.strictEqual(d1.filter(d => d.source === 'Codex Review Safe').length, 0, 'fresh Review must not publish a hypothesis without an exact changed causal anchor');

  process.env.CODEX_REVIEW_IT_DELAY_MS = '600';
  const pendingClear = vscode.commands.executeCommand('safeCodexReview.reviewFresh');
  await wait(120);
  await vscode.commands.executeCommand('safeCodexReview.clearReview');
  await pendingClear;
  delete process.env.CODEX_REVIEW_IT_DELAY_MS;
  assert.strictEqual(await reportFor(repo1), '{}', 'clear removes the current receipt and a cancelled review cannot recreate it');
  assert.strictEqual((await diags(path.join(repo1, 'a.c'))).filter(d => d.source === 'Codex Review Safe').length, 0);

  exec('git', ['commit', '-qm', 'finish staged text fixture'], repo1);
  fs.writeFileSync(path.join(repo1, 'fixture.bin'), Buffer.from([0, 1, 2, 3]));
  exec('git', ['add', 'fixture.bin'], repo1);
  const beforeBinary = fakeInvocationCount();
  const receiptBeforeBinary = await reportFor(repo1);
  await vscode.commands.executeCommand('safeCodexReview.reviewStaged');
  await vscode.commands.executeCommand('safeCodexReview.reviewStaged');
  assert.strictEqual(fakeInvocationCount(), beforeBinary, 'pure binary changes do not execute the model');
  assert.strictEqual(await reportFor(repo1), receiptBeforeBinary, 'zero calls cannot create a review receipt');

  console.log(`Codex Review Safe ${pkg.version} Extension Host integration tests passed.`);
}

module.exports = { run };
