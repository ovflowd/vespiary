/** A one-time code for adding the first passkey, and when it expires. */
export interface SetupCode {
  code: string;
  expiresAt: number;
}

export type SetupCodeResult =
  | { completed: true }
  | ({ completed: false } & SetupCode);
