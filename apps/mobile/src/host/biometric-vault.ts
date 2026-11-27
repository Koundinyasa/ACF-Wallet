import { registerPlugin } from "@capacitor/core";

/**
 * JS side of the native BiometricVault plugin
 * (android/app/src/main/java/com/acf/piks/BiometricVaultPlugin.java).
 * It keeps a 32-byte secret behind the phone's fingerprint / face check and returns it (base64)
 * only after a successful check. Error codes: CANCELLED, LOCKOUT, UNAVAILABLE, NOT_ENROLLED,
 * INVALIDATED (fingerprints changed), FAILED.
 */
export interface PromptText {
  title?: string;
  subtitle?: string;
  cancel?: string;
}

export interface BiometricVaultPlugin {
  status(): Promise<{ available: boolean; reason: string; enrolled: boolean }>;
  create(text?: PromptText): Promise<{ secret: string }>;
  get(text?: PromptText): Promise<{ secret: string }>;
  remove(): Promise<void>;
}

export const BiometricVault = registerPlugin<BiometricVaultPlugin>("BiometricVault");

export const errorCode = (err: unknown): string | undefined => (err as { code?: string })?.code;
