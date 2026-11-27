package com.acf.piks;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import androidx.annotation.NonNull;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.fragment.app.FragmentActivity;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Fingerprint / face unlock for the wallet.
 *
 * Holds one 32-byte random secret, encrypted with an AES-256-GCM key in the Android Keystore
 * (hardware-backed where the phone has it). The key can only be used inside a successful
 * BiometricPrompt (class 3 "strong" biometrics, a new authentication for every use), and it is
 * destroyed by Android when a fingerprint or face is added or removed.
 *
 * The wallet (@acf/core) uses the secret to wrap a copy of its vault key. This plugin never sees
 * the vault, the password or any private key.
 */
@CapacitorPlugin(name = "BiometricVault")
public class BiometricVaultPlugin extends Plugin {
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "piks.biometric.v1";
    private static final String PREFS = "piks.biometric";
    private static final String PREF_IV = "iv";
    private static final String PREF_CT = "ct";
    private static final int SECRET_BYTES = 32;
    private static final int AUTHENTICATORS = BiometricManager.Authenticators.BIOMETRIC_STRONG;

    /** Whether strong biometrics can be used now, and whether a secret is stored. */
    @PluginMethod
    public void status(PluginCall call) {
        int can = BiometricManager.from(getContext()).canAuthenticate(AUTHENTICATORS);
        JSObject out = new JSObject();
        out.put("available", can == BiometricManager.BIOMETRIC_SUCCESS);
        out.put("reason", reasonFor(can));
        out.put("enrolled", hasSecret());
        call.resolve(out);
    }

    /** Creates a new key and secret behind a biometric prompt. Returns the secret (base64). */
    @PluginMethod
    public void create(PluginCall call) {
        try {
            deleteAll();
            SecretKey key = newKey();
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key);
            prompt(call, cipher, (c) -> {
                byte[] secret = new byte[SECRET_BYTES];
                new SecureRandom().nextBytes(secret);
                try {
                    byte[] ct = c.doFinal(secret);
                    prefs()
                        .edit()
                        .putString(PREF_IV, Base64.encodeToString(c.getIV(), Base64.NO_WRAP))
                        .putString(PREF_CT, Base64.encodeToString(ct, Base64.NO_WRAP))
                        .apply();
                    resolveSecret(call, secret);
                } finally {
                    Arrays.fill(secret, (byte) 0);
                }
            });
        } catch (Exception e) {
            deleteAll();
            call.reject("Fingerprint setup failed: " + e.getMessage(), "FAILED", e);
        }
    }

    /** Shows the biometric prompt and returns the stored secret (base64). */
    @PluginMethod
    public void get(PluginCall call) {
        try {
            String iv = prefs().getString(PREF_IV, null);
            String ct = prefs().getString(PREF_CT, null);
            SecretKey key = existingKey();
            if (iv == null || ct == null || key == null) {
                call.reject("Fingerprint unlock is not set up on this phone", "NOT_ENROLLED");
                return;
            }
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            try {
                cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)));
            } catch (KeyPermanentlyInvalidatedException e) {
                deleteAll();
                call.reject("Fingerprints on this phone changed. Unlock with your password and turn fingerprint unlock on again.", "INVALIDATED");
                return;
            }
            prompt(call, cipher, (c) -> {
                byte[] secret = c.doFinal(Base64.decode(ct, Base64.NO_WRAP));
                try {
                    resolveSecret(call, secret);
                } finally {
                    Arrays.fill(secret, (byte) 0);
                }
            });
        } catch (Exception e) {
            call.reject("Fingerprint unlock failed: " + e.getMessage(), "FAILED", e);
        }
    }

    /** Deletes the key and the encrypted secret. */
    @PluginMethod
    public void remove(PluginCall call) {
        deleteAll();
        call.resolve();
    }

    // ------------------------------------------------------------------ prompt

    private interface OnCipher {
        void run(Cipher cipher) throws Exception;
    }

    private void prompt(PluginCall call, Cipher cipher, OnCipher onSuccess) {
        String title = call.getString("title", "Unlock PIKS");
        String subtitle = call.getString("subtitle", "");
        String cancel = call.getString("cancel", "Use password");
        FragmentActivity activity = getActivity();
        activity.runOnUiThread(() -> {
            BiometricPrompt.PromptInfo.Builder info = new BiometricPrompt.PromptInfo.Builder()
                .setTitle(title)
                .setNegativeButtonText(cancel)
                .setAllowedAuthenticators(AUTHENTICATORS)
                .setConfirmationRequired(false);
            if (subtitle != null && !subtitle.isEmpty()) info.setSubtitle(subtitle);

            BiometricPrompt prompt = new BiometricPrompt(activity, ContextCompat.getMainExecutor(activity), new BiometricPrompt.AuthenticationCallback() {
                @Override
                public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult result) {
                    BiometricPrompt.CryptoObject co = result.getCryptoObject();
                    if (co == null || co.getCipher() == null) {
                        call.reject("Fingerprint check returned no key", "FAILED");
                        return;
                    }
                    try {
                        onSuccess.run(co.getCipher());
                    } catch (Exception e) {
                        call.reject("Fingerprint unlock failed: " + e.getMessage(), "FAILED", e);
                    }
                }

                @Override
                public void onAuthenticationError(int code, @NonNull CharSequence message) {
                    call.reject(message.toString(), errorCode(code));
                }
                // onAuthenticationFailed (finger not recognised): the prompt stays open and lets the user retry.
            });
            prompt.authenticate(info.build(), new BiometricPrompt.CryptoObject(cipher));
        });
    }

    private static String errorCode(int code) {
        switch (code) {
            case BiometricPrompt.ERROR_USER_CANCELED:
            case BiometricPrompt.ERROR_NEGATIVE_BUTTON:
            case BiometricPrompt.ERROR_CANCELED:
                return "CANCELLED";
            case BiometricPrompt.ERROR_LOCKOUT:
            case BiometricPrompt.ERROR_LOCKOUT_PERMANENT:
                return "LOCKOUT";
            case BiometricPrompt.ERROR_NO_BIOMETRICS:
            case BiometricPrompt.ERROR_HW_NOT_PRESENT:
            case BiometricPrompt.ERROR_HW_UNAVAILABLE:
                return "UNAVAILABLE";
            default:
                return "FAILED";
        }
    }

    private static String reasonFor(int can) {
        switch (can) {
            case BiometricManager.BIOMETRIC_SUCCESS:
                return "";
            case BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED:
                return "No fingerprint is set up on this phone. Add one in Settings → Security.";
            case BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE:
                return "This phone has no fingerprint sensor.";
            case BiometricManager.BIOMETRIC_ERROR_SECURITY_UPDATE_REQUIRED:
                return "Install the latest security update to use fingerprint unlock.";
            default:
                return "Fingerprint unlock isn't available on this phone right now.";
        }
    }

    // ------------------------------------------------------------------ keystore

    private SecretKey newKey() throws Exception {
        KeyGenParameterSpec.Builder spec = new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setUserAuthenticationRequired(true)
            .setInvalidatedByBiometricEnrollment(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            // Every use needs a fresh biometric check; device PIN alone is not enough.
            spec.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG);
        }
        KeyGenerator gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        gen.init(spec.build());
        return gen.generateKey();
    }

    private SecretKey existingKey() throws Exception {
        KeyStore ks = KeyStore.getInstance(KEYSTORE);
        ks.load(null);
        return (SecretKey) ks.getKey(KEY_ALIAS, null);
    }

    private boolean hasSecret() {
        try {
            return existingKey() != null && prefs().contains(PREF_CT);
        } catch (Exception e) {
            return false;
        }
    }

    private void deleteAll() {
        try {
            KeyStore ks = KeyStore.getInstance(KEYSTORE);
            ks.load(null);
            ks.deleteEntry(KEY_ALIAS);
        } catch (Exception ignored) {
            // nothing to delete
        }
        prefs().edit().clear().apply();
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static void resolveSecret(PluginCall call, byte[] secret) {
        JSObject out = new JSObject();
        out.put("secret", Base64.encodeToString(secret, Base64.NO_WRAP));
        call.resolve(out);
    }
}
