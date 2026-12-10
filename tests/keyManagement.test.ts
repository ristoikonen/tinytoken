import { afterAll, describe, expect, test } from "bun:test";
import {
  getSigningKeyFilePath,
  loadTrustedPublicKeys,
  resetAuthorityKeyCache,
  rotateAuthoritySigningKey,
} from "../utils/snarkAttest";
import {
  decodeBinaryToken,
  encodeBinaryToken,
  validateBinaryToken,
} from "../utils/tokenCodec";
import { EmbeddingModelId, PreviewFormat } from "../models/token";

describe("Quality Control: Signing Key Separation, Rotation & Compromise Tracking", () => {
  const TEST_KEY_FILE = "./secrets/test_rotated_ed25519.json";
  const TEST_REGISTRY_FILE = "./data/test_trusted_public_keys.json";

  afterAll(async () => {
    resetAuthorityKeyCache();
    for (const p of [TEST_KEY_FILE, TEST_REGISTRY_FILE]) {
      try {
        const f = Bun.file(p);
        if (await f.exists()) await f.delete();
      } catch {}
    }
  });

  test("Private signing key path is strictly separated from ./data archive directory", () => {
    const prev = Bun.env.TOKEN_ATTESTATION_KEY_FILE;
    delete Bun.env.TOKEN_ATTESTATION_KEY_FILE;
    try {
      const defaultPath = getSigningKeyFilePath().replace(/\\/g, "/");
      expect(defaultPath).toBe("./secrets/attestation_ed25519.json");
      expect(defaultPath.startsWith("./data/")).toBe(false);

      Bun.env.TOKEN_ATTESTATION_KEY_FILE = "/etc/tinytoken/prod_ed25519.json";
      expect(getSigningKeyFilePath()).toBe("/etc/tinytoken/prod_ed25519.json");
    } finally {
      if (prev === undefined) delete Bun.env.TOKEN_ATTESTATION_KEY_FILE;
      else Bun.env.TOKEN_ATTESTATION_KEY_FILE = prev;
    }
  });

  test("Repository data/ and temp/ contain zero private signing key files", async () => {
    expect(await Bun.file("./data/attestation_ed25519.json").exists()).toBe(false);
    expect(await Bun.file("./temp/data/attestation_ed25519.json").exists()).toBe(false);
  });

  test("data/trusted_public_keys.json is public-only and records exposed key 37aa7cfddc67488f as compromised", async () => {
    const rawText = await Bun.file("./data/trusted_public_keys.json").text();
    expect(rawText).not.toContain("privateKeyJwk");
    expect(rawText).not.toContain('"d"');

    const keys = await loadTrustedPublicKeys("./data/trusted_public_keys.json");
    const legacy = keys.find((k) => k.keyIdHex === "37aa7cfddc67488f");
    expect(legacy).toBeDefined();
    expect(legacy?.status).toBe("compromised");
    expect(legacy?.publicKeyHex).toBe(
      "c18556f9ba03d0bec3da7a784074e098c1d13c83d69ecbe4cc2e75ebb70dcfa5",
    );
  });

  test("Key rotation retains retired public keys for historical verification and rejects compromised keys", async () => {
    const makeSampleToken = async (
      id: string,
      signingKeys: Awaited<ReturnType<typeof rotateAuthoritySigningKey>>["keys"],
    ) =>
      encodeBinaryToken({
        originalFileSize: 1024,
        width: 320,
        height: 320,
        page: 1,
        previewFormat: PreviewFormat.WEBP,
        embeddingModelId: EmbeddingModelId.COLOR_HOG_FALLBACK,
        vqIndices: new Uint8Array(256).fill(42),
        metadata: {
          id,
          filename: `${id}.jpg`,
          sourcePath: `/api/image/${id}.jpg`,
          mimeType: "image/jpeg",
          page: 1,
          totalPages: 1,
          width: 320,
          height: 320,
          colorDepth: 24,
          createdAt: new Date().toISOString(),
          ocrText: `Key rotation test for ${id}`,
        },
        previewBytes: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02, 0x03, 0x04]),
        signingKeys,
      });

    // 1. Initial key generation (Key 1 = active)
    const rot1 = await rotateAuthoritySigningKey({
      keyFilePath: TEST_KEY_FILE,
      registryPath: TEST_REGISTRY_FILE,
      label: "key-gen-1",
    });
    const token1 = await makeSampleToken("tok_rot_1", rot1.keys);

    // 2. Normal rotation: Key 1 -> retired, Key 2 -> active
    const rot2 = await rotateAuthoritySigningKey({
      keyFilePath: TEST_KEY_FILE,
      registryPath: TEST_REGISTRY_FILE,
      previousStatus: "retired",
      label: "key-gen-2",
    });
    const token2 = await makeSampleToken("tok_rot_2", rot2.keys);

    // 3. Emergency rotation: Key 2 -> compromised, Key 3 -> active
    const rot3 = await rotateAuthoritySigningKey({
      keyFilePath: TEST_KEY_FILE,
      registryPath: TEST_REGISTRY_FILE,
      previousStatus: "compromised",
      compromiseReason: "Simulated key exposure test",
      label: "key-gen-3",
    });
    const token3 = await makeSampleToken("tok_rot_3", rot3.keys);

    // Registry file must contain strictly public material and all 3 historical/active keys
    const registryText = await Bun.file(TEST_REGISTRY_FILE).text();
    expect(registryText).not.toContain("privateKeyJwk");
    expect(registryText).not.toContain('"d"');

    const registry = await loadTrustedPublicKeys(TEST_REGISTRY_FILE);
    expect(registry.length).toBe(3);

    // Historical token from RETIRED Key 1 verifies cleanly
    const dec1 = await decodeBinaryToken(token1, { trustedKeys: registry });
    expect(dec1.snarkAttestation.valid).toBe(true);
    expect(dec1.snarkAttestation.signatureVerified).toBe(true);
    expect(dec1.snarkAttestation.trustedKeyMatch).toBe(true);
    expect(dec1.snarkAttestation.signerKeyStatus).toBe("retired");
    expect(dec1.snarkAttestation.compromisedSigner).toBeUndefined();
    await expect(validateBinaryToken(token1, { trustedKeys: registry })).resolves.toBeDefined();

    // Token from COMPROMISED Key 2 retains historical crypto math, but fails trust & validation
    const dec2 = await decodeBinaryToken(token2, { trustedKeys: registry });
    expect(dec2.snarkAttestation.signatureVerified).toBe(true);
    expect(dec2.snarkAttestation.attestationStatus?.merkleValid).toBe(true);
    expect(dec2.snarkAttestation.trustedKeyMatch).toBe(false);
    expect(dec2.snarkAttestation.signerKeyStatus).toBe("compromised");
    expect(dec2.snarkAttestation.compromisedSigner).toBe(true);
    expect(dec2.snarkAttestation.valid).toBe(false);
    expect(dec2.snarkAttestation.failureReason).toBe("signer_key_compromised");
    await expect(validateBinaryToken(token2, { trustedKeys: registry })).rejects.toThrow(
      "Token signer key is marked compromised",
    );

    // Token from ACTIVE Key 3 verifies cleanly
    const dec3 = await decodeBinaryToken(token3, { trustedKeys: registry });
    expect(dec3.snarkAttestation.valid).toBe(true);
    expect(dec3.snarkAttestation.trustedKeyMatch).toBe(true);
    expect(dec3.snarkAttestation.signerKeyStatus).toBe("active");
    expect(rot3.publicRecord.status).toBe("active");
  });
});
