'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { createReviewHarness } = require('./helpers/review-pipeline');

test('lineage does not assume fresh blind inference when provenance is missing', async () => {
  const { createReviewLineageStore } = createReviewHarness();
  const store = createReviewLineageStore();
  const subject = 'e'.repeat(64);
  for (let i = 0; i < 2; i++) {
    const lineage = await store.record(process.cwd(), {
      sessionKey: subject, reviewSubjectKey: subject, reviewRunId: randomUUID(), coverageVerdict: 'complete'
    });
    assert.equal(lineage.stability.freshInferenceRuns, 0);
    assert.equal(lineage.stability.stable, false);
  }
});

for (const scenario of [
  { name: 'pure binary', before: { 'fixture.bin': Buffer.from([0, 1]) }, after: { 'fixture.bin': Buffer.from([0, 2]) }, chunks: 0, coverage: 'complete' },
  { name: 'binary and text', before: { 'fixture.bin': Buffer.from([0, 1]), 'app.js': 'let a = 1;\n' }, after: { 'fixture.bin': Buffer.from([0, 2]), 'app.js': 'let a = 2;\n' }, chunks: 1, coverage: 'complete' },
  { name: 'token budget before first call', before: { 'app.js': 'let a = 1;\n' }, after: { 'app.js': 'let a = 2;\n' }, budget: 1024, chunks: 0, coverage: 'incomplete' }
]) {
  test(`model provenance follows completed chunks for ${scenario.name}`, async () => {
    const harness = createReviewHarness();
    const options = harness.options();
    if (scenario.budget) options.maxTokenBudget = scenario.budget;
    await harness.withGitFixture(scenario.before, scenario.after, async ({ repo, diff, paths, snapshot }) => {
      const structural = await harness.collectStructuralEvidence(repo, diff, paths, snapshot, options.profileConfig);
      const semanticEvidence = harness.composeSemanticEvidence(structural, [], snapshot);
      const review = await harness.runCodexReview(diff, paths, options, null, { semanticEvidence });
      assert.equal(review.executionMeta.reviewChunkCount, scenario.chunks);
      assert.equal(review.executionMeta.inference, scenario.chunks ? 'fresh' : 'none');
      assert.equal(harness.calls.length, scenario.chunks);
      assert.equal(review.coverageVerdict, scenario.coverage);
      const digest = 'd'.repeat(64);
      const receipt = harness.createReviewReceipt(review, {
        ...snapshot, stagedFileCount: paths.length, diffFingerprint: digest, policyFingerprint: digest,
        reviewSubjectKey: digest, evidenceManifestDigest: semanticEvidence.manifest.manifestDigest,
        codexVersion: review.executionMeta.codexVersion
      });
      if (scenario.chunks === 0) {
        assert.equal(review.executionMeta.codexVersion, 'not-run');
        assert.equal(receipt, null);
      } else {
        assert.equal(receipt.schemaVersion, 5);
      }
    });
  });
}
