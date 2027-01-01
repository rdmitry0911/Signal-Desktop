// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Decides which packages may run. Nothing starts without a valid signature and
// the consent of the user, and the plugins that ship with the app are no
// exception. For one plugin id:
//   - a package in the user's directory replaces the bundled one only with the
//     same developer key and a higher version;
//   - a version older than one that has already run does not start.

import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import semver from 'semver';

import { createLogger } from '../ts/logging/log.std.ts';
import {
  PluginConsentState,
  PluginProblem,
  type PluginCapability,
  type PluginConsent,
  type PluginNetworkScope,
  type PluginPackageInfo,
  type PluginProblemInfo,
  type PluginSandboxProblemInfo,
} from '../ts/types/PluginSurface.std.ts';
import type {
  ConsentRecord,
  PluginConsentStore,
} from './PluginConsentStore.node.ts';
import type { PluginDirectory, PluginOrigin } from './PluginDiscovery.main.ts';
import type { PluginManifest } from './PluginManifest.std.ts';
import {
  formatAddress,
  getStatedScope,
  isNetworkCapability,
  parseAddress,
  parseCapability,
  toCapability,
  type NetworkAddress,
} from './PluginNetwork.node.ts';
import {
  PluginPackageError,
  copyPluginPackage,
  getKeyFingerprint,
  readPluginPackage,
  type PluginPackage,
} from './PluginPackage.node.ts';
import { checkSandbox } from './PluginSandbox.node.ts';
import {
  getInstanceDirectory,
  preparePluginDirectories,
  type PluginDirectories,
} from './PluginState.node.ts';

const log = createLogger('PluginRegistry');

const MAX_TEXT_LENGTH = 500;

/** A package that is checked, allowed and copied. */
export type RunnablePlugin = Readonly<{
  manifest: PluginManifest;
  /** The private copy; the plugin runs from here. */
  pluginDir: string;
  origin: PluginOrigin;
  /** Methods; the network addresses are in `getApprovedNetwork`. */
  approved: ReadonlyArray<string>;
  denied: ReadonlyArray<string>;
}> &
  PluginDirectories;

// A plugin that may do this looks after profiles that are not open.
const SERVES_PROFILES = 'signal/drainProfileTransport';

type Entry = Readonly<{ directory: PluginDirectory }> &
  (
    | Readonly<{ info: PluginProblemInfo; name: string }>
    // Without the bytes of the files.
    | Readonly<{
        info: null;
        package: Omit<PluginPackage, 'files' | 'signature'>;
      }>
  );
type ValidEntry = Extract<Entry, { info: null }>;

/** One line of plain text: no control characters and no direction overrides. */
function clean(text: string | undefined): string | null {
  const line = text
    ?.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim()
    .slice(0, MAX_TEXT_LENGTH);
  return line || null;
}

/** The capabilities by the name of the method, as in the grant tokens. */
export function getRequests(
  manifest: PluginManifest
): Map<string, PluginManifest['requests'][string]> {
  return new Map(
    Object.entries(manifest.requests).map(([key, request]) => [
      key.startsWith('signal/') ? key : `signal/${key}`,
      request,
    ])
  );
}

type Request = PluginManifest['requests'][string] &
  Pick<PluginCapability, 'network'>;

/** What the user is asked for: methods of Signal and network addresses. */
function getAllRequests(manifest: PluginManifest): Map<string, Request> {
  const requests = new Map<string, Request>();
  for (const [name, request] of getRequests(manifest)) {
    requests.set(name, { ...request, network: null });
  }
  for (const { host, port, ...request } of manifest.network) {
    const address = parseAddress(host, port);
    const scope = getStatedScope(address.host);
    requests.set(toCapability(address, scope), {
      ...request,
      network: { address: formatAddress(address), scope },
    });
  }
  return requests;
}

export class PluginRegistry {
  readonly #findDirectories: () => Promise<Array<PluginDirectory>>;
  readonly #consents: PluginConsentStore;
  readonly #base: string;
  readonly #instance: string | undefined;
  #entries: ReadonlyArray<Entry> = [];
  #sandboxProblem: PluginSandboxProblemInfo | null = null;

  constructor(options: {
    findDirectories: () => Promise<Array<PluginDirectory>>;
    consents: PluginConsentStore;
    /** The data directory that all profiles share. */
    base: string;
    /** The profile, in a process that runs next to the first one. */
    instance?: string;
  }) {
    this.#instance = options.instance;
    this.#findDirectories = options.findDirectories;
    this.#consents = options.consents;
    this.#base = options.base;
  }

  servesProfiles(pluginId: string): boolean {
    return this.#getValid().some(
      it =>
        it.package.manifest.plugin.id === pluginId && this.#servesProfiles(it)
    );
  }

  #servesProfiles(entry: ValidEntry): boolean {
    return this.#getCapabilities(entry).some(
      it => it.name === SERVES_PROFILES && it.isAllowed
    );
  }

  /** Private copies of the packages, only while they run. */
  get #copiesRoot(): string {
    return getInstanceDirectory(
      join(this.#base, 'plugin-copies'),
      this.#instance
    );
  }

  async load(): Promise<void> {
    // What an earlier process has left behind.
    for (const path of [
      this.#copiesRoot,
      getInstanceDirectory(join(this.#base, 'plugin-exchange'), this.#instance),
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await rm(path, { recursive: true, force: true });
    }
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const directories = await this.#findDirectories();
    const entries = await Promise.all(
      directories.map(directory => this.#read(directory))
    );
    this.#entries = this.#select(entries);
  }

  async #read(directory: PluginDirectory): Promise<Entry> {
    try {
      const { manifest, developerKey, digest } = await readPluginPackage(
        directory.path
      );
      getAllRequests(manifest); // An address that is not one makes it invalid.
      return {
        directory,
        info: null,
        package: { manifest, developerKey, digest },
      };
    } catch (error) {
      log.warn(`${directory.origin} ${directory.name}: ${String(error)}`);
      const info =
        error instanceof PluginPackageError
          ? error.info
          : { problem: PluginProblem.Invalid, detail: null };
      return { directory, info, name: directory.name };
    }
  }

  #select(entries: ReadonlyArray<Entry>): Array<Entry> {
    const result: Array<Entry> = [];
    const byId = new Map<string, Array<ValidEntry>>();
    for (const entry of entries) {
      if (entry.info != null) {
        result.push(entry);
        continue;
      }
      const { id } = entry.package.manifest.plugin;
      byId.set(id, [...(byId.get(id) ?? []), entry]);
    }

    for (const [id, candidates] of byId) {
      const bundled = candidates.find(it => it.directory.origin === 'bundled');
      const allowedKey = this.#consents.getAllowedKey(id);
      const allowed = candidates.find(
        it => it.package.developerKey === allowedKey
      );
      const key = (bundled ?? allowed ?? candidates[0])?.package.developerKey;
      let best: ValidEntry | undefined;
      for (const entry of candidates) {
        const { developerKey, manifest } = entry.package;
        if (developerKey !== key) {
          result.push(this.#block(entry, PluginProblem.OtherDeveloper, null));
        } else if (
          best == null ||
          // The bundled one comes first, so it stays when the versions are equal.
          semver.gt(
            manifest.plugin.version,
            best.package.manifest.plugin.version
          )
        ) {
          best = entry;
        }
      }
      if (best == null || key == null) {
        continue;
      }
      const highest = this.#consents.get(id, key)?.highestVersion;
      result.push(
        highest != null &&
          semver.lt(best.package.manifest.plugin.version, highest)
          ? this.#block(best, PluginProblem.OlderVersion, highest)
          : best
      );
    }
    return result;
  }

  #block(
    { directory, package: { manifest } }: ValidEntry,
    problem: PluginProblem,
    detail: string | null
  ): Entry {
    const { id, name } = manifest.plugin;
    log.warn(`${directory.origin} ${id}: ${problem} ${detail ?? ''}`);
    return { directory, info: { problem, detail }, name };
  }

  #getValid(): Array<ValidEntry> {
    return this.#entries.filter((it): it is ValidEntry => it.info == null);
  }

  #getCapabilities({
    package: { manifest, developerKey },
  }: ValidEntry): Array<PluginCapability> {
    const record = this.#consents.get(manifest.plugin.id, developerKey);
    const declared = getAllRequests(manifest);
    // Addresses that the user entered in the plugin and allowed.
    const entered = (record?.approved ?? []).flatMap(name => {
      const network = declared.has(name) ? null : parseCapability(name);
      return network ? [[name, { network }] as [string, Request]] : [];
    });
    return [...declared, ...entered].map(([name, request]) => {
      const isRequired = request.required === true;
      const isApproved = record?.approved.includes(name) ?? false;
      // Switched off as optional, but required now: the user decides again.
      const isDenied = !isRequired && (record?.denied.includes(name) ?? false);
      return {
        name,
        description: clean(request.description),
        reason: clean(request.reason),
        network: request.network,
        isRequired,
        isNew: !isApproved && !isDenied,
        isAllowed: isApproved,
      };
    });
  }

  #getState(entry: ValidEntry): PluginConsentState {
    const { manifest, developerKey } = entry.package;
    const record = this.#consents.get(manifest.plugin.id, developerKey);
    if (record == null) {
      return PluginConsentState.Waiting;
    }
    if (!record.isAllowed) {
      return PluginConsentState.Refused;
    }
    return this.#getCapabilities(entry).some(it => it.isNew)
      ? PluginConsentState.Waiting
      : PluginConsentState.Allowed;
  }

  getPackages(): Array<PluginPackageInfo> {
    return this.#entries.map(entry => {
      const { directory } = entry;
      const common = {
        key: `${directory.origin}/${directory.name}`,
        isBundled: directory.origin === 'bundled',
      };
      if (entry.info != null) {
        return {
          ...common,
          ...entry.info,
          name: clean(entry.name) ?? '?',
          state: 'blocked' as const,
        };
      }
      const { manifest, developerKey, digest } = entry.package;
      const { id, name, version } = manifest.plugin;
      return {
        ...common,
        name: clean(name) ?? id,
        state: this.#getState(entry),
        digest,
        version,
        keyFingerprint: getKeyFingerprint(developerKey),
        isOtherKey: ![undefined, developerKey].includes(
          this.#consents.getAllowedKey(id)
        ),
        isUpdate: this.#consents.get(id, developerKey)?.isAllowed ?? false,
        capabilities: this.#getCapabilities(entry),
        sandboxProblem: this.#sandboxProblem,
      };
    });
  }

  getName(pluginId: string): string {
    const manifest = this.#getValid()
      .map(it => it.package.manifest)
      .find(it => it.plugin.id === pluginId);
    return clean(manifest?.plugin.name) ?? pluginId;
  }

  /** Ids of the plugins that may start. */
  getAllowedIds(): Array<string> {
    return this.#getValid()
      .filter(
        it =>
          this.#getState(it) === PluginConsentState.Allowed &&
          // It runs in the first process, for all profiles.
          !(this.#instance != null && this.#servesProfiles(it))
      )
      .map(it => it.package.manifest.plugin.id);
  }

  /** Stores the answer for exactly the package that the user saw. */
  decide({ digest, isAllowed, capabilities }: PluginConsent): string {
    const entry = this.#getValid().find(it => it.package.digest === digest);
    if (entry == null) {
      throw new Error('the package has changed in the meantime');
    }
    const { manifest, developerKey } = entry.package;
    const declared = getAllRequests(manifest);
    const approved: Array<string> = [];
    const denied: Array<string> = [];
    for (const { name, isRequired } of this.#getCapabilities(entry)) {
      const isOn = isAllowed && capabilities.includes(name);
      if (isAllowed && isRequired && !isOn) {
        throw new Error(`${name} is required`);
      }
      if (isOn) {
        approved.push(name);
      } else if (declared.has(name)) {
        denied.push(name);
      }
    }
    this.#consents.set(manifest.plugin.id, developerKey, {
      isAllowed,
      approved,
      // After a refusal everything is asked again.
      denied: isAllowed ? denied : [],
    });
    return manifest.plugin.id;
  }

  /** The user allowed an address that they entered in the plugin. */
  allowNetwork(
    pluginId: string,
    address: NetworkAddress,
    scope: PluginNetworkScope
  ): void {
    const record = this.#getRecord(pluginId);
    if (!record?.isAllowed) {
      throw new Error('the plugin is not allowed');
    }
    const name = toCapability(address, scope);
    this.#consents.set(pluginId, record.developerKey, {
      ...record,
      approved: [...new Set([...record.approved, name])],
      denied: record.denied.filter(it => it !== name),
    });
  }

  getApprovedNetwork(pluginId: string): ReadonlyArray<string> {
    const record = this.#getRecord(pluginId);
    return record?.isAllowed ? record.approved.filter(isNetworkCapability) : [];
  }

  #getRecord(pluginId: string): ConsentRecord | undefined {
    const entry = this.#getValid().find(
      it => it.package.manifest.plugin.id === pluginId
    );
    return entry && this.#consents.get(pluginId, entry.package.developerKey);
  }

  /** Tries the sandbox. Without it nothing starts, and the user sees why. */
  async checkSandbox(): Promise<boolean> {
    this.#sandboxProblem = await checkSandbox();
    if (this.#sandboxProblem != null) {
      const { problem, detail } = this.#sandboxProblem;
      log.warn(`no sandbox: ${problem} ${detail ?? ''}`);
    }
    return this.#sandboxProblem == null;
  }

  /**
   * Checks the package again right before a start and copies the checked bytes.
   * Returns null when it may not start (any more).
   */
  async prepare(pluginId: string): Promise<RunnablePlugin | null> {
    const find = () =>
      this.#getValid().find(it => it.package.manifest.plugin.id === pluginId);
    let entry = find();
    if (entry == null) {
      return null;
    }
    let checked: PluginPackage | undefined;
    try {
      checked = await readPluginPackage(entry.directory.path);
    } catch {
      // The new state is found below.
    }
    if (checked?.digest !== entry.package.digest) {
      await this.refresh();
      entry = find();
      if (entry == null) {
        return null;
      }
      checked = await readPluginPackage(entry.directory.path);
      if (checked.digest !== entry.package.digest) {
        throw new Error('the package changes all the time');
      }
    }
    if (this.#getState(entry) !== PluginConsentState.Allowed) {
      return null;
    }
    const { manifest, developerKey } = checked;
    const capabilities = this.#getCapabilities(entry);
    this.#consents.raiseVersion(
      pluginId,
      developerKey,
      manifest.plugin.version
    );
    const names = (isAllowed: boolean) =>
      capabilities
        .filter(it => it.isAllowed === isAllowed && it.network == null)
        .map(it => it.name);
    const approved = names(true);
    return {
      ...(await preparePluginDirectories({
        base: this.#base,
        pluginId,
        developerKey,
        servesProfiles: approved.includes(SERVES_PROFILES),
        instance: this.#instance,
      })),
      manifest,
      pluginDir: await copyPluginPackage(checked, this.#copiesRoot),
      origin: entry.directory.origin,
      approved,
      denied: names(false),
    };
  }
}
