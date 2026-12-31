// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Rinq Desktop mounted-runtime resource registry.
//
// Closure: rinq-desktop-remount-substrate-extension-required v2 (plan §1.5.1).
// Reference doc:
//   Signal-plugin/commit-approval/contracts/CONTRACT_CLOSURE_rinq-desktop-remount-substrate-extension-required.md
//   (C-DESKTOP-REMOUNT-SUBSTRATE-RESOURCE-REGISTRY).
//
// Pure substrate primitive — NO multi-profile product policy lives here.
// The donor wires a process-singleton `MountedRuntime` instance at startup
// (after the default-profile pointer is resolved), registers real
// per-profile resources (e.g. Option β `RinqDonorAuditWriter`), and routes
// the `signal/remountProfile` SPP request through `swap()`. The 4 audit-log
// markers required by contract §4 C-DESKTOP-REMOUNT-SUBSTRATE-EVENT-ORDERING
// are emitted by the donor host handler + this swap implementation.
//
// swap() semantics (contract §4):
//   - Invalid target (empty string / wrong type) → return false, no marker
//     beyond `swap_aborted`, no resource churn.
//   - Empty registered-resource list → return false (`swap_aborted reason=
//     no_registered_resources`); identity-only swap explicitly forbidden by
//     C-DESKTOP-REMOUNT-SUBSTRATE-IDENTITY-INSUFFICIENT.
//   - Same target as current → idempotent no-op, return true; emits a
//     `swap no-op` marker only.
//   - Normal swap: close-all (best-effort; log warnings, never throw) →
//     factory-rebind + open() each resource in registration order →
//     update mounted id + emit `mounted_profile_changed` marker.
//   - Open() failure during phase 2 → rollback: close any partial new
//     instances + factory-rebind + open the PRIOR profile's resources;
//     emit `swap_failed`. Mounted id remains the prior profile.

export type ProfileResource = {
  /** Acquire backing handles (file locks, open file, etc.) for the
   *  currently-bound profile. Idempotent for the same profileId; throws
   *  on real failure (substrate aborts swap and rolls back). */
  open(): Promise<void>;
  /** Release backing handles. Must NOT throw on already-closed instances
   *  (close-all is best-effort during swap). */
  close(): Promise<void>;
  /** Profile id this resource instance is currently bound to.
   *  Set at construction time via factory(profileId). */
  getMountedProfileId(): string;
};

export type ProfileResourceFactory<T extends ProfileResource> = (
  profileId: string
) => T;

type RegisteredResource = {
  name: string;
  factory: ProfileResourceFactory<ProfileResource>;
  current: ProfileResource | null;
};

export type MountedRuntime = {
  register<T extends ProfileResource>(
    name: string,
    factory: ProfileResourceFactory<T>
  ): Promise<void>;
  swap(targetProfileId: string, reason: string): Promise<boolean>;
  getMountedProfileId(): string;
  getResource(name: string): ProfileResource | undefined;
};

export class MountedRuntimeImpl implements MountedRuntime {
  private readonly resources: Array<RegisteredResource> = [];
  private mountedProfileId: string;
  private readonly logger: {
    info: (s: string) => void;
    warn: (s: string) => void;
  };

  constructor(
    initialProfileId: string,
    logger: { info: (s: string) => void; warn: (s: string) => void }
  ) {
    this.mountedProfileId = initialProfileId;
    this.logger = logger;
    this.logger.info(
      `MountedRuntime: initialized mounted_profile=${initialProfileId}`
    );
  }

  async register<T extends ProfileResource>(
    name: string,
    factory: ProfileResourceFactory<T>
  ): Promise<void> {
    if (this.resources.some(r => r.name === name)) {
      throw new Error(
        `MountedRuntime.register: duplicate resource name "${name}"`
      );
    }
    const initial = factory(this.mountedProfileId);
    await initial.open();
    this.resources.push({
      name,
      factory: factory,
      current: initial,
    });
    this.logger.info(
      `MountedRuntime: registered resource=${name} profile=${this.mountedProfileId}`
    );
  }

  async swap(targetProfileId: string, reason: string): Promise<boolean> {
    if (!targetProfileId || typeof targetProfileId !== 'string') {
      this.logger.warn(`MountedRuntime: swap_aborted reason=invalid_target`);
      return false;
    }
    if (this.resources.length === 0) {
      // C-DESKTOP-REMOUNT-SUBSTRATE-IDENTITY-INSUFFICIENT — identity-only
      // swap with no registered resources is explicitly forbidden.
      this.logger.warn(
        `MountedRuntime: swap_aborted reason=no_registered_resources`
      );
      return false;
    }
    const prev = this.mountedProfileId;
    if (prev === targetProfileId) {
      this.logger.info(
        `MountedRuntime: swap no-op mounted_profile=${targetProfileId} reason=${reason}`
      );
      return true;
    }
    this.logger.info(
      `MountedRuntime: swap_start prev=${prev} next=${targetProfileId} reason=${reason}`
    );

    // Phase 1: close all current resources (best-effort).
    for (const r of this.resources) {
      if (r.current) {
        try {
          await r.current.close();
        } catch (err) {
          this.logger.warn(
            `MountedRuntime: close warning resource=${r.name} err=${String(err)}`
          );
        }
      }
    }

    // Phase 2: factory-rebind + open() each resource for the target profile.
    const newInstances: Array<{
      r: RegisteredResource;
      instance: ProfileResource;
    }> = [];
    let openError: Error | null = null;
    for (const r of this.resources) {
      try {
        const next = r.factory(targetProfileId);
        await next.open();
        newInstances.push({ r, instance: next });
      } catch (err) {
        openError = err instanceof Error ? err : new Error(String(err));
        break;
      }
    }

    if (openError) {
      this.logger.warn(
        `MountedRuntime: swap_failed prev=${prev} target=${targetProfileId} error=${openError.message}`
      );
      // Rollback: close partial new instances + reopen prior profile's resources.
      for (const { instance } of newInstances) {
        try {
          await instance.close();
        } catch {
          /* best-effort */
        }
      }
      for (const r of this.resources) {
        try {
          const restored = r.factory(prev);
          await restored.open();
          r.current = restored;
        } catch (rollErr) {
          this.logger.warn(
            `MountedRuntime: rollback open failed resource=${r.name} err=${String(rollErr)}`
          );
        }
      }
      // Mounted id remains prev — no `mounted_profile_changed` marker emitted.
      return false;
    }

    // Phase 3: commit new bindings + update mounted-id + emit success marker.
    for (const { r, instance } of newInstances) {
      r.current = instance;
    }
    this.mountedProfileId = targetProfileId;
    this.logger.info(
      `MountedRuntime: mounted_profile_changed prev=${prev} next=${targetProfileId} reason=${reason}`
    );
    return true;
  }

  getMountedProfileId(): string {
    return this.mountedProfileId;
  }

  getResource(name: string): ProfileResource | undefined {
    return this.resources.find(r => r.name === name)?.current ?? undefined;
  }
}

// Process-singleton holder. The Shape B harness consults `getMountedRuntime`
// to inspect post-swap state without re-importing this module.
let _mountedRuntime: MountedRuntimeImpl | null = null;

export function getMountedRuntime(): MountedRuntimeImpl | null {
  return _mountedRuntime;
}

export function createMountedRuntime(
  initialProfileId: string,
  logger: { info: (s: string) => void; warn: (s: string) => void }
): MountedRuntimeImpl {
  _mountedRuntime = new MountedRuntimeImpl(initialProfileId, logger);
  return _mountedRuntime;
}

// Test-only reset hook for the Shape B harness — clears the singleton so a
// repeated harness invocation (Phase 1+2 then Phase 3 in the same process)
// boots a fresh runtime. Not exported for production callsites.
export function __resetMountedRuntimeForTests(): void {
  _mountedRuntime = null;
}
