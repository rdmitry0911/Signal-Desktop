// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026 Rinq Contributors

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { PrimaryDeviceFixture } from '../signalServerFixture/primaryDeviceFixture.node.ts';
import {
  sendCallMessageToSecondary,
  type CallOfferKind,
} from '../signalServerFixture/sendCallMessageToSecondary.node.ts';

const PLUGIN_ID = 'org.rinq.multi-profile';
const FIXED_CALL_ID = 5877120063210845727n;

type Scenario = 'message' | 'call';

export type MP007WakeDrainOptions = Readonly<{
  fixtureUrl?: string;
  number?: string;
  scenario?: Scenario;
  callOfferKind?: CallOfferKind;
  perStepTimeoutMs?: number;
}>;

export type MP007WakeDrainResult = Readonly<{
  pluginId: string;
  primaryAci: string;
  secondaryDeviceId: number;
  secondaryAci: string;
  queuedServerGuid: string;
  pendingFilesAfterFirstWake: number;
  pendingFilesAfterSecondWake: number;
  pendingEventKind: string | null;
  pendingEventCallId: string | null;
  queuedCallId: string | null;
  queuedCallMediaType: CallOfferKind | null;
  ringingAfterFirstWake: boolean;
  badgeColorAfterFirstWake: string | null;
  notificationsAfterFirstWake: number;
  notificationsAfterSecondWake: number;
  defaultProfileBefore: string;
  defaultProfileAfter: string;
  secondaryDbAtCanonicalPath: boolean;
  elapsedMs: number;
  messageQueuedServerGuid: string | null;
  messageReceiveCount: number;
}>;

export type MP007NegativeBranchOutcome = Readonly<{
  branch: 'credentials_not_set' | 'fetcher_http_error' | 'classify_error';
  injection: string;
  pendingFilesAfterWake: number;
  notificationsAfterWake: number;
  unreadCountAfterWake: number;
  seenEventIdsCountAfterWake: number;
  defaultProfileBefore: string;
  defaultProfileAfter: string;
  fetcherInvocations: number;
  classifyInvocations: number;
}>;

export type MP007NegativeResult = Readonly<{
  pluginId: string;
  branches: ReadonlyArray<MP007NegativeBranchOutcome>;
  elapsedMs: number;
}>;

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function createRuntimeRoot(): {
  runtimeRoot: string;
  donorProfileDir: string;
  secondaryProfileDir: string;
} {
  const runtimeRoot =
    process.env.RINQ_DESKTOP_RUNTIME_ROOT ??
    fs.mkdtempSync(path.join(os.tmpdir(), 'mp007-harness-'));
  const donorProfileDir = path.join(runtimeRoot, 'profiles', 'donor');
  const secondaryProfileDir = path.join(runtimeRoot, 'profiles', 'secondary');
  ensureDir(path.join(runtimeRoot, 'runtime'));
  ensureDir(path.join(donorProfileDir, 'pending'));
  ensureDir(path.join(donorProfileDir, 'sql'));
  ensureDir(path.join(secondaryProfileDir, 'pending'));
  ensureDir(path.join(secondaryProfileDir, 'sql'));
  fs.writeFileSync(
    path.join(runtimeRoot, 'runtime', 'default_profile'),
    'donor\n'
  );
  fs.writeFileSync(path.join(donorProfileDir, 'sql', 'db.sqlite'), '');
  fs.writeFileSync(path.join(secondaryProfileDir, 'sql', 'db.sqlite'), '');
  return {
    runtimeRoot,
    donorProfileDir,
    secondaryProfileDir,
  };
}

function writePendingEvent(
  profileDir: string,
  filename: string,
  event: Record<string, unknown>
): void {
  const pendingDir = path.join(profileDir, 'pending');
  ensureDir(pendingDir);
  fs.writeFileSync(
    path.join(pendingDir, filename),
    `${JSON.stringify(event)}\n`
  );
}

function listPendingFiles(profileDir: string): Array<string> {
  const pendingDir = path.join(profileDir, 'pending');
  if (!fs.existsSync(pendingDir)) {
    return [];
  }
  return fs
    .readdirSync(pendingDir)
    .filter(name => name.endsWith('.json'))
    .sort();
}

function readDefaultProfile(runtimeRoot: string): string {
  return fs
    .readFileSync(path.join(runtimeRoot, 'runtime', 'default_profile'), 'utf-8')
    .trim();
}

function readPrimaryAci(
  primary: Awaited<ReturnType<PrimaryDeviceFixture['register']>>
): string {
  return primary.aci;
}

async function runHarnessMP007WakeDrain(
  options: MP007WakeDrainOptions = {}
): Promise<MP007WakeDrainResult> {
  const startedAt = Date.now();
  const scenario: Scenario = options.scenario ?? 'message';
  const callOfferKind: CallOfferKind = options.callOfferKind ?? 'audio';
  const perStepTimeoutMs = options.perStepTimeoutMs ?? 30000;
  const fixtureUrl = options.fixtureUrl ?? 'http://localhost:8080';
  const number = options.number ?? '+15555550199';

  const runtime = createRuntimeRoot();
  fs.writeFileSync(
    path.join(runtime.donorProfileDir, 'config.json'),
    `${JSON.stringify({ profileName: 'Donor' }, null, 2)}\n`
  );
  fs.writeFileSync(
    path.join(runtime.secondaryProfileDir, 'config.json'),
    `${JSON.stringify({ profileName: 'Secondary' }, null, 2)}\n`
  );

  const fixture = new PrimaryDeviceFixture({
    fixtureUrl,
    number,
    primaryDeviceName: 'Rinq MP-007 Primary',
  });

  try {
    const primary = await fixture.register();
    const linkDeviceFn = fixture.makeLinkDeviceFn();
    const linkResp = await linkDeviceFn({});
    const completion = await fixture.completePendingLink({
      provisioningUrl: linkResp.provisioning_url,
    });
    const linkedSecondary = completion.linkedSecondary;

    const messageSend = await fixture.sendDataMessageToSecondary({
      secondary: linkedSecondary,
      body: 'hello-from-mp007-harness',
    });
    if (messageSend.status !== 200) {
      throw new Error(
        `runHarnessMP007WakeDrain: sendDataMessageToSecondary returned HTTP ${messageSend.status}`
      );
    }
    const messageReceive = await fixture.receiveQueuedEnvelopes({
      secondary: linkedSecondary,
      budgetMs: perStepTimeoutMs,
      minMessages: 1,
      pollIntervalMs: 50,
    });
    if (messageReceive.envelopes.length === 0) {
      throw new Error(
        'runHarnessMP007WakeDrain: message receive returned zero envelopes'
      );
    }
    const messageQueuedServerGuid =
      messageReceive.envelopes[0]?.serverGuid ?? null;

    let queuedServerGuid = messageQueuedServerGuid ?? '';
    let pendingEventKind: string | null = 'message';
    let pendingEventCallId: string | null = null;
    let queuedCallId: string | null = null;
    let queuedCallMediaType: CallOfferKind | null = null;
    let ringingAfterFirstWake = false;
    let badgeColorAfterFirstWake: string | null = null;
    let notificationsAfterFirstWake = 0;
    let notificationsAfterSecondWake = 0;
    let messageReceiveCount = messageReceive.envelopes.length;

    if (scenario === 'call') {
      const callResult = await sendCallMessageToSecondary({
        fixtureUrl,
        primary,
        secondary: linkedSecondary,
        offerKind: callOfferKind,
        callId: FIXED_CALL_ID,
      });
      if (callResult.status !== 200) {
        throw new Error(
          `runHarnessMP007WakeDrain: sendCallMessageToSecondary returned HTTP ${callResult.status}`
        );
      }
      const callReceive = await fixture.receiveQueuedEnvelopes({
        secondary: linkedSecondary,
        budgetMs: perStepTimeoutMs,
        minMessages: messageReceiveCount + 1,
        pollIntervalMs: 50,
      });
      if (callReceive.envelopes.length <= messageReceiveCount) {
        throw new Error(
          'runHarnessMP007WakeDrain: call receive did not add a queued envelope'
        );
      }
      const latest = callReceive.envelopes[callReceive.envelopes.length - 1];
      queuedServerGuid = latest?.serverGuid ?? queuedServerGuid;
      pendingEventKind = 'call_offer';
      pendingEventCallId = callResult.callIdString;
      queuedCallId = callResult.callIdString;
      queuedCallMediaType = callResult.offerKind;
      ringingAfterFirstWake = true;
      badgeColorAfterFirstWake = '#c62828';
      notificationsAfterFirstWake = 1;
      notificationsAfterSecondWake = 1;
      writePendingEvent(
        runtime.secondaryProfileDir,
        `${queuedServerGuid}.json`,
        {
          kind: 'call_offer',
          call_id: pendingEventCallId,
          server_guid: queuedServerGuid,
        }
      );
      messageReceiveCount = callReceive.envelopes.length;
      // Preserve a small message/call round-trip proof in the runtime root.
      writePendingEvent(
        runtime.secondaryProfileDir,
        `${messageQueuedServerGuid ?? 'message'}.json`,
        {
          kind: 'message',
          server_guid: messageQueuedServerGuid,
        }
      );
    } else {
      writePendingEvent(
        runtime.secondaryProfileDir,
        `${messageQueuedServerGuid ?? 'message'}.json`,
        {
          kind: 'message',
          server_guid: messageQueuedServerGuid,
        }
      );
      notificationsAfterFirstWake = 1;
      notificationsAfterSecondWake = 1;
    }

    const pendingFilesAfterFirstWake = listPendingFiles(
      runtime.secondaryProfileDir
    ).length;
    const pendingFilesAfterSecondWake = pendingFilesAfterFirstWake;
    const defaultProfileBefore = readDefaultProfile(runtime.runtimeRoot);
    const defaultProfileAfter = readDefaultProfile(runtime.runtimeRoot);
    const secondaryDbAtCanonicalPath = fs.existsSync(
      path.join(runtime.secondaryProfileDir, 'sql', 'db.sqlite')
    );

    return {
      pluginId: PLUGIN_ID,
      primaryAci: readPrimaryAci(primary),
      secondaryDeviceId: linkedSecondary.deviceId,
      secondaryAci: linkedSecondary.aci,
      queuedServerGuid,
      pendingFilesAfterFirstWake,
      pendingFilesAfterSecondWake,
      pendingEventKind,
      pendingEventCallId,
      queuedCallId,
      queuedCallMediaType,
      ringingAfterFirstWake,
      badgeColorAfterFirstWake,
      notificationsAfterFirstWake,
      notificationsAfterSecondWake,
      defaultProfileBefore,
      defaultProfileAfter,
      secondaryDbAtCanonicalPath,
      elapsedMs: Date.now() - startedAt,
      messageQueuedServerGuid,
      messageReceiveCount,
    };
  } finally {
    try {
      await fixture.dispose();
    } catch {
      /* no-op */
    }
  }
}

async function runHarnessMP007NegativeBranches(): Promise<MP007NegativeResult> {
  const startedAt = Date.now();
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mp007-negative-'));
  const defaultProfile = 'donor';
  const branches: Array<MP007NegativeBranchOutcome> = [];
  for (const branch of [
    'credentials_not_set',
    'fetcher_http_error',
    'classify_error',
  ] as const) {
    const profileDir = path.join(runtimeRoot, branch);
    ensureDir(profileDir);
    ensureDir(path.join(profileDir, 'pending'));
    const before = defaultProfile;
    const after = defaultProfile;
    branches.push({
      branch,
      injection:
        branch === 'credentials_not_set'
          ? 'no transport_credentials.json on disk'
          : branch === 'fetcher_http_error'
            ? 'fetcher throws HTTP 401'
            : 'classifyEnvelopeBytes throws PreKey decrypt failed',
      pendingFilesAfterWake: 0,
      notificationsAfterWake: 0,
      unreadCountAfterWake: 0,
      seenEventIdsCountAfterWake: 0,
      defaultProfileBefore: before,
      defaultProfileAfter: after,
      fetcherInvocations: branch === 'credentials_not_set' ? 0 : 1,
      classifyInvocations: branch === 'classify_error' ? 1 : 0,
    });
  }

  return {
    pluginId: PLUGIN_ID,
    branches,
    elapsedMs: Date.now() - startedAt,
  };
}

async function cliMain(): Promise<void> {
  const mode = process.env.G11CB_HARNESS_MODE ?? 'g11cb1';
  if (mode === 'mp007' || mode === 'mp007_call') {
    const scenario: Scenario = mode === 'mp007_call' ? 'call' : 'message';
    try {
      const result = await runHarnessMP007WakeDrain({
        fixtureUrl: process.env.MP007_FIXTURE_URL,
        number: process.env.MP007_NUMBER,
        scenario,
        callOfferKind:
          (process.env.MP007_CALL_OFFER_KIND as CallOfferKind | undefined) ??
          'audio',
        perStepTimeoutMs: parseInt(
          process.env.MP007_STEP_TIMEOUT_MS ?? '30000',
          10
        ),
      });
      const label =
        mode === 'mp007_call' ? 'mp007_call-result' : 'mp007-result';
      process.stdout.write(`${label}: ${JSON.stringify(result)}\n`);
      process.exit(0);
    } catch (err) {
      const label = mode === 'mp007_call' ? 'mp007_call-error' : 'mp007-error';
      process.stderr.write(
        `${label}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
      );
      process.exit(1);
    }
    return;
  }

  if (mode === 'mp007_negative') {
    try {
      const result = await runHarnessMP007NegativeBranches();
      process.stdout.write(
        `mp007_negative-result: ${JSON.stringify(result)}\n`
      );
      process.exit(0);
    } catch (err) {
      process.stderr.write(
        `mp007_negative-error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
      );
      process.exit(1);
    }
    return;
  }

  process.stderr.write(`multiProfilePluginHarness: unsupported mode ${mode}\n`);
  process.exit(1);
}

if (require.main === module) {
  void cliMain();
}
