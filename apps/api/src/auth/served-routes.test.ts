import { describe, expect, it } from "bun:test";
import { isServedAuthRoute, SERVED_AUTH_ROUTES } from "./served-routes";

const STUDIO = "http://studio.example.test";

/** As the catch-all in app.ts asks: Hono decodes the path it matches on. */
function served(method: string, path: string): boolean {
  const request = new Request(`${STUDIO}${path}`, { method });
  return isServedAuthRoute(request, decodeURI(new URL(request.url).pathname));
}

describe("isServedAuthRoute", () => {
  it("serves every route on the list, with or without a query", () => {
    for (const route of SERVED_AUTH_ROUTES) {
      const [method = "", path = ""] = route.split(" ");
      const url = `/api/auth${path.replace(/:\w+/g, "abc-123_X")}`;
      expect([route, served(method, url)]).toEqual([route, true]);
      expect([route, served(method, `${url}?a=/b//c`)]).toEqual([route, true]);
    }
  });

  it("refuses a route that is not on the list", () => {
    expect(served("GET", "/api/auth/admin/list-users")).toBe(false);
    expect(served("POST", "/api/auth/api-key/create")).toBe(false);
    expect(served("GET", "/api/auth/reference")).toBe(false);
    expect(served("GET", "/api/auth")).toBe(false);
    expect(served("GET", "/api/auth/")).toBe(false);
  });

  it("refuses another method on a listed path", () => {
    expect(served("GET", "/api/auth/sign-out")).toBe(false);
    expect(served("POST", "/api/auth/get-session")).toBe(false);
    expect(served("HEAD", "/api/auth/get-session")).toBe(false);
    expect(served("DELETE", "/api/auth/passkey/delete-passkey")).toBe(false);
  });

  it("matches the whole path", () => {
    expect(served("GET", "/api/auth/jwks/more")).toBe(false);
    expect(served("GET", "/api/auth/jwks-old")).toBe(false);
    expect(served("GET", "/api/auth/x/jwks")).toBe(false);
    expect(served("GET", "/x/api/auth/jwks")).toBe(false);
    expect(served("GET", "/api/authjwks")).toBe(false);
    expect(served("GET", "/jwks")).toBe(false);
  });

  it("takes exactly one segment for a parameter", () => {
    expect(served("GET", "/api/auth/callback/google")).toBe(true);
    expect(served("GET", "/api/auth/callback")).toBe(false);
    expect(served("GET", "/api/auth/callback/")).toBe(false);
    expect(served("GET", "/api/auth/callback/google/more")).toBe(false);
  });

  it("refuses a trailing or doubled slash, as the library does", () => {
    expect(served("GET", "/api/auth/jwks/")).toBe(false);
    expect(served("GET", "/api/auth/callback/google/")).toBe(false);
    expect(served("GET", "/api/auth//jwks")).toBe(false);
    expect(served("GET", "/api//auth/jwks")).toBe(false);
    expect(served("GET", "/api/auth/callback//google")).toBe(false);
  });

  it("does not decode the path", () => {
    expect(served("GET", "/api/auth/%6awks")).toBe(false);
    expect(served("GET", "/api/auth/callback%2Fgoogle")).toBe(false);
    expect(served("GET", "/api/auth/callback/a%20b")).toBe(false);
  });

  it("matches the path the library sees after dot segments are resolved", () => {
    expect(served("GET", "/api/auth/x/../jwks")).toBe(true);
    expect(served("GET", "/api/auth/callback/../reference")).toBe(false);
    expect(served("GET", "/api/auth/callback/%2e%2e/reference")).toBe(false);
    expect(served("GET", "/api/auth/callback/x\\..\\..\\reference")).toBe(
      false,
    );
  });

  it("refuses a request Hono matched on another path", () => {
    const request = new Request(`${STUDIO}/api/auth/jwks`);
    expect(isServedAuthRoute(request, "/api/auth/jwks")).toBe(true);
    expect(isServedAuthRoute(request, "/api/auth/x/../jwks")).toBe(false);
  });
});
