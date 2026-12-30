import { afterAll, afterEach, beforeAll, expect } from "bun:test";

/**
 * Keeps a test file off the network: a `fetch` that no stub answers is
 * refused and fails the test that made it, also when the code under test
 * takes the refusal for an answer and goes on.
 */
export function refuseNetwork(): void {
  const real = globalThis.fetch;
  const refused: string[] = [];
  const check = () => expect(refused.splice(0)).toEqual([]);
  beforeAll(() => {
    // Not a spy, which `vi.restoreAllMocks()` takes away.
    globalThis.fetch = (async (input, init): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      refused.push(`${init?.method ?? "GET"} ${url}`);
      throw new Error("No stub answers this call.");
    }) as typeof fetch;
  });
  afterEach(check);
  afterAll(() => {
    globalThis.fetch = real;
    check();
  });
}
