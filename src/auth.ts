import { createHash, timingSafeEqual } from "node:crypto";
import { errorXml } from "./newznab";

export const AUTH_ERROR_CODE = 100;
export const AUTH_ERROR_DESCRIPTION = "Incorrect user credentials";
export const AUTH_ERROR_STATUS = 401;

export interface Authenticator {
  authenticate(req: Request): boolean;
  extractKey(req: Request): string | undefined;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function invalidCredentialsXml(): string {
  return errorXml(AUTH_ERROR_CODE, AUTH_ERROR_DESCRIPTION);
}

export function createAuthenticator(apiKeys: string[]): Authenticator {
  const configuredDigests = apiKeys.map((key) => sha256Digest(key));

  const extractKey = (req: Request): string | undefined => {
    const url = new URL(req.url);
    if (url.searchParams.has("apikey")) {
      return url.searchParams.get("apikey") ?? "";
    }
    const headerKey = req.headers.get("x-api-key");
    if (headerKey !== null) {
      return headerKey;
    }
    return undefined;
  };

  const authenticate = (req: Request): boolean => {
    const candidate = extractKey(req);
    if (candidate === undefined) {
      return false;
    }
    const candidateDigest = sha256Digest(candidate);
    let matched = 0;
    for (const configuredDigest of configuredDigests) {
      if (configuredDigest.length === candidateDigest.length) {
        if (timingSafeEqual(candidateDigest, configuredDigest)) {
          matched |= 1;
        }
      }
    }
    return matched === 1;
  };

  return { authenticate, extractKey };
}
