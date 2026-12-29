// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import React, { useEffect, useState } from 'react';

import { AxoButton } from '../axo/AxoButton.dom.js';
import { AxoDialog } from '../axo/AxoDialog.dom.js';
import { AxoSwitch } from '../axo/AxoSwitch.dom.js';
import { tw } from '../axo/tw.dom.js';
import {
  PluginConsentState,
  PluginNetworkScope,
  PluginProblem,
  PluginSandboxProblem,
  type PluginCapability,
  type PluginConsent,
  type PluginPackageInfo,
} from '../types/PluginSurface.std.js';
import type { LocalizerType } from '../types/Util.std.js';
import { drop } from '../util/drop.std.js';
import { missingCaseError } from '../util/missingCaseError.std.js';

type CheckedPackage = Exclude<PluginPackageInfo, { state: 'blocked' }>;

const NOTE = tw('type-body-small text-label-secondary');

function getStateText(i18n: LocalizerType, item: PluginPackageInfo): string {
  switch (item.state) {
    case PluginConsentState.Waiting:
      return i18n('icu:PluginConsent__state-waiting');
    case PluginConsentState.Allowed:
      if (item.sandboxProblem?.problem === PluginSandboxProblem.Missing) {
        return i18n('icu:PluginConsent__sandbox-missing');
      }
      return item.sandboxProblem
        ? i18n('icu:PluginConsent__sandbox-failed', {
            detail: item.sandboxProblem.detail ?? '',
          })
        : i18n('icu:PluginConsent__state-allowed');
    case PluginConsentState.Refused:
      return i18n('icu:PluginConsent__state-refused');
    case 'blocked':
      break;
    default:
      throw missingCaseError(item);
  }
  const detail = item.detail ?? '';
  switch (item.problem) {
    case PluginProblem.Unsigned:
      return i18n('icu:PluginConsent__unsigned');
    case PluginProblem.Changed:
      return i18n('icu:PluginConsent__changed', { detail });
    case PluginProblem.Invalid:
      return i18n('icu:PluginConsent__invalid');
    case PluginProblem.OtherDeveloper:
      return i18n('icu:PluginConsent__other-developer');
    case PluginProblem.OlderVersion:
      return i18n('icu:PluginConsent__older-version', { detail });
    default:
      throw missingCaseError(item.problem);
  }
}

function getScopeText(
  i18n: LocalizerType,
  scope: PluginNetworkScope | undefined
): string | null {
  switch (scope) {
    case undefined:
    case PluginNetworkScope.Internet:
      return null;
    case PluginNetworkScope.Local:
    case PluginNetworkScope.Link:
      return i18n('icu:PluginConsent__network-local');
    case PluginNetworkScope.Computer:
      return i18n('icu:PluginConsent__network-computer');
    default:
      throw missingCaseError(scope);
  }
}

function Capability({
  i18n,
  capability: { name, description, reason, network, isRequired },
  isOn,
  onChange,
}: {
  i18n: LocalizerType;
  capability: PluginCapability;
  isOn: boolean;
  onChange: (isOn: boolean) => void;
}): React.JSX.Element {
  const note = [getScopeText(i18n, network?.scope), reason]
    .filter(it => it != null)
    .join(' · ');
  const content = (
    <>
      <span dir="auto" className={tw('flex min-w-0 flex-1 flex-col')}>
        <span className={tw('type-body-medium text-label-primary')}>
          {network
            ? i18n('icu:PluginConsent__network', { address: network.address })
            : (description ?? name)}
        </span>
        {note && <span className={NOTE}>{note}</span>}
      </span>
      {isRequired ? (
        <span className={NOTE}>{i18n('icu:PluginConsent__required')}</span>
      ) : (
        <AxoSwitch.Root checked={isOn} onCheckedChange={onChange} />
      )}
    </>
  );
  const className = tw('flex items-center gap-3 py-1.5');
  return (
    <li data-testid={`PluginConsent__capability--${name}`}>
      {isRequired ? (
        <div className={className}>{content}</div>
      ) : (
        <label className={className}>{content}</label>
      )}
    </li>
  );
}

function Review({
  i18n,
  item,
  isBusy,
  onAnswer,
  onLater,
}: {
  i18n: LocalizerType;
  item: CheckedPackage;
  isBusy: boolean;
  onAnswer: (isAllowed: boolean, capabilities: Array<string>) => void;
  onLater: () => void;
}): React.JSX.Element {
  const { name, capabilities, state } = item;
  const [changes, setChanges] = useState<Readonly<Record<string, boolean>>>({});
  const isAllowed = state === PluginConsentState.Allowed;
  const isUpdate = state === PluginConsentState.Waiting && item.isUpdate;
  // What the user has already decided is asked only when nothing is new.
  const shown = isUpdate ? capabilities.filter(it => it.isNew) : capabilities;
  const isOn = (it: PluginCapability) =>
    it.isRequired || (changes[it.name] ?? (it.isNew || it.isAllowed));
  const isChanged = shown.some(it => isOn(it) !== it.isAllowed);

  const allow = () =>
    onAnswer(
      true,
      capabilities.filter(isOn).map(it => it.name)
    );

  let intro = i18n('icu:PluginConsent__asks', { plugin: name });
  if (isUpdate) {
    intro = i18n('icu:PluginConsent__asks-more', { plugin: name });
  } else if (shown.length === 0) {
    intro = i18n('icu:PluginConsent__asks-nothing', { plugin: name });
  }

  return (
    <>
      <AxoDialog.Body>
        <div className={tw('flex flex-col gap-3 pb-2')}>
          <div className={NOTE}>
            {i18n('icu:PluginConsent__version', { version: item.version })}
            {item.isBundled && ` · ${i18n('icu:PluginConsent__bundled')}`}
          </div>
          <div>
            <div className={NOTE}>{i18n('icu:PluginConsent__key')}</div>
            <div
              data-testid="PluginConsent__key"
              className={tw(
                'font-mono type-body-small wrap-break-word text-label-primary select-text'
              )}
            >
              {item.keyFingerprint}
            </div>
          </div>
          {item.isOtherKey && (
            <div
              role="alert"
              className={tw('type-body-medium text-color-label-destructive')}
            >
              {i18n('icu:PluginConsent__other-key', { plugin: name })}
            </div>
          )}
          <div
            dir="auto"
            className={tw('type-body-medium font-semibold text-label-primary')}
          >
            {intro}
          </div>
          <ul>
            {shown.map(capability => (
              <Capability
                key={capability.name}
                i18n={i18n}
                capability={capability}
                isOn={isOn(capability)}
                onChange={value =>
                  setChanges(old => ({ ...old, [capability.name]: value }))
                }
              />
            ))}
          </ul>
          {!capabilities.some(it => it.network) && (
            <div className={NOTE}>{i18n('icu:PluginConsent__no-network')}</div>
          )}
          <AxoDialog.Description>
            <span className={NOTE}>{i18n('icu:PluginConsent__warning')}</span>
          </AxoDialog.Description>
        </div>
      </AxoDialog.Body>
      <AxoDialog.Footer>
        {isAllowed ? (
          <>
            <AxoButton.Root
              variant="destructive"
              size="md"
              disabled={isBusy}
              onClick={() => onAnswer(false, [])}
            >
              {i18n('icu:PluginConsent__withdraw')}
            </AxoButton.Root>
            <AxoButton.Root
              variant="primary"
              size="md"
              disabled={isBusy || !isChanged}
              onClick={allow}
            >
              {i18n('icu:PluginConsent__save')}
            </AxoButton.Root>
          </>
        ) : (
          <>
            {state === PluginConsentState.Waiting && (
              <>
                <AxoButton.Root
                  variant="borderless-secondary"
                  size="md"
                  onClick={onLater}
                >
                  {i18n('icu:PluginConsent__later')}
                </AxoButton.Root>
                <AxoButton.Root
                  variant="secondary"
                  size="md"
                  disabled={isBusy}
                  onClick={() => onAnswer(false, [])}
                >
                  {i18n('icu:PluginConsent__refuse')}
                </AxoButton.Root>
              </>
            )}
            <AxoButton.Root
              variant="primary"
              size="md"
              disabled={isBusy}
              onClick={allow}
            >
              {i18n('icu:PluginConsent__allow')}
            </AxoButton.Root>
          </>
        )}
      </AxoDialog.Footer>
    </>
  );
}

export type PropsType = Readonly<{
  i18n: LocalizerType;
  packages: ReadonlyArray<PluginPackageInfo>;
  /** Opened by the app itself: go to the questions and close after them. */
  isAsking: boolean;
  sendConsent: (consent: PluginConsent) => Promise<void>;
  onClose: () => void;
}>;

function findWaiting(
  packages: ReadonlyArray<PluginPackageInfo>,
  exceptKey: string | null = null
): string | null {
  return (
    packages.find(
      it => it.state === PluginConsentState.Waiting && it.key !== exceptKey
    )?.key ?? null
  );
}

/** Lists the installed plugins and lets the user decide about each. */
export function PluginConsentDialog({
  i18n,
  packages,
  isAsking,
  sendConsent,
  onClose,
}: PropsType): React.JSX.Element {
  const [key, setKey] = useState<string | null>(() =>
    isAsking ? findWaiting(packages) : null
  );
  const [isBusy, setIsBusy] = useState(false);
  const [isFailed, setIsFailed] = useState(false);
  const selected = packages.find(it => it.key === key);
  const review = selected?.state === 'blocked' ? undefined : selected;

  useEffect(() => setIsFailed(false), [key]);

  const answer = async (
    item: CheckedPackage,
    isAllowed: boolean,
    capabilities: Array<string>
  ) => {
    setIsBusy(true);
    try {
      await sendConsent({ digest: item.digest, isAllowed, capabilities });
      const next = isAsking ? findWaiting(packages, item.key) : null;
      setKey(next);
      if (isAsking && next == null) {
        onClose();
      }
    } catch {
      setIsFailed(true);
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <AxoDialog.Root open onOpenChange={onClose}>
      <AxoDialog.Content
        size="md"
        escape="cancel-is-noop"
        disableMissingAriaDescriptionWarning={review == null}
      >
        <AxoDialog.Header>
          {review && (
            <AxoDialog.Back
              aria-label={i18n('icu:PluginConsent__back')}
              onClick={() => setKey(null)}
            />
          )}
          <AxoDialog.Title>
            {review && review.state !== PluginConsentState.Allowed
              ? i18n('icu:PluginConsent__ask', { plugin: review.name })
              : (review?.name ?? i18n('icu:PluginConsent__title'))}
          </AxoDialog.Title>
          <AxoDialog.Close aria-label={i18n('icu:close')} />
        </AxoDialog.Header>
        {isFailed && (
          <div
            role="alert"
            className={tw('px-6 type-body-medium text-color-label-destructive')}
          >
            {i18n('icu:PluginConsent__failed')}
          </div>
        )}
        {review ? (
          <Review
            // The switches belong to exactly this package.
            key={review.digest}
            i18n={i18n}
            item={review}
            isBusy={isBusy}
            onAnswer={(isAllowed, capabilities) =>
              drop(answer(review, isAllowed, capabilities))
            }
            onLater={onClose}
          />
        ) : (
          <AxoDialog.Body>
            <ul className={tw('flex flex-col gap-2 pb-4')}>
              {packages.map(item => (
                <li
                  key={item.key}
                  data-testid={`PluginConsent__package--${item.key}`}
                  className={tw('flex items-center gap-3 py-1')}
                >
                  <span
                    dir="auto"
                    className={tw('flex min-w-0 flex-1 flex-col')}
                  >
                    <span
                      className={tw(
                        'type-body-medium wrap-break-word text-label-primary'
                      )}
                    >
                      {item.name}
                    </span>
                    <span className={NOTE}>{getStateText(i18n, item)}</span>
                  </span>
                  {item.state !== 'blocked' && (
                    <AxoButton.Root
                      variant="secondary"
                      size="sm"
                      onClick={() => setKey(item.key)}
                    >
                      {i18n('icu:PluginConsent__review')}
                    </AxoButton.Root>
                  )}
                </li>
              ))}
            </ul>
          </AxoDialog.Body>
        )}
      </AxoDialog.Content>
    </AxoDialog.Root>
  );
}
