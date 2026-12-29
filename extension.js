'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { t } = require('./src/i18n');
const {
  PROJECT_RULES_FILE,
  normalizeFsPath,
  normalizeGitPathForComparison
} = require('./src/review-support');
const { runProcess } = require('./src/process');
const {
  getGitApi,
  getRepositories,
  chooseRepository,
  getStagedDiff,
  getHeadOid,
  getRepositorySnapshot,
  snapshotsEqual,
  getDirtyOpenPathSet,
  getStagedChangeMetadata,
  getBinaryPathSet,
  getSubmodulePathSet,
  getUnmergedPaths,
  getUnstagedPathSet
} = require('./src/git');
const { getEffectiveOptions } = require('./src/policy');
const {
  parseChangedLineRanges,
  lineInChangedRanges,
  buildReviewInputMeta,
  createReviewReceipt,
  severityPasses
} = require('./src/review');
const { buildReviewReport } = require('./src/report');
const { createReviewReceiptStore } = require('./src/receipts');
const {
  resolveCodexExecutable,
  probeCodexCapabilities,
  probeCodexRuntime,
  runCodexReview,
  planStagedReview,
  runCodexPatchProposal,
  isCliCompatibilityError
} = require('./src/codex');
const { loadSarifFiles, importSarifFile, selectSarifEvidence, readPatchTargetState, applyValidatedPatch } = require('./src/quality');
const { collectStructuralEvidence, composeSemanticEvidence } = require('./src/semantic-evidence');
const { createReviewCache } = require('./src/review-cache');
const { createReplayWindow } = require('./src/replay-window');
const { createFindingLedger, RESOLUTION_VALUES } = require('./src/finding-ledger');
const { loadReviewScope } = require('./src/review-scope');
const { createReviewLineageStore, buildReviewSessionKey } = require('./src/review-lineage');
const { evaluateConvergence } = require('./src/convergence');
const { applyResolutionLedger } = require('./src/semantic-review');
const { computeReviewKey, canonicalJson, sha256, SEMANTIC_REVIEW_VERSION, digestAnalyzerEvidence } = require('./src/codex-safe-core/semantic-review');
const { REVIEW_PROMPT_CONTRACT_VERSION } = require('./src/codex-safe-core/safe-contract');

const REVIEW_EVIDENCE_PROTOCOL_VERSION = 5;
const REVIEW_SUBJECT_PROTOCOL_VERSION = 4;

let outputChannel;
let diagnosticCollection;
const diagnosticUrisByRepo = new Map();
const reviewSnapshotsByRepo = new Map();
const reportsByRepo = new Map();
const gitInvalidationTimers = new Map();
const importedSarifByRepo = new Map();
const lastReviewsByRepo = new Map();
let fileWatcher;
let fileWatcherSubscriptions = [];
const activeReviews = new Map();
let reviewReceiptStore;
let reviewCache;
let replayWindow;
let findingLedger;
let reviewLineage;
let nextReviewId = 1;

function log(message) {
  outputChannel?.appendLine(`[${new Date().toISOString()}] ${message}`);
}

function uiText(english, chinese) {
  return String(vscode.env?.language || '').toLowerCase().startsWith('zh') ? chinese : english;
}

function assertTrustedWorkspace() {
  if (!vscode.workspace.isTrusted) {
    throw new Error(t('The current workspace is in Restricted Mode. Trust the workspace before using Codex Review Safe.'));
  }
}

function hasReviewDiagnosticForUri(uri) {
  if (!uri) return false;
  const uriString = uri.toString();
  for (const uris of diagnosticUrisByRepo.values()) {
    if (uris.has(uriString)) return true;
  }
  return false;
}

function clearDiagnosticForUri(uri) {
  if (!diagnosticCollection || !uri) return;
  const uriString = uri.toString();
  diagnosticCollection.delete(uri);

  for (const [repoKey, uris] of diagnosticUrisByRepo.entries()) {
    if (uris.delete(uriString) && uris.size === 0) diagnosticUrisByRepo.delete(repoKey);
  }
  disposeFileWatcherIfUnused();
}

function clearDiagnosticsForRepo(repoRoot, { markReportStale = false } = {}) {
  const key = normalizeFsPath(repoRoot);
  const uris = diagnosticUrisByRepo.get(key);

  if (uris) {
    for (const uriString of uris) diagnosticCollection.delete(vscode.Uri.parse(uriString));
    diagnosticUrisByRepo.delete(key);
  }

  disposeFileWatcherIfUnused();
  reviewSnapshotsByRepo.delete(key);

  if (markReportStale) {
    const report = reportsByRepo.get(key);
    if (report) {
      report.stale = true;
      reportsByRepo.set(key, report);
      refreshOutputChannel();
    }
  }
}

function refreshOutputChannel() {
  outputChannel.clear();
  if (!reportsByRepo.size) {
    outputChannel.appendLine(t('Codex Review Safe: no review report is available.'));
    return;
  }
  for (const report of reportsByRepo.values()) {
    outputChannel.appendLine(`===== ${report.repoLabel}${report.stale ? ` [${t('STALE')}]` : ''} =====`);
    outputChannel.appendLine(report.text);
    outputChannel.appendLine('');
  }
}

function scheduleRepositorySnapshotValidation(repoRoot) {
  const key = normalizeFsPath(repoRoot);
  const previous = gitInvalidationTimers.get(key);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(async () => {
    gitInvalidationTimers.delete(key);
    const expected = reviewSnapshotsByRepo.get(key);
    if (!expected) return;
    try {
      const current = await getRepositorySnapshot(repoRoot);
      if (!snapshotsEqual(current, expected)) clearDiagnosticsForRepo(repoRoot, { markReportStale: true });
    } catch {
      clearDiagnosticsForRepo(repoRoot, { markReportStale: true });
    }
  }, 250);
  gitInvalidationTimers.set(key, timer);
}

function subscribeRepositoryInvalidation(repo, context) {
  if (!repo?.rootUri?.fsPath || !repo.state?.onDidChange) return;
  context.subscriptions.push(repo.state.onDidChange(() => scheduleRepositorySnapshotValidation(repo.rootUri.fsPath)));
}

function disposeFileWatcherIfUnused() {
  if ([...diagnosticUrisByRepo.values()].some(uris => uris.size > 0)) return;
  for (const disposable of fileWatcherSubscriptions) { try { disposable.dispose(); } catch {} }
  fileWatcherSubscriptions = [];
  if (fileWatcher) { try { fileWatcher.dispose(); } catch {}; fileWatcher = undefined; }
}

function ensureFileWatcher() {
  if (fileWatcher) return;
  fileWatcher = vscode.workspace.createFileSystemWatcher('**/*');
  fileWatcherSubscriptions = [
    fileWatcher.onDidChange(uri => { if (hasReviewDiagnosticForUri(uri)) clearDiagnosticForUri(uri); }),
    fileWatcher.onDidDelete(uri => { if (hasReviewDiagnosticForUri(uri)) clearDiagnosticForUri(uri); })
  ];
}

async function setupInvalidationWatchers(context) {
  context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
    if (event.document?.uri?.scheme === 'file') clearDiagnosticForUri(event.document.uri);
  }));
  try {
    const api = await getGitApi();
    if (!api) return;
    for (const repo of api.repositories) subscribeRepositoryInvalidation(repo, context);
    context.subscriptions.push(
      api.onDidOpenRepository(repo => subscribeRepositoryInvalidation(repo, context)),
      api.onDidCloseRepository(repo => clearDiagnosticsForRepo(repo.rootUri.fsPath, { markReportStale: true }))
    );
  } catch (error) {
    log(`Git invalidation watcher unavailable: ${error?.message || error}`);
  }
}

function severityToDiagnostic(severity) {
  switch (severity) {
    case 'critical':
    case 'high': return vscode.DiagnosticSeverity.Error;
    case 'medium': return vscode.DiagnosticSeverity.Warning;
    case 'low': return vscode.DiagnosticSeverity.Information;
    default: return vscode.DiagnosticSeverity.Hint;
  }
}

function safeFileUri(repoRoot, relativeFile) {
  const absolute = path.resolve(repoRoot, relativeFile);
  const normalizedRoot = normalizeFsPath(repoRoot);
  const normalizedAbsolute = normalizeFsPath(absolute);
  if (normalizedAbsolute !== normalizedRoot && !normalizedAbsolute.startsWith(normalizedRoot + path.sep)) {
    throw new Error(t('Review result path escapes the repository: {0}', relativeFile));
  }
  return vscode.Uri.file(absolute);
}

function realPathContainedInRepo(repoRoot, filePath) {
  try {
    const realRepo = normalizeFsPath(fs.realpathSync.native(repoRoot));
    const realFile = normalizeFsPath(fs.realpathSync.native(filePath));
    return realFile === realRepo || realFile.startsWith(realRepo + path.sep);
  } catch { return false; }
}

function fileStateToken(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch { return '<missing>'; }
}

async function pruneDiagnosticsAfterPublish(repoRoot, publishMeta, review, diagnosticUris, isCurrent) {
  const currentUnstaged = await getUnstagedPathSet(repoRoot);
  if (!isCurrent()) return;
  const currentDirty = getDirtyOpenPathSet(repoRoot);
  for (const finding of review.findings) {
    const meta = publishMeta.get(finding);
    if (!meta?.published) continue;
    const file = normalizeGitPathForComparison(finding.file);
    if (currentUnstaged.has(file) || currentDirty.has(file)) {
      const uri = safeFileUri(repoRoot, file);
      diagnosticCollection.delete(uri);
      diagnosticUris.delete(uri.toString());
      meta.published = false;
      meta.reason = currentUnstaged.has(file) ? 'unstaged_changes_after_publish' : 'dirty_editor_after_publish';
    }
  }
}

async function publishDiagnostics(repoRoot, review, options, changedLineRanges, unstagedPathSet, dirtyOpenPathSet, stagedChangeMetadata, binaryPathSet, submodulePathSet, isCurrent) {
  clearDiagnosticsForRepo(repoRoot);
  const perFile = new Map();
  const publishMeta = new Map();
  for (const finding of review.findings) {
    if (!severityPasses(finding.severity, options.severityThreshold)) continue;
    const normalizedFile = normalizeGitPathForComparison(finding.file);
    const uri = safeFileUri(repoRoot, normalizedFile);
    const changeMeta = stagedChangeMetadata.get(normalizedFile);
    const isDeleted = changeMeta?.status === 'D' || !fs.existsSync(uri.fsPath);
    const hasUnstagedChanges = unstagedPathSet.has(normalizedFile);
    const hasDirtyEditor = dirtyOpenPathSet.has(normalizedFile);
    const isBinary = binaryPathSet.has(normalizedFile);
    const isSubmodule = submodulePathSet.has(normalizedFile);
    const ranges = changedLineRanges.get(normalizedFile) || [];
    const exactChangedLine = lineInChangedRanges(finding.line, ranges);
    const meta = { published: false, reason: '', mappedLine: finding.line };
    if (finding.side === 'old') meta.reason = 'old_side_removed';
    else if (isDeleted) meta.reason = 'deleted_file';
    else if (isSubmodule) meta.reason = 'submodule_change';
    else if (isBinary) meta.reason = 'binary_file';
    else if (hasDirtyEditor) meta.reason = 'dirty_editor';
    else if (hasUnstagedChanges) meta.reason = 'unstaged_changes';
    else if (!ranges.length) meta.reason = changeMeta?.status === 'R' ? 'rename_without_content_change' : changeMeta?.status === 'C' ? 'copy_without_content_change' : 'no_added_or_modified_line';
    else if (!exactChangedLine) meta.reason = 'line_not_mappable';
    else if (!realPathContainedInRepo(repoRoot, uri.fsPath)) meta.reason = 'symlink_outside_repo';
    if (meta.reason) { publishMeta.set(finding, meta); continue; }

    const stateBeforeRead = fileStateToken(uri.fsPath);
    let lines;
    try { lines = fs.readFileSync(uri.fsPath, 'utf8').split(/\r?\n/); }
    catch { meta.reason = 'file_read_failed'; publishMeta.set(finding, meta); continue; }
    const lineNumber = finding.line;
    const startIndex = Math.min(Math.max(1, lineNumber), Math.max(1, lines.length)) - 1;
    const endRequested = Math.max(finding.endLine, lineNumber);
    const endIndex = Math.min(Math.max(lineNumber, endRequested), Math.max(1, lines.length)) - 1;
    const range = new vscode.Range(new vscode.Position(startIndex, 0), new vscode.Position(endIndex, (lines[endIndex] || '').length));
    const message = finding.suggestion
      ? `${finding.title}\n\n${finding.description}\n\n${t('Suggestion:')} ${finding.suggestion}`
      : `${finding.title}\n\n${finding.description}`;
    const diagnostic = new vscode.Diagnostic(range, message, severityToDiagnostic(finding.severity));
    diagnostic.source = 'Codex Review Safe';
    diagnostic.code = `${finding.category}/${finding.severity}`;
    if (stateBeforeRead !== fileStateToken(uri.fsPath)) { meta.reason = 'file_changed_during_publish'; publishMeta.set(finding, meta); continue; }
    const key = uri.toString();
    if (!perFile.has(key)) perFile.set(key, { uri, diagnostics: [] });
    perFile.get(key).diagnostics.push(diagnostic);
    meta.published = true;
    meta.mappedLine = lineNumber;
    meta.reason = 'exact';
    publishMeta.set(finding, meta);
  }
  const repoKey = normalizeFsPath(repoRoot);
  const uriSet = new Set();
  for (const { uri, diagnostics } of perFile.values()) {
    diagnosticCollection.set(uri, diagnostics);
    uriSet.add(uri.toString());
  }
  diagnosticUrisByRepo.set(repoKey, uriSet);
  if (uriSet.size > 0) ensureFileWatcher(); else disposeFileWatcherIfUnused();
  await pruneDiagnosticsAfterPublish(repoRoot, publishMeta, review, uriSet, isCurrent);
  if (!isCurrent()) return publishMeta;
  if (uriSet.size === 0) disposeFileWatcherIfUnused();
  return publishMeta;
}

function renderOutput(repoRoot, review, options, publishMeta, reviewInputMeta) {
  const repoKey = normalizeFsPath(repoRoot);
  reportsByRepo.set(repoKey, { repoLabel: path.basename(repoRoot), text: buildReviewReport(review, options, publishMeta, reviewInputMeta), stale: false });
  refreshOutputChannel();
}

function beginReview(repoRoot) {
  const key = normalizeFsPath(repoRoot);
  const previous = activeReviews.get(key);
  if (previous) { previous.cancelSource.cancel(); previous.cancelSource.dispose(); }
  const state = { id: nextReviewId++, cancelSource: new vscode.CancellationTokenSource() };
  activeReviews.set(key, state);
  return { key, state };
}
function isCurrentReview(key, id) { return activeReviews.get(key)?.id === id; }
function finishReview(key, id) {
  const current = activeReviews.get(key);
  if (current?.id === id) { current.cancelSource.dispose(); activeReviews.delete(key); }
}
function linkCancellation(externalToken, internalSource) {
  if (externalToken.isCancellationRequested) { internalSource.cancel(); return { dispose() {} }; }
  return externalToken.onCancellationRequested(() => internalSource.cancel());
}

function reviewOptionsFingerprint(options) {
  const profile = options.profileConfig || {};
  return sha256(canonicalJson({
    semanticReviewVersion: SEMANTIC_REVIEW_VERSION,
    causalAnchorContractVersion: 2,
    reviewPlanningVersion: 1,
    fileScopedRulesVersion: 1,
    reviewFunctionImpactVersion: 1,
    findingAnchorVerifierVersion: 1,
    deterministicRiskVersion: 1,
    language: options.language,
    profile: options.profile,
    profileConfig: { evidenceFactor: profile.evidenceFactor, tokenFactor: profile.tokenFactor, impactDepth: profile.impactDepth, maxImpactFiles: profile.maxImpactFiles, analyzerMode: profile.analyzerMode, focusCategories: profile.focusCategories },
    model: options.model || '', fastModel: options.fastModel || '',
    maxDiffBytes: options.maxDiffBytes, contextBudgetBytes: options.contextBudgetBytes, totalContextBudgetBytes: options.totalContextBudgetBytes,
    maxTokenBudget: options.maxTokenBudget, maxFindings: options.maxFindings, confidenceThreshold: options.confidenceThreshold,
    extraInstructions: options.extraInstructions || ''
  }));
}
function structuralEvidenceKey(snapshot, diffFingerprint, profileConfig) {
  const profile = profileConfig || {};
  return sha256(canonicalJson({
    semanticReviewVersion: SEMANTIC_REVIEW_VERSION,
    reviewEvidenceProtocolVersion: REVIEW_EVIDENCE_PROTOCOL_VERSION,
    headOid: snapshot.headOid, indexFingerprint: snapshot.indexFingerprint, diffFingerprint,
    impactDepth: Number(profile.impactDepth || 0), maxImpactFiles: Number(profile.maxImpactFiles || 0)
  }));
}
function computeReviewSubjectKey(snapshot, diffFingerprint, options, analyzerDigest, scopeFingerprint, evidenceManifestDigest) {
  const coreReviewKey = computeReviewKey({
    subject: snapshot, diffFingerprint, policyFingerprint: options.policyFingerprint, profile: options.profile,
    evidenceManifestDigest, analyzerDigest, promptContractVersion: REVIEW_PROMPT_CONTRACT_VERSION,
    modelIdentity: `${options.model || 'cli-default'}|${options.fastModel || ''}`, optionsFingerprint: reviewOptionsFingerprint(options)
  });
  return sha256(canonicalJson({ reviewSubjectProtocolVersion: REVIEW_SUBJECT_PROTOCOL_VERSION, coreReviewKey, scopeFingerprint }));
}

async function previewStaged(commandArgs=[]) {
 assertTrustedWorkspace();
 const selected=await chooseRepository(commandArgs);
 if(!selected)return;
 const repoRoot=selected.root;
 const snapshotBefore=await getRepositorySnapshot(repoRoot);
 const options=await getEffectiveOptions(repoRoot,snapshotBefore.headOid);
 const [diff,metadata]=await Promise.all([getStagedDiff(repoRoot),getStagedChangeMetadata(repoRoot)]);
 if(Buffer.byteLength(diff,'utf8')>8*1024*1024)
   throw new Error('Staged Diff exceeds the 8 MiB preview safety ceiling');
 const snapshotAfter=await getRepositorySnapshot(repoRoot);
 if(!snapshotsEqual(snapshotBefore,snapshotAfter))
   throw new Error('Staged snapshot changed during preview; retry');
 const plan=planStagedReview(diff,options);
 const known=new Set(plan.preview.items.map(item=>item.path));
 const unenumerated=[...metadata.keys()].filter(path=>!known.has(path));
 const actualComplete=plan.preview.complete&&unenumerated.length===0;
 const output={
   schemaVersion:1,modelCalls:0,headOid:snapshotBefore.headOid,
   inputDiffBytes:Buffer.byteLength(diff,'utf8'),
   chunkBudgetBytes:plan.chunkBudgetBytes,totalEvidenceBudgetBytes:plan.totalBudgetBytes,
   preview:{...plan.preview,complete:actualComplete},
   unenumeratedStagedPaths:unenumerated
 };
 outputChannel.appendLine('===== STAGED REVIEW PLAN PREVIEW (NO MODEL CALLS) =====');
 outputChannel.appendLine(JSON.stringify(output,null,2));
 outputChannel.show(true);
 vscode.window.showInformationMessage(uiText(
   'Staged Review Plan Preview: '+plan.preview.plannedFiles+'/'+metadata.size+' files planned; '+(actualComplete?'complete':'coverage gaps remain')+'. No model calls.',
   '暂存区审查预览：已规划 '+plan.preview.plannedFiles+'/'+metadata.size+' 个文件；'+(actualComplete?'计划完整':'存在覆盖缺口')+'。未调用模型。'));
}
async function reviewStaged(commandArgs = [], { forceFresh = false } = {}) {
  assertTrustedWorkspace();
  const repositoryInfo = await chooseRepository(commandArgs);
  if (!repositoryInfo) return;
  const repoRoot = repositoryInfo.root;
  const { key, state } = beginReview(repoRoot);
  log('review started');
  try {
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.SourceControl, title: t('Codex is reviewing Staged Changes…'), cancellable: true }, async (_progress, uiToken) => {
      const linked = linkCancellation(uiToken, state.cancelSource);
      const token = state.cancelSource.token;
      try {
        const unmergedPaths = await getUnmergedPaths(repoRoot, token);
        if (unmergedPaths.length) {
          const preview = unmergedPaths.slice(0, 10).join(', ');
          const suffix = unmergedPaths.length > 10 ? t(' and {0} files total', unmergedPaths.length) : '';
          const error = new Error(t('Unresolved Git conflicts were detected: {0}{1}. Resolve and stage the conflicts before reviewing.', preview, suffix));
          error.code = 'EUNMERGED'; throw error;
        }
        const snapshotBefore = await getRepositorySnapshot(repoRoot, token);
        const options = await getEffectiveOptions(repoRoot, snapshotBefore.headOid, token);
        const scope = await loadReviewScope(repoRoot, snapshotBefore.headOid, token);
        const [diff, stagedChangeMetadata, binaryPathSet, submodulePathSet] = await Promise.all([
          getStagedDiff(repoRoot, token), getStagedChangeMetadata(repoRoot, token), getBinaryPathSet(repoRoot, token), getSubmodulePathSet(repoRoot, token)
        ]);
        const stagedPaths = [...stagedChangeMetadata.keys()];
        const stagedPolicyChange = stagedChangeMetadata.has(PROJECT_RULES_FILE);
        const snapshotAfter = await getRepositorySnapshot(repoRoot, token);
        if (!snapshotsEqual(snapshotBefore, snapshotAfter)) {
          const error = new Error(t('Git HEAD or staged changes changed while input was being collected. Review again.'));
          error.code = 'EREPOSITORYCHANGED'; throw error;
        }
        if (!diff.trim()) { vscode.window.showInformationMessage(t('There are no staged changes. Stage the changes you want to review first.')); return undefined; }
        if (stagedPaths.length > 5000) throw new Error(t('There are too many staged files ({0}). Split the review into smaller changes.', stagedPaths.length));
        const diffBytes = Buffer.byteLength(diff, 'utf8');
        if (diffBytes > 8 * 1024 * 1024) {
          const error = new Error(t('The staged diff exceeds the 8 MiB raw safety ceiling. Split the change before reviewing.'));
          error.code = 'ERAWDIFFTOOLARGE'; throw error;
        }
        const changedLineRanges = parseChangedLineRanges(diff);
        const diffFingerprint = crypto.createHash('sha256').update(diff, 'utf8').digest('hex');
        const reports = loadSarifFiles(repoRoot, options.sarifFiles, { reports: true });
        if (importedSarifByRepo.has(key)) reports.push(importedSarifByRepo.get(key));
        const sarif = selectSarifEvidence(reports, snapshotAfter);
        const analyzerFindings = sarif.findings;
        const analyzerDigest = sha256(canonicalJson({ findings: digestAnalyzerEvidence(analyzerFindings), reports: sarif.statuses }));
        const evidenceKey = structuralEvidenceKey(snapshotAfter, diffFingerprint, options.profileConfig);
        const sessionKey = buildReviewSessionKey({ headOid: snapshotAfter.headOid, policyFingerprint: options.policyFingerprint, scopeFingerprint: scope.fingerprint, profile: options.profile });
        let rawReview, reviewSubjectKey='', reviewRunId='', evidenceManifestDigest='', semanticEvidence=null, structuralEvidence=null;
        let evidenceCacheHit=false, evidenceState='fresh', resultReplay=false, originReviewRunId='', replayStreak=0, replayAgeMs=0, freshReason='';

        const cachedEvidence = reviewCache.getEvidence(repoRoot, evidenceKey);
        if (cachedEvidence) {
          structuralEvidence = cachedEvidence.structuralEvidence; evidenceCacheHit = true; evidenceState = 'structural-cache-hit';
          log('evidence cache hit: deterministic structural evidence reused');
        } else {
          log(`input prepared: files=${stagedPaths.length}, rawDiffBytes=${diffBytes}, modelBudgetBytes=${options.maxDiffBytes}`);
          structuralEvidence = await collectStructuralEvidence(repoRoot, diff, stagedPaths, snapshotAfter, options.profileConfig, token, diffFingerprint);
          await reviewCache.putEvidence(repoRoot, { evidenceKey, structuralManifestDigest: structuralEvidence.manifest.manifestDigest, structuralEvidence });
        }
        semanticEvidence = composeSemanticEvidence(structuralEvidence, analyzerFindings, snapshotAfter, diffFingerprint);
        evidenceManifestDigest = semanticEvidence.manifest.manifestDigest;
        reviewSubjectKey = computeReviewSubjectKey(snapshotAfter, diffFingerprint, options, analyzerDigest, scope.fingerprint, evidenceManifestDigest);

        if (forceFresh) { replayWindow.clearSubject(repoRoot, reviewSubjectKey); log(`fresh blind review: bypassing result replay for ${reviewSubjectKey.slice(0,12)}`); }
        const replayDecision = replayWindow.tryReplay(repoRoot, reviewSubjectKey);
        if (replayDecision.replayed) {
          rawReview = replayDecision.review; reviewRunId = replayDecision.originReviewRunId; originReviewRunId = replayDecision.originReviewRunId; resultReplay = true;
          replayStreak = replayDecision.replayStreak; replayAgeMs = replayDecision.replayAgeMs;
          log(`result replay: recent validated judgment reused (${replayStreak}/${replayWindow.maxConsecutiveReplays}); no model inference`);
        } else {
          freshReason = replayDecision.reason;
          rawReview = await runCodexReview(diff, stagedPaths, options, token, { semanticEvidence, analyzerFindings, coverageGaps: sarif.coverageGaps, resolutions: [], scope });
          if (rawReview.executionMeta.inference === 'fresh') {
            reviewRunId = crypto.randomUUID();
            log(`fresh blind model inference completed: reason=${freshReason}; evidence=${evidenceState}`);
          } else {
            log('deterministic review completed without model inference');
          }
        }

        const inference = resultReplay ? 'replay' : reviewRunId ? 'fresh' : 'none';
        const executionMeta = {
          ...(rawReview.executionMeta || {}),
          reviewSubjectKey,
          reviewRunId,
          executionMode: resultReplay ? 'replay' : reviewRunId ? 'standard' : 'deterministic',
          inference,
          evidenceCacheHit,
          evidenceState,
          resultReplay,
          originReviewRunId,
          judgmentContext: resultReplay ? 'replay' : reviewRunId ? 'blind' : 'none',
          replayStreak,
          maxConsecutiveReplays: replayWindow.maxConsecutiveReplays,
          replayAgeMs,
          maxReplayAgeMs: replayWindow.maxReplayAgeMs,
          nextReviewFresh: resultReplay && replayStreak >= replayWindow.maxConsecutiveReplays,
          freshReason,
          sarifReports: sarif.statuses,
          judgmentCacheUsed: resultReplay,
          evidenceManifestDigest,
          scopeFingerprint: scope.fingerprint,
          scopePhase: scope.phase
        };
        rawReview.executionMeta = executionMeta;
        return { rawReview, scope, sessionKey, evidenceKey, reviewSubjectKey, reviewRunId, evidenceManifestDigest, evidenceCacheHit, evidenceState, resultReplay, originReviewRunId, snapshot: snapshotAfter, changedLineRanges, stagedChangeMetadata, binaryPathSet, submodulePathSet, stagedPolicyChange, diffFingerprint, diffBytes, diff, options };
      } finally { linked.dispose(); }
    });
    if (!result) return;
    if (!isCurrentReview(key, state.id)) { log('stale review discarded'); return; }
    const currentSnapshot = await getRepositorySnapshot(repoRoot);
    if (!snapshotsEqual(currentSnapshot, result.snapshot)) {
      log('review discarded: HEAD or staged index changed');
      vscode.window.showWarningMessage(t('Git HEAD or staged changes changed during review. The stale result was discarded; review again.'));
      return;
    }
    if (!isCurrentReview(key, state.id)) return;
    result.review = applyResolutionLedger(result.rawReview, findingLedger.list(repoRoot), result.options.language);
    result.review.scope = { present: result.scope.present, source: result.scope.source, phase: result.scope.phase, complexityBudget: result.scope.complexityBudget, goals: result.scope.goals, invariants: result.scope.invariants, nonGoals: result.scope.nonGoals, managedPaths: result.scope.managedPaths, fingerprint: result.scope.fingerprint };
    result.review.executionMeta = { ...(result.review.executionMeta || {}), ...result.rawReview.executionMeta };
    const isCurrent = () => isCurrentReview(key, state.id);
    const currentUnstagedPathSet = await getUnstagedPathSet(repoRoot);
    if (!isCurrent()) return;
    const dirtyOpenPathSet = getDirtyOpenPathSet(repoRoot);
    const publishMeta = await publishDiagnostics(repoRoot, result.review, result.options, result.changedLineRanges, currentUnstagedPathSet, dirtyOpenPathSet, result.stagedChangeMetadata, result.binaryPathSet, result.submodulePathSet, isCurrent);
    if (!isCurrent()) return;
    const snapshotAfterPublish = await getRepositorySnapshot(repoRoot);
    if (!isCurrent()) return;
    if (!snapshotsEqual(snapshotAfterPublish, result.snapshot)) {
      clearDiagnosticsForRepo(repoRoot, { markReportStale: true });
      log('review discarded after publish: HEAD or staged index changed');
      vscode.window.showWarningMessage(t('Git HEAD or staged changes changed while publishing results. Stale Problems were retracted; review again.'));
      return;
    }

    let lineage;
    if (result.resultReplay) {
      lineage = result.rawReview.lineage || reviewLineage.latestForSubject(repoRoot, result.sessionKey, result.reviewSubjectKey)?.lineage || null;
    } else if (result.reviewRunId) {
      lineage = await reviewLineage.record(repoRoot, {
        sessionKey: result.sessionKey,
        phase: result.scope.phase,
        reviewRunId: result.reviewRunId,
        reviewSubjectKey: result.reviewSubjectKey,
        evidenceKey: result.evidenceKey,
        coverageVerdict: result.rawReview.coverageVerdict,
        findings: result.rawReview.findings,
        executionProvenance: {
          mode: result.rawReview.executionMeta.executionMode,
          inference: 'fresh',
          evidenceCacheHit: result.evidenceCacheHit,
          resultReplay: false,
          judgmentContext: 'blind',
          judgmentCacheUsed: false
        }
      });
    }
    if (!isCurrent()) return;
    if (lineage) {
      result.review.lineage = lineage;
      result.review.stability = lineage.stability;
    }
    result.review.convergence = evaluateConvergence(result.review, lineage, result.scope);
    if (result.stagedPolicyChange) result.review.policyNotice = t('{0} is modified in the staged changes. This review still uses the policy from HEAD; the new policy takes effect after commit.', PROJECT_RULES_FILE);

    if (!result.resultReplay && result.reviewRunId) {
      result.rawReview.lineage = lineage;
      result.rawReview.stability = lineage?.stability;
      result.rawReview.convergence = evaluateConvergence(result.rawReview, lineage, result.scope);
      replayWindow.recordFresh(repoRoot, { reviewSubjectKey: result.reviewSubjectKey, reviewRunId: result.reviewRunId, review: result.rawReview });
    }

    const reviewInputMeta = {
      ...buildReviewInputMeta(result.snapshot, result.diffFingerprint, result.diffBytes, [...result.stagedChangeMetadata.keys()], currentUnstagedPathSet, {
        ...result.review.executionMeta, policySource: result.options.policySource, policyFingerprint: result.options.policyFingerprint
      }),
      reviewSubjectKey: result.reviewSubjectKey,
      reviewRunId: result.reviewRunId,
      executionMode: result.review.executionMeta.executionMode,
      inference: result.review.executionMeta.inference,
      evidenceCacheHit: result.evidenceCacheHit,
      evidenceState: result.evidenceState,
      resultReplay: result.resultReplay,
      originReviewRunId: result.originReviewRunId,
      judgmentContext: result.review.executionMeta.judgmentContext,
      evidenceManifestDigest: result.evidenceManifestDigest
    };
    reviewSnapshotsByRepo.set(normalizeFsPath(repoRoot), result.snapshot);
    lastReviewsByRepo.set(normalizeFsPath(repoRoot), { repoRoot, rawReview: result.rawReview, review: result.review, options: result.options, snapshot: result.snapshot, stagedPaths: [...result.stagedChangeMetadata.keys()], diff: result.diff, evidenceKey: result.evidenceKey, reviewSubjectKey: result.reviewSubjectKey, reviewRunId: result.reviewRunId });
    if (!result.resultReplay && result.reviewRunId) {
      const receipt = createReviewReceipt(result.review, reviewInputMeta);
      reviewInputMeta.reviewCreatedAt = receipt.createdAt;
      try { await reviewReceiptStore.persist(repoRoot, receipt); }
      catch (error) { log(`review receipt persistence unavailable: code=${error?.code || error?.name || 'ERROR'}`); }
    } else {
      reviewInputMeta.reviewCreatedAt = new Date().toISOString();
    }
    if (!isCurrent()) return;
    renderOutput(repoRoot, result.review, result.options, publishMeta, reviewInputMeta);

    if (result.resultReplay) {
      const viewReportAction = t('View Report');
      const meta = result.review.executionMeta || {};
      const suffix = meta.nextReviewFresh ? uiText(' The next Review will run fresh.', ' 下一次 Review 将执行 fresh 模型审查。') : '';
      const message = uiText(
        `Codex Review Safe: recent result replayed (${meta.replayStreak || 0}/${meta.maxConsecutiveReplays || 2}); no model inference.${suffix}`,
        `Codex Review Safe：本次重放最近结果（${meta.replayStreak || 0}/${meta.maxConsecutiveReplays || 2}），没有执行模型审查。${suffix}`
      );
      void vscode.window.showInformationMessage(message, viewReportAction).then(action => { if (action === viewReportAction) outputChannel.show(true); }, error => log(`replay notification failed: ${error?.message || error}`));
    } else if (result.review.executionMeta.inference === 'none' && result.review.verdict === 'pass') {
      vscode.window.showInformationMessage(uiText('Deterministic review finished. The model did not run.', '确定性审查已完成，本次未运行模型。'));
    } else if (result.review.lineage?.stability?.compared && result.review.lineage.stability.stable !== true) {
      const viewReportAction = t('View Report');
      const message = uiText(
        'Codex Review Safe: fresh blind judgments disagree or fresh coverage is not consistently complete; convergence remains incomplete and no finding was suppressed only to force agreement.',
        'Codex Review Safe：fresh 独立审查之间存在结论分歧，或 fresh coverage 尚未连续完整；convergence 保持 incomplete，系统不会为了强行一致而压掉 Finding。'
      );
      void vscode.window.showWarningMessage(message, viewReportAction).then(action => {
        if (action === viewReportAction) outputChannel.show(true);
      }, error => log(`stability notification failed: ${error?.message || error}`));
    } else {
      const visibleFindings = result.review.findings.filter(f => severityPasses(f.severity, result.options.severityThreshold)).length;
      const hiddenFindings = result.review.findings.length - visibleFindings;
      if (result.review.readinessVerdict === 'ready') {
        const message = uiText(
          'Codex Review Safe: review converged for this exact staged subject; the required fresh blind reviews are complete and stable with no substantive diff defects found.',
          'Codex Review Safe：当前 exact staged subject 已完成收敛；所需 fresh blind 审查覆盖完整且结论稳定，未发现实质性 diff 缺陷。'
        );
        vscode.window.showInformationMessage(message);
      } else if (result.review.verdict === 'pass') {
        const suppressedCount = result.review.suppressedFindings?.length || 0;
        if (suppressedCount > 0) {
          vscode.window.showInformationMessage(uiText(
            `Codex Review Safe: no confirmed defects; ${suppressedCount} hypothesis/finding candidate(s) were suppressed by verification, scope, resolution, or confidence gates. Delivery readiness still needs additional fresh evidence.`,
            `Codex Review Safe：当前没有已确认缺陷；另有 ${suppressedCount} 个 hypothesis/finding 候选因 verification、scope、resolution 或 confidence 门禁未发布。交付就绪仍需要额外 fresh 证据。`
          ));
        } else {
          vscode.window.showInformationMessage(t('Codex Review Safe: no substantive diff issues found; delivery readiness still needs additional fresh evidence.'));
        }
      } else {
        const rejectedCount = result.review.rejectedFindings?.length || 0;
        const allRejected = result.review.findings.length === 0 && rejectedCount > 0;
        const thresholdNote = hiddenFindings > 0 ? t(', with {0} additional findings below the current threshold', hiddenFindings) : '';
        const message = allRejected
          ? t('Codex Review Safe: the model returned {0} findings, but all were rejected by format/path validation. See the report.', rejectedCount)
          : t('Codex Review Safe: {0}; showing {1} findings{2}.', result.review.verdict, visibleFindings, thresholdNote);
        const viewReportAction = t('View Report'), openProblemsAction = t('Open Problems');
        void vscode.window.showWarningMessage(message, viewReportAction, openProblemsAction).then(action => {
          if (action === viewReportAction) outputChannel.show(true);
          if (action === openProblemsAction) void vscode.commands.executeCommand('workbench.actions.view.problems');
        }, error => log(`warning notification failed: ${error?.message || error}`));
      }
    }
    log(`review completed: inference=${result.review.executionMeta.inference}`);
  } finally { finishReview(key, state.id); }
}

async function importSarifEvidence(commandArgs = []) {
  assertTrustedWorkspace();
  const repositoryInfo = await chooseRepository(commandArgs); if (!repositoryInfo) return;
  const repoRoot = repositoryInfo.root, key = normalizeFsPath(repoRoot);
  const picked = await vscode.window.showOpenDialog({ canSelectMany: false, defaultUri: vscode.Uri.file(repoRoot), filters: { SARIF: ['sarif','json'] }, openLabel: t('Select a SARIF file generated by your analyzer or CI') });
  if (!picked?.[0]) return;
  const report = importSarifFile(repoRoot, picked[0].fsPath, { report: true });
  const snapshot = await getRepositorySnapshot(repoRoot);
  const [{ status }] = selectSarifEvidence([report], snapshot).statuses;
  importedSarifByRepo.set(key, report);
  if (status === 'verified') vscode.window.showInformationMessage(t('SARIF evidence imported: {0} findings.', report.findings.length));
  else vscode.window.showWarningMessage(uiText('SARIF report does not identify this staged snapshot. Review will show its status without using its findings.', 'SARIF 报告无法绑定当前暂存快照。审查会显示报告状态，其发现不会进入模型证据。'));
}

async function generateFixProposal(commandArgs = []) {
  assertTrustedWorkspace();
  const repositoryInfo = await chooseRepository(commandArgs); if (!repositoryInfo) return;
  const repoRoot = repositoryInfo.root, key = normalizeFsPath(repoRoot), last = lastReviewsByRepo.get(key);
  if (!last?.review?.findings?.length) { vscode.window.showInformationMessage(t('No completed review with actionable findings is available.')); return; }
  const current = await getRepositorySnapshot(repoRoot);
  if (!snapshotsEqual(current, last.snapshot)) { vscode.window.showWarningMessage(t('The reviewed staged snapshot changed. Generate the fix again from a current review.')); return; }
  const items = last.review.findings.map(finding => ({ label: `[${finding.severity.toUpperCase()}] ${finding.title}`, description: `${finding.file}:${finding.line} [${finding.side || 'new'}]`, finding }));
  const selected = await vscode.window.showQuickPick(items, { placeHolder: t('Select a finding to generate a fix proposal') }); if (!selected) return;
  const proposal = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Codex is generating a bounded fix proposal…'), cancellable: true }, async (_progress, token) => runCodexPatchProposal(last.diff,last.stagedPaths,last.options,selected.finding,token));
  const previewTargets = new Map();
  function targetState(file) {
    const uri = safeFileUri(repoRoot, file);
    const editor = vscode.workspace.textDocuments.find(doc => doc.uri.scheme === 'file' && normalizeFsPath(doc.uri.fsPath) === normalizeFsPath(uri.fsPath));
    const disk = readPatchTargetState(repoRoot, file);
    return { disk, editor, version: editor?.version };
  }
  const staleFix = () => Object.assign(new Error(uiText('The staged snapshot or a patch target changed. Generate a new preview.', '暂存快照或补丁目标已变化，请重新生成预览。')), { code: 'ESTALEFIX' });
  for (const file of proposal.touchedPaths) {
    const state = targetState(file);
    if (state.editor?.isDirty) throw staleFix();
    previewTargets.set(file, state);
  }
  async function verifyTarget(files) {
    const snapshot = await getRepositorySnapshot(repoRoot);
    if (!vscode.workspace.isTrusted || lastReviewsByRepo.get(key) !== last || !snapshotsEqual(snapshot, last.snapshot)) throw staleFix();
    for (const file of files) {
      const before = previewTargets.get(file), now = targetState(file);
      if (!before || before.disk !== now.disk || now.editor?.isDirty ||
        (before.editor && now.editor && (before.editor !== now.editor || before.version !== now.version))) throw staleFix();
    }
  }
  await verifyTarget(proposal.touchedPaths);
  const document = await vscode.workspace.openTextDocument({ language: 'diff', content: proposal.patch });
  await vscode.window.showTextDocument(document, { preview: true });
  const applyAction=t('Apply Fix');
  const choice=await vscode.window.showWarningMessage(t('Previewed patch proposal touches {0}. Apply it to the working tree?', proposal.touchedPaths.join(', ')), { modal: true }, applyAction);
  if (choice !== applyAction) return;
  await applyValidatedPatch(repoRoot,proposal,last.stagedPaths,undefined,verifyTarget);
  const reReview=t('Re-review');
  const next=await vscode.window.showInformationMessage(t('Patch applied to the working tree. Inspect it, stage the intended changes, then re-review.'),reReview);
  if(next===reReview) await vscode.commands.executeCommand('safeCodexReview.reviewStaged');
}

async function resolveFinding(commandArgs = []) {
  assertTrustedWorkspace();
  const repositoryInfo = await chooseRepository(commandArgs); if (!repositoryInfo) return;
  const repoRoot = repositoryInfo.root, key = normalizeFsPath(repoRoot), last = lastReviewsByRepo.get(key);
  const candidates = (last?.rawReview?.findings || []).filter(finding => finding.stableFindingId && finding.evidenceDigest && !finding.deterministic);
  if (!candidates.length) { vscode.window.showInformationMessage(t('No completed review with a resolvable finding is available.')); return; }
  const selected = await vscode.window.showQuickPick(candidates.map(finding => ({ label:`[${finding.severity.toUpperCase()}] ${finding.title}`, description:`${finding.file}:${finding.line} [${finding.side || 'new'}]`, finding })), { placeHolder:t('Select a verified finding to resolve') });
  if (!selected) return;
  const picked = await vscode.window.showQuickPick(RESOLUTION_VALUES.map(value => ({ label:value, value })), { placeHolder:t('Select a resolution') });
  if (!picked) return;
  const note = await vscode.window.showInputBox({ prompt:t('Optional resolution note'), ignoreFocusOut:true, validateInput:value => value.length > 1000 ? 'Resolution note must not exceed 1000 characters.' : undefined });
  if (note === undefined) return;
  await findingLedger.resolve(repoRoot, { stableFindingId:selected.finding.stableFindingId, evidenceDigest:selected.finding.evidenceDigest, resolution:picked.value, actor:'local-user', note });
  vscode.window.showInformationMessage(uiText(
    'Finding resolution saved. The next Review will follow the adaptive replay policy and reapply the updated human resolution ledger.',
    'Finding Resolution 已保存；下一次 Review 将按自适应重放策略处理，并重新应用人工 Resolution Ledger。'
  ));
  await reviewStaged(commandArgs);
}
async function clearFindingResolutions(commandArgs = []) {
  assertTrustedWorkspace();
  const repositoryInfo = await chooseRepository(commandArgs); if (!repositoryInfo) return;
  await findingLedger.clear(repositoryInfo.root);
  vscode.window.showInformationMessage(t('Finding resolutions cleared.'));
  if (lastReviewsByRepo.has(normalizeFsPath(repositoryInfo.root))) await reviewStaged(commandArgs);
}

async function clearReview() {
  for (const state of activeReviews.values()) { state.cancelSource.cancel(); state.cancelSource.dispose(); }
  activeReviews.clear();
  diagnosticCollection.clear();
  diagnosticUrisByRepo.clear();
  reviewSnapshotsByRepo.clear();
  reportsByRepo.clear();
  importedSarifByRepo.clear();
  lastReviewsByRepo.clear();
  replayWindow?.clear();
  try { await Promise.all([reviewReceiptStore?.clear(), reviewCache?.clear()]); }
  catch (error) { log(`review state cleanup unavailable: code=${error?.code || error?.name || 'ERROR'}`); }
  for (const timer of gitInvalidationTimers.values()) clearTimeout(timer);
  gitInvalidationTimers.clear();
  for (const disposable of fileWatcherSubscriptions) { try { disposable.dispose(); } catch {} }
  fileWatcherSubscriptions = [];
  if (fileWatcher) { try { fileWatcher.dispose(); } catch {}; fileWatcher = undefined; }
  outputChannel.clear();
  vscode.window.setStatusBarMessage(`$(check) ${t('Codex Review Safe: review results cleared')}`, 3000);
}

async function checkEnvironment() {
  assertTrustedWorkspace();
  const repositories = await getRepositories();
  const repoRoot = repositories[0]?.root || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
  const headOid = await getHeadOid(repoRoot);
  const options = await getEffectiveOptions(repoRoot, headOid);
  const runtime = await probeCodexRuntime({ codexPath: options.codexPath, model: options.model, runtime: options.codexRuntime });
  const { stdout: gitVersion } = await runProcess('git', ['--version'], { timeoutMs: 10000, prepared: false });
  const inspection = options.codexRuntimeInspection || {};
  const endpoint = runtime.provider.endpointHost || 'Codex default';
  const remoteName = vscode.env.remoteName || '';
  const hostLabel = remoteName ? `Remote (${remoteName})` : 'Local';
  const configLabel = inspection.configPath || 'built-in OpenAI';
  const credentialLabel = runtime.provider.mode === 'openai' ? 'Codex managed auth' : inspection.credentialEnvPresent ? `env:${inspection.credentialEnv}` : inspection.authJsonPresent ? inspection.authJsonPath : `missing (${inspection.credentialEnv || 'provider credential'})`;
  log(`Extension Host: ${hostLabel}`);
  log(`Runtime source: ${inspection.source || 'explicit'}; config=${configLabel}`);
  log(`Provider: ${runtime.provider.mode}; endpoint=${endpoint}; transport=${inspection.transport || 'managed'}`);
  log(`Credential source: ${credentialLabel}`);
  if (inspection.plaintextWarning) log(`WARNING: ${inspection.plaintextWarning}`);
  vscode.window.showInformationMessage(uiText(
    `Codex Review Safe 环境正常：Extension Host ${hostLabel}；Runtime ${inspection.source || 'explicit'}；Provider ${runtime.provider.mode} (${endpoint})；真实结构化探测 ${runtime.durationMs} ms`,
    `Codex Review Safe environment is ready: Extension Host ${hostLabel}; runtime ${inspection.source || 'explicit'}; provider ${runtime.provider.mode} (${endpoint}); live structured probe ${runtime.durationMs} ms`
  ));
}

function friendlyError(error) {
  const detail = error?.message || error?.stderr || String(error);
  const provider = error?.provider;
  const meta = provider ? ` Provider: ${provider.mode}${provider.endpointHost ? ` @ ${provider.endpointHost}` : ''}.` : '';
  const timing = Number.isFinite(error?.elapsedMs) ? ` Elapsed: ${Math.round(error.elapsedMs / 100) / 10}s${Number.isFinite(error?.lastActivityMs) ? `; last activity ${Math.round(error.lastActivityMs / 100) / 10}s ago` : ''}.` : '';
  const diagnostic = error?.diagnosticTail ? ` Diagnostic: ${String(error.diagnosticTail).slice(-1200)}` : '';
  if (String(error?.code || '').startsWith('ECODEX_')) return `${detail}${meta}${timing}${diagnostic}`;
  return detail;
}

function activate(context) {
  reviewReceiptStore = createReviewReceiptStore(context.globalState);
  reviewReceiptStore.restore();
  reviewCache = createReviewCache(context.globalState);
  reviewCache.restore();
  replayWindow = createReplayWindow();
  findingLedger = createFindingLedger(context.globalState);
  findingLedger.restore();
  reviewLineage = createReviewLineageStore(context.globalState);
  reviewLineage.restore();
  outputChannel = vscode.window.createOutputChannel('Codex Review Safe');
  diagnosticCollection = vscode.languages.createDiagnosticCollection('codex-review-safe');
  context.subscriptions.push(outputChannel, diagnosticCollection);
  void Promise.all([reviewCache.purgeLegacy(), reviewLineage.purgeLegacy()]).catch(error => log(`legacy review state cleanup unavailable: code=${error?.code || error?.name || 'ERROR'}`));
  setupInvalidationWatchers(context);
  context.subscriptions.push(
    vscode.commands.registerCommand('safeCodexReview.previewStaged', async (...args) => {
      try { await previewStaged(args); }
      catch (error) { log('preview failed: '+String(error?.code||'EPREVIEW')); vscode.window.showErrorMessage(uiText('Review preview failed','审查预览失败')); }
    }),
    vscode.commands.registerCommand('safeCodexReview.reviewStaged', async (...args) => {
      try { await reviewStaged(args); }
      catch (error) {
        log(`review failed: code=${error?.code || 'unknown'}`);
        if (error?.code !== 'ECANCELLED') vscode.window.showErrorMessage(t('Codex Review Safe failed: {0}', friendlyError(error)));
      }
    }),
    vscode.commands.registerCommand('safeCodexReview.resolveFinding', async (...args) => { try { await resolveFinding(args); } catch (error) { vscode.window.showErrorMessage(t('Codex Review Safe failed: {0}', friendlyError(error))); } }),
    vscode.commands.registerCommand('safeCodexReview.clearFindingResolutions', async (...args) => { try { await clearFindingResolutions(args); } catch (error) { vscode.window.showErrorMessage(t('Codex Review Safe failed: {0}', friendlyError(error))); } }),
    vscode.commands.registerCommand('safeCodexReview.reviewFresh', async (...args) => {
      try { await reviewStaged(args, { forceFresh: true }); }
      catch (error) {
        log(`fresh review failed: code=${error?.code || 'unknown'}`);
        if (error?.code !== 'ECANCELLED') vscode.window.showErrorMessage(t('Codex Review Safe failed: {0}', friendlyError(error)));
      }
    }),
    vscode.commands.registerCommand('safeCodexReview.clearReview', clearReview),
    vscode.commands.registerCommand('safeCodexReview.showOutput', () => outputChannel.show(true)),
    vscode.commands.registerCommand('safeCodexReview.importSarif', async (...args) => { try { await importSarifEvidence(args); } catch (error) { vscode.window.showErrorMessage(t('Codex Review Safe failed: {0}', friendlyError(error))); } }),
    vscode.commands.registerCommand('safeCodexReview.generateFix', async (...args) => { try { await generateFixProposal(args); } catch (error) { vscode.window.showErrorMessage(t('Codex Review Safe failed: {0}', friendlyError(error))); } }),
    vscode.commands.registerCommand('safeCodexReview.checkEnvironment', async () => {
      try { await checkEnvironment(); }
      catch (error) { vscode.window.showErrorMessage(t('Codex Review Safe environment check failed: {0}', friendlyError(error))); }
    })
  );
  return {
    contractVersion: 2,
    getLatestReviewReceipt: repoRoot => reviewReceiptStore.getLatest(repoRoot),
    getReviewReceipts: repoRoot => reviewReceiptStore.getReceipts(repoRoot),
    getReviewReceiptStatus: (repoRoot, snapshot) => reviewReceiptStore.getStatus(repoRoot, snapshot),
    getReviewEvidenceForRange: (repoRoot, baseRef, headRef = 'HEAD', token) => reviewReceiptStore.getEvidenceForRange(repoRoot, baseRef, headRef, token),
    getFindingResolutions: repoRoot => findingLedger.list(repoRoot),
    getReviewLineage: repoRoot => reviewLineage.list(repoRoot)
  };
}

function deactivate() {
  for (const state of activeReviews.values()) { state.cancelSource.cancel(); state.cancelSource.dispose(); }
  activeReviews.clear();
  diagnosticUrisByRepo.clear();
  reviewSnapshotsByRepo.clear();
  reportsByRepo.clear();
  reviewReceiptStore?.resetMemory();
  reviewReceiptStore = undefined;
  reviewCache = undefined;
  replayWindow?.clear();
  replayWindow = undefined;
  findingLedger = undefined;
  reviewLineage = undefined;
  for (const timer of gitInvalidationTimers.values()) clearTimeout(timer);
  gitInvalidationTimers.clear();
  for (const disposable of fileWatcherSubscriptions) { try { disposable.dispose(); } catch {} }
  fileWatcherSubscriptions = [];
  if (fileWatcher) { try { fileWatcher.dispose(); } catch {}; fileWatcher = undefined; }
}

module.exports = { activate, deactivate };
