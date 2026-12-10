import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildStrictGateResult, verifyStrictGateResult } from './gate-result.js';

export const EXTERNAL_UPDATE_COMPONENTS = ['yam', 'scrapling', 'insane-search'] as const;
export type ExternalUpdateComponent = typeof EXTERNAL_UPDATE_COMPONENTS[number];

type JsonRecord = Record<string, any>;

export interface ExternalCommandResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface ExternalCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
}

export interface ExternalUpdatePaths {
  stateDir: string;
  receiptDir: string;
  lockFile: string;
  scraplingRoot: string;
  scraplingBin: string;
}

export interface ExternalUpdateDependencies {
  run?: (command: string, args: string[], options?: ExternalCommandOptions) => Promise<ExternalCommandResult> | ExternalCommandResult;
  fetchJson?: (url: string) => Promise<any>;
  probeArtifact?: (url: string) => Promise<number>;
  now?: () => Date;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  paths?: Partial<ExternalUpdatePaths>;
  removeCandidate?: (candidate: string, root: string) => Promise<void>;
}

export interface ExternalComponentCheck {
  component: ExternalUpdateComponent;
  installed_version: string;
  latest_version: string;
  update_available: boolean;
  status: 'up_to_date' | 'update_available' | 'not_installed' | 'pending_distribution' | 'check_failed';
  source: string;
  source_revision?: {
    local: string;
    remote: string;
    drift: boolean;
    note: string;
  };
  source_receipt?: {
    canonical_url: string;
    retrieved_at: string;
    access_path: string;
    version: string;
    revision: string;
    integrity: string[];
  };
  executable?: string;
  error?: string;
}

export interface ExternalComponentReceipt {
  schema: 'yam.external-update-receipt.v1';
  generated_at: string;
  component: ExternalUpdateComponent;
  outcome: 'up_to_date' | 'updated' | 'failed' | 'manual_plugin_update_required';
  previous_version: string;
  requested_version: string;
  installed_version: string;
  source: string;
  source_revision: JsonRecord | null;
  source_receipt: JsonRecord | null;
  checks: Array<{
    id: string;
    status: 'passed' | 'failed' | 'skipped';
    note: string;
  }>;
  rollback_hint: {
    automatic: boolean;
    previous_target: string;
    guidance: string;
  };
  side_effects: string[];
  error: string;
  truth_status: 'verified' | 'partial' | 'blocked';
  persistence?: 'written' | 'failed';
  receipt_path?: string;
  receipt_error?: string;
  install_identity?: YamInstallIdentity;
  rollback_identity?: YamInstallIdentity;
}

export interface YamInstallIdentity {
  expected_version: string;
  observed_version: string;
  first_on_path: string;
  canonical_executable: string;
  npm_global_root: string;
  canonical_npm_global_root: string;
  package_root: string;
  package_manifest: string;
  package_entrypoint: string;
  canonical_entrypoint: string;
}

interface ResolvedDependencies {
  run: NonNullable<ExternalUpdateDependencies['run']>;
  fetchJson: NonNullable<ExternalUpdateDependencies['fetchJson']>;
  probeArtifact: NonNullable<ExternalUpdateDependencies['probeArtifact']>;
  now: NonNullable<ExternalUpdateDependencies['now']>;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  paths: ExternalUpdatePaths;
  removeCandidate: NonNullable<ExternalUpdateDependencies['removeCandidate']>;
}

interface ReceiptWriteResult {
  path: string;
  error: string;
}

interface YamIdentityValidation {
  passed: boolean;
  error: string;
  check: ExternalComponentReceipt['checks'][number];
  identity?: YamInstallIdentity;
}

interface YamRollbackResult {
  ok: boolean;
  identity?: YamInstallIdentity;
}

const YAM_REGISTRY_URL = 'https://registry.npmjs.org/yam-flow/latest';
const NPM_REGISTRY = 'https://registry.npmjs.org/';
const SCRAPLING_PYPI_URL = 'https://pypi.org/pypi/scrapling/json';
const SCRAPLING_PYPI_INDEX = 'https://pypi.org/simple';
const INSANE_MARKETPLACE = 'gptaku-plugins';
const INSANE_PLUGIN_NAME = 'insane-search';
const INSANE_PLUGIN_ID = `${INSANE_PLUGIN_NAME}@${INSANE_MARKETPLACE}`;
const INSANE_MARKETPLACE_SOURCE = 'https://github.com/fivetaku/gptaku_plugins.git';
const INSANE_CATALOG_ROOT = 'https://raw.githubusercontent.com/fivetaku/gptaku_plugins';
const INSANE_CATALOG_PATH = '.agents/plugins/marketplace.json';
const INSANE_PLUGIN_SOURCE = 'https://github.com/fivetaku/insane-search.git';
const INSANE_PLUGIN_ROOT = 'https://raw.githubusercontent.com/fivetaku/insane-search';
const INSANE_PLUGIN_MANIFEST = '.claude-plugin/plugin.json';
const CODEX_MARKETPLACE_MARKER = '.codex-marketplace-install.json';
const UPDATE_ORDER: ExternalUpdateComponent[] = ['scrapling', 'insane-search', 'yam'];

export async function checkExternalUpdates(
  currentYamVersion: string,
  dependencies: ExternalUpdateDependencies = {}
) {
  const deps = await resolveDependencies(dependencies);
  const checks = await Promise.all([
    checkYam(currentYamVersion, deps),
    checkScrapling(deps),
    checkInsaneSearch(deps)
  ]);
  const failed = checks.filter((item) => item.status === 'check_failed' || item.status === 'pending_distribution');
  return {
    schema: 'yam.external-update-check.v1',
    generated_at: deps.now().toISOString(),
    mutation_authorized: false,
    components: checks,
    update_available: checks.some((item) => item.update_available),
    success: failed.length === 0,
    truth_status: failed.length ? 'partial' : 'verified',
    next_action: failed.length
      ? 'resolve the failed read-only checks before applying updates'
      : checks.some((item) => item.update_available)
        ? 'review the component versions, then explicitly run `yam update apply --component <name>` or `yam update apply --all`'
        : 'no update action is needed'
  };
}

type HistoryAttempt = Pick<ExternalComponentReceipt, 'generated_at' | 'outcome' | 'installed_version'> & {
  receipt_file: string;
};

type VersionObservation = {
  observed_version: string | null;
  observation_status: 'observed' | 'not_installed' | 'unavailable';
};

export async function readExternalUpdateHistory(
  currentYamVersion: string,
  dependencies: ExternalUpdateDependencies = {}
) {
  const deps = await resolveDependencies(dependencies);
  const [history, scrapling, insaneSearch] = await Promise.all([
    readUpdateReceipts(deps.paths.receiptDir),
    observeVersion(async () => {
      const result = await deps.run(deps.paths.scraplingBin, ['--version'], { env: deps.env, timeout: 30000 });
      if (!result.ok) throw new Error('Scrapling version is unavailable');
      return requireStableVersion(extractVersion(result.stdout), 'installed Scrapling version');
    }),
    observeVersion(async () => {
      const result = await deps.run('codex', ['plugin', 'list', '--json', '--marketplace', INSANE_MARKETPLACE], {
        env: deps.env, timeout: 30000
      });
      if (!result.ok) throw new Error('Codex plugin inventory is unavailable');
      return readInstalledInsaneVersion(parseJsonOutput(result.stdout, 'codex plugin list'));
    })
  ]);
  const observations: Record<ExternalUpdateComponent, VersionObservation> = {
    yam: { observed_version: currentYamVersion, observation_status: 'observed' },
    scrapling,
    'insane-search': insaneSearch
  };
  return {
    schema: 'yam.external-update-history.v1',
    generated_at: deps.now().toISOString(),
    receipt_status: history.status,
    skipped_receipts: history.skipped,
    components: EXTERNAL_UPDATE_COMPONENTS.map((component) => ({
      component,
      ...observations[component],
      latest_attempt: history.latest.get(component) ?? null,
      last_confirmed_install: history.installs.get(component)?.attempt ?? null,
      rollback_target: history.installs.get(component)?.rollbackTarget ?? null
    })),
    truth_status: history.status === 'unavailable' || history.skipped > 0 ||
      Object.values(observations).some((item) => item.observation_status === 'unavailable')
      ? 'partial' : 'verified'
  };
}

async function observeVersion(probe: () => Promise<string>): Promise<VersionObservation> {
  try {
    const version = await probe();
    return { observed_version: version || null, observation_status: version ? 'observed' : 'not_installed' };
  } catch {
    return { observed_version: null, observation_status: 'unavailable' };
  }
}

async function readUpdateReceipts(directory: string) {
  const latest = new Map<ExternalUpdateComponent, HistoryAttempt>();
  const installs = new Map<ExternalUpdateComponent, { attempt: HistoryAttempt; rollbackTarget: string | null }>();
  let skipped = 0;
  let files;
  try {
    files = await fsp.readdir(directory, { withFileTypes: true });
  } catch (error) {
    const status = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable';
    return { latest, installs, skipped, status };
  }
  // Receipt names start with UTC timestamps. The suffix breaks ties deterministically.
  files.sort((a, b) => a.name < b.name ? 1 : a.name > b.name ? -1 : 0);
  for (const file of files) {
    const name = /^\d{8}t\d{9}z-(yam|scrapling|insane-search)-[a-f0-9]{8}\.json$/.exec(file.name);
    if (!name) continue;
    const component = name[1] as ExternalUpdateComponent;
    try {
      if (!file.isFile()) throw new Error('not a regular receipt file');
      const receipt = await readHistoryReceipt(path.join(directory, file.name));
      if (receipt?.schema !== 'yam.external-update-receipt.v1' || receipt.component !== component
        || typeof receipt.generated_at !== 'string' || receipt.persistence === 'failed'
        || new Date(receipt.generated_at).toISOString() !== receipt.generated_at
        || !['updated', 'up_to_date', 'failed', 'manual_plugin_update_required'].includes(receipt.outcome)) {
        throw new Error('invalid receipt');
      }
      const installedVersion = receipt.installed_version === '' ? '' :
        requireStableVersion(receipt.installed_version, 'receipt installed version');
      if (receipt.outcome === 'updated' && (receipt.truth_status !== 'verified' || !installedVersion
        || installedVersion !== receipt.requested_version)) {
        throw new Error('update receipt does not confirm the installed version');
      }
      const attempt: HistoryAttempt = {
        generated_at: receipt.generated_at,
        outcome: receipt.outcome,
        installed_version: installedVersion,
        receipt_file: file.name
      };
      if (receipt.generated_at > (latest.get(component)?.generated_at ?? '')) latest.set(component, attempt);
      if (receipt.outcome === 'updated' && receipt.generated_at > (installs.get(component)?.attempt.generated_at ?? '')) {
        const target = receipt.rollback_hint?.previous_target;
        const rollbackTarget = typeof target === 'string' && target && !/[\u0000-\u001f\u007f-\u009f]/u.test(target)
          ? redactSensitiveText(target) : null;
        installs.set(component, { attempt, rollbackTarget });
      }
    } catch {
      skipped += 1;
    }
  }
  return { latest, installs, skipped, status: 'read' as const };
}

async function readHistoryReceipt(file: string): Promise<ExternalComponentReceipt> {
  const handle = await fsp.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('invalid receipt file');
    const buffer = Buffer.alloc(stat.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total !== stat.size) throw new Error('receipt size changed while reading');
    return JSON.parse(buffer.subarray(0, total).toString('utf8'));
  } finally {
    await handle.close();
  }
}

export async function applyExternalUpdates(
  currentYamVersion: string,
  selection: { component?: ExternalUpdateComponent; all?: boolean },
  dependencies: ExternalUpdateDependencies = {}
) {
  const deps = await resolveDependencies(dependencies);
  const components = selection.all
    ? UPDATE_ORDER
    : selection.component && EXTERNAL_UPDATE_COMPONENTS.includes(selection.component)
      ? [selection.component]
      : [];
  if (components.length === 0) {
    throw new Error('choose exactly one of --component yam|scrapling|insane-search or --all');
  }

  let lockHandle: fsp.FileHandle | null = null;
  let lockReleased = false;
  const receipts: ExternalComponentReceipt[] = [];
  try {
    lockHandle = await acquireApplyLock(deps);
  } catch (error) {
    const lockError = boundedNote(errorMessage(error));
    const nextAction = `confirm no updater is running, inspect the existing lock, then remove it manually only if stale: ${deps.paths.lockFile}`;
    const gateResult = buildStrictGateResult({
      gate_id: 'external-update-apply',
      boundary: 'update',
      checks: [{
        id: 'update-lock-acquisition',
        status: 'failed',
        note: lockError,
        required: true
      }],
      blockers: [`update_lock_not_acquired: ${lockError}`],
      evidence: [`requested-components:${components.join(',')}`, `lock-path:${deps.paths.lockFile}`],
      next_action: nextAction
    });
    const gateContract = verifyStrictGateResult(gateResult);
    return {
      schema: 'yam.external-update-apply.v1',
      generated_at: deps.now().toISOString(),
      mutation_authorized: true,
      requested_components: components,
      applied_components: [],
      receipts: [],
      stopped_early: true,
      lock: {
        path: deps.paths.lockFile,
        acquired: false,
        released: false
      },
      gate_result: gateResult,
      gate_contract: gateContract,
      success: false,
      truth_status: 'blocked' as const,
      next_action: nextAction
    };
  }
  try {
    for (const component of components) {
      const receipt = component === 'yam'
        ? await applyYam(currentYamVersion, deps)
        : component === 'scrapling'
          ? await applyScrapling(deps)
          : await applyInsaneSearch(deps);
      receipts.push(receipt);
      if (
        receipt.outcome === 'failed'
        || receipt.outcome === 'manual_plugin_update_required'
        || receipt.persistence === 'failed'
      ) break;
    }
  } finally {
    if (lockHandle) {
      try {
        await lockHandle.close();
      } catch {
        // Lock-file removal below is the observable cleanup boundary.
      }
      try {
        await fsp.unlink(deps.paths.lockFile);
        lockReleased = true;
      } catch {
        lockReleased = false;
      }
    }
  }

  const failed = receipts.some((receipt) => (
    receipt.outcome === 'failed'
    || receipt.outcome === 'manual_plugin_update_required'
    || receipt.persistence === 'failed'
  ));
  const incomplete = receipts.length !== components.length;
  const operationSuccess = !failed && !incomplete && lockReleased;
  const gateBlockers = receipts.flatMap((receipt) => receipt.checks
    .filter((check) => check.status === 'failed')
    .map((check) => `${receipt.component}.${check.id}: ${check.note}`));
  for (const receipt of receipts) {
    if (receipt.persistence === 'failed') gateBlockers.push(`${receipt.component}.receipt_persistence: ${receipt.receipt_error || 'receipt was not persisted'}`);
    if (receipt.outcome === 'manual_plugin_update_required') gateBlockers.push(`${receipt.component}.manual_update_required: ${receipt.error || 'safe in-place plugin update unavailable'}`);
  }
  if (incomplete) gateBlockers.push(`component_inventory_incomplete: applied ${receipts.length} of ${components.length}`);
  if (!lockReleased) gateBlockers.push(`update_lock_not_released: ${deps.paths.lockFile}`);
  const gateResult = buildStrictGateResult({
    gate_id: 'external-update-apply',
    boundary: 'update',
    checks: [
      {
        id: 'component-inventory',
        status: incomplete ? 'failed' : 'passed',
        note: incomplete ? `applied ${receipts.length} of ${components.length} requested components` : 'every requested component produced one outcome receipt',
        required: true
      },
      {
        id: 'component-outcomes',
        status: failed ? 'failed' : 'passed',
        note: failed ? firstFailureNextAction(receipts) : 'all component outcomes passed',
        required: true
      },
      {
        id: 'update-lock-release',
        status: lockReleased ? 'passed' : 'failed',
        note: lockReleased ? 'external update lock was removed' : `inspect the stale lock: ${deps.paths.lockFile}`,
        required: true
      }
    ],
    blockers: gateBlockers,
    evidence: receipts.map((receipt) => `${receipt.component}:${receipt.outcome}:${receipt.persistence || 'not-persisted'}:${receipt.receipt_path || 'no-path'}`),
    next_action: failed
      ? firstFailureNextAction(receipts)
      : !lockReleased
        ? `confirm no updater is running, inspect the stale lock, then remove it manually: ${deps.paths.lockFile}`
        : 'review the component receipts and restart Codex only if yam skills or a Codex plugin changed'
  });
  const gateContract = verifyStrictGateResult(gateResult);
  const success = operationSuccess && gateResult.status === 'passed' && gateContract.valid;
  return {
    schema: 'yam.external-update-apply.v1',
    generated_at: deps.now().toISOString(),
    mutation_authorized: true,
    requested_components: components,
    applied_components: receipts.map((receipt) => receipt.component),
    receipts,
    stopped_early: incomplete,
    lock: {
      path: deps.paths.lockFile,
      acquired: true,
      released: lockReleased
    },
    gate_result: gateResult,
    gate_contract: gateContract,
    success,
    truth_status: success ? 'verified' : 'blocked',
    next_action: failed
      ? firstFailureNextAction(receipts)
      : !lockReleased
        ? `confirm no updater is running, inspect the stale lock, then remove it manually: ${deps.paths.lockFile}`
        : 'review the component receipts and restart Codex only if yam skills or a Codex plugin changed'
  };
}

async function resolveDependencies(input: ExternalUpdateDependencies): Promise<ResolvedDependencies> {
  const homeDir = path.resolve(input.homeDir || os.homedir());
  const env = { ...process.env, ...(input.env || {}) };
  const run = input.run || defaultRun;
  const stateDir = path.resolve(input.paths?.stateDir || env.YAM_UPDATE_STATE_DIR || path.join(homeDir, '.local', 'state', 'yam'));
  const scraplingRoot = path.resolve(input.paths?.scraplingRoot || env.YAM_SCRAPLING_ROOT || path.join(homeDir, '.local', 'share', 'scrapling'));
  const explicitBin = input.paths?.scraplingBin || env.YAM_SCRAPLING_BIN || '';
  const scraplingBin = explicitBin
    ? path.resolve(expandHome(explicitBin, homeDir))
    : await discoverScraplingBin(homeDir, run, env);
  const receiptDir = path.resolve(input.paths?.receiptDir || env.YAM_UPDATE_RECEIPT_DIR || path.join(stateDir, 'update-receipts'));
  const lockFile = path.resolve(input.paths?.lockFile || env.YAM_UPDATE_LOCK_FILE || path.join(stateDir, 'external-update.lock'));
  return {
    run,
    fetchJson: input.fetchJson || defaultFetchJson,
    probeArtifact: input.probeArtifact || defaultProbeArtifact,
    now: input.now || (() => new Date()),
    homeDir,
    env,
    removeCandidate: input.removeCandidate || removeCreatedCandidate,
    paths: {
      stateDir,
      receiptDir,
      lockFile,
      scraplingRoot,
      scraplingBin
    }
  };
}

async function discoverScraplingBin(
  homeDir: string,
  run: ResolvedDependencies['run'],
  env: NodeJS.ProcessEnv
) {
  const which = await run('which', ['scrapling'], { env, timeout: 10000 });
  const discovered = which.ok ? String(which.stdout || '').trim().split(/\r?\n/)[0] : '';
  if (discovered && path.isAbsolute(discovered)) return path.resolve(discovered);
  const candidates = [
    path.join(homeDir, '.homebrew', 'bin', 'scrapling'),
    path.join(homeDir, '.local', 'bin', 'scrapling')
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate;
  }
  return candidates[1];
}

async function acquireApplyLock(deps: ResolvedDependencies) {
  await fsp.mkdir(path.dirname(deps.paths.lockFile), { recursive: true });
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(deps.paths.lockFile, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`another external update may be running; inspect the lock before retrying: ${deps.paths.lockFile}`);
    }
    throw error;
  }
  try {
    await handle.writeFile(`${JSON.stringify({
      schema: 'yam.external-update-lock.v1',
      pid: process.pid,
      created_at: deps.now().toISOString()
    })}\n`, 'utf8');
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlinkIfExists(deps.paths.lockFile).catch(() => undefined);
    throw error;
  }
  return handle;
}

async function checkYam(currentYamVersion: string, deps: ResolvedDependencies): Promise<ExternalComponentCheck> {
  let pending: ExternalComponentCheck | undefined;
  try {
    const data = await deps.fetchJson(YAM_REGISTRY_URL);
    const latest = requireStableVersion(data?.version, 'yam registry version');
    const installed = requireStableVersion(currentYamVersion, 'installed yam version');
    const integrity = requireIntegrityValue(data?.dist?.integrity, 'yam registry integrity');
    const revision = requireGitRevision(data?.gitHead, 'yam registry gitHead');
    if (data?.name !== 'yam-flow') throw new Error('yam registry package name mismatch');
    const tarball = requireYamTarball(data?.dist?.tarball, latest);
    const exactUrl = `${NPM_REGISTRY}yam-flow/${latest}`;
    pending = {
      ...componentCheck('yam', installed, latest, 'npm:yam-flow'),
      status: 'pending_distribution',
      error: 'pending_distribution: exact-version metadata or tarball returned HTTP 404; retry the explicit update later',
      source_receipt: {
        canonical_url: YAM_REGISTRY_URL,
        retrieved_at: deps.now().toISOString(),
        access_path: 'npm latest observed; exact-version distribution readiness incomplete',
        version: latest,
        revision,
        integrity: [integrity]
      }
    };
    let exact: any;
    try {
      exact = await deps.fetchJson(exactUrl);
    } catch (error) {
      if (error instanceof RegistryHttpError && error.status === 404) return pending;
      throw error;
    }
    if (exact?.name !== 'yam-flow' || data?.name !== 'yam-flow'
      || requireStableVersion(exact?.version, 'yam exact registry version') !== latest
      || requireIntegrityValue(exact?.dist?.integrity, 'yam exact registry integrity') !== integrity
      || requireGitRevision(exact?.gitHead, 'yam exact registry gitHead') !== revision
      || requireYamTarball(exact?.dist?.tarball, latest) !== tarball) {
      throw new Error('yam latest and exact-version registry metadata disagree');
    }
    const artifactStatus = await deps.probeArtifact(tarball);
    if (artifactStatus === 404) return pending;
    if (artifactStatus !== 200) throw new Error(`yam tarball availability check failed: HTTP ${artifactStatus}`);
    return {
      ...componentCheck('yam', installed, latest, 'npm:yam-flow'),
      source_receipt: {
        canonical_url: YAM_REGISTRY_URL,
        retrieved_at: deps.now().toISOString(),
        access_path: 'npm latest + exact-version metadata + bounded no-redirect tarball HEAD (availability only)',
        version: latest,
        revision,
        integrity: [integrity]
      }
    };
  } catch (error) {
    return failedCheck('yam', currentYamVersion, 'npm:yam-flow', error);
  }
}

async function checkScrapling(deps: ResolvedDependencies): Promise<ExternalComponentCheck> {
  try {
    const data = await deps.fetchJson(SCRAPLING_PYPI_URL);
    const latest = requireStableVersion(data?.info?.version, 'Scrapling PyPI version');
    const releaseIntegrity = pypiReleaseIntegrity(data?.urls, latest);
    const executable = deps.paths.scraplingBin;
    const versionResult = await deps.run(executable, ['--version'], { env: deps.env, timeout: 30000 });
    if (!versionResult.ok) {
      return {
        component: 'scrapling',
        installed_version: '',
        latest_version: latest,
        update_available: true,
        status: 'not_installed',
        source: 'pypi:scrapling',
        source_receipt: {
          canonical_url: SCRAPLING_PYPI_URL,
          retrieved_at: deps.now().toISOString(),
          access_path: 'PyPI project JSON endpoint',
          version: latest,
          revision: '',
          integrity: releaseIntegrity
        },
        executable
      };
    }
    const installed = requireStableVersion(extractVersion(versionResult.stdout), 'installed Scrapling version');
    return {
      ...componentCheck('scrapling', installed, latest, 'pypi:scrapling'),
      source_receipt: {
        canonical_url: SCRAPLING_PYPI_URL,
        retrieved_at: deps.now().toISOString(),
        access_path: 'PyPI project JSON endpoint',
        version: latest,
        revision: '',
        integrity: releaseIntegrity
      },
      executable
    };
  } catch (error) {
    return failedCheck('scrapling', '', 'pypi:scrapling', error);
  }
}

async function checkInsaneSearch(deps: ResolvedDependencies): Promise<ExternalComponentCheck> {
  try {
    const remoteRevisionResult = await deps.run('git', ['ls-remote', INSANE_MARKETPLACE_SOURCE, 'HEAD'], {
      env: deps.env,
      timeout: 30000
    });
    if (!remoteRevisionResult.ok) {
      throw new Error(`could not resolve official Insane Search source revision: ${commandNote(remoteRevisionResult)}`);
    }
    const remoteRevision = remoteRevisionResult.stdout.trim().split(/\s+/)[0] || '';
    if (!/^[0-9a-f]{40}$/i.test(remoteRevision)) {
      throw new Error('official Insane Search source did not return a pinned 40-character Git revision');
    }
    const catalogUrl = `${INSANE_CATALOG_ROOT}/${remoteRevision}/${INSANE_CATALOG_PATH}`;
    const [catalog, pluginList, marketplaceList] = await Promise.all([
      deps.fetchJson(catalogUrl),
      deps.run('codex', ['plugin', 'list', '--json', '--marketplace', INSANE_MARKETPLACE], { env: deps.env, timeout: 30000 }),
      deps.run('codex', ['plugin', 'marketplace', 'list', '--json'], { env: deps.env, timeout: 30000 })
    ]);
    if (!pluginList.ok) throw new Error(`codex plugin list failed: ${commandNote(pluginList)}`);
    if (!marketplaceList.ok) throw new Error(`codex plugin marketplace list failed: ${commandNote(marketplaceList)}`);
    const installed = readInstalledInsaneVersion(parseJsonOutput(pluginList.stdout, 'codex plugin list'));
    const plugin = await resolveInsanePlugin(catalog, deps);
    const latest = plugin.version;

    const parsedMarketplaces = parseJsonOutput(marketplaceList.stdout, 'codex plugin marketplace list');
    const marketplaceEntry = arrayValue(parsedMarketplaces?.marketplaces).find((item) => item?.name === INSANE_MARKETPLACE);
    if (!marketplaceEntry) {
      throw new Error(`required Codex marketplace is not configured: ${INSANE_MARKETPLACE}; add ${INSANE_MARKETPLACE_SOURCE} with the official Codex CLI`);
    }
    const configuredSource = String(marketplaceEntry?.marketplaceSource?.source || '');
    if (
      marketplaceEntry?.marketplaceSource?.sourceType !== 'git'
      || configuredSource !== INSANE_MARKETPLACE_SOURCE
    ) {
      throw new Error(`refusing unexpected ${INSANE_MARKETPLACE} marketplace source`);
    }
    const marketplaceRoot = String(marketplaceEntry.root || '');
    if (!marketplaceRoot || !isSafeMarketplaceRoot(marketplaceRoot, deps.homeDir)) {
      throw new Error(`refusing unsafe ${INSANE_MARKETPLACE} marketplace root`);
    }
    const localRevisionResult = await deps.run('git', ['-C', marketplaceRoot, 'rev-parse', 'HEAD'], {
      env: deps.env,
      timeout: 30000
    });
    if (!localRevisionResult.ok) {
      throw new Error(`could not read local ${INSANE_MARKETPLACE} revision: ${commandNote(localRevisionResult)}`);
    }
    const localRevision = requireGitRevision(localRevisionResult.stdout, `local ${INSANE_MARKETPLACE} revision`);
    const base = installed
      ? componentCheck('insane-search', installed, latest, `git:${INSANE_MARKETPLACE_SOURCE}`)
      : {
          component: 'insane-search' as const,
          installed_version: '',
          latest_version: latest,
          update_available: true,
          status: 'not_installed' as const,
          source: `git:${INSANE_MARKETPLACE_SOURCE}`
        };
    return {
      ...base,
      source_revision: {
        local: localRevision,
        remote: remoteRevision,
        drift: localRevision !== remoteRevision,
        note: installed && compareVersions(installed, latest) === 0
          ? 'marketplace revision drift alone is not treated as an Insane Search update'
          : 'plugin update availability is based on the manifest at the official marketplace tag'
      },
      source_receipt: {
        canonical_url: catalogUrl,
        retrieved_at: deps.now().toISOString(),
        access_path: 'Git-pinned marketplace catalog, exact plugin tag and commit-pinned plugin manifest',
        version: latest,
        revision: remoteRevision,
        integrity: [`git_commit:${remoteRevision.toLowerCase()}`, `plugin_tag:${plugin.ref}`, `plugin_git_commit:${plugin.revision}`]
      }
    };
  } catch (error) {
    return failedCheck('insane-search', '', `git:${INSANE_MARKETPLACE_SOURCE}`, error);
  }
}

function readInsaneCatalogRef(catalog: JsonRecord) {
  const matches = arrayValue(catalog?.plugins).filter((item) => item?.name === INSANE_PLUGIN_NAME);
  const source = matches[0]?.source;
  if (catalog?.name !== INSANE_MARKETPLACE || matches.length !== 1
    || source?.source !== 'url' || source?.url !== INSANE_PLUGIN_SOURCE) {
    throw new Error('Insane Search catalog must contain exactly one entry from the official plugin repository');
  }
  const ref = source.ref;
  if (typeof ref !== 'string' || !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(ref)) {
    throw new Error('Insane Search catalog must pin a stable version tag');
  }
  return ref;
}

async function resolveInsanePlugin(catalog: JsonRecord, deps: ResolvedDependencies) {
  const ref = readInsaneCatalogRef(catalog);
  const tag = `refs/tags/${ref}`;
  const peeledTag = `${tag}^{}`;
  const result = await deps.run('git', [
    'ls-remote', '--exit-code', INSANE_PLUGIN_SOURCE, tag, peeledTag, `refs/heads/${ref}`
  ], { env: deps.env, timeout: 30000 });
  if (!result.ok) throw new Error(`could not resolve official Insane Search plugin tag: ${commandNote(result)}`);
  const refs = new Map<string, string>();
  for (const row of result.stdout.trim().split('\n')) {
    const [sha, name, extra] = row.trimEnd().split('\t');
    if (extra !== undefined || (name !== tag && name !== peeledTag) || refs.has(name)) {
      throw new Error('official Insane Search plugin tag resolution is ambiguous or malformed');
    }
    refs.set(name, requireGitRevision(sha, 'Insane Search plugin tag object'));
  }
  const tagObject = refs.get(tag);
  if (!tagObject) throw new Error('official Insane Search plugin tag was not returned');
  const revision = refs.get(peeledTag) ?? tagObject;
  const manifest = await deps.fetchJson(`${INSANE_PLUGIN_ROOT}/${revision}/${INSANE_PLUGIN_MANIFEST}`);
  const version = requireStableVersion(manifest?.version, 'Insane Search plugin manifest version');
  if (manifest?.name !== INSANE_PLUGIN_NAME || ref !== `v${version}`) {
    throw new Error('Insane Search plugin manifest identity or version does not match the pinned tag');
  }
  return { ref, revision, version };
}

function readInstalledInsaneVersion(parsed: JsonRecord) {
  if (!Array.isArray(parsed?.installed)) throw new Error('Codex plugin list has no installed inventory');
  const matches = parsed.installed.filter((item) => item?.pluginId === INSANE_PLUGIN_ID);
  if (matches.length > 1) throw new Error('Codex plugin list contains duplicate Insane Search entries');
  return matches.length ? requireStableVersion(matches[0].version, 'installed Insane Search version') : '';
}

function componentCheck(
  component: ExternalUpdateComponent,
  installed: string,
  latest: string,
  source: string
): ExternalComponentCheck {
  const updateAvailable = compareVersions(installed, latest) < 0;
  return {
    component,
    installed_version: installed,
    latest_version: latest,
    update_available: updateAvailable,
    status: updateAvailable ? 'update_available' : 'up_to_date',
    source
  };
}

function failedCheck(
  component: ExternalUpdateComponent,
  installed: string,
  source: string,
  error: unknown
): ExternalComponentCheck {
  return {
    component,
    installed_version: installed,
    latest_version: '',
    update_available: false,
    status: 'check_failed',
    source,
    error: errorMessage(error)
  };
}

async function applyYam(currentYamVersion: string, deps: ResolvedDependencies) {
  const check = await checkYam(currentYamVersion, deps);
  if (check.status === 'check_failed' || check.status === 'pending_distribution') return persistFailureFromCheck(check, deps);
  if (!check.update_available) {
    return persistReceipt(baseReceipt(check, 'up_to_date', [], {
      automatic: true,
      previous_target: check.installed_version,
      guidance: 'No rollback is needed because no mutation ran.'
    }), deps);
  }

  const checks: ExternalComponentReceipt['checks'] = [];
  const sideEffects: string[] = [];
  const exactPackage = `yam-flow@${check.latest_version}`;
  const install = await deps.run('npm', [
    'install',
    '-g',
    exactPackage,
    '--registry',
    NPM_REGISTRY
  ], {
    env: deps.env,
    timeout: 600000
  });
  checks.push(commandCheck('npm_global_install', install));
  if (!install.ok) {
    return persistReceipt(baseReceipt(check, 'failed', checks, yamRollback(check.installed_version), {
      error: `global yam install failed: ${commandNote(install)}`
    }), deps);
  }
  sideEffects.push(`globally installed ${exactPackage}`);

  let installIdentity: YamInstallIdentity | undefined;
  let rollbackIdentity: YamInstallIdentity | undefined;
  const identityValidation = await validateEffectiveYamIdentity(
    check.latest_version,
    deps,
    'yam_effective_identity'
  );
  checks.push(identityValidation.check);
  if (identityValidation.passed) installIdentity = identityValidation.identity;

  const postCommands: Array<[string, string[]]> = [
    ['yam_install_skills', ['install']],
    ['yam_version', ['version']],
    ['yam_status', ['status']]
  ];
  let postFailure = identityValidation.passed
    ? ''
    : `yam_effective_identity failed: ${identityValidation.error}`;
  if (!postFailure && installIdentity) {
    for (const [id, args] of postCommands) {
      const result = await deps.run(installIdentity.first_on_path, args, { env: deps.env, timeout: 180000 });
      checks.push(commandCheck(id, result));
      if (!result.ok || (id === 'yam_version' && extractVersion(result.stdout) !== check.latest_version)) {
        postFailure = `${id} failed: ${commandNote(result)}`;
        break;
      }
    }
  }
  if (!postFailure && installIdentity) {
    const doctor = await deps.run(installIdentity.first_on_path, ['doctor', '--json'], { env: deps.env, timeout: 180000 });
    const validation = doctorValidation('yam_finalize_doctor', doctor);
    checks.push(validation.check);
    if (!validation.passed) postFailure = `yam_finalize_doctor failed: ${validation.error}`;
  }
  if (postFailure) {
    const rollback = await rollbackYam(check.installed_version, deps, checks);
    rollbackIdentity = rollback.identity;
    return persistReceipt(baseReceipt(check, 'failed', checks, {
      ...yamRollback(check.installed_version),
      automatic: rollback.ok
    }, {
      ...(installIdentity ? { install_identity: installIdentity } : {}),
      ...(rollbackIdentity ? { rollback_identity: rollbackIdentity } : {}),
      side_effects: sideEffects,
      error: postFailure
    }), deps);
  }

  const receipt = baseReceipt(check, 'updated', checks, yamRollback(check.installed_version), {
    installed_version: check.latest_version,
    ...(installIdentity ? { install_identity: installIdentity } : {}),
    side_effects: sideEffects,
    truth_status: 'verified'
  });
  const persisted = await persistReceipt(receipt, deps);
  if (persisted.persistence === 'failed') {
    const rollback = await rollbackYam(check.installed_version, deps, persisted.checks);
    persisted.rollback_hint.automatic = rollback.ok;
    if (rollback.identity) persisted.rollback_identity = rollback.identity;
    persisted.outcome = 'failed';
    persisted.truth_status = 'blocked';
    persisted.error = `update completed but receipt persistence failed; automatic rollback ${rollback.ok ? 'passed' : 'failed'}`;
  }
  return persisted;
}

async function rollbackYam(
  previousVersion: string,
  deps: ResolvedDependencies,
  checks: ExternalComponentReceipt['checks']
): Promise<YamRollbackResult> {
  if (!previousVersion) return { ok: false };
  const result = await deps.run('npm', [
    'install',
    '-g',
    `yam-flow@${previousVersion}`,
    '--registry',
    NPM_REGISTRY
  ], {
    env: deps.env,
    timeout: 600000
  });
  checks.push(commandCheck('automatic_yam_rollback', result));
  if (!result.ok) return { ok: false };

  const identityValidation = await validateEffectiveYamIdentity(
    previousVersion,
    deps,
    'automatic_yam_rollback_identity'
  );
  checks.push(identityValidation.check);
  if (!identityValidation.passed || !identityValidation.identity) return { ok: false };

  const executable = identityValidation.identity.first_on_path;
  const install = await deps.run(executable, ['install'], { env: deps.env, timeout: 180000 });
  const version = await deps.run(executable, ['version'], { env: deps.env, timeout: 30000 });
  const status = await deps.run(executable, ['status'], { env: deps.env, timeout: 120000 });
  const doctor = await deps.run(executable, ['doctor', '--json'], { env: deps.env, timeout: 180000 });
  const doctorResult = doctorValidation('automatic_yam_rollback_doctor', doctor);
  checks.push(commandCheck('automatic_yam_rollback_skills', install));
  checks.push(commandCheck('automatic_yam_rollback_version', version));
  checks.push(commandCheck('automatic_yam_rollback_status', status));
  checks.push(doctorResult.check);
  return {
    ok: (
    install.ok
    && version.ok
    && extractVersion(version.stdout) === previousVersion
    && status.ok
    && doctorResult.passed
    ),
    identity: identityValidation.identity
  };
}

async function validateEffectiveYamIdentity(
  expectedVersion: string,
  deps: ResolvedDependencies,
  id: string
): Promise<YamIdentityValidation> {
  try {
    const npmRootResult = await deps.run('npm', ['root', '-g'], { env: deps.env, timeout: 30000 });
    if (!npmRootResult.ok) {
      throw new Error(`npm global root lookup failed: ${commandNote(npmRootResult)}`);
    }
    const npmGlobalRoot = firstOutputLine(npmRootResult.stdout);
    if (!npmGlobalRoot || !path.isAbsolute(npmGlobalRoot)) {
      throw new Error('npm global root lookup did not return one absolute path');
    }

    const packageRoot = path.join(path.resolve(npmGlobalRoot), 'yam-flow');
    const packageManifest = path.join(packageRoot, 'package.json');
    let manifest: JsonRecord;
    try {
      const parsed = JSON.parse(await fsp.readFile(packageManifest, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      manifest = parsed;
    } catch {
      throw new Error(`yam-flow package manifest is missing or malformed: ${packageManifest}`);
    }
    if (manifest.name !== 'yam-flow') {
      throw new Error(`npm global package manifest has unexpected name at ${packageManifest}`);
    }
    const manifestVersion = requireStableVersion(manifest.version, 'yam-flow package manifest version');
    if (manifestVersion !== expectedVersion) {
      throw new Error(`yam-flow package manifest version ${manifestVersion} does not match expected ${expectedVersion}`);
    }

    const binValue = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.yam;
    if (typeof binValue !== 'string' || !binValue.trim()) {
      throw new Error(`yam-flow package manifest has no usable yam bin entry: ${packageManifest}`);
    }
    const packageEntrypoint = path.resolve(packageRoot, binValue);
    assertChildPath(packageRoot, packageEntrypoint, 'yam-flow package entrypoint');

    const whichResult = await deps.run('which', ['yam'], { env: deps.env, timeout: 10000 });
    if (!whichResult.ok) {
      throw new Error(`first yam on PATH could not be resolved: ${commandNote(whichResult)}`);
    }
    const firstOnPath = firstOutputLine(whichResult.stdout);
    if (!firstOnPath || !path.isAbsolute(firstOnPath)) {
      throw new Error('first yam on PATH was not reported as one absolute path');
    }

    let canonicalNpmGlobalRoot: string;
    let canonicalPackageRoot: string;
    let canonicalEntrypoint: string;
    let canonicalExecutable: string;
    try {
      [canonicalNpmGlobalRoot, canonicalPackageRoot, canonicalEntrypoint, canonicalExecutable] = await Promise.all([
        fsp.realpath(npmGlobalRoot),
        fsp.realpath(packageRoot),
        fsp.realpath(packageEntrypoint),
        fsp.realpath(firstOnPath)
      ]);
    } catch {
      throw new Error('yam install identity contains an unreadable package path, entrypoint, or PATH executable');
    }
    assertChildPath(canonicalNpmGlobalRoot, canonicalPackageRoot, 'canonical yam-flow package root');
    assertChildPath(canonicalPackageRoot, canonicalEntrypoint, 'canonical yam-flow package entrypoint');
    if (canonicalExecutable !== canonicalEntrypoint) {
      throw new Error(
        `first yam on PATH is shadowed: ${firstOnPath} resolves to ${canonicalExecutable}, expected ${canonicalEntrypoint}; reorder PATH or remove the stale shim before retrying`
      );
    }

    const versionResult = await deps.run(firstOnPath, ['version'], { env: deps.env, timeout: 30000 });
    if (!versionResult.ok) {
      throw new Error(`effective yam version check failed: ${commandNote(versionResult)}`);
    }
    const observedVersion = requireStableVersion(extractVersion(versionResult.stdout), 'effective yam version');
    if (observedVersion !== expectedVersion) {
      throw new Error(`effective yam version ${observedVersion} does not match expected ${expectedVersion}`);
    }

    const identity: YamInstallIdentity = {
      expected_version: expectedVersion,
      observed_version: observedVersion,
      first_on_path: firstOnPath,
      canonical_executable: canonicalExecutable,
      npm_global_root: path.resolve(npmGlobalRoot),
      canonical_npm_global_root: canonicalNpmGlobalRoot,
      package_root: packageRoot,
      package_manifest: packageManifest,
      package_entrypoint: packageEntrypoint,
      canonical_entrypoint: canonicalEntrypoint
    };
    return {
      passed: true,
      error: '',
      check: {
        id,
        status: 'passed',
        note: boundedNote(`verified yam install identity: ${JSON.stringify(identity)}`)
      },
      identity
    };
  } catch (error) {
    const note = boundedNote(errorMessage(error));
    return {
      passed: false,
      error: note,
      check: { id, status: 'failed', note }
    };
  }
}

async function applyScrapling(deps: ResolvedDependencies) {
  const check = await checkScrapling(deps);
  if (check.status === 'check_failed') return persistFailureFromCheck(check, deps);
  if (!check.update_available) {
    return persistReceipt(baseReceipt(check, 'up_to_date', [], {
      automatic: true,
      previous_target: await readSymlinkTarget(deps.paths.scraplingBin),
      guidance: 'No rollback is needed because no mutation ran.'
    }), deps);
  }

  const checks: ExternalComponentReceipt['checks'] = [];
  const sideEffects: string[] = [];
  let previousTarget = '';
  let candidate = '';
  let linkSwitched = false;
  let candidateCreated = false;
  try {
    previousTarget = await validateManagedScraplingLink(deps);
    await fsp.mkdir(deps.paths.scraplingRoot, { recursive: true });
    const suffix = `${safeTimestamp(deps.now())}-${randomUUID().slice(0, 8)}`;
    candidate = path.join(deps.paths.scraplingRoot, `${check.latest_version}-yam-${suffix}`);
    assertChildPath(deps.paths.scraplingRoot, candidate, 'Scrapling candidate');
    const python = String(deps.env.YAM_SCRAPLING_PYTHON || 'python3');
    const venv = await deps.run(python, ['-m', 'venv', candidate], { env: deps.env, timeout: 180000 });
    checks.push(commandCheck('create_versioned_venv', venv));
    candidateCreated = await pathExists(candidate);
    if (!venv.ok || !candidateCreated) throw new Error(`could not create Scrapling venv: ${commandNote(venv)}`);
    sideEffects.push(`created versioned environment ${candidate}`);

    const candidatePython = path.join(candidate, 'bin', 'python');
    const candidateScrapling = path.join(candidate, 'bin', 'scrapling');
    const packageSpec = `scrapling[fetchers]==${check.latest_version}`;
    const install = await deps.run(candidatePython, [
      '-m',
      'pip',
      'install',
      '--isolated',
      '--index-url',
      SCRAPLING_PYPI_INDEX,
      packageSpec
    ], {
      env: deps.env,
      timeout: 600000
    });
    checks.push(commandCheck('install_exact_scrapling', install));
    if (!install.ok) throw new Error(`Scrapling install failed: ${commandNote(install)}`);

    const directVersion = await deps.run(candidateScrapling, ['--version'], { env: deps.env, timeout: 30000 });
    checks.push(commandCheck('candidate_version', directVersion));
    if (!directVersion.ok || extractVersion(directVersion.stdout) !== check.latest_version) {
      throw new Error(`candidate Scrapling version mismatch: ${commandNote(directVersion)}`);
    }
    const browserCommand = compareVersions(check.latest_version, '0.5') >= 0 ? 'fetch' : 'stealthy-fetch';
    const browserHelp = await deps.run(candidateScrapling, ['extract', browserCommand, '--help'], {
      env: deps.env,
      timeout: 30000
    });
    checks.push(commandCheck('browser_cli_compatibility', browserHelp));
    if (!browserHelp.ok) {
      throw new Error(`Scrapling browser CLI ${browserCommand} is unavailable: ${commandNote(browserHelp)}`);
    }

    const browsers = await deps.run(candidateScrapling, ['install', '--force'], {
      env: deps.env,
      timeout: 600000
    });
    checks.push(commandCheck('install_browser_dependencies', browsers));
    if (!browsers.ok) throw new Error(`Scrapling browser install failed: ${commandNote(browsers)}`);
    sideEffects.push('Scrapling browser dependencies may update the user Playwright cache.');

    const pipCheck = await deps.run(candidatePython, ['-m', 'pip', 'check'], {
      env: deps.env,
      timeout: 120000
    });
    checks.push(commandCheck('pip_check', pipCheck));
    if (!pipCheck.ok) throw new Error(`Scrapling pip check failed: ${commandNote(pipCheck)}`);

    const httpOutput = path.join(candidate, '.yam-http-smoke.txt');
    const browserOutput = path.join(candidate, '.yam-browser-smoke.txt');
    const httpSmoke = await deps.run(candidateScrapling, [
      'extract', 'get', 'https://example.com', httpOutput, '--css-selector', 'title', '--timeout', '30'
    ], { env: deps.env, timeout: 120000 });
    const httpContentOk = httpSmoke.ok && await fileContains(httpOutput, 'Example Domain');
    checks.push({
      ...commandCheck('http_smoke', httpSmoke),
      status: httpContentOk ? 'passed' : 'failed',
      note: httpContentOk ? commandNote(httpSmoke) : boundedNote(`expected extracted title was not confirmed; ${commandNote(httpSmoke)}`)
    });
    if (!httpContentOk) {
      throw new Error(`Scrapling HTTP smoke failed: ${commandNote(httpSmoke)}`);
    }
    const browserSmoke = await deps.run(candidateScrapling, [
      'extract', browserCommand, 'https://example.com', browserOutput,
      '--css-selector', 'title', '--headless', '--timeout', '30000'
    ], { env: deps.env, timeout: 180000 });
    const browserContentOk = browserSmoke.ok && await fileContains(browserOutput, 'Example Domain');
    checks.push({
      ...commandCheck('browser_smoke', browserSmoke),
      status: browserContentOk ? 'passed' : 'failed',
      note: browserContentOk ? commandNote(browserSmoke) : boundedNote(`expected extracted title was not confirmed; ${commandNote(browserSmoke)}`)
    });
    if (!browserContentOk) {
      throw new Error(`Scrapling browser smoke failed: ${commandNote(browserSmoke)}`);
    }
    await unlinkIfExists(httpOutput);
    await unlinkIfExists(browserOutput);

    await fsp.writeFile(path.join(candidate, '.yam-scrapling-install.json'), `${JSON.stringify({
      schema: 'yam.scrapling-install.v1',
      version: check.latest_version,
      created_at: deps.now().toISOString(),
      executable: candidateScrapling
    }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    const currentTarget = await validateManagedScraplingLink(deps);
    if (currentTarget !== previousTarget) {
      throw new Error('Scrapling executable changed during the update; refusing the symlink switch');
    }
    await atomicSwitchSymlink(deps.paths.scraplingBin, candidateScrapling);
    linkSwitched = true;
    sideEffects.push(`atomically switched ${deps.paths.scraplingBin}`);

    const linkedVersion = await deps.run(deps.paths.scraplingBin, ['--version'], {
      env: deps.env,
      timeout: 30000
    });
    checks.push(commandCheck('linked_version', linkedVersion));
    if (!linkedVersion.ok || extractVersion(linkedVersion.stdout) !== check.latest_version) {
      throw new Error(`linked Scrapling version mismatch: ${commandNote(linkedVersion)}`);
    }

    const receipt = baseReceipt(check, 'updated', checks, scraplingRollback(previousTarget, deps.paths.scraplingBin), {
      installed_version: check.latest_version,
      side_effects: sideEffects,
      truth_status: 'verified'
    });
    const persisted = await persistReceipt(receipt, deps);
    if (persisted.persistence === 'failed') {
      const rolledBack = await restoreScraplingLink(deps.paths.scraplingBin, previousTarget);
      persisted.rollback_hint.automatic = rolledBack;
      persisted.outcome = 'failed';
      persisted.truth_status = 'blocked';
      persisted.error = `receipt persistence failed; symlink rollback ${rolledBack ? 'passed' : 'failed'}`;
      persisted.side_effects.push(`receipt failure triggered symlink rollback: ${rolledBack ? 'passed' : 'failed'}`);
    }
    return persisted;
  } catch (error) {
    let rolledBack = false;
    let cleanupError = '';
    if (linkSwitched) rolledBack = await restoreScraplingLink(deps.paths.scraplingBin, previousTarget);
    if (candidateCreated && !linkSwitched) {
      try {
        await deps.removeCandidate(candidate, deps.paths.scraplingRoot);
        sideEffects.push(`removed failed transaction-created environment ${candidate}`);
      } catch (candidateError) {
        cleanupError = errorMessage(candidateError);
        sideEffects.push(`failed transaction-created environment retained for inspection: ${candidate}`);
      }
    }
    const rollbackHint = scraplingRollback(previousTarget, deps.paths.scraplingBin);
    if (cleanupError) {
      rollbackHint.guidance = `${rollbackHint.guidance} Inspect and remove only the failed yam candidate after confirming no process uses it: ${candidate}`;
    }
    const receipt = baseReceipt(check, 'failed', checks, {
      ...rollbackHint,
      automatic: linkSwitched ? rolledBack : !cleanupError
    }, {
      side_effects: sideEffects,
      error: cleanupError
        ? `${errorMessage(error)}; candidate cleanup also failed: ${cleanupError}`
        : errorMessage(error)
    });
    return persistReceipt(receipt, deps);
  }
}

async function applyInsaneSearch(deps: ResolvedDependencies) {
  const check = await checkInsaneSearch(deps);
  if (check.status === 'check_failed') return persistFailureFromCheck(check, deps);
  if (!check.update_available) {
    return persistReceipt(baseReceipt(check, 'up_to_date', [], {
      automatic: false,
      previous_target: check.installed_version,
      guidance: 'No rollback is needed because no plugin mutation ran.'
    }), deps);
  }

  const checks: ExternalComponentReceipt['checks'] = [];
  const upgrade = await deps.run('codex', ['plugin', 'marketplace', 'upgrade', INSANE_MARKETPLACE, '--json'], {
    env: deps.env,
    timeout: 180000
  });
  checks.push(commandCheck('marketplace_upgrade', upgrade));
  if (!upgrade.ok) {
    return persistReceipt(baseReceipt(check, 'failed', checks, insaneRollback(check.installed_version), {
      error: `marketplace upgrade failed: ${commandNote(upgrade)}`
    }), deps);
  }

  const pinnedSource = await verifyUpgradedInsaneSource(check, deps, 'pre_add_source_revision');
  checks.push(pinnedSource.check);
  if (!pinnedSource.ok) {
    return persistReceipt(baseReceipt(check, 'failed', checks, insaneRollback(check.installed_version), {
      installed_version: check.installed_version,
      side_effects: ['The official Codex marketplace snapshot was upgraded; plugin add was blocked because the post-upgrade source did not match the checked revision.'],
      error: pinnedSource.error
    }), deps);
  }

  let observation = await installedInsaneVersion(check, deps, checks, 'plugin_list_after_marketplace_upgrade');
  if (!observation.ok) {
    return persistReceipt(baseReceipt(check, 'failed', checks, insaneRollback(check.installed_version), {
      installed_version: check.installed_version,
      side_effects: ['The official Codex marketplace snapshot was upgraded; plugin state could not be observed, so no add command ran.'],
      error: observation.error
    }), deps);
  }
  let installedAfter = observation.version;
  if (!installedAfter || compareVersions(installedAfter, check.latest_version) < 0) {
    const add = await deps.run('codex', ['plugin', 'add', INSANE_PLUGIN_ID, '--json'], {
      env: deps.env,
      timeout: 180000
    });
    checks.push(commandCheck('official_plugin_add_in_place', add));
    if (!add.ok) {
      return persistReceipt(baseReceipt(check, 'manual_plugin_update_required', checks, insaneRollback(check.installed_version), {
        installed_version: installedAfter || check.installed_version,
        side_effects: ['The official Codex marketplace snapshot was upgraded; no plugin cache was edited directly.'],
        error: `Codex did not support a safe in-place plugin update: ${commandNote(add)}`
      }), deps);
    }
    observation = await installedInsaneVersion(check, deps, checks, 'plugin_list_after_add');
    if (!observation.ok) {
      return persistReceipt(baseReceipt(check, 'manual_plugin_update_required', checks, insaneRollback(check.installed_version), {
        installed_version: check.installed_version,
        side_effects: ['The official Codex marketplace snapshot and plugin add command ran, but final plugin state could not be observed.'],
        error: observation.error
      }), deps);
    }
    installedAfter = observation.version;
  }

  if (installedAfter !== check.latest_version) {
    return persistReceipt(baseReceipt(check, 'manual_plugin_update_required', checks, insaneRollback(check.installed_version), {
      installed_version: installedAfter || check.installed_version,
      side_effects: ['The official Codex marketplace snapshot was upgraded; no plugin cache was edited directly.'],
      error: `official CLI finished without installing expected version ${check.latest_version}`
    }), deps);
  }

  const finalPinnedSource = await verifyUpgradedInsaneSource(check, deps, 'final_source_revision');
  checks.push(finalPinnedSource.check);
  if (!finalPinnedSource.ok) {
    return persistReceipt(baseReceipt(check, 'failed', checks, insaneRollback(check.installed_version), {
      installed_version: installedAfter,
      side_effects: [
        `upgraded official marketplace ${INSANE_MARKETPLACE}`,
        installedAfter === check.latest_version
          ? `the plugin reached ${installedAfter}, but final source provenance changed and completion was blocked`
          : 'plugin state did not reach the checked version'
      ],
      error: finalPinnedSource.error
    }), deps);
  }

  return persistReceipt(baseReceipt(check, 'updated', checks, insaneRollback(check.installed_version), {
    installed_version: installedAfter,
    side_effects: [
      `upgraded official marketplace ${INSANE_MARKETPLACE}`,
      `updated ${INSANE_PLUGIN_ID} only through the official Codex CLI`
    ],
    truth_status: 'verified'
  }), deps);
}

async function verifyUpgradedInsaneSource(
  check: ExternalComponentCheck,
  deps: ResolvedDependencies,
  id: string
) {
  try {
    const expectedRevision = requireGitRevision(
      check.source_receipt?.revision,
      'checked Insane Search source revision'
    );
    const marketplaceList = await deps.run('codex', ['plugin', 'marketplace', 'list', '--json'], {
      env: deps.env,
      timeout: 30000
    });
    if (!marketplaceList.ok) {
      throw new Error(`post-upgrade marketplace state could not be observed: ${commandNote(marketplaceList)}`);
    }
    const parsedMarketplaces = parseJsonOutput(marketplaceList.stdout, 'post-upgrade codex plugin marketplace list');
    const marketplaceEntry = arrayValue(parsedMarketplaces?.marketplaces).find((item) => item?.name === INSANE_MARKETPLACE);
    if (!marketplaceEntry) throw new Error(`post-upgrade marketplace is missing: ${INSANE_MARKETPLACE}`);
    const configuredSource = String(marketplaceEntry?.marketplaceSource?.source || '');
    if (
      marketplaceEntry?.marketplaceSource?.sourceType !== 'git'
      || configuredSource !== INSANE_MARKETPLACE_SOURCE
    ) {
      throw new Error(`refusing unexpected post-upgrade ${INSANE_MARKETPLACE} marketplace source`);
    }
    const marketplaceRoot = String(marketplaceEntry.root || '');
    if (!marketplaceRoot || !isSafeMarketplaceRoot(marketplaceRoot, deps.homeDir)) {
      throw new Error(`refusing unsafe post-upgrade ${INSANE_MARKETPLACE} marketplace root`);
    }
    const localRevisionResult = await deps.run('git', ['-C', marketplaceRoot, 'rev-parse', 'HEAD'], {
      env: deps.env,
      timeout: 30000
    });
    if (!localRevisionResult.ok) {
      throw new Error(`post-upgrade marketplace revision could not be read: ${commandNote(localRevisionResult)}`);
    }
    const actualRevision = requireGitRevision(
      localRevisionResult.stdout.trim(),
      'post-upgrade Insane Search marketplace revision'
    );
    if (actualRevision !== expectedRevision) {
      throw new Error(
        `Insane Search source changed between check and upgrade: checked ${expectedRevision}, observed ${actualRevision}; rerun the read-only check before retrying`
      );
    }
    const statusResult = await deps.run('git', [
      '-C',
      marketplaceRoot,
      'status',
      '--porcelain=v1',
      '--untracked-files=all',
      '--ignored=matching'
    ], { env: deps.env, timeout: 30000 });
    if (!statusResult.ok) {
      throw new Error(`post-upgrade marketplace cleanliness could not be observed: ${commandNote(statusResult)}`);
    }
    const status = statusResult.stdout.trimEnd();
    if (status === `?? ${CODEX_MARKETPLACE_MARKER}`) {
      const markerPath = path.join(marketplaceRoot, CODEX_MARKETPLACE_MARKER);
      const stat = await fsp.lstat(markerPath);
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('invalid Codex marketplace install marker');
      const marker = parseJsonOutput(await fsp.readFile(markerPath, 'utf8'), 'Codex marketplace install marker');
      if (marker?.source_type !== 'git' || marker?.source !== INSANE_MARKETPLACE_SOURCE || marker?.revision !== actualRevision) {
        throw new Error('Codex marketplace install marker does not match the checked source and revision');
      }
    } else if (status) {
      throw new Error('post-upgrade Insane Search marketplace working tree is dirty; refusing to bind plugin install to a clean commit receipt');
    }
    const trackedCatalog = await deps.run('git', [
      '-C',
      marketplaceRoot,
      'ls-files',
      '--error-unmatch',
      '--',
      INSANE_CATALOG_PATH
    ], { env: deps.env, timeout: 30000 });
    if (!trackedCatalog.ok) {
      throw new Error(`local Insane Search marketplace catalog is not tracked at the checked commit: ${commandNote(trackedCatalog)}`);
    }
    const localCatalogPath = path.join(marketplaceRoot, INSANE_CATALOG_PATH);
    assertChildPath(marketplaceRoot, localCatalogPath, 'local Insane Search marketplace catalog');
    const localCatalogStat = await fsp.lstat(localCatalogPath);
    if (!localCatalogStat.isFile() || localCatalogStat.isSymbolicLink() || localCatalogStat.size > 1024 * 1024) {
      throw new Error('local Insane Search marketplace catalog must be a regular tracked file no larger than 1 MiB');
    }
    const localCatalogBytes = await fsp.readFile(localCatalogPath, 'utf8');
    const committedCatalog = await deps.run('git', [
      '-C',
      marketplaceRoot,
      'show',
      `${actualRevision}:${INSANE_CATALOG_PATH}`
    ], { env: deps.env, timeout: 30000 });
    if (!committedCatalog.ok) {
      throw new Error(`checked Insane Search marketplace catalog bytes could not be read from Git: ${commandNote(committedCatalog)}`);
    }
    if (localCatalogBytes !== committedCatalog.stdout) {
      throw new Error('local Insane Search marketplace catalog bytes do not match the checked Git commit');
    }
    const catalog = parseJsonOutput(localCatalogBytes, 'local Insane Search marketplace catalog');
    const plugin = await resolveInsanePlugin(catalog, deps);
    const integrity = check.source_receipt?.integrity ?? [];
    if (plugin.version !== check.latest_version || !integrity.includes(`plugin_tag:${plugin.ref}`)
      || !integrity.includes(`plugin_git_commit:${plugin.revision}`)) {
      throw new Error('Insane Search plugin tag or commit changed since the check; rerun the read-only check before retrying');
    }
    return {
      ok: true,
      error: '',
      check: {
        id,
        status: 'passed' as const,
        note: `tracked marketplace ${actualRevision} resolves ${plugin.ref} to checked plugin commit ${plugin.revision}`
      }
    };
  } catch (error) {
    const note = boundedNote(errorMessage(error));
    return {
      ok: false,
      error: note,
      check: { id, status: 'failed' as const, note }
    };
  }
}

async function installedInsaneVersion(
  check: ExternalComponentCheck,
  deps: ResolvedDependencies,
  checks: ExternalComponentReceipt['checks'],
  id: string
) {
  const result = await deps.run('codex', ['plugin', 'list', '--json', '--marketplace', INSANE_MARKETPLACE, '--available'], { env: deps.env, timeout: 30000 });
  checks.push(commandCheck(id, result));
  if (!result.ok) {
    return {
      ok: false,
      version: '',
      error: `${id} failed; refusing a plugin mutation without observed state: ${commandNote(result)}`
    };
  }
  try {
    const parsed = parseJsonOutput(result.stdout, 'codex plugin list');
    const version = readInstalledInsaneVersion(parsed);
    const matching = [...parsed.installed, ...arrayValue(parsed.available)].filter((item) => item?.pluginId === INSANE_PLUGIN_ID);
    const source = matching[0]?.source;
    if (matching.length !== 1 || source?.source !== 'git' || source?.url !== INSANE_PLUGIN_SOURCE
      || source?.ref !== `v${check.latest_version}`) {
      throw new Error('Codex plugin inventory does not resolve to the checked Insane Search tag and source');
    }
    return {
      ok: true,
      version,
      error: ''
    };
  } catch (error) {
    return {
      ok: false,
      version: '',
      error: `${id} returned unreadable plugin state; refusing a plugin mutation: ${errorMessage(error)}`
    };
  }
}

function baseReceipt(
  check: ExternalComponentCheck,
  outcome: ExternalComponentReceipt['outcome'],
  checks: ExternalComponentReceipt['checks'],
  rollbackHint: ExternalComponentReceipt['rollback_hint'],
  overrides: Partial<ExternalComponentReceipt> = {}
): ExternalComponentReceipt {
  return {
    schema: 'yam.external-update-receipt.v1',
    generated_at: new Date().toISOString(),
    component: check.component,
    outcome,
    previous_version: check.installed_version,
    requested_version: check.latest_version,
    installed_version: check.installed_version,
    source: check.source,
    source_revision: receiptSourceRevision(check),
    source_receipt: check.source_receipt || null,
    checks,
    rollback_hint: rollbackHint,
    side_effects: [],
    error: '',
    truth_status: outcome === 'failed' || outcome === 'manual_plugin_update_required' ? 'blocked' : 'verified',
    ...overrides
  };
}

function receiptSourceRevision(check: ExternalComponentCheck) {
  if (check.source_revision) return check.source_revision;
  if (check.component === 'yam') {
    return {
      kind: 'npm_registry_release',
      package: 'yam-flow',
      version: check.latest_version
    };
  }
  if (check.component === 'scrapling') {
    return {
      kind: 'pypi_release',
      package: 'scrapling',
      version: check.latest_version
    };
  }
  return null;
}

async function persistFailureFromCheck(check: ExternalComponentCheck, deps: ResolvedDependencies) {
  return persistReceipt(baseReceipt(check, 'failed', [{
    id: 'update_check',
    status: 'failed',
    note: check.error || 'component update check failed'
  }], genericRollback(check), {
    error: check.error || 'component update check failed'
  }), deps);
}

async function persistReceipt(receipt: ExternalComponentReceipt, deps: ResolvedDependencies) {
  receipt.generated_at = deps.now().toISOString();
  const write = await safeWriteReceipt(receipt, deps);
  if (write.error) {
    receipt.persistence = 'failed';
    receipt.receipt_error = write.error;
    receipt.truth_status = 'blocked';
  } else {
    receipt.persistence = 'written';
    receipt.receipt_path = write.path;
  }
  return receipt;
}

async function safeWriteReceipt(
  receipt: ExternalComponentReceipt,
  deps: ResolvedDependencies
): Promise<ReceiptWriteResult> {
  let temporary = '';
  try {
    await fsp.mkdir(deps.paths.receiptDir, { recursive: true });
    const name = `${safeTimestamp(deps.now())}-${receipt.component}-${randomUUID().slice(0, 8)}.json`;
    const target = path.join(deps.paths.receiptDir, name);
    assertChildPath(deps.paths.receiptDir, target, 'update receipt');
    temporary = `${target}.tmp`;
    await fsp.writeFile(temporary, `${JSON.stringify(receipt, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx'
    });
    await fsp.rename(temporary, target);
    return { path: target, error: '' };
  } catch (error) {
    if (temporary) await unlinkIfExists(temporary).catch(() => undefined);
    return { path: '', error: errorMessage(error) };
  }
}

async function validateManagedScraplingLink(deps: ResolvedDependencies) {
  const bin = deps.paths.scraplingBin;
  let stat;
  try {
    stat = await fsp.lstat(bin);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
  if (!stat.isSymbolicLink()) {
    throw new Error(`refusing to replace non-symlink Scrapling executable: ${bin}`);
  }
  const rawTarget = await fsp.readlink(bin);
  const resolvedTarget = path.resolve(path.dirname(bin), rawTarget);
  assertChildPath(deps.paths.scraplingRoot, resolvedTarget, 'existing Scrapling executable');
  if (path.basename(resolvedTarget) !== 'scrapling' || path.basename(path.dirname(resolvedTarget)) !== 'bin') {
    throw new Error(`existing Scrapling link is outside the managed versioned layout: ${bin} -> ${resolvedTarget}`);
  }
  const environmentName = path.basename(path.dirname(path.dirname(resolvedTarget)));
  if (!/^\d+(?:\.\d+){1,3}(?:-yam-[0-9a-z-]+)?$/.test(environmentName)) {
    throw new Error(`existing Scrapling environment is not versioned: ${environmentName}`);
  }
  const realRoot = await fsp.realpath(deps.paths.scraplingRoot);
  const realTarget = await fsp.realpath(resolvedTarget);
  assertChildPath(realRoot, realTarget, 'existing Scrapling real executable');
  const environmentDir = path.dirname(path.dirname(resolvedTarget));
  const markerFile = path.join(environmentDir, '.yam-scrapling-install.json');
  let marker: JsonRecord;
  try {
    marker = JSON.parse(await fsp.readFile(markerFile, 'utf8'));
  } catch {
    throw new Error(`existing Scrapling environment lacks a readable yam ownership marker: ${markerFile}`);
  }
  const markerVersion = requireStableVersion(marker?.version, 'Scrapling ownership marker version');
  if (
    marker?.schema !== 'yam.scrapling-install.v1'
    || path.resolve(String(marker?.executable || '')) !== resolvedTarget
    || extractVersion(environmentName) !== markerVersion
  ) {
    throw new Error(`existing Scrapling ownership marker does not match the executable: ${markerFile}`);
  }
  return resolvedTarget;
}

async function atomicSwitchSymlink(link: string, target: string) {
  await fsp.mkdir(path.dirname(link), { recursive: true });
  const temporary = `${link}.yam-update-${randomUUID().slice(0, 8)}`;
  await fsp.symlink(target, temporary);
  try {
    await fsp.rename(temporary, link);
  } catch (error) {
    await unlinkIfExists(temporary);
    throw error;
  }
}

async function restoreScraplingLink(link: string, previousTarget: string) {
  try {
    const current = await fsp.lstat(link);
    if (!current.isSymbolicLink()) return false;
    if (previousTarget) {
      await atomicSwitchSymlink(link, previousTarget);
    } else {
      await unlinkIfExists(link);
    }
    return true;
  } catch {
    return false;
  }
}

async function removeCreatedCandidate(candidate: string, root: string) {
  if (!candidate) return;
  assertChildPath(root, candidate, 'failed Scrapling candidate');
  await fsp.rm(candidate, { recursive: true, force: true });
}

async function readSymlinkTarget(file: string) {
  try {
    const stat = await fsp.lstat(file);
    if (!stat.isSymbolicLink()) return '';
    const target = await fsp.readlink(file);
    return path.resolve(path.dirname(file), target);
  } catch {
    return '';
  }
}

function yamRollback(previousVersion: string) {
  return {
    automatic: false,
    previous_target: previousVersion,
    guidance: previousVersion
      ? `Reinstall the exact prior package with \`npm install -g yam-flow@${previousVersion}\`, then run \`yam install\`, \`yam version\`, \`yam status\`, and \`yam doctor --json\`.`
      : 'Inspect the global npm installation before attempting a manual rollback.'
  };
}

function scraplingRollback(previousTarget: string, link: string) {
  return {
    automatic: false,
    previous_target: previousTarget,
    guidance: previousTarget
      ? `The previous environment is retained. Restore ${link} atomically to ${previousTarget}, then verify \`${link} --version\`.`
      : `No previous managed target was found. Remove only the yam-created ${link} symlink if a rollback is required.`
  };
}

function insaneRollback(previousVersion: string) {
  return {
    automatic: false,
    previous_target: previousVersion,
    guidance: 'Codex CLI has no version-pinned plugin rollback command. Do not edit `.codex/plugins/cache`; use an official Codex plugin workflow or restore a reviewed marketplace revision manually.'
  };
}

function genericRollback(check: ExternalComponentCheck) {
  if (check.component === 'yam') return yamRollback(check.installed_version);
  if (check.component === 'insane-search') return insaneRollback(check.installed_version);
  return {
    automatic: false,
    previous_target: '',
    guidance: 'No mutation was attempted because the read-only update check failed.'
  };
}

function commandCheck(id: string, result: ExternalCommandResult): ExternalComponentReceipt['checks'][number] {
  return {
    id,
    status: result.ok ? 'passed' : 'failed',
    note: commandNote(result)
  };
}

function doctorValidation(id: string, result: ExternalCommandResult) {
  if (!result.ok) {
    const note = boundedNote(`command failed: ${commandNote(result)}`);
    return {
      passed: false,
      error: note,
      check: { id, status: 'failed' as const, note }
    };
  }

  let report: JsonRecord;
  try {
    const parsed = JSON.parse(String(result.stdout || ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    report = parsed;
  } catch {
    const note = 'yam doctor returned invalid JSON';
    return {
      passed: false,
      error: note,
      check: { id, status: 'failed' as const, note }
    };
  }

  if (report.schema !== 'yam.doctor.v1') {
    const note = 'yam doctor returned an unexpected schema';
    return {
      passed: false,
      error: note,
      check: { id, status: 'failed' as const, note }
    };
  }
  if (report.ok !== true) {
    const note = doctorFailureDiagnostic(report);
    return {
      passed: false,
      error: note,
      check: { id, status: 'failed' as const, note }
    };
  }

  const note = 'yam.doctor.v1 reported ok=true';
  return {
    passed: true,
    error: '',
    check: { id, status: 'passed' as const, note }
  };
}

function doctorFailureDiagnostic(report: JsonRecord) {
  const detail = arrayValue(report.nextActionDetails).find((item) => (
    item
    && typeof item === 'object'
    && !Array.isArray(item)
    && [item.reason, item.next_action, item.nextAction, item.command].some((value) => cleanDiagnosticValue(value))
  ));
  const issue = cleanDiagnosticValue(detail?.reason) || firstDiagnosticValue(report.issues);
  const nextAction = cleanDiagnosticValue(detail?.next_action || detail?.nextAction)
    || firstDiagnosticValue(report.nextActions);
  const command = cleanDiagnosticValue(detail?.command);
  const fragments = [
    issue ? `issue: ${issue}` : '',
    nextAction ? `next: ${nextAction}` : '',
    command ? `command: ${command}` : ''
  ].filter(Boolean);
  return boundedNote(
    fragments.length
      ? `yam.doctor.v1 reported ok=false; ${fragments.join('; ')}`
      : 'yam.doctor.v1 reported ok=false'
  );
}

function firstDiagnosticValue(value: unknown) {
  return arrayValue(value).map(cleanDiagnosticValue).find(Boolean) || '';
}

function cleanDiagnosticValue(value: unknown) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function boundedNote(text: string) {
  return redactSensitiveText(String(text || '')).slice(0, 800);
}

function commandNote(result: ExternalCommandResult) {
  const text = redactSensitiveText([result.stdout, result.stderr].filter(Boolean).join('\n'));
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return (lines.slice(-4).join(' | ') || `exit ${result.status ?? 'unknown'}`).slice(0, 800);
}

async function defaultRun(command: string, args: string[], options: ExternalCommandOptions = {}): Promise<ExternalCommandResult> {
  return await new Promise((resolve) => {
    const grouped = process.platform !== 'win32';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        cwd: options.cwd || process.cwd(),
        env: options.env || process.env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: grouped,
        windowsHide: true
      });
    } catch (error) {
      resolve({ ok: false, status: null, stdout: '', stderr: redactSensitiveText(errorMessage(error)) });
      return;
    }
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    const sizes = { stdout: 0, stderr: 0 };
    let commandError: Error | undefined;
    let failure = '';
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    const signalChild = (signal: NodeJS.Signals) => {
      if (grouped && child.pid) {
        try { process.kill(-child.pid, signal); return; } catch {}
      }
      child.kill(signal);
    };
    const terminate = (reason: string) => {
      if (failure) return;
      failure = reason;
      signalChild('SIGTERM');
      hardTimer = setTimeout(() => signalChild('SIGKILL'), 3000);
    };
    const timer = setTimeout(() => terminate('command timed out'), options.timeout || 30000);
    for (const [stream, name, chunks] of [[child.stdout, 'stdout', stdout], [child.stderr, 'stderr', stderr]] as const) {
      stream.on('data', (chunk: Buffer) => {
        if (failure) return;
        sizes[name] += chunk.byteLength;
        if (sizes[name] > 8 * 1024 * 1024) terminate(`command ${name} exceeds 8 MiB limit`);
        else chunks.push(chunk);
      });
    }
    child.once('error', (error) => { commandError = error; });
    // Await closed streams/process, including after timeout; a zero status cannot cancel failure.
    child.once('close', (status, signal) => {
      clearTimeout(timer);
      clearTimeout(hardTimer);
      resolve({
        ok: status === 0 && !signal && !commandError && !failure,
        status: typeof status === 'number' ? status : null,
        stdout: redactSensitiveText(Buffer.concat(stdout).toString('utf8')),
        stderr: redactSensitiveText([
          Buffer.concat(stderr).toString('utf8'), commandError?.message, failure,
          signal ? `command terminated by ${signal}` : ''
        ].filter(Boolean).join('\n'))
      });
    });
  });
}

async function defaultFetchJson(url: string) {
  const response = await fetch(url, {
    redirect: 'error',
    credentials: 'omit',
    headers: {
      accept: 'application/json',
      'user-agent': 'yam-flow external-update-check'
    },
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new RegistryHttpError(response.status, url);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error(`empty registry response for ${url}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 1024 * 1024) throw new Error('registry metadata exceeds 1 MiB limit');
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export class RegistryHttpError extends Error {
  constructor(readonly status: number, url: string) {
    super(`HTTP ${status} for ${url}`);
  }
}

function requireYamTarball(value: unknown, version: string) {
  const expected = `${NPM_REGISTRY}yam-flow/-/yam-flow-${version}.tgz`;
  if (value !== expected) throw new Error('yam tarball must be the exact-version artifact on the official npm registry');
  return expected;
}

async function defaultProbeArtifact(url: string) {
  const response = await fetch(url, {
    method: 'HEAD',
    redirect: 'error',
    credentials: 'omit',
    headers: { 'user-agent': 'yam-flow external-update-check' },
    signal: AbortSignal.timeout(10000)
  });
  await response.body?.cancel();
  return response.status;
}

function requireStableVersion(value: unknown, label: string) {
  const version = String(value || '').trim();
  if (!/^\d+(?:\.\d+){1,3}$/.test(version)) {
    throw new Error(`${label} is not an allowed stable numeric version`);
  }
  return version;
}

function requireIntegrityValue(value: unknown, label: string) {
  const integrity = String(value || '').trim();
  if (!/^sha(?:256|384|512)-[A-Za-z0-9+/=]+$/.test(integrity)) {
    throw new Error(`${label} is missing or malformed`);
  }
  return integrity;
}

function requireGitRevision(value: unknown, label: string) {
  const revision = String(value || '').trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error(`${label} is not a 40-character Git revision`);
  return revision;
}

function pypiReleaseIntegrity(value: unknown, version: string) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Scrapling PyPI ${version} has no SHA-256 release artifact inventory`);
  }
  if (value.length > 64) {
    throw new Error(`Scrapling PyPI ${version} release artifact inventory exceeds the 64-item provenance limit`);
  }
  const artifacts = value.map((item, index) => {
    const filename = typeof item?.filename === 'string' ? item.filename.trim() : '';
    const rawSha256 = item?.digests?.sha256;
    const sha256 = typeof rawSha256 === 'string' ? rawSha256.trim().toLowerCase() : '';
    if (!filename || filename.length > 512 || /[\r\n\u0000-\u001f\u007f]/.test(filename)) {
      throw new Error(`Scrapling PyPI ${version} release artifact ${index} has a malformed filename`);
    }
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error(`Scrapling PyPI ${version} release artifact ${index} has a missing or malformed SHA-256 digest`);
    }
    return `sha256:${sha256} filename:${filename}`;
  }).sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
  if (new Set(artifacts).size !== artifacts.length) {
    throw new Error(`Scrapling PyPI ${version} release artifact inventory contains duplicates`);
  }
  return artifacts;
}

function extractVersion(text: string) {
  return String(text || '').match(/\b\d+(?:\.\d+){1,3}\b/)?.[0] || '';
}

function firstOutputLine(text: string) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
}

function compareVersions(left: string, right: string) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const delta = (a[index] || 0) - (b[index] || 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

function parseJsonOutput(text: string, label: string) {
  try {
    return JSON.parse(String(text || ''));
  } catch {
    throw new Error(`${label} did not return valid JSON`);
  }
}

function arrayValue(value: any) {
  return Array.isArray(value) ? value : [];
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function expandHome(value: string, homeDir: string) {
  return String(value || '').replace(/^~(?=$|\/)/, homeDir);
}

function safeTimestamp(date: Date) {
  return date.toISOString().replace(/[^0-9A-Za-z]/g, '').toLowerCase();
}

function isSafeMarketplaceRoot(root: string, homeDir: string) {
  const resolved = path.resolve(root);
  const marketplaceRoot = path.join(homeDir, '.codex', '.tmp', 'marketplaces');
  return resolved.startsWith(`${marketplaceRoot}${path.sep}`);
}

function assertChildPath(root: string, candidate: string, label: string) {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  if (resolvedCandidate === resolvedRoot || !resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`${label} must stay under ${resolvedRoot}`);
  }
}

async function pathExists(file: string) {
  try {
    await fsp.lstat(file);
    return true;
  } catch {
    return false;
  }
}

async function fileContains(file: string, expected: string) {
  try {
    return (await fsp.readFile(file, 'utf8')).includes(expected);
  } catch {
    return false;
  }
}

async function unlinkIfExists(file: string) {
  try {
    await fsp.unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function redactSensitiveText(text: string) {
  return String(text || '')
    .replace(/(_authToken\s*=\s*)[^\s]+/gi, '$1[redacted]')
    .replace(/\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY))\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\b(password|passwd|api[_-]?key|secret|token)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\/\/([^:\s]+):([^@\s]+)@/g, '//[redacted]@')
    .replace(/\b(npm_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/g, '[redacted-token]');
}

function firstFailureNextAction(receipts: ExternalComponentReceipt[]) {
  const receipt = receipts.find((item) => (
    item.outcome === 'failed'
    || item.outcome === 'manual_plugin_update_required'
    || item.persistence === 'failed'
  ));
  if (!receipt) return 'inspect the incomplete component inventory before retrying';
  const deepestFailedCheck = [...receipt.checks].reverse().find((check) => check.status === 'failed');
  const deepestCause = deepestFailedCheck
    ? `${deepestFailedCheck.id} failed: ${deepestFailedCheck.note}`
    : receipt.persistence === 'failed' && receipt.receipt_error
      ? `receipt persistence failed: ${receipt.receipt_error}`
      : receipt.error || `${receipt.component} update failed`;
  const persistenceContext = deepestFailedCheck && receipt.persistence === 'failed' && receipt.receipt_error
    ? `; secondary receipt persistence failure: ${receipt.receipt_error}`
    : '';
  const cause = boundedNote(`${deepestCause}${persistenceContext}`).slice(0, 420);
  const recoveryGuidance = receipt.outcome === 'manual_plugin_update_required'
    ? 'Update Insane Search through a reviewed official Codex plugin workflow; do not remove-first or edit the plugin cache directly.'
    : receipt.rollback_hint.guidance || `resolve the ${receipt.component} failure before retrying`;
  const recovery = boundedNote(recoveryGuidance).slice(0, 340);
  return boundedNote(`resolve ${receipt.component} failure: ${cause}. ${recovery}`);
}
