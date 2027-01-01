// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';

import type { LocalizerType } from '../types/Util.std.ts';
import type {
  PluginActionResult,
  PluginUi,
  PluginUiColor,
  PluginUiNode,
  PluginUiParams,
  PluginRenderResult,
} from '../types/PluginSurface.std.ts';
import { isErrorText } from '../types/PluginSurface.std.ts';
import { AxoButton } from '@signalapp/axo/AxoButton';
import { AxoSymbol } from '@signalapp/axo/AxoSymbol';
import { tw } from '@signalapp/axo/tw';
import { drop } from '../util/drop.std.ts';
import { missingCaseError } from '../util/missingCaseError.std.ts';

type RunAction = (method: string, params: PluginUiParams) => void;

const TEXT_STYLES = {
  title: tw('type-title-medium text-primary'),
  subtitle: tw('type-body-medium font-semibold text-primary'),
  body: tw('type-body-medium text-primary'),
  caption: tw('type-body-small text-secondary'),
  monospace: tw('font-mono type-body-small text-primary'),
};

const BUTTON_VARIANTS = {
  primary: 'strong-primary',
  secondary: 'strong-secondary',
  danger: 'strong-destructive',
  ghost: 'implied-primary',
} as const;

const COLORS: Record<PluginUiColor, string> = {
  green: tw('bg-affirmative'),
  yellow: tw('bg-warning-bright'),
  red: tw('bg-destructive'),
  gray: tw('bg-secondary'),
};

function Indicator({ color }: { color: PluginUiColor }): React.JSX.Element {
  return (
    <span
      data-testid={`PluginPanel__indicator--${color}`}
      className={`${tw('inline-block size-2.5 shrink-0 rounded-full')} ${COLORS[color]}`}
    />
  );
}

/** The plugin page may be scrolled down when something fails. */
function ErrorText({ value }: { value: string }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: 'nearest' });
  }, []);
  return (
    <div
      ref={ref}
      role="alert"
      data-testid="PluginPanel__error"
      className={tw(
        'flex max-w-120 items-start gap-2 rounded-lg border border-(--axo-color-deprecated-border-error) p-3 type-body-medium font-semibold text-destructive'
      )}
    >
      <AxoSymbol.InlineGlyph symbol="error-triangle" label={null} />
      <span
        dir="auto"
        className={tw('min-w-0 wrap-break-word whitespace-pre-wrap')}
      >
        {value}
      </span>
    </div>
  );
}

const BAR_COLORS: Record<PluginUiColor, string> = {
  ...COLORS,
  gray: tw('bg-accent'),
};

function Bar({
  color,
  label,
  progress,
}: {
  color: PluginUiColor;
  label: string | undefined;
  progress: number;
}): React.JSX.Element {
  const labelId = useId();
  return (
    <div className={tw('flex w-120 max-w-full flex-col gap-2 tabular-nums')}>
      <span id={labelId} dir="auto" className={TEXT_STYLES.body}>
        {label}
      </span>
      <div
        role="progressbar"
        aria-labelledby={labelId}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress}
        aria-valuetext={label}
        data-testid={`PluginPanel__progress--${color}`}
        className={tw('h-2 w-full overflow-hidden rounded-full bg-secondary')}
      >
        <div
          className={`${tw('h-full rounded-full transition-[width] duration-200')} ${BAR_COLORS[color]}`}
          style={{ width: `${progress}%` }}
        />
      </div>
    </div>
  );
}

type NodeProps = Readonly<{
  i18n: LocalizerType;
  node: PluginUiNode;
  disabled: boolean;
  inputs: Readonly<Record<string, string>>;
  onInput: (name: string, value: string) => void;
  onAction: RunAction;
}>;

// Everything from the plugin becomes a text node or an input value: no HTML, no
// links, no images and no class names.
function Node({ node, ...rest }: NodeProps): React.JSX.Element {
  const { i18n, disabled, inputs, onInput, onAction } = rest;
  const renderChildren = (children: ReadonlyArray<PluginUiNode>) =>
    children.map((child, index) => (
      // The plugin sends a new tree each time; positions are the only identity.
      // eslint-disable-next-line react/no-array-index-key
      <Node key={index} node={child} {...rest} />
    ));

  switch (node.type) {
    case 'vstack':
      return (
        <div
          className={tw('flex min-w-0 flex-col')}
          style={{ gap: node.spacing }}
        >
          {renderChildren(node.children)}
        </div>
      );
    case 'hstack':
      return (
        <div
          className={tw('flex min-w-0 items-center')}
          style={{ gap: node.spacing }}
        >
          {renderChildren(node.children)}
        </div>
      );
    case 'grid':
      return (
        <div
          className={tw('grid gap-2')}
          style={{ gridTemplateColumns: `repeat(${node.columns}, 1fr)` }}
        >
          {renderChildren(node.children)}
        </div>
      );
    case 'text':
      if (isErrorText(node.color)) {
        return <ErrorText key={node.value} value={node.value} />;
      }
      return (
        <span
          dir="auto"
          className={`${tw('min-w-0 wrap-break-word whitespace-pre-wrap')} ${TEXT_STYLES[node.style ?? 'body']}`}
        >
          {node.value}
        </span>
      );
    case 'button': {
      const { action } = node;
      // In a column as wide as an input. A flex container of its own, because the
      // class names of the button are fixed.
      return (
        <div className={tw('flex max-w-120 flex-col')}>
          <AxoButton.Root
            variant={BUTTON_VARIANTS[node.style ?? 'secondary']}
            size="md"
            disabled={disabled}
            onClick={() =>
              onAction(
                action.method,
                action.type === 'submit' ? inputs : (action.params ?? {})
              )
            }
          >
            {node.title}
          </AxoButton.Root>
        </div>
      );
    }
    case 'input':
      return (
        <input
          className={tw(
            'w-full max-w-120 rounded-lg border border-primary bg-surface-primary px-3 py-1.5 type-body-medium text-primary placeholder:text-placeholder'
          )}
          type={
            {
              text: 'text',
              phone: 'tel',
              number: 'number',
              password: 'password',
            }[node.input_type ?? 'text']
          }
          aria-label={node.placeholder}
          autoComplete="off"
          name={node.name}
          placeholder={node.placeholder}
          spellCheck={false}
          value={inputs[node.name] ?? ''}
          onChange={event => onInput(node.name, event.target.value)}
        />
      );
    case 'list':
      return (
        <ul className={tw('flex flex-col gap-2')}>
          {node.items.map(({ title, subtitle, indicator, action }, index) => (
            // eslint-disable-next-line react/no-array-index-key
            <li key={index} className={tw('flex items-center gap-2')}>
              {indicator && <Indicator color={indicator} />}
              <span className={tw('flex min-w-0 flex-1 flex-col')}>
                <span className={TEXT_STYLES.body}>{title}</span>
                {subtitle && (
                  <span className={TEXT_STYLES.caption}>{subtitle}</span>
                )}
              </span>
              {action && (
                <AxoButton.Root
                  variant="strong-secondary"
                  size="sm"
                  disabled={disabled}
                  aria-label={i18n('icu:PluginPanel__choose-row', { title })}
                  onClick={() => onAction(action.method, action.params ?? {})}
                >
                  {i18n('icu:PluginPanel__choose')}
                </AxoButton.Root>
              )}
            </li>
          ))}
        </ul>
      );
    case 'indicator':
      if (node.progress != null) {
        return (
          <Bar color={node.color} label={node.label} progress={node.progress} />
        );
      }
      return (
        <span className={tw('flex items-center gap-2')}>
          <Indicator color={node.color} />
          {node.label && (
            <span className={TEXT_STYLES.caption}>{node.label}</span>
          )}
        </span>
      );
    case 'divider':
      return <hr className={tw('w-full border-secondary')} />;
    case 'spacer':
      return <span className={tw('flex-1')} />;
    default:
      throw missingCaseError(node);
  }
}

/** The start values of all inputs, by name. */
function getInputs(node: PluginUiNode): Record<string, string> {
  if (node.type === 'input') {
    return { [node.name]: node.value ?? '' };
  }
  return 'children' in node
    ? Object.assign({}, ...node.children.map(getInputs))
    : {};
}

export type PropsType = Readonly<{
  i18n: LocalizerType;
  render: () => Promise<PluginRenderResult>;
  runAction: (
    method: string,
    params: PluginUiParams
  ) => Promise<PluginActionResult>;
  /** Calls back when the plugin may have something new to show. */
  onChanged: (callback: () => void) => () => void;
}>;

/** Shows one surface of a plugin and asks for it again after every action. */
export function PluginPanel({
  i18n,
  render,
  runAction,
  onChanged,
}: PropsType): React.JSX.Element {
  const [ui, setUi] = useState<PluginUi | null>(null);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<{ reason: string | null } | null>(
    null
  );
  const [busy, setBusy] = useState(false);
  // An answer to an older question must not replace a newer one.
  const latestRef = useRef(0);

  const refresh = useCallback(
    async (keepInputs: boolean) => {
      latestRef.current += 1;
      const { current } = latestRef;
      const result = await render();
      if (current !== latestRef.current) {
        return;
      }
      if (!result.ok) {
        setUi(null);
        setFailure(result);
        return;
      }
      const defaults = getInputs(result.ui.root);
      setUi(result.ui);
      setInputs(old => (keepInputs ? { ...defaults, ...old } : defaults));
    },
    [render]
  );

  useEffect(() => {
    drop(refresh(false));
    const update = () => drop(refresh(true));
    window.addEventListener('focus', update);
    const unsubscribe = onChanged(update);
    return () => {
      latestRef.current += 1;
      window.removeEventListener('focus', update);
      unsubscribe();
    };
  }, [onChanged, refresh]);

  const onAction = useCallback(
    async (method: string, params: PluginUiParams) => {
      setBusy(true);
      setFailure(null);
      try {
        const result = await runAction(method, params);
        if (!result.ok) {
          setFailure(result);
        }
        await refresh(!result.ok);
      } finally {
        setBusy(false);
      }
    },
    [refresh, runAction]
  );

  return (
    <div
      className={tw('flex w-full flex-col gap-4 p-6')}
      data-testid="PluginPanel"
      aria-busy={busy}
    >
      {failure && (
        <ErrorText
          key={failure.reason}
          value={failure.reason ?? i18n('icu:PluginPanel__failed')}
        />
      )}
      {ui ? (
        <Node
          i18n={i18n}
          node={ui.root}
          disabled={busy}
          inputs={inputs}
          onInput={(name, value) =>
            setInputs(old => ({ ...old, [name]: value }))
          }
          onAction={(method, params) => drop(onAction(method, params))}
        />
      ) : (
        failure && (
          <div>
            <AxoButton.Root
              variant="strong-secondary"
              size="md"
              onClick={() => {
                setFailure(null);
                drop(refresh(false));
              }}
            >
              {i18n('icu:PluginPanel__retry')}
            </AxoButton.Root>
          </div>
        )
      )}
    </div>
  );
}
