export interface CheckboxProps {
  /** Accessible name when the control has no enclosing label. */
  label?: string;
  /** Whether this row or all eligible rows are selected. */
  checked?: boolean;
  /** Whether only some eligible rows are selected. */
  indeterminate?: boolean;
  /** Whether the control is unavailable. */
  disabled?: boolean;
  /** Handles native checkbox changes. */
  onChange:
    | ((event: MouseEvent & { currentTarget: HTMLInputElement }) => void)
    | null;
}
