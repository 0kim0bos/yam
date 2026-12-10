#!/usr/bin/env node
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  applyExternalUpdates,
  checkExternalUpdates,
  readExternalUpdateHistory,
  RegistryHttpError
} from '../dist/lib/external-updates.js';

const roots = [];

try {
  const fixture = createFixture();
  const check = await checkExternalUpdates('2.4.0', fixture.dependencies());
  assert.equal(check.schema, 'yam.external-update-check.v1');
  assert.equal(check.success, true);
  assert.deepEqual(
    check.components.map((item) => [item.component, item.installed_version, item.latest_version, item.status]),
    [
      ['yam', '2.4.0', '2.5.0', 'update_available'],
      ['scrapling', '0.4.11', '0.4.12', 'update_available'],
      ['insane-search', '0.8.2', '0.9.0', 'update_available']
    ]
  );
  assert.equal(check.components[2].source_revision.drift, true);
  assert.equal(check.components[0].source_receipt.revision, 'cccccccccccccccccccccccccccccccccccccccc');
  assert.match(check.components[0].source_receipt.integrity[0], /^sha512-/);
  assert.match(check.components[1].source_receipt.integrity[0], /^sha256:/);
  assert.equal(check.components[2].source_receipt.revision, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  assert.match(check.components[2].source_revision.note, /manifest at the official marketplace tag/);
  assert.deepEqual(check.components[2].source_receipt.integrity.slice(1), ['plugin_tag:v0.9.0', `plugin_git_commit:${'2'.repeat(40)}`]);
  assert.ok(fixture.fetches.some((url) => url.endsWith(`/${'2'.repeat(40)}/.claude-plugin/plugin.json`)));
  assert.equal(fixture.fetches.some((url) => url.includes('/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/')), true);
  assert.equal(fixture.fetches.some((url) => url.includes('/HEAD/')), false);
  assert.ok(fixture.commands.some((item) => item.command === 'codex' && item.args.join(' ') === 'plugin list --json --marketplace gptaku-plugins'));
  await checkDefaultCommandRunner();
  await checkUpdateHistory();

  for (const scenario of ['metadata404', 'artifact404', 'network', 'auth', 'mismatch', 'untrusted', 'missingGitHead', 'invalidGitHead', 'revisionMismatch']) {
    const pendingFixture = createFixture();
    const deps = pendingFixture.dependencies();
    const originalFetch = deps.fetchJson;
    deps.fetchJson = async (url) => {
      if (url === 'https://registry.npmjs.org/yam-flow/2.5.0') {
        if (scenario === 'metadata404') throw new RegistryHttpError(404, url);
        if (scenario === 'network') throw new Error('network_failed: fixture timeout');
        if (scenario === 'auth') throw new RegistryHttpError(403, url);
      }
      const data = await originalFetch(url);
      if (url === 'https://registry.npmjs.org/yam-flow/2.5.0' && scenario === 'mismatch') data.dist.integrity = 'sha512-bWlzbWF0Y2g=';
      if (url.endsWith('/latest') && scenario === 'missingGitHead') delete data.gitHead;
      if (url.endsWith('/latest') && scenario === 'invalidGitHead') data.gitHead = 'invalid';
      if (url === 'https://registry.npmjs.org/yam-flow/2.5.0' && scenario === 'revisionMismatch') data.gitHead = 'd'.repeat(40);
      if (url.endsWith('/latest') && scenario === 'untrusted') data.dist.tarball = 'https://example.invalid/evil.tgz';
      return data;
    };
    deps.probeArtifact = async () => scenario === 'artifact404' ? 404 : 200;
    const result = await checkExternalUpdates('2.4.0', deps);
    const yam = result.components.find((item) => item.component === 'yam');
    const pending = scenario.endsWith('404');
    assert.equal(yam.status, pending ? 'pending_distribution' : 'check_failed', scenario);
    assert.equal(result.success, false, scenario);
    if (pending) assert.equal(yam.update_available, true);
    const applied = await applyExternalUpdates('2.4.0', { component: 'yam' }, deps);
    assert.equal(applied.success, false, scenario);
    assert.equal(applied.lock.released, true, scenario);
    assert.equal(pendingFixture.commands.some((item) => item.command === 'npm' || item.args[0] === 'install'), false, 'readiness failures must not run install commands');
  }

  const boundedProbeFixture = createFixture();
  const boundedProbeDeps = boundedProbeFixture.dependencies();
  delete boundedProbeDeps.probeArtifact;
  const savedFetch = globalThis.fetch;
  let probeCount = 0;
  let responseCancelled = false;
  try {
    globalThis.fetch = async (url, options) => {
      probeCount += 1;
      assert.equal(url, 'https://registry.npmjs.org/yam-flow/-/yam-flow-2.5.0.tgz');
      assert.equal(options.method, 'HEAD', 'availability check must never download the tarball');
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'omit');
      assert.ok(options.signal instanceof AbortSignal, 'probe must have a timeout signal');
      assert.equal(options.headers.authorization, undefined);
      return { status: 200, body: { cancel: async () => { responseCancelled = true; } } };
    };
    const boundedProbeResult = await checkExternalUpdates('2.4.0', boundedProbeDeps);
    assert.equal(boundedProbeResult.success, true);
    assert.equal(probeCount, 1, 'no implicit retry loops');
    assert.equal(responseCancelled, true);
  } finally {
    globalThis.fetch = savedFetch;
  }

  const oversizedMetadataFixture = createFixture();
  const oversizedMetadataDeps = oversizedMetadataFixture.dependencies();
  delete oversizedMetadataDeps.fetchJson;
  try {
    globalThis.fetch = async (url) => {
      if (url.includes('registry.npmjs.org')) return new Response(new Uint8Array(1024 * 1024 + 1));
      throw new Error('fixture secondary source unavailable');
    };
    const oversizedMetadataResult = await checkExternalUpdates('2.4.0', oversizedMetadataDeps);
    assert.equal(oversizedMetadataResult.components[0].status, 'check_failed');
    assert.match(oversizedMetadataResult.components[0].error, /1 MiB limit/);
  } finally {
    globalThis.fetch = savedFetch;
  }

  const malformedProvenanceFixture = createFixture();
  const malformedProvenanceDependencies = malformedProvenanceFixture.dependencies();
  const validMalformedFetch = malformedProvenanceDependencies.fetchJson;
  malformedProvenanceDependencies.fetchJson = async (url) => url.includes('pypi.org')
    ? {
        info: { version: malformedProvenanceFixture.scraplingLatest },
        urls: [
          { filename: 'valid.tar.gz', digests: { sha256: 'd'.repeat(64) } },
          { filename: 'missing-digest.whl', digests: {} }
        ]
      }
    : validMalformedFetch(url);
  const malformedProvenance = await checkExternalUpdates('2.4.0', malformedProvenanceDependencies);
  const malformedScrapling = malformedProvenance.components.find((item) => item.component === 'scrapling');
  assert.equal(malformedScrapling?.status, 'check_failed', 'one malformed PyPI artifact must fail the complete provenance inventory');
  assert.match(malformedScrapling?.error || '', /missing or malformed SHA-256/);

  const oversizedProvenanceFixture = createFixture();
  const oversizedProvenanceDependencies = oversizedProvenanceFixture.dependencies();
  const validOversizedFetch = oversizedProvenanceDependencies.fetchJson;
  oversizedProvenanceDependencies.fetchJson = async (url) => url.includes('pypi.org')
    ? {
        info: { version: oversizedProvenanceFixture.scraplingLatest },
        urls: Array.from({ length: 65 }, (_, index) => ({
          filename: `artifact-${index}.whl`,
          digests: { sha256: index.toString(16).padStart(64, '0') }
        }))
      }
    : validOversizedFetch(url);
  const oversizedProvenance = await checkExternalUpdates('2.4.0', oversizedProvenanceDependencies);
  const oversizedScrapling = oversizedProvenance.components.find((item) => item.component === 'scrapling');
  assert.equal(oversizedScrapling?.status, 'check_failed', 'PyPI provenance truncation must fail closed');
  assert.match(oversizedScrapling?.error || '', /exceeds the 64-item provenance limit/);

  const scraplingApply = await applyExternalUpdates('2.4.0', {
    component: 'scrapling'
  }, fixture.dependencies());
  assert.equal(scraplingApply.success, true, JSON.stringify(scraplingApply, null, 2));
  assert.equal(scraplingApply.receipts[0].outcome, 'updated');
  assert.equal(scraplingApply.receipts[0].installed_version, '0.4.12');
  assert.equal(scraplingApply.receipts[0].persistence, 'written');
  assert.equal(scraplingApply.receipts[0].source_revision.kind, 'pypi_release');
  assert.equal(existsSync(scraplingApply.receipts[0].receipt_path), true);
  assert.equal(existsSync(fixture.oldEnvironment), true, 'previous Scrapling environment must be retained');
  const newTarget = resolve(dirname(fixture.scraplingBin), readlinkSync(fixture.scraplingBin));
  assert.match(newTarget, /0\.4\.12-yam-/);
  assert.equal(existsSync(join(dirname(dirname(newTarget)), '.yam-scrapling-install.json')), true);
  const scraplingInstallCommand = fixture.commands.find((item) => (
    item.command.endsWith('/bin/python')
    && item.args[0] === '-m'
    && item.args[1] === 'pip'
    && item.args[2] === 'install'
  ));
  assert.ok(scraplingInstallCommand, 'Scrapling must be installed through the candidate interpreter');
  assert.equal(scraplingInstallCommand.args.includes('--isolated'), true, 'pip must ignore user config and environment indexes');
  assert.deepEqual(
    scraplingInstallCommand.args.slice(
      scraplingInstallCommand.args.indexOf('--index-url'),
      scraplingInstallCommand.args.indexOf('--index-url') + 2
    ),
    ['--index-url', 'https://pypi.org/simple']
  );
  assert.equal(fixture.commands.some(item => item.args[0] === 'extract' && item.args[1] === 'stealthy-fetch' && !item.args.includes('--help')), true);

  for (const latest of ['0.5', '0.5.0', '0.5.1']) {
    const upgradeFixture = createFixture({ scraplingVersion: '0.4.15', scraplingLatest: latest });
    const oldTarget = readlinkSync(upgradeFixture.scraplingBin);
    const oldBytes = readFileSync(oldTarget);
    const upgraded = await applyExternalUpdates('2.4.0', { component: 'scrapling' }, upgradeFixture.dependencies());
    assert.equal(upgraded.success, true, JSON.stringify(upgraded));
    assert.equal(upgraded.receipts[0].installed_version, latest);
    assert.notEqual(readlinkSync(upgradeFixture.scraplingBin), oldTarget);
    assert.deepEqual(readFileSync(oldTarget), oldBytes, 'upgrade must retain the old environment');
    const helpIndex = upgradeFixture.commands.findIndex(item => item.args.join(' ') === 'extract fetch --help');
    const browserInstallIndex = upgradeFixture.commands.findIndex(item => item.args.join(' ') === 'install --force');
    assert.ok(helpIndex >= 0 && helpIndex < browserInstallIndex, 'CLI compatibility must pass before browser installation');
    assert.equal(upgradeFixture.commands.some(item => item.args.includes('stealthy-fetch')), false, '0.5 must never retry the removed command');
    assert.equal(upgradeFixture.commands.some(item => item.args[0] === 'extract' && item.args[1] === 'fetch' && item.args.includes('--headless')), true);
  }

  for (const failure of ['browserHelpFails', 'browserSmokeFails', 'httpWrongContent', 'browserWrongContent', 'linkedVersionFails']) {
    const failedFixture = createFixture({ scraplingVersion: '0.4.15', scraplingLatest: '0.5' });
    failedFixture[failure] = true;
    const oldTarget = readlinkSync(failedFixture.scraplingBin);
    const oldBytes = readFileSync(oldTarget);
    const failed = await applyExternalUpdates('2.4.0', { component: 'scrapling' }, failedFixture.dependencies());
    assert.equal(failed.success, false, failure);
    assert.equal(failed.lock.released, true, failure);
    assert.equal(failed.receipts[0].outcome, 'failed', failure);
    assert.equal(failed.receipts[0].rollback_hint.automatic, true, failure);
    assert.equal(readlinkSync(failedFixture.scraplingBin), oldTarget, failure);
    assert.deepEqual(readFileSync(oldTarget), oldBytes, failure);
    const candidate = failedFixture.commands.find(item => item.command === 'python3' && item.args[1] === 'venv').args[2];
    assert.equal(existsSync(candidate), failure === 'linkedVersionFails', 'failed pre-switch candidates are removed; post-switch environments are retained');
    if (failure === 'browserHelpFails') {
      assert.equal(failedFixture.commands.some(item => item.args.join(' ') === 'install --force'), false);
    }
    if (failure === 'httpWrongContent' || failure === 'browserWrongContent') {
      const checkId = failure === 'httpWrongContent' ? 'http_smoke' : 'browser_smoke';
      assert.equal(failed.receipts[0].checks.find(item => item.id === checkId)?.status, 'failed', 'a zero exit with wrong content is not a passing smoke');
    }
    assert.equal(failedFixture.commands.some(item => item.args.includes('stealthy-fetch')), false);
  }

  const rollbackFixture = createFixture({ scraplingVersion: '0.4.15', scraplingLatest: '0.5' });
  const invalidReceiptDir = join(rollbackFixture.root, 'receipt-path-is-a-file');
  writeFileSync(invalidReceiptDir, 'not a directory\n');
  const originalTarget = resolve(dirname(rollbackFixture.scraplingBin), readlinkSync(rollbackFixture.scraplingBin));
  const rollbackApply = await applyExternalUpdates('2.4.0', {
    component: 'scrapling'
  }, rollbackFixture.dependencies({
    receiptDir: invalidReceiptDir
  }));
  assert.equal(rollbackApply.success, false);
  assert.equal(rollbackApply.receipts[0].outcome, 'failed');
  assert.equal(rollbackApply.receipts[0].persistence, 'failed');
  assert.equal(rollbackApply.receipts[0].rollback_hint.automatic, true);
  assert.equal(
    resolve(dirname(rollbackFixture.scraplingBin), readlinkSync(rollbackFixture.scraplingBin)),
    originalTarget,
    'receipt failure must restore the previous symlink'
  );

  const manualFixture = createFixture();
  manualFixture.addFails = true;
  const manualApply = await applyExternalUpdates('2.4.0', {
    component: 'insane-search'
  }, manualFixture.dependencies());
  assert.equal(manualApply.success, false);
  assert.equal(manualApply.receipts[0].outcome, 'manual_plugin_update_required');
  assert.equal(manualApply.receipts[0].persistence, 'written');
  assert.equal(JSON.stringify(manualApply).includes('fixture-secret'), false, 'captured command output must be redacted');
  assert.match(manualApply.next_action, /official_plugin_add_in_place failed/);
  assert.match(manualApply.next_action, /reviewed official Codex plugin workflow/);
  assert.equal(manualApply.next_action.includes('fixture-secret'), false);
  assert.equal(manualFixture.commands.some((item) => item.args.includes('remove')), false);
  assert.equal(manualFixture.commands.some((item) => (
    [item.command, ...item.args].join(' ').includes('.codex/plugins/cache')
  )), false);

  const stateFailureFixture = createFixture();
  stateFailureFixture.pluginListFailsAfterUpgrade = true;
  const stateFailureApply = await applyExternalUpdates('2.4.0', {
    component: 'insane-search'
  }, stateFailureFixture.dependencies());
  assert.equal(stateFailureApply.success, false);
  assert.equal(stateFailureApply.receipts[0].outcome, 'failed');
  assert.match(stateFailureApply.receipts[0].error, /refusing a plugin mutation without observed state/);
  assert.equal(stateFailureFixture.commands.some((item) => item.args.includes('add')), false);

  const wrongSourceFixture = createFixture();
  wrongSourceFixture.marketplaceSource = 'https://example.invalid/untrusted.git';
  const wrongSourceApply = await applyExternalUpdates('2.4.0', {
    component: 'insane-search'
  }, wrongSourceFixture.dependencies());
  assert.equal(wrongSourceApply.success, false);
  assert.match(wrongSourceApply.receipts[0].error, /unexpected gptaku-plugins marketplace source/);
  assert.equal(wrongSourceFixture.commands.some((item) => item.args.includes('upgrade')), false);

  const movedRevisionFixture = createFixture();
  movedRevisionFixture.marketplaceRevisionAfterUpgrade = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const movedRevisionApply = await applyExternalUpdates('2.4.0', {
    component: 'insane-search'
  }, movedRevisionFixture.dependencies());
  assert.equal(movedRevisionApply.success, false);
  assert.equal(movedRevisionApply.receipts[0].outcome, 'failed');
  assert.match(movedRevisionApply.receipts[0].error, /source changed between check and upgrade/);
  assert.equal(
    movedRevisionFixture.commands.some((item) => item.args.join(' ') === 'plugin add insane-search@gptaku-plugins --json'),
    false,
    'a moved marketplace revision must block plugin add'
  );

  const dirtyMarketplaceFixture = createFixture();
  dirtyMarketplaceFixture.dirtyMarketplace = true;
  const dirtyMarketplaceApply = await applyExternalUpdates('2.4.0', {
    component: 'insane-search'
  }, dirtyMarketplaceFixture.dependencies());
  assert.equal(dirtyMarketplaceApply.success, false);
  assert.match(dirtyMarketplaceApply.receipts[0].error, /working tree is dirty/);
  assert.equal(
    dirtyMarketplaceFixture.commands.some((item) => item.args.join(' ') === 'plugin add insane-search@gptaku-plugins --json'),
    false,
    'a dirty marketplace must block plugin add'
  );

  const postAddMoveFixture = createFixture();
  postAddMoveFixture.marketplaceRevisionAfterAdd = 'ffffffffffffffffffffffffffffffffffffffff';
  const postAddMoveApply = await applyExternalUpdates('2.4.0', {
    component: 'insane-search'
  }, postAddMoveFixture.dependencies());
  assert.equal(postAddMoveApply.success, false);
  assert.equal(postAddMoveApply.receipts[0].installed_version, postAddMoveFixture.insaneLatest);
  assert.match(postAddMoveApply.receipts[0].error, /source changed between check and upgrade/);
  assert.equal(
    postAddMoveApply.receipts[0].checks.find((item) => item.id === 'final_source_revision')?.status,
    'failed',
    'a source move after plugin add must block the final receipt'
  );

  const manifestBytesFixture = createFixture();
  writeFileSync(manifestBytesFixture.marketplaceManifest, '{"version":"0.9.0","injected":true}\n');
  const manifestBytesApply = await applyExternalUpdates('2.4.0', {
    component: 'insane-search'
  }, manifestBytesFixture.dependencies());
  assert.equal(manifestBytesApply.success, false);
  assert.match(manifestBytesApply.receipts[0].error, /marketplace catalog bytes do not match the checked Git commit/);
  assert.equal(
    manifestBytesFixture.commands.some((item) => item.args.join(' ') === 'plugin add insane-search@gptaku-plugins --json'),
    false,
    'locally changed catalog bytes must block plugin add even when status output is forged clean'
  );

  for (const scenario of ['wrong_url', 'branch', 'duplicate_entry', 'wrong_manifest_version', 'ambiguous_tag', 'lightweight_tag']) {
    const sourceFixture = createFixture();
    const deps = sourceFixture.dependencies();
    const fetch = deps.fetchJson;
    deps.fetchJson = async (url) => {
      const value = await fetch(url);
      if (url.endsWith('/.agents/plugins/marketplace.json')) {
        const [plugin] = value.plugins;
        if (scenario === 'wrong_url') return { ...value, plugins: [{ ...plugin, source: { ...plugin.source, url: 'https://example.invalid/other.git' } }] };
        if (scenario === 'branch') return { ...value, plugins: [{ ...plugin, source: { ...plugin.source, ref: 'main' } }] };
        if (scenario === 'duplicate_entry') return { ...value, plugins: [plugin, plugin] };
      }
      if (scenario === 'wrong_manifest_version' && url.endsWith('/.claude-plugin/plugin.json')) {
        return { ...value, version: '0.9.1' };
      }
      return value;
    };
    const run = deps.run;
    deps.run = async (command, args) => {
      const result = await run(command, args);
      if (command === 'git' && args[1] === '--exit-code') {
        if (scenario === 'ambiguous_tag') result.stdout += `${'3'.repeat(40)}\trefs/heads/v0.9.0\n`;
        if (scenario === 'lightweight_tag') result.stdout = `${'2'.repeat(40)}\trefs/tags/v0.9.0\n`;
      }
      return result;
    };
    const observed = (await checkExternalUpdates('2.4.0', deps)).components[2];
    assert.equal(observed.status, scenario === 'lightweight_tag' ? 'update_available' : 'check_failed', scenario);
    assert.equal(sourceFixture.commands.some((item) => item.args.includes('upgrade') || item.args.includes('add')), false);
  }

  for (const phase of ['pre_add', 'post_add']) {
    const movedTag = createFixture();
    movedTag[phase === 'pre_add' ? 'pluginRevisionAfterUpgrade' : 'pluginRevisionAfterAdd'] = '3'.repeat(40);
    const result = await applyExternalUpdates('2.4.0', { component: 'insane-search' }, movedTag.dependencies());
    assert.equal(result.success, false);
    assert.match(result.receipts[0].error, /plugin tag or commit changed since the check/);
    assert.equal(movedTag.pluginAdded, phase === 'post_add');
  }

  const mismatchedInventory = createFixture();
  mismatchedInventory.codexCatalogRef = 'v0.9.1';
  const inventoryApply = await applyExternalUpdates('2.4.0', { component: 'insane-search' }, mismatchedInventory.dependencies());
  assert.equal(inventoryApply.success, false);
  assert.match(inventoryApply.receipts[0].error, /inventory does not resolve to the checked Insane Search tag/);
  assert.equal(mismatchedInventory.pluginAdded, false);

  const concurrentUpdate = createFixture();
  const concurrentDeps = concurrentUpdate.dependencies();
  const runConcurrent = concurrentDeps.run;
  concurrentDeps.run = async (command, args) => {
    if (command === 'codex' && args.includes('list') && args.includes('--available')) {
      concurrentUpdate.installedInsane = '0.9.1';
    }
    return runConcurrent(command, args);
  };
  const concurrentApply = await applyExternalUpdates('2.4.0', { component: 'insane-search' }, concurrentDeps);
  assert.equal(concurrentApply.success, false);
  assert.equal(concurrentApply.receipts[0].installed_version, '0.9.1');
  assert.equal(concurrentUpdate.pluginAdded, false, 'a concurrent newer install must not be downgraded');

  for (const validMarker of [true, false]) {
    const markerFixture = createFixture();
    markerFixture.marketplaceStatus = '?? .codex-marketplace-install.json\n';
    markerFixture.installedInsane = '';
    writeFileSync(join(markerFixture.marketplaceRoot, '.codex-marketplace-install.json'), JSON.stringify({
      source_type: 'git',
      source: markerFixture.marketplaceSource,
      revision: (validMarker ? 'b' : 'e').repeat(40)
    }));
    const result = await applyExternalUpdates('2.4.0', { component: 'insane-search' }, markerFixture.dependencies());
    assert.equal(result.success, validMarker);
    assert.equal(markerFixture.pluginAdded, validMarker);
    if (!validMarker) assert.match(result.receipts[0].error, /install marker does not match/);
  }

  const failedVenvFixture = createFixture();
  failedVenvFixture.venvFails = true;
  const failedVenvApply = await applyExternalUpdates('2.4.0', {
    component: 'scrapling'
  }, failedVenvFixture.dependencies());
  assert.equal(failedVenvApply.success, false);
  const failedCandidate = failedVenvFixture.commands.find((item) => (
    item.command === 'python3' && item.args[0] === '-m' && item.args[1] === 'venv'
  ))?.args[2];
  assert.ok(failedCandidate);
  assert.equal(existsSync(failedCandidate), false, 'a failed transaction-created venv must be removed');
  assert.equal(existsSync(failedVenvFixture.oldEnvironment), true);

  const cleanupFailureFixture = createFixture();
  cleanupFailureFixture.venvFails = true;
  const cleanupFailureDependencies = cleanupFailureFixture.dependencies();
  cleanupFailureDependencies.removeCandidate = async () => {
    throw new Error('fixture cleanup denied');
  };
  const cleanupFailureApply = await applyExternalUpdates('2.4.0', {
    component: 'scrapling'
  }, cleanupFailureDependencies);
  assert.equal(cleanupFailureApply.success, false);
  assert.equal(cleanupFailureApply.receipts[0].persistence, 'written');
  assert.equal(cleanupFailureApply.receipts[0].rollback_hint.automatic, false);
  assert.match(cleanupFailureApply.receipts[0].error, /candidate cleanup also failed: fixture cleanup denied/);
  assert.match(cleanupFailureApply.receipts[0].rollback_hint.guidance, /failed yam candidate/);

  const nonLinkFixture = createFixture();
  rmSync(nonLinkFixture.scraplingBin);
  writeFileSync(nonLinkFixture.scraplingBin, 'user-owned executable\n');
  const nonLinkApply = await applyExternalUpdates('2.4.0', {
    component: 'scrapling'
  }, nonLinkFixture.dependencies());
  assert.equal(nonLinkApply.success, false);
  assert.match(nonLinkApply.receipts[0].error, /refusing to replace non-symlink/);
  assert.equal(readFile(nonLinkFixture.scraplingBin), 'user-owned executable\n');

  const markerlessFixture = createFixture();
  rmSync(join(markerlessFixture.oldEnvironment, '.yam-scrapling-install.json'));
  const markerlessTarget = resolve(dirname(markerlessFixture.scraplingBin), readlinkSync(markerlessFixture.scraplingBin));
  const markerlessApply = await applyExternalUpdates('2.4.0', {
    component: 'scrapling'
  }, markerlessFixture.dependencies());
  assert.equal(markerlessApply.success, false);
  assert.match(markerlessApply.receipts[0].error, /ownership marker/);
  assert.equal(
    resolve(dirname(markerlessFixture.scraplingBin), readlinkSync(markerlessFixture.scraplingBin)),
    markerlessTarget
  );

  const lockedFixture = createFixture();
  mkdirSync(lockedFixture.stateDir, { recursive: true });
  writeFileSync(join(lockedFixture.stateDir, 'external-update.lock'), 'existing lock\n');
  const lockedApply = await applyExternalUpdates('2.4.0', { component: 'yam' }, lockedFixture.dependencies());
  assert.equal(lockedApply.success, false);
  assert.equal(lockedApply.lock.acquired, false);
  assert.equal(lockedApply.gate_result.status, 'failed');
  assert.equal(lockedApply.gate_contract.valid, true);
  assert.match(lockedApply.gate_result.blockers.join(' '), /update_lock_not_acquired/);
  assert.equal(readFile(join(lockedFixture.stateDir, 'external-update.lock')), 'existing lock\n');

  const allReceiptFailureFixture = createFixture({
    scraplingVersion: '0.4.12',
    scraplingLatest: '0.4.12',
    insaneLatest: '0.8.2',
    yamLatest: '2.4.0'
  });
  const blockedReceiptDir = join(allReceiptFailureFixture.root, 'blocked-receipts');
  writeFileSync(blockedReceiptDir, 'not a directory\n');
  const allReceiptFailure = await applyExternalUpdates('2.4.0', { all: true }, allReceiptFailureFixture.dependencies({
    receiptDir: blockedReceiptDir
  }));
  assert.equal(allReceiptFailure.success, false);
  assert.deepEqual(allReceiptFailure.applied_components, ['scrapling']);
  assert.equal(allReceiptFailure.receipts[0].persistence, 'failed');
  assert.match(allReceiptFailure.next_action, /receipt persistence failed/);
  assert.equal(allReceiptFailureFixture.commands.some((item) => item.command === 'npm'), false);
  assert.equal(allReceiptFailureFixture.commands.some((item) => item.command === 'codex'), false);

  const allFixture = createFixture({
    scraplingVersion: '0.4.12',
    scraplingLatest: '0.4.12',
    insaneLatest: '0.8.2',
    yamLatest: '2.5.0'
  });
  const allApply = await applyExternalUpdates('2.4.0', { all: true }, allFixture.dependencies());
  assert.equal(allApply.success, true);
  assert.equal(allApply.gate_result.schema, 'yam.gate-result.v1');
  assert.equal(allApply.gate_result.status, 'passed');
  assert.equal(allApply.gate_contract.valid, true);
  assert.deepEqual(allApply.applied_components, ['scrapling', 'insane-search', 'yam']);
  assert.deepEqual(allApply.receipts.map((item) => item.outcome), ['up_to_date', 'up_to_date', 'updated']);
  assert.equal(allApply.receipts[2].source_revision.kind, 'npm_registry_release');
  assert.equal(
    allFixture.commands.some((item) => (
      item.command === 'npm'
      && item.args.join(' ') === 'install -g yam-flow@2.5.0 --registry https://registry.npmjs.org/'
    )),
    true
  );
  assert.match(allApply.receipts[2].rollback_hint.guidance, /`yam doctor --json`/);
  assert.deepEqual(
    allApply.receipts[2].checks.map((item) => item.id),
    ['npm_global_install', 'yam_effective_identity', 'yam_install_skills', 'yam_version', 'yam_status', 'yam_finalize_doctor']
  );
  assert.equal(allApply.receipts[2].checks.at(-1).status, 'passed');
  assert.equal(allApply.receipts[2].install_identity.expected_version, '2.5.0');
  assert.equal(
    allApply.receipts[2].install_identity.canonical_executable,
    allApply.receipts[2].install_identity.canonical_entrypoint
  );
  assert.equal(
    JSON.parse(readFile(allApply.receipts[2].receipt_path)).install_identity.canonical_entrypoint,
    allApply.receipts[2].install_identity.canonical_entrypoint,
    'the persisted receipt must carry the effective executable identity'
  );
  assert.deepEqual(
    allFixture.commands
      .filter((item) => item.command === allFixture.yamBin)
      .map((item) => item.args.join(' ')),
    ['version', 'install', 'version', 'status', 'doctor --json']
  );

  const chainedSymlinkFixture = createFixture({ yamSymlinkChain: true });
  const chainedSymlinkApply = await applyExternalUpdates('2.4.0', {
    component: 'yam'
  }, chainedSymlinkFixture.dependencies());
  assert.equal(chainedSymlinkApply.success, true, JSON.stringify(chainedSymlinkApply, null, 2));
  assert.equal(chainedSymlinkApply.receipts[0].install_identity.first_on_path, chainedSymlinkFixture.yamBin);
  assert.equal(
    chainedSymlinkApply.receipts[0].install_identity.canonical_executable,
    chainedSymlinkApply.receipts[0].install_identity.canonical_entrypoint,
    'a legitimate multi-hop npm symlink must resolve to the package-local entrypoint'
  );

  const packageRootEscapeFixture = createFixture({ yamPackageRootEscape: true });
  const packageRootEscapeApply = await applyExternalUpdates('2.4.0', {
    component: 'yam'
  }, packageRootEscapeFixture.dependencies());
  assert.equal(packageRootEscapeApply.success, false);
  assert.equal(packageRootEscapeApply.gate_result.status, 'failed');
  assert.match(
    packageRootEscapeApply.receipts[0].checks.find((item) => item.id === 'yam_effective_identity')?.note || '',
    /canonical yam-flow package root must stay under/
  );
  assert.equal(
    packageRootEscapeFixture.commands.some((item) => item.command === packageRootEscapeFixture.yamBin && item.args[0] === 'install'),
    false,
    'an npm package-root symlink escape must fail before any yam-side install mutation'
  );

  const shadowedFixture = createFixture({ shadowYam: true });
  const shadowedApply = await applyExternalUpdates('2.4.0', {
    component: 'yam'
  }, shadowedFixture.dependencies());
  assert.equal(shadowedApply.success, false);
  assert.equal(shadowedApply.gate_result.status, 'failed');
  assert.equal(shadowedApply.gate_contract.valid, true);
  assert.equal(shadowedApply.receipts[0].outcome, 'failed');
  assert.equal(shadowedApply.receipts[0].rollback_hint.automatic, false);
  assert.match(
    shadowedApply.receipts[0].checks.find((item) => item.id === 'yam_effective_identity')?.note || '',
    /first yam on PATH is shadowed/
  );
  assert.match(shadowedApply.next_action, /automatic_yam_rollback_identity failed: first yam on PATH is shadowed/);
  assert.match(shadowedApply.next_action, /Reinstall the exact prior package/);
  assert.equal((await shadowedFixture.run(shadowedFixture.shadowYam, ['version'])).stdout.trim(), '2.5.0');
  assert.equal(
    shadowedFixture.commands.some((item) => item.command === shadowedFixture.shadowYam && item.args[0] === 'install'),
    false,
    'a shadowed executable must never receive yam install'
  );

  const malformedIdentityFixture = createFixture({ malformedYamManifest: true });
  const malformedIdentityApply = await applyExternalUpdates('2.4.0', {
    component: 'yam'
  }, malformedIdentityFixture.dependencies());
  assert.equal(malformedIdentityApply.success, false);
  assert.equal(malformedIdentityApply.receipts[0].rollback_hint.automatic, false);
  assert.match(
    malformedIdentityApply.receipts[0].checks.find((item) => item.id === 'yam_effective_identity')?.note || '',
    /package manifest is missing or malformed/
  );
  assert.match(malformedIdentityApply.next_action, /automatic_yam_rollback_identity failed: yam-flow package manifest is missing or malformed/);
  assert.match(malformedIdentityApply.next_action, /Reinstall the exact prior package/);

  for (const scenario of [
    ['command_failure', /command failed/],
    ['malformed', /invalid JSON/],
    ['wrong_schema', /unexpected schema/],
    ['not_ok', /reported ok=false/]
  ]) {
    const [doctorMode, expectedError] = scenario;
    const doctorFailureFixture = createFixture();
    doctorFailureFixture.doctorMode = doctorMode;
    const doctorFailureApply = await applyExternalUpdates('2.4.0', {
      component: 'yam'
    }, doctorFailureFixture.dependencies());
    const receipt = doctorFailureApply.receipts[0];
    assert.equal(doctorFailureApply.success, false, doctorMode);
    assert.equal(receipt.outcome, 'failed', doctorMode);
    assert.equal(receipt.rollback_hint.automatic, true, doctorMode);
    assert.match(receipt.error, expectedError, doctorMode);
    assert.equal(receipt.checks.find((item) => item.id === 'yam_finalize_doctor')?.status, 'failed', doctorMode);
    assert.equal(receipt.checks.find((item) => item.id === 'automatic_yam_rollback_doctor')?.status, 'passed', doctorMode);
    assert.equal(receipt.rollback_identity.expected_version, '2.4.0', doctorMode);
    assert.ok(
      receipt.checks.findIndex((item) => item.id === 'automatic_yam_rollback_identity')
        < receipt.checks.findIndex((item) => item.id === 'automatic_yam_rollback_skills'),
      `${doctorMode} rollback identity must pass before rollback-side yam commands`
    );
    assert.equal(doctorFailureFixture.installedYam, '2.4.0', doctorMode);
    assert.equal(JSON.stringify(receipt).includes('fixture-secret'), false, `${doctorMode} output must be redacted`);
    assert.equal(
      receipt.checks.every((item) => item.note.length <= 800),
      true,
      `${doctorMode} receipt notes must stay bounded`
    );
    assert.match(doctorFailureApply.next_action, /yam_finalize_doctor failed/, doctorMode);
    assert.match(doctorFailureApply.next_action, expectedError, doctorMode);
  }

  const actionableDoctorFixture = createFixture();
  actionableDoctorFixture.doctorMode = 'actionable_not_ok';
  const actionableDoctorApply = await applyExternalUpdates('2.4.0', {
    component: 'yam'
  }, actionableDoctorFixture.dependencies());
  const actionableDoctorReceipt = actionableDoctorApply.receipts[0];
  assert.equal(actionableDoctorApply.success, false);
  assert.match(actionableDoctorReceipt.error, /issue: global install identity could not be confirmed/);
  assert.match(actionableDoctorReceipt.error, /next: repair PATH, then rerun the read-only Doctor/);
  assert.match(actionableDoctorReceipt.error, /command: YAM_TOKEN=\[redacted\] yam doctor --json/);
  assert.match(actionableDoctorApply.next_action, /repair PATH, then rerun the read-only Doctor/);
  assert.equal(JSON.stringify(actionableDoctorApply).includes('fixture-secret'), false);
  assert.equal(
    actionableDoctorReceipt.checks.find((item) => item.id === 'yam_finalize_doctor')?.note.length <= 800,
    true,
    'actionable Doctor diagnostics must stay bounded'
  );

  const rollbackDoctorFailureFixture = createFixture();
  rollbackDoctorFailureFixture.doctorMode = 'malformed';
  rollbackDoctorFailureFixture.rollbackDoctorMode = 'not_ok';
  const rollbackDoctorFailureApply = await applyExternalUpdates('2.4.0', {
    component: 'yam'
  }, rollbackDoctorFailureFixture.dependencies());
  assert.equal(rollbackDoctorFailureApply.success, false);
  assert.equal(rollbackDoctorFailureApply.receipts[0].outcome, 'failed');
  assert.equal(
    rollbackDoctorFailureApply.receipts[0].checks.find((item) => item.id === 'automatic_yam_rollback_doctor')?.status,
    'failed'
  );
  assert.equal(
    rollbackDoctorFailureApply.receipts[0].rollback_hint.automatic,
    false,
    'rollback must not be claimed when the restored yam doctor contract fails'
  );
  assert.match(rollbackDoctorFailureApply.receipts[0].rollback_hint.guidance, /`yam doctor --json`/);

  const receiptAndRollbackFailureFixture = createFixture();
  receiptAndRollbackFailureFixture.rollbackDoctorMode = 'not_ok';
  const invalidYamReceiptDir = join(receiptAndRollbackFailureFixture.root, 'yam-receipt-path-is-a-file');
  writeFileSync(invalidYamReceiptDir, 'not a directory\n');
  const receiptAndRollbackFailure = await applyExternalUpdates('2.4.0', {
    component: 'yam'
  }, receiptAndRollbackFailureFixture.dependencies({ receiptDir: invalidYamReceiptDir }));
  assert.equal(receiptAndRollbackFailure.success, false);
  assert.equal(receiptAndRollbackFailure.receipts[0].persistence, 'failed');
  assert.equal(receiptAndRollbackFailure.receipts[0].rollback_hint.automatic, false);
  assert.match(receiptAndRollbackFailure.next_action, /automatic_yam_rollback_doctor failed/);
  assert.match(receiptAndRollbackFailure.next_action, /secondary receipt persistence failure/);
  assert.ok(
    receiptAndRollbackFailure.next_action.indexOf('automatic_yam_rollback_doctor failed')
      < receiptAndRollbackFailure.next_action.indexOf('secondary receipt persistence failure'),
    'rollback failure must remain the primary next action when receipt persistence also fails'
  );

  const cli = join(process.cwd(), 'dist', 'bin', 'yam.js');
  const help = execFileSync(process.execPath, [cli, 'update', '--help'], { encoding: 'utf8' });
  assert.match(help, /yam update check \[--json\]/);
  assert.match(help, /manual component|explicit component|requires an explicit component/i);
  assert.throws(
    () => execFileSync(process.execPath, [cli, 'update', 'apply', '--all', '--component', 'yam', '--json'], {
      encoding: 'utf8',
      stdio: 'pipe'
    }),
    (error) => error.status === 1 && /choose exactly one/.test(String(error.stderr))
  );

  console.log('external update smoke: ok');
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}

async function checkDefaultCommandRunner() {
  const originalSpawn = childProcess.spawn;
  const originalTimeout = globalThis.setTimeout;
  try {
    for (const scenario of ['real_slow', 'real_timeout_zero', 'real_hard_timeout', 'timeout_zero', 'error_zero', 'signal_zero', 'missing', 'throw', 'stdout_limit', 'stderr_limit', 'hard_timeout', 'unsupported_scope']) {
      const fixture = createFixture();
      const deps = fixture.dependencies();
      delete deps.run;
      let metadataCompleted = false, pluginClosed = false;
      let metadataBeforePlugin = false, realStatus;
      const kills = [], realPids = [], pluginQueries = [];
      const fetchJson = deps.fetchJson;
      deps.fetchJson = async (url) => {
        if (url.endsWith('/latest')) {
          await new Promise((resolve) => originalTimeout(resolve, 10));
          metadataCompleted = true;
          metadataBeforePlugin = !pluginClosed;
        }
        return fetchJson(url);
      };
      globalThis.setTimeout = (callback, delay, ...args) => originalTimeout(callback,
        scenario.startsWith('real_') && scenario !== 'real_slow' && delay === 30000 ? 1000
          : scenario.startsWith('real_') && delay === 3000 ? 100
            : scenario !== 'real_slow' && (delay === 30000 || delay === 3000) ? 20 : delay, ...args);
      childProcess.spawn = (command, args, options) => {
        assert.equal(options.shell, false);
        assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
        assert.equal(options.detached, process.platform !== 'win32');
        const target = command === 'codex' && args[0] === 'plugin' && args[1] === 'list';
        if (target) {
          pluginQueries.push([...args]);
          assert.deepEqual(args, ['plugin', 'list', '--json', '--marketplace', 'gptaku-plugins']);
        }
        if (target && scenario === 'throw') throw new Error('fixture spawn failed; token=fixture-secret');
        if (target && scenario.startsWith('real_')) {
          const output = JSON.stringify({ installed: [{ pluginId: 'insane-search@gptaku-plugins', version: '0.8.2' }] });
          const program = scenario === 'real_slow' ? `setTimeout(() => process.stdout.write(${JSON.stringify(output)}), 80)`
            : `process.on('SIGTERM', () => { ${scenario === 'real_timeout_zero' ? 'process.exit(0);' : ''} }); process.stdout.write(${JSON.stringify(output)}); setInterval(() => {}, 1000);`;
          const child = originalSpawn(process.execPath, ['-e', program], options);
          realPids.push(child.pid);
          child.once('close', (status) => { pluginClosed = true; realStatus = status; });
          return child;
        }
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        let closed = false;
        const close = (status, signal = null) => {
          if (closed) return;
          closed = true;
          child.stdout.end(); child.stderr.end();
          if (target) pluginClosed = true;
          child.emit('close', status, signal);
        };
        child.kill = (signal) => {
          assert.equal(target, true, 'only the failing fixture command should be terminated');
          kills.push(signal);
          if (scenario !== 'hard_timeout' || signal === 'SIGKILL') originalTimeout(() => close(0, signal === 'SIGKILL' ? signal : null), 5);
          return true;
        };
        queueMicrotask(async () => {
          if (!target) {
            const result = await fixture.run(command, args);
            child.stdout.write(result.stdout); child.stderr.write(result.stderr);
            close(result.status);
          } else if (scenario === 'error_zero' || scenario === 'missing') {
            const error = new Error(scenario === 'missing' ? 'fixture ENOENT' : 'fixture timed out; token=fixture-secret');
            error.code = scenario === 'missing' ? 'ENOENT' : 'ETIMEDOUT';
            child.emit('error', error);
            close(scenario === 'missing' ? -2 : 0);
          } else if (scenario === 'signal_zero') close(0, 'SIGTERM');
          else if (scenario.endsWith('_limit')) child[scenario === 'stdout_limit' ? 'stdout' : 'stderr'].write(Buffer.alloc(8 * 1024 * 1024 + 1, 65));
          else if (scenario === 'unsupported_scope') {
            child.stderr.write('unsupported option --marketplace; token=fixture-secret'); close(1);
          }
          // Timeout fixtures deliberately stay open until the runner terminates and observes close.
        });
        return child;
      };
      syncBuiltinESMExports();
      const result = await checkExternalUpdates('2.4.0', deps);
      const plugin = result.components.find((item) => item.component === 'insane-search');
      assert.deepEqual(pluginQueries, [['plugin', 'list', '--json', '--marketplace', 'gptaku-plugins']], 'never fall back to a broad plugin inventory');
      assert.equal(metadataCompleted, true, scenario);
      assert.equal(result.components[0].status, 'update_available', scenario);
      assert.equal(result.components[1].status, 'update_available', scenario);
      for (const pid of realPids) assert.throws(() => process.kill(pid, 0), (error) => error.code === 'ESRCH');
      if (scenario === 'real_slow') {
        assert.equal(result.success, true);
        assert.equal(metadataBeforePlugin, true, 'metadata timer must progress while the real child runs');
        assert.equal(pluginClosed, true, 'success waits for child/streams close');
      } else {
        assert.equal(result.success, false, scenario);
        assert.equal(plugin.status, 'check_failed', scenario);
        assert.match(plugin.error, /codex plugin list failed/, scenario);
        assert.equal(plugin.error.includes('fixture-secret'), false, 'failure output must stay redacted');
        if (scenario.includes('timeout')) assert.match(plugin.error, /timed out/);
        if (scenario === 'real_timeout_zero' && process.platform !== 'win32') assert.equal(realStatus, 0, 'actual graceful zero exit after timeout must still fail');
        if (scenario === 'real_hard_timeout' && process.platform !== 'win32') assert.match(plugin.error, /SIGKILL/);
        if (scenario.endsWith('_limit')) assert.match(plugin.error, /8 MiB limit/);
        if (scenario === 'signal_zero') assert.match(plugin.error, /SIGTERM/);
        if (scenario === 'missing') assert.match(plugin.error, /ENOENT/);
        if (scenario === 'hard_timeout') assert.deepEqual(kills, ['SIGTERM', 'SIGKILL']);
        if (scenario === 'timeout_zero' || scenario.endsWith('_limit')) assert.deepEqual(kills, ['SIGTERM']);
        if (scenario !== 'throw') assert.equal(pluginClosed, true, 'failure must wait for observed close');
      }
    }
    console.log('external command runner smoke: ok (12 bounded cases; three real children)');
  } finally {
    childProcess.spawn = originalSpawn;
    globalThis.setTimeout = originalTimeout;
    syncBuiltinESMExports();
  }
}

async function checkUpdateHistory() {
  const fixture = createFixture();
  let clock = Date.parse('2026-07-27T02:00:00.000Z');
  const deps = { ...fixture.dependencies(), now: () => new Date(clock++) };
  const receiptDir = deps.paths.receiptDir;
  const empty = await readExternalUpdateHistory('2.4.0', deps);
  assert.equal(empty.receipt_status, 'missing');
  assert.equal(empty.truth_status, 'verified');
  assert.ok(empty.components.every((item) => item.latest_attempt === null && item.last_confirmed_install === null));
  assert.deepEqual(empty.components.map((item) => item.observed_version), ['2.4.0', '0.4.11', '0.8.2']);
  assert.equal(existsSync(receiptDir), false, 'history must not create the receipt directory');
  assert.equal(fixture.fetches.length, 0);

  const selection = { component: 'scrapling' };
  const updated = await applyExternalUpdates('2.4.0', selection, deps);
  assert.equal(updated.success, true);
  const recheck = await applyExternalUpdates('2.4.0', selection, deps);
  assert.equal(recheck.receipts[0].outcome, 'up_to_date');
  const beforeFailure = await readExternalUpdateHistory('2.4.0', deps);
  const current = beforeFailure.components.find((item) => item.component === 'scrapling');
  assert.equal(current.latest_attempt.outcome, 'up_to_date');
  assert.equal(current.last_confirmed_install.installed_version, '0.4.12');
  assert.equal(current.rollback_target, updated.receipts[0].rollback_hint.previous_target);

  const failed = await applyExternalUpdates('2.4.0', selection, {
    ...deps, fetchJson: async () => { throw new Error('upstream unavailable'); }
  });
  assert.equal(failed.receipts[0].outcome, 'failed');
  const malformed = join(receiptDir, '20260727t030000000z-scrapling-bbbbbbbb.json');
  writeFileSync(malformed, '{bad JSON');
  symlinkSync(updated.receipts[0].receipt_path, join(receiptDir, '20260727t030000001z-scrapling-cccccccc.json'));
  writeFileSync(join(receiptDir, '20260727t030000002z-scrapling-dddddddd.json.tmp'), '{temporary');
  const files = readdirSync(receiptDir);
  const commandCount = fixture.commands.length;
  const fetchCount = fixture.fetches.length;
  fixture.installedInsane = '';
  const afterFailure = await readExternalUpdateHistory('2.4.0', deps);
  const result = afterFailure.components.find((item) => item.component === 'scrapling');
  assert.equal(afterFailure.schema, 'yam.external-update-history.v1');
  assert.equal(afterFailure.truth_status, 'partial');
  assert.equal(afterFailure.skipped_receipts, 2);
  assert.equal(afterFailure.components.find((item) => item.component === 'insane-search').observation_status, 'not_installed');
  assert.equal(result.latest_attempt.outcome, 'failed');
  assert.equal(result.observed_version, '0.4.12');
  assert.deepEqual(result.last_confirmed_install, current.last_confirmed_install);
  assert.equal(result.rollback_target, current.rollback_target);
  assert.deepEqual(readdirSync(receiptDir), files);
  assert.equal(fixture.fetches.length, fetchCount, 'history must not query update sources');
  assert.deepEqual(fixture.commands.slice(commandCount).map((item) => item.args.join(' ')).sort(), [
    '--version', 'plugin list --json --marketplace gptaku-plugins'
  ]);

  const unavailable = await readExternalUpdateHistory('2.4.0', {
    ...deps, paths: { ...deps.paths, receiptDir: malformed }, run: async () => fail()
  });
  assert.equal(unavailable.receipt_status, 'unavailable');
  assert.equal(unavailable.truth_status, 'partial');
  assert.equal(unavailable.components.find((item) => item.component === 'scrapling').observation_status, 'unavailable');
}

function createFixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'yam-external-updates-'));
  roots.push(root);
  const home = join(root, 'home');
  const scraplingRoot = join(home, '.local', 'share', 'scrapling');
  const scraplingBin = join(home, '.homebrew', 'bin', 'scrapling');
  const stateDir = join(root, 'state');
  const receiptDir = join(stateDir, 'receipts');
  const marketplaceRoot = join(home, '.codex', '.tmp', 'marketplaces', 'gptaku-plugins');
  const npmPrefix = join(home, '.nvm', 'versions', 'node', 'v24.15.0');
  const npmGlobalRoot = join(npmPrefix, 'lib', 'node_modules');
  const yamPackageRoot = join(npmGlobalRoot, 'yam-flow');
  const escapedYamPackageRoot = join(root, 'outside-yam-flow-package');
  const yamEntrypoint = join(yamPackageRoot, 'dist', 'bin', 'yam.js');
  const yamBin = join(npmPrefix, 'bin', 'yam');
  const yamIntermediateLink = join(npmPrefix, 'libexec', 'yam-current');
  const shadowYam = options.shadowYam ? join(root, 'shadow-bin', 'yam') : '';
  const scraplingVersion = options.scraplingVersion || '0.4.11';
  const insaneLatest = options.insaneLatest || '0.9.0';
  const oldEnvironment = join(scraplingRoot, scraplingVersion);
  const oldExecutable = join(oldEnvironment, 'bin', 'scrapling');
  mkdirSync(dirname(oldExecutable), { recursive: true });
  mkdirSync(dirname(scraplingBin), { recursive: true });
  mkdirSync(marketplaceRoot, { recursive: true });
  const marketplaceManifest = join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json');
  const pluginSource = 'https://github.com/fivetaku/insane-search.git';
  const catalog = { name: 'gptaku-plugins', plugins: [
    { name: 'insane-search', source: { source: 'url', url: pluginSource, ref: `v${insaneLatest}` } }
  ] };
  const catalogBytes = `${JSON.stringify(catalog)}\n`;
  mkdirSync(dirname(marketplaceManifest), { recursive: true });
  writeFileSync(marketplaceManifest, catalogBytes);
  writeFileSync(oldExecutable, '#!/bin/sh\n');
  writeFileSync(join(oldEnvironment, '.yam-scrapling-install.json'), `${JSON.stringify({
    schema: 'yam.scrapling-install.v1',
    version: scraplingVersion,
    created_at: '2026-07-27T01:00:00.000Z',
    executable: oldExecutable
  }, null, 2)}\n`);
  symlinkSync(oldExecutable, scraplingBin);

  if (options.yamPackageRootEscape) {
    mkdirSync(npmGlobalRoot, { recursive: true });
    mkdirSync(escapedYamPackageRoot, { recursive: true });
    symlinkSync(escapedYamPackageRoot, yamPackageRoot);
  }

  const writeYamInstall = (version) => {
    mkdirSync(dirname(yamEntrypoint), { recursive: true });
    writeFileSync(yamEntrypoint, '#!/usr/bin/env node\n');
    writeFileSync(
      join(yamPackageRoot, 'package.json'),
      options.malformedYamManifest
        ? '{not-json\n'
        : `${JSON.stringify({
            name: 'yam-flow',
            version,
            bin: { yam: 'dist/bin/yam.js' }
          }, null, 2)}\n`
    );
  };
  writeYamInstall(options.installedYam || '2.4.0');
  mkdirSync(dirname(yamBin), { recursive: true });
  if (options.yamSymlinkChain) {
    mkdirSync(dirname(yamIntermediateLink), { recursive: true });
    symlinkSync(yamEntrypoint, yamIntermediateLink);
    symlinkSync(yamIntermediateLink, yamBin);
  } else {
    symlinkSync(yamEntrypoint, yamBin);
  }
  if (shadowYam) {
    mkdirSync(dirname(shadowYam), { recursive: true });
    writeFileSync(shadowYam, '#!/usr/bin/env node\n');
  }

  const fixture = {
    root,
    home,
    scraplingRoot,
    scraplingBin,
    stateDir,
    receiptDir,
    marketplaceRoot,
    marketplaceManifest,
    npmGlobalRoot,
    yamPackageRoot,
    yamEntrypoint,
    yamBin,
    shadowYam,
    firstYamOnPath: shadowYam || yamBin,
    oldEnvironment,
    commands: [],
    fetches: [],
    installedInsane: '0.8.2',
    addFails: false,
    venvFails: false,
    browserHelpFails: false,
    browserSmokeFails: false,
    httpWrongContent: false,
    browserWrongContent: false,
    linkedVersionFails: false,
    marketplaceUpgraded: false,
    marketplaceRevisionAfterUpgrade: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    marketplaceRevisionAfterAdd: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    dirtyMarketplace: false,
    marketplaceStatus: '',
    pluginRevisionAfterUpgrade: '2'.repeat(40),
    pluginRevisionAfterAdd: '2'.repeat(40),
    codexCatalogRef: `v${insaneLatest}`,
    pluginAdded: false,
    pluginListFailsAfterUpgrade: false,
    marketplaceSource: 'https://github.com/fivetaku/gptaku_plugins.git',
    scraplingLatest: options.scraplingLatest || '0.4.12',
    insaneLatest,
    yamLatest: options.yamLatest || '2.5.0',
    installedYam: options.installedYam || '2.4.0',
    doctorMode: 'ok',
    rollbackDoctorMode: 'ok',
    dependencies(pathOverrides = {}) {
      return {
        homeDir: home,
        now: () => new Date('2026-07-27T02:00:00.000Z'),
        env: {
          PATH: `${shadowYam ? dirname(shadowYam) : dirname(yamBin)}:${process.env.PATH || ''}`,
          YAM_SCRAPLING_PYTHON: 'python3',
          NPM_CONFIG_REGISTRY: 'https://registry.example.invalid/',
          PIP_INDEX_URL: 'https://pypi.example.invalid/simple',
          PIP_EXTRA_INDEX_URL: 'https://extra.example.invalid/simple'
        },
        paths: {
          stateDir,
          receiptDir,
          lockFile: join(stateDir, 'external-update.lock'),
          scraplingRoot,
          scraplingBin,
          ...pathOverrides
        },
        fetchJson: async (url) => {
          fixture.fetches.push(url);
          if (url.includes('registry.npmjs.org')) return {
            name: 'yam-flow',
            version: fixture.yamLatest,
            gitHead: 'cccccccccccccccccccccccccccccccccccccccc',
            dist: { integrity: 'sha512-Zml4dHVyZS1pbnRlZ3JpdHk=', tarball: `https://registry.npmjs.org/yam-flow/-/yam-flow-${fixture.yamLatest}.tgz` }
          };
          if (url.includes('pypi.org')) return {
            info: { version: fixture.scraplingLatest },
            urls: [{
              filename: `scrapling-${fixture.scraplingLatest}.tar.gz`,
              packagetype: 'sdist',
              digests: { sha256: 'd'.repeat(64) }
            }]
          };
          if (url.endsWith('/.agents/plugins/marketplace.json')) return catalog;
          if (url.endsWith('/.claude-plugin/plugin.json')) return { name: 'insane-search', version: fixture.insaneLatest };
          throw new Error(`unexpected fixture URL: ${url}`);
        },
        probeArtifact: async (url) => {
          assert.equal(url, `https://registry.npmjs.org/yam-flow/-/yam-flow-${fixture.yamLatest}.tgz`);
          return 200;
        },
        run: async (command, args) => fixture.run(command, args)
      };
    },
    async run(command, args) {
      fixture.commands.push({ command, args: [...args] });
      if (command === 'git' && args[0] === 'ls-remote') {
        if (args[1] === 'https://github.com/fivetaku/gptaku_plugins.git') {
          return ok('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\tHEAD\n');
        }
        assert.equal(args[2], pluginSource);
        const tag = `refs/tags/v${fixture.insaneLatest}`;
        assert.deepEqual(args.slice(3), [tag, `${tag}^{}`, `refs/heads/v${fixture.insaneLatest}`]);
        return ok(`${'1'.repeat(40)}\t${tag}\n${fixture.pluginAdded ? fixture.pluginRevisionAfterAdd : fixture.marketplaceUpgraded ? fixture.pluginRevisionAfterUpgrade : '2'.repeat(40)}\t${tag}^{}\n`);
      }
      if (command === 'git' && args[0] === '-C') {
        if (args[2] === 'rev-parse') {
          return ok(`${fixture.pluginAdded
            ? fixture.marketplaceRevisionAfterAdd
            : fixture.marketplaceUpgraded
              ? fixture.marketplaceRevisionAfterUpgrade
              : 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'}\n`);
        }
        if (args[2] === 'status') {
          return ok(fixture.dirtyMarketplace ? ' M .agents/plugins/marketplace.json\n' : fixture.marketplaceStatus);
        }
        if (args[2] === 'ls-files') return ok('.agents/plugins/marketplace.json\n');
        if (args[2] === 'show') return ok(catalogBytes);
        return fail(`unexpected fixture git command: ${args.join(' ')}\n`);
      }
      if (command === 'codex' && args.join(' ') === 'plugin marketplace list --json') {
        return ok(JSON.stringify({
          marketplaces: [{
            name: 'gptaku-plugins',
            root: marketplaceRoot,
            marketplaceSource: {
              sourceType: 'git',
              source: fixture.marketplaceSource
            }
          }]
        }));
      }
      if (command === 'codex' && ['plugin list --json --marketplace gptaku-plugins',
        'plugin list --json --marketplace gptaku-plugins --available'].includes(args.join(' '))) {
        if (fixture.pluginListFailsAfterUpgrade && fixture.marketplaceUpgraded) {
          return fail('plugin state unavailable\n');
        }
        const entry = {
          pluginId: 'insane-search@gptaku-plugins',
          version: fixture.installedInsane,
          source: { source: 'git', url: pluginSource, ref: fixture.codexCatalogRef }
        };
        return ok(JSON.stringify({
          installed: fixture.installedInsane ? [entry] : [],
          ...(args.includes('--available') ? { available: fixture.installedInsane ? [] : [entry] } : {})
        }));
      }
      if (command === 'codex' && args.join(' ') === 'plugin marketplace upgrade gptaku-plugins --json') {
        fixture.marketplaceUpgraded = true;
        return ok('{"upgraded":true}\n');
      }
      if (command === 'codex' && args.join(' ') === 'plugin add insane-search@gptaku-plugins --json') {
        if (fixture.addFails) return fail('already installed; token=fixture-secret; no safe in-place update\n');
        fixture.pluginAdded = true;
        fixture.installedInsane = fixture.insaneLatest;
        return ok('{"installed":true}\n');
      }
      if (command === 'npm' && args[0] === 'install' && args[1] === '-g') {
        fixture.installedYam = String(args[2] || '').split('@').at(-1) || fixture.installedYam;
        writeYamInstall(fixture.installedYam);
        return ok('installed\n');
      }
      if (command === 'npm' && args.join(' ') === 'root -g') {
        return ok(`${npmGlobalRoot}\n`);
      }
      if (command === 'which' && args[0] === 'yam') {
        return ok(`${fixture.firstYamOnPath}\n`);
      }
      if (command === shadowYam && args[0] === 'version') return ok(`${fixture.yamLatest}\n`);
      if (command === fixture.firstYamOnPath && args.join(' ') === 'doctor --json') {
        const mode = fixture.installedYam === fixture.yamLatest
          ? fixture.doctorMode
          : fixture.rollbackDoctorMode;
        return doctorResult(mode);
      }
      if (command === fixture.firstYamOnPath && args[0] === 'version') return ok(`${fixture.installedYam}\n`);
      if (command === fixture.firstYamOnPath) return ok('ok\n');
      if (command === 'python3' && args[0] === '-m' && args[1] === 'venv') {
        const candidate = args[2];
        mkdirSync(join(candidate, 'bin'), { recursive: true });
        writeFileSync(join(candidate, 'bin', 'python'), '#!/bin/sh\n');
        writeFileSync(join(candidate, 'bin', 'scrapling'), '#!/bin/sh\n');
        if (fixture.venvFails) return fail('venv creation failed after partial output\n');
        return ok('venv created\n');
      }
      if (command.endsWith('/bin/python') && args[0] === '-m' && args[1] === 'pip') {
        return ok('pip ok\n');
      }
      if (command === fixture.scraplingBin || command.endsWith('/bin/scrapling')) {
        if (args[0] === '--version') {
          let target = command;
          if (command === fixture.scraplingBin) {
            try {
              target = resolve(dirname(command), readlinkSync(command));
            } catch {
              target = command;
            }
          }
          if (command === fixture.scraplingBin && target !== oldExecutable && fixture.linkedVersionFails) return fail('linked version unavailable\n');
          const version = basename(dirname(dirname(target))).match(/^(\d+(?:\.\d+){1,3})(?:-yam-|$)/)?.[1] || scraplingVersion;
          return ok(`Scrapling, version ${version}\n`);
        }
        if (args[0] === 'install') return ok('browsers installed\n');
        if (args[0] === 'extract') {
          const modern = Number(fixture.scraplingLatest.split('.')[0]) > 0 || Number(fixture.scraplingLatest.split('.')[1]) >= 5;
          const browserCommand = modern ? 'fetch' : 'stealthy-fetch';
          if (!['get', browserCommand].includes(args[1])) return fail(`No such command: ${args[1]}\n`);
          if (args[2] === '--help') return fixture.browserHelpFails ? fail('browser command unavailable\n') : ok(`Usage: extract ${browserCommand} [OPTIONS] URL OUTPUT_FILE\n`);
          if (args[1] === browserCommand && fixture.browserSmokeFails) return fail('browser extraction failed\n');
          assert.equal(args[args.indexOf('--css-selector') + 1], 'title', 'smoke must extract the document title, not depend on a heading in the page body');
          const output = args[3];
          mkdirSync(dirname(output), { recursive: true });
          const wrongContent = args[1] === 'get' ? fixture.httpWrongContent : fixture.browserWrongContent;
          writeFileSync(output, wrongContent ? '' : 'Example Domain\n');
          return ok('fetched\n');
        }
      }
      return fail(`unexpected fixture command: ${command} ${args.join(' ')}\n`);
    }
  };
  return fixture;
}

function ok(stdout = '') {
  return { ok: true, status: 0, stdout, stderr: '' };
}

function fail(stderr = '') {
  return { ok: false, status: 1, stdout: '', stderr };
}

function doctorResult(mode) {
  if (mode === 'command_failure') {
    return fail(`doctor failed; token=fixture-secret; ${'x'.repeat(1200)}\n`);
  }
  if (mode === 'malformed') {
    return ok(`token=fixture-secret\n{not-json${'x'.repeat(1200)}\n`);
  }
  if (mode === 'wrong_schema') {
    return ok(JSON.stringify({ schema: 'yam.doctor.v0', ok: true, token: 'fixture-secret' }));
  }
  if (mode === 'not_ok') {
    return ok(JSON.stringify({ schema: 'yam.doctor.v1', ok: false, token: 'fixture-secret' }));
  }
  if (mode === 'actionable_not_ok') {
    return ok(JSON.stringify({
      schema: 'yam.doctor.v1',
      ok: false,
      issues: ['global install identity could not be confirmed; token=fixture-secret'],
      nextActions: ['repair PATH, then rerun the read-only Doctor'],
      nextActionDetails: [{
        reason: 'global install identity could not be confirmed; token=fixture-secret',
        next_action: 'repair PATH, then rerun the read-only Doctor',
        command: 'YAM_TOKEN=fixture-secret yam doctor --json'
      }]
    }));
  }
  return ok(JSON.stringify({ schema: 'yam.doctor.v1', ok: true }));
}

function readFile(file) {
  return readFileSync(file, 'utf8');
}
