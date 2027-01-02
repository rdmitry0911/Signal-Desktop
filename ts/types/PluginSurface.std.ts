// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Declarative UI that a plugin may show inside the app. Plugin data is
// untrusted: `parsePluginUi` runs in the main process on everything a plugin
// returns, and the renderer shows the result as text only.
//
// The shape is the UI Descriptor Language of the plugin protocol. Not supported
// here, and therefore rejected: images, links and `navigate`.

import { z } from 'zod';

export enum PluginSlot {
  NavigationTab = 'navigation.tab',
  SettingsPage = 'settings.page',
  /** Shown during a call that the plugin takes part in. */
  CallScreenControls = 'call_screen.controls',
}

const MAX_DEPTH = 32;
const MAX_NODES = 5000;

const textSchema = z.string().max(4096);
const nameSchema = z.string().regex(/^[A-Za-z0-9_]{1,64}$/);
const paramsSchema = z.record(
  nameSchema,
  z.union([textSchema, z.number().finite(), z.boolean(), z.null()])
);

/** What a button, or a click on a notification, asks the plugin to do. */
export const pluginCallSchema = z.object({
  type: z.literal('plugin_call'),
  method: nameSchema,
  params: paramsSchema.optional(),
});

const buttonActionSchema = z.discriminatedUnion('type', [
  pluginCallSchema,
  // Sends the values of all inputs of this surface, keyed by their name.
  z.object({ type: z.literal('submit'), method: nameSchema }),
]);

const colorSchema = z.enum(['green', 'yellow', 'red', 'gray']);
const spacingSchema = z.number().int().min(0).max(64).optional();

export type PluginUiAction = z.infer<typeof buttonActionSchema>;
export type PluginUiParams = z.infer<typeof paramsSchema>;

export type PluginUiNode =
  | {
      type: 'vstack' | 'hstack';
      spacing?: number;
      children: Array<PluginUiNode>;
    }
  | { type: 'grid'; columns: number; children: Array<PluginUiNode> }
  | {
      type: 'text';
      value: string;
      style?: 'title' | 'subtitle' | 'body' | 'caption' | 'monospace';
      /** Only red means something here, see `isErrorText`. */
      color?: string;
    }
  | {
      type: 'button';
      title: string;
      style?: 'primary' | 'secondary' | 'danger' | 'ghost';
      action: PluginUiAction;
    }
  | {
      type: 'input';
      name: string;
      placeholder: string;
      value?: string;
      input_type?: 'text' | 'phone' | 'number' | 'password';
    }
  | {
      type: 'list';
      items: Array<{
        title: string;
        subtitle?: string;
        indicator?: PluginUiColor;
        action?: z.infer<typeof pluginCallSchema>;
      }>;
    }
  | {
      type: 'indicator';
      color: PluginUiColor;
      label?: string;
      /** Percent: shown as a bar, and the label says what goes on. */
      progress?: number;
    }
  | { type: 'divider' }
  | { type: 'spacer' };

export type PluginUiColor = z.infer<typeof colorSchema>;

const nodeSchema: z.ZodType<PluginUiNode> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.object({
      type: z.enum(['vstack', 'hstack']),
      spacing: spacingSchema,
      children: z.array(nodeSchema),
    }),
    z.object({
      type: z.literal('grid'),
      columns: z.number().int().min(1).max(12),
      children: z.array(nodeSchema),
    }),
    z.object({
      type: z.literal('text'),
      value: textSchema,
      style: z
        .enum(['title', 'subtitle', 'body', 'caption', 'monospace'])
        .optional(),
      // It was ignored before, so no value of it may refuse the page.
      color: z.string().max(32).optional().catch(undefined),
    }),
    z.object({
      type: z.literal('button'),
      title: textSchema,
      style: z.enum(['primary', 'secondary', 'danger', 'ghost']).optional(),
      action: buttonActionSchema,
    }),
    z.object({
      type: z.literal('input'),
      name: nameSchema,
      placeholder: textSchema,
      value: textSchema.optional(),
      input_type: z.enum(['text', 'phone', 'number', 'password']).optional(),
    }),
    z.object({
      type: z.literal('list'),
      items: z.array(
        z.object({
          title: textSchema,
          subtitle: textSchema.optional(),
          indicator: colorSchema.optional(),
          action: pluginCallSchema.optional(),
        })
      ),
    }),
    z.object({
      type: z.literal('indicator'),
      color: colorSchema,
      label: textSchema.optional(),
      progress: z.number().min(0).max(100).optional(),
    }),
    z.object({ type: z.literal('divider') }),
    z.object({ type: z.literal('spacer') }),
  ])
);

const uiSchema = z.object({
  title: textSchema.optional(),
  root: nodeSchema,
});

export type PluginUi = z.infer<typeof uiSchema>;

/**
 * Plugins mark what went wrong with a red text. The app shows it in its own way, so
 * that nobody takes it for a part of the page.
 */
export function isErrorText(color: string | undefined): boolean {
  if (color === 'red') {
    return true;
  }
  const [red, green, blue] = (
    /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color ?? '') ?? []
  )
    .slice(1)
    .map(it => parseInt(it, 16));
  return (
    red != null &&
    green != null &&
    blue != null &&
    red >= 128 &&
    red > 2 * green &&
    red > 2 * blue
  );
}

/** Rejects huge or deeply nested values before the recursive schema sees them. */
function isBounded(root: unknown): boolean {
  const queue: Array<{ value: unknown; depth: number }> = [
    { value: root, depth: 0 },
  ];
  let count = 0;
  for (let item = queue.pop(); item != null; item = queue.pop()) {
    count += 1;
    if (item.depth > MAX_DEPTH || count > MAX_NODES) {
      return false;
    }
    if (typeof item.value === 'object' && item.value != null) {
      const children = Object.values(item.value);
      if (children.length > MAX_NODES) {
        return false;
      }
      for (const value of children) {
        queue.push({ value, depth: item.depth + 1 });
      }
    }
  }
  return true;
}

/** Returns null when a plugin sent anything that does not fit the schema. */
export function parsePluginUi(value: unknown): PluginUi | null {
  if (!isBounded(value)) {
    return null;
  }
  const result = uiSchema.safeParse(value);
  return result.success ? result.data : null;
}

/** Requests from a window to the main process. */
export const pluginSurfaceRequestSchema = z.object({
  pluginId: z.string().max(256),
  slot: z.nativeEnum(PluginSlot),
});

export const pluginActionRequestSchema = pluginSurfaceRequestSchema.extend({
  method: nameSchema,
  params: paramsSchema,
});

/** Progress of linking the account of the open profile. */
export enum LinkState {
  Waiting = 'waiting',
  Ready = 'ready',
  Failed = 'failed',
  InProgress = 'in_progress',
  Linked = 'linked',
}

export const pluginAccountStatusSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal(LinkState.Waiting) }),
  z.object({ state: z.literal(LinkState.Ready), url: textSchema }),
  z.object({ state: z.literal(LinkState.Failed), error: textSchema }),
  z.object({ state: z.literal(LinkState.InProgress) }),
  z.object({
    state: z.literal(LinkState.Linked),
    number: textSchema,
    deviceId: z.number().int(),
    profileName: textSchema.nullable(),
  }),
]);

export type PluginAccountStatus = z.infer<typeof pluginAccountStatusSchema>;

export type PluginSurface = Readonly<{
  pluginId: string;
  slot: PluginSlot;
  title: string;
  /** Shown as a badge on the tab. */
  unreadCount: number;
}>;

export type PluginSurfaceRequest = z.infer<typeof pluginSurfaceRequestSchema>;
export type PluginActionRequest = z.infer<typeof pluginActionRequestSchema>;

/** `reason` is text from the plugin, null when it gave none. */
export type PluginFailure = Readonly<{ ok: false; reason: string | null }>;

const callIdSchema = z.string().regex(/^\d{1,20}$/);
const base64Schema = z
  .string()
  .max(8192)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/);

/** A call whose caller sent data for a plugin before it. */
export const pluginIncomingCallSchema = z.object({
  callId: callIdSchema,
  caller: z.string().max(64),
  hasVideo: z.boolean(),
  opaqueData: base64Schema,
});

/** The user calls a contact that the plugin has had a call with. */
export const pluginOutgoingCallSchema = z.object({
  pluginId: z.string().max(256),
  recipient: z.string().max(64),
});

/** What happens to a call that a plugin takes part in. */
export const pluginCallEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('state'),
    pluginId: z.string().max(256),
    callId: callIdSchema,
    state: z.enum(['ringing', 'connected', 'ended']),
    reason: z.string().max(64).nullable(),
  }),
  z.object({
    type: z.literal('message'),
    pluginId: z.string().max(256),
    callId: callIdSchema,
    data: base64Schema,
  }),
]);

/** The plugin of a call, and what it says about the other side. */
export type PluginCallInfo = Readonly<{
  pluginId: string;
  pluginName: string;
  name: string | null;
  number: string | null;
  subtitle: string | null;
}>;

/** Who is on the other side, and how the call comes: a number, a network. */
export function describePluginCall(info: PluginCallInfo | undefined): {
  title: string;
  details: string;
} {
  const [title = '', ...details] = [
    info?.name,
    info?.number,
    info?.subtitle,
  ].filter(it => it != null && it !== '');
  return { title: title ?? '', details: details.join(' · ') };
}

export type PluginIncomingCall = z.infer<typeof pluginIncomingCallSchema>;
export type PluginOutgoingCall = z.infer<typeof pluginOutgoingCallSchema>;
export type PluginCallEvent = z.infer<typeof pluginCallEventSchema>;

/** What a plugin asked the window to do. */
export type PluginWindowRequest =
  | Readonly<{ type: 'export'; directory: string; pluginName: string }>
  | Readonly<{
      type: 'import';
      directory: string;
      pluginName: string;
      /** Whose backup it is, as the plugin says. Only for the text of a refusal. */
      aci: string | null;
    }>
  | Readonly<{
      type: 'call';
      recipient: string;
      opaqueData: string | null;
      info: PluginCallInfo;
    }>
  | Readonly<{
      type: 'network';
      address: string;
      scope: PluginNetworkScope;
      reason: string | null;
      pluginName: string;
    }>
  | Readonly<{
      type: 'history';
      pluginName: string;
      /** Rinq takes the messages itself. Otherwise they go into a file. */
      isForImport: boolean;
    }>
  | Readonly<{ type: 'sign'; statement: string; aci: string }>;

/** Comes before the statement in what the key of the account signs. */
export const STATEMENT_PREFIX = 'rinq-backup-statement-v1\0';

export const pluginWindowResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    value: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()])),
  }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

export type PluginWindowResult = z.infer<typeof pluginWindowResultSchema>;

/**
 * How far a long call of a plugin is, in bytes; for `plugin/onHostProgress`.
 * `waiting_for` is set while nothing goes on until somebody answers.
 */
export const pluginHostProgressSchema = z.object({
  waiting_for: z.enum(['user', 'system']).optional(),
  done: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative().optional(),
});

export type PluginHostProgress = z.infer<typeof pluginHostProgressSchema>;
export type ReportProgress = (progress: PluginHostProgress) => void;

export type PluginRenderResult =
  | Readonly<{ ok: true; ui: PluginUi }>
  | PluginFailure;
export type PluginActionResult = Readonly<{ ok: true }> | PluginFailure;

/** Why a package does not start. */
export enum PluginProblem {
  Unsigned = 'unsigned',
  /** A file is changed, missing, not listed or a link. */
  Changed = 'changed',
  Invalid = 'invalid',
  /** The same id is taken by a package with another developer key. */
  OtherDeveloper = 'other_developer',
  /** A newer version of it has already run. */
  OlderVersion = 'older_version',
}

/** `detail` is a file name, or the newer version for `OlderVersion`. */
export type PluginProblemInfo = Readonly<{
  problem: PluginProblem;
  detail: string | null;
}>;

export enum PluginConsentState {
  /** Never answered, or a new version asks for more. */
  Waiting = 'waiting',
  Allowed = 'allowed',
  Refused = 'refused',
}

/** Where a network address leads. */
export enum PluginNetworkScope {
  Internet = 'internet',
  Local = 'local',
  /** Reachable without a router, for example a device on the same cable. */
  Link = 'link',
  Computer = 'computer',
}

/** Why no plugin can start on this system. */
export enum PluginSandboxProblem {
  Missing = 'missing',
  Failed = 'failed',
}

/** `detail` is what the system answered. */
export type PluginSandboxProblemInfo = Readonly<{
  problem: PluginSandboxProblem;
  detail: string | null;
}>;

export type PluginCapability = Readonly<{
  name: string;
  /** Text of the developer. */
  description: string | null;
  reason: string | null;
  /** Set for a network address; there is no `description` then. */
  network: Readonly<{ address: string; scope: PluginNetworkScope }> | null;
  isRequired: boolean;
  /** The user has not decided about it yet. */
  isNew: boolean;
  isAllowed: boolean;
}>;

/** A package as the user sees it; the texts come from the package. */
export type PluginPackageInfo = Readonly<{
  key: string;
  name: string;
  isBundled: boolean;
}> &
  (
    | (PluginProblemInfo & Readonly<{ state: 'blocked' }>)
    | Readonly<{
        state: PluginConsentState;
        /** Names exactly this package in the answer of the user. */
        digest: string;
        version: string;
        keyFingerprint: string;
        /** The user allowed an earlier version. */
        isUpdate: boolean;
        /** The user allowed a plugin with this id and another key. */
        isOtherKey: boolean;
        capabilities: ReadonlyArray<PluginCapability>;
        /** The user allowed it, but this system cannot confine it. */
        sandboxProblem: PluginSandboxProblemInfo | null;
      }>
  );

export const pluginConsentSchema = z.object({
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  isAllowed: z.boolean(),
  /** The capabilities that stay switched on. */
  capabilities: z.array(z.string().max(512)).max(1000),
});

export type PluginConsent = z.infer<typeof pluginConsentSchema>;
