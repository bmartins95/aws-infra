// Source generators for the CloudFront Functions attached to an app's web
// distribution. Kept free of SST/Pulumi globals so the generated code can be
// unit-tested with `node --test stacks/web-router.test.ts`.
//
// The generated code targets the cloudfront-js-2.0 runtime and sticks to ES5
// syntax (var, no arrow functions) to stay well inside what it supports.

// The 401 response returned by every Basic Auth gate. Shared verbatim between
// the SPA-mode BasicAuth function and the static-mode router, so the existing
// SPA function's code (and therefore its deployed state) stays byte-identical.
export const BASIC_AUTH_UNAUTHORIZED_RESPONSE = `{
      statusCode: 401,
      statusDescription: "Unauthorized",
      headers: {
        "www-authenticate": { value: 'Basic realm="Restricted"' },
        "content-type": { value: "text/html; charset=utf-8" },
        "cache-control": { value: "no-store" },
      },
      body: {
        encoding: "text",
        data: "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width, initial-scale=1'><title>Sign-in required</title></head>" +
          "<body style='font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5'>" +
          "<h1 style='font-size:1.25rem'>Sign-in required</h1>" +
          "<p>The username or password was wrong, or the sign-in was cancelled. Both are case-sensitive; on a phone, check the keyboard did not capitalize the first letter.</p>" +
          "<p><a href=''>Try again</a></p></body></html>",
      },
    }`;

export function basicAuthFunctionCode(expectedHeader: string): string {
  return `function handler(event) {
  var request = event.request;
  var auth = request.headers.authorization && request.headers.authorization.value;
  if (auth !== "${expectedHeader}") {
    return ${BASIC_AUTH_UNAUTHORIZED_RESPONSE};
  }
  return request;
}`;
}

// Rebuilds a request's query string, so a redirect keeps it (campaign tags included).
const SEARCH_FUNCTION = `function search(querystring) {
  var parts = [];
  for (var key in querystring) {
    var param = querystring[key];
    var values = param.multiValue ? param.multiValue : [param];
    for (var i = 0; i < values.length; i++) {
      parts.push(values[i].value === "" ? key : key + "=" + values[i].value);
    }
  }
  return parts.length > 0 ? "?" + parts.join("&") : "";
}`;

export interface StaticRouterOptions {
  // Exact Authorization header value to require; omit for a public site.
  basicAuthHeader?: string;
  // Host → path prefix it serves at its root, e.g. {"example.com.br": "/pt-br"}:
  // example.com.br/about/ serves the object at /pt-br/about/index.html, and
  // /pt-br/... on any host 301s to that host with the prefix stripped, so each
  // page has exactly one public URL.
  hostPrefixes?: Record<string, string>;
}

// Viewer-request router for a multi-page static site (as opposed to an SPA):
//   1. Basic Auth gate, when configured.
//   2. www.<host> → 301 to <host>, same path and query.
//   3. A path under another host's prefix → 301 to that host.
//   4. Directory-style URLs: /about → 301 /about/, and /about/ is served from
//      /about/index.html (S3 behind OAC has no index documents of its own).
//      With a host prefix, the page is served from <prefix>/about/index.html.
// Requests for files (anything whose last path segment has a dot) pass through
// untouched, so assets are shared across hosts.
export function staticRouterFunctionCode(options: StaticRouterOptions = {}): string {
  const hostPrefixes = options.hostPrefixes ?? {};
  for (const [host, prefix] of Object.entries(hostPrefixes)) {
    if (!/^\/[a-z0-9-]+$/.test(prefix)) {
      throw new Error(`hostPrefixes["${host}"] must look like "/segment", got "${prefix}"`);
    }
  }

  const authCheck = options.basicAuthHeader
    ? `
  var auth = request.headers.authorization && request.headers.authorization.value;
  if (auth !== ${JSON.stringify(options.basicAuthHeader)}) {
    return ${BASIC_AUTH_UNAUTHORIZED_RESPONSE};
  }
`
    : "";

  return `var HOST_PREFIXES = ${JSON.stringify(hostPrefixes)};

function redirect(location) {
  return {
    statusCode: 301,
    statusDescription: "Moved Permanently",
    headers: { location: { value: location } },
  };
}

${SEARCH_FUNCTION}

function handler(event) {
  var request = event.request;
${authCheck}
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : "";
  var uri = request.uri;

  if (host.indexOf("www.") === 0) {
    return redirect("https://" + host.slice(4) + uri + search(request.querystring));
  }

  for (var prefixHost in HOST_PREFIXES) {
    var prefix = HOST_PREFIXES[prefixHost];
    if (uri === prefix || uri.indexOf(prefix + "/") === 0) {
      return redirect("https://" + prefixHost + (uri.slice(prefix.length) || "/") + search(request.querystring));
    }
  }

  var lastSegment = uri.slice(uri.lastIndexOf("/") + 1);
  if (lastSegment.indexOf(".") !== -1) {
    return request;
  }
  if (lastSegment !== "") {
    return redirect("https://" + host + uri + "/" + search(request.querystring));
  }

  request.uri = (HOST_PREFIXES[host] || "") + uri + "index.html";
  return request;
}`;
}

export interface GeoRedirectOptions {
  // The domain for everyone outside Brazil, and the one for visitors in Brazil.
  defaultDomain: string;
  brDomain: string;
  // An HTML file served instead of index.html for app routes on brDomain, so
  // link previews and search engines, which don't run the app, read that
  // language's title and description (e.g. "/index.pt-BR.html").
  brIndex?: string;
}

// Search engines and link previews must see each domain as it is: a crawler
// from the US redirected away from brDomain could never index it.
const CRAWLERS = /googlebot|bingbot|duckduckbot|yandex|baiduspider|applebot|facebookexternalhit|facebot|twitterbot|linkedinbot|slackbot|whatsapp|telegrambot|discordbot|pinterest/i;

// Viewer-request function for an SPA served on two regional domains:
//   1. Visitors are redirected to the domain for their country (302), keeping
//      the path and query string, except crawlers and robots.txt/sitemap.xml.
//   2. On brDomain, app routes (no dot in the last path segment) are served
//      from brIndex when set; files pass through untouched.
export function geoRedirectFunctionCode(options: GeoRedirectOptions): string {
  const { defaultDomain, brDomain, brIndex } = options;
  return `var CRAWLERS = ${CRAWLERS};

${SEARCH_FUNCTION}

function handler(event) {
  var request = event.request;
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : "";
  var uri = request.uri;
  var agent = request.headers["user-agent"] ? request.headers["user-agent"].value : "";
  var country = request.headers["cloudfront-viewer-country"] ? request.headers["cloudfront-viewer-country"].value : "";
  var stays = uri === "/robots.txt" || uri === "/sitemap.xml" || CRAWLERS.test(agent);
  if (country && !stays) {
    if (country === "BR" && host === "${defaultDomain}") {
      return { statusCode: 302, statusDescription: "Found", headers: { location: { value: "https://${brDomain}" + uri + search(request.querystring) } } };
    }
    if (country !== "BR" && host === "${brDomain}") {
      return { statusCode: 302, statusDescription: "Found", headers: { location: { value: "https://${defaultDomain}" + uri + search(request.querystring) } } };
    }
  }
  ${brIndex ? `if (host === "${brDomain}" && uri.slice(uri.lastIndexOf("/") + 1).indexOf(".") === -1) {
    request.uri = "${brIndex}";
  }` : ""}
  return request;
}`;
}
