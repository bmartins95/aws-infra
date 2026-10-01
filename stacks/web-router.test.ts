import { test } from "node:test";
import assert from "node:assert/strict";
import { basicAuthFunctionCode, staticRouterFunctionCode, type StaticRouterOptions } from "./web-router.ts";

type Request = {
  uri: string;
  headers: Record<string, { value: string }>;
  querystring: Record<string, { value: string; multiValue?: { value: string }[] }>;
};

function compile(code: string): (event: { request: Request }) => any {
  return new Function(`${code}\nreturn handler;`)();
}

function run(options: StaticRouterOptions, host: string, uri: string, extra: Partial<Request> = {}) {
  const handler = compile(staticRouterFunctionCode(options));
  return handler({
    request: { uri, headers: { host: { value: host }, ...extra.headers }, querystring: extra.querystring ?? {} },
  });
}

const SITE = { hostPrefixes: { "example.com.br": "/pt-br" } };

test("serves directory URLs from their index.html", () => {
  assert.equal(run({}, "example.com", "/").uri, "/index.html");
  assert.equal(run({}, "example.com", "/es/").uri, "/es/index.html");
});

test("adds the trailing slash to extensionless paths", () => {
  const res = run({}, "example.com", "/es", { querystring: { a: { value: "1" } } });
  assert.equal(res.statusCode, 301);
  assert.equal(res.headers.location.value, "https://example.com/es/?a=1");
});

test("passes file requests through untouched on every host", () => {
  assert.equal(run(SITE, "example.com", "/_astro/app.abc123.css").uri, "/_astro/app.abc123.css");
  assert.equal(run(SITE, "example.com.br", "/favicon.svg").uri, "/favicon.svg");
});

test("redirects www to the bare host, keeping path and query", () => {
  const res = run(SITE, "www.example.com", "/fr/", { querystring: { x: { value: "", multiValue: [{ value: "" }] } } });
  assert.equal(res.statusCode, 301);
  assert.equal(res.headers.location.value, "https://example.com/fr/?x");
});

test("serves a prefixed host's pages from its prefix", () => {
  assert.equal(run(SITE, "example.com.br", "/").uri, "/pt-br/index.html");
  assert.equal(run(SITE, "EXAMPLE.com.br", "/sobre/").uri, "/pt-br/sobre/index.html");
});

test("moves a host's prefix off every other URL onto that host", () => {
  for (const host of ["example.com", "example.com.br"]) {
    assert.equal(run(SITE, host, "/pt-br/").headers.location.value, "https://example.com.br/");
    assert.equal(run(SITE, host, "/pt-br").headers.location.value, "https://example.com.br/");
    assert.equal(run(SITE, host, "/pt-br/sobre/").headers.location.value, "https://example.com.br/sobre/");
  }
});

test("does not confuse a longer segment with a prefix", () => {
  assert.equal(run(SITE, "example.com", "/pt-brx/").uri, "/pt-brx/index.html");
});

test("keeps repeated query parameters", () => {
  const res = run({}, "example.com", "/a", {
    querystring: { k: { value: "1", multiValue: [{ value: "1" }, { value: "2" }] } },
  });
  assert.equal(res.headers.location.value, "https://example.com/a/?k=1&k=2");
});

test("gates every request behind Basic Auth when configured", () => {
  const options = { ...SITE, basicAuthHeader: "Basic dTpw" };
  assert.equal(run(options, "example.com", "/").statusCode, 401);
  assert.equal(run(options, "www.example.com", "/").statusCode, 401);
  const ok = run(options, "example.com", "/", { headers: { authorization: { value: "Basic dTpw" } } });
  assert.equal(ok.uri, "/index.html");
});

test("rejects malformed host prefixes at deploy time", () => {
  assert.throws(() => staticRouterFunctionCode({ hostPrefixes: { "a.com": "pt-br" } }));
  assert.throws(() => staticRouterFunctionCode({ hostPrefixes: { "a.com": "/pt-br/" } }));
});

test("SPA Basic Auth function still allows the right credentials only", () => {
  const handler = compile(basicAuthFunctionCode("Basic dTpw"));
  const request = (auth?: string): Request => ({
    uri: "/",
    headers: auth ? { authorization: { value: auth } } : {},
    querystring: {},
  });
  assert.equal(handler({ request: request() }).statusCode, 401);
  assert.equal(handler({ request: request("Basic nope") }).statusCode, 401);
  assert.equal(handler({ request: request("Basic dTpw") }).uri, "/");
});
