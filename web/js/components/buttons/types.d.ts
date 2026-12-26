import type { ComponentProps } from 'preact';

import type { Markup } from '../../types.d.ts';

/** Native button attributes with an action and busy feedback. */
export interface ActionButtonProps extends Omit<
  ComponentProps<'button'>,
  'onClick' | 'onKeyDown' | 'children' | 'class'
> {
  /** Runs once at a time and may complete asynchronously. */
  onClick: () => unknown;
  /** Visible contents, including an optional icon. */
  children: Markup;
  /** Classes applied to the control. */
  class?: string;
  /** Accessible name for an icon-only action. */
  label?: string;
  /** Whether the action is unavailable. */
  disabled?: boolean;
  /** Tooltip when it supplies information beyond the visible label. */
  title?: string;
  /** Whether the action opens a dialog. */
  opensDialog?: boolean;
  /** Reason an action cannot run for the current person. */
  denied?: string | null;
}

/** Native button attributes with the form's submit state. */
export interface SubmitButtonProps extends Omit<
  ComponentProps<'button'>,
  'children'
> {
  /** Whether the form is submitting. */
  busy: boolean;
  /** Whether submission is unavailable. */
  disabled?: boolean;
  /** Icon shown while the form is idle. */
  icon?: Markup;
  /** Visible label. */
  children: Markup;
}
