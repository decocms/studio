import { setupComponentTest } from "../../test/setup";
setupComponentTest();
import { expect, it, spyOn } from "bun:test";
import { render } from "@testing-library/react";
import { useClockTick } from "./use-clock-tick";

function Clock() {
  return <span>{useClockTick(1000)}</span>;
}

it("settles when the clock moves between renders", () => {
  let now = 1_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => ++now);
  try {
    expect(() => render(<Clock />)).not.toThrow();
  } finally {
    clock.mockRestore();
  }
});
