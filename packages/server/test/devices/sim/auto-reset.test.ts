import { expect, it, vi } from "vitest";
import { autoReset } from "../../../src/devices/sim/auto-reset.ts";

it("holds reset through esptool's intermediate both-asserted state", () => {
  const send = vi.fn();
  const lines = autoReset("esp32s3", send);
  lines({ dtr: true, rts: true });
  lines({ dtr: false, rts: true });
  lines({ dtr: true, rts: true });
  expect(send).not.toHaveBeenCalled();
  lines({ dtr: true, rts: false });
  lines({ dtr: false, rts: false });
  lines({ dtr: false, rts: true });
  lines({ dtr: false, rts: false });
  expect(send.mock.calls.flat()).toEqual([{ t: "strap", v: 7 }, { t: "reset" }, { t: "strap", v: 15 }, { t: "reset" }]);
});
