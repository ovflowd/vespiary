import type { ComponentProps } from 'preact';

import type { Markup } from '../../types.d.ts';

/** Associations determined by the field wrapper. */
export interface FieldWiring {
  /** The control ID referenced by its label. */
  id: string;
  /** IDs of the hint and error, in reading order. */
  'aria-describedby'?: string;
  /** Whether the field has a validation error. */
  'aria-invalid'?: 'true';
  /** Whether the value is required. */
  required?: boolean;
}

/** Visible text and validation for a field. */
export interface FieldLabel {
  /** The control's visible label. */
  label: Markup;
  /** Help shown with the control. */
  hint?: Markup;
  /** The current validation message. */
  error?: string | null;
  /** Whether the control needs a value. */
  required?: boolean;
}

/** Props for a field whose caller renders its control. */
export interface FieldProps extends FieldLabel {
  /** Renders the control with its accessible associations. */
  children: (wiring: FieldWiring) => Markup;
}

/** An input or textarea with a value-level edit handler. */
export interface TextFieldProps
  extends
    FieldLabel,
    Omit<
      ComponentProps<'input'>,
      'onInput' | 'value' | 'spellcheck' | 'required' | 'class'
    > {
  /** Current text. */
  value: string;
  /** Receives every edit. */
  onInput: (value: string) => void;
  /** Renders a textarea. */
  multiline?: boolean;
  /** Height in lines of the textarea. */
  rows?: number;
  /** Whether to check spelling. Defaults to true for textareas. */
  spellcheck?: boolean;
  /** Additional classes on the native control. */
  class?: string;
  /** Uses monospace text. */
  mono?: boolean;
}

/** A search input that reports settled edits. */
export interface SearchFieldProps extends Omit<
  ComponentProps<'input'>,
  'onChange' | 'value' | 'label'
> {
  /** The control's visible label. */
  label: Markup;
  /** The search text that currently applies. */
  value: string;
  /** Receives trimmed text after typing settles, or on clear. */
  onChange: (value: string) => void;
  /** Quiet time in milliseconds before an edit applies. */
  delayMs?: number;
  /** Shows the magnifying-glass icon. */
  showIcon?: boolean;
  /** Receives the input for focusing it elsewhere. */
  inputRef?: { current: HTMLInputElement | null };
}

/** A named choice whose value can differ from its label. */
export interface SelectOption {
  /** Value passed when selected. */
  value: string;
  /** Text displayed for this choice. */
  label: string;
  /** Whether this choice is unavailable. */
  disabled?: boolean;
}

/** A select with a value-level change handler. */
export interface SelectFieldProps
  extends
    FieldLabel,
    Omit<ComponentProps<'select'>, 'onChange' | 'value' | 'required'> {
  /** Current choice. */
  value: string;
  /** Receives the selected value. */
  onChange: (value: string) => void;
  /** Choices in display order. A string supplies both value and label. */
  options: (string | SelectOption)[];
}

/** A date input with a calendar and a value-level edit handler. */
export interface DateFieldProps
  extends
    FieldLabel,
    Omit<
      ComponentProps<'input'>,
      | 'onInput'
      | 'value'
      | 'required'
      | 'type'
      | 'min'
      | 'max'
      | 'disabled'
      | 'readonly'
      | 'label'
    > {
  /** The day as `YYYY-MM-DD`, or '' for none. */
  value: string;
  /** Receives every edit, typed or picked; '' while a date is incomplete. */
  onInput: (value: string) => void;
  /** First day allowed, as `YYYY-MM-DD`. */
  min?: string;
  /** Last day allowed, as `YYYY-MM-DD`. */
  max?: string;
  /** Language tag for names and the week's first day; the browser's if unset. */
  locale?: string;
  /** Whether the field takes no input. */
  disabled?: boolean;
  /** Whether the value can only be read. */
  readonly?: boolean;
}

/** A checkbox with a boolean change handler. */
export interface CheckFieldProps extends Omit<
  ComponentProps<'input'>,
  'onChange' | 'checked'
> {
  /** The control's visible label. */
  label: Markup;
  /** Help shown with the checkbox. */
  hint?: Markup;
  /** Whether the checkbox is checked. */
  checked: boolean;
  /** Receives the new checked state. */
  onChange: (checked: boolean) => void;
}
