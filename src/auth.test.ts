import { expect, test } from "bun:test";
import {
  AUTH_ERROR_CODE,
  AUTH_ERROR_DESCRIPTION,
  AUTH_ERROR_STATUS,
  createAuthenticator,
  invalidCredentialsXml,
} from "./auth";

function request(url: string, headers?: Record<string, string>): Request {
  return new Request(url, { headers });
}

test("valid query API key is accepted", () => {
  const auth = createAuthenticator(["k1", "k2"]);
  const req = request("http://localhost/api?t=caps&apikey=k1");
  expect(auth.extractKey(req)).toBe("k1");
  expect(auth.authenticate(req)).toBe(true);
  expect(auth.authenticate(request("http://localhost/api?t=caps&apikey=k2"))).toBe(true);
});

test("valid header API key is accepted", () => {
  const auth = createAuthenticator(["k1"]);
  const req = request("http://localhost/api?t=caps", { "X-Api-Key": "k1" });
  expect(auth.extractKey(req)).toBe("k1");
  expect(auth.authenticate(req)).toBe(true);
  expect(auth.authenticate(request("http://localhost/api?t=caps", { "x-api-key": "k1" }))).toBe(
    true,
  );
});

test("query apikey is authoritative and does not fall through to a valid header", () => {
  const auth = createAuthenticator(["k1"]);
  const wrongQuery = request("http://localhost/api?t=caps&apikey=wrong", {
    "X-Api-Key": "k1",
  });
  expect(auth.extractKey(wrongQuery)).toBe("wrong");
  expect(auth.authenticate(wrongQuery)).toBe(false);

  const emptyQuery = request("http://localhost/api?t=caps&apikey=", {
    "X-Api-Key": "k1",
  });
  expect(auth.extractKey(emptyQuery)).toBe("");
  expect(auth.authenticate(emptyQuery)).toBe(false);
});

test("missing or invalid API key is rejected without throwing", () => {
  const auth = createAuthenticator(["k1"]);
  expect(auth.extractKey(request("http://localhost/api?t=movie&q=matrix"))).toBeUndefined();
  expect(auth.authenticate(request("http://localhost/api?t=movie&q=matrix"))).toBe(false);
  expect(auth.authenticate(request("http://localhost/api?t=caps&apikey=wrong"))).toBe(false);
  expect(auth.authenticate(request("http://localhost/api?t=caps&apikey="))).toBe(false);
  expect(auth.authenticate(request("http://localhost/api?t=caps", { "X-Api-Key": "wrong" }))).toBe(
    false,
  );
  expect(auth.authenticate(request("http://localhost/api?t=caps", { "X-Api-Key": "" }))).toBe(
    false,
  );
});

test("every configured key is considered, including the last, and keys of different lengths work", () => {
  const keys = ["a", "bb", "ccc", "key-with-a-much-longer-value-than-others", "final"];
  const auth = createAuthenticator(keys);
  for (const key of keys) {
    expect(
      auth.authenticate(request(`http://localhost/api?apikey=${encodeURIComponent(key)}`)),
    ).toBe(true);
  }
  expect(auth.authenticate(request("http://localhost/api?apikey=nope"))).toBe(false);
});

test("authenticator with no configured keys rejects all requests", () => {
  const auth = createAuthenticator([]);
  expect(auth.authenticate(request("http://localhost/api?apikey=k1"))).toBe(false);
  expect(auth.authenticate(request("http://localhost/api", { "X-Api-Key": "k1" }))).toBe(false);
});

test("credentials error XML matches Newznab code 100", () => {
  expect(AUTH_ERROR_CODE).toBe(100);
  expect(AUTH_ERROR_STATUS).toBe(401);
  expect(AUTH_ERROR_DESCRIPTION).toBe("Incorrect user credentials");
  const xml = invalidCredentialsXml();
  expect(xml.startsWith('<?xml version="1.0"')).toBe(true);
  expect(xml).toContain('<error code="100" description="Incorrect user credentials"/>');
  expect(xml).not.toContain("<html");
});
