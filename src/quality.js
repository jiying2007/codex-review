'use strict';
const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');
const { runProcess } = require('./process');
const { normalizeGitPathForComparison } = require('./review-support');
const { normalizeSarif, dedupeAnalyzerFindings, validatePatchProposal } = require('./codex-safe-core/quality-platform');
const { secureReadBuffer, secureReadText } = require('./codex-safe-core/secure-local-file');

const MAX_SARIF_BYTES = 4 * 1024 * 1024;

function containedPath(repoRoot, candidate) {
  const root = path.resolve(repoRoot);
  const absolute = path.resolve(root, candidate);
  if (absolute !== root && !absolute.startsWith(root + path.sep)) return null;
  try {
    const realRoot = fs.realpathSync.native(root);
    const real = fs.realpathSync.native(absolute);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
    return real;
  } catch { return null; }
}
function readSarifFile(repoRoot, file) {
  const relative=normalizeGitPathForComparison(file), absolute=containedPath(repoRoot,relative);
  if (!absolute) throw new Error(`SARIF path must remain inside the repository: ${file}`);
  const text=secureReadText(absolute,{
    maxBytes:MAX_SARIF_BYTES,
    requireOwner:false,
    rejectGroupOtherWrite:false
  });
  // Ancestor directories and the requested alias must still resolve inside the
  // repository to the same target before any report contents are consumed.
  if (containedPath(repoRoot,relative)!==absolute) throw new Error(`SARIF path must remain inside the repository: ${file}`);
  const document = JSON.parse(text);
  const findings = normalizeSarif(document);
  const runs = document.runs.map(run => ({
    snapshot: run?.properties?.codexReviewSnapshot,
    tool: String(run?.tool?.driver?.name || 'sarif').slice(0, 80),
    version: String(run?.tool?.driver?.semanticVersion || run?.tool?.driver?.version || '').slice(0, 80)
  }));
  return { findings, runs, digest: createHash('sha256').update(text).digest('hex') };
}
function loadSarifFiles(repoRoot, files=[], { reports = false } = {}) {
  if (reports) return files.map((file, index) => {
    const label = `configured[${index + 1}]`;
    try { return { ...readSarifFile(repoRoot, file), label, required: true }; }
    catch { return { label, required: true, unreadable: true }; }
  });
  const findings=[]; for (const file of files || []) findings.push(...readSarifFile(repoRoot,file).findings);
  return dedupeAnalyzerFindings(findings);
}
function importSarifFile(repoRoot, absoluteFile, { report = false } = {}) {
  const root=path.resolve(repoRoot), absolute=path.resolve(absoluteFile);
  if (absolute !== root && !absolute.startsWith(root + path.sep)) throw new Error('SARIF import must be inside the current repository.');
  const parsed = readSarifFile(repoRoot,path.relative(root,absolute).split(path.sep).join('/'));
  return report ? { ...parsed, label: 'imported', required: false } : parsed.findings;
}
function selectSarifEvidence(reports, snapshot) {
  const findings = [], coverageGaps = [], statuses = [];
  for (const report of reports) {
    let status = 'verified';
    if (report.unreadable) status = 'unreadable';
    else if (!report.runs.length || report.runs.some(run =>
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(run.snapshot?.headOid || '') ||
      !/^[0-9a-f]{64}$/.test(run.snapshot?.indexFingerprint || ''))) status = 'snapshot_unbound';
    else if (report.runs.some(run => run.snapshot.headOid !== snapshot.headOid ||
      run.snapshot.indexFingerprint !== snapshot.indexFingerprint)) status = 'snapshot_mismatch';
    if (status === 'verified') findings.push(...report.findings);
    else if (report.required) coverageGaps.push(`sarif:${report.label}:${status}`);
    const tools = (report.runs || []).map(({ tool, version }) => `${tool} ${version}`.trim());
    statuses.push({ label: report.label, required: report.required, status, digest: report.digest || '', tools: [...new Set(tools)].slice(0, 8) });
  }
  return { findings: dedupeAnalyzerFindings(findings), coverageGaps, statuses };
}
function readPatchTargetState(repoRoot, file) {
  const target = path.resolve(repoRoot, file);
  let parent = path.dirname(target);
  while (parent !== repoRoot && !fs.existsSync(parent) && parent !== path.dirname(parent)) parent = path.dirname(parent);
  if (!containedPath(repoRoot, parent)) throw new Error('Patch target parent is outside the repository.');
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Patch target must be a regular working-tree file.');
  const content = secureReadBuffer(target, { maxBytes: 32 * 1024 * 1024, requireOwner: false, rejectGroupOtherWrite: false });
  return `${stat.mode}:${createHash('sha256').update(content).digest('hex')}`;
}
async function applyValidatedPatch(repoRoot, proposal, allowedPaths, token, verifyTarget) {
  const validated=validatePatchProposal(proposal,{ allowedPaths, maxBytes:256*1024 });
  await verifyTarget?.(validated.touchedPaths);
  await runProcess('git',['apply','--check','--whitespace=nowarn','-'],{cwd:repoRoot,timeoutMs:15000,maxStdoutBytes:1024*1024,maxStderrBytes:1024*1024},validated.patch,token);
  await verifyTarget?.(validated.touchedPaths);
  await runProcess('git',['apply','--whitespace=nowarn','-'],{cwd:repoRoot,timeoutMs:15000,maxStdoutBytes:1024*1024,maxStderrBytes:1024*1024},validated.patch,token);
  return validated;
}
module.exports={MAX_SARIF_BYTES,loadSarifFiles,importSarifFile,selectSarifEvidence,readPatchTargetState,applyValidatedPatch,containedPath};
